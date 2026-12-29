// `workit stats --audit` (#1051, docs/specs/stats.md): the detective control
// over the merge gate. For one window it reads the forge's merged PRs and the
// repository's ledger, and reports the share that carry a non-author verdict
// at the merged head, with every miss by class. It trusts the verdict the
// merge recorded (`pr.merged.verdictId`) instead of recomputing acceptance:
// after the merge the branch facts are gone and the gate already decided.
// Read-only: nothing here writes a ledger.
import type { CommitStatus, MergedPr } from "../forge/types";
import { parseVerdictStatus } from "../forge/verdict-status";
import { eachLine } from "./ledgers";
import type { StatsWindow } from "./stats";

const MISS_CLASSES = ["outside_workit", "no_verdict", "self_only", "head_mismatch"] as const;
type Miss = (typeof MISS_CLASSES)[number];

export type AuditSource = "ledger" | "commit-statuses";

const AUDIT_SOURCE_LABELS: Record<AuditSource, string> = {
  ledger: "local ledger (authoritative)",
  "commit-statuses": "forge commit statuses (attestation, not ledger proof)",
};

const OVERRIDES = ["merge.unverified", "merge.waived", "merge.unreported_ok"] as const;
type Override = (typeof OVERRIDES)[number];

type MergedRow = {
  pr: number;
  at: number;
  head: string | null;
  verdictId: string | null;
  /** null: the row predates review lanes. */
  lane: string | null;
};
type VerdictFacts = { head: string | null; self: boolean; kind: string };

/** What the audit needs from one ledger. */
export type AuditLedger = {
  /** The last `pr.merged` row per PR number, at any time (a forge PR matches it by number). */
  merged: Map<number, MergedRow>;
  verdicts: Map<string, VerdictFacts>;
  /** Override rows recorded in the window, by type. */
  overrides: Record<Override, number>;
};

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

const WANTED = ["pr.merged", "verdict", ...OVERRIDES].map((type) => `"type":"${type}"`);

/** Streams `file` once; a missing or unreadable ledger reads as empty. */
export const scanAudit = (file: string | null, window: StatsWindow): AuditLedger => {
  const found: AuditLedger = {
    merged: new Map(),
    verdicts: new Map(),
    overrides: { "merge.unverified": 0, "merge.waived": 0, "merge.unreported_ok": 0 },
  };
  const onLine = (line: string): void => {
    if (!WANTED.some((type) => line.includes(type))) return;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const at = typeof row.at === "string" ? Date.parse(row.at) : Number.NaN;
    if (row.type === "verdict" && typeof row.id === "string")
      found.verdicts.set(row.id, {
        head: str(row.head),
        self: row.self === true,
        kind: str(row.kind) ?? "review",
      });
    else if (row.type === "pr.merged" && typeof row.pr === "number")
      found.merged.set(row.pr, {
        pr: row.pr,
        at,
        head: str(row.head),
        verdictId: str(row.verdictId),
        lane: str(row.lane),
      });
    else if (
      (OVERRIDES as readonly unknown[]).includes(row.type) &&
      at >= window.sinceMs &&
      at < window.untilMs
    )
      found.overrides[row.type as Override] += 1;
  };
  if (!file) return found;
  try {
    eachLine(file, onLine);
  } catch {
    return scanAudit(null, window);
  }
  return found;
};

type Outcome = Miss | "fresh" | "carried" | "exempt" | "unknown_pre_lane";

const classify = (
  row: MergedRow | undefined,
  head: string | null,
  verdicts: AuditLedger["verdicts"],
): { outcome: Outcome; verdict?: VerdictFacts } => {
  if (!row) return { outcome: "outside_workit" };
  if (row.lane === "none") return { outcome: "exempt" };
  const verdict = row.verdictId ? verdicts.get(row.verdictId) : undefined;
  // A row from before lanes may have merged under what is now lane none.
  if (!verdict) return { outcome: row.lane === null ? "unknown_pre_lane" : "no_verdict" };
  if (verdict.self) return { outcome: "self_only", verdict };
  if (verdict.head === head) return { outcome: "fresh", verdict };
  // The gate judged the head that merged and accepted a verdict carried to it
  // (a rebase or a small drift): the gate held. Otherwise the PR merged a head
  // the gate never read.
  return { outcome: row.head === head ? "carried" : "head_mismatch", verdict };
};

/** The forge's merged PRs, or why they could not be read. */
export type ForgeMerged = { prs: MergedPr[]; truncated: boolean } | { error: string };

/** Forge commit statuses keyed by head commit SHA, for status-based audits (#1133). */
export type ForgeCommitStatuses = {
  bySha: Map<string, readonly CommitStatus[]>;
  /** Head SHAs whose commit statuses could not be read (API error, aborted fetch, or unsupported forge). */
  unreadableShas?: ReadonlySet<string>;
  /** True when a merged PR before the window already carried a `workit/verdict` status. */
  seenBeforeWindow?: boolean;
  /** Non-fatal error while reading commit statuses (e.g., unsupported forge or API error). */
  error?: string;
};

type Audit = {
  source: AuditSource;
  denominator: "forge" | "unknown";
  forgeError?: string;
  statusError?: string;
  truncated?: true;
  n: number;
  covered: { total: number; fresh: number; carried: number };
  rate: number | null;
  misses: Record<Miss, number[]>;
  exempt: number[];
  unknownPreLane: number[];
  unknownPreStatus: number[];
  unreadable: number[];
  kinds: Record<string, number>;
  overrides: Record<Override, number>;
};

export type AuditReport = {
  repo: string;
  window: { since: string; until: string };
  audit: Audit;
};

const emptyMisses = (): Record<Miss, number[]> =>
  Object.fromEntries(MISS_CLASSES.map((miss) => [miss, [] as number[]])) as Record<Miss, number[]>;

const emptyOverrides = (): Record<Override, number> => ({
  "merge.unverified": 0,
  "merge.waived": 0,
  "merge.unreported_ok": 0,
});

const roundedRate = (covered: number, judged: number): number | null =>
  judged > 0 ? Math.round((covered / judged) * 1000) / 1000 : null;

const mergedOrder = (a: MergedPr, b: MergedPr): number => {
  const diff = Date.parse(a.mergedAt) - Date.parse(b.mergedAt);
  return Number.isNaN(diff) || diff === 0 ? a.number - b.number : diff;
};

/**
 * The audit of `window` from a local ledger (authoritative). With the forge's
 * list, every PR it reports merged is judged and `outside_workit` holds those
 * with no `pr.merged` row. Without it the denominator is unknown: only the
 * ledger's rows in the window are judged against the head they recorded.
 */
export const computeAudit = (
  ledger: AuditLedger,
  forge: ForgeMerged,
  window: StatsWindow,
): Audit => {
  const known = "prs" in forge;
  const subjects = known
    ? forge.prs.map((pr) => ({ number: pr.number, head: pr.head }))
    : [...ledger.merged.values()]
        .filter((row) => row.at >= window.sinceMs && row.at < window.untilMs)
        .map((row) => ({ number: row.pr, head: row.head }));
  const misses = emptyMisses();
  const exempt: number[] = [];
  const unknownPreLane: number[] = [];
  const covered = { total: 0, fresh: 0, carried: 0 };
  const kinds: Record<string, number> = {};
  for (const subject of subjects.toSorted((a, b) => a.number - b.number)) {
    const row = ledger.merged.get(subject.number);
    const { outcome, verdict } = classify(row, subject.head, ledger.verdicts);
    if (outcome === "fresh" || outcome === "carried") {
      covered.total += 1;
      covered[outcome] += 1;
      if (verdict) kinds[verdict.kind] = (kinds[verdict.kind] ?? 0) + 1;
    } else if (outcome === "exempt") exempt.push(subject.number);
    else if (outcome === "unknown_pre_lane") unknownPreLane.push(subject.number);
    else misses[outcome].push(subject.number);
  }
  const judged =
    covered.total + MISS_CLASSES.reduce((total, miss) => total + misses[miss].length, 0);
  return {
    source: "ledger",
    denominator: known ? "forge" : "unknown",
    ...(known ? {} : { forgeError: forge.error }),
    ...(known && forge.truncated ? { truncated: true as const } : {}),
    n: subjects.length,
    covered,
    rate: roundedRate(covered.total, judged),
    misses,
    exempt,
    unknownPreLane,
    unknownPreStatus: [],
    unreadable: [],
    kinds,
    overrides: ledger.overrides,
  };
};

/**
 * The audit from forge `workit/verdict` commit statuses (#1133): fallback when
 * no local ledger exists (such as a CI runner). Attestation only, not ledger
 * proof. Merged PRs from before the first `workit/verdict` status existed are
 * classified as `unknown_pre_status`, distinct from genuine uncovered gaps.
 * PRs whose commit statuses could not be read are tracked in `unreadable` and
 * excluded from both misses and `unknown_pre_status`.
 */
export const computeAuditFromStatuses = (
  forge: ForgeMerged,
  statuses: ForgeCommitStatuses,
): Audit => {
  if (!("prs" in forge))
    return {
      source: "commit-statuses",
      denominator: "unknown",
      forgeError: forge.error,
      ...(statuses.error ? { statusError: statuses.error } : {}),
      n: 0,
      covered: { total: 0, fresh: 0, carried: 0 },
      rate: null,
      misses: emptyMisses(),
      exempt: [],
      unknownPreLane: [],
      unknownPreStatus: [],
      unreadable: [],
      kinds: {},
      overrides: emptyOverrides(),
    };

  const isUnreadable = (pr: MergedPr): boolean => {
    if (pr.head !== null && statuses.unreadableShas?.has(pr.head)) return true;
    if (statuses.error && (pr.head === null || !statuses.bySha.has(pr.head))) return true;
    return false;
  };

  const parsedByPr = new Map<number, ReturnType<typeof parseVerdictStatus>>();
  for (const pr of forge.prs) {
    if (isUnreadable(pr)) continue;
    parsedByPr.set(
      pr.number,
      pr.head ? parseVerdictStatus(statuses.bySha.get(pr.head) ?? []) : null,
    );
  }

  let firstStatusPr: MergedPr | null = null;
  if (!statuses.seenBeforeWindow) {
    for (const pr of forge.prs.toSorted(mergedOrder)) {
      if (parsedByPr.get(pr.number)) {
        firstStatusPr = pr;
        break;
      }
    }
  }

  const misses = emptyMisses();
  const exempt: number[] = [];
  const unknownPreStatus: number[] = [];
  const unreadable: number[] = [];
  const covered = { total: 0, fresh: 0, carried: 0 };
  const kinds: Record<string, number> = {};
  const overrides = emptyOverrides();
  let readableCount = 0;

  for (const pr of forge.prs.toSorted((a, b) => a.number - b.number)) {
    if (isUnreadable(pr)) {
      unreadable.push(pr.number);
      continue;
    }
    readableCount += 1;
    const parsed = parsedByPr.get(pr.number) ?? null;
    if (!parsed) {
      if (statuses.seenBeforeWindow) misses.outside_workit.push(pr.number);
      else if (!firstStatusPr || mergedOrder(pr, firstStatusPr) < 0)
        unknownPreStatus.push(pr.number);
      else misses.outside_workit.push(pr.number);
      continue;
    }
    if (parsed.unverified) overrides["merge.unverified"] += 1;
    if (parsed.unreportedOk) overrides["merge.unreported_ok"] += 1;
    if (parsed.exempt || parsed.lane === "none") {
      exempt.push(pr.number);
    } else if (!parsed.verdictId || parsed.unverified) {
      misses.no_verdict.push(pr.number);
    } else if (parsed.self) {
      misses.self_only.push(pr.number);
    } else if (parsed.freshness === "fresh" || parsed.freshness === "carried") {
      covered.total += 1;
      covered[parsed.freshness] += 1;
      const kind = parsed.kind ?? "review";
      kinds[kind] = (kinds[kind] ?? 0) + 1;
    } else {
      misses.no_verdict.push(pr.number);
    }
  }

  const judged =
    covered.total + MISS_CLASSES.reduce((total, miss) => total + misses[miss].length, 0);
  const denominator = statuses.error && readableCount === 0 ? "unknown" : "forge";
  return {
    source: "commit-statuses",
    denominator,
    ...(forge.truncated ? { truncated: true as const } : {}),
    ...(statuses.error ? { statusError: statuses.error } : {}),
    n: forge.prs.length,
    covered,
    rate: roundedRate(covered.total, judged),
    misses,
    exempt,
    unknownPreLane: [],
    unknownPreStatus,
    unreadable,
    kinds,
    overrides,
  };
};

const prList = (numbers: readonly number[]): string =>
  numbers.length ? `: ${numbers.map((pr) => `#${pr}`).join(", ")}` : "";

/** Human-readable lines for `workit stats --audit` and the weekly CI summary. */
export const formatAuditLines = (data: AuditReport): string[] => {
  const { audit } = data;
  const rate = audit.rate === null ? "-" : `${(audit.rate * 100).toFixed(1)}%`;
  const { covered } = audit;
  const judged =
    covered.total + MISS_CLASSES.reduce((sum, miss) => sum + audit.misses[miss].length, 0);
  const head =
    audit.denominator === "forge"
      ? `${rate} carry a non-author verdict the gate accepted at the merged head (${covered.total}/${judged} judged; n ${audit.n} merged on the forge${audit.truncated ? ", list cut at the page cap" : ""})`
      : audit.source === "ledger"
        ? `ledger-only rate ${rate} (${covered.total}/${judged} judged over n ${audit.n} pr.merged rows); denominator unknown: the forge could not be read (${audit.forgeError})`
        : audit.forgeError
          ? `denominator unknown: the forge could not be read (${audit.forgeError})`
          : `denominator unknown: commit statuses could not be read (${audit.statusError}; n ${audit.n} merged on the forge)`;
  const kinds = Object.entries(audit.kinds).map(([kind, n]) => `${kind} ${n}`);
  return [
    `verdict audit: ${covered.total}/${judged} merged PRs covered`,
    `audit ${data.repo} ${data.window.since.slice(0, 10)}..${data.window.until.slice(0, 10)} (until exclusive): ${head}`,
    `source: ${AUDIT_SOURCE_LABELS[audit.source]}`,
    ...(audit.statusError ? [`status warning: ${audit.statusError}`] : []),
    `  covered ${covered.total}: fresh ${covered.fresh} (verdict on the merged head), carried ${covered.carried} (accepted by the gate on the merged head from an earlier one)`,
    ...MISS_CLASSES.map(
      (miss) => `  ${miss} ${audit.misses[miss].length}${prList(audit.misses[miss])}`,
    ),
    `  exempt (lane none) ${audit.exempt.length}${prList(audit.exempt)}`,
    `  unknown_pre_lane ${audit.unknownPreLane.length}${prList(audit.unknownPreLane)}`,
    ...(audit.source === "commit-statuses" || audit.unknownPreStatus.length > 0
      ? [`  unknown_pre_status ${audit.unknownPreStatus.length}${prList(audit.unknownPreStatus)}`]
      : []),
    ...(audit.unreadable.length > 0
      ? [`  unreadable ${audit.unreadable.length}${prList(audit.unreadable)}`]
      : []),
    `verdict kinds: ${kinds.join(", ") || "-"}`,
    `overrides: ${Object.entries(audit.overrides)
      .map(([type, n]) => `${type} ${n}`)
      .join(", ")}`,
  ];
};
