// `workit run --bg [--port N] [--name n] [--restart <id>] [--no-lease --reason "<why>"] -- <cmd…>`
// (#328): start a long-running command (a dev server, `docker compose up`)
// under a detached supervisor and register it, so `workit ps` lists it and
// `workit stop` (or the session's end) stops it.
//
//   - One dev server per repo and name, its row reserved before anything is
//     spawned, so two starts at once cannot both run: a second start in the same checkout
//     prints the live one's id and port and starts nothing; from another
//     checkout of the repo it fails naming the live one's cwd, branch and
//     owner (ruling D).
//   - The server is charged against the heavy budget of the caller's
//     checkout; a start that does not fit, or comes at critical pressure, is
//     refused at once naming the holders (ruling 6). `--no-lease --reason`
//     starts it anyway and records why in the ledger.
//   - A command that exits within the start bound prints its output and exit
//     code and leaves no live row (ruling H).
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CHECKS_FILE, loadCheckConfig } from "@workit-dev/core/src/check-config";
import { gitDirs } from "@workit-dev/core/src/git/facts";
import { currentBranch } from "@workit-dev/core/src/git/rev";
import { hostSessionFromEnv, realHostSession } from "@workit-dev/core/src/host-session";
import { appendObserved, actorFromEnv } from "@workit-dev/core/src/ledger";
import { hostPid, leadOf } from "@workit-dev/core/src/core/live-session";
import { repoResources } from "@workit-dev/core/src/core/resources";
import { procTree } from "@workit-dev/core/src/core/proc-tree";
import {
  DEFAULT_PROC_NAME,
  dropStart,
  newProcId,
  openProcs,
  procKind,
  procLogFile,
  procName,
  readExtra,
  reserveServer,
  shareRow,
  stackRow,
  supervisorAlive,
  stopProcesses,
  updateExtra,
  watchIdle,
  type ProcRow,
} from "@workit-dev/core/src/core/procs";
import { startMode } from "@workit-dev/core/src/core/procs-docker";
import { readProc, upsertProc } from "@workit-dev/core/src/store/threads/procs";
import { emit, fail, ok, type Io } from "../output";
import { SUPERVISE_ENV, supervise, type SupervisorSpec } from "../procs/supervisor";
import { workspaceResources } from "./check";

const USAGE =
  'workit run --bg [--port <n>] [--name <n>] [--restart <id>] [--no-lease --reason "<why>"] -- <cmd…>';

/** The caller gets a server that runs already: it is not idle before this session is. */
const share = (env: NodeJS.ProcessEnv, live: ProcRow, session: string | null): void => {
  const store = openProcs(env);
  try {
    shareRow(store, env, live, session);
  } finally {
    store.close();
  }
  watch(env);
};

/** The server is up: the idle rule watches it from here on. */
const watch = (env: NodeJS.ProcessEnv): void => {
  const store = openProcs(env);
  try {
    watchIdle(store, env);
  } catch {
    // Not watched, so never stopped as idle.
  } finally {
    store.close();
  }
};

/** What a server is charged before its first RSS sample. */
const EXPECTED_RSS_BYTES = 512 * 1024 ** 2;

/** Seams for tests: how the supervisor is started and how long the start waits. */
export const runDeps = {
  /** The command that becomes the supervisor (this CLI, `workit run`, with the spec in its env). */
  supervisor: (): string[] => [process.execPath, process.argv[1] ?? "", "run"],
  /** How long a start waits for a port (or the command's exit) before it returns. */
  startBoundMs: 15_000,
  /** When a detached docker start (`up -d`, `run -d`) that still pulls or builds is named once. */
  detachedNoteMs: 60_000,
  /** With --port, how long the command must stay up before the start returns. */
  settleMs: 1_000,
  sampleMs: 30_000,
  /** The RSS ceiling for the notice; null: the budget's per-check memoryMax. */
  ceilingBytes: null as number | null,
  /** The host process that owns this call (null: none can be told). */
  hostPid: (): number | null => hostPid("hook-process"),
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
};

type Options = {
  bg: boolean;
  port: number | null;
  name: string | null;
  restart: string | null;
  noLease: boolean;
  reason: string | null;
  command: string[];
};

function parse(argv: string[]): Options | string {
  const options: Options = {
    bg: false,
    port: null,
    name: null,
    restart: null,
    noLease: false,
    reason: null,
    command: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      index += 1;
      return next === undefined || next === "--" ? null : next;
    };
    if (arg === "--") {
      options.command = argv.slice(index + 1);
      break;
    }
    if (arg === "--bg") options.bg = true;
    else if (arg === "--json") continue;
    else if (arg === "--no-lease") options.noLease = true;
    else if (arg === "--port") {
      const port = Number(value());
      if (!Number.isInteger(port) || port < 1 || port > 65_535)
        return "--port takes a port number 1-65535";
      options.port = port;
    } else if (arg === "--name") {
      const name = value();
      if (!name || !/^[\w.-]{1,40}$/u.test(name))
        return "--name takes a short name (letters, digits, . _ -)";
      options.name = name;
    } else if (arg === "--restart") {
      options.restart = value();
      if (!options.restart) return "--restart takes the id `workit ps` shows";
    } else if (arg === "--reason") {
      options.reason = value();
      if (!options.reason) return '--reason takes "<why>"';
    } else return `unknown argument ${arg}`;
  }
  if (!options.bg) return "workit run starts a background process: pass --bg";
  if (options.noLease && !options.reason)
    return '--no-lease skips the heavy budget and needs --reason "<why>" (recorded in the ledger)';
  if (!options.restart && options.command.length === 0) return "no command after --";
  if (options.restart && options.command.length)
    return "--restart starts the recorded command again; pass no command";
  return options;
}

/** The first `localhost:<port>` (or 127.0.0.1, 0.0.0.0, [::1]) the log shows. */
export function portInLog(text: string): number | null {
  const match = /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})\b/u.exec(text);
  const port = match ? Number(match[1]) : null;
  return port && port <= 65_535 ? port : null;
}

const readLog = (file: string, limit = 1_000_000): string => {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const length = Math.min(size, limit);
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, size - length);
      return buffer.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
};

const realpath = (dir: string): string => {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
};

type Started = {
  id: string;
  pid: number | null;
  port: number | null;
  log: string;
  name: string;
  existing: boolean;
};

const startedLines = (data: Started): string[] => [
  `${data.existing ? "already running" : "started"} ${data.id} (${data.name}) pid ${data.pid ?? "?"} port ${data.port ?? "unknown"}`,
  `log: ${data.log}`,
  ...(data.port === null && !data.existing
    ? ["no localhost:<port> in the log yet; pass --port or read the log"]
    : []),
  `stop it: workit stop ${data.id}`,
];

const logSize = (file: string): number => {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
};

/**
 * Wait for a docker start that ends by itself (`up -d`, `run -d`) as its shell
 * would: its output as it comes, then its exit code. What Workit adds (the
 * row, the ports) goes to stderr, so stdout stays the command's own.
 */
async function detachedStart(
  io: Io,
  start: {
    id: string;
    log: string;
    logFrom: number;
    name: string;
    refreshed: boolean;
    agent: string | null;
    drop: (reason: string) => void;
  },
): Promise<number> {
  const { id, log } = start;
  let from = start.logFrom;
  let output = "";
  const decoder = new TextDecoder();
  const follow = () => {
    const size = logSize(log);
    if (size <= from) return;
    const buffer = Buffer.alloc(size - from);
    const fd = fs.openSync(log, "r");
    try {
      from += fs.readSync(fd, buffer, 0, buffer.length, from);
    } finally {
      fs.closeSync(fd);
    }
    const text = decoder.decode(buffer, { stream: true });
    output += text;
    if (!io.json) io.stdout(text);
  };
  const begun = Date.now();
  let noted = false;
  for (;;) {
    await runDeps.sleep(100);
    const extra = readExtra(io.env, id);
    const waited = Date.now() - begun;
    follow();
    if (extra?.state === "refused" || extra?.state === "failed")
      return emit(
        io,
        fail(
          extra.state === "refused" ? "blocked" : "failed",
          extra.message ?? "the start did not run",
          { data: { id }, ...(extra.unblock ? { unblock: extra.unblock } : {}) },
        ),
      );
    if (extra && extra.exitCode !== null) {
      follow();
      const code = extra.exitCode;
      const registered = extra.state !== "exited";
      const ports = extra.docker?.ports ?? [];
      const found = !extra.containers?.length && !!extra.docker?.uses.length;
      if (registered && ports.length) {
        const store = openProcs(io.env);
        try {
          upsertProc(store, id, () => ({ port: ports[0] }));
        } finally {
          store.close();
        }
      }
      if (registered) watch(io.env);
      if (io.json)
        io.stdout(
          `${JSON.stringify({ ok: code === 0, code: code === 0 ? "ok" : "failed", data: { id, name: start.name, log, exitCode: code, output, ports, refreshed: start.refreshed, registered } })}\n`,
        );
      else
        io.stderr(
          registered
            ? `workit: ${start.refreshed ? "refreshed" : "registered"} ${id}${ports.length ? `, ports ${ports.join(", ")}` : ""}; ${found ? "all of it was there before, so it stays when this session ends; done with it" : code ? "remove what it created" : start.agent ? "it stops with this session, or" : "stop it"}: workit stop ${id}\n`
            : "workit: it created no container, so nothing is registered\n",
        );
      return code;
    }
    // Read again once it is gone: it writes the exit code just before it ends.
    const lost =
      extra?.state === "running" &&
      !supervisorAlive(io.env, id) &&
      readExtra(io.env, id)?.exitCode === null;
    if (
      lost ||
      (extra?.state !== "running" && waited > runDeps.startBoundMs && !supervisorAlive(io.env, id))
    ) {
      start.drop("its supervisor did not start it in time");
      return emit(
        io,
        fail(
          "failed",
          lost
            ? "its supervisor ended before the start did"
            : "the supervisor did not start it within the start bound",
          {
            data: { id },
          },
        ),
      );
    }
    if (!noted && waited > runDeps.detachedNoteMs) {
      noted = true;
      io.stderr(`workit: ${id} is still starting; it goes on if this call ends. log: ${log}\n`);
    }
  }
}

export async function run(argv: string[], io: Io): Promise<number> {
  const specText = io.env[SUPERVISE_ENV];
  if (specText) return supervise(JSON.parse(specText) as SupervisorSpec, io.env);
  const parsed = parse(argv);
  if (typeof parsed === "string") return emit(io, fail("invalid_input", `${parsed}: ${USAGE}`));
  const env = io.env;
  const acting = hostSessionFromEnv(env);
  const real = realHostSession(env);
  const agent = real.kind === "none" ? null : acting.session;

  let argvToRun = parsed.command;
  let cwd = io.cwd;
  let name = parsed.name ?? DEFAULT_PROC_NAME;
  let port = parsed.port;
  if (parsed.restart) {
    const store = openProcs(env);
    const row = (() => {
      try {
        return readProc(store, parsed.restart);
      } finally {
        store.close();
      }
    })();
    const extra = row ? readExtra(env, row.id) : null;
    if (!row || !extra?.argv)
      return emit(io, fail("invalid_input", `no registered process ${parsed.restart} to restart`));
    const stopped = await stopProcesses({ ids: [row.id] }, "restart", {
      env,
      actor: actorFromEnv(env),
      caller: agent,
    });
    const refused = [...stopped.failed, ...stopped.skipped].find(
      (entry) => entry.id === row.id && !entry.reason.startsWith("already ended"),
    );
    if (refused)
      return emit(io, fail("blocked", `could not stop ${row.id} to restart it: ${refused.reason}`));
    argvToRun = extra.argv;
    cwd = row.cwd;
    name = parsed.name ?? extra.name;
    port = parsed.port ?? row.port;
  }

  const dirs = gitDirs(cwd);
  const repo = dirs ? realpath(dirs.commonDir) : null;
  const top = dirs?.top ? realpath(dirs.top) : null;
  const kind = procKind(argvToRun);

  const workspace = await workspaceResources(io);
  const sources = [
    { label: "workspaces.json", trust: "machine" as const, value: workspace.value },
    { label: CHECKS_FILE, trust: "repo" as const, value: repoResources(loadCheckConfig(cwd)) },
  ];
  // `up -d` again is how a changed file is applied: the stack keeps its row.
  const refreshed = (() => {
    if (kind !== "docker" || startMode(argvToRun) !== "detached") return null;
    const store = openProcs(env);
    try {
      return stackRow(store, env, argvToRun, cwd, agent);
    } finally {
      store.close();
    }
  })();
  const id = refreshed?.id ?? newProcId();
  const owner = agent === null ? null : runDeps.hostPid();
  const lead = acting.session ? leadOf(acting.session) : null;
  const host = real.kind === "none" ? null : (acting.host ?? real.host);
  const branch = top ? currentBranch(top) : null;
  const facts = {
    name,
    argv: argvToRun,
    hostPidStart: owner === null ? null : procTree.start(owner),
  };
  const drop = (reason: string): void => {
    const store = openProcs(env);
    try {
      dropStart(store, id, reason);
    } finally {
      store.close();
    }
  };

  if (repo && kind !== "docker") {
    const row = {
      session: acting.session,
      lead,
      host,
      hostPid: owner,
      repo,
      cwd,
      branch,
      cmd: argvToRun.join(" "),
      kind,
      port,
    };
    const store = openProcs(env);
    let live;
    try {
      const waited = Date.now();
      live = reserveServer(store, env, id, row, facts);
      // A start in progress: wait for its pid, or take the name if it fails.
      while (live?.pid === null && Date.now() - waited < runDeps.startBoundMs) {
        await runDeps.sleep(100);
        live = reserveServer(store, env, id, row, facts);
      }
    } finally {
      store.close();
    }
    if (live) {
      const liveTop = gitDirs(live.cwd)?.top;
      if (liveTop && top && realpath(liveTop) === top) {
        share(env, live, agent);
        return emit(
          io,
          ok<Started>({
            id: live.id,
            pid: live.pid,
            port: live.port ?? portInLog(readLog(procLogFile(env, live.id))),
            log: procLogFile(env, live.id),
            name,
            existing: true,
          }),
          startedLines,
        );
      }
      return emit(
        io,
        fail(
          "blocked",
          `a ${name} server of this repo already runs in another checkout: ${live.id} in ${live.cwd} [${live.branch ?? "detached"}], owner ${live.session ?? "a terminal"}`,
          {
            data: { id: live.id, cwd: live.cwd, branch: live.branch, owner: live.session },
            unblock: `use that one, stop it (workit stop ${live.id}), or start this one under another --name`,
          },
        ),
      );
    }
  }

  if (parsed.noLease) {
    const recorded = appendObserved(cwd, {
      type: "proc.no_lease",
      actor: actorFromEnv(env),
      proc: id,
      cmd: argvToRun.join(" "),
      reason: parsed.reason,
    });
    if (!recorded.ok) {
      drop("not started: its reason could not be recorded");
      return emit(
        io,
        fail("unavailable", `--no-lease needs its reason in the ledger: ${recorded.error}`),
      );
    }
  }
  updateExtra(env, id, {
    ...facts,
    state: "starting",
    exitCode: null,
    retry: null,
    message: null,
    unblock: null,
  });
  const spec: SupervisorSpec = {
    id,
    argv: argvToRun,
    cwd,
    name,
    kind,
    port,
    session: acting.session,
    lead,
    host,
    hostPid: owner,
    repo,
    branch,
    noLease: parsed.noLease,
    sources,
    expectedRssBytes: EXPECTED_RSS_BYTES,
    sampleMs: runDeps.sampleMs,
    ceilingBytes: runDeps.ceilingBytes,
    refresh: refreshed !== null,
  };
  const log = procLogFile(env, id);
  const logFrom = logSize(log);
  const [command, ...args] = runDeps.supervisor();
  try {
    spawn(command, args, {
      cwd,
      env: { ...env, [SUPERVISE_ENV]: JSON.stringify(spec) },
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    }).unref();
  } catch (error) {
    drop("its supervisor could not start");
    return emit(io, fail("failed", `could not start the supervisor: ${(error as Error).message}`));
  }

  if (startMode(argvToRun) === "detached")
    return detachedStart(io, {
      id,
      log,
      logFrom,
      name,
      refreshed: refreshed !== null,
      agent,
      drop,
    });

  const started = Date.now();
  let runningSince: number | null = null;
  /** A docker start may wait for a `down` of the same stack; its supervisor bounds that. */
  const waits = () =>
    kind === "docker" && readExtra(env, id)?.state === "starting" && supervisorAlive(env, id);
  while (Date.now() - started < runDeps.startBoundMs || waits()) {
    await runDeps.sleep(100);
    const extra = readExtra(env, id);
    if (extra?.state === "refused")
      return emit(
        io,
        fail("blocked", extra.message ?? "the heavy budget refused the start", {
          data: { id },
          ...(extra.unblock ? { unblock: extra.unblock } : {}),
        }),
      );
    if (extra?.state === "failed")
      return emit(io, fail("failed", extra.message ?? "the start failed", { data: { id } }));
    if (extra?.state === "exited") {
      // Ruling H: it ended inside the start bound, so it was no server: its output and exit code.
      const output = readLog(log);
      const code = extra.exitCode ?? 1;
      if (io.json)
        io.stdout(
          `${JSON.stringify({ ok: code === 0, code: code === 0 ? "ok" : "failed", data: { id, exited: true, exitCode: code, output } })}\n`,
        );
      else {
        io.stdout(output);
        io.stderr(
          `workit: ${argvToRun.join(" ")} exited ${code} within the start bound; nothing left running\n`,
        );
      }
      return code;
    }
    if (extra?.state !== "running") continue;
    runningSince ??= Date.now();
    const seen = portInLog(readLog(log));
    // `docker run -d` exits at once and leaves its containers running under the row.
    const detached = extra.exitCode !== null;
    if (
      seen !== null ||
      detached ||
      (port !== null && Date.now() - runningSince >= runDeps.settleMs)
    ) {
      const store = openProcs(env);
      try {
        const row =
          port === null && seen !== null
            ? upsertProc(store, id, () => ({ port: seen }))
            : readProc(store, id);
        watch(env);
        return emit(
          io,
          ok<Started>({
            id,
            pid: row?.pid ?? null,
            port: port ?? seen,
            log,
            name,
            existing: false,
          }),
          startedLines,
        );
      } finally {
        store.close();
      }
    }
  }
  const extra = readExtra(env, id);
  if (extra?.state !== "running") {
    drop("its supervisor did not start it in time");
    return emit(
      io,
      fail("failed", `the supervisor did not start ${argvToRun.join(" ")} within the start bound`, {
        data: { id },
      }),
    );
  }
  const store = openProcs(env);
  try {
    const row = readProc(store, id);
    watch(env);
    return emit(
      io,
      ok<Started>({
        id,
        pid: row?.pid ?? null,
        port,
        log,
        name: procName(env, row!),
        existing: false,
      }),
      startedLines,
    );
  } finally {
    store.close();
  }
}
