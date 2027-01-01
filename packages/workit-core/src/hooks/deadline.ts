// The hook's own deadline (issue #309). A host kills a hook past its timeout
// and discards its output; under machine load that silently drops the Workit
// context and gates. Past this deadline, below every host timeout, the hook
// answers a minimal valid result naming the skip and records it for doctor.
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { processStart, programFailed } from "../core/compiled";
import { resolveStateDir } from "../core/logger";
import { withGitBudget } from "../git/run";
import { deniedUnjudged, LATE_DENY_REASON, type DeadlineCallKind } from "./deadline-class";
import { dispatchHook } from "./handle";
import type { HookDecision, HookEventKind, HookInput, HostAdapter, RenderedHook } from "./protocol";

export const HOOK_SKIP_TEXT = "workit context skipped: host under load";

/** For a host without its own row; Claude Code's prompt/tool/subagent value. */
export const HOOK_DEADLINE_MS = 8_000;

/**
 * Per host, by native event ("" for the rest): a margin below the host's own
 * timeout, left for a dispatch that started in time. Claude Code registers
 * 15 s (20 s for SessionStart and Stop); Codex defaults to 600 s and Workit
 * registers 20 s for Stop.
 */
export const HOST_DEADLINES: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  claude_code: { "": 8_000, SessionStart: 16_000, Stop: 16_000 },
  codex_cli: { "": 45_000, Stop: 16_000 },
  codex_desktop: { "": 45_000, Stop: 16_000 },
  antigravity_cli: { "": 20_000, Stop: 16_000 },
  antigravity_t3: { "": 20_000, Stop: 16_000 },
  cursor: { "": 45_000 },
};

/**
 * Per host, the hard limit for a tool call's judgement (PRE_TOOL events): a
 * hook that starts past its HOST_DEADLINES value but before this one still
 * judges the call, since the judgement takes milliseconds and skipping it lets
 * the call through unjudged. It stays below the host's own timeout (Claude
 * Code kills a hook at 15 s and fails open). A host without a row, or an event
 * with its own HOST_DEADLINES row, keeps hard = soft.
 */
export const HOST_HARD_LIMITS: Readonly<Record<string, number>> = {
  claude_code: 12_000,
  codex_cli: 45_000,
  codex_desktop: 45_000,
  antigravity_cli: 24_000,
  antigravity_t3: 24_000,
  cursor: 45_000,
};

/** What git may still take past a hook's limit; every host waits at least 3 s longer than that limit. */
const HOST_KILL_MARGIN_MS = 2_000;

/** The events that judge a tool call; only these run past the soft deadline. */
const PRE_TOOL: ReadonlySet<HookEventKind | null> = new Set(["shell.pre", "write.pre", "tool.pre"]);

/** One JSON HookSkip per line; `workit doctor` (hook_deadline) reads it. */
export const HOOK_SKIPS_FILE = "hook-skips.jsonl";

/**
 * `skip`: the hook answered the minimal result; `late`: it answered in full,
 * past the deadline (stage `done`), or started a tool call's judgement past it
 * (stage `dispatch`, written before the handler runs so a host kill keeps it);
 * `deny`: past the hard limit, a tool call where the hook is the only gate was
 * denied unjudged (deadline-class.ts).
 */
export type HookSkip = {
  at: string;
  host: string;
  event: HookEventKind | null;
  outcome: "skip" | "late" | "deny";
  stage: "input" | "dispatch" | "done";
  elapsedMs: number;
};

export type HookDeadline = {
  /** Milliseconds from `startedAt`; by default WORKIT_HOOK_DEADLINE_MS, else HOST_DEADLINES. */
  deadlineMs?: number;
  /**
   * Epoch ms the budget counts from; the call by default. A hook-process
   * entry passes PROCESS_START so its start-up and module load count too.
   */
  startedAt?: number;
  now?: () => number;
  /** The handler step; dispatchHook unless a host handles the event itself. */
  dispatch?: (
    adapter: HostAdapter,
    raw: unknown,
    env: NodeJS.ProcessEnv,
  ) => (RenderedHook & { error: string | null }) | Promise<RenderedHook & { error: string | null }>;
  record?: (skip: HookSkip) => void;
};

export type DeadlineResult = RenderedHook & { error: string | null; skipped: boolean };

const override = (env: NodeJS.ProcessEnv): number | null => {
  const value = Number(env.WORKIT_HOOK_DEADLINE_MS);
  return Number.isFinite(value) && value > 0 ? value : null;
};

/** The deadline for one native event; `native` undefined gives the host's shortest. */
export const hookDeadlineMs = (env: NodeJS.ProcessEnv, host = "", native?: string): number => {
  const row = HOST_DEADLINES[host];
  return (
    override(env) ??
    (row
      ? native === undefined
        ? Math.min(...Object.values(row))
        : (row[native] ?? row[""])
      : HOOK_DEADLINE_MS)
  );
};

/**
 * The hard limit for one native event's tool-call judgement. The
 * WORKIT_HOOK_DEADLINE_MS override sets both limits, so it stays the one
 * number a user tunes; an event with its own HOST_DEADLINES row keeps its soft
 * value.
 */
export const hookHardLimitMs = (env: NodeJS.ProcessEnv, host: string, native: string): number => {
  const soft = hookDeadlineMs(env, host, native);
  if (override(env) !== null || HOST_DEADLINES[host]?.[native] !== undefined) return soft;
  return Math.max(soft, HOST_HARD_LIMITS[host] ?? soft);
};

const skipsFile = (stateDir: string) => path.join(stateDir, HOOK_SKIPS_FILE);

/** Best effort: a read-only state dir never changes the hook's answer. */
export const recordHookSkip = (skip: HookSkip, stateDir: string = resolveStateDir()): void => {
  try {
    mkdirSync(stateDir, { recursive: true });
    appendFileSync(skipsFile(stateDir), `${JSON.stringify(skip)}\n`);
  } catch {
    // The skip still reached the host; only the doctor count is lost.
  }
};

const QUIET: ReadonlySet<HookEventKind | null> = new Set([
  "stop",
  "subagent.stop",
  "shell.post",
  "question.post",
  "compact.pre",
  "compact.post",
  "prompt.submit",
  null,
]);

/** The minimal answer: the skip named where the event has a model channel, else no decision. */
const skipDecision = (event: HookEventKind | null): HookDecision =>
  QUIET.has(event) ? { kind: "none" } : { kind: "context", text: HOOK_SKIP_TEXT };

const TIMED_OUT = Symbol("timed out");

/** Resolves to `work`'s value, or TIMED_OUT when `ms` passes first. */
export const within = async <T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, ms));
    timer.unref?.();
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
};

export const isTimedOut = (value: unknown): value is typeof TIMED_OUT => value === TIMED_OUT;

type Budget = Required<Pick<HookDeadline, "now" | "record">> & {
  startedAt: number;
  /** The host's shortest until the payload names its event. */
  deadlineMs: number;
  /** The host whose HOST_DEADLINES row refines it per event; null when the caller fixed it. */
  host: string | null;
};

/** Epoch ms this process started. */
export const PROCESS_START = processStart();

export const hookBudget = (
  env: NodeJS.ProcessEnv,
  options: HookDeadline = {},
  host = "",
): Budget => {
  const now = options.now ?? Date.now;
  return {
    now,
    record: options.record ?? ((skip) => recordHookSkip(skip)),
    startedAt: options.startedAt ?? now(),
    deadlineMs: options.deadlineMs ?? hookDeadlineMs(env, host),
    host: options.deadlineMs === undefined ? host : null,
  };
};

/** Reads the whole payload, or null when the deadline passes first. */
export const readWithin = async (
  stdin: AsyncIterable<unknown> | Iterable<unknown>,
  budget: Budget,
): Promise<string | null> => {
  const read = (async () => {
    let text = "";
    for await (const chunk of stdin) text += String(chunk);
    return text;
  })();
  const text = await within(read, budget.startedAt + budget.deadlineMs - budget.now());
  return isTimedOut(text) ? null : text;
};

/** The payload's native event name and kind, null where it names none. */
const parsedEvent = (
  adapter: HostAdapter,
  raw: unknown,
  env: NodeJS.ProcessEnv,
): { native: string | null; event: HookEventKind | null; input: HookInput | null } => {
  const parsed = raw === undefined ? null : adapter.parse(raw, env);
  const event = parsed ? (parsed.ok ? parsed.input.event.kind : parsed.event) : null;
  return { native: parsed?.native ?? null, event, input: parsed?.ok ? parsed.input : null };
};

/** A parsed tool call as deadline-class.ts reads it; null for every other event. */
const deadlineCall = (
  input: HookInput | null,
): { kind: DeadlineCallKind; text: string; agentType: string | null } | null => {
  const event = input?.event;
  const agentType = input?.session.agentType ?? null;
  if (event?.kind === "shell.pre") return { kind: "shell", text: event.command, agentType };
  if (event?.kind === "write.pre")
    return {
      kind: "write",
      text: [...(event.paths ?? []), event.text ?? ""].join("\n"),
      agentType,
    };
  if (event?.kind === "tool.pre") return { kind: "tool", text: event.tool, agentType };
  return null;
};

/** Records one outcome; returns the parsed native event name for rendering. */
const note = (
  adapter: HostAdapter,
  raw: unknown,
  env: NodeJS.ProcessEnv,
  budget: Budget,
  outcome: HookSkip["outcome"],
  stage: HookSkip["stage"],
): { native: string | null; event: HookEventKind | null } => {
  const { native, event } = parsedEvent(adapter, raw, env);
  budget.record({
    at: new Date(budget.now()).toISOString(),
    host: adapter.descriptor.host,
    event,
    outcome,
    stage,
    elapsedMs: Math.round(budget.now() - budget.startedAt),
  });
  return { native, event };
};

/** The minimal result for a skipped hook, rendered in the host's own shape. */
export const skippedHook = (
  adapter: HostAdapter,
  raw: unknown,
  env: NodeJS.ProcessEnv,
  budget: Budget,
  stage: HookSkip["stage"],
): DeadlineResult => {
  const { native, event } = note(adapter, raw, env, budget, "skip", stage);
  return {
    ...adapter.render(skipDecision(event), native),
    error: `${HOOK_SKIP_TEXT} (past the ${budget.deadlineMs} ms hook deadline)`,
    skipped: true,
  };
};

/**
 * The answer for a tool call left unjudged: past the hard limit, a call where
 * the hook is the only gate (deadline-class.ts) is denied with a retry, every
 * other call skips. `overran`: a judgement bounded by the hard limit timed
 * out. Under the hard limit it always skips. After a compiled program that gave
 * no answer every tool call is denied: that program took the time.
 */
const unjudged = (
  adapter: HostAdapter,
  raw: unknown,
  env: NodeJS.ProcessEnv,
  budget: Budget,
  hardMs: number,
  overran = false,
): DeadlineResult => {
  const failed = programFailed();
  const past = failed || overran || budget.now() - budget.startedAt > hardMs;
  const parsed = past ? parsedEvent(adapter, raw, env) : null;
  const call = parsed && PRE_TOOL.has(parsed.event) ? deadlineCall(parsed.input) : null;
  const types = [call?.agentType ?? null, ...(parsed?.input?.session.openTypes ?? [])];
  if (!call || !(failed || types.some((type) => deniedUnjudged(call.kind, call.text, type))))
    return skippedHook(adapter, raw, env, budget, "dispatch");
  const { native } = note(adapter, raw, env, budget, "deny", "dispatch");
  return {
    ...adapter.render({ kind: "deny", reason: LATE_DENY_REASON, unblock: null }, native),
    error: `workit denied an unjudged tool call (past the ${hardMs} ms hard limit)`,
    skipped: true,
  };
};

/**
 * dispatchHook under the deadline: a hook already past it answers the
 * minimal result without running the handler, and a handler that overruns
 * it is abandoned. A synchronous handler cannot be interrupted once started;
 * one that finishes late answers in full and is recorded as late. A tool
 * call's judgement (PRE_TOOL) that starts past the deadline but before the
 * host's hard limit still runs, recorded as late first and bounded by it.
 * Past the hard limit, a call only the hook gates is denied unjudged
 * (`unjudged`). The payload read before this has no event to judge by yet, so
 * a read that overruns keeps the plain skip.
 */
export const dispatchWithin = async (
  adapter: HostAdapter,
  raw: unknown,
  env: NodeJS.ProcessEnv,
  budget: Budget,
  dispatch: NonNullable<HookDeadline["dispatch"]> = dispatchHook,
): Promise<DeadlineResult> => {
  const rawObj = raw as { hook_event_name?: unknown; hookEventName?: unknown } | null;
  const native = rawObj?.hook_event_name ?? rawObj?.hookEventName;
  const hardMs =
    budget.host !== null && typeof native === "string"
      ? hookHardLimitMs(env, budget.host, native)
      : budget.deadlineMs;
  if (budget.host !== null && typeof native === "string")
    budget.deadlineMs = hookDeadlineMs(env, budget.host, native);
  const remaining = () => budget.startedAt + budget.deadlineMs - budget.now();
  // A hook that starts late has less for git: past the limit, HOST_KILL_MARGIN_MS is left before the host ends it.
  const gitMs = () => Math.max(0, budget.startedAt + hardMs + HOST_KILL_MARGIN_MS - budget.now());
  const run = () =>
    within(
      Promise.resolve().then(() => withGitBudget(gitMs(), () => dispatch(adapter, raw, env)).value),
      remaining(),
    );
  if (remaining() > 0) {
    const result = await run();
    if (isTimedOut(result))
      return unjudged(adapter, raw, env, budget, hardMs, budget.deadlineMs >= hardMs);
    if (remaining() < 0) note(adapter, raw, env, budget, "late", "done");
    return { ...result, skipped: false };
  }
  const judgeLate =
    budget.startedAt + hardMs - budget.now() > 0 &&
    PRE_TOOL.has(parsedEvent(adapter, raw, env).event);
  if (!judgeLate) return unjudged(adapter, raw, env, budget, hardMs);
  // The row comes first: a host that kills the hook at its own timeout still leaves it.
  note(adapter, raw, env, budget, "late", "dispatch");
  budget.deadlineMs = hardMs;
  const result = await run();
  if (isTimedOut(result)) return unjudged(adapter, raw, env, budget, hardMs, true);
  return { ...result, skipped: false };
};
