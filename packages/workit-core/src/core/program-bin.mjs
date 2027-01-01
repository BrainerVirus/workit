// The compiled program (docs/agents/compiled.md): whether it is on, where it is, and how a
// hook launcher starts it. Rust answers first, then this program, then Node.
//
// Plain JavaScript without dependencies: the Claude Code launcher runs a copy, its
// bin/program-bin.mjs (test/workit-core/program-bin.test.ts holds them equal).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { dataDir } from "./workit-paths.mjs";

/**
 * THE SWITCH: the systems whose users get the program, of `linux-x64`, `linux-arm64`,
 * `darwin-arm64`, `darwin-x64`, `win32-x64` and `win32-arm64`. While it is empty nothing
 * publishes, installs or starts it. A release reads it too, so one edit turns a system on.
 * @type {readonly string[]}
 */
export const PROGRAM_TARGETS = ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64"];

/** `1` starts the program where the switch is off, `0` never starts it. */
export const PROGRAM_ENV = "WORKIT_PROGRAM";
/** A program to start in place of the installed one (tests). */
export const PROGRAM_BIN_ENV = "WORKIT_PROGRAM_BIN";
/** Beside the program: the `workit` command empties it, and the program that it started fills it. */
export const STARTED_SUFFIX = ".started";
/** When the launcher that starts the program began: its time counts for the hook's deadline. */
export const STARTED_ENV = "WORKIT_PROGRAM_STARTED";
/** How the program ends when it cannot judge: the launcher then does, on Node. */
export const CANNOT_JUDGE_EXIT = 70;
/** Set by bin/start.sh, which cannot read an answer as isHookAnswer does, when it asks the program. */
export const ASKED_BY_SHELL_ENV = "WORKIT_PROGRAM_ASKED";
/** How the program then ends when it judged the call: no damaged or other file ends like this. */
export const ANSWERED_EXIT = 90;
/** How bin/start.sh starts the program for a plugin of another version (workit-cli program-plugin.ts). */
export const FOR_PLUGIN = "--for-plugin";
/**
 * bin/start.sh gives it to this Node with what it asked before, `native`, `program` or both, and
 * since when.
 */
export const ASKED_FLAG = "--asked";

/**
 * What only Workit's own tests set; a released package reads none of them. bin/start.sh has the
 * same list.
 */
export const TEST_VARIABLES = [
  "WORKIT_HOOK_DEADLINE_MS",
  "WORKIT_HOOK_NODE_VERSION",
  "WORKIT_NATIVE_BIN",
  PROGRAM_BIN_ENV,
];
/**
 * A hook launcher calls it before it reads anything: outside Workit's checkout they go.
 * @param {string} root the plugin's own folder
 */
export const dropTestVariables = (root, env = process.env) => {
  if (existsSync(path.join(root, "..", "workit-core", "src", "hooks", "index.ts"))) return;
  for (const name of TEST_VARIABLES) delete env[name];
};

/**
 * In the state dir: Workit's own install once had the program here. Where nobody can judge a tool
 * call, bin/start.sh then refuses it, whatever became of the install, until `workit uninstall`. The
 * registry guard keeps it from agents, as all of `issued*` (hooks/write-reach.ts).
 */
export const INSTALL_MARK = "issued-install";

/** The longest that a host waits for a hook, in ms. */
const HOST_WAITS_MS = 60_000;
/**
 * When the call began, as a launcher said it; undefined for a time that no hook call can have.
 * @param {string | undefined} said
 */
export const startedAt = (said, now = Date.now()) => {
  const at = Number(said);
  return at > now - HOST_WAITS_MS && at <= now ? at : undefined;
};

/**
 * How long the program may take. Less than the hook may (hooks/deadline.ts HOST_HARD_LIMITS), so
 * that Node has time to judge the call after it. bin/start.sh has the same numbers.
 * @param {string} host
 */
export const programLimitMs = (host, env = process.env) => {
  const limit = host === "claude_code" ? 8_000 : 16_000;
  const given = Number(env.WORKIT_HOOK_DEADLINE_MS);
  return given > 0 ? Math.min(given, limit) : limit;
};

/** From here on a tool call that nobody judges in time is refused: programFailed() in core/compiled.ts reads it. */
const noteFailed = () => {
  /** @type {any} */ (globalThis).workitProgramFailed = true;
};

/**
 * Reads, for a launcher, what bin/start.sh did before it. The time that a program which did not
 * answer took counts for this hook's deadline.
 */
export const takeAsked = (argv = process.argv) => {
  const [flag, what = "", since] = argv.slice(2);
  const asked = flag === ASKED_FLAG ? what.split(" ") : [];
  const started = flag === ASKED_FLAG ? startedAt(since) : undefined;
  // processStart() in core/compiled.ts reads it.
  if (started) /** @type {any} */ (globalThis).workitStartedAt = started;
  // start.sh goes on to Node only when the program gave no answer.
  const program = asked.includes("program");
  if (program) noteFailed();
  return { native: asked.includes("native"), program };
};

export const programTarget = (platform = process.platform, arch = process.arch) =>
  `${platform}-${arch}`;

/** @param {string} target */
export const programPackage = (target) => `@workit-dev/program-${target}`;

export const programFile = (platform = process.platform) =>
  platform === "win32" ? "workit-program.exe" : "workit-program";

/** @param {NodeJS.ProcessEnv} env */
export const programOn = (env = process.env, target = programTarget()) => {
  const flag = env[PROGRAM_ENV]?.trim() ?? "";
  if (/^(?:0|false|off|no)$/i.test(flag)) return false;
  return /^(?:1|true|on|yes)$/i.test(flag) || PROGRAM_TARGETS.includes(target);
};

/**
 * The installed program, or null. `version` is that of the code that would start it: a program
 * of another version holds other code, so it is passed over. This Node can judge in its place; where
 * there is none bin/start.sh looks further.
 * @param {string} version
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ file: string, version: string } | null}
 */
export const findProgram = (version, env = process.env, platform = process.platform) => {
  const given = env[PROGRAM_BIN_ENV]?.trim();
  if (given) return { file: given, version };
  try {
    const data = dataDir(env, platform);
    const install =
      env.WORKIT_INSTALL_ROOT || (platform === "win32" ? path.join(data, "install") : data);
    const root = path.join(
      install,
      "current",
      "node_modules",
      ...programPackage(programTarget(platform)).split("/"),
    );
    const file = path.join(root, "bin", programFile(platform));
    if (!statSync(file).isFile()) return null;
    const found = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
    return found === version ? { file, version } : null;
  } catch {
    return null;
  }
};

const isObject = (/** @type {unknown} */ value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What a host reads as a decision: Stop, Antigravity's `PreToolUse`, and the others'. */
const DECISIONS = new Set(["block", "continue", "deny", "ask"]);
const PERMISSIONS = new Set(["deny", "ask"]);

/** The event that `payload` tells of, or "". */
const eventOf = (/** @type {string} */ payload) => {
  try {
    const call = JSON.parse(payload);
    return String(call?.hook_event_name ?? call?.hookEventName ?? "");
  } catch {
    return "";
  }
};

/**
 * Whether `text`, of Rust or of this program, answers the hook call `payload` (hooks/hosts/*.ts).
 * Any other output goes to Node: a field that no host reads would let a guarded call pass.
 * @param {string} text
 * @param {string} payload
 */
export const isHookAnswer = (text, payload) => {
  const event = eventOf(payload);
  // Claude Code reads these as plain words, or as nothing to say; they guard no call.
  if (/^(?:Pre|Post)Compact$/.test(event)) return true;
  try {
    const answer = JSON.parse(text);
    // What the plugin's own mod asks has fields of its own.
    if (!isObject(answer) || event.startsWith("Workit")) return isObject(answer);
    const { hookSpecificOutput, decision, reason, systemMessage, overwrite, injectSteps, ...rest } =
      answer;
    const { hookEventName = event, permissionDecision } = hookSpecificOutput ?? {};
    return (
      Object.keys(rest).length === 0 &&
      [reason, systemMessage].every((it) => it === undefined || typeof it === "string") &&
      [hookSpecificOutput, overwrite].every((it) => it === undefined || isObject(it)) &&
      (decision === undefined || DECISIONS.has(decision)) &&
      (permissionDecision === undefined || PERMISSIONS.has(permissionDecision)) &&
      hookEventName === event &&
      (injectSteps === undefined || Array.isArray(injectSteps))
    );
  } catch {
    return false;
  }
};

/**
 * Has the program answer a hook call in place of this Node. Null: go on here, where there is
 * no program. `failed`: there is one and it did not answer; go on here too, never without a
 * judgement.
 * @param {{ script: string, version: string, payload: string, limitMs: number, env?: NodeJS.ProcessEnv }} call
 * `limitMs`: when, since this process began, the launcher itself must have the call back.
 * @returns {{ stdout: string, stderr: string } | { failed: string } | null}
 */
export const askProgram = ({ script, version, payload, limitMs, env = process.env }) => {
  if (!programOn(env)) return null;
  const found = findProgram(version, env);
  if (!found) return null;
  const left = Math.floor(limitMs - (Date.now() - performance.timeOrigin));
  if (left <= 0) return null;
  const run = spawnSync(found.file, [script], {
    input: payload,
    encoding: "utf8",
    timeout: left,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    env: { ...env, [STARTED_ENV]: String(performance.timeOrigin), [ASKED_BY_SHELL_ENV]: undefined },
  });
  const failed = (/** @type {string} */ how) => {
    noteFailed();
    return { failed: `${found.file}${how}` };
  };
  // EPIPE: it ended before it had read everything, and how it ended says the rest.
  if (run.error && /** @type {any} */ (run.error).code !== "EPIPE")
    return failed(`: ${run.error.message}`);
  if (run.signal) return failed(` was stopped by ${run.signal}`);
  if (run.status !== 0) return failed(` exited ${run.status}`);
  if (!isHookAnswer(run.stdout, payload)) return failed(" gave no answer");
  return { stdout: run.stdout, stderr: run.stderr };
};

/** The one line for a person when the program did not answer. */
export const programFailedLine = (/** @type {string} */ cause) =>
  `[workit] the compiled program did not answer (${cause}); Node does. \`workit doctor\` says more.\n`;
