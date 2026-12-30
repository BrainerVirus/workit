// Usage limits seen by a host hook (#655). A tool or assistant error that
// names a provider usage limit (Claude Code's `You've hit your weekly limit ·
// resets 7pm (America/Santiago)`, its 5-hour and per-model limits, OpenAI's
// usage limit, a 429 quota or a long retry-after) marks the provider
// exhausted until the parsed reset, else until `models.limitWindow` (default
// 5h) has passed. A short 429 rate limit is not a usage limit. What the text
// says of its reach (one model, one Claude family, the account) goes with the
// mark: a later answer of a model that it covers ends it (core/model-fallback.ts).
//
// Claude Code: the Agent hook (agent-model.ts) reads the tails of this
// project's recent transcripts, where a dead worker's last assistant entry is
// the limit text; it and the Stop hook also read which turns succeeded. OpenCode: the plugin hands a failed subagent
// call's error here, and a background subagent's `session.execution.failed`.
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  claimRedispatch,
  exhaustedProviders,
  firstSighting,
  liftExhausted,
  limitScope,
  limitWindowMs,
  markExhausted,
  promptKey,
  providerOf,
  tryRuns,
  untilText,
  inOwnWords,
  wasRedispatched,
  type Scope,
} from "../core/model-fallback";
import { ranOn, type RanOn } from "../core/ran-on";
import {
  claudeAgentModel,
  nextSpawnModel,
  roleForAgentType,
  whenUsedUp,
} from "../core/role-models";
import { redactProse } from "../forge/redact";

export type UsageLimit = {
  /** The provider the text names, else null (the caller knows the model). */
  provider: string | null;
  /** A per-model limit (Claude's Opus or Sonnet limit), else null. */
  family: string | null;
  /** The reset the text names, else null. */
  resetAt: Date | null;
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
/** A time word after "resets" or "try again": "in 2h", "at 3pm", "3am", "later", "Nov 5". */
const TIME_WORD = String.raw`(?:\d|(?:in|at|on|later|tomorrow|soon)\b|(?:${[...WEEKDAYS, ...MONTHS].join("|")})[a-z]*\b)`;
/**
 * What follows a provider's "… limit reached": the end of the line, an epoch
 * (`|<seconds>`), or its reset with a time word, after an optional separator.
 * A report quoting "the weekly limit reached, resets handling" is none.
 */
const LIMIT_END = String.raw`(?=\s*(?:\|\d{10}\b|(?:[∙·•|,:\-–—.]\s*)?(?:$|\(?(?:resets?|try again)\s+${TIME_WORD})))`;
/** Provider error shapes, never a bare phrase: prose about limits is not one. */
const LIMIT_PATTERNS = [
  // Claude Code past its plan: "You're out of extra usage · resets 7pm (UTC)", "You're out of usage credits."
  /\b(?:you(?:'|\u2019)re|your org(?:anization)? is) out of (?:extra usage|usage credits|usage)(?=\s*(?:$|[·.]))/imu,
  // ChatGPT's plan, the whole message.
  /^\s*the usage limit has been reached\.?\s*$/iu,
  // "5-hour limit reached ∙ resets 3am", "Claude AI usage limit reached|<epoch>": the phrase ends
  // the message or runs into its reset, so a report quoting "the 5-hour limit reached message" is none.
  new RegExp(String.raw`\bclaude(?: ai)? usage limit reached${LIMIT_END}`, "imu"),
  new RegExp(
    String.raw`\b(?:5-hour|five-hour|weekly|daily|monthly|session|opus|sonnet|fable|haiku)(?: (?:token|request))? limit reached${LIMIT_END}`,
    "imu",
  ),
  /\busage limit\b[^\n]{0,200}\b(?:try again|resets?) (?:in|at)\b/iu,
  /\byou exceeded your current quota\b|\binsufficient_quota\b/iu,
];
/**
 * Claude Code and Codex: "You've hit your weekly limit · resets 7pm", "You've hit
 * your usage limit.", and a line that is only a limit and its reset ("Weekly
 * token limit · resets 7pm").
 */
const NAMED_LIMITS = [
  /\byou(?:'|\u2019)?ve (?:hit|reached) your\b[^.\n]{0,40}\blimit\b/iu,
  new RegExp(
    String.raw`^\s*(?:\w*Error:\s*)?(?:[\w-]+ ){1,4}limit\s*[∙·•|]\s*(?:resets?|try again)\s+${TIME_WORD}`,
    "imu",
  ),
];
/** A limit of how much at once is none, unless it is a plan's: its window or its reset says so. */
const AT_ONCE = /\b(?:rate|requests?|concurren\w*|tokens?|output|context)\b/iu;
const PLAN_WINDOW =
  /\b(?:(?:5|five)[- ]hour|session|daily|weekly|monthly)\b[^.\n]{0,40}\blimit\b/iu;
const PAST_PLAN = /\bout of (?:extra usage|usage credits|usage)\b/iu;
const HOURS_AWAY_MS = 3_600_000;
const hoursAway = (resetAt: Date | null, now: Date): boolean =>
  resetAt !== null && resetAt.getTime() - now.getTime() >= HOURS_AWAY_MS;

/** A 429 or rate_limit counts only with a quota word or a long wait. */
const RATE_LIMIT =
  /\brate_limit(?:_error)?\b|"type":\s*"rate_limit|\bstatus(?:code)?["':\s]+429\b|^\s*(?:\w+Error:\s*)?429\b/imu;
const LONG_WAIT_MS = 15 * 60_000;

const AT_TIME = new RegExp(
  String.raw`\b(?:resets?|reset at|try again at|available again at|retry at)\s+(?:at\s+|on\s+)?` +
    String.raw`(?:(?:${WEEKDAYS.join("|")})[a-z]*,?\s+)?` +
    String.raw`(?:(${MONTHS.join("|")})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?` +
    String.raw`(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([A-Za-z_]+(?:/[A-Za-z_+-]+)*)\))?`,
  "iu",
);
const IN_DURATION =
  /\b(?:try again|resets?|retry|available again)\s+in\s+((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*(?:and\s+)?)+)/iu;
const RETRY_AFTER = /\bretry[- ]after\b["':\s]+(\d+)/iu;
const EPOCH = /\|(\d{10})\b/u;
const ISO_TIME = /\bresets? (?:at|on) (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/iu;
/** "resets Dec 29", with no time: that day's start. */
const ON_DAY = new RegExp(
  String.raw`\bresets?\s+(?:on\s+)?(${MONTHS.join("|")})[a-z]*\.?\s+(\d{1,2})\b(?:\s*\(([A-Za-z_/+-]+)\))?`,
  "iu",
);
const UNIT_MS: Array<[RegExp, number]> = [
  [/^d/u, 86_400_000],
  [/^h/u, 3_600_000],
  [/^m/u, 60_000],
  [/^s/u, 1000],
];

const durationMs = (text: string): number => {
  let total = 0;
  for (const [, amount, unit] of text.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/giu))
    total += Number(amount) * (UNIT_MS.find(([re]) => re.test(unit.toLowerCase()))?.[1] ?? 0);
  return total;
};

/** Milliseconds a zone is ahead of UTC at `at`. */
const zoneOffset = (zone: string, at: Date): number => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const local = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour") % 24,
    get("minute"),
    get("second"),
  );
  return local - (at.getTime() - at.getUTCMilliseconds());
};

const validZone = (zone: string | undefined): string => {
  const fallback = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!zone) return fallback;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return fallback;
  }
};

/** The next `hour:minute` in `zone` after `now` (on `month`/`day` when given). */
const nextWallTime = (
  now: Date,
  zone: string,
  hour: number,
  minute: number,
  date: { month: number; day: number } | null,
): Date => {
  const local = new Date(now.getTime() + zoneOffset(zone, now));
  const year = local.getUTCFullYear();
  let wall = date
    ? Date.UTC(year, date.month, date.day, hour, minute)
    : Date.UTC(year, local.getUTCMonth(), local.getUTCDate(), hour, minute);
  if (wall <= local.getTime())
    wall = date ? Date.UTC(year + 1, date.month, date.day, hour, minute) : wall + 86_400_000;
  const guess = wall - zoneOffset(zone, new Date(wall));
  return new Date(wall - zoneOffset(zone, new Date(guess)));
};

const resetFrom = (text: string, now: Date): Date | null => {
  const epoch = EPOCH.exec(text);
  if (epoch) return new Date(Number(epoch[1]) * 1000);
  const iso = ISO_TIME.exec(text);
  if (iso) return new Date(iso[1]);
  const at = AT_TIME.exec(text);
  if (at && (at[5] || at[4] || at[6])) {
    const [, month, day, hourText, minuteText, meridiem, zone] = at;
    let hour = Number(hourText);
    if (hour > 23 || (meridiem && hour > 12)) return null;
    if (meridiem?.toLowerCase() === "pm" && hour < 12) hour += 12;
    if (meridiem?.toLowerCase() === "am" && hour === 12) hour = 0;
    const date = month
      ? {
          month: MONTHS.indexOf(month.toLowerCase().slice(0, 3)),
          day: Number(day),
        }
      : null;
    return nextWallTime(now, validZone(zone), hour, Number(minuteText ?? 0), date);
  }
  const onDay = ON_DAY.exec(text);
  if (onDay) {
    const date = { month: MONTHS.indexOf(onDay[1].toLowerCase()), day: Number(onDay[2]) };
    return nextWallTime(now, validZone(onDay[3]), 0, 0, date);
  }
  const span = IN_DURATION.exec(text);
  if (span) {
    const ms = durationMs(span[1]);
    if (ms > 0) return new Date(now.getTime() + ms);
  }
  const retry = RETRY_AFTER.exec(text);
  if (retry) return new Date(now.getTime() + Number(retry[1]) * 1000);
  return null;
};

const providerIn = (text: string): string | null => {
  if (/\b(?:claude|anthropic)\b/iu.test(text)) return "anthropic";
  if (/\b(?:openai|chatgpt|codex)\b|\bgpt-/iu.test(text)) return "openai";
  return null;
};

/**
 * The usage limit `text` reports, or null: a short rate limit, an unrelated
 * error or ordinary prose is none.
 */
export const parseUsageLimit = (text: string, now: Date = new Date()): UsageLimit | null => {
  if (!text || text.length > 20_000) return null;
  const resetAt = resetFrom(text, now);
  const named = NAMED_LIMITS.map((pattern) => pattern.exec(text)?.[0]).find(Boolean);
  const limit =
    LIMIT_PATTERNS.some((pattern) => pattern.test(text)) ||
    (!!named && (!AT_ONCE.test(named) || PLAN_WINDOW.test(named) || hoursAway(resetAt, now)));
  const longRateLimit =
    RATE_LIMIT.test(text) && resetAt !== null && resetAt.getTime() - now.getTime() >= LONG_WAIT_MS;
  if (!limit && !longRateLimit) return null;
  const provider = providerIn(text);
  return { provider, family: limitScope(text, provider ?? "").family, resetAt };
};

const QUOTE_MAX = 300;
/** The error's first line as a note quotes it. */
const quoted = (text: string): string => {
  const line = redactProse(text.trim().split("\n")[0] ?? "");
  return line.length > QUOTE_MAX ? `${line.slice(0, QUOTE_MAX - 1)}…` : line;
};

export type LimitSeen = {
  provider: string;
  key: string;
  until: string;
  reason: string;
  lasting?: boolean;
  covers?: Scope["covers"];
  window?: Scope["window"];
  /** Where it was hit, and whether by the one spawn that tried a marked model. */
  cwd: string;
  host: string;
  tried: boolean;
};

/** What the host's own error fields say of a limit; it wins over the text. */
export type HostLimit = Omit<Scope, "model" | "resetKnown"> & {
  /** The Claude family, with `covers: "family"`. */
  family?: string;
  resetAt?: Date | null;
  /** The words for a person, when the host's do not say what to do. */
  reason?: string;
};

/**
 * Mark the provider of a usage limit in `text` exhausted. `model` is the model
 * that ran (its provider wins over one the text names); `host` resolves a bare
 * model name; `said` is what the host itself says of the limit, whatever the
 * wording of the text (empty: only that it is one; false: another fault, so only
 * a text that names a plan's window, a reset hours away or extra usage counts), and `retryAfterMs` is the wait it gave, used
 * when the text names no reset. Null when this is no usage limit or names no
 * provider.
 */
export const recordUsageLimit = (
  text: string,
  context: {
    cwd: string;
    host: string;
    model?: string | null;
    said?: HostLimit | null | false;
    retryAfterMs?: number;
    now?: Date;
  },
): LimitSeen | null => {
  const now = context.now ?? new Date();
  const limit =
    parseUsageLimit(text, now) ??
    (context.said ? { provider: providerIn(text), resetAt: null } : null);
  if (!limit) return null;
  const isPlan = PLAN_WINDOW.test(text) || PAST_PLAN.test(text) || hoursAway(limit.resetAt, now);
  if (context.said === false && !isPlan) return null;
  const { family: saidFamily, resetAt: saidReset, reason: words, ...said } = context.said || {};
  const resetAt =
    (saidReset && saidReset > now ? saidReset : null) ??
    limit.resetAt ??
    (context.retryAfterMs ? new Date(now.getTime() + context.retryAfterMs) : null);
  const provider =
    (context.model ? providerOf(context.model, context.host) : null) ??
    limit.provider ??
    providerOf("", context.host);
  if (!provider) return null;
  const { family, ...read } = limitScope(text, provider, context.model ?? null);
  const scope = { ...read, ...said };
  // The text may name the one family of a window that the host calls the account's.
  if (family && scope.covers === "account") scope.covers = "family";
  const { covers } = scope;
  const own = context.model?.toLowerCase().replace(/^[^/]*\//u, "");
  const alone = {
    family: saidFamily ?? family,
    model: own,
    free: covers,
    paid: covers,
    account: null,
    unknown: null,
  }[covers];
  const key = alone ? `${provider}/${alone}` : provider;
  const resetKnown = !!resetAt && resetAt.getTime() > now.getTime();
  const until = resetKnown ? resetAt : new Date(now.getTime() + limitWindowMs(context.cwd));
  const tried = tryRuns(provider, now);
  const reason = quoted(words ?? text);
  const entry = markExhausted(key, until, reason, now, undefined, {
    ...scope,
    resetKnown,
  });
  const { cwd, host } = context;
  const { until: end, lasting, covers: reach, window } = entry;
  return { provider, key, until: end, reason, lasting, covers: reach, window, cwd, host, tried };
};

/** Whether the limit still stands: no later turn has ended its mark. */
const stillHeld = (seen: LimitSeen, now: Date): boolean =>
  exhaustedProviders(now).some((one) => one.provider === seen.key);

type DeadWorker = {
  label: string;
  prompt: string | null;
  /** Its agent type, where the label does not name it. */
  agent?: string | null;
  /** What the host's spawn takes for a configured model, as the spawn hook reads it. */
  accept?: (model: string) => string | null;
};

/** Whether the person wants no advice about another model (`models.whenUsedUp: "off"`). */
const noAdvice = ({ cwd }: LimitSeen): boolean => whenUsedUp(cwd) === "off";
const clearHint = ({ key }: LimitSeen): string =>
  `Is the limit over already? \`workit models clear ${key}\``;

/** The agent type of a dead worker, and the model with room that its role runs on now, or null. */
const nextFor = (
  { cwd, host }: LimitSeen,
  { label, prompt, agent: type, accept = (model) => model }: DeadWorker,
  now: Date,
): { agent: string; next: string | null } => {
  const agent = type ?? /^subagent (\S+)$/u.exec(label)?.[1] ?? "general";
  const role = roleForAgentType(agent, prompt);
  return { agent, next: role && nextSpawnModel(cwd, role, host, accept, now) };
};

/**
 * After a try that hit the limit again: the spawn to send now, on the next
 * model of the role with room. Such a worker was sent only to look, so it is
 * sent again even when its prompt was once before.
 */
const resendNote = (seen: LimitSeen, worker: DeadWorker, now: Date): string => {
  const { agent, next } = nextFor(seen, worker, now);
  const which = worker.prompt ? ` (it begins "${quoted(worker.prompt).slice(0, 120)}")` : "";
  return next
    ? `It was the one try whether that limit is over. Send it again now: subagent with agent: "${agent}", model: "${next}" and the same description and prompt${which}.`
    : `It was the one try whether that limit is over, and no other model of its role has room. Send it again after the reset with the same prompt${which}${noAdvice(seen) ? `. ${clearHint(seen)}` : ", or name a model of another provider on the spawn."}`;
};

/**
 * The note for the lead when a worker died on a usage limit: re-dispatch it
 * once with the same prompt (its role now runs on the next model), or, when
 * that prompt was already re-dispatched, not again. With no model of its role
 * that has room it waits for the reset, and keeps its one re-dispatch.
 */
export const redispatchNote = (
  limit: LimitSeen,
  worker: DeadWorker,
  now: Date = new Date(),
): string => {
  const off = noAdvice(limit);
  const seen = off ? inOwnWords(limit) : limit;
  const held = stillHeld(seen, now);
  const opening = `Workit: ${worker.label} died on a usage limit (${seen.reason || seen.provider}); ${held ? `${seen.key} is ${seen.lasting ? "out for now" : `marked ${untilText(seen)}`}` : `the limit of ${seen.key} is over by now`}.`;
  if (held && seen.tried) return `${opening} ${resendNote(seen, worker, now)}`;
  const key = worker.prompt ? promptKey(worker.prompt) : null;
  if (held && !(key && wasRedispatched(key, now)) && !nextFor(seen, worker, now).next)
    return `${opening} No other model of its role has room: send it again ${seen.lasting ? "once that is over" : "after the reset"}, with the same prompt. ${clearHint(seen)}`;
  if (key && !claimRedispatch(key, now))
    return `${opening} It was already re-dispatched once after a limit: do not re-dispatch it again; ${off ? `wait for the reset. ${clearHint(seen)}` : "check `workit models show` and wait for the reset or add a model of another provider to its role."}`;
  if (!held) return `${opening} Re-dispatch it once with the same prompt.`;
  return `${opening} Re-dispatch it once with the same prompt: its role now runs on the next model in its list (\`workit models show\` names it).`;
};

const TAIL_BYTES = 16_384;
/** Read only while a limit is marked: one tool result can take 50 KB. */
const TURNS_BYTES = 512 * 1024;

export const tail = (file: string, size: number, bytes = TAIL_BYTES): string => {
  const length = Math.min(size, bytes);
  const buffer = Buffer.alloc(length);
  const fd = openSync(file, "r");
  try {
    readSync(fd, buffer, 0, length, size - length);
  } finally {
    closeSync(fd);
  }
  return buffer.toString("utf8");
};

const start = (file: string): string => {
  const buffer = Buffer.alloc(TAIL_BYTES);
  const fd = openSync(file, "r");
  try {
    return buffer.subarray(0, readSync(fd, buffer, 0, TAIL_BYTES, 0)).toString("utf8");
  } finally {
    closeSync(fd);
  }
};

type Entry = Record<string, unknown>;
const parse = (line: string): Entry | null => {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" ? (value as Entry) : null;
  } catch {
    return null;
  }
};

const textOf = (message: unknown): string => {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: { type?: unknown; text?: unknown; content?: unknown }) =>
      typeof part?.text === "string"
        ? part.text
        : typeof part?.content === "string"
          ? part.content
          : "",
    )
    .join("\n");
};

/** Claude Code writes an API error as a synthetic assistant message. */
const isApiError = (entry: Entry): boolean =>
  entry.isApiErrorMessage === true ||
  !!entry.error ||
  (entry.message as { model?: unknown } | undefined)?.model === "<synthetic>";

/**
 * The last assistant entry of a transcript tail when it is an API error
 * (its text, when it came and the model that ran), else null: a
 * worker's own report that mentions a limit is not one.
 */
const lastApiError = (text: string): { text: string; at: number; model: string | null } | null => {
  const answers = text
    .split("\n")
    .map(parse)
    .filter((entry): entry is Entry => entry?.type === "assistant");
  const last = answers.at(-1);
  if (!last || !isApiError(last)) return null;
  const ran = answers.findLast((entry) => !isApiError(entry))?.message;
  const model = (ran as { model?: unknown } | undefined)?.model;
  return {
    text: textOf(last.message),
    at: Date.parse(String(last.timestamp)),
    model: typeof model === "string" ? model : null,
  };
};

/**
 * When the request behind an answer was sent: the time of the prompt or tool
 * result it replies to, up the chain of entries. Null when the tail does not
 * reach it: such an answer proves nothing.
 */
const requestTime = (answer: Entry, byId: Map<unknown, Entry>): Date | null => {
  const seen = new Set<Entry>();
  let entry: Entry | undefined = answer;
  while (entry && entry.type !== "user" && !seen.has(entry)) {
    seen.add(entry);
    entry = byId.get(entry.parentUuid);
  }
  const at = entry?.type === "user" ? Date.parse(String(entry.timestamp)) : Number.NaN;
  return at > 0 ? new Date(at) : null;
};

/**
 * End the marks that a later answer in this Claude Code transcript disproves:
 * the newest answer of each model, by the time its request was sent.
 */
const liftByTranscript = (file: string, size: number, now: Date): void => {
  const entries = tail(file, size, TURNS_BYTES)
    .split("\n")
    .map(parse)
    .filter((entry): entry is Entry => entry !== null);
  const byId = new Map<unknown, Entry>(entries.map((entry) => [entry.uuid, entry]));
  const done = new Set<string>();
  for (const entry of entries.toReversed()) {
    if (entry.type !== "assistant" || isApiError(entry)) continue;
    const { model, usage } = (entry.message ?? {}) as {
      model?: unknown;
      usage?: { output_tokens?: unknown };
    };
    if (typeof model !== "string" || done.has(model) || usage?.output_tokens === 0) continue;
    const began = requestTime(entry, byId);
    if (!began) continue;
    done.add(model);
    liftExhausted(model, "claude_code", began, now);
  }
};

/** Claude Code's Stop: the session that just answered shows that a limit is over. Never throws. */
export const observeClaudeAnswer = (transcript: string | null, now: Date = new Date()): void => {
  try {
    if (transcript && exhaustedProviders(now).length)
      liftByTranscript(transcript, statSync(transcript).size, now);
  } catch {
    // The next spawn reads the transcripts again.
  }
};

/** The model and effort of the last answer in a Claude Code transcript; null when its end has none. */
export const transcriptModel = (file: string): RanOn | null => {
  try {
    const last = tail(file, statSync(file).size, TURNS_BYTES)
      .split("\n")
      .map(parse)
      .findLast((entry) => entry?.type === "assistant" && !isApiError(entry));
    return last
      ? ranOn((last.message as { model?: unknown } | undefined)?.model, last.effort)
      : null;
  } catch {
    return null;
  }
};

/** The first user prompt of a subagent transcript (its spawn prompt), or null. */
export const firstPrompt = (file: string): string | null => {
  for (const line of start(file).split("\n")) {
    const entry = parse(line);
    if (entry?.type === "user") return textOf(entry.message) || null;
  }
  return null;
};

/** What the file that Claude Code keeps beside a subagent transcript says of `key`, or null. */
export const agentMeta = (file: string, key: "agentType" | "description"): string | null => {
  try {
    const value = parse(readFileSync(file.replace(/\.jsonl$/u, ".meta.json"), "utf8"))?.[key];
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
};

/** Claude Code's project directory name for a cwd. */
export const claudeProjectSlug = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/gu, "-");

const listDir = (dir: string): string[] => {
  try {
    return readdirSync(dir).map((name) => path.join(dir, name));
  } catch {
    return [];
  }
};

const SCAN_MS = 30 * 60_000;

/**
 * Claude Code (#655): read this project's transcripts written in the last 30
 * minutes; each whose last assistant entry is a usage limit marks Anthropic
 * (or the model family) exhausted, once per transcript state, and each later
 * answer ends such a mark. Returns a note
 * per worker that died on it and a switch notice when the lead itself did (none
 * with `models.whenUsedUp: "off"`: nothing is left to do).
 */
export const scanClaudeTranscripts = (
  cwd: string,
  env: NodeJS.ProcessEnv,
  now: Date = new Date(),
): string[] => {
  const projects = path.join(
    env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), ".claude"),
    "projects",
  );
  const project = path.join(projects, claudeProjectSlug(cwd));
  const deaths: Array<{ file: string; worker: boolean; seen: LimitSeen }> = [];
  const recent: Array<{ file: string; size: number; mtimeMs: number }> = [];
  const files = listDir(project).flatMap((entry) =>
    entry.endsWith(".jsonl")
      ? [{ file: entry, worker: false }]
      : listDir(path.join(entry, "subagents"))
          .filter((file) => file.endsWith(".jsonl"))
          .map((file) => ({ file, worker: true })),
  );
  for (const { file, worker } of files)
    try {
      const stat = statSync(file);
      if (now.getTime() - stat.mtimeMs > SCAN_MS) continue;
      recent.push({ file, size: stat.size, mtimeMs: stat.mtimeMs });
      const last = lastApiError(tail(file, stat.size));
      // The limit counts from when it was hit, not from this look at it.
      const at = last && last.at > 0 && last.at < now.getTime() ? new Date(last.at) : now;
      if (!last || !parseUsageLimit(last.text, at)) continue;
      if (!firstSighting(`${file}:${stat.size}`, now)) continue;
      const seen = recordUsageLimit(last.text, {
        cwd,
        host: "claude_code",
        model: last.model,
        now: at,
      });
      if (seen) deaths.push({ file, worker, seen });
    } catch {
      // An unreadable transcript is skipped.
    }
  for (const { file, size, mtimeMs } of recent)
    try {
      // Nothing written since the first mark: no answer in it is later.
      if (exhaustedProviders(now).some((one) => Date.parse(one.since) < mtimeMs))
        liftByTranscript(file, size, now);
    } catch {
      // As above.
    }
  return deaths.flatMap(({ file, worker, seen }) => {
    if (worker)
      return redispatchNote(
        seen,
        {
          label: `worker ${path.basename(file, ".jsonl")}`,
          prompt: firstPrompt(file),
          agent: agentMeta(file, "agentType"),
          accept: claudeAgentModel,
        },
        now,
      );
    return stillHeld(seen, now) && !noAdvice(seen)
      ? `Workit: this session hit a usage limit (${seen.reason}); ${seen.key} is marked ${untilText(seen)}. Claude Code runs only Anthropic models: Workit cannot switch this session, so continue on another host or after the reset.`
      : [];
  });
};
