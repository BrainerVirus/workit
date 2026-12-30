// `workit stats` (#1047 step 0, docs/specs/stats.md): the baseline metrics of
// one window, from index.db sessions (updated in the window) and the Workit
// ledgers of the clones those sessions ran in and of the repos beside them. Each metric carries its n, so a
// reader sees the denominator. Numbers only; no price table.
import type { SessionSummary } from "../store/index-db/sync";
import type { RecordedHandoffs } from "./events";
import {
  cloneResolver,
  scanLedger,
  siblingClones,
  type CheckRun,
  type Clone,
  type FirstReview,
  type VerdictStat,
} from "./ledgers";

/** [sinceMs, untilMs) in epoch ms. */
export type StatsWindow = { sinceMs: number; untilMs: number };

const DAY_MS = 86_400_000;
/** Input-equivalent billing units (the direction review's: tokens-resources.md). */
const WEIGHTS = { input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 } as const;
/** Models, repos and check names the JSON names; the rest count in the totals or `(other)`. */
const TOP = 3;
/** Role, model and effort groups of first reviews; `--json` may hold fewer (fitReviews). */
const TOP_REVIEWED = 10;
const HOUR_MS = 3_600_000;
/** The hosts the hand-off counter covers (Codex keeps no hand-off counter). */
const HANDOFF_LIMIT = "claude-code and opencode; codex not counted";

const round = (value: number, digits: number): number => {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
};
const ratio = (part: number, whole: number, scale: number, digits: number): number | null =>
  whole > 0 ? round((part * scale) / whole, digits) : null;

/**
 * Weighted tokens of one session. Reasoning tokens bill as output. A host that
 * gives only a total (Codex) counts it at the input weight.
 */
const weighted = ({ tokens }: SessionSummary): number => {
  const kinds = [tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite];
  if (kinds.every((kind) => kind === null) && tokens.reasoning === null) return tokens.total;
  return (
    (tokens.input ?? 0) * WEIGHTS.input +
    (tokens.cacheWrite ?? 0) * WEIGHTS.cacheWrite +
    (tokens.cacheRead ?? 0) * WEIGHTS.cacheRead +
    ((tokens.output ?? 0) + (tokens.reasoning ?? 0)) * WEIGHTS.output
  );
};

/** Nearest-rank percentile of ascending `sorted`. */
const percentile = (sorted: readonly number[], p: number): number | null =>
  sorted.length ? sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] : null;

type Denials = { per1k: number | null; denials: number; toolCalls: number; n: number };

const denials = (sessions: readonly SessionSummary[]): Denials => {
  const counted = sessions.filter((session) => session.hookDenials !== null);
  const sum = counted.reduce((total, session) => total + (session.hookDenials ?? 0), 0);
  const calls = counted.reduce((total, session) => total + (session.toolCalls ?? 0), 0);
  return { per1k: ratio(sum, calls, 1000, 2), denials: sum, toolCalls: calls, n: counted.length };
};

type ModelRefusals = {
  model: string;
  rate: number | null;
  refusals: number;
  workitCalls: number;
  n: number;
};

const refusalsByModel = (sessions: readonly SessionSummary[]): ModelRefusals[] => {
  const byModel = new Map<string, ModelRefusals>();
  for (const session of sessions) {
    if (!session.workitCalls) continue;
    const model = session.model ?? "unknown";
    const entry = byModel.get(model) ?? { model, rate: null, refusals: 0, workitCalls: 0, n: 0 };
    entry.refusals += session.refusals ?? 0;
    entry.workitCalls += session.workitCalls;
    entry.n += 1;
    byModel.set(model, entry);
  }
  return [...byModel.values()]
    .toSorted((a, b) => b.workitCalls - a.workitCalls)
    .slice(0, TOP)
    .map((entry) => ({ ...entry, rate: ratio(entry.refusals, entry.workitCalls, 1, 3) }));
};

/**
 * Weighted tokens by model (the top ones, the rest as `(other)`) with each one's share,
 * and the share subagent sessions spent, over every session in the window.
 */
const tokenSplit = (sessions: readonly SessionSummary[]) => {
  const byModel = new Map<string, number>();
  let total = 0;
  let subagent = 0;
  for (const session of sessions) {
    const spent = weighted(session);
    total += spent;
    if (session.subagent) subagent += spent;
    const model = session.model ?? "unknown";
    byModel.set(model, (byModel.get(model) ?? 0) + spent);
  }
  const sorted = [...byModel].toSorted((a, b) => b[1] - a[1]);
  const shown = sorted.slice(0, TOP);
  const rest = sorted.slice(TOP);
  if (rest.length) shown.push(["(other)", rest.reduce((sum, [, spent]) => sum + spent, 0)]);
  return {
    byModel: shown.map(([model, spent]) => ({
      model,
      weighted: round(spent, 0),
      share: ratio(spent, total, 1, 3) ?? 0,
    })),
    subagentShare: ratio(subagent, total, 1, 3) ?? 0,
  };
};

/**
 * Milliseconds of the runs (ledger order) whose tree+argv already passed
 * earlier in the window: a pass or a failure after a pass both repeat it.
 */
const repeatedMs = (runs: readonly CheckRun[]): number => {
  const passed = new Set<string>();
  let ms = 0;
  for (const run of runs) {
    if (run.key === null) continue;
    if (passed.has(run.key)) ms += run.ms;
    else if (run.passed) passed.add(run.key);
  }
  return ms;
};

/**
 * Check hours by name (the top names, the rest as `(other)`); the total is the
 * sum of the rounded entries, so they always add up to it.
 */
const checkHours = (runs: readonly CheckRun[], repeatMs: number) => {
  const byName = new Map<string, { name: string; runs: number; ms: number }>();
  for (const run of runs) {
    const entry = byName.get(run.name) ?? { name: run.name, runs: 0, ms: 0 };
    entry.runs += 1;
    entry.ms += run.ms;
    byName.set(run.name, entry);
  }
  const sorted = [...byName.values()].toSorted((a, b) => b.ms - a.ms);
  const shown = sorted.slice(0, TOP);
  const rest = sorted.slice(TOP);
  if (rest.length)
    shown.push({
      name: "(other)",
      runs: rest.reduce((total, entry) => total + entry.runs, 0),
      ms: rest.reduce((total, entry) => total + entry.ms, 0),
    });
  const entries = shown.map((entry) => ({
    name: entry.name,
    runs: entry.runs,
    hours: round(entry.ms / HOUR_MS, 3),
  }));
  const totalMs = runs.reduce((total, run) => total + run.ms, 0);
  return {
    hours: round(
      entries.reduce((total, entry) => total + entry.hours, 0),
      3,
    ),
    byName: entries,
    repeatGreenShare: ratio(repeatMs, totalMs, 1, 3) ?? 0,
  };
};

type TierVerdictStats = {
  tier: string;
  total: number;
  failed: number;
  blocked: number;
  failRate: number | null;
};

const TIER_ORDER = ["light", "standard", "hard", "none", "untagged"] as const;

/** Independent verdict failures grouped by judge tier (#1261). */
const verdictsByTier = (verdicts: readonly VerdictStat[]) => {
  const independent = verdicts.filter((verdict) => !verdict.self);
  const byTier = new Map<string, { total: number; failed: number; blocked: number }>();
  let failed = 0;
  let blocked = 0;
  for (const verdict of independent) {
    const entry = byTier.get(verdict.tier) ?? { total: 0, failed: 0, blocked: 0 };
    entry.total += 1;
    if (verdict.result === "failed") {
      entry.failed += 1;
      failed += 1;
    } else if (verdict.result === "blocked") {
      entry.blocked += 1;
      blocked += 1;
    }
    byTier.set(verdict.tier, entry);
  }
  const rank = (tier: string): number => {
    const index = (TIER_ORDER as readonly string[]).indexOf(tier);
    return index < 0 ? TIER_ORDER.length : index;
  };
  const entries: TierVerdictStats[] = [...byTier.entries()]
    .toSorted(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([tier, entry]) => ({
      tier,
      total: entry.total,
      failed: entry.failed,
      blocked: entry.blocked,
      failRate: ratio(entry.failed, entry.total, 1, 3),
    }));
  return { total: independent.length, failed, blocked, byTier: entries };
};

type ReviewedBy = {
  role: string;
  model: string;
  effort: string;
  passed: number;
  failed: number;
  blocked: number;
};
/** The groups with the most reviews, and how many groups are not among them. */
type ReviewTable = { rows: ReviewedBy[]; leftOut: number };

const reviewed = (row: ReviewedBy): number => row.passed + row.failed + row.blocked;

/** `table` without its group of the fewest reviews. */
const withoutLeast = ({ rows, leftOut }: ReviewTable): ReviewTable => {
  const least = rows.reduce((low, row) => (reviewed(row) <= reviewed(low) ? row : low));
  return { rows: rows.filter((row) => row !== least), leftOut: leftOut + 1 };
};

/**
 * First reviews by how they ended, per role, model and effort: those that built
 * the work and those that judged it. What no host said is `unknown`.
 */
const reviewsByModel = (reviews: readonly FirstReview[]): ReviewTable => {
  const rows = new Map<string, ReviewedBy>();
  for (const { outcome, builder, judge } of reviews)
    for (const ran of [builder, judge]) {
      const [role, model, effort] = [ran.role, ran.model, ran.effort].map(
        (one) => one ?? "unknown",
      );
      const key = JSON.stringify([role, model, effort]);
      const row = rows.get(key) ?? { role, model, effort, passed: 0, failed: 0, blocked: 0 };
      row[outcome] += 1;
      rows.set(key, row);
    }
  const rank = ({ role }: ReviewedBy) => (role === "implementer" ? 0 : role === "unknown" ? 2 : 1);
  let table: ReviewTable = {
    rows: [...rows.values()].toSorted(
      (a, b) => rank(a) - rank(b) || a.role.localeCompare(b.role) || reviewed(b) - reviewed(a),
    ),
    leftOut: 0,
  };
  while (table.rows.length > TOP_REVIEWED) table = withoutLeast(table);
  return table;
};

/** `stats` with as many groups of first reviews as `fits` lets through. */
export const fitReviews = <T extends { firstReviews: ReviewTable }>(
  stats: T,
  fits: (stats: T) => boolean,
): T => {
  if (!stats.firstReviews.rows.length || fits(stats)) return stats;
  return fitReviews({ ...stats, firstReviews: withoutLeast(stats.firstReviews) }, fits);
};

type RepoTotals = { repo: string; sessions: number; weighted: number; raw: number; prs: number };

/**
 * Tokens and cost per merged PR over the sessions whose clone has a ledger,
 * and check durations from those ledgers. A subagent whose cwd is in no clone
 * (a worktree removed since) takes its lead's clone; `leadCwd` names the lead's cwd.
 * PRs merged in a repo beside those clones count too: a session merges there
 * without running there.
 */
const perMergedPr = (
  sessions: readonly SessionSummary[],
  window: StatsWindow,
  leadCwd: (session: SessionSummary) => string | null,
) => {
  const resolve = cloneResolver();
  const repos = new Map<Clone, RepoTotals>();
  const without = new Set<Clone>();
  let leftOut = 0;
  let costMicro = 0;
  let costSessions = 0;
  for (const session of sessions) {
    const own = resolve(session.cwd);
    const clone = own ?? (session.subagent ? resolve(leadCwd(session)) : null);
    if (!clone?.ledger) {
      leftOut += 1;
      if (clone) without.add(clone);
      continue;
    }
    const totals = repos.get(clone) ?? {
      repo: clone.repo,
      sessions: 0,
      weighted: 0,
      raw: 0,
      prs: 0,
    };
    totals.sessions += 1;
    totals.weighted += weighted(session);
    totals.raw += session.tokens.total;
    repos.set(clone, totals);
    if (session.costMicro !== null) {
      costMicro += session.costMicro;
      costSessions += 1;
    }
  }
  const runs: CheckRun[] = [];
  const verdicts: VerdictStat[] = [];
  const reviews: FirstReview[] = [];
  let repeatMs = 0;
  // Two clones of one repo may both record a merge: its commit counts once.
  const mergeShas = new Set<string>();
  const newMerges = (merged: ReadonlyMap<string, string | null>): number => {
    let added = 0;
    for (const sha of merged.values()) {
      if (sha !== null && mergeShas.has(sha)) continue;
      if (sha !== null) mergeShas.add(sha);
      added += 1;
    }
    return added;
  };
  for (const [clone, totals] of repos) {
    const found = scanLedger(clone.ledger ?? "", window.sinceMs, window.untilMs);
    totals.prs = newMerges(found.merged);
    repeatMs += repeatedMs(found.checks);
    runs.push(...found.checks);
    verdicts.push(...found.verdicts);
    reviews.push(...found.firstReviews);
  }
  let siblingPrs = 0;
  for (const clone of siblingClones(repos.keys(), resolve))
    siblingPrs += newMerges(scanLedger(clone.ledger ?? "", window.sinceMs, window.untilMs).merged);
  const all = [...repos.values()];
  const prs = all.reduce((total, repo) => total + repo.prs, siblingPrs);
  const sum = (key: "weighted" | "raw") => all.reduce((total, repo) => total + repo[key], 0);
  const sorted = runs.map((run) => run.ms).toSorted((a, b) => a - b);
  return {
    tokens: {
      prs,
      siblingPrs,
      weightedPerPr: ratio(sum("weighted"), prs, 1, 0),
      rawPerPr: ratio(sum("raw"), prs, 1, 0),
      costMicroPerPr: costSessions ? ratio(costMicro, prs, 1, 0) : null,
      costSessions,
      coverage: {
        reposWithLedger: all.length,
        reposWithoutLedger: without.size,
        sessionsCounted: sessions.length - leftOut,
        sessionsLeftOut: leftOut,
      },
      repos: all
        .toSorted((a, b) => b.weighted - a.weighted)
        .slice(0, TOP)
        .map((repo) => ({
          repo: repo.repo,
          sessions: repo.sessions,
          prs: repo.prs,
          weightedPerPr: ratio(repo.weighted, repo.prs, 1, 0),
        })),
    },
    checks: {
      p50Ms: percentile(sorted, 0.5),
      p95Ms: percentile(sorted, 0.95),
      n: sorted.length,
      ...checkHours(runs, repeatMs),
    },
    verdicts: verdictsByTier(verdicts),
    firstReviews: reviewsByModel(reviews),
  };
};

/** The step-0 baseline metrics of `window` over `sessions` (every indexed session; filtered here). */
export const computeStats = (
  sessions: readonly SessionSummary[],
  window: StatsWindow,
  recorded: RecordedHandoffs | null = null,
) => {
  const inWindow = sessions.filter(
    (session) =>
      session.updatedMs !== null &&
      session.updatedMs >= window.sinceMs &&
      session.updatedMs < window.untilMs,
  );
  const days = (window.untilMs - window.sinceMs) / DAY_MS;
  // Every lead's cwd, in the window or not: a subagent may end before its lead does.
  const cwds = new Map<string, string | null>(
    sessions.map((session) => [`${session.host}:${session.id}`, session.cwd]),
  );
  const leads = inWindow.filter((session) => !session.subagent);
  const claudeLeads = leads.filter(
    (session) => session.host === "claude-code" && session.handoffs !== null,
  );
  const claudeHandoffs = claudeLeads.reduce((total, session) => total + (session.handoffs ?? 0), 0);
  const opencodeSinceMs = recorded?.sinceMs ?? null;
  const opencodeHandoffs = recorded?.opencode ?? 0;
  const indexedOpencodeLeads =
    opencodeSinceMs === null
      ? 0
      : leads.filter(
          (session) =>
            session.host === "opencode" &&
            session.updatedMs !== null &&
            session.updatedMs >= opencodeSinceMs,
        ).length;
  const opencodeLeads = Math.max(indexedOpencodeLeads, recorded?.opencodeSessions ?? 0);
  const handoffs = claudeHandoffs + opencodeHandoffs;
  const handoffSessions = claudeLeads.length + opencodeLeads;
  const { tokens, checks, verdicts, firstReviews } = perMergedPr(inWindow, window, (session) =>
    session.lead === null ? null : (cwds.get(`${session.host}:${session.lead}`) ?? null),
  );
  return {
    window: {
      since: new Date(window.sinceMs).toISOString(),
      until: new Date(window.untilMs).toISOString(),
      days: round(days, 2),
    },
    sessions: { lead: leads.length, subagent: inWindow.length - leads.length },
    handoffs: {
      perWeek: days > 0 ? round((handoffs * 7) / days, 2) : null,
      total: handoffs,
      n: handoffSessions,
      byHost: {
        "claude-code": { total: claudeHandoffs, n: claudeLeads.length },
        opencode: {
          total: opencodeHandoffs,
          n: opencodeLeads,
          since:
            opencodeSinceMs === null ? null : new Date(opencodeSinceMs).toISOString().slice(0, 10),
        },
      },
      limit: HANDOFF_LIMIT,
    },
    hookDenials: {
      lead: denials(leads),
      subagent: denials(inWindow.filter((session) => session.subagent)),
    },
    refusalRate: refusalsByModel(inWindow),
    tokens: { ...tokens, ...tokenSplit(inWindow) },
    checks,
    verdicts,
    firstReviews,
  };
};

export type Stats = ReturnType<typeof computeStats>;
