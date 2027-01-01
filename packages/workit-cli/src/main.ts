// The `workit` entry point (design §2.0, S9a). A deterministic router: parse
// the global flags, look the verb up in verbs/registry.ts, lazily import its
// module and hand it argv + io. `--version` and `help` load nothing else, and
// only `init`/`uninstall` ever load ink/react (through index.tsx).
import path from "node:path";
import { gitRedirectRefusal, gitRedirectsIn } from "@workit-dev/core/src/git/env-redirect";
import { createLogger } from "@workit-dev/core/src/core/logger";
import {
  migrateLegacyDirs,
  stateDir as workitStateDir,
  userHome,
} from "@workit-dev/core/src/core/workit-paths.mjs";
import pkg from "../package.json" with { type: "json" };
import {
  checkFlags,
  commandUnblock,
  firstWord,
  flagLines,
  helpAsValue,
  paintHelp,
  takesPositionals,
  subcommandHelp,
  usageLines,
  verbHelp,
  wantsHelp,
  type HelpDoc,
} from "./help";
import {
  emit,
  fail,
  flushStreams,
  ignoreBrokenPipes,
  lastEmitted,
  trackWrites,
  ok,
  withFailureLine,
  type EnvelopeCode,
  type Io,
} from "./output";
import { removedLine } from "./removed-names";
import { startClaudeHooksWithoutNode } from "./admin/claude-hooks";
import { createStyle } from "./style";
import type { CheckUsage } from "@workit-dev/core/src/store/events/record";
import {
  TASK_FAMILY_NAMES,
  VERBS,
  VERB_GUESSES,
  findSubcommand,
  findVerb,
  type VerbEntry,
  type VerbGroup,
} from "./verbs/registry";
import { gitStops, GitStopped, stoppedText, stoppedWay } from "@workit-dev/core/src/git/run";

const GROUP_TITLES: Record<VerbGroup, string> = {
  setup: "Setup",
  task: "Task control",
  delivery: "Delivery",
};

const FAMILIES: readonly string[] = TASK_FAMILY_NAMES;

// One row per verb: its usage line, then its summary. The task families
// share one row (they share one grammar).
function helpText(): string {
  const row = (usage: string, summary: string) => `  ${usage}\n      ${summary}`;
  const sections = (Object.keys(GROUP_TITLES) as VerbGroup[]).flatMap((group) => {
    const entries = listed().filter((entry) => entry.group === group);
    if (entries.length === 0) return [];
    const rows = entries
      .filter((entry) => !FAMILIES.includes(entry.name))
      .map((entry) => row(entry.usage, entry.summary));
    if (entries.some((entry) => FAMILIES.includes(entry.name)))
      rows.unshift(
        row(
          "workit <family> <action> [options]",
          `Inspect and control a Workit task; <family>: ${FAMILIES.join(", ")}`,
        ),
      );
    return `${GROUP_TITLES[group]}:\n${rows.join("\n")}`;
  });
  return `workit ${pkg.version} — workflow rails for agentic coding

Usage: workit <command> [args] [--json] [--cwd <dir>]

${sections.join("\n\n")}

Global flags:
  --json             Machine-readable output: {"ok","code","data","error"?,"unblock"?}
  --cwd <dir>        Run as if started in <dir>
  --session <id>     Act as session <id> (before the command; same as WORKIT_SESSION_ID=<id>, which it beats)
  --allow-secret <w> Send a text refused for a secret (only you, in your own terminal)
  --version          Print the CLI version
  -h, --help         Show usage for the command and subcommand before it (runs nothing)
  help <cmd> [<sub>] The same, as a command

Exit codes: 0 ok · 1 failed · 2 usage · 3 blocked · 4 busy/pending · 5 unavailable

Run \`npx @workit-dev/cli@latest init\` to install workit and set up your coding agents.
`;
}

type Parsed = {
  json: boolean;
  cwd: string | null;
  /** `--session <id>` before the command: the value WORKIT_SESSION_ID would carry. */
  session?: string;
  rest: string[];
  error?: string;
};

/**
 * Pull the global flags out of argv, in any position before a bare `--`
 * (everything after it belongs to the verb untouched). `--cwd <dir>` is
 * consumed. `--json` before the command is consumed so the command is always
 * the first token; after the command it stays in the verb's argv too, because
 * existing verbs parse it themselves (main re-adds it for `--json <verb>`).
 * `--session <id>` is consumed only before the command (`workit --session X
 * git commit …`, the form for a host whose shell allowlist cannot match a
 * leading `WORKIT_SESSION_ID=X`); after it, it is `ledger verdict`'s own flag.
 */
export function parseGlobals(argv: readonly string[]): Parsed {
  const rest: string[] = [];
  let json = false;
  let cwd: string | null = null;
  let session: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      rest.push(...argv.slice(index));
      break;
    }
    if (arg === "--json") {
      json = true;
      if (rest.length === 0) continue;
    }
    if (arg === "--cwd" || arg.startsWith("--cwd=")) {
      const value = arg === "--cwd" ? argv[++index] : arg.slice("--cwd=".length);
      if (!value || value.startsWith("--"))
        return { json, cwd, rest, error: "--cwd requires a directory" };
      cwd = value;
      continue;
    }
    if (rest.length === 0 && (arg === "--session" || arg.startsWith("--session="))) {
      const value = arg === "--session" ? argv[++index] : arg.slice("--session=".length);
      if (!value || value.startsWith("--"))
        return { json, cwd, rest, error: "--session requires an id" };
      session = value;
      continue;
    }
    rest.push(arg);
  }
  return { json, cwd, ...(session === undefined ? {} : { session }), rest };
}

/** The verb's `--token <t>` or `--token=<t>` (before any `--`), for the global --session check. */
const tokenArg = (rest: readonly string[]): string | undefined => {
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--") return undefined;
    if (arg === "--token") return rest[index + 1];
    if (arg.startsWith("--token=")) return arg.slice("--token=".length);
  }
  return undefined;
};

const defaultIo = (json: boolean): Io => ({
  json,
  cwd: process.cwd(),
  env: process.env,
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
});

/** Route one command line. Returns the process exit code. */
export async function main(
  argv: readonly string[],
  overrides: Partial<Io> = {},
  options: { diagnostics?: boolean; platform?: NodeJS.Platform } = {},
): Promise<number> {
  const parsed = parseGlobals(argv);
  const cwd = path.resolve(overrides.cwd ?? process.cwd(), parsed.cwd ?? ".");
  const io: Io = {
    ...defaultIo(parsed.json),
    // A caller that replaces a stream writes somewhere else: no terminal behind it.
    terminals: {
      ...(overrides.stdout ? {} : { stdout: process.stdout }),
      ...(overrides.stderr ? {} : { stderr: process.stderr }),
    },
    ...overrides,
    json: parsed.json,
    cwd,
  };
  // One-time move of a pre-XDG state or config dir (macOS ~/Library/Application
  // Support/workit); `workit doctor` (legacy_dirs) reports it and any leftover.
  for (const moved of migrateLegacyDirs({ env: io.env, platform: options.platform }))
    createLogger({ stateDir: workitStateDir(io.env, options.platform) }).info(
      "moved a legacy Workit directory",
      moved,
    );
  if (parsed.error) return emit(io, fail("invalid_input", parsed.error));
  const stampEnv = parsed.session !== undefined ? { ...io.env } : io.env;
  if (parsed.session !== undefined) {
    // The same gate the env var meets (verdicts, commits): where the host's
    // session is checked, the flag cannot name another one.
    // An issued id needs its token here too (#975): the verb's --token or WORKIT_SESSION_TOKEN.
    const token = tokenArg(parsed.rest) ?? io.env.WORKIT_SESSION_TOKEN ?? null;
    const { sessionClaimRefusal } = await import("@workit-dev/core/src/host-session");
    const refusal = sessionClaimRefusal(io.env, parsed.session, cwd, { token });
    if (refusal)
      return emit(
        io,
        fail("blocked", refusal.error, {
          unblock: refusal.error.startsWith("unbound_session")
            ? `${refusal.unblock}; a read (ledger list, pr status) needs no --session: drop it`
            : refusal.unblock,
        }),
      );
    io.env = { ...io.env, WORKIT_SESSION_ID: parsed.session };
    // The real CLI also reads the process env (task store, task verbs).
    if (overrides.env === undefined) process.env.WORKIT_SESSION_ID = parsed.session;
  }
  const [command, ...verbArgs] = parsed.rest;
  // `workit --json doctor` reaches the verb as `doctor --json` (before any `--`).
  const args = parsed.json && !verbArgs.includes("--json") ? withJsonFlag(verbArgs) : verbArgs;

  if (command === "--version" || command === "-v" || command === "version") {
    return emit(io, ok({ version: pkg.version }), (data) => data.version);
  }
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    const [topic, sub] = command === "help" ? words(args) : [];
    if (topic) {
      const entry = findVerb(topic);
      if (!entry) return unknown(io, topic);
      if (sub === undefined) return help(io, verbHelp(entry));
      const found = findSubcommand(entry, sub);
      const removed = removedLine(`${entry.name} ${sub}`);
      if (removed) return emit(io, fail("invalid_input", removed));
      if (!found)
        return emit(
          io,
          fail("invalid_input", `unknown ${topic} subcommand "${sub}"`, {
            unblock: `workit help ${topic}`,
          }),
        );
      return help(io, subcommandHelp(entry, found));
    }
    return emit(io, ok({ version: pkg.version, verbs: listed().map(describe) }), () =>
      paintHelp(helpText(), helpStyle(io)),
    );
  }

  const entry = findVerb(command);
  if (!entry) return unknown(io, command);
  const removed = removedLine(`${entry.name} ${firstWord(verbArgs)}`);
  if (removed) return emit(io, fail("invalid_input", removed));
  // The calling subagent, as the host hook stamped this call (#883). Under a
  // host, an exported WORKIT_AGENT_ID never stands in for the stamp; a check
  // row records which of the two named its agent (#972).
  const { agentIdFromHostOnly, claimAgentStamp } = await import("@workit-dev/core/src/agent-stamp");
  if (agentIdFromHostOnly(stampEnv)) {
    const claimed = claimAgentStamp(stampEnv, argv);
    const agent = claimed?.agentId ?? undefined;
    io.env = { ...io.env, WORKIT_AGENT_ID: agent };
    io.agentFrom = claimed ? "stamp" : "none";
    if (overrides.env === undefined)
      if (agent) process.env.WORKIT_AGENT_ID = agent;
      else delete process.env.WORKIT_AGENT_ID;
  } else io.agentFrom = "env";
  // Only the real process at a person's terminal checks for a newer release
  // (update-check.ts); a caller that replaces a stream never does.
  if (
    !io.json &&
    overrides.stdout === undefined &&
    overrides.stderr === undefined &&
    process.stdin.isTTY &&
    process.stdout.isTTY &&
    process.stderr.isTTY
  ) {
    const { launchUpdateCheck } = await import("./update-check");
    const reexecuted = await launchUpdateCheck(
      { argv, command, json: parsed.json },
      {
        env: io.env,
        stdin: process.stdin,
        stdout: process.stdout,
        stderr: process.stderr,
        write: (text) => void process.stderr.write(text),
      },
    );
    if (reexecuted !== undefined) return reexecuted;
  }
  // Everything from here, a refusal before the verb runs included, ends in
  // the delivery verb's outcome line when it exits non-zero.
  const route = async (routed: Io): Promise<number> => {
    // `-h`/`--help` anywhere before a bare `--` answers before the verb loads,
    // so no verb can act on it (or take it as a value).
    if (wantsHelp(verbArgs)) {
      const word = firstWord(verbArgs);
      const sub = word === undefined ? undefined : findSubcommand(entry, word);
      const asValue = helpAsValue(verbArgs, flagLines(entry, sub));
      if (asValue)
        return emit(
          routed,
          fail("invalid_input", asValue, {
            unblock: `workit help ${entry.name}${sub ? ` ${sub.name}` : ""}`,
          }),
        );
      return help(routed, sub ? subcommandHelp(entry, sub) : verbHelp(entry));
    }
    const outgoing = postsText(entry.name, args)
      ? await (await import("./outgoing")).checkOutgoing(entry.name, args, routed)
      : args;
    if (typeof outgoing === "number") return outgoing;
    const guessed = subcommandGuess(entry, outgoing);
    if (guessed)
      return emit(
        routed,
        fail("invalid_input", `unknown ${entry.name} subcommand "${firstWord(outgoing)}"`, {
          unblock: guessed,
        }),
      );
    const ended = endOfOptions(routed, entry, outgoing);
    if (typeof ended === "number") return ended;
    const checked = checkFlags(entry, ended);
    if ("error" in checked)
      return emit(routed, fail("invalid_input", checked.error, { unblock: checked.unblock }));
    const gated = gatedVerb(entry, checked.args);
    if (gated) {
      // The git children inherit the process environment, whatever io.env says.
      const redirects = gitRedirectsIn(routed.env, process.env);
      if (redirects.length) {
        const refusal = gitRedirectRefusal(redirects, gated, routed.cwd);
        return emit(routed, fail("blocked", refusal.error, { unblock: refusal.unblock }));
      }
    }
    // The directory to return to after the verb: an in-process caller (tests,
    // a long-lived host) keeps its own cwd, and Windows can delete --cwd's
    // folder only once no process sits in it.
    let left: string | null = null;
    if (parsed.cwd !== null) {
      try {
        left = process.cwd();
        // Existing verbs resolve from process.cwd(); keep them in step with routed.cwd.
        process.chdir(routed.cwd);
      } catch {
        return emit(routed, fail("invalid_input", `--cwd: cannot enter ${routed.cwd}`));
      }
      // An explicit --cwd beats an inherited workspace root (task.ts and the
      // core read WORKIT_WORKSPACE_ROOT before process.cwd()).
      if (process.env.WORKIT_WORKSPACE_ROOT !== undefined) {
        process.env.WORKIT_WORKSPACE_ROOT = routed.cwd;
        routed.env = process.env;
      }
    }
    if (options.diagnostics) (await import("./diagnostics")).installDiagnostics(command);
    // A 2.x store migrates on first use; say so once, on stderr (see
    // workit-core store/notes.ts; a global slot keeps core off this path).
    (globalThis as Record<symbol, unknown>)[Symbol.for("workit.migrationReporter")] = (report: {
      from: string;
      to: string;
      backup: string;
      tasks: number;
    }) =>
      routed.stderr(
        `workit: migrated ${report.tasks} task${report.tasks === 1 ? "" : "s"} from ${report.from} to ${report.to} (backup: ${report.backup})\n`,
      );
    // The CLI keeps tasks in store.db too: loading the schema registers the
    // opener TaskStore uses (store/clone-db/tasks.ts). Hooks and in-process
    // hosts never load it, so they stay on files without SQLite.
    await import("@workit-dev/core/src/store/clone-db/schema");
    const verb = await entry.load();
    const guardedRun = (target: Io) => guarded(target, () => verb.run(checked.args, target));
    // The session's last failure inside a verb fills `workit feedback` in
    // (#916); a refusal before the verb runs changes nothing, and feedback's
    // own failure never replaces the one it reports.
    const runVerb =
      entry.name === "feedback"
        ? guardedRun
        : async (target: Io) =>
            (await import("./last-failure")).recordingFailure(target, argv, guardedRun);
    try {
      return await (routed.json ? runJsonPure(routed, command, runVerb) : runVerb(routed));
    } finally {
      if (left !== null) returnTo(left);
    }
  };
  const verbWord = firstWord(verbArgs);
  const answer = exitAnswer(entry.name, verbWord);
  // A verb whose exit code is its answer ends on that stderr line under --json
  // too: stdout keeps its one JSON document.
  const run = (target: Io): Promise<number> => endAtStop(target, route);
  if (io.json && !answer) return run(io);
  const outcome = answer ?? (verbWord ? OUTCOMES[`${entry.name} ${verbWord}`] : undefined);
  return withFailureLine(io, command, run, () =>
    // Stopped after a step that went through: nobody read how far it came.
    outcome && gitStops.last() && gitStops.changed()
      ? `${command}${verbWord ? ` ${verbWord}` : ""} was not finished`
      : outcome,
  );
}

/**
 * End the verb at the first local git call that was stopped at its limit
 * (#1412): what follows would wait again, and would advise about a repository
 * that nobody has read.
 */
async function endAtStop(io: Io, run: (io: Io) => Promise<number>): Promise<number> {
  gitStops.clear();
  gitStops.endAtFirst(true);
  try {
    const code = await run(io);
    const stop = gitStops.last();
    // A default for "git failed" on the way answered for the stop: say what it rests on.
    if (code !== 0 && stop) io.stderr(`workit: ${stoppedText(stop)}; ${stoppedWay()}\n`);
    return code;
  } catch (error) {
    if (!(error instanceof GitStopped)) throw error;
    return emit(io, fail("unavailable", error.message, { unblock: stoppedWay(error.changed) }));
  } finally {
    gitStops.endAtFirst(false);
  }
}

/** The subcommands that send text out (or write it where it goes out later): outgoing.ts reads it first. */
const POSTS_TEXT: Record<string, ReadonlySet<string> | string> = {
  pr: new Set(["create", "edit", "close", "reply", "merge"]),
  issue: new Set(["create", "comment", "close"]),
  youtrack: new Set(["create", "note", "time", "meeting", "update"]),
  git: new Set(["commit", "merge", "push"]),
  release: new Set(["start", "finish", "publish", "notes", "package", "tag"]),
  stack: new Set(["land"]),
  changelog: new Set(["apply"]),
  // Only `finding record --queue` files an issue; a draft of feedback masks its secrets and stays here.
  finding: "--queue",
  feedback: "--post",
};

const postsText = (verb: string, args: readonly string[]): boolean => {
  if (!Object.hasOwn(POSTS_TEXT, verb)) return false;
  const which = POSTS_TEXT[verb];
  return typeof which === "string"
    ? args.some((arg) => arg === which || arg.startsWith(`${which}=`))
    : which.has(firstWord(args) ?? "");
};

/** Back to `dir` after a `--cwd` verb; a folder deleted meanwhile leaves the cwd where it is. */
function returnTo(dir: string): void {
  try {
    process.chdir(dir);
  } catch {
    // Nothing to return to.
  }
}

/**
 * The subcommands that act under a grant (push, release, pr, merge, rerun):
 * refused while GIT_DIR and friends point git away from the checkout whose
 * grants they read (#545). Read-only subcommands run under them.
 */
const GRANT_GATED: Record<string, ReadonlySet<string>> = {
  git: new Set(["push"]),
  release: new Set(["start", "finish", "publish"]),
  pr: new Set(["create", "merge", "land", "ready", "edit", "close"]),
  stack: new Set(["sync", "restack", "land"]),
  ci: new Set(["rerun"]),
};

/** `<verb> <subcommand>` when it is grant-gated, else null. */
const gatedVerb = (entry: VerbEntry, args: readonly string[]): string | null => {
  if (entry.name === "gc" && args.includes("--remote") && args.includes("--apply"))
    return "gc --remote";
  const word = firstWord(args);
  const sub = word === undefined ? undefined : findSubcommand(entry, word);
  const name = sub?.name ?? word;
  return name !== undefined && GRANT_GATED[entry.name]?.has(name) ? `${entry.name} ${name}` : null;
};

/** What a delivery verb's non-zero exit did not do, said on its last line (#533). */
const OUTCOMES: Record<string, string> = {
  "pr merge": "PR not merged",
  "pr land": "PRs not landed",
  "pr create": "PR not created",
  "stack land": "stack not landed",
  "git push": "not pushed",
};

/**
 * What a verb whose exit code is its answer did not do, or undefined. Its
 * last line goes to stderr, so `| tail` or `| head` on stdout cannot hide a
 * red or refused call (#912) and no hook has to deny the pipe.
 */
const exitAnswer = (name: string, word: string | undefined): string | undefined => {
  if (name === "check") return "check did not pass";
  if (name === "verify-delivery") return "delivery not verified";
  if (name === "ci" && word === "wait") return "ci wait did not end green";
  if (name === "pr" && word === "merge") return OUTCOMES["pr merge"];
  if (name === "release" && word) return `release ${word} not done`;
  return undefined;
};

/**
 * A workspaces.json problem (an ambiguous glob, an invalid vcs entry) thrown
 * from deep in core is the user's to fix: report it as `blocked` with the fix,
 * not as an uncaught failure. Anything else still propagates.
 */
async function guarded(io: Io, run: () => Promise<number>): Promise<number> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "WorkspaceConfigError") throw error;
    const { configFilePath } = await import("@workit-dev/core/src/core/config");
    return emit(
      io,
      fail("blocked", error.message, {
        unblock: `fix ${configFilePath("workspaces.json")} (workit init → Workspaces)`,
      }),
    );
  }
}

const CODE_FOR_EXIT: Record<number, Exclude<EnvelopeCode, "ok">> = {
  1: "failed",
  2: "invalid_input",
  3: "blocked",
  4: "busy",
  5: "unavailable",
};

const parsesAsJson = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/**
 * Under --json, stdout carries exactly one JSON document. Verbs that predate
 * the envelope may still print plain text on some paths (usage lines,
 * confirmations). Their stdout is buffered: a JSON document passes through
 * unchanged, anything else moves to stderr and is replaced by an envelope
 * that keeps the verb's exit code.
 */
async function runJsonPure(
  io: Io,
  command: string,
  run: (io: Io) => Promise<number>,
): Promise<number> {
  let buffered = "";
  const capture = (chunk: string | Uint8Array): void => {
    buffered += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
  };
  // Shadow the stream's write with an own property, then restore exactly what
  // was there (usually nothing: write lives on the prototype).
  const stream = process.stdout;
  const own = Object.getOwnPropertyDescriptor(stream, "write");
  Object.defineProperty(stream, "write", {
    configurable: true,
    writable: true,
    value: (chunk: string | Uint8Array, ...rest: unknown[]) => {
      capture(chunk);
      const done = rest.find((arg) => typeof arg === "function") as (() => void) | undefined;
      done?.();
      return true;
    },
  });
  let code: number;
  try {
    code = await run({ ...io, stdout: capture });
  } finally {
    if (own) Object.defineProperty(stream, "write", own);
    else delete (stream as { write?: unknown }).write;
  }
  const text = buffered.trim();
  if (text && parsesAsJson(text)) {
    io.stdout(buffered);
    return code;
  }
  if (text) io.stderr(buffered.endsWith("\n") ? buffered : `${buffered}\n`);
  const envelope =
    code === 0
      ? ok(text ? { text } : {})
      : fail(
          CODE_FOR_EXIT[code] ?? "failed",
          text.split("\n")[0] || `${command} exited with ${code}`,
        );
  io.stdout(`${JSON.stringify(envelope)}\n`);
  return code;
}

const withJsonFlag = (args: string[]): string[] => {
  const end = args.indexOf("--");
  return end < 0 ? [...args, "--json"] : [...args.slice(0, end), "--json", ...args.slice(end)];
};

// Planned verbs answer `not_implemented`; help does not advertise them.
const listed = (): VerbEntry[] => VERBS.filter((entry) => !entry.planned);

/**
 * A bare `--` ends the options of every verb. A verb or subcommand whose usage
 * takes no positional arguments refuses anything after it (exit 2, before it
 * runs) and never sees a trailing `--`; the others parse it themselves. A
 * subcommand verb given only `--` is missing its subcommand.
 */
function endOfOptions(io: Io, entry: VerbEntry, args: string[]): string[] | number {
  const end = args.indexOf("--");
  if (end < 0) return args;
  const word = firstWord(args);
  const sub = word === undefined ? undefined : findSubcommand(entry, word);
  const unblock = `workit help ${entry.name}${sub ? ` ${sub.name}` : ""}`;
  if (entry.subcommands?.length && !sub) {
    if (entry.optionalSubcommand || word !== undefined) return args;
    return emit(io, fail("invalid_input", `missing ${entry.name} subcommand`, { unblock }));
  }
  if (takesPositionals(sub ? [sub.usage] : [entry.usage])) return args;
  const extra = args.slice(end + 1);
  if (extra.length)
    return emit(
      io,
      fail(
        "invalid_input",
        `${entry.name}${sub ? ` ${sub.name}` : ""} takes no positional arguments (got: ${extra.join(" ")})`,
        { unblock },
      ),
    );
  return args.slice(0, end);
}

/** The registered fix for a git-style subcommand this verb does not have, if the first word is one. */
const subcommandGuess = (entry: VerbEntry, args: readonly string[]): string | undefined => {
  const word = firstWord(args);
  const guesses = entry.subcommandGuesses;
  if (word === undefined || !guesses || !Object.hasOwn(guesses, word)) return undefined;
  return findSubcommand(entry, word) ? undefined : guesses[word];
};

/** The positional words of `help <verb> [<sub>]`. */
const words = (args: readonly string[]): string[] => args.filter((arg) => !arg.startsWith("-"));

/** Help colors only a terminal stdout (never --json, a pipe, NO_COLOR or TERM=dumb). */
const helpStyle = (io: Io) =>
  createStyle({ stream: io.terminals?.stdout, env: io.env, json: io.json });

const help = (io: Io, doc: HelpDoc): number =>
  emit(io, ok(doc), (data) => paintHelp(data.text, helpStyle(io)));

const describe = (entry: VerbEntry) => ({
  name: entry.name,
  group: entry.group,
  usage: entry.usage,
  usages: usageLines(entry),
  summary: entry.summary,
  ...(entry.planned ? { planned: entry.planned } : {}),
});

// A verb that lives under another one (`commit` is `git commit`) is named
// before the edit-distance guess, which would pick an unrelated verb.
const unknown = (io: Io, command: string): number => {
  const removed = removedLine(command);
  if (removed) return emit(io, fail("invalid_input", removed));
  return emit(
    io,
    fail("invalid_input", `unknown command "${command}"`, {
      unblock:
        (Object.hasOwn(VERB_GUESSES, command) ? VERB_GUESSES[command] : undefined) ??
        commandUnblock(command),
    }),
  );
};

const HELP_WORDS: ReadonlySet<string | undefined> = new Set([undefined, "help", "--help", "-h"]);
const VERSION_WORDS: ReadonlySet<string> = new Set(["version", "--version", "-v"]);

/** `workit check`'s check name: `--name <n>`, else its first word. */
const checkNameOf = (args: readonly string[]): string | null => {
  const end = args.indexOf("--");
  const options = end < 0 ? args : args.slice(0, end);
  for (let index = 0; index < options.length; index += 1) {
    if (options[index] === "--name") return options[index + 1] ?? null;
    if (options[index].startsWith("--name=")) return options[index].slice("--name=".length);
  }
  return firstWord(options) ?? null;
};

/**
 * The end-of-run event write (docs/specs/events-db.md): one row for this run
 * in `<state>/workit.db`, after its output. Best effort: a busy or broken
 * store is skipped and never changes the exit code or output.
 */
export async function recordRunEvent(
  argv: readonly string[],
  exit: number,
  run: RunTiming,
): Promise<boolean> {
  try {
    return writeRunEvent(await import("@workit-dev/core/src/store/events/record"), argv, exit, run);
  } catch {
    return false;
  }
}

type RunTiming = { at: number; durationMs: number; cwd: string; env?: NodeJS.ProcessEnv };
type EventsModule = typeof import("@workit-dev/core/src/store/events/record");

/** recordRunEvent with the store module already loaded: synchronous, so an `exit` handler can run it. */
function writeRunEvent(
  events: EventsModule,
  argv: readonly string[],
  exit: number,
  run: RunTiming,
): boolean {
  try {
    const parsed = parseGlobals(argv);
    const [command, ...verbArgs] = parsed.rest;
    const entry = command === undefined ? undefined : findVerb(command);
    const word = firstWord(verbArgs);
    const sub = entry && word !== undefined ? findSubcommand(entry, word) : undefined;
    const verb = HELP_WORDS.has(command)
      ? "help"
      : VERSION_WORDS.has(command)
        ? "version"
        : (entry?.name ?? "other");
    const envelope = lastEmitted();
    const reason = envelope && !envelope.ok ? events.reasonOf(envelope.data, envelope.error) : null;
    const result = (envelope?.data as { result?: unknown } | undefined)?.result;
    const slot = (globalThis as Record<symbol, unknown>)[Symbol.for("workit.checkUsage")];
    return events.recordRun(
      {
        at: run.at,
        durationMs: run.durationMs,
        verb,
        sub: sub?.name ?? (entry?.subcommands?.length && word !== undefined ? "other" : null),
        code: envelope?.code ?? (exit === 0 ? "ok" : (CODE_FOR_EXIT[exit] ?? "failed")),
        reason,
        exit,
        cwd: run.cwd,
        cwdFlag: parsed.cwd,
        verdict:
          verb === "ledger" && sub?.name === "verdict" && envelope?.ok && typeof result === "string"
            ? result
            : null,
        ...(verb === "check"
          ? {
              checkName: checkNameOf(verbArgs),
              checks: Array.isArray(slot) ? (slot as CheckUsage[]) : [],
            }
          : {}),
      },
      run.env,
    );
  } catch {
    return false;
  }
}

/** The process that is `workit`: runs its argv, records the run and exits. */
export async function runCli(): Promise<never> {
  const startedCwd = process.cwd();
  trackWrites();
  ignoreBrokenPipes();
  // Every verb needs the home directory: without one, say so instead of a stack.
  try {
    userHome(process.env);
  } catch (error) {
    process.stderr.write(
      `workit: error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    await flushStreams();
    process.exit(1);
  }
  // The detached child update-check.ts starts: refresh the version cache, print nothing.
  if (process.env.WORKIT_UPDATE_REFRESH === "1") {
    (await import("./update-check")).refreshUpdateCache(process.env);
    process.exit(0);
  }
  startClaudeHooksWithoutNode(userHome(process.env), process.env);
  const argv = process.argv.slice(2);
  const timing = (): RunTiming => ({
    at: Math.round(performance.timeOrigin),
    durationMs: performance.now(),
    cwd: startedCwd,
  });
  // One run row per run: after main() returns, or on exit when a verb calls
  // process.exit inside it (the write is synchronous, so the module loads first).
  let recorded = false;
  if (!recorded) {
    let events: EventsModule | null = null;
    void import("@workit-dev/core/src/store/events/record").then(
      (loaded) => {
        events = loaded;
      },
      () => undefined,
    );
    process.on("exit", (exitCode) => {
      if (recorded || events === null) return;
      recorded = true;
      writeRunEvent(events, argv, exitCode, timing());
    });
  }
  const code = await main(argv, {}, { diagnostics: true });
  // The output is already written; the event write adds nothing to it.
  if (!recorded) {
    recorded = true;
    await recordRunEvent(argv, code, timing());
  }
  // A piped stdout or stderr may still hold output: hand it over before exiting.
  await flushStreams();
  process.exit(code);
}

if (import.meta.main) await runCli();
