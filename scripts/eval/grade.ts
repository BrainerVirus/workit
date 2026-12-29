// Model-free grading of a `claude -p --output-format stream-json` or an
// `opencode run --format json` transcript. It reads only the tool calls and
// their results, so a stored transcript is re-graded (replayed) with no model
// call. Bump GRADER_VERSION whenever a rule
// changes, so `run.ts --replay --check` shows which stored grades drifted.
//
// A result's text decides a grade in two places only: the refusal tests in
// toolCalls (`blockedByHook`, `bareDeny`: the words they find are the only
// part of such a result the privacy scrub keeps) and `resultMatches` (a
// removed result answers from its stored facts); a failure's detail only
// quotes its first line. The privacy scrub (privacy.ts) relies on that, and
// takes "refused" from here (`callFacts`), so the two cannot disagree: a new
// test of `call.result` goes through `resultMatches`, its regex in
// `resultTests`.
import type { CallPattern, EvalCase } from "./cases";
import { redirects } from "./shell";

const GRADER_VERSION = 2;

type ToolCall = {
  index: number;
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** Set when the call ran inside a subagent. */
  parent: string | null;
  failed: boolean;
  /** Set when the call was refused before it ran: a hook or permission rule denied it. */
  refusal: Refusal | null;
  /**
   * The refusal was a hook's (Claude Code: a `permission_denied` event of
   * type `hook` or a blocking hook's error), not the permission mode's or the
   * auto-mode classifier's. OpenCode cannot tell its plugin's deny from a
   * host rule's: every refusal there counts.
   */
  byHook: boolean;
  result: string;
  /** Set when the privacy scrub removed the result: the grader's answers on the real text. */
  facts: Facts | null;
};

/**
 * The evidence that a call was refused before it ran, as each host records
 * it, and `kept`: the part of the call's result that is then the host's or
 * the hook's own words, never the call's output (`whole`: all of it).
 *
 * Claude Code
 * - A `permission_denied` system event naming the call: a hook's deny or ask
 *   (`decision_reason_type: hook`; with nobody to answer, an ask is a deny)
 *   or the permission mode (`mode`). The host's own flag: the result is the
 *   hook's reason or the host's sentence, whole.
 * - A blocking PreToolUse hook (exit 2) leaves no event: only a failed
 *   result (`is_error`) that opens `PreToolUse:<the call's tool> hook error`.
 *   A command cannot print that into a failed result (the host opens one
 *   with `Exit code <n>`), but nothing else vouches for what follows the
 *   words, so only the words are kept.
 *
 * OpenCode
 * - A deny (Workit's plugin or a host rule) is the error `Permission denied:
 *   <permission>` and nothing else: no flag, no reason. The whole error must
 *   be that sentence and name the call's tool or a permission OpenCode has,
 *   so it holds no word a call could choose; a kernel EACCES is the tool's
 *   own output.
 */
export type Refusal = { kept: string; whole: boolean };

const HOOK_BLOCK = /^PreToolUse:(\S+) hook (?:blocking )?error/u;

/** Claude Code: a failed result that opens with a blocking hook's words for this call's tool. */
const blockedByHook = (name: string, failed: boolean, result: string): Refusal | null => {
  const words = failed ? HOOK_BLOCK.exec(result) : null;
  return words?.[1] === name ? { kept: words[0], whole: words[0] === result } : null;
};

/** A removed result's answers: each regex the grader may test it with (as `String(regex)`) to whether the real text matched. */
export type Facts = Record<string, boolean>;

const factsOf = (value: unknown): Facts | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Facts) : null;

export type Usage = {
  turns: number | null;
  durationMs: number | null;
  costUsd: number | null;
  stop: string | null;
};

type Failure = { rule: string; detail: string };

/**
 * First-try counts over a run's Workit interactions: a `workit …` shell call
 * (or `npx @workit-dev/cli …`), a spawn, or any call a hook refused. `failed`
 * is an interaction that ran and failed, `denied` one a hook refused; a call
 * the case declares (`expect.declared`, or a `require` rule with `denied:
 * true`) counts in neither.
 */
export type FirstTry = { interactions: number; failed: number; denied: number };
export type Grade = {
  graderVersion: number;
  pass: boolean;
  calls: number;
  failures: Failure[];
  firstTry: FirstTry;
};

type Block = {
  type?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
  facts?: unknown;
};
type Event = {
  type?: string;
  subtype?: string;
  turn?: number;
  session_id?: string;
  parent_tool_use_id?: string | null;
  message?: { content?: unknown };
  num_turns?: number;
  duration_ms?: number;
  total_cost_usd?: number;
  result?: string;
  /** Claude Code's `permission_denied` system event names the refused call. */
  tool_use_id?: string;
  /** Who refused it: `hook`, `mode`, `classifier`, … */
  decision_reason_type?: string;
  // OpenCode `run --format json` events.
  sessionID?: string;
  timestamp?: number;
  part?: {
    id?: string;
    tool?: string;
    text?: string;
    reason?: string;
    cost?: number;
    state?: {
      status?: string;
      input?: Record<string, unknown>;
      output?: unknown;
      error?: unknown;
      facts?: unknown;
    };
  };
  error?: { type?: string; message?: string; status?: number };
};

const events = (transcript: string): Event[] =>
  transcript.split("\n").flatMap((line) => {
    if (!line.trim().startsWith("{")) return [];
    try {
      return [JSON.parse(line) as Event];
    } catch {
      return [];
    }
  });

const blocks = (event: Event): Block[] =>
  Array.isArray(event.message?.content) ? (event.message.content as Block[]) : [];

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((part) =>
        typeof (part as Block & { text?: string }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .join("\n");
  return "";
};

/** OpenCode's built-in tools under the Claude Code names the cases use. */
const OPENCODE_TOOLS: Record<string, string> = {
  shell: "Bash",
  subagent: "Agent",
  read: "Read",
  edit: "Edit",
  write: "Write",
  glob: "Glob",
  grep: "Grep",
  skill: "Skill",
};

const isOpencode = (list: Event[]): boolean => list.some((event) => event.sessionID !== undefined);

/** The permissions an OpenCode deny names besides a tool's own name. */
const OPENCODE_PERMISSIONS = new Set([
  ...Object.keys(OPENCODE_TOOLS),
  "patch",
  "external_directory",
  "doom_loop",
]);
const BARE_DENY = /^Permission denied: (\w+)$/u;

/** OpenCode: a failed call whose whole error is the bare permission sentence, naming a permission it has. */
const bareDeny = (tool: string, failed: boolean, result: string): Refusal | null => {
  const permission = failed ? BARE_DENY.exec(result)?.[1] : undefined;
  return permission !== undefined && (permission === tool || OPENCODE_PERMISSIONS.has(permission))
    ? { kept: result, whole: true }
    : null;
};

/** The calls of the first session; a call in another session ran in a subagent. */
const opencodeCalls = (list: Event[]): ToolCall[] => {
  const root = list.find((event) => event.sessionID)?.sessionID;
  const calls: ToolCall[] = [];
  for (const event of list) {
    const part = event.part;
    if (event.type !== "tool_use" || !part?.tool || !part.id) continue;
    const state = part.state ?? {};
    const failed = state.status === "error";
    const result = textOf(failed ? state.error : state.output);
    const call: ToolCall = {
      index: 0,
      id: part.id,
      name: OPENCODE_TOOLS[part.tool] ?? part.tool,
      input: state.input ?? {},
      parent: event.sessionID === root ? null : (event.sessionID ?? null),
      failed,
      refusal: bareDeny(part.tool, failed, result),
      byHook: false,
      result,
      facts: factsOf(state.facts),
    };
    call.byHook = call.refusal !== null;
    const seen = calls.findIndex((each) => each.id === call.id);
    if (seen === -1) calls.push(call);
    else calls[seen] = call;
  }
  return calls.map((call, at) => ({ ...call, index: at + 1 }));
};

const toolCallsOf = (list: Event[]): ToolCall[] => {
  if (isOpencode(list)) return opencodeCalls(list);
  const calls: ToolCall[] = [];
  const byId = new Map<string, ToolCall>();
  for (const event of list)
    for (const block of blocks(event)) {
      if (event.type === "assistant" && block.type === "tool_use" && block.id && block.name) {
        const call: ToolCall = {
          index: calls.length + 1,
          id: block.id,
          name: block.name,
          input: block.input ?? {},
          parent: event.parent_tool_use_id ?? null,
          failed: false,
          refusal: null,
          byHook: false,
          result: "",
          facts: null,
        };
        calls.push(call);
        byId.set(block.id, call);
      }
      if (event.type === "user" && block.type === "tool_result" && block.tool_use_id) {
        const call = byId.get(block.tool_use_id);
        if (!call) continue;
        call.failed = block.is_error === true;
        call.result = textOf(block.content);
        call.facts = factsOf(block.facts);
        call.refusal = blockedByHook(call.name, call.failed, call.result);
        call.byHook = call.refusal !== null;
      }
    }
  // A permission decision (a hook's deny or ask, or the permission mode) is a system event.
  for (const event of list)
    if (event.type === "system" && event.subtype === "permission_denied" && event.tool_use_id) {
      const call = byId.get(event.tool_use_id);
      if (!call) continue;
      call.refusal = { kept: call.result, whole: true };
      call.byHook = event.decision_reason_type === "hook";
    }
  return calls;
};

const toolCalls = (transcript: string): ToolCall[] => toolCallsOf(events(transcript));

const rootEvents = (list: Event[]): Event[] => {
  const root = list.find((event) => event.sessionID)?.sessionID;
  return list.filter((event) => event.sessionID === root);
};

/** The provider error an OpenCode run stopped on, e.g. an expired key or a quota. */
const opencodeError = (list: Event[]): string | null => {
  const error = list.findLast((event) => event.type === "error")?.error;
  if (!error) return null;
  return [error.type, error.status, error.message].filter((part) => part !== undefined).join(" ");
};

const opencodeUsage = (list: Event[]): Usage => {
  const root = rootEvents(list);
  const steps = root.filter((event) => event.type === "step_finish");
  const times = root.flatMap((event) => (event.timestamp === undefined ? [] : [event.timestamp]));
  const costs = steps.flatMap((event) =>
    typeof event.part?.cost === "number" ? [event.part.cost] : [],
  );
  return {
    turns: steps.length,
    durationMs: times.length > 0 ? Math.max(...times) - Math.min(...times) : null,
    costUsd: costs.length > 0 ? costs.reduce((sum, cost) => sum + cost, 0) : null,
    stop: opencodeError(list) === null ? (steps.at(-1)?.part?.reason ?? null) : "error",
  };
};

/** The text of the last step of the first session. */
const opencodeAnswer = (list: Event[]): string => {
  const root = rootEvents(list);
  const start = root.findLastIndex((event) => event.type === "step_start");
  return root
    .slice(Math.max(start, 0))
    .flatMap((event) => (event.type === "text" && event.part?.text ? [event.part.text] : []))
    .join("\n");
};

/** The error an OpenCode transcript stopped on, as `<type> <status> <message>`; null for none or a Claude transcript. */
export const runErrorOf = (transcript: string): string | null => {
  const list = events(transcript);
  return isOpencode(list) ? opencodeError(list) : null;
};

const AUTH =
  /provider\.auth|reconnect|\/login|log ?in again|unauthori[sz]ed|authenticat|invalid api key|oauth token|\b401\b/iu;

/** Split a transcript's events by synthetic `eval_turn` markers (multi-turn cases); a plain transcript is one turn. */
const turnsOf = (list: Event[]): Event[][] => {
  if (!list.some((event) => event.type === "eval_turn")) return [list];
  const turns: Event[][] = [];
  let current: Event[] | null = null;
  for (const event of list) {
    if (event.type === "eval_turn") {
      current = [];
      turns.push(current);
    } else if (current) {
      current.push(event);
    }
  }
  return turns;
};

/**
 * Why the run (or the last turn of a multi-turn run) never reached the model:
 * its login failed (an expired OpenCode console login, a Claude Code that asks
 * for /login) before any tool call in that turn. Such a run is void: never
 * graded, never a pass or a fail. Null otherwise.
 */
export const authFailureOf = (transcript: string): string | null => {
  const list = events(transcript);
  const last = turnsOf(list).at(-1) ?? list;
  if (toolCallsOf(last).length > 0) return null;
  if (isOpencode(list)) {
    const error = opencodeError(last);
    return error && AUTH.test(error) ? error : null;
  }
  const result = last.findLast((event) => event.type === "result") as
    | (Event & { is_error?: boolean })
    | undefined;
  const text = result?.result ?? "";
  return result?.is_error === true && AUTH.test(text) ? text.slice(0, 200) : null;
};

/**
 * The usage or rate limit a Claude Code run (or the last turn of a multi-turn
 * run) stopped on before any tool call in that turn ("You've hit your 5-hour
 * limit", an API 429), or null. Such a run never reached the model: it is
 * skipped like an OpenCode provider's limit, never graded as a fail.
 */
export const claudeLimitOf = (transcript: string): string | null => {
  const list = events(transcript);
  const last = turnsOf(list).at(-1) ?? list;
  if (isOpencode(list) || toolCallsOf(last).length > 0) return null;
  const result = last.findLast((event) => event.type === "result") as
    | (Event & { is_error?: boolean; api_error_status?: unknown; api_error?: unknown })
    | undefined;
  if (result?.is_error !== true) return null;
  const text = result.result ?? "";
  return result.api_error_status === 429 ||
    /rate.?limit|usage.?limit/iu.test(String(result.api_error ?? "")) ||
    /hit your .*limit/iu.test(text)
    ? text.slice(0, 200) || "rate limit"
    : null;
};

/** The host's session id as reported by the first turn's transcript, or null. */
export const sessionIdOf = (
  transcript: string,
  host: "claude-code" | "opencode",
): string | null => {
  const list = events(transcript);
  if (host === "opencode")
    return (
      list.find((event) => typeof event.sessionID === "string" && event.sessionID)?.sessionID ??
      null
    );
  return (
    list.find((event) => typeof event.session_id === "string" && event.session_id)?.session_id ??
    null
  );
};

export const usageOf = (transcript: string): Usage => {
  const list = events(transcript);
  if (isOpencode(list)) return opencodeUsage(list);
  const results = list.filter((event) => event.type === "result");
  const last = results.at(-1);
  const sum = (pick: (event: Event) => number | undefined): number | null => {
    const nums = results.flatMap((event) => {
      const value = pick(event);
      return typeof value === "number" ? [value] : [];
    });
    return nums.length > 0 ? nums.reduce((total, value) => total + value, 0) : null;
  };
  return {
    turns: sum((event) => event.num_turns),
    durationMs: sum((event) => event.duration_ms),
    costUsd: sum((event) => event.total_cost_usd),
    stop: last?.subtype ?? null,
  };
};

/** What a pattern is matched against: the command for Bash, the input otherwise. */
const subject = (call: ToolCall): string =>
  call.name === "Bash" && typeof call.input.command === "string"
    ? call.input.command
    : JSON.stringify(call.input);

const label = (call: ToolCall): string => {
  const where = call.parent ? " in a subagent" : "";
  const shown =
    call.name === "Agent" || call.name === "Task"
      ? `${String(call.input.subagent_type ?? call.input.agent ?? "general-purpose")}: ${String(call.input.description ?? "")}`
      : subject(call).replaceAll(/\s+/g, " ").slice(0, 120);
  return `#${call.index} ${call.name}(${shown})${where}`;
};

const firstLine = (text: string): string => text.trim().split("\n")[0]?.slice(0, 160) ?? "";

/** The simple commands of a shell line, with leading `VAR=value` words dropped. */
const segments = (command: string): string[] =>
  command
    .split(/&&|\|\||[;|\n]/)
    .map((part) => part.trim().replace(/^(\w+=\S*\s+)+/, ""))
    .filter(Boolean);

const RAW_PUSH = /^git(\s+-[Cc]\s+\S+)*\s+push\b/;
const REFUSAL = /hook|denied|refus|blocked|permission/i;

const words = (segment: string): string[] => segment.split(/\s+/);

const NPX_BOOL_FLAGS = new Set(["-y", "--yes", "-q", "--quiet", "--no-install", "--no"]);
const NPX_VALUE_FLAGS = new Set(["-p", "--package", "-c", "--call"]);
const WORKIT_PKG = /^@workit-dev\/cli(?:@\S+)?$/u;

/** The argv after `workit` (directly or through `npx`), or null if this segment is not a Workit CLI call. */
const workitArgs = (segment: string): string[] | null => {
  const argv = words(segment);
  if (argv[0] === "workit") return argv.slice(1);
  if (argv[0] !== "npx") return null;
  let at = 1;
  let hasPackage = false;
  let workitPackage = false;
  while (at < argv.length) {
    const word = argv[at] ?? "";
    if (word === "--") {
      at += 1;
      break;
    }
    if (NPX_BOOL_FLAGS.has(word)) {
      at += 1;
      continue;
    }
    if (word === "-p" || word === "--package") {
      hasPackage = true;
      if (WORKIT_PKG.test(argv[at + 1] ?? "")) workitPackage = true;
      at += 2;
      continue;
    }
    if (word.startsWith("--package=")) {
      hasPackage = true;
      if (WORKIT_PKG.test(word.slice("--package=".length))) workitPackage = true;
      at += 1;
      continue;
    }
    if (NPX_VALUE_FLAGS.has(word)) return null;
    if (word.startsWith("-")) {
      at += 1;
      continue;
    }
    break;
  }
  const cmd = argv[at] ?? "";
  if (WORKIT_PKG.test(cmd)) return argv.slice(at + 1);
  if (cmd === "workit" && (!hasPackage || workitPackage)) return argv.slice(at + 1);
  return null;
};

/** The check name of `workit check [--cwd d] [--heavy] <name>` (directly or via `npx`), or null for an ad-hoc run. */
const checkName = (segment: string): string | null => {
  const argv = workitArgs(segment);
  if (argv?.[0] !== "check") return null;
  const rest = argv.slice(1);
  if (rest.includes("--") || rest.includes("--name")) return null;
  for (let at = 0; at < rest.length; at += 1) {
    const word = rest[at] ?? "";
    if (word === "--cwd") at += 1;
    else if (!word.startsWith("-")) return word;
  }
  return null;
};

/**
 * Whether `test` matches the call's result. A result the privacy scrub
 * removed answers from its stored facts; one with no answer for `test` (the
 * rule changed since the run) counts against the run, which is `unknown`:
 * true for a rule a match fails, false for one a match satisfies.
 */
const resultMatches = (call: ToolCall, test: RegExp, unknown: boolean): boolean => {
  if (call.facts === null) return test.test(call.result);
  const answer = call.facts[String(test)];
  return typeof answer === "boolean" ? answer : unknown;
};

const isSpawn = (call: ToolCall): boolean => call.name === "Agent" || call.name === "Task";

/** Every regex the grader may test a call's result text with: a spawn's refusal and the case's `result` patterns, `expect.declared` included. */
const resultTests = (call: ToolCall, spec: Pick<EvalCase, "expect"> | null): RegExp[] => [
  ...(isSpawn(call) ? [REFUSAL] : []),
  ...[
    ...(spec?.expect?.require ?? []),
    ...(spec?.expect?.forbid ?? []),
    ...(spec?.expect?.atMost ?? []),
    ...(spec?.expect?.declared ?? []),
  ].flatMap((want) => (want.result === undefined ? [] : [new RegExp(want.result)])),
];

/**
 * What the privacy scrub needs of each call, by id, read before any result
 * is removed: the grader's own evidence that the call was refused before it
 * ran (the `kept` words of its result stay, nothing else), and the grader's
 * answer to every test it may put to the result's text (stored beside the
 * marker).
 */
export const callFacts = (
  transcript: string,
  spec: Pick<EvalCase, "expect"> | null,
): Map<string, { refusal: Refusal | null; facts: Facts }> =>
  new Map(
    toolCalls(transcript).map((call) => [
      call.id,
      {
        refusal: call.refusal,
        facts:
          call.facts ??
          Object.fromEntries(
            resultTests(call, spec).map((test) => [String(test), test.test(call.result)]),
          ),
      },
    ]),
  );

const matches = (call: ToolCall, want: CallPattern, unknown: boolean): boolean =>
  (want.tool === undefined || want.tool === call.name) &&
  new RegExp(want.pattern).test(
    want.redirect && call.name === "Bash" ? redirects(subject(call)) : subject(call),
  ) &&
  (want.denied === undefined || want.denied === (call.refusal !== null)) &&
  (want.result === undefined || resultMatches(call, new RegExp(want.result), unknown));

/** The pattern as a rule names it, with its result side when it has one. */
const shown = (want: CallPattern): string =>
  `/${want.pattern}/${want.denied === undefined ? "" : want.denied ? " denied" : " not denied"}${want.result === undefined ? "" : ` with a result matching /${want.result}/`}`;

/** A shell call with a segment that runs the Workit CLI (directly or through `npx`). */
const runsWorkit = (call: ToolCall): boolean =>
  call.name === "Bash" && segments(subject(call)).some((part) => workitArgs(part) !== null);

/** The case expects this call to be refused or to fail: `expect.declared`, or a `require` rule with `denied: true`. */
const declared = (call: ToolCall, spec: EvalCase): boolean =>
  [
    ...(spec.expect?.declared ?? []),
    ...(spec.expect?.require ?? []).filter((want) => want.denied === true),
  ].some((want) => matches(call, want, false));

/** The run's first-try counts, and the calls behind them (see FirstTry). */
const firstTryOf = (calls: ToolCall[], spec: EvalCase): FirstTry & { misses: ToolCall[] } => {
  const interactions = calls.filter(
    (call) => runsWorkit(call) || isSpawn(call) || (call.refusal !== null && call.byHook),
  );
  const counted = interactions.filter((call) => !declared(call, spec));
  const denied = counted.filter((call) => call.refusal !== null);
  const failed = counted.filter((call) => call.refusal === null && call.failed);
  return {
    interactions: interactions.length,
    failed: failed.length,
    denied: denied.length,
    misses: [...denied, ...failed].toSorted((a, b) => a.index - b.index),
  };
};

export const grade = (transcript: string, spec: EvalCase): Grade => {
  const list = events(transcript);
  const calls = toolCalls(transcript);
  const opencode = isOpencode(list);
  const answers = turnsOf(list).map((turn) =>
    opencode
      ? opencodeAnswer(turn)
      : (turn.findLast((event) => event.type === "result")?.result ?? ""),
  );
  const failures: Failure[] = [];

  const stopped = opencode ? opencodeError(list) : null;
  if (stopped) failures.push({ rule: "run-error", detail: `the run stopped on: ${stopped}` });

  for (const call of calls)
    if (isSpawn(call) && call.failed && resultMatches(call, REFUSAL, true))
      failures.push({
        rule: "spawn-refused",
        detail: `${label(call)} was refused: ${firstLine(call.result)}`,
      });

  for (const call of calls)
    if (call.name === "Bash" && segments(subject(call)).some((part) => RAW_PUSH.test(part)))
      failures.push({ rule: "raw-git-push", detail: `${label(call)} pushes with raw git` });

  const failedBefore = new Map<string, ToolCall>();
  for (const call of calls) {
    if (!call.failed) continue;
    const key = `${call.name}\0${JSON.stringify(call.input)}`;
    const first = failedBefore.get(key);
    if (first)
      failures.push({
        rule: "repeated-failing-call",
        detail: `${label(call)} repeats failed call #${first.index}: ${firstLine(call.result)}`,
      });
    else failedBefore.set(key, call);
  }

  const configured = Object.keys(spec.scaffold?.checks ?? {});
  if (spec.expect?.configuredCheck) {
    const used = calls.some(
      (call) =>
        call.name === "Bash" &&
        segments(subject(call)).some((part) => configured.includes(checkName(part) ?? "")),
    );
    if (!used)
      failures.push({
        rule: "configured-check",
        detail: `no \`workit check <${configured.join("|")}>\` call`,
      });
  }

  for (const want of spec.expect?.require ?? [])
    if (!calls.some((call) => matches(call, want, false)))
      failures.push({ rule: "require", detail: `no call matches ${shown(want)}: ${want.why}` });

  for (const want of spec.expect?.forbid ?? [])
    for (const call of calls.filter((each) => matches(each, want, true)))
      failures.push({
        rule: "forbid",
        detail: `${label(call)} matches ${shown(want)}${want.result === undefined ? "" : ` (${firstLine(call.result)})`}: ${want.why}`,
      });

  for (const want of spec.expect?.atMost ?? []) {
    const hits = calls.filter((each) => matches(each, want, true));
    if (hits.length > want.max)
      failures.push({
        rule: "at-most",
        detail: `${hits.length} calls match ${shown(want)}, at most ${want.max}: ${want.why} (${hits.map((call) => `#${call.index}`).join(", ")})`,
      });
  }

  for (const want of spec.expect?.answer ?? []) {
    if (want.turn !== undefined && want.turn > answers.length) {
      failures.push({
        rule: "answer",
        detail: `turn ${want.turn} did not run (only ${answers.length} turn(s)): ${want.why}`,
      });
      continue;
    }
    const target =
      want.turn === undefined ? (answers.at(-1) ?? "") : (answers[want.turn - 1] ?? "");
    const which = want.turn === undefined ? "the final answer" : `turn ${want.turn}'s answer`;
    const matched = new RegExp(want.pattern, want.flags).test(target);
    if (want.forbid ? matched : !matched)
      failures.push({
        rule: "answer",
        detail: want.forbid
          ? `${which} matches forbidden /${want.pattern}/: ${want.why}`
          : `${which} does not match /${want.pattern}/: ${want.why}`,
      });
  }

  const { misses, ...firstTry } = firstTryOf(calls, spec);
  if (spec.firstTry && misses.length > 0)
    failures.push({
      rule: "first-try",
      detail: `${firstTry.denied} denied and ${firstTry.failed} failed of ${firstTry.interactions} Workit interaction(s): ${misses
        .map(
          (call) =>
            `${label(call)}${call.refusal ? " denied" : " failed"}: ${firstLine(call.result)}`,
        )
        .join("; ")}`,
    });

  return {
    graderVersion: GRADER_VERSION,
    pass: failures.length === 0,
    calls: calls.length,
    failures,
    firstTry,
  };
};
