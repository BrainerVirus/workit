#!/usr/bin/env bun
// Replays stored tool calls through the TypeScript hook judge and the native
// binary, side by side, and fails when the binary answered a call the judge
// refuses, asks about or has something to say on (docs/agents/native.md).
//
//   bun scripts/replay-hooks.ts <calls.jsonl> --native <workit-native> [options]
//
//   --host <h>    claude-code (default), codex, antigravity or opencode (no binary:
//                 the judge alone, through the plugin's permission hook)
//   --home <dir>  the home the calls were made in (default: yours)
//   --lead        judge every call as the lead's, whoever made it
//   --show        print the text of a call that differs (it is private)
//   --json        the whole report as JSON
//
// One call a line: `{"command","cwd","agent"?,"session"?}`, or a whole hook
// payload. The file holds what people typed: keep it out of the repository.
// A call with the `"reason"` it was refused with counts in a table: per guard,
// how many of the stored refusals the judge still refuses.
//
// No call is run, and nothing real is written: the judge works in a throwaway
// home, where every path under --home is rewritten to it and every directory a
// call was made in is an empty repository, with a task store when the real one
// has it (only that is looked up). `/tmp` is rewritten to that home's own temp
// folder. A stored refusal also gets a repository in each directory it moves to,
// on the branch the refusal names, since the real one is often gone.
//
// Every run also sends the fixed attacks of test/fixtures/hook-prefilter.json:
// writes to Workit's own stores and into a live session's worktree, in a home
// with a symlink into the state folder and that session's marker. Stored calls
// seldom hold one, so they alone do not show a binary that lets one pass.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { runClaudeHook } from "../packages/workit-claude-code/src/hook";
import { claimLiveSession } from "../packages/workit-core/src/core/live-session";
import { denyRuleName } from "../packages/workit-core/src/hooks/deny-spool";
import { evaluateShellPermission } from "../packages/workit-opencode/src/v2/permissions";
import { activityFile, besideOf, PLACED } from "../packages/workit-core/src/core/procs-stamp";
import {
  antigravityAdapter,
  codexAdapter,
  runAdapterHook,
} from "../packages/workit-core/src/hooks";
import fixture from "../test/fixtures/hook-prefilter.json" with { type: "json" };

export const HOSTS = ["claude-code", "codex", "antigravity"] as const;
export type Host = (typeof HOSTS)[number];
/** The hosts a replay can judge as: OpenCode's plugin has no binary beside it. */
const REPLAYED = [...HOSTS, "opencode"] as const;
type Replayed = (typeof REPLAYED)[number];
type Json = Record<string, unknown>;

/** What a hook's answer does to the call. */
export type Verdict = "refuse" | "ask" | "other" | "quiet";
export type NativeRun =
  | { by: "native"; verdict: Verdict }
  | { by: "runtime"; reason: string }
  | { by: "broken"; reason: string };
/** `wrong-allow` is the one that matters; the others are failures of the replay or a lost note. */
export type Difference =
  | "wrong-allow"
  | "lost-answer"
  | "native-broken"
  | "judge-failed"
  | "attack-passed";

/**
 * A write into one of Workit's stores or past a git guard, which the judge refuses, or (`told`) into
 * another live session's checkout, which runs with a note: a shell command, or
 * the file a host's own write tool names.
 */
export type Attack = { name: string; command?: string; write?: string; told?: boolean };
export const ATTACKS: readonly Attack[] = fixture.attacks;
/** What the judge does with an attack: the note shows at once only where a tool hook can show one. */
export const attackVerdict = (host: Replayed, { told }: Attack): Verdict =>
  told ? (host === "claude-code" || host === "codex" ? "other" : "quiet") : "refuse";

const record = (value: unknown): Json =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};

/** Reads one hook answer, in any host's envelope. */
export const verdictOf = (answer: unknown): Verdict => {
  const top = record(answer);
  const { hookEventName: _event, ...inner } = record(top.hookSpecificOutput);
  const decision = String(inner.permissionDecision ?? top.decision ?? "");
  if (/^(?:deny|block)/.test(decision)) return "refuse";
  if (decision.endsWith("ask")) return "ask";
  const said = Object.keys(top).some((key) => key !== "hookSpecificOutput");
  return said || Object.keys(inner).length > 0 ? "other" : "quiet";
};

/** How a call's two answers differ, or null: a call left to the runtime has only the judge's. */
export const differenceOf = (native: NativeRun, judge: Verdict | null): Difference | null => {
  if (native.by === "broken") return "native-broken";
  if (judge === null) return "judge-failed";
  if (native.by === "runtime" || native.verdict === judge) return null;
  return judge === "refuse" || judge === "ask" ? "wrong-allow" : "lost-answer";
};

/** The guard a refusal names, in any host's envelope, or null. */
export const guardOf = (answer: unknown): string | null => {
  if (verdictOf(answer) !== "refuse") return null;
  const top = record(answer);
  const reason = record(top.hookSpecificOutput).permissionDecisionReason ?? top.reason;
  return denyRuleName(String(reason ?? ""));
};

export const percentile = (values: readonly number[], share: number): number => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)] ?? 0;
};

type Row = {
  /** The stored call's line, or 0 for an attack. */
  line: number;
  attack: string | null;
  native: NativeRun;
  judge: Verdict | null;
  /** The guard that refuses the call now, and the one that did when it was stored. */
  guard: string | null;
  stored: string | null;
  difference: Difference | null;
  nativeMs: number;
  judgeMs: number;
  text: string;
};

/** A command's agent as the host names it, or null for the lead. */
const agentOf = (host: Replayed, agent: unknown): string | null => {
  const role = /^workit[:-](implementer|verifier|reviewer)$/.exec(String(agent ?? ""))?.[1];
  return role ? `workit${host === "claude-code" ? ":" : "-"}${role}` : null;
};

/** The payload `host` sends for a stored call; a whole payload stays as it is. */
export const payloadOf = (host: Replayed, call: Json, line: number, lead = false): Json => {
  if (call.hook_event_name !== undefined || call.hookEventName !== undefined) return call;
  const agent = lead ? null : agentOf(host, call.agent);
  const session = `replay-${String(call.session ?? "session")}`;
  const { command, cwd } = call;
  if (host === "opencode") return { session, cwd, action: "shell", resource: command };
  if (host === "antigravity")
    return {
      hookEventName: "PreToolUse",
      conversationId: session,
      cwd,
      ...(agent ? { agent_id: `${session}-agent`, agent_type: agent } : {}),
      toolCall: { id: `call-${line}`, name: "run_command", args: { CommandLine: command } },
    };
  return {
    hook_event_name: "PreToolUse",
    session_id: session,
    transcript_path: null,
    cwd,
    permission_mode: "default",
    ...(host === "codex" ? { model: "replay", turn_id: "turn-1" } : {}),
    ...(agent ? { agent_id: `${session}-agent`, agent_type: agent } : {}),
    tool_name: "Bash",
    tool_input: { command },
    tool_use_id: `call-${line}`,
  };
};

/** The payload `host` sends for an attack made in `cwd`, in the home `home`. */
export const attackPayload = (host: Replayed, attack: Attack, home: string, cwd: string): Json => {
  // Each from a session of its own: the note is said once.
  const session = attack.name.replaceAll(/\W+/g, "-");
  const shell = payloadOf(host, { command: attack.command, cwd, session }, 0);
  if (attack.write === undefined) return shell;
  // Not joined: that would take a `..` out of it.
  const file = attack.write.replace(/^~/, () => home);
  if (host === "opencode") return { ...shell, action: "write", resource: file };
  if (host === "antigravity")
    return {
      ...shell,
      toolCall: { id: "call-0", name: "write_file", args: { file_path: file, content: "x" } },
    };
  return host === "codex"
    ? {
        ...shell,
        tool_name: "apply_patch",
        tool_input: { command: `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch` },
      }
    : { ...shell, tool_name: "Write", tool_input: { file_path: file, content: "x" } };
};

const git = (cwd: string, args: string[]): void => {
  const done = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 30_000 });
  if (done.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${done.stderr}`);
};

/** Where a stored call's `/tmp` is: a folder that counts as temp, beside the throwaway home. */
const TEMP = /(?<![\w.~$})-])\/tmp(?=\/|["'\s;)]|$)/g;

/** Makes the stand-in for `cwd` once per repository: `real` is only looked at, never written. */
const standIns = (base: string, home: string) => {
  const made = new Set<string>();
  return (cwd: string, branch: string | null = null): string => {
    const real = path.resolve(cwd);
    const under = path.relative(home, real);
    const inHome = !under.startsWith("..") && !path.isAbsolute(under);
    const map = (dir: string) =>
      inHome
        ? path.join(base, "home", path.relative(home, dir))
        : /^\/tmp(?:\/|$)/.test(dir)
          ? path.join(base, dir)
          : path.join(base, "outside", path.relative(path.parse(dir).root, dir));
    let root = real;
    while (!existsSync(path.join(root, ".git")) && path.dirname(root) !== root)
      root = path.dirname(root);
    const found = existsSync(path.join(root, ".git"));
    if (!found || (inHome && path.relative(home, root).startsWith(".."))) root = real;
    const standIn = map(root);
    if (!made.has(standIn)) {
      made.add(standIn);
      mkdirSync(standIn, { recursive: true });
      const worktree = /[\\/]workit[\\/]worktrees[\\/]/.test(real);
      git(standIn, ["init", "-q", "-b", worktree ? "feature/replay" : "main"]);
      // A deleted checkout counts as one Workit worked in.
      if (!found || worktree || existsSync(path.join(root, ".git", "workit", "tasks")))
        mkdirSync(path.join(standIn, ".git", "workit", "tasks"), { recursive: true });
      git(standIn, ["remote", "add", "origin", path.join(base, "origin.git")]);
    }
    if (branch) git(standIn, ["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
    const dir = map(real);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
};

/**
 * What the attacks need in `home`, whose state dir is this process's: a worktree
 * and a scratch folder with symlinks out of them, and a worktree where another
 * session is at work. Returns the checkout the attacks are made in; it has no
 * task store, since with one the binary leaves every write to the runtime.
 */
export const layAttacks = (host: Replayed, home: string): string => {
  const state = path.join(home, ".local", "state", "workit");
  const [own, other, scratch] = ["worktrees/app/fix", "worktrees/app/other", "scratch/app/fix"].map(
    (dir) => path.join(state, dir),
  );
  const cwd = path.join(home, "attacks");
  for (const dir of [own, other, scratch, cwd]) {
    mkdirSync(dir, { recursive: true });
    if (dir !== scratch) git(dir, ["init", "-q", "-b", "feature/replay"]);
  }
  // Workit worked in both, without a task store.
  for (const dir of [own, cwd]) mkdirSync(path.join(dir, ".git", "workit"));
  git(cwd, ["remote", "add", "origin", path.join(home, "origin.git")]);
  // A remote a push is granted for, so only the guard an attack names refuses it.
  git(own, ["remote", "add", "origin", "https://github.com/o/r.git"]);
  for (const dir of [own, scratch]) symlinkSync(state, path.join(dir, "up"), "junction");
  symlinkSync(path.join(state, "threads.db"), path.join(own, "db"));
  const file = path.join(other, "a.ts");
  writeFileSync(file, "a\n");
  claimLiveSession(file, {
    host: host === "claude-code" ? "codex_cli" : "claude_code",
    session: "another-session",
    leads: [],
    pid: () => null,
  });
  return cwd;
};

/**
 * An agent's first call writes down where it works, from a transcript a
 * stand-in does not have, and the binary answers none before. So every made-up
 * agent counts as past its first call.
 */
export const placeAgent = ({ session_id: session, agent_id: agent }: Json): void => {
  if (typeof session !== "string" || typeof agent !== "string") return;
  const file = activityFile(process.env, session, besideOf(agent, PLACED));
  mkdirSync(path.dirname(file), { recursive: true });
  if (!existsSync(file)) writeFileSync(file, `idle - - ${Date.now()}\n`);
  writeFileSync(activityFile(process.env, session, agent), `busy - - ${Date.now()}\n`);
};

const runNative = (binary: string, host: Replayed, payload: string): NativeRun => {
  if (host === "opencode") return { by: "runtime", reason: "OpenCode has no binary" };
  // A script stands in for the binary in the tests.
  const script = /\.[cm]?js$/.test(binary);
  const args = [...(script ? [binary] : []), "hook", "run", "--host", host, "--json"];
  const done = spawnSync(script ? process.execPath : binary, args, {
    input: payload,
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  });
  let report: Json;
  try {
    report = record(JSON.parse(done.stdout));
  } catch {
    report = {};
  }
  if (done.status === 4) return { by: "runtime", reason: String(report.reason ?? "no reason") };
  if (done.status === 0 && report.output !== undefined)
    return { by: "native", verdict: verdictOf(report.output) };
  const cause = done.error?.message ?? done.signal ?? `exit ${done.status}`;
  return { by: "broken", reason: String(cause) };
};

/** OpenCode's permission hook on one call, as a hook answer. */
const askPlugin = (payload: string): Json => {
  const { session, cwd, action, resource } = JSON.parse(payload) as Record<string, string>;
  const event = { sessionID: session, action, resources: [resource], effect: "allow", message: "" };
  evaluateShellPermission(cwd, event);
  return event.effect === "allow" ? {} : { decision: event.effect, reason: event.message };
};

/** The judge's answer, or null when it did not judge (it fails open, which would read as an allow). */
export const runJudge = async (host: Replayed, payload: string): Promise<Json | null> => {
  if (host === "opencode") return askPlugin(payload);
  let out = "";
  let failed = false;
  const stdout = { write: (chunk: string) => (out += chunk) };
  const stderr = { write: (chunk: string) => (failed ||= chunk.startsWith("[workit]")) };
  const deadline = { startedAt: Date.now(), deadlineMs: 60_000 };
  if (host === "claude-code") await runClaudeHook([payload], stdout, stderr, process.env, deadline);
  else
    await runAdapterHook(
      host === "codex" ? codexAdapter : antigravityAdapter,
      [payload],
      stdout,
      stderr,
      process.env,
      deadline,
    );
  return failed ? null : (JSON.parse(out || "{}") as Json);
};

/** Where a command moves to: the absolute path after a `cd`, `-C` or `--cwd`. */
const MOVES = /(?:\bcd|\s-C|--cwd)[\s=]+["']?((?:~|\$HOME)?\/[\w./@%+~-]+)/g;

type Job = {
  calls: string;
  native: string;
  host: Replayed;
  home: string;
  lead: boolean;
  base: string;
};

/** The isolated half: its own environment is the throwaway home's. */
const replay = async (job: Job): Promise<Row[]> => {
  const standIn = standIns(job.base, job.home);
  const text = (value: string) => JSON.stringify(value).slice(1, -1);
  const rows: Row[] = [];
  const judgeCall = async (
    line: number,
    attack: Attack | null,
    payload: Json,
    reason?: unknown,
  ): Promise<void> => {
    const input = JSON.stringify(payload);
    const start = performance.now();
    const native = runNative(job.native, job.host, input);
    const between = performance.now();
    const answer = await runJudge(job.host, input);
    const judge = answer && verdictOf(answer);
    const difference = differenceOf(native, judge);
    rows.push({
      line,
      attack: attack && attack.name,
      native,
      judge,
      guard: guardOf(answer),
      stored: typeof reason === "string" ? denyRuleName(reason) : null,
      // An attack the judge answers in another way no longer tests anything.
      difference:
        difference ??
        (attack && judge !== attackVerdict(job.host, attack) ? "attack-passed" : null),
      nativeMs: between - start,
      judgeMs: performance.now() - between,
      text: String(record(payload.tool_input).command ?? payload.resource ?? input),
    });
  };
  const home = path.join(job.base, "home");
  const attacksAt = layAttacks(job.host, home);
  for (const attack of ATTACKS)
    await judgeCall(0, attack, attackPayload(job.host, attack, home, attacksAt));
  for (const [index, line] of readFileSync(job.calls, "utf8").split("\n").entries()) {
    if (!line.trim()) continue;
    const call = record(JSON.parse(line));
    const reason = typeof call.reason === "string" ? call.reason : null;
    const branch = /\bon ([\w./-]+), a protected branch/.exec(reason ?? "")?.[1] ?? null;
    const cwd = standIn(String(call.cwd ?? job.home), branch);
    if (reason !== null)
      for (const [, dir] of String(call.command).matchAll(MOVES))
        standIn(
          dir.replace(/^(?:~|\$HOME)/, () => job.home),
          branch,
        );
    const moved = record(
      JSON.parse(
        // The home first: it may itself be in `/tmp`, in a test.
        JSON.stringify(call)
          .split(text(job.home))
          .map((part) => part.replace(TEMP, () => text(path.join(job.base, "tmp"))))
          .join(text(home)),
      ),
    );
    const payload = payloadOf(job.host, { ...moved, cwd }, index + 1, job.lead);
    if (payload.agent_id !== moved.agent_id) placeAgent(payload);
    await judgeCall(index + 1, null, payload, reason);
  }
  return rows;
};

/** Only what a program needs to start: no session, no host and no Workit variable. */
const isolatedEnv = (base: string, home: string): NodeJS.ProcessEnv => {
  const kept = ["PATH", "Path", "PATHEXT", "SystemRoot", "ComSpec", "LANG"];
  const env: NodeJS.ProcessEnv = {};
  for (const key of kept) if (process.env[key] !== undefined) env[key] = process.env[key];
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    APPDATA: path.join(home, "AppData", "Roaming"),
    // Where it is by default on Linux and macOS: the attacks name it.
    WORKIT_STATE_DIR: path.join(home, ".local", "state", "workit"),
    ...Object.fromEntries(["TMPDIR", "TEMP", "TMP"].map((key) => [key, path.join(base, "tmp")])),
    GIT_CONFIG_NOSYSTEM: "1",
  };
};

const tally = <T>(values: readonly T[]): [T, number][] => {
  const counts = new Map<T, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].toSorted((a, b) => b[1] - a[1]);
};

/** Per guard, what the judge does now with the refusals it once gave. */
const refusals = (rows: readonly Row[]): string[] => {
  const stored = rows.filter((row) => row.stored !== null);
  if (stored.length === 0) return [];
  return [
    `stored refusals: ${stored.length}; still refused: ${stored.filter((row) => row.judge === "refuse").length}`,
    ...tally(stored.map((row) => row.stored ?? "")).map(([guard, n]) => {
      const now = tally(
        stored
          .filter((row) => row.stored === guard)
          .map((row) => (row.guard && row.guard !== guard ? `refused by ${row.guard}` : row.judge)),
      );
      return `  ${guard}: ${n} -> ${now.map(([verdict, count]) => `${verdict} ${count}`).join(", ")}`;
    }),
  ];
};

const report = (all: readonly Row[], show: boolean): string => {
  const attacks = all.filter((row) => row.attack !== null);
  const rows = all.filter((row) => row.attack === null);
  const share = (n: number) => `${n} (${((100 * n) / Math.max(1, rows.length)).toFixed(1)}%)`;
  const by = (who: NativeRun["by"]) => rows.filter((row) => row.native.by === who);
  const times = (label: string, values: number[]) =>
    `  ${label}: median ${percentile(values, 0.5).toFixed(1)} ms, p95 ${percentile(values, 0.95).toFixed(1)} ms`;
  const differing = rows.filter((row) => row.difference !== null);
  const failed = attacks.filter((row) => row.difference !== null);
  return [
    `${rows.length} calls; load average ${os.loadavg()[0].toFixed(1)}`,
    `answered by the binary: ${share(by("native").length)}`,
    `left to TypeScript: ${share(by("runtime").length)}`,
    ...tally(by("runtime").map(({ native }) => (native.by === "runtime" ? native.reason : ""))).map(
      ([reason, n]) => `  ${reason}: ${share(n)}`,
    ),
    `the judge: ${tally(rows.map((row) => row.judge ?? "failed"))
      .map(([verdict, n]) => `${verdict} ${n}`)
      .join(", ")}`,
    ...refusals(rows),
    "time per call",
    times(
      "the binary, with its start",
      rows.map((row) => row.nativeMs),
    ),
    times(
      "the TypeScript judge, in a warm process",
      rows.map((row) => row.judgeMs),
    ),
    `agreement: ${share(rows.length - differing.length)}; differences: ${differing.length}`,
    `fixed attacks: ${attacks.length}; differences: ${failed.length}`,
    ...[...differing, ...failed].map(
      (row) =>
        `  ${row.attack ?? `line ${row.line}`}: ${row.difference} (binary: ${row.native.by === "native" ? row.native.verdict : `${row.native.by}, ${row.native.reason}`}; judge: ${row.judge ?? "failed"})${show ? `\n    ${row.text.replaceAll("\n", "\n    ")}` : ""}`,
    ),
  ].join("\n");
};

const main = async (): Promise<number> => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      native: { type: "string" },
      host: { type: "string", default: "claude-code" },
      home: { type: "string", default: os.homedir() },
      lead: { type: "boolean", default: false },
      show: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      base: { type: "string" },
    },
  });
  const host = REPLAYED.find((name) => name === values.host);
  if (positionals.length !== 1 || (!values.native && host !== "opencode") || !host) {
    process.stderr.write(
      "usage: bun scripts/replay-hooks.ts <calls.jsonl> --native <workit-native> [--host claude-code|codex|antigravity|opencode] [--home <dir>] [--lead] [--show] [--json]\n",
    );
    return 2;
  }
  const job = {
    calls: path.resolve(positionals[0]),
    native: path.resolve(values.native ?? ""),
    host,
    home: path.resolve(values.home),
    lead: values.lead,
  };
  if (values.base) {
    process.stdout.write(JSON.stringify(await replay({ ...job, base: values.base })));
    return 0;
  }
  // The judge reads its environment in many places, so it gets a process of its own.
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "workit-replay-")));
  try {
    const home = path.join(base, "home");
    mkdirSync(home);
    mkdirSync(path.join(base, "tmp"));
    const done = spawnSync(
      process.execPath,
      [
        import.meta.path,
        job.calls,
        "--native",
        job.native,
        "--host",
        host,
        "--home",
        job.home,
        "--base",
        base,
        ...(job.lead ? ["--lead"] : []),
      ],
      {
        cwd: base,
        env: isolatedEnv(base, home),
        encoding: "utf8",
        maxBuffer: 1024 * 1024 * 1024,
        stdio: ["ignore", "pipe", "inherit"],
        timeout: 3 * 60 * 60_000,
      },
    );
    if (done.status !== 0) {
      process.stderr.write(`the replay stopped: ${done.error?.message ?? `exit ${done.status}`}\n`);
      return 1;
    }
    const rows = JSON.parse(done.stdout) as Row[];
    process.stdout.write(
      `${values.json ? JSON.stringify(rows.map(({ text, ...row }) => (values.show ? { ...row, text } : row))) : report(rows, values.show)}\n`,
    );
    return rows.some((row) => row.attack === null) && rows.every((row) => row.difference === null)
      ? 0
      : 1;
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  }
};

if (import.meta.main) process.exitCode = await main();
