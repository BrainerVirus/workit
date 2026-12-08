// `workit stats` (#1047 step 0, docs/specs/stats.md): the baseline metrics of
// one window, from index.db sessions (updated in the window) and the Workit
// ledgers of the clones those sessions ran in. Each metric carries its n, so a
// reader sees the denominator. Numbers only; no price table.
import type { SessionSummary } from "../store/index-db/sync";
import { cloneResolver, scanLedger, type Clone } from "./ledgers";

/** [sinceMs, untilMs) in epoch ms. */
export type StatsWindow = { sinceMs: number; untilMs: number };

const DAY_MS = 86_400_000;
/** Input-equivalent billing units (the direction review's: tokens-resources.md). */
const WEIGHTS = { input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 } as const;
/** Models and repos the JSON names; the rest only count in the totals. */
const TOP = 3;
/** The hosts the hand-off counter covers (OpenCode and Codex keep none). */
const HANDOFF_LIMIT = "claude-code only";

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

type RepoTotals = { repo: string; sessions: number; weighted: number; raw: number; prs: number };

/**
 * Tokens and cost per merged PR over the sessions whose clone has a ledger,
 * and check durations from those ledgers. A subagent whose cwd is in no clone
 * (a worktree removed since) takes its lead's clone; `leadCwd` names the lead's cwd.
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
  const checkMs: number[] = [];
  for (const [clone, totals] of repos) {
    const found = scanLedger(clone.ledger ?? "", window.sinceMs, window.untilMs);
    totals.prs = found.merged.size;
    for (const ms of found.checkMs) checkMs.push(ms);
  }
  const all = [...repos.values()];
  const prs = all.reduce((total, repo) => total + repo.prs, 0);
  const sum = (key: "weighted" | "raw") => all.reduce((total, repo) => total + repo[key], 0);
  const sorted = checkMs.toSorted((a, b) => a - b);
  return {
    tokens: {
      prs,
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
    },
  };
};

/** The step-0 baseline metrics of `window` over `sessions` (every indexed session; filtered here). */
export const computeStats = (sessions: readonly SessionSummary[], window: StatsWindow) => {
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
  const counted = leads.filter(
    (session) => session.host === "claude-code" && session.handoffs !== null,
  );
  const handoffs = counted.reduce((total, session) => total + (session.handoffs ?? 0), 0);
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
      n: counted.length,
      limit: HANDOFF_LIMIT,
    },
    hookDenials: {
      lead: denials(leads),
      subagent: denials(inWindow.filter((session) => session.subagent)),
    },
    refusalRate: refusalsByModel(inWindow),
    ...perMergedPr(inWindow, window, (session) =>
      session.lead === null ? null : (cwds.get(`${session.host}:${session.lead}`) ?? null),
    ),
  };
};

export type Stats = ReturnType<typeof computeStats>;
