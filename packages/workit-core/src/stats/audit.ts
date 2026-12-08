// `workit stats --audit` (#1051, docs/specs/stats.md): the detective control
// over the merge gate. For one window it reads the forge's merged PRs and the
// repository's ledger, and reports the share that carry a non-author verdict
// at the merged head, with every miss by class. It trusts the verdict the
// merge recorded (`pr.merged.verdictId`) instead of recomputing acceptance:
// after the merge the branch facts are gone and the gate already decided.
// Read-only: nothing here writes a ledger.
import type { MergedPr } from "../forge/types";
import { eachLine } from "./ledgers";
import type { StatsWindow } from "./stats";

export const MISS_CLASSES = ["outside_workit", "no_verdict", "self_only", "head_mismatch"] as const;
type Miss = (typeof MISS_CLASSES)[number];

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

/**
 * The audit of `window`. With the forge's list, every PR it reports merged is
 * judged and `outside_workit` holds those with no `pr.merged` row. Without it
 * the denominator is unknown: only the ledger's rows in the window are judged
 * against the head they recorded.
 */
export const computeAudit = (ledger: AuditLedger, forge: ForgeMerged, window: StatsWindow) => {
  const known = "prs" in forge;
  const subjects = known
    ? forge.prs.map((pr) => ({ number: pr.number, head: pr.head }))
    : [...ledger.merged.values()]
        .filter((row) => row.at >= window.sinceMs && row.at < window.untilMs)
        .map((row) => ({ number: row.pr, head: row.head }));
  const misses = Object.fromEntries(MISS_CLASSES.map((miss) => [miss, [] as number[]])) as Record<
    Miss,
    number[]
  >;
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
    denominator: known ? ("forge" as const) : ("unknown" as const),
    ...(known ? {} : { forgeError: forge.error }),
    ...(known && forge.truncated ? { truncated: true } : {}),
    n: subjects.length,
    covered,
    rate: judged > 0 ? Math.round((covered.total / judged) * 1000) / 1000 : null,
    misses,
    exempt,
    unknownPreLane,
    kinds,
    overrides: ledger.overrides,
  };
};

export type Audit = ReturnType<typeof computeAudit>;
