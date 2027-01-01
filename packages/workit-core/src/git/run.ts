// One way to run local git, in which "stopped at its limit" is a result of its
// own (#1412). A git that hangs (a busy computer, a stuck disk) said nothing
// about the repository, yet a stopped call used to read as empty output: no
// remote, no branch, no alias.
//
// - callGit answers `GitCall`, a union: `ok` and `stdout` exist only once the
//   caller has ruled out `stopped`, so the compiler names every caller.
// - askGit is for a read whose caller cannot go on without it: a stop throws
//   GitStopped. The CLI ends the verb there with what to do (main.ts), a guard
//   takes the careful way (hooks/git-stopped.ts), a context hook leaves that
//   part out.
// - gitStep is for a flow that also changes the repository: a stopped read
//   throws, a stopped change comes back as a failed run, because the flow has
//   to clean up after it.
// - withGitBudget bounds all git calls of one hook together: a host kills a
//   hook at its own limit and OpenCode runs them in its own process.
import { spawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from "node:child_process";
import { lookup } from "../core/lookups";

/** Default bounds (ms) for git subprocesses; every network helper takes an override. */
export const GIT_TIMEOUTS = { local: 20_000, worktree: 120_000, network: 15_000 } as const;

/** Git ran to its end, or could not be started (`missing`, `error`). */
export type GitAnswer<Out = string> = {
  stopped: false;
  ok: boolean;
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: Out;
  stderr: string;
  /** No git, or no such directory. */
  missing: boolean;
  /** Why it could not be started, or its output was cut. */
  error: string | null;
};

/** Git was stopped at its limit, killed by somebody else, or not started because a hook's budget was over (`ms` 0). */
export type GitStop = {
  stopped: true;
  command: string;
  ms: number;
  /** Who else ended it before its limit (a full memory, a person); null: time ran out. */
  killedBy: NodeJS.Signals | null;
  /** What it had printed until then (a slow hook's lines): for a person to read, never an answer. */
  printed: string;
};

export type GitCall<Out = string> = GitAnswer<Out> | GitStop;

export type GitOptions = {
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
  timeoutMs?: number;
  maxBuffer?: number;
  /** A stop here says nothing of git itself (a server, a view's own short limit): only the caller hears of it. */
  mayStop?: boolean;
  /** Git crashes by itself on some broken repositories, each time: a refusal here, as the caller asks another way. */
  mayCrash?: boolean;
};

/** The signals of a program that crashed, not of one that somebody ended. */
const CRASHES: ReadonlySet<string | null> = new Set([
  "SIGABRT",
  "SIGSEGV",
  "SIGBUS",
  "SIGTRAP",
  "SIGILL",
  "SIGFPE",
]);

/** Tests swap these to count time instead of spending it. */
export const gitSeam = {
  // Looked up at each call, so that a spy on node:child_process sees git's calls too.
  spawn: (
    command: string,
    args: string[],
    { timeout, ...options }: SpawnSyncOptions & { timeout: number },
  ): SpawnSyncReturns<string | Buffer> => spawnSync(command, args, { ...options, timeout }),
  now: (): number => performance.now(),
};

const VALUE_OPTIONS = new Set(["-c", "-C", "--git-dir", "--work-tree", "--config-env"]);

/** The words from the subcommand on. */
const fromVerb = (args: readonly string[]): readonly string[] => {
  let at = 0;
  while (at < args.length && args[at].startsWith("-")) at += VALUE_OPTIONS.has(args[at]) ? 2 : 1;
  return args.slice(at);
};

const CHANGES = new Set(
  (
    "add am apply bisect checkout checkout-index cherry-pick clean clone commit merge mv " +
    "notes pull push read-tree rebase reset restore revert rm switch update-index " +
    "update-ref"
  ).split(" "),
);
/** Verbs that read or change: a change unless one of these words says it reads. */
const EITHER: Readonly<Record<string, RegExp>> = {
  branch: /^(?:--list|-l|--show-current|--contains|--merged|--no-merged|--format.*|-v+|-a|-r)$/,
  config: /^(?:--get.*|--list|-l|get|list)$/,
  reflog: /^(?:show|exists)$/,
  remote: /^(?:-v|get-url|show)$/,
  stash: /^(?:list|show)$/,
  tag: /^(?:--list|-l|--contains|--points-at.*|--sort.*|--merged.*|-n\d*|-v|--verify)$/,
  worktree: /^list$/,
};

/** Whether a git call changes the repository or the worktree. */
export const changesRepository = (args: readonly string[]): boolean => {
  const [verb = "", ...rest] = fromVerb(args);
  if (CHANGES.has(verb)) return true;
  if (verb === "symbolic-ref") return rest.filter((word) => !word.startsWith("-")).length > 1;
  if (!Object.hasOwn(EITHER, verb) || rest.length === 0) return false;
  return !rest.some((word) => EITHER[verb].test(word));
};

type Budget = { left: number; stop: GitStop | null };
let budget: Budget | null = null;
/** What each synchronous stretch of an in-process host may spend on git; null elsewhere. */
let perTurnMs: number | null = null;
let turn: Budget | null = null;
/** Whether the running code is a call that the bound of a turn does not hold. */
let unbound: () => boolean = () => false;

/** The budget that holds now. */
const current = (): Budget | null => (budget === turn && unbound() ? null : budget);
/** Set by the CLI: once a read was stopped and nothing was changed, no other call is started. */
let endAtFirst = false;
/** The last call of this process that was stopped, and the last one that changed something. */
let lastStop: GitStop | null = null;
let lastChange: string | null = null;

/** Remember a step that changed something, here or on the forge, for the words of a later stop. */
export const noteChange = (what: string): void => {
  lastChange = what;
};

const stop = (
  args: readonly string[],
  ms: number,
  { mayStop, killedBy = null, printed = "" }: Partial<GitStop> & Pick<GitOptions, "mayStop">,
): GitStop => {
  // The verb alone: an argument can hold a URL with a password.
  const found: GitStop = {
    stopped: true,
    command: `git ${fromVerb(args)[0] ?? ""}`.trim(),
    ms,
    killedBy,
    printed,
  };
  if (mayStop) return found;
  lastStop = found;
  if (budget) budget.stop ??= found;
  return found;
};

function spawned(
  cwd: string | undefined,
  args: readonly string[],
  options: GitOptions,
  /** Undefined: bytes (bun refuses the name "buffer" that node takes). */
  encoding: "utf8" | undefined,
): { run: SpawnSyncReturns<string | Buffer>; error: NodeJS.ErrnoException | undefined } | GitStop {
  if (!budget && perTurnMs !== null && !unbound()) {
    const mine: Budget = { left: perTurnMs, stop: null };
    budget = turn = mine;
    setImmediate(() => {
      if (budget === mine) budget = null;
    });
  }
  // A `catch` on the way took the first stop for something else: no second wait.
  if (endAtFirst && lastStop && !lastChange && !options.mayStop) throw new GitStopped(lastStop);
  const wanted = options.timeoutMs ?? GIT_TIMEOUTS.local;
  const held = current();
  const ms = held ? Math.min(wanted, Math.floor(held.left)) : wanted;
  if (ms < 1) return stop(args, 0, options);
  const at = gitSeam.now();
  const run = gitSeam.spawn("git", [...args], {
    cwd,
    encoding,
    env: options.env ?? process.env,
    input: options.input ?? "",
    maxBuffer: options.maxBuffer ?? 256 * 1024 * 1024,
    timeout: ms,
    killSignal: "SIGKILL",
    windowsHide: true,
  });
  if (held) held.left -= gitSeam.now() - at;
  const error: NodeJS.ErrnoException | undefined = run.error;
  // An output past maxBuffer is ended with a signal too: that one has an error of its own.
  const crashed = options.mayCrash === true && CRASHES.has(run.signal);
  const killedBy = error || crashed ? null : run.signal;
  if (error?.code === "ETIMEDOUT" || killedBy) {
    const printed = [run.stdout, run.stderr].map((text) => String(text ?? "")).filter(Boolean);
    return stop(args, ms, { ...options, killedBy, printed: printed.join("\n") });
  }
  return { run, error };
}

const answer = <Out>(
  { run, error }: { run: SpawnSyncReturns<string | Buffer>; error?: NodeJS.ErrnoException },
  stdout: Out,
): GitAnswer<Out> => ({
  stopped: false,
  ok: run.status === 0,
  status: run.status,
  signal: run.signal ?? null,
  stdout,
  stderr: String(run.stderr ?? ""),
  missing: error?.code === "ENOENT",
  error: error ? error.message : null,
});

/**
 * Run git; a call stopped at its limit is `stopped`, never an empty answer. While a hook judges
 * one call (withLookups), the same read gets the answer it had: a command may hold many pushes.
 */
export function callGit(
  cwd: string | undefined,
  args: readonly string[],
  options: GitOptions = {},
): GitCall {
  return changesRepository(args)
    ? runGit(cwd, args, options)
    : lookup(`git ${JSON.stringify([cwd, args, options])}`, () => runGit(cwd, args, options));
}

function runGit(cwd: string | undefined, args: readonly string[], options: GitOptions): GitCall {
  const done = spawned(cwd, args, options, "utf8");
  // A temporary index (GIT_INDEX_FILE) is nobody's.
  if (
    !options.env?.GIT_INDEX_FILE &&
    changesRepository(args) &&
    !("stopped" in done && done.ms === 0)
  )
    noteChange(`git ${fromVerb(args)[0]}`);
  return "stopped" in done ? done : answer(done, String(done.run.stdout ?? ""));
}

/** A read that cannot go on without git's answer. */
export class GitStopped extends Error {
  constructor(
    readonly by: GitStop,
    /** The last step before it that changed something, if any. */
    readonly changed: string | null = lastChange,
  ) {
    super(stoppedText(by));
    this.name = "GitStopped";
  }
}

const seconds = (ms: number): string => `${Math.max(1, Math.round(ms / 1000))} s`;

/** What happened, in one sentence: nothing about a repository that nobody has read. */
export const stoppedText = ({ command, ms, killedBy }: GitStop): string =>
  killedBy
    ? `git gave no answer (\`${command}\` was killed by ${killedBy})`
    : ms === 0
      ? `git did not answer in time (no time was left for \`${command}\`); the computer or the disk may be busy`
      : `git did not answer in time (\`${command}\` was stopped after ${seconds(ms)}); the computer or the disk may be busy`;

/** What to do about a stop: another try, and first a look when something was changed already. */
export const stoppedWay = (changed: string | null = lastChange): string =>
  changed
    ? `\`${changed}\` had already run: see what is there (git status, git log -1) before you run this again`
    : "run the same command again; `git status` shows whether git answers";

/** The answer, or GitStopped. */
export function answered<Out>(call: GitCall<Out>): GitAnswer<Out> {
  if (call.stopped) throw new GitStopped(call);
  return call;
}

/** callGit for a caller that needs the answer: a stop throws GitStopped. */
export const askGit = (
  cwd: string | undefined,
  args: readonly string[],
  options: GitOptions = {},
): GitAnswer => answered(callGit(cwd, args, options));

/** callGit for output that is not text. */
export function callGitBytes(
  cwd: string | undefined,
  args: readonly string[],
  options: GitOptions = {},
): GitCall<Buffer> {
  const done = spawned(cwd, args, options, undefined);
  return "stopped" in done ? done : answer(done, Buffer.from(done.run.stdout ?? ""));
}

/** askGit for output that is not text. */
export const askGitBytes = (
  cwd: string | undefined,
  args: readonly string[],
  options: GitOptions = {},
): GitAnswer<Buffer> => answered(callGitBytes(cwd, args, options));

/** What a flow gets of a step: `timedOut` only for a change that was stopped at its limit. */
export type GitStepRun = Omit<GitAnswer, "stopped" | "missing"> & { timedOut: boolean };

/** One git call of a flow that changes the repository; see the top of this file. */
export function gitStep(
  cwd: string,
  args: readonly string[],
  options: GitOptions = {},
): GitStepRun {
  const call = callGit(cwd, args, options);
  if (!call.stopped) return { ...call, timedOut: false };
  if (!changesRepository(args)) throw new GitStopped(call);
  return {
    ok: false,
    status: null,
    signal: call.killedBy ?? "SIGKILL",
    stdout: "",
    stderr: call.printed,
    error: stoppedText(call),
    timedOut: call.killedBy === null,
  };
}

/** Rethrow a stopped git call from a `catch` that has a default for every other failure. */
export const unlessStopped = (error: unknown): void => {
  if (error instanceof GitStopped) throw error;
};

/**
 * Run `fn` with at most `ms` of git calls in it, all together; what it gives
 * and the first call that was stopped in it. A budget inside another one never
 * has more than is left of that. Only for synchronous work.
 */
export function withGitBudget<T>(ms: number, fn: () => T): { value: T; stop: GitStop | null } {
  const before = budget;
  const outer = current();
  const given = outer ? Math.min(ms, outer.left) : ms;
  const mine: Budget = { left: given, stop: null };
  budget = mine;
  try {
    return { value: fn(), stop: mine.stop };
  } finally {
    budget = before;
    if (outer) {
      outer.left -= given - mine.left;
      outer.stop ??= mine.stop;
    }
  }
}

/**
 * Bound git in a host that runs Workit in its own process (OpenCode): all the
 * git calls between two turns of the event loop share `ms`, whatever calls
 * them, so a git that hangs cannot freeze the host. Null takes the bound away.
 * `except` says whether the running code is a call with git's normal limits.
 */
export function limitGitPerTurn(ms: number | null, except: () => boolean = () => false): void {
  perTurnMs = ms;
  unbound = except;
  if (budget === turn) budget = null;
  turn = null;
}

/** What `fn` gives, or null when a git call that it needs was stopped: for a part that can be left out. */
export function whenAnswered<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch (error) {
    if (error instanceof GitStopped) return null;
    throw error;
  }
}

/** The last stopped call of this process and the last one that changed something; `clear` forgets both. */
export const gitStops = {
  last: (): GitStop | null => lastStop,
  changed: (): string | null => lastChange,
  clear: (): void => {
    lastStop = null;
    lastChange = null;
  },
  /** For a CLI verb: end at the first stop instead of waiting for each call again. */
  endAtFirst: (on: boolean): void => {
    endAtFirst = on;
  },
};
