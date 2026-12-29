// Anonymous cross-machine daily rollup telemetry (#1257, docs/specs/stats.md):
// fixed integer-only daily rollups (`m/<machineId>/<yyyy-mm>.json`), a single
// strict validator used on write, import and tests, probe-burst filtering
// (>20 denials/min), opt-out guards (`WORKIT_TELEMETRY=0`, `DO_NOT_TRACK=1`),
// local folder and GitHub (`gh api`) transports, conflict-free merging
// (`workit stats --all`), and version regression comparison
// (`workit stats --compare <old> <new>`).
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import corePkg from "../../package.json" with { type: "json" };
import { readTelemetryConfig, writeTelemetryConfig, type TelemetryConfig } from "../core/config";
import { writeFileAtomic, writeFileExclusive } from "../core/safe-write";
import { stateDir } from "../core/workit-paths.mjs";
import { systemRunner, type ForgeRunner } from "../forge/exec";
import { DENY_HOSTS, DENY_RULE_COUNT } from "../hooks/deny-spool";
import { CODE_IDS, REASON_IDS, VERB_IDS, VERDICT_IDS } from "../store/events/enums";
import { drainHandoffSpool } from "../store/events/record";
import { EVENTS_DB, keyedHash, openEventsStore } from "../store/events/store";
import { openIndexDb } from "../store/index-db/schema";
import { listSessions, syncIndex, type SessionSummary } from "../store/index-db/sync";
import { cloneResolver, eachLine, siblingClones, type Clone } from "./ledgers";

export const TELEMETRY_SCHEMA_VERSION = 1;
export const HISTOGRAM_BUCKET_COUNT = 12;
const TELEMETRY_ROW_LENGTH = 6 + HISTOGRAM_BUCKET_COUNT;
const PROBE_BURST_LIMIT_PER_MIN = 20;
const COMPARE_MIN_N = 30;
const COMPARE_REGRESSION_THRESHOLD = 0.25;

const TELEMETRY_MACHINE_ID_FILE = "telemetry-machine-id";
export const TELEMETRY_CONSENT_FILE = "telemetry-consent.json";
const TELEMETRY_CACHE_DIR = "telemetry-cache";
const MACHINE_ID_RE = /^[0-9a-f]{16,64}$/u;
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/u;
const GITHUB_DEST_RE = /^github:([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)$/u;
const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/u;
const isValidGitHubRepoName = (name: string): boolean => name !== "." && name !== "..";
const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/u;
const TIMEOUT_MS = 20_000;
const API_HOST = "github.com";

/** Closed OS enum; index is the stored integer id. */
export const TELEMETRY_OS = ["other", "linux", "darwin", "win32"] as const;
type TelemetryOs = (typeof TELEMETRY_OS)[number];

/** Closed CPU architecture enum; index is the stored integer id. */
const TELEMETRY_ARCH = ["other", "x64", "arm64"] as const;

/** Closed host enum; index is the stored integer id. */
const TELEMETRY_HOSTS = [
  "other",
  "claude-code",
  "codex",
  "opencode",
  "antigravity",
  "cursor",
  "pi",
] as const;

/** Closed model family enum; unknown models map to 0 (`other`). */
export const MODEL_FAMILIES = [
  "other",
  "claude-opus",
  "claude-sonnet",
  "claude-haiku",
  "gpt-5",
  "gpt-4",
  "o-series",
  "gemini-pro",
  "gemini-flash",
  "deepseek",
  "qwen",
  "llama",
] as const;

/** Closed check class enum; free-text check names map here before storage. */
export const CHECK_CLASSES = ["other", "test", "lint", "types", "build"] as const;

/** Closed metric enum; index is `metricId` in each row tuple. */
export const TELEMETRY_METRICS = [
  "other",
  "run",
  "refusal",
  "hook_denial",
  "check_event",
  "check_cpu",
  "check_rss",
  "verdict",
  "session",
  "handoff",
  "session_denials",
  "session_tool_calls",
  "model_refusal",
  "model_tokens",
  "ledger_check",
  "ledger_pr_merged",
  "agent_handoff",
] as const;
type TelemetryMetric = (typeof TELEMETRY_METRICS)[number];

const METRIC_ID: Record<TelemetryMetric, number> = Object.fromEntries(
  TELEMETRY_METRICS.map((name, index) => [name, index]),
) as Record<TelemetryMetric, number>;

/** 11 upper bounds + 1 overflow bucket = 12 fixed buckets for durations and CPU (ms). */
const DURATION_BUCKETS_MS = [
  100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000, 180_000, 600_000,
] as const;

/** 11 upper bounds + 1 overflow bucket = 12 fixed buckets for peak RSS (KiB). */
const RSS_BUCKETS_KB = [
  16_384, 32_768, 65_536, 131_072, 262_144, 524_288, 1_048_576, 2_097_152, 4_194_304, 8_388_608,
  16_777_216,
] as const;

/** 11 upper bounds + 1 overflow bucket = 12 fixed buckets for weighted tokens. */
const TOKEN_BUCKETS = [
  1_000, 5_000, 25_000, 100_000, 500_000, 1_000_000, 2_500_000, 5_000_000, 10_000_000, 25_000_000,
  50_000_000,
] as const;

/** Fixed 18-integer tuple: `[dayInt, metricId, a, b, count, sum, ...12 buckets]`. */
export type TelemetryRow = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

export type TelemetryPayload = {
  schemaVersion: number;
  machine: string;
  os: number;
  arch: number;
  version: [number, number, number];
  hosts: [number, number, number][];
  rows: TelemetryRow[];
};

type TelemetryValidationResult =
  | { ok: true; payload: TelemetryPayload }
  | { ok: false; error: string };

type TelemetryDestination =
  | { kind: "dir"; dir: string; key: string }
  | { kind: "github"; repo: string; account: string; key: string };

type TelemetryConsent = {
  schemaVersion: number;
  destination: string;
  consentedAt: string;
};

const ALLOWED_KEYS = new Set([
  "schemaVersion",
  "machine",
  "os",
  "arch",
  "version",
  "hosts",
  "rows",
]);

const WEIGHTS = { input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 } as const;
const MAX_VERSION_PART = 99_999;
const MAX_HOSTS = 64;
const KNOWN_CHECK_NAMES = [
  "test",
  "tests",
  "unit",
  "e2e",
  "integration",
  "lint",
  "format",
  "format:check",
  "typecheck",
  "types",
  "tsc",
  "build",
  "compile",
  "check",
] as const;

const round = (value: number, digits: number): number => {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
};

const osIdOf = (platform: string = process.platform): number => {
  const index = (TELEMETRY_OS as readonly string[]).indexOf(platform);
  return index > 0 ? index : 0;
};

const archIdOf = (arch: string = process.arch): number => {
  const index = (TELEMETRY_ARCH as readonly string[]).indexOf(arch);
  return index > 0 ? index : 0;
};

const telemetryHostId = (host: string | null | undefined): number => {
  if (!host) return 0;
  const normalized = host.toLowerCase();
  if (normalized === "claude-code" || normalized === "claude_code") return 1;
  if (normalized === "codex" || normalized === "codex_cli" || normalized === "codex_desktop")
    return 2;
  if (normalized === "opencode") return 3;
  if (
    normalized === "antigravity" ||
    normalized === "antigravity_cli" ||
    normalized === "antigravity_t3"
  )
    return 4;
  if (normalized === "cursor") return 5;
  if (normalized === "pi") return 6;
  return 0;
};

export const classifyModelFamily = (model: string | null | undefined): number => {
  if (!model) return 0;
  const lower = model.toLowerCase();
  if (lower.includes("opus")) return MODEL_FAMILIES.indexOf("claude-opus");
  if (lower.includes("sonnet")) return MODEL_FAMILIES.indexOf("claude-sonnet");
  if (lower.includes("haiku")) return MODEL_FAMILIES.indexOf("claude-haiku");
  if (/\bgpt-?5\b|gpt-5/u.test(lower)) return MODEL_FAMILIES.indexOf("gpt-5");
  if (/\bgpt-?4\b|gpt-4/u.test(lower)) return MODEL_FAMILIES.indexOf("gpt-4");
  if (/(?:^|[/:_-])o[134](?:$|[-._\s])/u.test(lower)) return MODEL_FAMILIES.indexOf("o-series");
  if (lower.includes("gemini") && lower.includes("flash"))
    return MODEL_FAMILIES.indexOf("gemini-flash");
  if (lower.includes("gemini")) return MODEL_FAMILIES.indexOf("gemini-pro");
  if (lower.includes("deepseek")) return MODEL_FAMILIES.indexOf("deepseek");
  if (lower.includes("qwen")) return MODEL_FAMILIES.indexOf("qwen");
  if (lower.includes("llama")) return MODEL_FAMILIES.indexOf("llama");
  return 0;
};

export const classifyCheckName = (name: string | null | undefined): number => {
  if (!name) return 0;
  const lower = name.toLowerCase();
  if (
    /(?:^|[^a-z])(?:test|tests|spec|jest|vitest|pytest|mocha|e2e|unit|integration)(?:$|[^a-z])/u.test(
      lower,
    )
  )
    return CHECK_CLASSES.indexOf("test");
  if (
    /(?:^|[^a-z])(?:lint|eslint|oxlint|biome|format|fmt|oxfmt|prettier|ruff|clippy|rubocop|style)(?:$|[^a-z])/u.test(
      lower,
    )
  )
    return CHECK_CLASSES.indexOf("lint");
  if (/(?:^|[^a-z])(?:type|types|typecheck|tsc|mypy|pyright|flow)(?:$|[^a-z])/u.test(lower))
    return CHECK_CLASSES.indexOf("types");
  if (/(?:^|[^a-z])(?:build|compile|bundle|dist|pack|webpack|vite|cargo)(?:$|[^a-z])/u.test(lower))
    return CHECK_CLASSES.indexOf("build");
  return 0;
};

export const parseVersionTuple = (value: string): [number, number, number] | null => {
  const match = VERSION_RE.exec(value.trim());
  if (!match) return null;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])] as [number, number, number];
  return parts.every((part) => Number.isSafeInteger(part) && part >= 0 && part <= MAX_VERSION_PART)
    ? parts
    : null;
};

const formatVersionTuple = (version: readonly [number, number, number]): string =>
  `${version[0]}.${version[1]}.${version[2]}`;

const currentUtcMonth = (nowMs: number = Date.now()): string =>
  new Date(nowMs).toISOString().slice(0, 7);

export const parseMonthWindow = (
  month: string,
): { month: string; sinceMs: number; untilMs: number } | null => {
  const match = MONTH_RE.exec(month);
  if (!match) return null;
  const year = Number(match[1]);
  const mon = Number(match[2]);
  return {
    month,
    sinceMs: Date.UTC(year, mon - 1, 1),
    untilMs: Date.UTC(year, mon, 1),
  };
};

export const utcDayInt = (epochMs: number): number => {
  const d = new Date(epochMs);
  return d.getUTCFullYear() * 10_000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
};

const isValidDayInt = (dayInt: number): boolean => {
  if (!Number.isSafeInteger(dayInt) || dayInt < 19_700_101 || dayInt > 99_991_231) return false;
  const year = Math.floor(dayInt / 10_000);
  const month = Math.floor((dayInt % 10_000) / 100);
  const day = dayInt % 100;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
};

const dayIntToIso = (dayInt: number): string => {
  const year = String(Math.floor(dayInt / 10_000)).padStart(4, "0");
  const month = String(Math.floor((dayInt % 10_000) / 100)).padStart(2, "0");
  const day = String(dayInt % 100).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const bucketIndex = (value: number, bounds: readonly number[]): number => {
  for (let i = 0; i < bounds.length; i += 1) if (value <= bounds[i]) return i;
  return bounds.length;
};

const histogramPercentile = (
  buckets: readonly number[],
  bounds: readonly number[],
  p: number,
): number | null => {
  const total = buckets.reduce((acc, n) => acc + n, 0);
  if (total <= 0) return null;
  const target = Math.ceil(p * total);
  let seen = 0;
  for (let i = 0; i < buckets.length; i += 1) {
    seen += buckets[i];
    if (seen >= target) return i < bounds.length ? bounds[i] : bounds[bounds.length - 1] * 2;
  }
  return bounds[bounds.length - 1] * 2;
};

/**
 * Drops events that fall inside any 60-second sliding window containing more
 * than `limitPerMin` events (default 20 denials/min), cleanly ignoring hook
 * probe bursts without corrupting surrounding legitimate events.
 */
export const filterProbeBursts = <T extends { at: number }>(
  events: readonly T[],
  limitPerMin: number = PROBE_BURST_LIMIT_PER_MIN,
): { kept: T[]; dropped: number } => {
  if (events.length <= limitPerMin) return { kept: [...events], dropped: 0 };
  const sorted = events.toSorted((a, b) => a.at - b.at);
  const burst = new Uint8Array(sorted.length);
  let left = 0;
  for (let right = 0; right < sorted.length; right += 1) {
    while (sorted[right].at - sorted[left].at >= 60_000) left += 1;
    if (right - left + 1 > limitPerMin) {
      for (let i = left; i <= right; i += 1) burst[i] = 1;
    }
  }
  const kept: T[] = [];
  let dropped = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    if (burst[i]) dropped += 1;
    else kept.push(sorted[i]);
  }
  return { kept, dropped };
};

const isNonNegInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const metricDimensionBounds = (metricId: number): [maxA: number, maxB: number] | null => {
  const metric = TELEMETRY_METRICS[metricId];
  switch (metric) {
    case "run":
      return [VERB_IDS.length - 1, CODE_IDS.length - 1];
    case "refusal":
      return [REASON_IDS.length - 1, 1];
    case "hook_denial":
      return [TELEMETRY_HOSTS.length - 1, DENY_RULE_COUNT - 1];
    case "check_event":
    case "ledger_check":
      return [CHECK_CLASSES.length - 1, 1];
    case "check_cpu":
    case "check_rss":
      return [CHECK_CLASSES.length - 1, 0];
    case "verdict":
      return [VERDICT_IDS.length - 1, 0];
    case "session":
    case "session_denials":
    case "session_tool_calls":
      return [TELEMETRY_HOSTS.length - 1, 1];
    case "handoff":
    case "agent_handoff":
      return [TELEMETRY_HOSTS.length - 1, 0];
    case "model_refusal":
      return [MODEL_FAMILIES.length - 1, 0];
    case "model_tokens":
      return [MODEL_FAMILIES.length - 1, 1];
    case "ledger_pr_merged":
      return [0, 0];
    default:
      return null;
  }
};

/**
 * Single strict validator used on write, import and tests. Rejects any
 * unexpected key, any string outside the fixed `machine` hex header, any
 * out-of-range/non-integer/NaN/negative number, or any mismatched tuple length.
 */
export const validateTelemetryPayload = (value: unknown): TelemetryValidationResult => {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return { ok: false, error: "payload must be a JSON object" };
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  for (const key of keys)
    if (!ALLOWED_KEYS.has(key))
      return { ok: false, error: `unexpected key ${JSON.stringify(key)}` };
  for (const key of ALLOWED_KEYS)
    if (!Object.hasOwn(record, key))
      return { ok: false, error: `missing required key ${JSON.stringify(key)}` };

  if (record.schemaVersion !== TELEMETRY_SCHEMA_VERSION)
    return {
      ok: false,
      error: `schemaVersion must be ${TELEMETRY_SCHEMA_VERSION}, got ${String(record.schemaVersion)}`,
    };
  if (typeof record.machine !== "string" || !MACHINE_ID_RE.test(record.machine))
    return { ok: false, error: "machine must be a lowercase hex id (16-64 hex chars)" };
  if (!isNonNegInt(record.os) || record.os >= TELEMETRY_OS.length)
    return { ok: false, error: `os out of range: ${String(record.os)}` };
  if (!isNonNegInt(record.arch) || record.arch >= TELEMETRY_ARCH.length)
    return { ok: false, error: `arch out of range: ${String(record.arch)}` };

  if (!Array.isArray(record.version) || record.version.length !== 3)
    return { ok: false, error: "version must be a [major, minor, patch] integer tuple" };
  for (const part of record.version)
    if (!isNonNegInt(part) || part > MAX_VERSION_PART)
      return { ok: false, error: `version part out of range: ${String(part)}` };

  if (!Array.isArray(record.hosts) || record.hosts.length > MAX_HOSTS)
    return { ok: false, error: "hosts must be an array of [hostId, major, minor] integer tuples" };
  for (let i = 0; i < record.hosts.length; i += 1) {
    const item = record.hosts[i];
    if (!Array.isArray(item) || item.length !== 3)
      return { ok: false, error: `hosts[${i}] must be a 3-integer tuple` };
    if (!isNonNegInt(item[0]) || item[0] >= TELEMETRY_HOSTS.length)
      return { ok: false, error: `hosts[${i}][0] out of range` };
    if (
      !isNonNegInt(item[1]) ||
      item[1] > MAX_VERSION_PART ||
      !isNonNegInt(item[2]) ||
      item[2] > MAX_VERSION_PART
    )
      return { ok: false, error: `hosts[${i}] version parts out of range` };
  }

  if (!Array.isArray(record.rows)) return { ok: false, error: "rows must be an array" };
  for (let i = 0; i < record.rows.length; i += 1) {
    const row = record.rows[i];
    if (!Array.isArray(row) || row.length !== TELEMETRY_ROW_LENGTH)
      return { ok: false, error: `rows[${i}] must have length ${TELEMETRY_ROW_LENGTH}` };
    for (let j = 0; j < row.length; j += 1)
      if (!isNonNegInt(row[j]))
        return { ok: false, error: `rows[${i}][${j}] must be a non-negative safe integer` };
    const [dayInt, metricId, a, b, count] = row as number[];
    if (!isValidDayInt(dayInt))
      return { ok: false, error: `rows[${i}][0] invalid dayInt ${dayInt}` };
    const bounds = metricDimensionBounds(metricId);
    if (!bounds) return { ok: false, error: `rows[${i}][1] invalid metricId ${metricId}` };
    if (a > bounds[0])
      return { ok: false, error: `rows[${i}][2] out of range for metric ${metricId}` };
    if (b > bounds[1])
      return { ok: false, error: `rows[${i}][3] out of range for metric ${metricId}` };
    let bucketSum = 0;
    for (let k = 6; k < TELEMETRY_ROW_LENGTH; k += 1) bucketSum += row[k] as number;
    if (bucketSum !== 0 && bucketSum !== count)
      return {
        ok: false,
        error: `rows[${i}] histogram bucket sum (${bucketSum}) does not match count (${count})`,
      };
  }

  return { ok: true, payload: record as TelemetryPayload };
};

const serializeTelemetryPayload = (payload: TelemetryPayload): string => {
  const checked = validateTelemetryPayload(payload);
  if (!checked.ok) throw new Error(`refusing to emit invalid telemetry payload: ${checked.error}`);
  return `${JSON.stringify(checked.payload)}\n`;
};

const telemetryRelativePath = (machine: string, month: string): string =>
  `m/${machine}/${month}.json`;

/** Returns the opt-out reason when telemetry sync is disabled by env, else null. */
const telemetryOptOutReason = (env: NodeJS.ProcessEnv = process.env): string | null => {
  const wt = env.WORKIT_TELEMETRY?.trim().toLowerCase();
  if (wt === "0" || wt === "false" || wt === "off") return "WORKIT_TELEMETRY=0";
  const dnt = env.DO_NOT_TRACK?.trim().toLowerCase();
  if (dnt === "1" || dnt === "true") return "DO_NOT_TRACK=1";
  return null;
};

const parseTelemetryDestination = (
  raw: string,
  account?: string,
): { ok: true; destination: TelemetryDestination } | { ok: false; error: string } => {
  const trimmed = raw.trim();
  if (trimmed.startsWith("dir:")) {
    const target = trimmed.slice("dir:".length).trim();
    if (!target) return { ok: false, error: "dir:<path> requires a folder path" };
    const resolved = path.resolve(target);
    return { ok: true, destination: { kind: "dir", dir: resolved, key: `dir:${resolved}` } };
  }
  const gh = GITHUB_DEST_RE.exec(trimmed);
  if (gh && isValidGitHubRepoName(gh[2])) {
    const login = account?.trim();
    if (!login || !ACCOUNT_RE.test(login))
      return {
        ok: false,
        error: "github:<owner>/<repo> requires --account <login> (a valid GitHub login)",
      };
    const repo = `${gh[1]}/${gh[2]}`;
    return {
      ok: true,
      destination: {
        kind: "github",
        repo,
        account: login,
        key: `github:${repo}:${login}`,
      },
    };
  }
  return {
    ok: false,
    error: `unsupported destination ${JSON.stringify(raw)}; expected dir:<path> or github:<owner>/<repo>`,
  };
};

const destinationFromConfig = (config: TelemetryConfig | null): TelemetryDestination | null => {
  if (!config) return null;
  if (config.dir) {
    const resolved = path.resolve(config.dir);
    return { kind: "dir", dir: resolved, key: `dir:${resolved}` };
  }
  const gh = config.github ? GITHUB_DEST_RE.exec(`github:${config.github}`) : null;
  if (gh && isValidGitHubRepoName(gh[2]) && config.account && ACCOUNT_RE.test(config.account)) {
    const repo = `${gh[1]}/${gh[2]}`;
    return {
      kind: "github",
      repo,
      account: config.account,
      key: `github:${repo}:${config.account}`,
    };
  }
  return null;
};

const writeAtomicFile = (file: string, content: string, mode = 0o600): void => {
  const parent = path.dirname(path.resolve(file));
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const realParent = fs.realpathSync(parent);
  writeFileAtomic(path.join(realParent, path.basename(file)), content, mode);
};

const readOrCreateMachineId = (env: NodeJS.ProcessEnv = process.env): string => {
  const dir = stateDir(env);
  const file = path.join(dir, TELEMETRY_MACHINE_ID_FILE);
  try {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (MACHINE_ID_RE.test(existing)) return existing;
  } catch {
    // Not created yet.
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const generated = randomBytes(16).toString("hex");
  const written = writeFileExclusive(file, `${generated}\n`, 0o600);
  if (written === "preserved") {
    try {
      const winner = fs.readFileSync(file, "utf8").trim();
      if (MACHINE_ID_RE.test(winner)) return winner;
    } catch {
      // Fall through to atomic rewrite below if corrupt.
    }
    writeAtomicFile(file, `${generated}\n`, 0o600);
  }
  return generated;
};

const readTelemetryConsent = (env: NodeJS.ProcessEnv = process.env): TelemetryConsent | null => {
  const file = path.join(stateDir(env), TELEMETRY_CONSENT_FILE);
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (
      typeof raw.schemaVersion === "number" &&
      Number.isSafeInteger(raw.schemaVersion) &&
      typeof raw.destination === "string" &&
      typeof raw.consentedAt === "string"
    )
      return {
        schemaVersion: raw.schemaVersion,
        destination: raw.destination,
        consentedAt: raw.consentedAt,
      };
  } catch {
    // Missing or unreadable.
  }
  return null;
};

const writeTelemetryConsent = (env: NodeJS.ProcessEnv, consent: TelemetryConsent): void => {
  writeAtomicFile(
    path.join(stateDir(env), TELEMETRY_CONSENT_FILE),
    `${JSON.stringify(consent, null, 2)}\n`,
    0o600,
  );
};

class RowAccumulator {
  private readonly map = new Map<string, TelemetryRow>();

  add(
    dayInt: number,
    metric: TelemetryMetric,
    a: number,
    b: number,
    count: number,
    sum: number,
    bucket?: number,
  ): void {
    const metricId = METRIC_ID[metric];
    const safeCount = Math.max(0, Math.round(count));
    const safeSum = Math.max(0, Math.round(sum));
    if (safeCount === 0 && safeSum === 0) return;
    const key = `${dayInt}:${metricId}:${a}:${b}`;
    let row = this.map.get(key);
    if (!row) {
      row = [dayInt, metricId, a, b, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      this.map.set(key, row);
    }
    row[4] += safeCount;
    row[5] += safeSum;
    if (bucket !== undefined && bucket >= 0 && bucket < HISTOGRAM_BUCKET_COUNT)
      row[6 + bucket] += safeCount;
  }

  toSortedRows(): TelemetryRow[] {
    return [...this.map.values()].toSorted(
      (x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || x[3] - y[3],
    );
  }
}

const weightedTokens = ({ tokens }: SessionSummary): number => {
  const kinds = [tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite];
  if (kinds.every((kind) => kind === null) && tokens.reasoning === null) return tokens.total;
  return (
    (tokens.input ?? 0) * WEIGHTS.input +
    (tokens.cacheWrite ?? 0) * WEIGHTS.cacheWrite +
    (tokens.cacheRead ?? 0) * WEIGHTS.cacheRead +
    ((tokens.output ?? 0) + (tokens.reasoning ?? 0)) * WEIGHTS.output
  );
};

const clamp = (value: number, max: number): number =>
  Number.isSafeInteger(value) && value >= 0 && value <= max ? value : 0;

/** Read-only ledger scan extracting only day, check class, duration and merged PR dates. */
const scanLedgerForTelemetry = (
  file: string,
  sinceMs: number,
  untilMs: number,
): {
  merged: Map<string, { dayInt: number; sha: string | null }>;
  checks: Array<{ dayInt: number; classId: number; failed: number; ms: number }>;
} => {
  const merged = new Map<string, { dayInt: number; sha: string | null }>();
  const checks: Array<{ dayInt: number; classId: number; failed: number; ms: number }> = [];
  const onLine = (line: string): void => {
    const isMerged = line.includes('"type":"pr.merged"');
    if (!isMerged && !line.includes('"type":"check"')) return;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const at = typeof row.at === "string" ? Date.parse(row.at) : Number.NaN;
    if (!(at >= sinceMs && at < untilMs)) return;
    const dayInt = utcDayInt(at);
    if (row.type === "pr.merged") {
      const pr = String(row.pr ?? row.id);
      const sha = typeof row.mergeSha === "string" && row.mergeSha ? row.mergeSha : null;
      const prev = merged.get(pr);
      merged.set(pr, { dayInt, sha: sha ?? prev?.sha ?? null });
    } else if (row.type === "check" && typeof row.durationMs === "number" && row.durationMs >= 0) {
      const name = typeof row.name === "string" ? row.name : null;
      checks.push({
        dayInt,
        classId: classifyCheckName(name),
        failed: row.result === "passed" ? 0 : 1,
        ms: Math.max(0, Math.round(row.durationMs)),
      });
    }
  };
  try {
    eachLine(file, onLine);
  } catch {
    return { merged: new Map(), checks: [] };
  }
  return { merged, checks };
};

type BuildTelemetryOptions = {
  env: NodeJS.ProcessEnv;
  month?: string;
  version?: string;
  platform?: string;
  arch?: string;
  syncIndexDb?: boolean;
};

/**
 * Builds the exact deterministic integer-only monthly payload from local
 * `workit.db`, `index.db` and clone ledgers, validates it with
 * `validateTelemetryPayload`, and returns it without sending anything.
 */
export const buildTelemetryPayload = (
  options: BuildTelemetryOptions,
): {
  payload: TelemetryPayload;
  bytes: string;
  path: string;
  month: string;
  probeBurstsDropped: number;
} => {
  const monthStr = options.month ?? currentUtcMonth();
  const window = parseMonthWindow(monthStr);
  if (!window) throw new Error(`invalid month ${monthStr}: expected YYYY-MM`);
  const versionTuple = parseVersionTuple(options.version ?? corePkg.version) ?? [0, 0, 0];
  const machine = readOrCreateMachineId(options.env);
  const acc = new RowAccumulator();
  const observedHosts = new Set<number>();
  let probeBurstsDropped = 0;

  // 1. workit.db events (read-only unless handoff spool needs draining)
  const eventsPath = path.join(stateDir(options.env), EVENTS_DB);
  if (fs.existsSync(eventsPath)) {
    let store;
    try {
      store = openEventsStore({ env: options.env, busyTimeoutMs: 250 });
    } catch {
      store = undefined;
    }
    if (store) {
      try {
        try {
          drainHandoffSpool(store, options.env);
        } catch {
          // Best effort on read-only store.
        }
        const db = store.db;
        const range = { since: window.sinceMs, until: window.untilMs };

        // Runs + refusals
        const runRows = db.all(
          "SELECT at, verb, code, reason, handoff, duration_ms FROM runs WHERE at >= $since AND at < $until",
          range,
        );
        for (const row of runRows) {
          const at = Number(row.at);
          if (!Number.isFinite(at)) continue;
          const dayInt = utcDayInt(at);
          const verb = clamp(Number(row.verb), VERB_IDS.length - 1);
          const code = clamp(Number(row.code), CODE_IDS.length - 1);
          const duration = Math.max(0, Math.round(Number(row.duration_ms ?? 0)));
          acc.add(
            dayInt,
            "run",
            verb,
            code,
            1,
            duration,
            bucketIndex(duration, DURATION_BUCKETS_MS),
          );
          if (code !== 0 && code !== 2) {
            const reason = clamp(Number(row.reason), REASON_IDS.length - 1);
            const handoff = Number(row.handoff) ? 1 : 0;
            acc.add(dayInt, "refusal", reason, handoff, 1, 0);
          }
        }

        // Hook denials (with >20/min probe bursts dropped cleanly)
        const denialRows = db
          .all(
            "SELECT at, host, rule FROM hook_denials WHERE at >= $since AND at < $until ORDER BY at",
            range,
          )
          .map((row) => ({
            at: Number(row.at),
            host: Number(row.host),
            rule: Number(row.rule),
          }))
          .filter((row) => Number.isFinite(row.at));
        const filtered = filterProbeBursts(denialRows);
        probeBurstsDropped = filtered.dropped;
        for (const row of filtered.kept) {
          const dayInt = utcDayInt(row.at);
          const hostName = DENY_HOSTS[row.host] ?? "other";
          const hId = telemetryHostId(hostName);
          if (hId > 0) observedHosts.add(hId);
          const ruleId = clamp(row.rule, DENY_RULE_COUNT - 1);
          acc.add(dayInt, "hook_denial", hId, ruleId, 1, 0);
        }

        // Check events: map keyed hash of known check names to closed CHECK_CLASSES
        const checkClassByHash = new Map<string, number>();
        const saltRow = db.get("SELECT value FROM meta WHERE key = 'hash_salt'");
        if (saltRow && typeof saltRow.value === "string") {
          const salt = Buffer.from(saltRow.value, "hex");
          for (const known of KNOWN_CHECK_NAMES) {
            const h = keyedHash(salt, known);
            if (h !== null) checkClassByHash.set(h.toString(), classifyCheckName(known));
          }
        }
        const checkRows = db.all(
          "SELECT at, CAST(name AS TEXT) AS name_str, exit, duration_ms, cpu_ms, max_rss_kb FROM checks WHERE at >= $since AND at < $until",
          range,
        );
        for (const row of checkRows) {
          const at = Number(row.at);
          if (!Number.isFinite(at)) continue;
          const dayInt = utcDayInt(at);
          const classId = checkClassByHash.get(String(row.name_str ?? "")) ?? 0;
          const failed = Number(row.exit) === 0 ? 0 : 1;
          const duration = Math.max(0, Math.round(Number(row.duration_ms ?? 0)));
          acc.add(
            dayInt,
            "check_event",
            classId,
            failed,
            1,
            duration,
            bucketIndex(duration, DURATION_BUCKETS_MS),
          );
          if (row.cpu_ms !== null && row.cpu_ms !== undefined) {
            const cpu = Math.max(0, Math.round(Number(row.cpu_ms)));
            acc.add(dayInt, "check_cpu", classId, 0, 1, cpu, bucketIndex(cpu, DURATION_BUCKETS_MS));
          }
          if (row.max_rss_kb !== null && row.max_rss_kb !== undefined) {
            const rss = Math.max(0, Math.round(Number(row.max_rss_kb)));
            acc.add(dayInt, "check_rss", classId, 0, 1, rss, bucketIndex(rss, RSS_BUCKETS_KB));
          }
        }

        // Verdicts
        const verdictRows = db.all(
          "SELECT at, result FROM verdicts WHERE at >= $since AND at < $until",
          range,
        );
        for (const row of verdictRows) {
          const at = Number(row.at);
          if (!Number.isFinite(at)) continue;
          const dayInt = utcDayInt(at);
          const result = clamp(Number(row.result), VERDICT_IDS.length - 1);
          acc.add(dayInt, "verdict", result, 0, 1, 0);
        }

        // Agent hand-offs
        const handoffRows = db.all(
          "SELECT at, host FROM agent_handoffs WHERE at >= $since AND at < $until",
          range,
        );
        for (const row of handoffRows) {
          const at = Number(row.at);
          if (!Number.isFinite(at)) continue;
          const dayInt = utcDayInt(at);
          const hostName = DENY_HOSTS[Number(row.host)] ?? "other";
          const hId = telemetryHostId(hostName);
          if (hId > 0) observedHosts.add(hId);
          acc.add(dayInt, "agent_handoff", hId, 0, 1, 0);
        }
      } catch {
        // Best-effort read of workit.db.
      } finally {
        store.close();
      }
    }
  }

  // 2. index.db sessions + clone ledgers (read-only on host stores and ledgers)
  let indexStore;
  try {
    indexStore = openIndexDb(options.env);
  } catch {
    indexStore = undefined;
  }
  if (indexStore) {
    try {
      if (options.syncIndexDb !== false) {
        try {
          syncIndex(indexStore, options.env);
        } catch {
          // Best-effort sync.
        }
      }
      const allSessions = listSessions(indexStore);
      const cwds = new Map<string, string | null>(
        allSessions.map((session) => [`${session.host}:${session.id}`, session.cwd]),
      );
      const inWindow = allSessions.filter(
        (session) =>
          session.updatedMs !== null &&
          session.updatedMs >= window.sinceMs &&
          session.updatedMs < window.untilMs,
      );
      const resolve = cloneResolver();
      const clones = new Set<Clone>();
      const ledgerTokensByDay = new Map<number, number>();

      for (const session of inWindow) {
        const dayInt = utcDayInt(session.updatedMs as number);
        const hId = telemetryHostId(session.host);
        if (hId > 0) observedHosts.add(hId);
        const subFlag = session.subagent ? 1 : 0;
        acc.add(
          dayInt,
          "session",
          hId,
          subFlag,
          1,
          Math.max(0, Math.round(session.toolCalls ?? 0)),
        );

        if (!session.subagent && session.host === "claude-code" && session.handoffs !== null) {
          acc.add(dayInt, "handoff", hId, 0, 1, Math.max(0, Math.round(session.handoffs)));
        }
        if (session.hookDenials !== null) {
          acc.add(
            dayInt,
            "session_denials",
            hId,
            subFlag,
            1,
            Math.max(0, Math.round(session.hookDenials)),
          );
          acc.add(
            dayInt,
            "session_tool_calls",
            hId,
            subFlag,
            1,
            Math.max(0, Math.round(session.toolCalls ?? 0)),
          );
        }
        if (session.workitCalls && session.workitCalls > 0) {
          const famId = classifyModelFamily(session.model);
          acc.add(
            dayInt,
            "model_refusal",
            famId,
            0,
            Math.max(0, Math.round(session.workitCalls)),
            Math.max(0, Math.round(session.refusals ?? 0)),
          );
        }
        const spent = Math.max(0, Math.round(weightedTokens(session)));
        const famId = classifyModelFamily(session.model);
        acc.add(
          dayInt,
          "model_tokens",
          famId,
          subFlag,
          1,
          spent,
          bucketIndex(spent, TOKEN_BUCKETS),
        );

        const own = resolve(session.cwd);
        const leadCwd =
          session.lead === null ? null : (cwds.get(`${session.host}:${session.lead}`) ?? null);
        const clone = own ?? (session.subagent ? resolve(leadCwd) : null);
        if (clone?.ledger) {
          clones.add(clone);
          ledgerTokensByDay.set(dayInt, (ledgerTokensByDay.get(dayInt) ?? 0) + spent);
        }
      }

      const mergeShas = new Set<string>();
      const prsByDay = new Map<number, number>();
      const countMerges = (merged: Map<string, { dayInt: number; sha: string | null }>): void => {
        for (const { dayInt, sha } of merged.values()) {
          if (sha !== null && mergeShas.has(sha)) continue;
          if (sha !== null) mergeShas.add(sha);
          prsByDay.set(dayInt, (prsByDay.get(dayInt) ?? 0) + 1);
        }
      };

      for (const clone of clones) {
        const scanned = scanLedgerForTelemetry(clone.ledger ?? "", window.sinceMs, window.untilMs);
        countMerges(scanned.merged);
        for (const check of scanned.checks) {
          acc.add(
            check.dayInt,
            "ledger_check",
            check.classId,
            check.failed,
            1,
            check.ms,
            bucketIndex(check.ms, DURATION_BUCKETS_MS),
          );
        }
      }
      for (const sibling of siblingClones(clones, resolve)) {
        const scanned = scanLedgerForTelemetry(
          sibling.ledger ?? "",
          window.sinceMs,
          window.untilMs,
        );
        countMerges(scanned.merged);
      }

      const prDays = new Set([...prsByDay.keys(), ...ledgerTokensByDay.keys()]);
      for (const dayInt of prDays) {
        const prs = prsByDay.get(dayInt) ?? 0;
        const tokens = ledgerTokensByDay.get(dayInt) ?? 0;
        if (prs > 0 || tokens > 0) acc.add(dayInt, "ledger_pr_merged", 0, 0, prs, tokens);
      }
    } catch {
      // Best-effort read of index.db.
    } finally {
      indexStore.close();
    }
  }

  const hosts: [number, number, number][] = [...observedHosts]
    .toSorted((a, b) => a - b)
    .map((id) => [id, 0, 0]);

  const payload: TelemetryPayload = {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    machine,
    os: osIdOf(options.platform),
    arch: archIdOf(options.arch),
    version: versionTuple,
    hosts,
    rows: acc.toSortedRows(),
  };

  const bytes = serializeTelemetryPayload(payload);
  return {
    payload,
    bytes,
    path: telemetryRelativePath(machine, monthStr),
    month: monthStr,
    probeBurstsDropped,
  };
};

/** Verifies the active `gh api user --jq .login` strictly matches `expectedAccount`. */
const verifyGitHubAccount = (
  runner: ForgeRunner,
  expectedAccount: string,
): { ok: true; login: string } | { ok: false; code: "blocked" | "unavailable"; error: string } => {
  const done = runner("gh", ["api", "user", "--jq", ".login"], { timeoutMs: TIMEOUT_MS });
  if (done.missing) return { ok: false, code: "unavailable", error: "gh is not installed" };
  if (done.status !== 0)
    return {
      ok: false,
      code: "unavailable",
      error: done.stderr.trim() || "failed to verify active GitHub account via gh api user",
    };
  const active = done.stdout.trim();
  if (active !== expectedAccount)
    return {
      ok: false,
      code: "blocked",
      error: `active GitHub account "${active || "(none)"}" does not match configured --account "${expectedAccount}"`,
    };
  return { ok: true, login: active };
};

const cacheFileFor = (env: NodeJS.ProcessEnv, relPath: string): string =>
  path.join(stateDir(env), TELEMETRY_CACHE_DIR, relPath);

const writeCacheCopy = (env: NodeJS.ProcessEnv, relPath: string, bytes: string): void => {
  try {
    writeAtomicFile(cacheFileFor(env, relPath), bytes, 0o600);
  } catch {
    // Best-effort local mirror.
  }
};

const isNotFound = (stderr: string, stdout: string): boolean =>
  /\b404\b|Not Found/iu.test(`${stderr}\n${stdout}`);

const pushGitHubPayload = (
  runner: ForgeRunner,
  destination: Extract<TelemetryDestination, { kind: "github" }>,
  relPath: string,
  month: string,
  bytes: string,
): { ok: true } | { ok: false; code: "blocked" | "unavailable"; error: string } => {
  const account = verifyGitHubAccount(runner, destination.account);
  if (!account.ok) return account;

  const endpoint = `repos/${destination.repo}/contents/${relPath}`;
  let existingSha: string | undefined;
  const get = runner("gh", ["api", endpoint], { timeoutMs: TIMEOUT_MS });
  if (get.missing) return { ok: false, code: "unavailable", error: "gh is not installed" };
  if (get.status === 0) {
    try {
      const parsed = JSON.parse(get.stdout) as { sha?: unknown };
      if (typeof parsed.sha === "string" && parsed.sha) existingSha = parsed.sha;
    } catch {
      return { ok: false, code: "unavailable", error: `invalid JSON from gh api ${endpoint}` };
    }
  } else if (!isNotFound(get.stderr, get.stdout)) {
    return {
      ok: false,
      code: "unavailable",
      error: get.stderr.trim() || `gh api GET ${endpoint} failed`,
    };
  }

  const putArgs = [
    "api",
    "-X",
    "PUT",
    endpoint,
    "-f",
    `message=stats: sync ${month}`,
    "-f",
    `content=${Buffer.from(bytes, "utf8").toString("base64")}`,
    ...(existingSha ? ["-f", `sha=${existingSha}`] : []),
  ];
  const put = runner("gh", putArgs, { timeoutMs: TIMEOUT_MS });
  if (put.missing) return { ok: false, code: "unavailable", error: "gh is not installed" };
  if (put.status !== 0)
    return {
      ok: false,
      code: "unavailable",
      error: put.stderr.trim() || `gh api PUT ${endpoint} failed`,
    };
  return { ok: true };
};

type SyncTelemetryOptions = {
  env: NodeJS.ProcessEnv;
  setup?: string;
  account?: string;
  month?: string;
  yes?: boolean;
  version?: string;
  platform?: string;
  arch?: string;
  runner?: ForgeRunner;
  syncIndexDb?: boolean;
};

export type TelemetrySyncResult =
  | {
      ok: true;
      synced: false;
      reason: "opt_out" | "not_configured";
      detail: string;
    }
  | {
      ok: true;
      synced: true;
      destination: string;
      path: string;
      month: string;
      bytes: number;
      rows: number;
      schemaVersion: number;
      probeBurstsDropped: number;
    }
  | {
      ok: false;
      code: "invalid_input" | "blocked" | "unavailable";
      reason?: string;
      error: string;
      unblock?: string;
      data?: Record<string, unknown>;
    };

export const syncTelemetry = (options: SyncTelemetryOptions): TelemetrySyncResult => {
  // 1. Opt-out env vars ALWAYS win before any config or remote write.
  const optOut = telemetryOptOutReason(options.env);
  if (optOut) {
    return {
      ok: true,
      synced: false,
      reason: "opt_out",
      detail: `telemetry sync is disabled by ${optOut}; nothing was written or sent`,
    };
  }

  // 2. Setup config persistence (if requested) — validate first.
  let destination: TelemetryDestination | null = null;
  if (options.setup !== undefined) {
    const parsed = parseTelemetryDestination(options.setup, options.account);
    if (!parsed.ok) return { ok: false, code: "invalid_input", error: parsed.error };
    destination = parsed.destination;
    const cfg: TelemetryConfig =
      destination.kind === "dir"
        ? { dir: destination.dir }
        : { github: destination.repo, account: destination.account };
    writeTelemetryConfig(cfg, options.env);
  }

  // 3. Resolve configured destination.
  if (!destination) {
    const stored = readTelemetryConfig(options.env);
    destination = destinationFromConfig(stored);
    if (destination?.kind === "github" && options.account) {
      if (!ACCOUNT_RE.test(options.account.trim()))
        return { ok: false, code: "invalid_input", error: "--account takes a valid GitHub login" };
      destination = {
        ...destination,
        account: options.account.trim(),
        key: `github:${destination.repo}:${options.account.trim()}`,
      };
    }
  }
  if (!destination) {
    return {
      ok: true,
      synced: false,
      reason: "not_configured",
      detail:
        "no telemetry destination configured; nothing was written or sent (configure with `workit stats sync --setup dir:<path>` or `workit stats sync --setup github:<owner>/<repo> --account <login>`)",
    };
  }

  // 4. Build and validate payload deterministically before consent or transport.
  const built = buildTelemetryPayload({
    env: options.env,
    month: options.month,
    version: options.version,
    platform: options.platform,
    arch: options.arch,
    syncIndexDb: options.syncIndexDb,
  });

  // 5. Require explicit confirmation on first sync, destination change, or schemaVersion bump.
  const consent = readTelemetryConsent(options.env);
  const consented =
    consent !== null &&
    consent.schemaVersion === TELEMETRY_SCHEMA_VERSION &&
    consent.destination === destination.key;
  if (!consented && !options.yes) {
    const bumped = consent !== null && consent.schemaVersion !== TELEMETRY_SCHEMA_VERSION;
    const why = bumped
      ? `telemetry schema version changed (${consent.schemaVersion} -> ${TELEMETRY_SCHEMA_VERSION}); confirmation required before syncing`
      : `first sync to ${destination.key} requires confirmation before sending`;
    return {
      ok: false,
      code: "blocked",
      reason: "consent_required",
      error: why,
      unblock: `inspect the exact payload with \`workit stats export --preview --month ${built.month}\`, then confirm with \`workit stats sync --yes\``,
      data: {
        reason: "consent_required",
        destination: destination.key,
        path: built.path,
        bytes: Buffer.byteLength(built.bytes, "utf8"),
        rows: built.payload.rows.length,
        schemaVersion: TELEMETRY_SCHEMA_VERSION,
        consentedVersion: consent?.schemaVersion ?? null,
      },
    };
  }
  if (!consented && options.yes) {
    writeTelemetryConsent(options.env, {
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      destination: destination.key,
      consentedAt: new Date().toISOString(),
    });
  }

  // 6. Transport write (whole-file replacement).
  if (destination.kind === "dir") {
    const target = path.join(destination.dir, built.path);
    try {
      writeAtomicFile(target, built.bytes, 0o600);
    } catch (error) {
      return {
        ok: false,
        code: "unavailable",
        error: `failed to write ${target}: ${(error as Error).message}`,
      };
    }
    return {
      ok: true,
      synced: true,
      destination: destination.key,
      path: built.path,
      month: built.month,
      bytes: Buffer.byteLength(built.bytes, "utf8"),
      rows: built.payload.rows.length,
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      probeBurstsDropped: built.probeBurstsDropped,
    };
  }

  const runner = options.runner ?? systemRunner("github", API_HOST, options.env);
  const pushed = pushGitHubPayload(runner, destination, built.path, built.month, built.bytes);
  if (!pushed.ok) return pushed;
  writeCacheCopy(options.env, built.path, built.bytes);
  return {
    ok: true,
    synced: true,
    destination: destination.key,
    path: built.path,
    month: built.month,
    bytes: Buffer.byteLength(built.bytes, "utf8"),
    rows: built.payload.rows.length,
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    probeBurstsDropped: built.probeBurstsDropped,
  };
};

const readDirPayloads = (
  rootDir: string,
): { byKey: Map<string, TelemetryPayload>; invalidFiles: number } => {
  const byKey = new Map<string, TelemetryPayload>();
  let invalidFiles = 0;
  const mDir = path.join(rootDir, "m");
  let machineEntries: fs.Dirent[];
  try {
    machineEntries = fs.readdirSync(mDir, { withFileTypes: true });
  } catch {
    return { byKey, invalidFiles };
  }
  for (const machineEntry of machineEntries) {
    if (!machineEntry.isDirectory()) continue;
    const machineDir = path.join(mDir, machineEntry.name);
    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(machineDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith(".json")) continue;
      const month = file.name.slice(0, -".json".length);
      const fullPath = path.join(machineDir, file.name);
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(fullPath, "utf8"));
        const validated = validateTelemetryPayload(parsed);
        if (!validated.ok) {
          invalidFiles += 1;
          continue;
        }
        if (validated.payload.machine !== machineEntry.name || !MONTH_RE.test(month)) {
          invalidFiles += 1;
          continue;
        }
        byKey.set(`${validated.payload.machine}/${month}`, validated.payload);
      } catch {
        invalidFiles += 1;
      }
    }
  }
  return { byKey, invalidFiles };
};

const pullGitHubPayloads = (
  runner: ForgeRunner,
  env: NodeJS.ProcessEnv,
  destination: Extract<TelemetryDestination, { kind: "github" }>,
): { byKey: Map<string, TelemetryPayload>; invalidFiles: number; warning?: string } => {
  const byKey = new Map<string, TelemetryPayload>();
  let invalidFiles = 0;
  const account = verifyGitHubAccount(runner, destination.account);
  if (!account.ok) return { byKey, invalidFiles, warning: account.error };

  const rootRes = runner("gh", ["api", `repos/${destination.repo}/contents/m`], {
    timeoutMs: TIMEOUT_MS,
  });
  if (rootRes.missing) return { byKey, invalidFiles, warning: "gh is not installed" };
  if (rootRes.status !== 0) {
    if (isNotFound(rootRes.stderr, rootRes.stdout)) return { byKey, invalidFiles };
    return {
      byKey,
      invalidFiles,
      warning: rootRes.stderr.trim() || "failed to list synced telemetry files from GitHub",
    };
  }
  let dirs: unknown;
  try {
    dirs = JSON.parse(rootRes.stdout);
  } catch {
    return { byKey, invalidFiles, warning: "invalid JSON from GitHub contents listing" };
  }
  if (!Array.isArray(dirs)) return { byKey, invalidFiles };

  for (const entry of dirs as Array<Record<string, unknown>>) {
    if (entry.type !== "dir" || typeof entry.name !== "string" || !MACHINE_ID_RE.test(entry.name))
      continue;
    const machine = entry.name;
    const listRes = runner("gh", ["api", `repos/${destination.repo}/contents/m/${machine}`], {
      timeoutMs: TIMEOUT_MS,
    });
    if (listRes.status !== 0) continue;
    let files: unknown;
    try {
      files = JSON.parse(listRes.stdout);
    } catch {
      continue;
    }
    if (!Array.isArray(files)) continue;
    for (const fileEntry of files as Array<Record<string, unknown>>) {
      if (fileEntry.type !== "file" || typeof fileEntry.name !== "string") continue;
      if (!fileEntry.name.endsWith(".json")) continue;
      const month = fileEntry.name.slice(0, -".json".length);
      if (!MONTH_RE.test(month)) {
        invalidFiles += 1;
        continue;
      }
      const relPath = telemetryRelativePath(machine, month);
      const getRes = runner("gh", ["api", `repos/${destination.repo}/contents/${relPath}`], {
        timeoutMs: TIMEOUT_MS,
      });
      if (getRes.status !== 0) continue;
      try {
        const meta = JSON.parse(getRes.stdout) as { content?: unknown };
        if (typeof meta.content !== "string") {
          invalidFiles += 1;
          continue;
        }
        const rawText = Buffer.from(meta.content.replaceAll("\n", ""), "base64").toString("utf8");
        const parsed: unknown = JSON.parse(rawText);
        const validated = validateTelemetryPayload(parsed);
        if (!validated.ok || validated.payload.machine !== machine) {
          invalidFiles += 1;
          continue;
        }
        byKey.set(`${machine}/${month}`, validated.payload);
        writeCacheCopy(env, relPath, serializeTelemetryPayload(validated.payload));
      } catch {
        invalidFiles += 1;
      }
    }
  }
  return { byKey, invalidFiles };
};

type LoadSyncedOptions = {
  env: NodeJS.ProcessEnv;
  runner?: ForgeRunner;
  includeLocal?: boolean;
  localMonths?: readonly string[];
  version?: string;
  platform?: string;
  arch?: string;
  syncIndexDb?: boolean;
};

const sameVersion = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): boolean => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

/**
 * Loads all valid synced machine payloads from the configured destination
 * (folder or GitHub + local cache), cleanly dropping invalid files, and
 * optionally overlays the local machine's latest unsynced month(s) without
 * double-counting or overwriting historical versioned months.
 */
export const loadSyncedPayloads = (
  options: LoadSyncedOptions,
): {
  payloads: TelemetryPayload[];
  invalidFiles: number;
  warnings: string[];
  destination: string | null;
} => {
  const warnings: string[] = [];
  const stored = readTelemetryConfig(options.env);
  const destination = destinationFromConfig(stored);
  const byKey = new Map<string, TelemetryPayload>();
  let invalidFiles = 0;

  if (destination?.kind === "dir") {
    const loaded = readDirPayloads(destination.dir);
    for (const [k, v] of loaded.byKey) byKey.set(k, v);
    invalidFiles += loaded.invalidFiles;
  } else if (destination?.kind === "github") {
    const cached = readDirPayloads(path.join(stateDir(options.env), TELEMETRY_CACHE_DIR));
    for (const [k, v] of cached.byKey) byKey.set(k, v);
    invalidFiles += cached.invalidFiles;
    if (!telemetryOptOutReason(options.env)) {
      const runner = options.runner ?? systemRunner("github", API_HOST, options.env);
      const pulled = pullGitHubPayloads(runner, options.env, destination);
      if (pulled.warning) warnings.push(pulled.warning);
      invalidFiles += pulled.invalidFiles;
      for (const [k, v] of pulled.byKey) byKey.set(k, v);
    }
  }

  if (options.includeLocal !== false) {
    const months =
      options.localMonths && options.localMonths.length > 0
        ? [...new Set(options.localMonths)]
        : [currentUtcMonth()];
    for (const month of months) {
      try {
        const built = buildTelemetryPayload({
          env: options.env,
          month,
          version: options.version,
          platform: options.platform,
          arch: options.arch,
          syncIndexDb: options.syncIndexDb,
        });
        if (built.payload.rows.length === 0) continue;
        const key = `${built.payload.machine}/${month}`;
        const synced = byKey.get(key);
        if (synced && !sameVersion(synced.version, built.payload.version)) continue;
        byKey.set(key, built.payload);
      } catch {
        // Best-effort local overlay.
      }
    }
  }

  return {
    payloads: [...byKey.values()],
    invalidFiles,
    warnings,
    destination: destination?.key ?? null,
  };
};

export type DayRangeFilter = { sinceDayInt?: number; untilDayInt?: number };

type MergedCheckSummary = {
  n: number;
  failed: number;
  meanMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  byClass: Record<
    string,
    { n: number; failed: number; meanMs: number | null; p95Ms: number | null }
  >;
};

export type MergedTelemetryStats = {
  machines: number;
  files: number;
  invalidFiles: number;
  window: { since: string | null; until: string | null };
  runs: {
    total: number;
    refusals: number;
    refusalRate: number | null;
    handoffs: number;
    meanMs: number | null;
    p95Ms: number | null;
  };
  hookDenials: { total: number; byHost: Record<string, number> };
  checks: MergedCheckSummary & {
    cpuP95Ms: number | null;
    rssP95Kb: number | null;
  };
  ledgerChecks: MergedCheckSummary;
  sessions: { lead: number; subagent: number; toolCalls: number };
  handoffs: { total: number; n: number };
  modelRefusals: Array<{
    family: string;
    refusals: number;
    workitCalls: number;
    rate: number | null;
  }>;
  tokens: {
    totalWeighted: number;
    byFamily: Record<string, number>;
    prs: number;
    weightedPerPr: number | null;
  };
  verdicts: Record<string, number>;
  mergedRows: TelemetryRow[];
};

const addBuckets = (target: number[], row: TelemetryRow): void => {
  for (let i = 0; i < HISTOGRAM_BUCKET_COUNT; i += 1) target[i] += row[6 + i];
};

const zeroBuckets = (): number[] => Array.from({ length: HISTOGRAM_BUCKET_COUNT }, () => 0);

/**
 * Merges validated payloads across machines, summing counts, sums and all 12
 * histogram buckets per `(dayInt, metricId, a, b)` cleanly with zero
 * conflicts. Invalid inputs are dropped and counted in `invalidFiles`.
 */
export const mergeTelemetryPayloads = (
  inputs: readonly unknown[],
  filter: DayRangeFilter = {},
): MergedTelemetryStats => {
  const valid: TelemetryPayload[] = [];
  let invalidFiles = 0;
  for (const input of inputs) {
    const checked = validateTelemetryPayload(input);
    if (checked.ok) valid.push(checked.payload);
    else invalidFiles += 1;
  }

  const machines = new Set<string>();
  const rowMap = new Map<string, TelemetryRow>();
  let minDay: number | null = null;
  let maxDay: number | null = null;

  for (const payload of valid) {
    machines.add(payload.machine);
    for (const row of payload.rows) {
      const [dayInt, metricId, a, b, count, sum] = row;
      if (filter.sinceDayInt !== undefined && dayInt < filter.sinceDayInt) continue;
      if (filter.untilDayInt !== undefined && dayInt >= filter.untilDayInt) continue;
      if (minDay === null || dayInt < minDay) minDay = dayInt;
      if (maxDay === null || dayInt > maxDay) maxDay = dayInt;
      const key = `${dayInt}:${metricId}:${a}:${b}`;
      let merged = rowMap.get(key);
      if (!merged) {
        merged = [dayInt, metricId, a, b, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        rowMap.set(key, merged);
      }
      merged[4] += count;
      merged[5] += sum;
      for (let i = 0; i < HISTOGRAM_BUCKET_COUNT; i += 1) merged[6 + i] += row[6 + i];
    }
  }

  const mergedRows = [...rowMap.values()].toSorted(
    (x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || x[3] - y[3],
  );

  let totalRuns = 0;
  let runSumMs = 0;
  const runBuckets = zeroBuckets();
  let totalRefusals = 0;
  let cliHandoffs = 0;

  let hookDenialsTotal = 0;
  const hookDenialsByHost = new Map<string, number>();

  const emptyChecksAcc = () => ({
    n: 0,
    failed: 0,
    sumMs: 0,
    buckets: zeroBuckets(),
    byClass: new Map<string, { n: number; failed: number; sumMs: number; buckets: number[] }>(),
  });
  const recordCheck = (
    target: ReturnType<typeof emptyChecksAcc>,
    classId: number,
    failedFlag: number,
    count: number,
    sum: number,
    row: TelemetryRow,
  ) => {
    target.n += count;
    if (failedFlag === 1) target.failed += count;
    target.sumMs += sum;
    addBuckets(target.buckets, row);
    const cls = CHECK_CLASSES[classId] ?? "other";
    const entry = target.byClass.get(cls) ?? {
      n: 0,
      failed: 0,
      sumMs: 0,
      buckets: zeroBuckets(),
    };
    entry.n += count;
    if (failedFlag === 1) entry.failed += count;
    entry.sumMs += sum;
    addBuckets(entry.buckets, row);
    target.byClass.set(cls, entry);
  };
  const summarizeChecks = (target: ReturnType<typeof emptyChecksAcc>): MergedCheckSummary => ({
    n: target.n,
    failed: target.failed,
    meanMs: target.n > 0 ? Math.round(target.sumMs / target.n) : null,
    p50Ms: histogramPercentile(target.buckets, DURATION_BUCKETS_MS, 0.5),
    p95Ms: histogramPercentile(target.buckets, DURATION_BUCKETS_MS, 0.95),
    byClass: Object.fromEntries(
      [...target.byClass].map(([cls, entry]) => [
        cls,
        {
          n: entry.n,
          failed: entry.failed,
          meanMs: entry.n > 0 ? Math.round(entry.sumMs / entry.n) : null,
          p95Ms: histogramPercentile(entry.buckets, DURATION_BUCKETS_MS, 0.95),
        },
      ]),
    ),
  });

  const checksAcc = emptyChecksAcc();
  const ledgerChecksAcc = emptyChecksAcc();
  const cpuBuckets = zeroBuckets();
  const rssBuckets = zeroBuckets();

  let leadSessions = 0;
  let subagentSessions = 0;
  let sessionToolCalls = 0;
  let agentHandoffsTotal = 0;
  let agentHandoffsN = 0;

  const modelRefusalMap = new Map<string, { refusals: number; workitCalls: number }>();
  let totalWeightedTokens = 0;
  const tokensByFamily = new Map<string, number>();
  let ledgerPrs = 0;
  let ledgerWeightedTokens = 0;
  const verdicts = new Map<string, number>();

  for (const row of mergedRows) {
    const [, metricId, a, b, count, sum] = row;
    const metric = TELEMETRY_METRICS[metricId];
    switch (metric) {
      case "run":
        totalRuns += count;
        runSumMs += sum;
        addBuckets(runBuckets, row);
        break;
      case "refusal":
        totalRefusals += count;
        if (b === 1) cliHandoffs += count;
        break;
      case "hook_denial": {
        hookDenialsTotal += count;
        const host = TELEMETRY_HOSTS[a] ?? "other";
        hookDenialsByHost.set(host, (hookDenialsByHost.get(host) ?? 0) + count);
        break;
      }
      case "check_event":
        recordCheck(checksAcc, a, b, count, sum, row);
        break;
      case "ledger_check":
        recordCheck(ledgerChecksAcc, a, b, count, sum, row);
        break;
      case "check_cpu":
        addBuckets(cpuBuckets, row);
        break;
      case "check_rss":
        addBuckets(rssBuckets, row);
        break;
      case "verdict": {
        const result = VERDICT_IDS[a] ?? "other";
        verdicts.set(result, (verdicts.get(result) ?? 0) + count);
        break;
      }
      case "session":
        if (b === 1) subagentSessions += count;
        else leadSessions += count;
        sessionToolCalls += sum;
        break;
      case "handoff":
        agentHandoffsN += count;
        agentHandoffsTotal += sum;
        break;
      case "agent_handoff":
        agentHandoffsTotal += count;
        break;
      case "model_refusal": {
        const family = MODEL_FAMILIES[a] ?? "other";
        const entry = modelRefusalMap.get(family) ?? { refusals: 0, workitCalls: 0 };
        entry.workitCalls += count;
        entry.refusals += sum;
        modelRefusalMap.set(family, entry);
        break;
      }
      case "model_tokens": {
        const family = MODEL_FAMILIES[a] ?? "other";
        totalWeightedTokens += sum;
        tokensByFamily.set(family, (tokensByFamily.get(family) ?? 0) + sum);
        break;
      }
      case "ledger_pr_merged":
        ledgerPrs += count;
        ledgerWeightedTokens += sum;
        break;
      default:
        break;
    }
  }

  return {
    machines: machines.size,
    files: valid.length,
    invalidFiles,
    window: {
      since: minDay === null ? null : dayIntToIso(minDay),
      until: maxDay === null ? null : dayIntToIso(maxDay),
    },
    runs: {
      total: totalRuns,
      refusals: totalRefusals,
      refusalRate: totalRuns > 0 ? round(totalRefusals / totalRuns, 4) : null,
      handoffs: cliHandoffs,
      meanMs: totalRuns > 0 ? Math.round(runSumMs / totalRuns) : null,
      p95Ms: histogramPercentile(runBuckets, DURATION_BUCKETS_MS, 0.95),
    },
    hookDenials: {
      total: hookDenialsTotal,
      byHost: Object.fromEntries([...hookDenialsByHost].toSorted((x, y) => y[1] - x[1])),
    },
    checks: {
      ...summarizeChecks(checksAcc),
      cpuP95Ms: histogramPercentile(cpuBuckets, DURATION_BUCKETS_MS, 0.95),
      rssP95Kb: histogramPercentile(rssBuckets, RSS_BUCKETS_KB, 0.95),
    },
    ledgerChecks: summarizeChecks(ledgerChecksAcc),
    sessions: { lead: leadSessions, subagent: subagentSessions, toolCalls: sessionToolCalls },
    handoffs: { total: agentHandoffsTotal, n: agentHandoffsN },
    modelRefusals: [...modelRefusalMap]
      .toSorted((x, y) => y[1].workitCalls - x[1].workitCalls)
      .map(([family, entry]) => ({
        family,
        refusals: entry.refusals,
        workitCalls: entry.workitCalls,
        rate: entry.workitCalls > 0 ? round(entry.refusals / entry.workitCalls, 4) : null,
      })),
    tokens: {
      totalWeighted: totalWeightedTokens,
      byFamily: Object.fromEntries([...tokensByFamily].toSorted((x, y) => y[1] - x[1])),
      prs: ledgerPrs,
      weightedPerPr: ledgerPrs > 0 ? Math.round(ledgerWeightedTokens / ledgerPrs) : null,
    },
    verdicts: Object.fromEntries(verdicts),
    mergedRows,
  };
};

type CompareBucket = {
  runs: number;
  runSumMs: number;
  refusals: number;
  hookDenials: number;
  checksN: number;
  checksFailed: number;
  checksSumMs: number;
  checksBuckets: number[];
  cpuN: number;
  cpuSumMs: number;
  rssN: number;
  rssSumKb: number;
  ledgerChecksN: number;
  ledgerChecksSumMs: number;
  ledgerChecksBuckets: number[];
  handoffN: number;
  handoffSum: number;
  modelCalls: number;
  modelRefusals: number;
  tokenSessions: number;
  tokenSum: number;
  prs: number;
  prTokens: number;
  denialSessions: number;
  sessionDenials: number;
  sessionToolCalls: number;
};

const emptyCompareBucket = (): CompareBucket => ({
  runs: 0,
  runSumMs: 0,
  refusals: 0,
  hookDenials: 0,
  checksN: 0,
  checksFailed: 0,
  checksSumMs: 0,
  checksBuckets: zeroBuckets(),
  cpuN: 0,
  cpuSumMs: 0,
  rssN: 0,
  rssSumKb: 0,
  ledgerChecksN: 0,
  ledgerChecksSumMs: 0,
  ledgerChecksBuckets: zeroBuckets(),
  handoffN: 0,
  handoffSum: 0,
  modelCalls: 0,
  modelRefusals: 0,
  tokenSessions: 0,
  tokenSum: 0,
  prs: 0,
  prTokens: 0,
  denialSessions: 0,
  sessionDenials: 0,
  sessionToolCalls: 0,
});

const accumulateCompare = (
  bucket: CompareBucket,
  rows: readonly TelemetryRow[],
  filter: DayRangeFilter,
): void => {
  for (const row of rows) {
    const [dayInt, metricId, , b, count, sum] = row;
    if (filter.sinceDayInt !== undefined && dayInt < filter.sinceDayInt) continue;
    if (filter.untilDayInt !== undefined && dayInt >= filter.untilDayInt) continue;
    const metric = TELEMETRY_METRICS[metricId];
    switch (metric) {
      case "run":
        bucket.runs += count;
        bucket.runSumMs += sum;
        break;
      case "refusal":
        bucket.refusals += count;
        break;
      case "hook_denial":
        bucket.hookDenials += count;
        break;
      case "check_event":
        bucket.checksN += count;
        if (b === 1) bucket.checksFailed += count;
        bucket.checksSumMs += sum;
        addBuckets(bucket.checksBuckets, row);
        break;
      case "check_cpu":
        bucket.cpuN += count;
        bucket.cpuSumMs += sum;
        break;
      case "check_rss":
        bucket.rssN += count;
        bucket.rssSumKb += sum;
        break;
      case "ledger_check":
        bucket.ledgerChecksN += count;
        bucket.ledgerChecksSumMs += sum;
        addBuckets(bucket.ledgerChecksBuckets, row);
        break;
      case "handoff":
        bucket.handoffN += count;
        bucket.handoffSum += sum;
        break;
      case "model_refusal":
        bucket.modelCalls += count;
        bucket.modelRefusals += sum;
        break;
      case "model_tokens":
        bucket.tokenSessions += count;
        bucket.tokenSum += sum;
        break;
      case "ledger_pr_merged":
        bucket.prs += count;
        bucket.prTokens += sum;
        break;
      case "session_denials":
        bucket.denialSessions += count;
        bucket.sessionDenials += sum;
        break;
      case "session_tool_calls":
        bucket.sessionToolCalls += sum;
        break;
      default:
        break;
    }
  }
};

type VersionMetricDiff = {
  os: TelemetryOs;
  metric: string;
  oldValue: number;
  newValue: number;
  oldN: number;
  newN: number;
  deltaPct: number | null;
  regression: boolean;
};

export type VersionComparison = {
  oldVersion: string;
  newVersion: string;
  minN: number;
  regressionThreshold: number;
  invalidFiles: number;
  metrics: VersionMetricDiff[];
  regressions: VersionMetricDiff[];
  omitted: { lowN: number; unmatchedOs: number };
};

type MetricExtractor = {
  name: string;
  extract: (bucket: CompareBucket) => { n: number; value: number | null };
};

const COMPARE_EXTRACTORS: readonly MetricExtractor[] = [
  {
    name: "run.duration_ms",
    extract: (b) => ({ n: b.runs, value: b.runs > 0 ? round(b.runSumMs / b.runs, 2) : null }),
  },
  {
    name: "run.refusal_rate",
    extract: (b) => ({ n: b.runs, value: b.runs > 0 ? round(b.refusals / b.runs, 4) : null }),
  },
  {
    name: "hook_denial.per_run",
    extract: (b) => ({ n: b.runs, value: b.runs > 0 ? round(b.hookDenials / b.runs, 4) : null }),
  },
  {
    name: "check.duration_ms",
    extract: (b) => ({
      n: b.checksN,
      value: b.checksN > 0 ? round(b.checksSumMs / b.checksN, 2) : null,
    }),
  },
  {
    name: "check.p95_ms",
    extract: (b) => ({
      n: b.checksN,
      value: histogramPercentile(b.checksBuckets, DURATION_BUCKETS_MS, 0.95),
    }),
  },
  {
    name: "check.fail_rate",
    extract: (b) => ({
      n: b.checksN,
      value: b.checksN > 0 ? round(b.checksFailed / b.checksN, 4) : null,
    }),
  },
  {
    name: "check.cpu_ms",
    extract: (b) => ({ n: b.cpuN, value: b.cpuN > 0 ? round(b.cpuSumMs / b.cpuN, 2) : null }),
  },
  {
    name: "check.rss_kb",
    extract: (b) => ({ n: b.rssN, value: b.rssN > 0 ? round(b.rssSumKb / b.rssN, 2) : null }),
  },
  {
    name: "ledger_check.duration_ms",
    extract: (b) => ({
      n: b.ledgerChecksN,
      value: b.ledgerChecksN > 0 ? round(b.ledgerChecksSumMs / b.ledgerChecksN, 2) : null,
    }),
  },
  {
    name: "ledger_check.p95_ms",
    extract: (b) => ({
      n: b.ledgerChecksN,
      value: histogramPercentile(b.ledgerChecksBuckets, DURATION_BUCKETS_MS, 0.95),
    }),
  },
  {
    name: "handoff.per_session",
    extract: (b) => ({
      n: b.handoffN,
      value: b.handoffN > 0 ? round(b.handoffSum / b.handoffN, 4) : null,
    }),
  },
  {
    name: "session_denial.per_1k_tools",
    extract: (b) => ({
      n: b.denialSessions,
      value:
        b.denialSessions > 0 && b.sessionToolCalls > 0
          ? round((b.sessionDenials * 1000) / b.sessionToolCalls, 2)
          : null,
    }),
  },
  {
    name: "model_refusal.rate",
    extract: (b) => ({
      n: b.modelCalls,
      value: b.modelCalls > 0 ? round(b.modelRefusals / b.modelCalls, 4) : null,
    }),
  },
  {
    name: "tokens.per_session",
    extract: (b) => ({
      n: b.tokenSessions,
      value: b.tokenSessions > 0 ? round(b.tokenSum / b.tokenSessions, 2) : null,
    }),
  },
  {
    name: "tokens.per_pr",
    extract: (b) => ({ n: b.prs, value: b.prs > 0 ? round(b.prTokens / b.prs, 2) : null }),
  },
];

/**
 * Compares two Workit versions across validated telemetry payloads, emitting
 * ONLY metrics with `n >= 30` on the same OS and flagging regressions worse by
 * more than 25%.
 */
export const compareTelemetryVersions = (
  inputs: readonly unknown[],
  oldVersion: string,
  newVersion: string,
  filter: DayRangeFilter = {},
): VersionComparison => {
  const oldTuple = parseVersionTuple(oldVersion);
  const newTuple = parseVersionTuple(newVersion);
  if (!oldTuple || !newTuple)
    throw new Error(`invalid version pair: ${oldVersion} vs ${newVersion}`);

  const oldByOs = new Map<number, CompareBucket>();
  const newByOs = new Map<number, CompareBucket>();
  let invalidFiles = 0;

  for (const input of inputs) {
    const checked = validateTelemetryPayload(input);
    if (!checked.ok) {
      invalidFiles += 1;
      continue;
    }
    const payload = checked.payload;
    if (sameVersion(payload.version, oldTuple)) {
      const bucket = oldByOs.get(payload.os) ?? emptyCompareBucket();
      accumulateCompare(bucket, payload.rows, filter);
      oldByOs.set(payload.os, bucket);
    } else if (sameVersion(payload.version, newTuple)) {
      const bucket = newByOs.get(payload.os) ?? emptyCompareBucket();
      accumulateCompare(bucket, payload.rows, filter);
      newByOs.set(payload.os, bucket);
    }
  }

  const allOs = new Set([...oldByOs.keys(), ...newByOs.keys()]);
  const metrics: VersionMetricDiff[] = [];
  let lowN = 0;
  let unmatchedOs = 0;

  for (const osId of [...allOs].toSorted((a, b) => a - b)) {
    const oldBucket = oldByOs.get(osId);
    const newBucket = newByOs.get(osId);
    if (!oldBucket || !newBucket) {
      unmatchedOs += 1;
      continue;
    }
    const osName = TELEMETRY_OS[osId] ?? "other";
    for (const extractor of COMPARE_EXTRACTORS) {
      const oldM = extractor.extract(oldBucket);
      const newM = extractor.extract(newBucket);
      if (oldM.n === 0 && newM.n === 0) continue;
      if (
        oldM.n < COMPARE_MIN_N ||
        newM.n < COMPARE_MIN_N ||
        oldM.value === null ||
        newM.value === null
      ) {
        lowN += 1;
        continue;
      }
      let deltaPct: number | null;
      let regression: boolean;
      if (oldM.value === 0) {
        deltaPct = newM.value === 0 ? 0 : null;
        regression = newM.value > 0;
      } else {
        const rawDelta = (newM.value - oldM.value) / oldM.value;
        deltaPct = round(rawDelta, 4);
        regression = rawDelta > COMPARE_REGRESSION_THRESHOLD;
      }
      metrics.push({
        os: osName,
        metric: extractor.name,
        oldValue: oldM.value,
        newValue: newM.value,
        oldN: oldM.n,
        newN: newM.n,
        deltaPct,
        regression,
      });
    }
  }

  return {
    oldVersion: formatVersionTuple(oldTuple),
    newVersion: formatVersionTuple(newTuple),
    minN: COMPARE_MIN_N,
    regressionThreshold: COMPARE_REGRESSION_THRESHOLD,
    invalidFiles,
    metrics,
    regressions: metrics.filter((m) => m.regression),
    omitted: { lowN, unmatchedOs },
  };
};
