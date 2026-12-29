// The idle rule end to end (#1248): `workit run --bg` starts a real server and
// writes what the watcher reads, the watcher counts on a fake clock (a `sleep`
// that returns at once) and runs the real `workit stop --idle`. Linux only, as
// the rule is.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { runDeps } from "@/packages/workit-cli/src/verbs/run";
import { browserDeps } from "@/packages/workit-core/src/core/browsers";
import { stampActivity } from "@/packages/workit-core/src/core/procs-activity";
import { ensureWatcher, idleDeps, watcherArgv } from "@/packages/workit-core/src/core/procs-idle";
import { procTree } from "@/packages/workit-core/src/core/proc-tree";
import { takeProcNotice } from "@/packages/workit-core/src/hooks/server-gate";

const MAIN = path.resolve(import.meta.dir, "../../packages/workit-cli/src/main.ts");
const linux = test.skipIf(process.platform !== "linux");
const STEP = 300; // a look stands for 5 minutes
const DUE = 25; // looks: 2 hours after the first
const saved = { ...runDeps };
const savedIdle = { ...idleDeps };
const savedProcesses = browserDeps.processes;
const dirs: string[] = [];
const groups: number[] = [];

beforeAll(() => {
  runDeps.supervisor = () => [process.execPath, MAIN, "run"];
  runDeps.hostPid = () => process.pid;
  // Never scan host automation browsers of other sessions during `ps`.
  browserDeps.processes = () => [];
});
afterAll(() => {
  Object.assign(runDeps, saved);
  browserDeps.processes = savedProcesses;
});
afterEach(() => {
  runDeps.hostPid = () => process.pid;
  Object.assign(idleDeps, savedIdle);
  for (const pgid of groups.splice(0))
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // Stopped by the test.
    }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const temp = (prefix: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const world = (idleServers: string) => {
  const root = temp("wk-ridle-");
  spawnSync("git", ["init", "-q", "-b", "feature/idle"], { cwd: root, timeout: 10_000 });
  const config = temp("wk-ridle-config-");
  writeFileSync(path.join(config, "config.json"), JSON.stringify({ idleServers }));
  writeFileSync(
    path.join(config, "workspaces.json"),
    JSON.stringify({ workspaces: [{ name: "here", glob: "**", resources: { scope: false } }] }),
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WORKIT_SESSION_ID: "s-idle",
    WORKIT_HOST: "claude-code",
    WORKIT_WORKSPACE_ROOT: "",
    WORKIT_STATE_DIR: temp("wk-ridle-state-"),
    WORKIT_CONFIG_DIR: config,
    WORKIT_LEASE: "",
  };
  stampActivity(env, { session: "s-idle", agent: null, busy: false, pid: () => null });
  return { root, env, idle: path.join(env.WORKIT_STATE_DIR!, "procs", "idle") };
};

const cli = async (cwd: string, argv: string[], env: NodeJS.ProcessEnv) => {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    cwd,
    env,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr };
};

const SERVER = `require("node:http").createServer((q, r) => r.end("hi")).listen(0, "127.0.0.1", function () { console.log("http://localhost:" + this.address().port) })`;
const start = async (root: string, env: NodeJS.ProcessEnv, name: string, code = SERVER) => {
  const flags = ["--no-lease", "--reason", "test", "--name", name, "--json"];
  const out = await cli(root, ["run", "--bg", ...flags, "--", "node", "-e", code], env);
  expect(out.code, out.stdout + out.stderr).toBe(0);
  const { data } = JSON.parse(out.stdout) as { data: { id: string; pid: number } };
  groups.push(data.pid);
  return data;
};

/** Let the watcher take `looks` looks and call the real CLI; it stays "alive" until `then` has run. */
const watch = async (
  env: NodeJS.ProcessEnv,
  idle: string,
  looks: number,
  then = async () => {},
) => {
  const bin = temp("wk-ridle-bin-");
  const count = path.join(bin, "count");
  writeFileSync(count, "0\n");
  writeFileSync(
    path.join(bin, "sleep"),
    `#!/bin/sh\nread -r n <'${count}'; n=$((n + 1)); echo $n >'${count}'\n` +
      `while [ ! -e '${bin}/go' ]; do /bin/sleep 0.05; done\n[ $n -le ${looks} ] && exit 0\n` +
      `while [ ! -e '${bin}/end' ]; do /bin/sleep 0.05; done\nexit 1\n`,
  );
  chmodSync(path.join(bin, "sleep"), 0o755);
  const [command, ...args] = watcherArgv(env, [process.execPath, MAIN, "stop", "--idle"], {
    step: STEP,
  });
  const own: NodeJS.ProcessEnv = {
    ...env,
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    WORKIT_SESSION_ID: "",
    WORKIT_HOST: "",
  };
  const child = spawn(command, args, { env: own, stdio: "inherit", detached: true });
  groups.push(child.pid!);
  const ended = new Promise((resolve) => child.once("exit", resolve));
  writeFileSync(path.join(idle, "watch.pid"), `${child.pid} ${procTree.start(child.pid!)} test\n`);
  writeFileSync(path.join(bin, "go"), "");
  for (let left = 1_200; left && child.exitCode === null; left -= 1) {
    if (Number(readFileSync(count, "utf8")) > looks) break;
    await Bun.sleep(50);
  }
  await then();
  writeFileSync(path.join(bin, "end"), "");
  await ended;
};
const alive = (pid: number) => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
};

linux(
  "Given `report`, When a server is due, Then it runs on, `workit ps` and the session's next hook name it with its `workit stop <id>`, once",
  async () => {
    const { root, env, idle } = world("report");
    const { id, pid } = await start(root, env, "web");
    let ps = "";
    await watch(env, idle, DUE, async () => {
      ps = (await cli(root, ["ps"], env)).stdout;
    });
    expect(alive(pid)).toBe(true);
    expect(ps).toContain("nobody used it for 2 h 0 min and its session did nothing for 2 h 0 min");
    expect(ps).toContain(`it would have been stopped, \`workit stop ${id}\``);
    const notice = takeProcNotice("s-idle", env);
    expect(notice).toContain("Workit: a server you started was not used:");
    expect(notice).toContain(`Workit left it running. Not needed any more: \`workit stop ${id}\``);
    // An hour on, the same idle stretch is not said again.
    await watch(env, idle, 14);
    expect(takeProcNotice("s-idle", env)).toBeNull();
    expect(alive(pid)).toBe(true);
  },
  120_000,
);

linux(
  "Given `on`, When a server is due, Then it is stopped and recorded, its session hears how to start it again, that call does, and a used one stays",
  async () => {
    const { root, env, idle } = world("on");
    const due = await start(root, env, "web");
    const used = await start(root, env, "api");
    const log = path.join(env.WORKIT_STATE_DIR!, "procs", "logs", `${used.id}.log`);
    const port = /localhost:(\d+)/u.exec(readFileSync(log, "utf8"))![1];
    const page = spawn(
      "node",
      ["-e", `require("node:net").connect(${port}, "127.0.0.1", () => console.log(1))`],
      {
        stdio: ["ignore", "pipe", "inherit"],
        detached: true,
      },
    );
    groups.push(page.pid!);
    await new Promise((resolve) => page.stdout.once("data", resolve));
    await watch(env, idle, DUE);
    expect(alive(due.pid)).toBe(false);
    expect(alive(used.pid)).toBe(true);
    const all = (await cli(root, ["ps", "--all"], env)).stdout;
    expect(all.split("\n").find((line) => line.startsWith(due.id))).toContain("ended idle");
    const notice = takeProcNotice("s-idle", env);
    const again = `workit run --bg --restart ${due.id}`;
    expect(notice).toContain(`Start it again: \`${again}\``);
    expect(notice).not.toContain(used.id);
    const restarted = await cli(root, [...again.split(" ").slice(1), "--json"], env);
    expect(restarted.code, restarted.stderr).toBe(0);
    groups.push(JSON.parse(restarted.stdout).data.pid);
  },
  120_000,
);

linux(
  "Given a server that `run --bg` hands to a second session, Then it is due only when both are idle, and both hear of it",
  async () => {
    const { root, env, idle } = world("on");
    const { id, pid } = await start(root, env, "web");
    const second = { ...env, WORKIT_SESSION_ID: "s-second:child" };
    const at = { session: "s-second", agent: null, pid: () => null };
    stampActivity(env, { ...at, busy: true });
    expect((await start(root, second, "web")).id).toBe(id);
    await watch(env, idle, DUE);
    expect(alive(pid)).toBe(true);
    stampActivity(env, { ...at, busy: false });
    await watch(env, idle, DUE);
    expect(alive(pid)).toBe(false);
    for (const session of ["s-idle", "s-second"])
      expect(takeProcNotice(session, env)).toContain(`--restart ${id}`);
  },
  120_000,
);

linux(
  "Given a server that a person at a terminal was handed, Then it is never due",
  async () => {
    const { root, env, idle } = world("on");
    const { id, pid } = await start(root, env, "web");
    const person = { ...env, WORKIT_SESSION_ID: "", WORKIT_HOST: "" };
    expect((await start(root, person, "web")).id).toBe(id);
    await watch(env, idle, DUE);
    expect(alive(pid)).toBe(true);
  },
  120_000,
);

linux(
  "Given a watcher that died, When the next one starts, Then it counts from zero",
  async () => {
    const { root, env, idle } = world("on");
    const { pid } = await start(root, env, "web");
    await watch(env, idle, DUE - 1);
    idleDeps.watch = () => null;
    ensureWatcher(env);
    await watch(env, idle, 4);
    expect(alive(pid)).toBe(true);
  },
  120_000,
);

linux(
  "Given a server with a unix socket or a UDP port beside its TCP port, Then its use cannot be told",
  async () => {
    const { root, env, idle } = world("on");
    const file = path.join(root, "side.sock");
    const more = {
      unix: `require("node:net").createServer().listen(${JSON.stringify(file)})`,
      udp: `require("node:dgram").createSocket("udp4").bind(0)`,
    };
    const ids: string[] = [];
    for (const [name, code] of Object.entries(more))
      ids.push((await start(root, env, name, `${code};${SERVER}`)).id);
    for (const id of ids)
      expect(readFileSync(path.join(idle, "rows", id, "plan"), "utf8")).toContain("blind ");
  },
  60_000,
);

linux(
  "Given a host that restarted, When a session start sweeps, Then a server its session may come back to stays, and one that is due goes",
  async () => {
    const { root, env, idle } = world("report");
    runDeps.hostPid = () => spawnSync("true", { timeout: 5_000 }).pid;
    const { id, pid } = await start(root, env, "web");
    const sweep = () => cli(root, ["stop", "--orphans", "--reason", "session-start"], env);
    expect((await sweep()).stdout).toContain("its session can come back");
    expect(alive(pid)).toBe(true);
    let swept = "";
    await watch(env, idle, DUE, async () => {
      // The session came back meanwhile: the count in the file is old.
      stampActivity(env, { session: "s-idle", agent: null, busy: false, pid: () => null });
      expect((await sweep()).stdout).toContain("its session can come back");
      expect(alive(pid)).toBe(true);
    });
    await watch(env, idle, DUE, async () => {
      swept = (await sweep()).stdout;
    });
    expect(swept).toContain(`stopped (SIGTERM) ${id}`);
    expect(alive(pid)).toBe(false);
  },
  120_000,
);

linux(
  "Given `off`, kept rows or no rows, Then nothing is watched; else one watcher is started, and one that runs is not started twice",
  async () => {
    const { root, env, idle } = world("report");
    let started = 0;
    const fake = spawn("sleep", ["60"], { stdio: "ignore", detached: true });
    groups.push(fake.pid!);
    idleDeps.watch = () => {
      started += 1;
      return fake.pid!;
    };
    ensureWatcher(env);
    expect(started).toBe(0);
    const { id } = await start(root, env, "web");
    ensureWatcher(env);
    expect(started).toBe(1);
    expect(readdirSync(path.join(idle, "rows"))).toEqual([id]);
    writeFileSync(path.join(env.WORKIT_CONFIG_DIR!, "config.json"), '{"idleServers":"off"}');
    expect((await cli(root, ["stop", "--idle"], env)).code).toBe(0);
    expect(existsSync(path.join(idle, "rows"))).toBe(false);
    expect(existsSync(path.join(idle, "watch.pid"))).toBe(false);
  },
  60_000,
);

linux(
  "Given macOS or Windows, Then `workit ps` says that it cannot tell, and nothing is watched",
  async () => {
    const { root, env, idle } = world("on");
    const { id } = await start(root, env, "web");
    rmSync(path.join(idle, "rows"), { recursive: true });
    const { platform } = procTree;
    try {
      for (const other of ["darwin", "win32"] as const) {
        procTree.platform = other;
        const ps = (await cli(root, ["ps"], env)).stdout;
        expect(ps).toContain(id);
        expect(ps).toContain("cannot tell whether it is used (Workit sees that on Linux only)");
        await cli(root, ["stop", "--idle"], env);
        expect(existsSync(path.join(idle, "rows"))).toBe(false);
      }
    } finally {
      procTree.platform = platform;
    }
  },
  60_000,
);
