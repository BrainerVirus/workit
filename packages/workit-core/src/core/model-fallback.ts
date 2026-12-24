// Model fallback on a usage limit (#655): a subscription that hits its usage
// limit (Anthropic 5-hour or weekly, OpenAI usage limit, a 429 quota) is
// marked exhausted until its reset, per user, in `model-limits.jsonl` under the
// state dir. A role whose `models.roles` value is an ordered list then runs on
// the first model whose provider is not exhausted (core/role-models.ts), and
// on its primary again once the reset passes, or earlier, once a turn that began
// after the mark succeeds: the limit was lifted then (liftExhausted).
//
// A limit makes many hook processes write at the same moment, so a record is
// one appended line and nothing is read, changed and written back: no mark is
// lost, no lock is waited for, and the first line of a claim wins it. A mark and
// its end are compared by their times, so the order of their lines does not count.
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import path from "node:path";
import { withLedgerLock } from "../ledger";
import { resolveStateDir } from "./logger";
import { hostFamily, modelSources } from "./workspaces";

export const LIMITS_FILE = "model-limits.jsonl";
/** What an older Workit wrote, and may still write from another host: only read here. */
const LEGACY_FILE = "model-limits.json";
export const DEFAULT_LIMIT_WINDOW_MS = 5 * 3_600_000;
/** Claims older than this no longer count. */
const KEEP_MS = 9 * 86_400_000;
/** Past this size the file is set aside, so a hook never reads a long history. */
const ROTATE_BYTES = 256 * 1024;
/** A set-aside file is replaced once its last line is this old: past a monthly limit's reset. */
const SET_ASIDE_MS = 35 * 86_400_000;

export type Exhaustion = { until: string; since: string; reason: string };
/**
 * `seen`: limit evidence already counted (a transcript tail, an OpenCode call).
 * `redispatched`: worker prompts already re-dispatched once after a limit.
 */
type ClaimKind = "seen" | "redispatched";
type Line =
  | ({ kind: "exhausted"; id: string } & Exhaustion)
  /** Every mark of `id` recorded before `at` is over. */
  | { kind: "lifted"; id: string; at: string }
  | { kind: ClaimKind; id: string; at: string; by: string };

const FAMILIES = ["fable", "opus", "sonnet", "haiku"] as const;

/** The Claude family a model name belongs to (`opus` for `claude-opus-5`), or null. */
const modelFamily = (model: string): string | null =>
  FAMILIES.find((family) => model.toLowerCase().includes(family)) ?? null;

/**
 * The subscription a model runs on: the `provider/` prefix when it has one
 * (OpenCode's `providerID/modelID`, a gateway's `anthropic/claude-…`), else
 * `anthropic` for a Claude name, `openai` for a GPT, o-series or Codex name,
 * else the host's own provider (Claude Code: anthropic, Codex: openai), else null.
 */
export const providerOf = (model: string, host?: string | null): string | null => {
  const trimmed = model.trim().toLowerCase();
  const slash = trimmed.indexOf("/");
  if (slash > 0) return trimmed.slice(0, slash);
  if (/^(?:claude|sonnet|opus|haiku|fable)\b|(?:^|[.-])claude-/u.test(trimmed)) return "anthropic";
  if (/^(?:gpt|o\d|codex|chatgpt)\b/u.test(trimmed)) return "openai";
  const family = host ? hostFamily(host) : null;
  if (family === "claude_code") return "anthropic";
  if (family === "codex") return "openai";
  return null;
};

const storePath = (stateDir?: string) => path.join(stateDir ?? resolveStateDir(), LIMITS_FILE);

const readText = (file: string): string => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

const parseObject = (text: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const legacyLines = (file: string): Line[] => {
  const store = parseObject(readText(file)) ?? {};
  const entries = (key: string) => Object.entries((store[key] as object | null | undefined) ?? {});
  return [
    ...entries("exhausted").map(([id, entry]) => ({ kind: "exhausted" as const, id, ...entry })),
    ...(["seen", "redispatched"] as const).flatMap((kind) =>
      entries(kind).map(([id, at]) => ({ kind, id, at, by: "" })),
    ),
  ];
};

/** Every record, oldest first. A line a killed writer cut short is skipped. */
const readLines = (stateDir?: string): Line[] => {
  const file = storePath(stateDir);
  // The live file before the set-aside one: a rotation in between is read twice, never missed.
  const live = readText(file);
  const lines = `${readText(`${file}.old`)}\n${live}`.split("\n").flatMap((text) => {
    const line = text ? parseObject(text) : null;
    return line && typeof line.id === "string" ? [line as Line] : [];
  });
  return [...legacyLines(path.join(path.dirname(file), LEGACY_FILE)), ...lines];
};

const replaceable = (file: string): boolean => {
  try {
    return Date.now() - statSync(file).mtimeMs > SET_ASIDE_MS;
  } catch {
    return true;
  }
};

/**
 * Set a full file aside by a rename, which takes a concurrent append along.
 * It replaces the last one only when everything in that is past SET_ASIDE_MS. The
 * lock is never waited for: another process is rotating then.
 */
const rotate = (file: string): void => {
  if (statSync(file).size < ROTATE_BYTES || !replaceable(`${file}.old`)) return;
  withLedgerLock(
    file,
    () => {
      if (statSync(file).size >= ROTATE_BYTES && replaceable(`${file}.old`))
        renameSync(file, `${file}.old`);
    },
    0,
  );
};

/** One write in append mode; false when the state dir takes none, which never fails a hook. */
const append = (line: Line, stateDir?: string): boolean => {
  const file = storePath(stateDir);
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    // The leading newline ends a line a killed writer cut short.
    appendFileSync(file, `\n${JSON.stringify(line)}\n`);
  } catch {
    return false;
  }
  try {
    rotate(file);
  } catch {
    // The next record tries again.
  }
  return true;
};

/** Claim `id` once among all processes: the first line in the file wins. */
const claim = (kind: ClaimKind, id: string, now: Date, stateDir?: string): boolean => {
  const cutoff = now.getTime() - KEEP_MS;
  const holder = () =>
    readLines(stateDir).find(
      (line) => line.kind === kind && line.id === id && Date.parse(line.at) > cutoff,
    );
  if (holder()) return false;
  const mine: Line = { kind, id, at: now.toISOString(), by: randomUUID() };
  if (!append(mine, stateDir)) return true;
  const first = holder();
  return !first || (first.kind === kind && first.by === mine.by);
};

const timeOf = (iso: string): number => Date.parse(iso) || 0;

/**
 * What holds at `now` for each key: the latest reset of its marks that no
 * later turn ended, and since when the first of them was seen.
 */
const exhaustions = (now: Date, stateDir?: string): Map<string, Exhaustion> => {
  const lines = readLines(stateDir);
  const lifted = new Map<string, number>();
  for (const line of lines)
    if (line.kind === "lifted")
      lifted.set(line.id, Math.max(lifted.get(line.id) ?? 0, timeOf(line.at)));
  const held = new Map<string, Exhaustion>();
  for (const line of lines) {
    if (line.kind !== "exhausted" || timeOf(line.until) <= now.getTime()) continue;
    const { id, until, since, reason } = line;
    if (timeOf(since) < (lifted.get(id) ?? 0)) continue;
    const other = held.get(id);
    const latest = other && timeOf(other.until) >= timeOf(until) ? other : { until, reason };
    const first = other && timeOf(other.since) <= timeOf(since) ? other.since : since;
    held.set(id, { until: latest.until, since: first, reason: latest.reason });
  }
  return held;
};

/**
 * Mark `key` (a provider, or `provider/family` for a per-model limit such as
 * Claude's Opus limit) exhausted until `until`; a later reset already on
 * record still counts. The mark is written even then: a turn that began between
 * the two ends only the older one.
 */
export const markExhausted = (
  key: string,
  until: Date,
  reason: string,
  now: Date = new Date(),
  stateDir?: string,
): Exhaustion => {
  const entry = {
    until: until.toISOString(),
    since: now.toISOString(),
    reason: reason.slice(0, 200),
  };
  const previous = exhaustions(now, stateDir).get(key);
  append({ kind: "exhausted", id: key, ...entry }, stateDir);
  return previous && timeOf(previous.until) >= until.getTime() ? previous : entry;
};

/** The marks that can block `model`: its provider's, and its own family's. */
const keysOf = (model: string, host: string | null): string[] => {
  const provider = providerOf(model, host);
  const family = modelFamily(model);
  return provider ? [provider, ...(family ? [`${provider}/${family}`] : [])] : [];
};

/**
 * A turn on `model` that began at `began` succeeded: each mark that would have
 * blocked it and is older than that turn is over, for every session. A mark
 * recorded while the turn ran stays, and so does one of another model.
 */
export const liftExhausted = (
  model: string,
  host: string | null,
  began: Date,
  now: Date = new Date(),
  stateDir?: string,
): string[] => {
  const held = exhaustions(now, stateDir);
  const over = keysOf(model, host).filter(
    (key) => timeOf(held.get(key)?.since ?? "") < began.getTime() && held.has(key),
  );
  for (const id of over) append({ kind: "lifted", id, at: began.toISOString() }, stateDir);
  return over;
};

/**
 * The person says that a limit is over (`workit models clear`): a provider's
 * name ends all its marks, a model's (`anthropic/opus`, `opus`) those that block it.
 */
export const clearExhausted = (
  name: string,
  now: Date = new Date(),
  stateDir?: string,
): Array<Exhaustion & { provider: string }> => {
  const word = name.trim().toLowerCase();
  const keys = keysOf(word, null);
  const over = exhaustedProviders(now, stateDir).filter(({ provider }) =>
    keys.length ? keys.includes(provider) : provider.split("/")[0] === word,
  );
  // One past `now`, so a mark of this very millisecond ends too.
  const at = new Date(now.getTime() + 1).toISOString();
  return over.filter(({ provider }) => append({ kind: "lifted", id: provider, at }, stateDir));
};

/** Providers (or `provider/family` keys) exhausted at `now`, soonest reset first. */
export const exhaustedProviders = (
  now: Date = new Date(),
  stateDir?: string,
): Array<Exhaustion & { provider: string }> =>
  [...exhaustions(now, stateDir)]
    .map(([provider, entry]) => ({ provider, ...entry }))
    .toSorted((a, b) => Date.parse(a.until) - Date.parse(b.until));

/** The exhaustion that blocks `model` on `host` at `now`, or null when it may run. */
export const exhaustionFor = (
  model: string,
  host: string | null,
  now: Date = new Date(),
  stateDir?: string,
): (Exhaustion & { provider: string }) | null => {
  const keys = keysOf(model, host);
  return exhaustedProviders(now, stateDir).find((entry) => keys.includes(entry.provider)) ?? null;
};

/** Record a piece of limit evidence once; false when it was already counted. */
export const firstSighting = (id: string, now: Date = new Date(), stateDir?: string): boolean =>
  claim("seen", id, now, stateDir);

/** A stable key for a worker's prompt. */
export const promptKey = (prompt: string): string =>
  createHash("sha256").update(prompt.trim()).digest("hex").slice(0, 16);

/**
 * Whether a worker whose prompt is `key` may be re-dispatched after dying on a
 * limit: true the first time (and recorded), false once it was re-dispatched.
 */
export const claimRedispatch = (key: string, now: Date = new Date(), stateDir?: string): boolean =>
  claim("redispatched", key, now, stateDir);

const UNITS: Record<string, number> = {
  d: 86_400_000,
  h: 3_600_000,
  m: 60_000,
  s: 1000,
};

/** `5h`, `90m`, `2d`, `1d 12h` or a number of hours as milliseconds; null when unreadable. */
export const parseWindow = (value: unknown): number | null => {
  if (typeof value === "number") return value > 0 ? value * 3_600_000 : null;
  if (typeof value !== "string" || !value.trim()) return null;
  let total = 0;
  const rest = value
    .trim()
    .toLowerCase()
    .replace(/(\d+(?:\.\d+)?)\s*([dhms])/gu, (_all, amount: string, unit: string) => {
      total += Number(amount) * UNITS[unit];
      return "";
    });
  return rest.trim() === "" && total > 0 ? total : null;
};

/**
 * How long a provider stays exhausted when its limit text names no reset:
 * `models.limitWindow` (nearest workspace, then the global default), else 5h.
 */
export const limitWindowMs = (cwd: string, dir?: string): number => {
  for (const source of modelSources(cwd, dir)) {
    const models = source.models as Record<string, unknown> | undefined;
    if (models && typeof models === "object" && Object.hasOwn(models, "limitWindow")) {
      const parsed = parseWindow(models.limitWindow);
      if (parsed) return parsed;
    }
  }
  return DEFAULT_LIMIT_WINDOW_MS;
};

/** `2026-11-03 19:00` in the local zone, for notes and `models show`. */
export const shortTime = (iso: string): string => {
  const at = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
};
