// `workit check` (design §2.1 S9, §2.2; D5, D14, D18): run a command and
// record what the CLI itself observed.
//
//   workit check <name> [--timeout <s>] [--task <id>] [--no-lease --reason <why>] [--json]   # the configured command
//   workit check [--name <n>] [--shell] [--heavy | --io] [--wait <dur> | --no-wait] [--timeout <s>] [--task <id>] [--json] -- <cmd…>
//
// - The command runs without a shell (with --shell, pass one command string).
//   Its combined output goes to a bounded, redacted log blob; the agent sees
//   only the last OUTPUT_LINES lines of it (the failing tail, never the head)
//   and one summary line naming the full log's path (#426). --full streams
//   the output as it runs instead (to stderr under --json, so stdout stays
//   one envelope).
// - The run is keyed to the code (HEAD, worktree tree key, base + patch-id)
//   and recorded as `observer:"workit_cli"` evidence: always in the ledger
//   (`type:"check"`), and in a task: --task, else the implicit task of the
//   current branch, created by this run when there is none (D3). Attestation stays null until a
//   host hook attests the run.
// - It is *configured* only when the name is in the check config
//   (.workit/checks.json, else detected ecosystem defaults) and argv is exactly
//   that name's command, run from the repo top; --shell runs never are. Only
//   configured runs satisfy gates; `workit check -- true` never does.
// - The tree key is taken before the run (again once a queued check gets its
//   lease) and after it: a worktree that changed meanwhile leaves stale
//   evidence (`modifiedWorktree`).
// - A heavy check (a named check listed in `resources.heavy` or configured
//   with its own `heavy`, default test/build; an ad-hoc one only with --heavy
//   or --io) first takes a machine-wide lease (core/resources.ts), queueing
//   shortest measured run first with aging for a free slot (#884; #608:
//   `workit lock cancel` ends the wait, a stuck holder is shown and can be
//   reaped). One whose last measured run is under 30 s, or a network-bound
//   one (`heavy: "io"`, --io), runs without a slot while the memory budget
//   and the pressure gate allow. On
//   Linux with a delegated user systemd runs in its own `systemd-run --user
//   --scope` with MemoryMax and CPUQuota. `--json` reports `lease` and `scope`.
//   `--no-lease` skips both and needs `--reason`, recorded as `noLease`.
//   Light checks (`resources.light`, default lint/typecheck/format) never
//   take it, nor does an ad-hoc formatter or file-scoped linter, even with
//   --heavy (check-config.ts lightCommand; #418). A queued check prints a
//   status line every 30 s (holder, position, elapsed, and an estimated wait
//   from the ledger's last measured runs) and waits `--wait <dur>` ("90",
//   "90s", "30m"), else `resources.wait` (default 30 min); at that limit it
//   re-queues once in the same place, printing the estimate, and gives up
//   only at the second limit, naming the exact retry command. `--no-wait`
//   gives up at once (#508).
//   `--timeout` bounds the whole check, the lease wait included (#645): a
//   queued check never outlives the timeout its caller set.
// - A red test run reruns only its failing files, once, within the same lease
//   and --timeout (core/check-rerun.ts), for advice: the check stays failed,
//   and files that pass alone are named as `flaky` in the output and the row.
// - The command runs on the Node the repo pins when the active one does not
//   match and a matching one is installed (core/check-node.ts).
// - Exit code: the command's own (4 on --timeout, on --no-wait with the lease
//   busy, or a lease wait that timed out, was cancelled or left less than
//   runFloorMs of --timeout to run, 2 on usage). Both timeouts exit 4 (the CLI
//   codes table has no free code, and any other code is a command's own):
//   `--json` tells them apart, `busy` with `data.lease` for the wait, `failed`
//   with `data.timedOut` for the command. When the
//   command passed but the evidence could not be recorded, the recording
//   error's code (busy 4, unavailable 5) so a green run is never mistaken for
//   recorded evidence.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CHECKS_FILE,
  checkRoot,
  lightCommand,
  loadCheckConfig,
  matchesNamedCheck,
  splitCommand,
  type CheckConfig,
  type CheckHeavy,
  type LightCommand,
} from "@workit-dev/core/src/check-config";
import {
  TAIL_LINES,
  redactLog,
  runCheckCommand,
  storeLog,
  tailLines,
} from "@workit-dev/core/src/checks";
import { nodeMismatch, type NodeMismatch } from "@workit-dev/core/src/check-node";
import { rerunFailures, type Rerun } from "@workit-dev/core/src/check-rerun";
import { runGit } from "@workit-dev/core/src/git/hide-unstaged";
import { headSha, worktreeSignal, worktreeTree } from "@workit-dev/core/src/git/rev";
import {
  MAX_LINE_BYTES,
  actorFromEnv,
  appendObserved,
  codeKey,
  storeRoot,
  type CodeKey,
  type StoredRow,
} from "@workit-dev/core/src/ledger";
import { emit, fail, ok, type EnvelopeCode, type Io } from "../output";
import { progressFor, type ProgressStep } from "../progress";
import { hostSessionFromEnv, STAMPING_HOSTS } from "@workit-dev/core/src/host-session";
import {
  acquireLease,
  describeHolder,
  formatWait,
  parseWait,
  firstNotice,
  heldLease,
  leaseDir,
  recordGroup,
  repoResources,
  resolveResourceSettings,
  SHORT_CHECK_MS,
  withGate,
  type AdmittedLane,
  type Budget,
  runScoped,
  scopePrefix,
  scopeSupport,
  updateLease,
  type HeldLease,
  type LeaseHolder,
  type QueueStatus,
  type Reclaimed,
  type ResourceSettings,
} from "@workit-dev/core/src/core/resources";
import { startHeartbeat } from "@workit-dev/core/src/core/heavy-lease";
import {
  describeEstimate,
  estimateWait,
  holdLimit,
  ledgerDurations,
  type WaitEstimate,
} from "@workit-dev/core/src/core/heavy-eta";
import { announce, BACKGROUND_HINT } from "./forge-common";
import { configDir } from "@workit-dev/core/src/core/workit-paths.mjs";
import { newestCheckOnTree } from "@workit-dev/core/src/ledger-queries";
import { GitStopped, gitStops } from "@workit-dev/core/src/git/run";

const USAGE =
  'workit check [--list] | workit check <name> [--full] [--force] [--io] [--wait <dur> | --no-wait] [--no-lease --reason "<why>"] | workit check [--name <n>] [--shell] [--heavy | --io] [--full] [--wait <dur> | --no-wait] [--timeout <s>] [--task <id>] [--json] -- <cmd…>';
/**
 * Output lines a check prints by default: enough for a compiler error or a
 * failing test with its stack, far below a build log (#426). --full streams all.
 */
export const OUTPUT_LINES = 60;
/**
 * A check whose lease wait left it less than this of its --timeout (at most a
 * quarter of it) gives up as a wait timeout instead of starting a command it
 * would kill at once.
 */
const MIN_RUN_MS = 10_000;
const runFloorMs = (timeoutMs: number): number => Math.min(MIN_RUN_MS, Math.floor(timeoutMs / 4));
/** Lease age bound for a check without --timeout, where the holder cannot be identified. */
const MAX_UNVERIFIED_RUN_MS = 6 * 3_600_000;

/** How often a running check says it is still running, so a host never sees silence (#645). */
const CHECK_STATUS_MS = 60_000;
/**
 * Signals that mean the caller stopped the check (a host's tool timeout,
 * Ctrl-C, a closed terminal): the run is `interrupted`, absent evidence, not
 * a failure of the code.
 */
const INTERRUPT_SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Did the command die of `signal` (workit forwards it to the group)? A shell
 * or wrapper reports that death as exit 128 plus the signal number.
 */
const diedOf = (
  result: { signal: string | null; exitCode: number },
  signal: NodeJS.Signals,
): boolean =>
  result.signal === signal || result.exitCode === 128 + (os.constants.signals[signal] ?? 0);

/** Note the first interrupt signal workit receives until the returned stop is called. */
function watchInterrupts(): { received: () => NodeJS.Signals | null; stop: () => void } {
  let received: NodeJS.Signals | null = null;
  const onSignal = (signal: NodeJS.Signals) => {
    received ??= signal;
  };
  for (const signal of INTERRUPT_SIGNALS) process.on(signal, onSignal);
  return {
    received: () => received,
    stop: () => {
      for (const signal of INTERRUPT_SIGNALS) process.off(signal, onSignal);
    },
  };
}

/** Tail lines kept on the task record (the envelope carries TAIL_LINES). */
const RECORD_TAIL_LINES = 20;
const RECORD_TAIL_CHARS = 200;

type Options = {
  name: string | null;
  shell: boolean;
  heavy: boolean;
  /** A network-bound run (#884): it takes the lease path, without a CPU slot while memory allows. */
  io: boolean;
  /** Stream the child's output as it runs instead of printing its tail. */
  full: boolean;
  /** List the configured checks instead of running one. */
  list: boolean;
  /** Run the command even when a passing run of the same tree and argv can be reused. */
  force: boolean;
  noLease: boolean;
  /** Why the run skips the lease; required with --no-lease. */
  reason: string | null;
  /** The lease wait (ms): --wait, 0 for --no-wait; null keeps resources.wait. */
  waitMs: number | null;
  timeoutMs: number;
  task: string | null;
  base: string | null;
  positionals: string[];
  command: string[] | null;
};

function parse(argv: readonly string[]): Options | Error {
  const split = argv.indexOf("--");
  const head = split >= 0 ? argv.slice(0, split) : [...argv];
  const options: Options = {
    name: null,
    shell: false,
    heavy: false,
    io: false,
    full: false,
    list: false,
    force: false,
    noLease: false,
    reason: null,
    waitMs: null,
    timeoutMs: 0,
    task: null,
    base: null,
    positionals: [],
    command: split >= 0 ? argv.slice(split + 1) : null,
  };
  let noWait = false;
  for (let index = 0; index < head.length; index += 1) {
    const arg = head[index];
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? arg.split(/=(.*)/su) : [arg];
    const value = (): string | Error => {
      const next = inline ?? head[++index];
      return next === undefined || (inline === undefined && next.startsWith("--"))
        ? new Error(`${flag} requires a value`)
        : next;
    };
    if (flag === "--json") continue;
    if (flag === "--list") {
      options.list = true;
      continue;
    }
    if (flag === "--shell" || flag === "--full" || flag === "--force") {
      if (flag === "--shell") options.shell = true;
      else if (flag === "--force") options.force = true;
      else options.full = true;
      continue;
    }
    if (flag === "--heavy" || flag === "--io" || flag === "--no-lease") {
      if (flag === "--heavy") options.heavy = true;
      else if (flag === "--io") options.io = true;
      else options.noLease = true;
      continue;
    }
    if (flag === "--no-wait") {
      if (options.waitMs !== null && !noWait) return new Error("--no-wait goes without --wait");
      noWait = true;
      options.waitMs = 0;
      continue;
    }
    if (
      flag === "--name" ||
      flag === "--task" ||
      flag === "--base" ||
      flag === "--timeout" ||
      flag === "--wait" ||
      flag === "--reason"
    ) {
      const got = value();
      if (got instanceof Error) return got;
      if (flag === "--name") options.name = got;
      else if (flag === "--reason") options.reason = got.trim() || null;
      else if (flag === "--wait") {
        if (noWait) return new Error("--no-wait goes without --wait");
        const waitMs = parseWait(got);
        if (waitMs === null)
          return new Error('--wait must be seconds or a duration ("90", "90s", "30m", "1h")');
        options.waitMs = waitMs;
      } else if (flag === "--task") options.task = got;
      else if (flag === "--base") options.base = got;
      else {
        const seconds = Number(got);
        if (!Number.isFinite(seconds) || seconds <= 0)
          return new Error("--timeout must be a positive number of seconds");
        options.timeoutMs = Math.round(seconds * 1000);
      }
      continue;
    }
    if (arg.startsWith("-")) return new Error(`unknown option ${arg}`);
    options.positionals.push(arg);
  }
  if (options.noLease && !options.reason)
    return new Error(
      '--no-lease needs --reason "<why>": heavy commands share one machine-wide lease so parallel agents cannot exhaust memory and CPU',
    );
  if (options.reason && !options.noLease) return new Error("--reason goes with --no-lease");
  if (options.io && options.noLease) return new Error("--io goes without --no-lease");
  return options;
}

const posix = (value: string): string => value.split(path.sep).join("/") || ".";

type TaskOutcome = {
  task: { id: string; created: boolean } | null;
  note: string | null;
  evidenceId: string | null;
  error: { code: EnvelopeCode; message: string } | null;
};

const ENGINE_CODES: Record<string, EnvelopeCode> = {
  busy: "busy",
  not_found: "not_found",
  invalid_input: "invalid_input",
  permission_denied: "blocked",
};

async function recordInTask(
  io: Io,
  storeDir: string,
  requested: string | null,
  observation: Record<string, unknown>,
): Promise<TaskOutcome> {
  const empty: TaskOutcome = {
    task: null,
    note: null,
    evidenceId: null,
    error: null,
  };
  // The engine pulls zod; load it only here.
  const { TaskStore, WorkitCore } = await import("@workit-dev/core/src/core");
  const store = new TaskStore(storeDir);
  let taskId = requested;
  let created = false;
  if (!taskId) {
    // The implicit task of this branch (D3): created by its first recording.
    const actor = hostSessionFromEnv(io.env).session ?? "cli";
    const found = store.implicitTask({
      provenance: {
        kind: "host_observed",
        host: "workit_cli",
        session: { kind: "host", host: "workit_cli", handle: actor },
        workerId: null,
      },
    });
    if (!found.ok || !found.data)
      return {
        ...empty,
        note: "the task store is unavailable; recorded to the ledger only",
        error: {
          code: !found.ok && found.code === "busy" ? "busy" : "unavailable",
          message: found.ok ? "task store: no task" : `task store: ${found.code}: ${found.error}`,
        },
      };
    taskId = found.data.task.id;
    created = found.data.created;
  }
  const core = new WorkitCore(store, {
    root: store.root,
    caller: { host: "workit_cli", actor: hostSessionFromEnv(io.env).session ?? "cli" },
    provenanceKind: "host_observed",
    capabilities: [],
    constraints: [],
    now: () => new Date().toISOString(),
  });
  const recorded = core.observeCheck({
    taskId,
    observation: observation as Parameters<typeof core.observeCheck>[0]["observation"],
  });
  if (!recorded.ok)
    return {
      ...empty,
      task: { id: taskId, created },
      error: {
        code: ENGINE_CODES[recorded.code] ?? "unavailable",
        message: `${recorded.code}: ${recorded.error}`,
      },
    };
  return { ...empty, task: { id: taskId, created }, evidenceId: recorded.data.id };
}

/**
 * The run a configured check may reuse instead of spawning again (#1053): the
 * last run of the same check, argv and directory on this exact tree, when it
 * passed on a clean tree without changing it. A later failure on the tree wins.
 */
function reusablePass(
  cwd: string,
  want: { name: string; argv: readonly string[]; cwd: string; tree: string },
): StoredRow | null {
  const argv = JSON.stringify(boundedArgv(want.argv).argv);
  const read = newestCheckOnTree(
    cwd,
    want.name,
    want.tree,
    (row) =>
      row.configured === true &&
      row.shell !== true &&
      row.cwd === want.cwd &&
      JSON.stringify(row.argv) === argv,
  );
  const last = read.ok ? read.value : null;
  return last?.result === "passed" &&
    last.exitCode === 0 &&
    last.timedOut !== true &&
    last.dirty === false &&
    last.modifiedWorktree !== true
    ? last
    : null;
}

/** Environment variables that change how checks run; recorded by name and value. */
const FINGERPRINT_VARS = ["CI", "NODE_ENV", "npm_config_script_shell", "NODE_OPTIONS", "SHELL"];

/** A minimal environment fingerprint for the observation (values redacted, bounded). */
function environmentFingerprint(env: NodeJS.ProcessEnv) {
  const vars: Record<string, string | null> = {};
  for (const name of FINGERPRINT_VARS) {
    const value = env[name];
    vars[name] = value === undefined ? null : redactLog(value).slice(0, 200);
  }
  return { platform: process.platform, arch: process.arch, vars };
}

/** A ledger row stays under MAX_LINE_BYTES: long argv entries are cut. */
function boundedArgv(argv: readonly string[]): { argv: string[]; truncated: boolean } {
  let cut = argv.map((item) => (item.length > 200 ? `${item.slice(0, 200)}…` : item));
  if (cut.length > 24) cut = [...cut.slice(0, 24), `… ${argv.length - 24} more`];
  const truncated = cut.length !== argv.length || cut.some((item, index) => item !== argv[index]);
  return { argv: cut, truncated };
}

const ANSI_COLOR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

// Warning lines of common tools, anchored at the line start so prose that only
// contains the word is not counted: oxlint/rustc "warning[...]:" and "warning:", eslint stylish
// "3:5  warning  ...", piped oxlint/gcc "a.js:1:7: warning ...", tsc "warning TS6133", "⚠", "npm WARN"/"npm warn"/"WARN ", maven "[WARNING]", bun "warn:".
const WARNING_LINE =
  /^\s*(?:⚠|\[(?:WARN|WARNING|warn|warning)\]|(?:npm\s+)?(?:WARN\s|warn\s)|warn(?:ing)?(?:\[[^\]]*\])?:|\d+:\d+\s+warning\s|\S+\(\d+,\d+\):\s*warning\s|\S+:\d+:\d+:\s*warning\b)/;
// "warning: no warnings found", "warn: 0 warnings": a statement that there are none.
const NO_WARNINGS = /\b(?:no|0|zero|none)\s+warnings?\b/i;

/** How many lines of a check's output are tool warnings (a green check can still print them). */
export function countWarnings(log: string): number {
  return redactLog(log)
    .replace(ANSI_COLOR, "")
    .split("\n")
    .filter((line) => WARNING_LINE.test(line) && !NO_WARNINGS.test(line)).length;
}

/** The child's last stderr lines the bounded output always shows. */
const STDERR_TAIL_LINES = 10;
/** How much of the child's stderr is kept for that tail. */
const STDERR_KEEP_CHARS = 64 * 1024;

/** A line that names a failing test or error (Bun `(fail) name`, `FAIL`, `✗`, `error:`). */
const FAILURE_LINE = /^\s*(?:\(fail\)|FAIL\b|✗|error:)/u;
/** Failure marker lines listed from the omitted head. */
const MAX_FAILURE_LINES = 15;

/**
 * The last `lines` lines of a check's output, after one line saying how many
 * earlier ones were left out: a failure shows its failing tail, never the head.
 * stdout and stderr arrive on separate pipes, so under load the error a child
 * printed last can sit earlier in the merged log; the last stderr lines
 * (`stderr`) missing from the tail are shown after it, within the same budget.
 */
export function boundedOutput(log: string, lines: number, stderr = "", failed = false): string {
  const all = tailLines(log, Number.MAX_SAFE_INTEGER);
  if (all.length === 0) return "";
  // A failing run also lists the failure markers its omitted head holds.
  const markers = failed ? [...new Set(all.filter((line) => FAILURE_LINE.test(line)))] : [];
  const listed = markers.slice(0, MAX_FAILURE_LINES);
  const more = markers.length - listed.length;
  const failureRoom = listed.length ? listed.length + 2 + (more > 0 ? 1 : 0) : 0;
  let shown = all.slice(-Math.max(1, lines - failureRoom));
  const errors = tailLines(redactLog(stderr), STDERR_TAIL_LINES);
  let missing: string[] = [];
  if (errors.length) {
    const tail = new Set(shown);
    if (errors.some((line) => !tail.has(line))) {
      // Room for the stderr lines and their header, plus the omitted-lines header.
      shown = all.slice(-Math.max(1, lines - failureRoom - errors.length - 2));
      const kept = new Set(shown);
      missing = errors.filter((line) => !kept.has(line));
    }
  }
  const omitted = all.length - shown.length;
  const inTail = new Set([...shown, ...missing]);
  const failures = listed.filter((line) => !inTail.has(line));
  const failureFooter = failures.length
    ? `… failures from the omitted lines:\n${failures.join("\n")}\n${more > 0 ? `+${more} more failures in the log\n` : ""}`
    : "";
  const footer = missing.length
    ? `… the last stderr lines, which the merged log holds earlier:\n${missing.join("\n")}\n`
    : "";
  return `${omitted ? `… ${omitted} earlier line${omitted === 1 ? "" : "s"} omitted (the full log is named below; --full streams it)\n` : ""}${failureFooter}${shown.join("\n")}\n${footer}`;
}

/** `resources` of the workspaces.json entry matching `cwd`, read from io.env's config dir. */
export async function workspaceResources(
  io: Io,
): Promise<{ value: unknown; warning: string | null }> {
  const env = io.env;
  const dir = configDir(env);
  try {
    const { resolveWorkspaceFrom } = await import("@workit-dev/core/src/core/workspaces");
    const workspace = resolveWorkspaceFrom(
      io.cwd,
      dir,
      env.WORKIT_WORKSPACE_NAME?.trim() || undefined,
    ) as Record<string, unknown> | null;
    return { value: workspace?.resources, warning: null };
  } catch (error) {
    return { value: undefined, warning: `workspaces.json: ${(error as Error).message}` };
  }
}

type LeaseReport = {
  slot: number | null;
  waitedMs: number;
  /** The first holder this run waited on; null when the lease was free. */
  holder: LeaseHolder | null;
  reclaimed: Reclaimed[];
  /** Set when an outer heavy check already holds the lease for this process tree. */
  inherited: boolean;
  /** Run without a slot (#884): a short measured check, or a network-bound one; null took a slot. */
  admitted: AdmittedLane | null;
};
type ScopeReport =
  | { unit: string; memoryMax: string; cpuQuota: string }
  | { unit: string | null; reason: string };

type HeavyRun = {
  lease: HeldLease | null;
  leaseReport: LeaseReport | null;
  scope: ScopeReport;
  /** The prefix that starts the next run in a scope of its own name; null runs it plainly. */
  wrapper: (() => string[]) | null;
  env: NodeJS.ProcessEnv;
};

/**
 * How long a wait that reached its limit keeps queueing (once): the limit
 * again, within what --timeout leaves a run; 0 when that is nothing.
 */
export function requeueMs(waitMs: number, timeoutMs: number, waitedMs: number): number {
  if (timeoutMs <= 0) return waitMs;
  return Math.max(0, Math.min(waitMs, timeoutMs - waitedMs - runFloorMs(timeoutMs)));
}

/** A wait that never measured the holders' runs suggests this --wait. */
const RETRY_WAIT_MS = 30 * 60_000;
/** The shortest --wait a retry suggests. */
const MIN_RETRY_WAIT_MS = 5 * 60_000;

/** The --wait a retry suggests: half again the estimated wait, else the limit it reached. */
export function retryWaitMs(estimate: WaitEstimate, waitMs: number): number {
  if (estimate.ms) return Math.max(MIN_RETRY_WAIT_MS, Math.ceil(estimate.ms * 1.5));
  return waitMs > 0 ? waitMs : RETRY_WAIT_MS;
}

/** One word of a retry command, single-quoted unless plain (POSIX shells and PowerShell read it alike). */
export const shellWord = (word: string): string =>
  /^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

/** `argv` (a `workit check` invocation in `cwd`) again, its wait replaced by `--wait <minutes>m`. */
export function retryCommand(argv: readonly string[], cwd: string, waitMs: number): string {
  const split = argv.indexOf("--");
  const head = split >= 0 ? argv.slice(0, split) : [...argv];
  const kept: string[] = [];
  for (let index = 0; index < head.length; index += 1) {
    const arg = head[index];
    if (arg === "--no-wait" || arg.startsWith("--wait=")) continue;
    if (arg === "--wait") {
      index += 1;
      continue;
    }
    kept.push(arg);
  }
  const wait = ["--wait", `${Math.ceil(waitMs / 60_000)}m`];
  const words = [
    "workit",
    "check",
    "--cwd",
    cwd,
    ...kept,
    ...wait,
    ...(split >= 0 ? argv.slice(split) : []),
  ];
  return words.map(shellWord).join(" ");
}

/** The argv of a --shell command string, or null when it uses shell syntax. */
const shellArgv = (text: string): string[] | null => {
  const argv = splitCommand(text);
  return argv instanceof Error ? null : argv;
};

/** "queued behind test, pid 12, session s1, 28m 12s, /wt" for a gave-up wait (#608). */
export function queuedBehind(holders: LeaseHolder[], position: number): string {
  const ahead = position - 1;
  const waiters = ahead > 0 ? `${ahead} waiter${ahead === 1 ? "" : "s"} ahead` : "";
  if (!holders.length) return `queued behind ${waiters || "nobody"}`;
  return `queued behind ${holders.map((holder) => describeHolder(holder)).join("; ")}${waiters ? `, then ${waiters}` : ""}`;
}

/**
 * "; test, pid 12 is another checkout's run (/wt/b), not this check's: …" for
 * each heavy check holding the lease in another checkout (another git top
 * level, nested or not). Subagents share one
 * session id, so a holder's session can be this caller's own; its checkout
 * tells the runs apart (retro C20).
 */
function otherCheckoutNote(holders: readonly LeaseHolder[], top: string): string {
  // By git top level, not path containment: a worktree nested in this one
  // (`.claude/worktrees/x`) is another checkout.
  const others = holders.filter((holder) => !holder.kind && checkRoot(holder.cwd) !== top);
  if (!others.length) return "";
  const named = others
    .map((holder) => `${holder.check}, pid ${holder.pid} is another checkout's run (${holder.cwd})`)
    .join("; ");
  return `; ${named}, not this check's: this check runs its own command in ${top}`;
}

/** A ledger row naming a holder whose slot was freed while it still ran (#608). */
export function recordReaped(
  io: Io,
  holder: LeaseHolder & { reason: string },
  by: "auto" | "lock reap",
) {
  return appendObserved(io.cwd, {
    type: "lease.reaped",
    actor: actorFromEnv(io.env),
    by,
    pid: holder.pid,
    session: holder.session,
    check: holder.check,
    cwd: holder.cwd,
    startedAt: holder.startedAt,
    reason: holder.reason,
  });
}

/** Name each slot an acquire reclaimed, and record a reaped live holder (#608). */
function noteReclaimed(io: Io, reclaimed: readonly Reclaimed[]) {
  for (const stale of reclaimed) {
    io.stderr(
      `workit: reclaimed a ${stale.reaped ? "stuck" : "stale"} heavy-check lease (${stale.reason}): ${describeHolder(stale)}\n`,
    );
    if (stale.reaped) recordReaped(io, stale, "auto");
  }
}

/**
 * Take the machine lease (or reuse an outer run's) and pick the scope for a
 * heavy check. A number is the exit code when the wait timed out or was cancelled.
 */
async function prepareHeavy(
  io: Io,
  settings: ResourceSettings,
  budget: Budget,
  label: string,
  runCwd: string,
  /** The checkout this check runs in: a holder elsewhere is named as another checkout's run. */
  top: string,
  timeoutMs: number,
  retry: (waitMs: number) => string,
  /** A network-bound check (`heavy: "io"`, --io; #884). */
  network = false,
): Promise<HeavyRun | number> {
  // The wait is the check's own --timeout when that is shorter (#645).
  const waitByTimeout = timeoutMs > 0 && settings.waitMs >= timeoutMs;
  const waitSource = waitByTimeout ? "its --timeout" : "--wait <dur> sets it";
  const session = hostSessionFromEnv(io.env).session;
  const dir = leaseDir(io.env);
  const outer = heldLease(dir, io.env.WORKIT_LEASE);
  if (outer)
    return {
      lease: null,
      leaseReport: {
        slot: null,
        waitedMs: 0,
        holder: null,
        reclaimed: [],
        inherited: true,
        admitted: null,
      },
      scope: { unit: outer.scope, reason: "inherited from the outer heavy check" },
      wrapper: null,
      env: io.env,
    };
  const progress = progressFor(io);
  let waiting: ProgressStep | null = null;
  const durationOf = ledgerDurations();
  const estimateFor = (status: Pick<QueueStatus, "holders" | "aheadOf">) =>
    estimateWait({
      slots: settings.slots,
      holders: status.holders,
      ahead: status.aheadOf,
      durationOf,
    });
  let lastEstimate: WaitEstimate | null = null;
  const measuredMs = durationOf({ check: label, cwd: runCwd });
  const acquired = await acquireLease({
    dir,
    slots: settings.slots,
    // This checkout's own budget and weights, never another checkout's (#857 follow-up).
    budget,
    check: label,
    cwd: runCwd,
    session,
    waitMs: settings.waitMs,
    pollMs: 1000,
    // Where the holder cannot be identified (no process start time), its
    // lease ends with the check's timeout, else after MAX_UNVERIFIED_RUN_MS.
    maxAgeMs: (timeoutMs || MAX_UNVERIFIED_RUN_MS) + 60_000,
    // A check that measured 25 min is not stuck at 15 (#705 follow-up).
    maxHoldMs: settings.maxHoldMs,
    holdMs: holdLimit(measuredMs, settings.maxHoldMs),
    // #884: shorter measured runs are served first, and one under 30 s or a
    // network-bound one runs without a slot while memory allows.
    expectedMs: measuredMs,
    io: network,
    // #645: a wait bounded by the check's --timeout, or --no-wait, never re-queues.
    ...(settings.waitMs > 0 && !waitByTimeout
      ? {
          onLimit: (status: QueueStatus) => {
            const more = requeueMs(settings.waitMs, timeoutMs, status.waitedMs);
            if (more <= 0) return 0;
            lastEstimate = estimateFor(status);
            const holders = status.holders.map((holder) => describeHolder(holder)).join("; ");
            const text = `waited ${formatWait(status.waitedMs)} for the heavy-check lease at queue position ${status.position}: re-queued once in the same place for up to ${formatWait(more)} more; ${describeEstimate(lastEstimate)}; held by ${holders || "nobody; waiters ahead"}`;
            if (waiting) waiting.label(text);
            io.stderr(`workit: ${text}\n`);
            return more;
          },
        }
      : {}),
    onStatus: (status) => {
      const slots = `${settings.slots} slot${settings.slots === 1 ? "" : "s"}`;
      const holders = status.holders.map((holder) => describeHolder(holder)).join("; ");
      const estimate = describeEstimate(estimateFor(status));
      if (progress.mode === "spinner") {
        const text = `Waiting for the heavy-check lease: held by ${holders || "nobody; waiters ahead"}${otherCheckoutNote(status.holders, top)}, queue position ${status.position}, ${estimate}`;
        if (waiting) waiting.label(text);
        else waiting = progress.start(text);
        return;
      }
      io.stderr(
        status.first
          ? `workit: waiting for the heavy-check lease (${slots}): held by ${holders || "nobody; waiters ahead"}${otherCheckoutNote(status.holders, top)}; queued at position ${status.position}, waiting up to ${formatWait(settings.waitMs)} (${waitSource})${settings.waitMs > 0 && !waitByTimeout ? ", then once more in the same place" : ""}; ${estimate}\n`
          : `workit: still queued for the heavy-check lease: position ${status.position}, ${formatWait(status.waitedMs)} waited, ${estimate}; held by ${holders || "nobody; waiters ahead"}\n`,
      );
    },
  });
  (waiting as ProgressStep | null)?.end(acquired.ok ? "done" : "failed");
  if (!acquired.ok && acquired.reason === "cancelled") {
    emit(
      io,
      fail(
        "busy",
        `cancelled while queued for the heavy-check lease after ${formatWait(acquired.waitedMs)} (${acquired.by}); the check did not run`,
        {
          data: { lease: { cancelled: true, by: acquired.by, waitedMs: acquired.waitedMs } },
          unblock: `workit check ${label} (run it again when you want it)`,
        },
      ),
    );
    return 4;
  }
  if (!acquired.ok && acquired.reason === "timeout") {
    const holders = acquired.holders.map((holder) => describeHolder(holder)).join("; ");
    const waited = formatWait(acquired.waitedMs);
    const behind = `${queuedBehind(acquired.holders, acquired.position)}${otherCheckoutNote(acquired.holders, top)}`;
    const stuck = acquired.holders.some((holder) => holder.stuck);
    const requeued = acquired.requeuedAfterMs;
    const estimate = lastEstimate ?? estimateFor({ holders: acquired.holders, aheadOf: [] });
    const command = retry(retryWaitMs(estimate, settings.waitMs));
    emit(
      io,
      fail(
        "busy",
        settings.waitMs === 0
          ? `the heavy-check lease is busy (--no-wait): ${behind}`
          : waitByTimeout
            ? `the heavy-check lease stayed busy for ${waited}, the check's whole --timeout (position ${acquired.position} in the queue); the check did not run: ${behind}`
            : `the heavy-check lease stayed busy for ${waited}${requeued === null ? "" : ` (re-queued once after ${formatWait(requeued)})`}, position ${acquired.position} in the queue; the check did not run: ${behind}; ${describeEstimate(estimate)}`,
        {
          data: {
            lease: {
              waitedMs: acquired.waitedMs,
              holders: acquired.holders,
              position: acquired.position,
              queuedBehind: queuedBehind(acquired.holders, acquired.position),
              requeuedAfterMs: requeued,
              estimatedWaitMs: estimate.ms,
              retry: command,
            },
          },
          unblock: stuck
            ? `workit lock reap (a holder looks stuck), then run it again: ${command}`
            : waitByTimeout
              ? `the lease wait counts toward --timeout: run it again with a longer --timeout (in a background shell when the host's tool timeout is shorter), or once ${holders || "the waiters ahead"} finish`
              : `run it again, queueing for the estimated wait: ${command}`,
        },
      ),
    );
    return 4;
  }
  if (acquired.ok && timeoutMs > 0 && timeoutMs - acquired.lease.waitedMs < runFloorMs(timeoutMs)) {
    const left = Math.max(0, timeoutMs - acquired.lease.waitedMs);
    // Its acquire may have freed a stuck holder: say so and record it, as a run would.
    noteReclaimed(io, acquired.lease.reclaimed);
    acquired.lease.release();
    emit(
      io,
      fail(
        "busy",
        `the heavy-check lease freed after ${formatWait(acquired.lease.waitedMs)} of the check's ${formatWait(timeoutMs)} --timeout, leaving ${formatWait(left)}, less than the ${formatWait(runFloorMs(timeoutMs))} a run needs; the check did not run`,
        {
          data: { lease: { waitedMs: acquired.lease.waitedMs, leftMs: left, starved: true } },
          unblock:
            "the lease wait counts toward --timeout: run it again with a longer --timeout (in a background shell when the host's tool timeout is shorter)",
        },
      ),
    );
    return 4;
  }
  let lease: HeldLease | null = null;
  if (acquired.ok) lease = acquired.lease;
  // Fail open: an unwritable state dir must not stop the check.
  else io.stderr(`workit: running without the heavy-check lease: ${acquired.error}\n`);
  if (lease?.admitted)
    io.stderr(
      lease.admitted === "io"
        ? "workit: running without a heavy-check slot: a network-bound check (io) takes only its memory from the budget\n"
        : `workit: running without a heavy-check slot: its last measured run took ${formatWait(measuredMs ?? 0)}, under ${formatWait(SHORT_CHECK_MS)}, and its memory fits the budget\n`,
    );
  noteReclaimed(io, lease?.reclaimed ?? []);
  const leaseReport: LeaseReport | null = lease
    ? {
        slot: lease.slot,
        waitedMs: lease.waitedMs,
        holder: lease.waitedOn[0] ?? null,
        reclaimed: lease.reclaimed,
        inherited: false,
        admitted: lease.admitted ?? null,
      }
    : null;
  const env = lease ? { ...io.env, WORKIT_LEASE: lease.record.id } : io.env;
  const support = settings.scope
    ? scopeSupport(io.env)
    : ({ ok: false, reason: "resources.scope is false" } as const);
  if (!support.ok) {
    if (settings.scope && firstNotice(io.env, session, "no-scope"))
      io.stderr(
        `workit: heavy checks run without a memory/CPU limit here: ${support.reason} (said once per session)\n`,
      );
    return {
      lease,
      leaseReport,
      scope: { unit: null, reason: support.reason },
      wrapper: null,
      env,
    };
  }
  const name = `workit-check-${(lease?.record.id ?? randomUUID()).slice(0, 8)}-${process.pid}`;
  const scope = {
    unit: `${name}.scope`,
    memoryMax: settings.memoryMax,
    cpuQuota: settings.cpuQuota,
  };
  let runs = 0;
  return {
    lease,
    leaseReport,
    scope,
    wrapper: () => {
      runs += 1;
      const unit = runs === 1 ? name : `${name}-${runs}`;
      scope.unit = `${unit}.scope`;
      if (lease) updateLease(lease, { scope: scope.unit });
      return scopePrefix(unit, settings);
    },
    env,
  };
}

/** "workit: running on Node 24.1.0: …" before the run; null when the active Node stays. */
const nodeSwitchNote = (node: NodeMismatch | null): string | null =>
  node?.env
    ? `running on Node ${node.version}: ${node.source} pins ${node.pinned}, and the active one is ${node.active}`
    : null;

/** Why a failed check may be the wrong Node's fault; null when it ran on a matching one. */
const nodeMissingNote = (node: NodeMismatch | null): string | null =>
  node && !node.env
    ? `this ran on Node ${node.active}, but ${node.source} pins ${node.pinned} and no matching one is installed (fnm, nvm, volta, mise)`
    : null;

/** What the rerun of a failed check's files suggests; never that the check passed. */
function rerunAdvice({ flaky, failed }: Rerun, treeChanged = false): string {
  if (!flaky.length && !failed.length)
    return "workit: the rerun of the failing files did not finish, so it says nothing about them\n";
  if (treeChanged) {
    const passes = flaky.length
      ? `workit: ${flaky.join(", ")} passed when run alone, but the worktree changed during the run, so that does not prove it is flaky\n`
      : "";
    return failed.length
      ? `${passes}workit: ${failed.join(", ")} ${failed.length === 1 ? "fails" : "fail"} alone too; the output above is from that rerun\n`
      : passes;
  }
  const passes = flaky.length
    ? `workit: likely flaky: ${flaky.join(", ")} passed when run alone\n`
    : "";
  return failed.length
    ? `${passes}workit: ${failed.join(", ")} ${failed.length === 1 ? "fails" : "fail"} alone too; the output above is from that rerun\n`
    : `${passes}workit: the check still failed. Do not rerun the suite: push, and let CI decide (without CI, rerun it)\n`;
}

/**
 * The io of a running group, with the members whose pass counts for no tree:
 * its members leave the unbound-run note to the group.
 */
const grouped = new WeakMap<Io, string[]>();

/**
 * On a stamping host, a run no hook stamp named (a `workit` inside `bash -c`,
 * a script or a substitution) is bound to no agent: no verdict is held to it
 * or cleared by it (#972). Say so once, after the run, with the plain call.
 */
function unboundNote(io: Io, name: string | null): void {
  if (io.agentFrom !== "none" || !STAMPING_HOSTS.has(hostSessionFromEnv(io.env).host ?? "")) return;
  io.stderr(
    `note: no hook stamp named this run's caller, so it is bound to no agent: no verdict is held to it or cleared by it; rerun it as a plain \`workit check ${name ?? "--name <name> -- <command>"}\` (not inside bash -c, a script or a substitution)\n`,
  );
}

/**
 * `workit check <group>`: run each member of a configured group (the `ci` group
 * is what CI runs) as its own recorded check, light ones first so they never
 * wait behind a heavy member's lease, and fail naming the members that failed.
 */
async function runGroup(
  io: Io,
  argv: string[],
  group: string,
  members: string[],
  config: CheckConfig,
): Promise<number> {
  const workspace = await workspaceResources(io);
  const { settings } = resolveResourceSettings([
    { label: "workspaces.json", trust: "machine", value: workspace.value },
    { label: CHECKS_FILE, trust: "repo", value: repoResources(config) },
  ]);
  const isHeavy = (name: string) =>
    settings.heavy.includes(name) ||
    config.checks.some((check) => check.name === name && check.heavy !== undefined);
  const ordered = [...members.filter((m) => !isHeavy(m)), ...members.filter(isHeavy)];
  // The group name is the only positional; every other token is a flag (or its value) each member takes.
  const passthrough = argv.filter((arg) => arg !== group);
  const failed: string[] = [];
  // A caller that stopped one member stopped the group: the rest never start.
  const interrupts = watchInterrupts();
  const uncounted: string[] = [];
  grouped.set(io, uncounted);
  try {
    for (const member of ordered) {
      io.stderr(
        `workit: check ${group}: running ${member} (${ordered.indexOf(member) + 1}/${ordered.length})\n`,
      );
      const code = await run([member, ...passthrough], io);
      const signal = interrupts.received();
      if (signal) {
        io.stderr(`workit: check ${group}: interrupted by ${signal} during ${member}; stopped\n`);
        return code;
      }
      if (code !== 0) failed.push(member);
    }
  } finally {
    interrupts.stop();
  }
  unboundNote(io, group);
  if (failed.length) {
    io.stderr(
      `workit: check ${group}: FAILED ${failed.join(", ")} (${ordered.length - failed.length}/${ordered.length} passed)\n`,
    );
    return 1;
  }
  if (uncounted.length) {
    io.stderr(
      `workit: check ${group}: ${ordered.length} passed, but not as evidence: ${uncounted.join(", ")} (the reason is above)\n`,
    );
    return 0;
  }
  io.stderr(`workit: check ${group}: all ${ordered.length} passed (${ordered.join(", ")})\n`);
  return 0;
}

/**
 * `workit check --list` (and bare `workit check`): the configured check names
 * with their commands, and the groups, so an agent never guesses a name.
 */
function listChecks(io: Io, config: CheckConfig): number {
  if (config.error)
    return emit(io, fail("invalid_input", `check config is invalid: ${config.error}`));
  const checks = config.checks.map((item) => ({ name: item.name, argv: item.argv }));
  return emit(io, ok({ source: config.source, checks, groups: config.groups }), () => {
    if (!checks.length)
      return `no configured checks (source: ${config.source}); add {"checks":{"test":"<command>"}} to ${CHECKS_FILE}`;
    const width = Math.max(...checks.map((item) => item.name.length));
    return [
      `configured checks (${config.source}); run one with workit check <name>:`,
      ...checks.map((item) => `  ${item.name.padEnd(width)}  ${item.argv.join(" ")}`),
      ...Object.entries(config.groups).map(
        ([group, members]) => `  ${group.padEnd(width)}  group: ${members.join(", ")}`,
      ),
    ];
  });
}

/** The line a caller-stopped check prints, so an agent backgrounds it instead of rerunning it in the foreground. */
export const interruptedHint = (signal: string): string =>
  `interrupted by ${signal} (the caller stopped it, likely a tool timeout): run long checks in the background`;

/** How often a read of the tree starts over because a commit moved HEAD under it. */
const SETTLE_TRIES = 4;

/** `read` with HEAD the same before and after it; the last try, not `still`, when it keeps moving. */
function withStillHead<T>(cwd: string, read: () => T): { value: T; still: boolean } {
  for (let left = SETTLE_TRIES; ; left -= 1) {
    const head = headSha(cwd);
    const value = read();
    const still = headSha(cwd) === head;
    if (still || left <= 1) return { value, still };
  }
}

type HeadReflog = {
  /** Number of entries in HEAD's reflog. */
  count: number;
  /** Top entry `<sha>\x1f<epoch>\x1f<subject>`. */
  top: string;
  /** Top entry's reflog subject (`checkout: moving from ...`). */
  subject: string;
};

/** Snapshot of HEAD's reflog to detect a switch away and back while a check runs. */
function readHeadReflog(cwd: string): HeadReflog | null {
  const counted = runGit(cwd, ["rev-list", "-g", "--count", "HEAD"]);
  if (counted.status !== 0) return null;
  const count = Number(counted.stdout.trim());
  if (!Number.isFinite(count) || count < 1) return null;
  const latest = runGit(cwd, ["log", "-g", "-n", "1", "--format=%H%x1f%ct%x1f%gs", "HEAD"]);
  if (latest.status !== 0) return null;
  const top = latest.stdout.trim();
  const parts = top.split("\x1f");
  return { count, top, subject: parts[2] ?? "" };
}

type ObservedCode = {
  key: CodeKey;
  signal: string | null;
  reflog: HeadReflog | null;
  /** Why no run on this key is clean evidence for its head (the key then says dirty). */
  unsure: string | null;
};

/** The code a run is keyed to, read from the checkout as it is now. */
function observeCode(cwd: string, base: string | null): ObservedCode {
  const { value, still } = withStillHead(cwd, () => {
    const branchKey = codeKey(cwd, { base });
    // codeKey keys the tree only on a checked-out branch; a detached HEAD is
    // still a worktree whose state the run observed.
    const detached = branchKey.tree === null ? worktreeTree(cwd) : null;
    const key: CodeKey = detached
      ? { ...branchKey, tree: detached.key, dirty: detached.dirty }
      : branchKey;
    return {
      key,
      signal: key.tree === null ? null : worktreeSignal(cwd),
      reflog: key.head === null ? null : readHeadReflog(cwd),
    };
  });
  const unsure = !still
    ? "HEAD kept moving while Workit read the worktree"
    : value.key.head && value.key.tree === null
      ? "git could not read the worktree (`git add -A --dry-run` names the file)"
      : null;
  return { ...value, key: unsure ? { ...value.key, dirty: true } : value.key, unsure };
}

/** Changed files the advice names. */
const CHANGED_SHOWN = 5;

/** What to do about the files that changed while a check ran, for its last lines. */
function changedAdvice(top: string, before: string | null, after: string | null): string {
  const list = (args: string[]): string[] | null => {
    const out = runGit(top, args);
    return out.status === 0 ? out.stdout.split("\0").filter(Boolean) : null;
  };
  // A key over an oversized untracked file is no git tree: then every uncommitted file is named.
  const isTree = (key: string | null): key is string => key !== null && !key.includes(":");
  const between =
    isTree(before) && isTree(after)
      ? list(["diff-tree", "-r", "-z", "--name-only", "--no-renames", before, after])
      : null;
  const changed = between && new Set(between);
  const status = (
    list(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]) ?? []
  )
    .map((entry) => ({ untracked: entry.startsWith("??"), file: entry.slice(3) }))
    .filter(({ file }) => !changed || changed.has(file));
  // Tracked files first; a file since committed, restored or removed needs nothing.
  const shown = [
    ...status.filter((entry) => !entry.untracked),
    ...status.filter((entry) => entry.untracked),
  ].slice(0, CHANGED_SHOWN);
  const names = (untracked: boolean) =>
    shown
      .filter((entry) => entry.untracked === untracked)
      .map(({ file }) => file.replace(/\p{Cc}/gu, "?"))
      .join(", ");
  const steps = [
    names(false) && `commit them: ${names(false)}`,
    names(true) && `ignore them in git: ${names(true)}`,
  ].filter(Boolean);
  const more = status.length - shown.length;
  return steps.length
    ? `If the check wrote them, ${steps.join("; ")}${more > 0 ? ` (${more} more file${more === 1 ? "" : "s"} changed)` : ""}. Then run it again`
    : "Run it again";
}

export async function run(argv: string[], io: Io): Promise<number> {
  const options = parse(argv);
  if (options instanceof Error)
    return emit(io, fail("invalid_input", options.message, { unblock: USAGE }));
  let config: CheckConfig = loadCheckConfig(io.cwd);
  if (config.note) io.stderr(`note: ${config.note}\n`);
  if (
    options.list ||
    (options.command === null &&
      !options.positionals.length &&
      !options.name &&
      !options.shell &&
      !options.task)
  )
    return listChecks(io, config);
  const requested = options.command === null ? options.positionals[0] : undefined;
  if (
    requested !== undefined &&
    options.positionals.length === 1 &&
    !config.error &&
    !config.checks.some((item) => item.name === requested)
  ) {
    const members = config.groups[requested];
    if (members && !options.name && !options.shell)
      return runGroup(io, argv, requested, members, config);
    if (requested === "ci")
      return emit(
        io,
        fail(
          "invalid_input",
          `no \`ci\` group is declared; configured checks: ${config.checks.map((item) => item.name).join(", ") || "none"}`,
          {
            data: { configured: config.checks.map((item) => item.name), source: config.source },
            unblock: `declare the checks CI runs in ${CHECKS_FILE}: {"checks":{…},"groups":{"ci":[${config.checks
              .slice(0, 3)
              .map((item) => `"${item.name}"`)
              .join(",")}]}}`,
          },
        ),
      );
  }
  const top = checkRoot(io.cwd);
  let command: string[];
  let runCwd = io.cwd;
  let name = options.name;
  /** The named check's own `heavy` (#884). */
  let declared: CheckHeavy | undefined;
  if (options.command === null) {
    // `workit check <name>`: the configured command, from the repo top.
    if (options.positionals.length !== 1 || options.name || options.shell)
      return emit(
        io,
        fail("invalid_input", "pass a check name, or a command after --", { unblock: USAGE }),
      );
    name = options.positionals[0];
    if (config.error)
      return emit(io, fail("invalid_input", `check config is invalid: ${config.error}`));
    const check = config.checks.find((item) => item.name === name);
    if (!check)
      return emit(
        io,
        fail(
          "not_found",
          `no configured check named "${name}"; configured: ${config.checks.map((item) => item.name).join(", ") || `none (add {"checks":{"${name}":"<command>"}} to ${CHECKS_FILE})`}`,
          {
            data: { configured: config.checks.map((item) => item.name), source: config.source },
            unblock: `${config.checks.length ? `workit check ${config.checks.map((item) => item.name).join("|")} runs a configured one; for another command, ` : ""}Retry as: workit check --name ${name} -- <command>`,
          },
        ),
      );
    command = check.argv;
    runCwd = config.root;
    declared = check.heavy;
  } else {
    if (options.positionals.length)
      return emit(
        io,
        fail("invalid_input", `unexpected argument ${options.positionals[0]} before --`, {
          unblock: USAGE,
        }),
      );
    command = options.command;
    if (!command.length)
      return emit(io, fail("invalid_input", "no command after --", { unblock: USAGE }));
    if (options.shell && command.length !== 1)
      return emit(
        io,
        fail(
          "invalid_input",
          '--shell takes the command as one string: workit check --shell -- "<cmd>"',
        ),
      );
  }
  const relCwd = posix(path.relative(top, runCwd));
  let configured = !options.shell && matchesNamedCheck(config, name, command, relCwd);
  // Say before the run, not after it, that an ad-hoc run of a configured
  // name will not satisfy that name's gate.
  const shadowed =
    !configured && name !== null ? config.checks.find((item) => item.name === name) : undefined;
  if (shadowed)
    io.stderr(
      `note: "${name}" is configured as \`${shadowed.argv.join(" ")}\`; this ad-hoc run does not satisfy a configured gate (run workit check ${name})\n`,
    );
  const label = name ?? command.join(" ");
  // The store is resolved once, before the run: re-resolving a checkout the
  // command removed would recreate it as a new per-directory store (#835).
  const store = storeRoot(io.cwd);
  const actor = actorFromEnv(io.env);
  let { key, signal, reflog, unsure } = observeCode(io.cwd, options.base);
  const storeDir = io.env.WORKIT_WORKSPACE_ROOT || top;
  // #1053: a configured check whose exact tree and argv already passed here
  // spawns nothing; the new row names that run and carries no duration;
  // the task records it as a zero-duration observation of that row.
  const reusePass = async (): Promise<number | null> => {
    const prior =
      options.command === null && configured && !options.force && key.tree && key.dirty === false
        ? reusablePass(io.cwd, { name: label, argv: command, cwd: relCwd, tree: key.tree })
        : null;
    if (!prior) return null;
    const reusedFrom = typeof prior.reusedFrom === "string" ? prior.reusedFrom : prior.id;
    const logDigest = typeof prior.logDigest === "string" ? prior.logDigest : null;
    const logRef = typeof prior.logRef === "string" ? prior.logRef : null;
    const appended = appendObserved(io.cwd, {
      type: "check",
      actor,
      agentFrom: io.agentFrom ?? "env",
      ...key,
      name,
      configured,
      argv: boundedArgv(command).argv,
      shell: false,
      cwd: relCwd,
      checkout: top,
      result: "passed",
      exitCode: 0,
      timedOut: false,
      durationMs: null,
      reusedFrom,
      logDigest,
      logRef,
      attestation: null,
    });
    if (!appended.ok) return null;
    const age = formatWait(Date.now() - Date.parse(prior.at));
    const line = `workit check ${label}: reused passing run ${reusedFrom} (same tree ${key.tree?.slice(0, 12)}, ${age} ago); --force reruns`;
    const ledgerRowId = String(appended.value.id);
    const task = await recordInTask(io, storeDir, options.task, {
      observer: "workit_cli",
      name,
      configured,
      argv: command,
      shell: false,
      cwd: relCwd,
      exitCode: 0,
      // The observation schema needs a number; the ledger row (ledgerRowId) says reusedFrom.
      durationMs: 0,
      timedOut: false,
      head: key.head,
      tree: key.tree,
      dirty: key.dirty,
      signal,
      treeAfter: key.tree,
      modifiedWorktree: false,
      base: key.base,
      patchId: key.patchId,
      environment: environmentFingerprint(io.env),
      logDigest,
      logRef,
      logTail: [`reused passing run ${reusedFrom}`],
      ledgerRowId,
      attestation: null,
    });
    if (io.json)
      io.stdout(
        `${JSON.stringify({ ok: !task.error, code: task.error?.code ?? "ok", data: { name, argv: command, configured, exitCode: 0, reusedFrom, ledgerRowId, evidenceId: task.evidenceId, task: task.task, checkout: top, head: key.head, tree: key.tree, dirty: key.dirty, durationMs: null }, ...(task.error ? { error: task.error.message } : {}) })}\n`,
      );
    else {
      io.stderr(`${line}\n`);
      if (task.error) io.stderr(`workit: ${task.error.message}\n`);
    }
    if (!grouped.has(io)) unboundNote(io, name);
    if (task.error)
      return task.error.code === "busy" ? 4 : task.error.code === "invalid_input" ? 2 : 5;
    return 0;
  };
  const reused = await reusePass();
  if (reused !== null) return reused;
  announce(
    io,
    `check ${label}: starting (${options.timeoutMs ? `timeout ${Math.ceil(options.timeoutMs / 1000)}s` : "no timeout; --timeout <s> sets one"}); the result prints when it ends, a status line every ${CHECK_STATUS_MS / 1000}s until then; ${BACKGROUND_HINT}`,
  );

  // Heavy checks queue for the machine lease and run in their own scope;
  // formatters and file-scoped linters never do, even with --heavy (#418).
  let heavy: HeavyRun | null = null;
  let light: LightCommand | null = null;
  const ioRun = options.io || declared === "io";
  if (!options.noLease && (options.heavy || ioRun || options.command === null)) {
    const workspace = await workspaceResources(io);
    const { settings, warnings, budget } = resolveResourceSettings([
      { label: "workspaces.json", trust: "machine", value: workspace.value },
      { label: CHECKS_FILE, trust: "repo", value: repoResources(config) },
    ]);
    if (options.waitMs !== null) settings.waitMs = options.waitMs;
    // #645: a queued check must not outlive the timeout its caller set.
    if (options.timeoutMs > 0) settings.waitMs = Math.min(settings.waitMs, options.timeoutMs);
    for (const warning of [workspace.warning, ...warnings])
      if (warning) io.stderr(`workit: resources: ${warning}\n`);
    const takesLease =
      options.heavy ||
      ioRun ||
      declared !== undefined ||
      (name !== null && settings.heavy.includes(name));
    const adHoc = options.command === null ? null : options.shell ? shellArgv(command[0]) : command;
    light = takesLease && adHoc ? lightCommand(adHoc, runCwd) : null;
    if (light)
      io.stderr(
        `workit: running at once without the heavy-check lease: ${light.reason}, and formatters and file-scoped linters finish in seconds, so they never queue behind a full suite\n`,
      );
    else if (takesLease) {
      const prepared = await prepareHeavy(
        io,
        settings,
        withGate(budget),
        name ?? command.join(" "),
        runCwd,
        top,
        options.timeoutMs,
        (waitMs) => retryCommand(argv, io.cwd, waitMs),
        ioRun,
      );
      if (typeof prepared === "number") return prepared;
      heavy = prepared;
    }
  }
  if (options.noLease)
    io.stderr(`workit: running without the heavy-check lease: ${options.reason}\n`);
  const lease = heavy?.lease ?? null;
  // The wait can last many minutes: the run is keyed to the code as it is now
  // that its turn came, and a pass recorded meanwhile is reused.
  if (lease && lease.waitedMs > 0 && fs.existsSync(top)) {
    const queuedTree = key.tree;
    config = loadCheckConfig(io.cwd);
    if (options.command === null)
      command = config.checks.find((item) => item.name === name)?.argv ?? command;
    configured = !options.shell && matchesNamedCheck(config, name, command, relCwd);
    ({ key, signal, reflog, unsure } = observeCode(io.cwd, options.base));
    if (key.tree !== queuedTree)
      io.stderr(
        `workit: the worktree changed while check ${label} was queued; it counts for the tree it starts on now (${key.tree?.slice(0, 12) ?? "unknown"})\n`,
      );
    const passedMeanwhile = await reusePass();
    if (passedMeanwhile !== null) {
      lease.release();
      return passedMeanwhile;
    }
  }
  const heartbeat = lease ? startHeartbeat(lease) : null;
  const beat = <T extends unknown[]>(sink: (...args: T) => void) =>
    heartbeat
      ? (...args: T) => {
          heartbeat.touch();
          sink(...args);
        }
      : sink;
  const node = nodeMismatch([...new Set([runCwd, top])], io.env);
  const switched = nodeSwitchNote(node);
  if (switched) io.stderr(`workit: ${switched}\n`);
  const runEnv = { ...(heavy?.env ?? io.env), ...(node?.env ? { PATH: node.env.PATH } : {}) };
  let result: Awaited<ReturnType<typeof runCheckCommand>>;
  let rerun: Rerun | null = null;
  /** The last stderr of each run, for the bounded output of the one that is shown. */
  const stderrTails = new WeakMap<object, string>();
  // The time queued for the lease counts toward --timeout (#645).
  const queuedMs = heavy?.leaseReport?.waitedMs ?? 0;
  // prepareHeavy gave up when the wait left less than runFloorMs.
  const runTimeoutMs = options.timeoutMs ? Math.max(1, options.timeoutMs - queuedMs) : 0;
  const runStarted = Date.now();
  const statusTimer = setInterval(
    () =>
      announce(
        io,
        `check ${label}: still running after ${Math.round((Date.now() - runStarted) / 1000)}s (pid ${process.pid})`,
      ),
    CHECK_STATUS_MS,
  );
  statusTimer.unref?.();
  const interrupts = watchInterrupts();
  const execute = async (words: readonly string[], env: NodeJS.ProcessEnv, timeoutMs: number) => {
    let stderrTail = "";
    const scoped = await runScoped(
      (wrapper, sinks) =>
        runCheckCommand(words, {
          // Each group member's usage is recorded under its own name (docs/specs/events-db.md).
          ...(name ? { name } : {}),
          cwd: runCwd,
          shell: options.shell,
          timeoutMs,
          env,
          ...sinks,
          ...(wrapper ? { wrapper } : {}),
          // The check's group keeps the lease held if workit itself is killed.
          ...(lease ? { onSpawn: (pid: number) => recordGroup(lease, pid) } : {}),
        }),
      heavy?.wrapper?.() ?? null,
      options.full
        ? { onStdout: beat(io.json ? io.stderr : io.stdout), onStderr: beat(io.stderr) }
        : // One bounded writer (below) is the only path from the child to the agent.
          {
            onStdout: beat(() => {}),
            onStderr: beat((text: string) => {
              stderrTail = (stderrTail + text).slice(-STDERR_KEEP_CHARS);
            }),
          },
      heavy?.wrapper ?? undefined,
    );
    if (heavy && scoped.fallback) {
      io.stderr(
        `workit: the memory/CPU scope could not start (${scoped.fallback}); ran without it\n`,
      );
      heavy.scope = { unit: null, reason: `systemd-run failed: ${scoped.fallback}` };
    }
    stderrTails.set(scoped.result, stderrTail);
    return scoped.result;
  };
  try {
    const first = await execute(command, runEnv, runTimeoutMs);
    result = first;
    if (!options.shell)
      rerun = await rerunFailures(first, {
        argv: command,
        cwd: runCwd,
        run: async (again, files, limitMs) => {
          const leftMs = runTimeoutMs ? runTimeoutMs - first.durationMs : limitMs;
          if (interrupts.received() || (runTimeoutMs && leftMs < runFloorMs(runTimeoutMs)))
            return null;
          io.stderr(
            `workit: check ${label}: failed; rerunning alone, for advice only: ${files.join(", ")}\n`,
          );
          const PATH = [...again.binDirs, runEnv.PATH].filter(Boolean).join(path.delimiter);
          // CI keeps a runner a repo script starts out of watch mode.
          const env = { ...runEnv, CI: "true", ...again.env, PATH };
          const alone = await execute(again.argv, env, Math.min(leftMs, limitMs));
          return interrupts.received() ? null : alone;
        },
      });
  } catch (error) {
    lease?.release();
    throw error;
  } finally {
    interrupts.stop();
    clearInterval(statusTimer);
    heartbeat?.stop();
  }
  /** What to read: the short output of files that fail alone, else the check's own. */
  const shown = rerun?.failed.length ? rerun.run : result;
  const flaky = rerun?.flaky ?? [];
  const durationMs = result.durationMs + (rerun?.run.durationMs ?? 0);
  const log = rerun
    ? `${result.log}\nworkit: rerun alone: ${rerun.files.join(", ")}\n${rerun.run.log}`
    : result.log;
  const passed = result.exitCode === 0 && !result.timedOut;
  const received = interrupts.received();
  // #881: a run the caller stopped (workit got the signal and the command died
  // of it) proves nothing about the code: recorded as `interrupted`. A command
  // that signalled itself, or exited on its own code after the signal, failed.
  const interruptedBy: NodeJS.Signals | null =
    !passed && !result.timedOut && received && diedOf(result, received) ? received : null;
  const killedBy = interruptedBy || result.timedOut ? null : result.signal;
  const commandExit = passed
    ? 0
    : interruptedBy
      ? 128 + (os.constants.signals[interruptedBy] ?? 15)
      : result.timedOut
        ? 4
        : result.exitCode || 1;
  // #835: a checkout removed while the command ran gets no record at all, so
  // no write can recreate its path; the command's exit code still stands.
  if (!fs.existsSync(top)) {
    lease?.release();
    const message = `${top} no longer exists (removed while the check ran); the result was not recorded`;
    if (io.json)
      io.stdout(
        `${JSON.stringify({ ok: false, code: passed ? "unavailable" : "failed", data: { name, argv: command, exitCode: result.exitCode, timedOut: result.timedOut, durationMs, recorded: false, removed: top }, error: message })}\n`,
      );
    else {
      if (!options.full)
        io.stdout(boundedOutput(shown.log, OUTPUT_LINES, stderrTails.get(shown), !passed));
      io.stderr(`workit check ${label}: ${message}\n`);
    }
    return commandExit;
  }
  // Fail safe: a command that changed the worktree leaves stale evidence.
  // The command has run: a git that does not answer now must not lose its result, so the row
  // is no evidence for this tree (as for a changed worktree) and the last lines say why.
  const stoppedAfter: string[] = [];
  const lookAgain = () => {
    try {
      return withStillHead(io.cwd, () => ({
        tree: worktreeTree(io.cwd),
        reflog: key.head === null ? null : readHeadReflog(io.cwd),
      }));
    } catch (error) {
      if (!(error instanceof GitStopped)) throw error;
      stoppedAfter.push(error.message);
      // The record is written all the same.
      gitStops.clear();
      return null;
    }
  };
  const after = key.tree === null ? null : lookAgain();
  const treeAfter = after?.still ? (after.value.tree?.key ?? null) : null;
  const reflogAfter = after?.still ? after.value.reflog : null;
  const headSwitched =
    reflog !== null &&
    reflogAfter !== null &&
    (reflogAfter.count !== reflog.count || reflogAfter.top !== reflog.top)
      ? reflogAfter.subject || "HEAD reflog changed"
      : null;
  const treeChanged = key.tree !== null && treeAfter !== key.tree;
  const modifiedWorktree = treeChanged || headSwitched !== null;
  const blob = store.ok ? storeLog(store.value.root, log) : null;
  const logPath = store.ok && blob ? path.join(store.value.root, blob.ref) : null;
  const tail = tailLines(shown.log, TAIL_LINES);
  const bounded = boundedArgv(command);
  const row = {
    type: "check",
    actor,
    // Whether a claimed hook stamp named the agent (#972): on a stamping host
    // a verdict is held only to stamped rows (ledger.ts sessionOwnsRun).
    agentFrom: io.agentFrom ?? "env",
    ...key,
    // A pass that saw two trees is clean evidence for neither. A failure keeps
    // its key: an earlier pass of the head must not hide it.
    ...(modifiedWorktree ? { modifiedWorktree, treeAfter, dirty: passed ? true : key.dirty } : {}),
    name,
    configured,
    argv: bounded.argv,
    shell: options.shell,
    cwd: relCwd,
    // The checkout it ran in: one ledger serves every worktree of the repo (C20).
    checkout: top,
    result: passed ? "passed" : interruptedBy ? "interrupted" : "failed",
    ...(interruptedBy || killedBy ? { signal: interruptedBy ?? killedBy } : {}),
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    durationMs,
    ...(flaky.length ? { flaky } : {}),
    ...(node ? { node: { pinned: node.pinned, active: node.active, ran: node.version } } : {}),
    logDigest: blob?.digest ?? null,
    logRef: blob?.ref ?? null,
    attestation: null,
  };
  // Keep the row inside the ledger's single-write bound.
  const ledger = appendObserved(
    io.cwd,
    JSON.stringify(row).length + 200 > MAX_LINE_BYTES
      ? { ...row, argv: [bounded.argv[0], "…"] }
      : row,
    store.ok ? { store: store.value } : {},
  );
  // Only now: the next waiter wakes at once, and looks for this row to reuse.
  lease?.release();
  const observation = {
    observer: "workit_cli",
    name,
    configured,
    argv: command,
    shell: options.shell,
    cwd: relCwd,
    exitCode: result.exitCode,
    durationMs,
    timedOut: result.timedOut,
    head: key.head,
    tree: key.tree,
    dirty: key.dirty,
    signal,
    treeAfter,
    modifiedWorktree,
    base: key.base,
    patchId: key.patchId,
    environment: environmentFingerprint(io.env),
    logDigest: blob?.digest ?? null,
    logRef: blob?.ref ?? null,
    logTail: [
      ...flaky.map((file) => `likely flaky: ${file} failed, and passed when run alone`),
      ...tailLines(shown.log, RECORD_TAIL_LINES),
    ].map((line) =>
      line.length > RECORD_TAIL_CHARS ? `${line.slice(0, RECORD_TAIL_CHARS)}…` : line,
    ),
    ledgerRowId: ledger.ok ? String(ledger.value.id) : null,
    attestation: null,
  };
  // An interrupted run is absent evidence: no task records it, pass or fail.
  const task: TaskOutcome = interruptedBy
    ? {
        task: null,
        note: "interrupted: not recorded in a task",
        evidenceId: null,
        error: null,
      }
    : await recordInTask(io, storeDir, options.task, observation);

  const warnings = countWarnings(result.log);
  const data = {
    evidenceId: task.evidenceId,
    ledgerRowId: observation.ledgerRowId,
    // This run's own checkout and workit pid, never a lease holder's (C20).
    checkout: top,
    pid: process.pid,
    name,
    argv: command,
    configured,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    interrupted: interruptedBy,
    durationMs,
    ...(flaky.length ? { flaky } : {}),
    ...(rerun ? { rerun: { files: rerun.files, failed: rerun.failed } } : {}),
    ...(node ? { node: { ...node, env: undefined } } : {}),
    head: key.head,
    tree: key.tree,
    dirty: key.dirty,
    modifiedWorktree,
    base: key.base,
    patchId: key.patchId,
    logDigest: observation.logDigest,
    logRef: observation.logRef,
    logPath,
    logTail: tail,
    outputBytes: result.outputBytes,
    warnings,
    logTruncated: result.truncated,
    task: task.task,
    lease: heavy?.leaseReport ?? null,
    scope: heavy?.scope ?? null,
    ...(light ? { light } : {}),
    ...(options.noLease ? { noLease: { reason: options.reason } } : {}),
    ...(task.note ? { taskNote: task.note } : {}),
    attested: false,
  };
  const recordError = !ledger.ok
    ? { code: ledger.code as EnvelopeCode, message: `ledger: ${ledger.error}` }
    : task.error;
  const code: EnvelopeCode = !passed ? "failed" : recordError ? recordError.code : "ok";
  const error = !passed
    ? interruptedBy
      ? `interrupted by ${interruptedBy} (exit ${result.exitCode}; recorded as interrupted, not failed)`
      : result.timedOut
        ? `timed out after ${options.timeoutMs} ms${queuedMs ? ` (${queuedMs} ms of it queued for the heavy-check lease)` : ""}`
        : result.spawnError
          ? `cannot start ${command[0]}: ${result.spawnError}`
          : killedBy
            ? received
              ? `killed by ${killedBy} (exit ${result.exitCode}); workit received ${received}`
              : `killed by ${killedBy} (exit ${result.exitCode}; no signal reached workit)`
            : `exited ${result.exitCode}`
    : recordError?.message;
  const summary = `workit check ${label}: ${passed ? "passed, exit 0" : (error ?? "failed")} in ${durationMs} ms (${configured ? "configured" : "ad-hoc"}${warnings ? `; warnings: ${warnings}` : ""}${name && !configured && config.checks.some((item) => item.name === name) ? `; not the configured command for "${name}"` : ""}); ${task.evidenceId ? `evidence ${task.evidenceId} on task ${task.task?.id}` : (task.note ?? (task.error ? `task: ${task.error.message}` : "ledger only"))}; ran in ${top}${key.head ? ` @ ${key.head.slice(0, 12)}` : ""}; log: ${logPath ?? "not stored"}`;
  if (io.json)
    io.stdout(
      `${JSON.stringify({ ok: code === "ok", code, data, ...(error ? { error } : {}) })}\n`,
    );
  else {
    if (!options.full)
      io.stdout(boundedOutput(shown.log, OUTPUT_LINES, stderrTails.get(shown), !passed));
    io.stderr(`${summary}\n`);
    if (recordError && passed) io.stderr(`workit: ${recordError.message}\n`);
  }
  if (!interruptedBy && (modifiedWorktree || unsure)) {
    if (passed) grouped.get(io)?.push(label);
    io.stderr(
      stoppedAfter.length
        ? `workit: ${stoppedAfter[0]}, so nobody read whether check ${label} changed the worktree and it is no evidence for the current tree; run it again\n`
        : treeChanged
          ? `workit: the worktree changed while check ${label} ran (tree ${key.tree?.slice(0, 12)}, now ${treeAfter?.slice(0, 12) ?? "unknown"}), so this run is not evidence for the current tree. ${changedAdvice(top, key.tree, treeAfter)}\n`
          : headSwitched
            ? `workit: HEAD moved while check ${label} ran (${headSwitched}), even though the tree is back at ${key.tree?.slice(0, 12)}, so this run is not evidence for the current tree; run it again\n`
            : `workit: ${unsure}, so check ${label} is not evidence for its head; run it again once that is fixed\n`,
    );
  }
  const missingNode = passed ? null : nodeMissingNote(node);
  if (missingNode) io.stderr(`workit: ${missingNode}\n`);
  if (interruptedBy) io.stderr(`${interruptedHint(interruptedBy)}\n`);
  if (!grouped.has(io)) unboundNote(io, name);
  if (rerun) io.stderr(rerunAdvice(rerun, modifiedWorktree || Boolean(unsure)));
  if (!passed) return commandExit;
  if (recordError)
    return recordError.code === "busy" ? 4 : recordError.code === "invalid_input" ? 2 : 5;
  return 0;
}
