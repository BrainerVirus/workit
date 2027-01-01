// Model fallback on a usage limit (#655): a subscription that hits its usage
// limit (Anthropic 5-hour or weekly, OpenAI usage limit, a 429 quota) is
// marked exhausted until its reset, per user, in `model-limits.jsonl` under the
// state dir. A role whose `models.roles` value is an ordered list then runs on
// the first model that no limit blocks (core/role-models.ts), and on its
// primary again once the reset passes, or earlier:
// - an answer of a model that the mark really covers ends it (liftExhausted),
// - one spawn now and then tries a marked model (claimTry), and
// - the person says so (clearExhausted).
//
// A mark holds the model that hit the limit and what the limit covers, when its
// text says it: one model, one Claude family or the whole account. One whose
// text does not say blocks the provider, but only its own model's answer ends
// it; another model that answers shows that it covers one model alone.
//
// A limit makes many hook processes write at the same moment, so a record is
// one appended line and nothing is read, changed and written back: no mark is
// lost, regular appends wait for no lock, and `claim()` serializes with
// set-aside rotation via `withLedgerLock` so the first line of a claim wins it
// without splitting across `.old`. What ends a mark stands after it in the
// file; an answer also began after it by the clock.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withLedgerLock } from "../ledger";
import { resolveStateDir } from "./logger";
import { hostAwareLockTimeout } from "./store-lock";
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

/**
 * What a limit blocks: `free` and `paid` are the free models of a provider and
 * all others, `unknown` when neither the host nor the text says.
 */
export type Covers = "account" | "family" | "model" | "free" | "paid" | "unknown";
export type Scope = {
  /** The model that hit the limit, as its host names it. */
  model?: string | null;
  covers?: Covers;
  /** The window that is spent: `5h`, `day`, `week` or `month`. */
  window?: string | null;
  /** The provider named the reset; else `until` is a guess. */
  resetKnown?: boolean;
  /** No limit that resets: it holds until the person changes something, as `reason` says. */
  lasting?: boolean;
};
export type Exhaustion = { until: string; since: string; reason: string } & Scope;
/**
 * `seen`: limit evidence already counted (a transcript tail, an OpenCode call).
 * `redispatched`: worker prompts already re-dispatched once after a limit.
 */
type ClaimKind = "seen" | "redispatched";
type Line =
  | ({ kind: "exhausted"; id: string } & Exhaustion)
  /** `model` of the provider `id` answered a turn that began at `at`. */
  | { kind: "answered"; id: string; model: string; at: string }
  /** The person ended every mark of `id` above this line. */
  | { kind: "cleared"; id: string; at: string }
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
  if (/^gemini\b/u.test(trimmed)) return "google";
  const family = host ? hostFamily(host) : null;
  if (family === "claude_code") return "anthropic";
  if (family === "codex") return "openai";
  return null;
};

const storePath = (stateDir?: string) => path.join(stateDir ?? resolveStateDir(), LIMITS_FILE);

const readText = (file: string): string => {
  try {
    return fs.readFileSync(file, "utf8");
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
    return Date.now() - fs.statSync(file).mtimeMs > SET_ASIDE_MS;
  } catch {
    return true;
  }
};

const rotateLocked = (file: string): void => {
  if (fs.statSync(file).size >= ROTATE_BYTES && replaceable(`${file}.old`))
    fs.renameSync(file, `${file}.old`);
};

/**
 * Set a full file aside by a rename, serialized with `claim` so a concurrent
 * claimant never writes to the renamed inode after a new claimant won on the
 * live file. It replaces the last set-aside file only once it is past
 * SET_ASIDE_MS. The lock is never waited for here: another process is rotating
 * or claiming then.
 */
const rotate = (file: string): void => {
  if (fs.statSync(file).size < ROTATE_BYTES || !replaceable(`${file}.old`)) return;
  withLedgerLock(file, () => rotateLocked(file), 0);
};

/** One write in append mode without rotating; false when the state dir takes none. */
const appendRaw = (file: string, line: Line): boolean => {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // The leading newline ends a line a killed writer cut short.
    fs.appendFileSync(file, `\n${JSON.stringify(line)}\n`);
    return true;
  } catch {
    return false;
  }
};

/** One write in append mode; false when the state dir takes none, which never fails a hook. */
const append = (line: Line, stateDir?: string): boolean => {
  const file = storePath(stateDir);
  if (!appendRaw(file, line)) return false;
  try {
    rotate(file);
  } catch {
    // The next record tries again.
  }
  return true;
};

/** The line that claimed `id`, or undefined. */
const claimed = (kind: ClaimKind, id: string, now: Date, stateDir?: string): Line | undefined => {
  const cutoff = now.getTime() - KEEP_MS;
  return readLines(stateDir).find(
    (line) => line.kind === kind && line.id === id && Date.parse(line.at) > cutoff,
  );
};

/** Max time `claim()` waits across short lock slices before giving up. */
const CLAIM_WAIT_MS = 10_000;
/** Short lock slice so waiting claimants re-check the log lock-free once a peer finishes. */
const CLAIM_SLICE_MS = 50;

/**
 * Claim `id` once among all processes: serialized with set-aside rotation on
 * the store lock so a concurrent rename never splits two claimants across
 * `model-limits.jsonl.old` and the new live file.
 */
const claim = (kind: ClaimKind, id: string, now: Date, stateDir?: string): boolean => {
  const holder = () => claimed(kind, id, now, stateDir);
  if (holder()) return false;
  const file = storePath(stateDir);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const deadline = Date.now() + hostAwareLockTimeout(CLAIM_WAIT_MS);
    for (;;) {
      if (holder()) return false;
      const remaining = Math.max(0, deadline - Date.now());
      const won = withLedgerLock(
        file,
        () => {
          if (holder()) return false;
          const mine: Line = { kind, id, at: now.toISOString(), by: randomUUID() };
          if (!appendRaw(file, mine)) return true;
          const first = holder();
          const result = !first || (first.kind === kind && first.by === mine.by);
          try {
            rotateLocked(file);
          } catch {
            // The next record tries again.
          }
          return result;
        },
        Math.min(CLAIM_SLICE_MS, remaining),
      );
      if (won !== null) return won;
      if (Date.now() >= deadline) return false;
    }
  } catch {
    // Read-only state dir: fail open like append, unless another process has the claim.
    return !holder();
  }
};

const timeOf = (iso: string): number => Date.parse(iso) || 0;

/** A model without its provider and its variant, in one spelling. */
const bareModel = (model: string): string =>
  model
    .trim()
    .toLowerCase()
    .replace(/^[^/]*\//u, "")
    .replace(/#.*$/u, "");

/** The same model, by name or by Claude's alias (`opus` runs `claude-opus-5`). */
const sameModel = (one: string, other: string): boolean => {
  const [a, b] = [bareModel(one), bareModel(other)];
  const alias = [a, b].find((name) => (FAMILIES as readonly string[]).includes(name));
  return a === b || (!!alias && modelFamily(a) === modelFamily(b));
};

const CLAUDE = new Set(["anthropic", "claude-agent"]);
const WINDOWS: Array<[RegExp, string]> = [
  [/\b(?:5|five)[- ]hour\b/iu, "5h"],
  [/\bweekly\b|\bseven[- ]day\b/iu, "week"],
  [/\bdaily\b/iu, "day"],
  [/\bmonthly\b/iu, "month"],
];
const WINDOW_WORD = String.raw`(?:(?:5-hour|five-hour|weekly|daily|monthly|session|usage|spend|subscription|token|request)\s+)`;
/** "Opus limit", "Opus weekly limit", "Opus 5 limit", "weekly limit for Opus". */
const FAMILY_LIMIT = new RegExp(
  String.raw`\b(${FAMILIES.join("|")})(?:[ -]\d[\d.-]*)?\s+${WINDOW_WORD}*limit\b|\b(?:limit (?:for|on)|out of usage credits\b[^\n]*\bkeep using) (?:claude )?(${FAMILIES.join("|")})\b`,
  "iu",
);
/** A limit goes on with "for <something>": it is not the account's, unless that is the plan. */
const NOT_FOR_SOME = String.raw`(?!\s+(?:for|on|with)\b(?! your plan\b))`;
/** A limit of the subscription: "your weekly limit", "out of extra usage". */
const ACCOUNT_LIMIT = new RegExp(
  String.raw`\byou(?:'|\u2019)?ve (?:hit|reached) your ${WINDOW_WORD}*limit\b${NOT_FOR_SOME}|\bout of (?:extra )?usage(?! credits)\b`,
  "iu",
);
/** Claude's windows are the account's, whichever way the text puts them. */
const CLAUDE_LIMIT = new RegExp(String.raw`\b${WINDOW_WORD}limit\b${NOT_FOR_SOME}`, "iu");
/** What ChatGPT answers when the plan's window is spent. */
const OPENAI_LIMIT = /^the usage limit has been reached\b/iu;
/** Whether the text names the model, as `gemini-3-pro` or "Gemini 3 Pro". */
const namesModel = (text: string, model: string): boolean => {
  const parts = bareModel(model).match(/[a-z]+|\d+/gu);
  return (
    !!parts &&
    new RegExp(`(?<![a-z0-9])${parts.join("[ ._-]?")}(?![a-z0-9]|[._-]\\w)`, "iu").test(text)
  );
};

/** What the text of a limit says that it covers; `family` only when it is one of Claude's. */
export const limitScope = (
  text: string,
  provider: string,
  model: string | null = null,
): Scope & { covers: Covers; family: string | null } => {
  const window = WINDOWS.find(([re]) => re.test(text))?.[1] ?? null;
  const named = FAMILY_LIMIT.exec(text);
  const family = (named?.[1] ?? named?.[2])?.toLowerCase() ?? null;
  if (family) return { model, window, covers: "family", family };
  if (model && namesModel(text, model)) return { model, window, covers: "model", family };
  const account =
    ACCOUNT_LIMIT.test(text) ||
    (CLAUDE.has(provider) && CLAUDE_LIMIT.test(text)) ||
    (provider === "openai" && OPENAI_LIMIT.test(text));
  return { model, window, covers: account ? "account" : "unknown", family };
};

/** A limit that holds now; `provider` is its key: the provider, or `provider/<what it covers>`. */
export type Mark = Exhaustion & { provider: string; covers: Covers };
type Held = Mark & {
  /** The provider's models that answered since the limit was hit. */
  answered: string[];
};

const ownerOf = (key: string): string => key.split("/")[0];

/** A row as a mark. An older one has no scope: its key and its text say what they can. */
const heldOf = (row: Extract<Line, { kind: "exhausted" }>): Held => {
  const { id, until, since, reason, model = null, lasting = false } = row;
  const said = limitScope(String(reason ?? ""), ownerOf(id));
  const { covers = id.includes("/") ? "family" : said.covers, window = said.window } = row;
  const resetKnown = row.resetKnown ?? /\b(?:resets?|try again|retry)\b/iu.test(String(reason));
  const provider = covers === "family" && !id.includes("/") ? `${id}/${said.family}` : id;
  return {
    provider,
    until,
    since,
    reason,
    model,
    window,
    covers,
    resetKnown,
    lasting,
    answered: [],
  };
};

/** A free model says so at the end of its name (`muse-ember-free`); the host's own list is not read. */
const isFree = (model: string): boolean => /(?:^|[-:])free$/u.test(bareModel(model));

/** Whether an answer of `model`, of the mark's provider, shows that the limit is over. */
const endedBy = (mark: Held, model: string): boolean => {
  if (mark.covers === "account") return true;
  if (mark.covers === "family") return modelFamily(model) === mark.provider.split("/")[1];
  if (mark.covers === "free" && isFree(model)) return true;
  return !!mark.model && sameModel(mark.model, model);
};

/** Whether the mark keeps `model`, of its provider, from running. */
const blocks = (mark: Held, model: string): boolean => {
  if (mark.covers === "paid" && isFree(model)) return false;
  if (mark.covers !== "unknown" && mark.covers !== "paid") return endedBy(mark, model);
  // Another model answered: the limit is one model's, the one that hit it.
  if (mark.covers === "unknown" && mark.model && mark.answered.length)
    return sameModel(mark.model, model);
  return !mark.answered.some((one) => sameModel(one, model));
};

/**
 * What holds at `now`. Marks of one limit that follow each other are one: the
 * latest reset, since the first was seen, so a try that hits it again changes
 * nothing but the reset.
 */
const heldMarks = (now: Date, stateDir?: string): Held[] => {
  const byOwner = new Map<string, Map<string, Held[]>>();
  const hasLasting = new Set<string>();
  for (const line of readLines(stateDir)) {
    if (line.kind === "exhausted" && timeOf(line.until) > 0) {
      const mark = heldOf(line);
      const owner = ownerOf(mark.provider);
      let providers = byOwner.get(owner);
      if (!providers) {
        providers = new Map();
        byOwner.set(owner, providers);
      }
      let list = providers.get(mark.provider);
      if (!list) {
        list = [];
        providers.set(mark.provider, list);
      }
      if (!mark.lasting && hasLasting.has(mark.provider)) {
        // A limit that resets again: what kept its models out for good is over.
        list = list.filter((one) => !one.lasting);
        providers.set(mark.provider, list);
        hasLasting.delete(mark.provider);
      }
      if (mark.lasting) hasLasting.add(mark.provider);
      list.push(mark);
    } else if (line.kind === "cleared") {
      byOwner.get(ownerOf(line.id))?.delete(line.id);
      hasLasting.delete(line.id);
    } else if (line.kind === "answered") {
      const providers = byOwner.get(line.id);
      if (!providers) continue;
      const lineAt = timeOf(line.at);
      for (const [provider, list] of providers) {
        let kept: Held[] | null = null;
        let stillLasting = false;
        for (let at = 0; at < list.length; at++) {
          const mark = list[at];
          if (timeOf(mark.since) < lineAt) {
            if (endedBy(mark, line.model)) {
              if (!kept) kept = list.slice(0, at);
              continue;
            }
            mark.answered.push(line.model);
          }
          if (mark.lasting) stillLasting = true;
          if (kept) kept.push(mark);
        }
        if (kept) {
          if (kept.length) providers.set(provider, kept);
          else providers.delete(provider);
          if (!stillLasting) hasLasting.delete(provider);
        }
      }
    }
  }
  const standing: Held[] = [];
  for (const providers of byOwner.values())
    for (const list of providers.values()) standing.push(...list);
  const held = new Map<string, Held>();
  for (const mark of standing.toSorted((a, b) => timeOf(a.since) - timeOf(b.since))) {
    const alone = mark.covers === "unknown" || mark.covers === "free" || mark.covers === "paid";
    const own = alone ? bareModel(mark.model ?? "") : "";
    const key = `${mark.provider} ${mark.covers} ${own}`;
    const first = held.get(key);
    if (!first || timeOf(first.until) < timeOf(mark.since)) {
      held.set(key, mark);
      continue;
    }
    const latest = timeOf(mark.until) > timeOf(first.until) ? mark : first;
    held.set(key, {
      ...latest,
      since: first.since,
      model: latest.model ?? first.model ?? mark.model,
      answered: [...first.answered, ...mark.answered],
    });
  }
  return [...held.values()]
    .filter((mark) => timeOf(mark.until) > now.getTime())
    .toSorted((a, b) => timeOf(a.until) - timeOf(b.until));
};

const shown = ({ answered: _answered, ...mark }: Held): Mark => mark;

/**
 * Mark `key` (a provider, or `provider/<family or model>` for a limit of that
 * alone) exhausted until `until`; a later reset already on record still counts.
 * The mark is written even then: a turn that began between the two ends only
 * the older one.
 */
export const markExhausted = (
  key: string,
  until: Date,
  reason: string,
  now: Date = new Date(),
  stateDir?: string,
  scope: Scope = {},
): Exhaustion => {
  const entry = {
    until: until.toISOString(),
    since: now.toISOString(),
    reason: reason.slice(0, 200),
    ...scope,
  };
  const previous = heldMarks(now, stateDir).findLast((mark) => mark.provider === key);
  append({ kind: "exhausted", id: key, ...entry }, stateDir);
  return previous && timeOf(previous.until) >= until.getTime() ? shown(previous) : entry;
};

/** The marks that keep `model` from running on `host`, soonest reset first. */
const blocking = (model: string, host: string | null, now: Date, stateDir?: string): Held[] => {
  const provider = providerOf(model, host);
  return heldMarks(now, stateDir).filter(
    (mark) => ownerOf(mark.provider) === provider && blocks(mark, model),
  );
};

/**
 * `model` answered a turn that began at `began`: each older mark that covers it
 * is over, for every session, and one that does not say what it covers no
 * longer keeps this model from running. A mark recorded while the turn ran
 * stays, and so does one of another model.
 */
export const liftExhausted = (
  model: string,
  host: string | null,
  began: Date,
  now: Date = new Date(),
  stateDir?: string,
): void => {
  const id = providerOf(model, host);
  // The clock may have been set back meanwhile: no turn began later than now.
  const at = new Date(Math.min(began.getTime(), now.getTime()));
  if (id && blocking(model, host, now, stateDir).some((mark) => timeOf(mark.since) < at.getTime()))
    append({ kind: "answered", id, model, at: at.toISOString() }, stateDir);
};

/** A model by its bare name, as a person writes it. */
const BARE_MODEL = /^(?:gpt|o\d|claude-\d)/u;

/**
 * The person says that a limit is over (`workit models clear`): the name of a
 * marked provider ends all its marks, those of its models too; the name of one
 * mark (`anthropic/opus`) ends that; another model's ends those that keep it
 * from running.
 */
export const clearExhausted = (name: string, now: Date = new Date(), stateDir?: string): Mark[] => {
  const word = name.trim().toLowerCase();
  const held = heldMarks(now, stateDir);
  const exact = held.filter((mark) => mark.provider === word && word.includes("/"));
  const own = exact.length ? exact : held.filter((mark) => ownerOf(mark.provider) === word);
  const isModel = word.includes("/") || !!modelFamily(word) || BARE_MODEL.test(word);
  const over = own.length || !isModel ? own : blocking(word, null, now, stateDir);
  const at = now.toISOString();
  const cleared = new Set(
    [...new Set(over.map((mark) => mark.provider))].filter((id) =>
      append({ kind: "cleared", id, at }, stateDir),
    ),
  );
  return over.filter((mark) => cleared.has(mark.provider)).map(shown);
};

/** How long a mark holds, for a sentence that names it first. */
export const untilText = (mark: Pick<Mark, "until" | "reason" | "lasting">): string =>
  mark.lasting ? `out for now: ${mark.reason}` : `exhausted until ${shortTime(mark.until)}`;

const WINDOW_WORDS: Readonly<Record<string, string>> = {
  "5h": "5-hour ",
  day: "daily ",
  week: "weekly ",
  month: "monthly ",
};

/**
 * For `models.whenUsedUp: "off"`: the limit with a reason made of its own
 * fields. The host's sentence often advises another model or provider, in
 * words that nobody can list. `key` is what the mark is on.
 */
export const inOwnWords = <
  T extends { provider: string; key?: string; reason: string } & Pick<
    Scope,
    "covers" | "window" | "lasting"
  >,
>(
  mark: T,
): T => {
  const key = mark.key ?? mark.provider;
  const models =
    mark.covers === "free" || mark.covers === "paid" ? `the ${mark.covers} models` : "";
  const what = models ? `${models} of ${ownerOf(key)}` : key;
  const reason = mark.lasting
    ? `${what} cannot be used on this account for now`
    : `the ${WINDOW_WORDS[mark.window ?? ""] ?? ""}usage limit of ${what} is reached`;
  return { ...mark, reason };
};

/** The limits that hold at `now`, soonest reset first. */
export const exhaustedProviders = (now: Date = new Date(), stateDir?: string): Mark[] =>
  heldMarks(now, stateDir).map(shown);

/** The limit that blocks `model` on `host` at `now`, or null when it may run. */
export const exhaustionFor = (
  model: string,
  host: string | null,
  now: Date = new Date(),
  stateDir?: string,
): Mark | null => blocking(model, host, now, stateDir).map(shown)[0] ?? null;

const HOUR_MS = 3_600_000;

const tryOf = (mark: Mark): string => `try:${mark.provider}:${mark.model}:${mark.since}:`;

/**
 * Whether one spawn may try a marked model now: nobody else would see that its
 * limit was lifted. A failed try costs a worker that dies at its start, so they
 * are few: 12 hours after the limit was hit, then once a day, and 3 hours after
 * it as well when the provider named no reset. One among all sessions, and none
 * for a mark that only the person can end.
 */
export const claimTry = (mark: Mark, now: Date = new Date(), stateDir?: string): boolean => {
  const hours = (now.getTime() - timeOf(mark.since)) / HOUR_MS;
  if (mark.lasting) return false;
  if (hours < (mark.resetKnown ? 12 : 3)) return false;
  const turn = hours < 12 ? 0 : 1 + Math.floor((hours - 12) / 24);
  return claim("seen", `${tryOf(mark)}${turn}`, now, stateDir);
};

/**
 * Whether a try of a marked model of `provider` runs: none of its limits was
 * hit since, and the mark still holds: an answer or the person may have ended it.
 */
export const tryRuns = (provider: string, now: Date = new Date(), stateDir?: string): boolean => {
  const last = readLines(stateDir).findLast(({ kind, id }) =>
    kind === "exhausted"
      ? ownerOf(id) === provider
      : kind === "seen" && id.startsWith("try:") && ownerOf(id).split(":")[1] === provider,
  );
  return (
    last?.kind === "seen" &&
    heldMarks(now, stateDir).some((mark) => last.id.startsWith(tryOf(mark)))
  );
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

/** Whether that one re-dispatch was used already; claims nothing. */
export const wasRedispatched = (key: string, now: Date = new Date(), stateDir?: string): boolean =>
  !!claimed("redispatched", key, now, stateDir);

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
