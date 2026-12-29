// `workit stats [--since <date>] [--until <date>]` (#1047 step 0,
// docs/specs/stats.md): syncs index.db like `workit sessions list`, then
// prints the baseline metrics of the window (default: the last 7 days), each
// with its n. `--json` is one small envelope for agents. `--audit` (#1051)
// prints instead the share of this repository's merged PRs that carry a
// non-author verdict at the merged head, with every miss by class.
import { openIndexDb } from "@workit-dev/core/src/store/index-db/schema";
import { listSessions, syncIndex } from "@workit-dev/core/src/store/index-db/sync";
import { eventStats, recordedHandoffs, type EventStats } from "@workit-dev/core/src/stats/events";
import { computeStats, type Stats, type StatsWindow } from "@workit-dev/core/src/stats/stats";
import {
  computeAudit,
  MISS_CLASSES,
  scanAudit,
  type Audit,
  type ForgeMerged,
} from "@workit-dev/core/src/stats/audit";
import { cloneResolver } from "@workit-dev/core/src/stats/ledgers";
import { resolveForge } from "@workit-dev/core/src/forge/resolve";
import { emit, fail, ok, type Io } from "../output";
import { announceResolution, forgeDeps } from "./forge-common";

const USAGE = "workit stats [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--audit]";
const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 7;
/** Bound on reaching the forge for the merged-PR list. */
const FORGE_BUDGET_MS = 30_000;

/** How `stats --audit` lists merged PRs; tests swap it for a fake. */
export const statsDeps = {
  merged: (io: Io, window: StatsWindow): ForgeMerged => {
    const resolved = resolveForge(io.cwd, {
      env: io.env,
      runner: forgeDeps.runner,
      now: forgeDeps.now,
      deadline: forgeDeps.now() + FORGE_BUDGET_MS,
    });
    if (!resolved.ok) return { error: resolved.error };
    announceResolution(io, resolved.data);
    const list = resolved.data.forge.mergedPrs(
      new Date(window.sinceMs).toISOString(),
      new Date(window.untilMs).toISOString(),
    );
    return list.ok ? list.data : { error: list.error };
  },
};

/** Midnight UTC of a `YYYY-MM-DD` day, or null. */
const dayMs = (value: string): number | null => {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== value ? null : ms;
};

/**
 * The window: `--since` from its UTC midnight, `--until` through the end of
 * its UTC day. Without --since the window starts 7 days before its end; without
 * --until it ends now.
 */
const parseArgs = (argv: string[], nowMs: number): StatsWindow | { bad: string } => {
  const days: { since?: number; until?: number } = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json" || arg === "--audit") continue;
    const name =
      arg === "--since" || arg.startsWith("--since=")
        ? "since"
        : arg === "--until" || arg.startsWith("--until=")
          ? "until"
          : null;
    if (!name) return { bad: `unknown argument ${arg}` };
    const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[++i];
    const ms = value === undefined ? null : dayMs(value);
    if (ms === null)
      return { bad: `--${name} takes a date as YYYY-MM-DD (UTC), got ${value ?? "nothing"}` };
    days[name] = ms;
  }
  const untilMs = days.until === undefined ? nowMs : days.until + DAY_MS;
  const sinceMs = days.since ?? untilMs - DEFAULT_DAYS * DAY_MS;
  if (sinceMs >= untilMs) return { bad: "--since must be before --until" };
  return { sinceMs, untilMs };
};

const count = (value: number | null, unit = ""): string =>
  value === null ? "-" : `${value.toLocaleString("en-US")}${unit}`;
const percent = (share: number): string => `${(share * 100).toFixed(1)}%`;
const seconds = (ms: number | null): string => (ms === null ? "-" : `${(ms / 1000).toFixed(1)}s`);

const eventLines = (events: EventStats | null): string[] => {
  if (events === null) return ["workit.db: could not be read"];
  if (events.runs === 0)
    return [`workit.db: no runs in the window (first recorded run: ${events.since ?? "none yet"})`];
  const reasons = Object.entries(events.reasons)
    .map(([reason, runs]) => `${reason} ${runs}`)
    .join(", ");
  const hosts = Object.entries(events.hookDenials.hosts).map(([host, n]) => `${host} ${n}`);
  const { checks } = events;
  return [
    `workit.db (since ${events.since}): ${count(events.runs)} runs, ${events.refusalRate === null ? "-" : `${(events.refusalRate * 100).toFixed(1)}%`} refused (${reasons || "no named reason"}); ${events.handoffs} hand-offs (${count(events.handoffsPerWeek)} per week)`,
    `  hook denials ${events.hookDenials.total}${hosts.length ? ` (${hosts.join(", ")})` : ""}; checks n ${checks.n}: p95 ${seconds(checks.p95Ms)}, CPU p95 ${seconds(checks.cpuP95Ms)}, max RSS p95 ${count(checks.rssP95Kb === null ? null : Math.round(checks.rssP95Kb / 1024), " MiB")}`,
  ];
};

const human = (data: Stats & { workit: EventStats | null; elapsedMs: number }): string[] => {
  const { handoffs, hookDenials, tokens, checks } = data;
  const { coverage } = tokens;
  const denialLine = (name: string, side: Stats["hookDenials"]["lead"]) =>
    `${name} ${count(side.per1k)} (${count(side.denials)} in ${count(side.toolCalls)} calls, n ${side.n})`;
  const refusals = data.refusalRate.map(
    (model) =>
      `${model.model} ${model.rate === null ? "-" : `${(model.rate * 100).toFixed(1)}%`} (${model.refusals}/${model.workitCalls}, n ${model.n})`,
  );
  const ocSince = handoffs.byHost.opencode.since;
  const handoffScope = ocSince
    ? `Claude Code + OpenCode since ${ocSince}; Codex keeps no hand-off counter`
    : "Claude Code only (workit.db unreadable); Codex keeps no hand-off counter";
  return [
    `window ${data.window.since.slice(0, 10)}..${data.window.until.slice(0, 10)} (${data.window.days} days, until exclusive): ${data.sessions.lead} lead and ${data.sessions.subagent} subagent sessions`,
    `hand-offs per week: ${count(handoffs.perWeek)} (${handoffs.total} over n ${handoffs.n} lead sessions; ${handoffScope})`,
    `hook denials per 1k tool calls: ${denialLine("lead", hookDenials.lead)}, ${denialLine("subagent", hookDenials.subagent)}`,
    `refusal rate by model (refusals / workit calls): ${refusals.join("; ") || "-"}`,
    `per merged PR: ${count(tokens.weightedPerPr)} weighted tokens, ${count(tokens.rawPerPr)} raw (n ${tokens.prs} PRs)` +
      (tokens.costSessions
        ? `, ${count(tokens.costMicroPerPr)} micro-USD (${tokens.costSessions} sessions with a host cost)`
        : ""),
    `  coverage: ${coverage.sessionsCounted} sessions in ${coverage.reposWithLedger} repos with a Workit ledger; left out ${coverage.sessionsLeftOut} sessions (${coverage.reposWithoutLedger} repos without a ledger, the rest outside any clone)`,
    ...tokens.repos.map(
      (repo) =>
        `  ${repo.repo}: ${count(repo.weightedPerPr)} weighted per PR (${repo.sessions} sessions, ${repo.prs} PRs)`,
    ),
    `tokens by model (weighted): ${tokens.byModel.map((model) => `${model.model} ${percent(model.share)}`).join(", ") || "-"}; subagents ${percent(tokens.subagentShare)}`,
    `check duration: p50 ${seconds(checks.p50Ms)}, p95 ${seconds(checks.p95Ms)} (n ${checks.n})`,
    `check time: ${count(checks.hours)} h (${checks.byName.map((check) => `${check.name} ${count(check.hours)} h`).join(", ") || "none"}); ${percent(checks.repeatGreenShare)} re-ran a tree+argv that had passed`,
    ...eventLines(data.workit),
    `took ${data.elapsedMs} ms`,
  ];
};

const prList = (numbers: readonly number[]): string =>
  numbers.length ? `: ${numbers.map((pr) => `#${pr}`).join(", ")}` : "";

type AuditDoc = { repo: string; window: { since: string; until: string }; audit: Audit };

const auditLines = (data: AuditDoc): string[] => {
  const { audit } = data;
  const rate = audit.rate === null ? "-" : `${(audit.rate * 100).toFixed(1)}%`;
  const judged = audit.n - audit.exempt.length - audit.unknownPreLane.length;
  const { covered } = audit;
  const head =
    audit.denominator === "forge"
      ? `${rate} carry a non-author verdict the gate accepted at the merged head (${covered.total}/${judged} judged; n ${audit.n} merged on the forge${audit.truncated ? ", list cut at the page cap" : ""})`
      : `ledger-only rate ${rate} (${covered.total}/${judged} judged over n ${audit.n} pr.merged rows); denominator unknown: the forge could not be read (${audit.forgeError})`;
  const kinds = Object.entries(audit.kinds).map(([kind, n]) => `${kind} ${n}`);
  return [
    `audit ${data.repo} ${data.window.since.slice(0, 10)}..${data.window.until.slice(0, 10)} (until exclusive): ${head}`,
    `  covered ${covered.total}: fresh ${covered.fresh} (verdict on the merged head), carried ${covered.carried} (accepted by the gate on the merged head from an earlier one)`,
    ...MISS_CLASSES.map(
      (miss) => `  ${miss} ${audit.misses[miss].length}${prList(audit.misses[miss])}`,
    ),
    `  exempt (lane none) ${audit.exempt.length}${prList(audit.exempt)}`,
    `  unknown_pre_lane ${audit.unknownPreLane.length}${prList(audit.unknownPreLane)}`,
    `verdict kinds: ${kinds.join(", ") || "-"}`,
    `overrides: ${Object.entries(audit.overrides)
      .map(([type, n]) => `${type} ${n}`)
      .join(", ")}`,
  ];
};

/** `--audit`: no index.db sync; one forge list call and one ledger scan. */
const runAudit = (io: Io, window: StatsWindow): number => {
  const clone = cloneResolver()(io.cwd);
  if (!clone)
    return emit(
      io,
      fail("invalid_input", `${io.cwd} is not inside a git clone: ${USAGE}`, {
        unblock: "run it from the repository to audit, or pass --cwd <checkout>",
      }),
    );
  const audit = computeAudit(scanAudit(clone.ledger, window), statsDeps.merged(io, window), window);
  const shown = {
    since: new Date(window.sinceMs).toISOString(),
    until: new Date(window.untilMs).toISOString(),
  };
  return emit(io, ok<AuditDoc>({ repo: clone.repo, window: shown, audit }), auditLines);
};

export async function run(argv: string[], io: Io): Promise<number> {
  const started = Date.now();
  const window = parseArgs(argv, started);
  if ("bad" in window) return emit(io, fail("invalid_input", `${window.bad}: ${USAGE}`));
  if (argv.includes("--audit")) return runAudit(io, window);
  let store;
  try {
    store = openIndexDb(io.env);
  } catch (error) {
    return emit(io, fail("unavailable", (error as Error).message));
  }
  try {
    const warnings = syncIndex(store, io.env).flatMap((host) =>
      host.warning ? [host.warning] : [],
    );
    for (const warning of warnings) io.stderr(`workit: warning: ${warning}\n`);
    const recorded = recordedHandoffs(io.env, window);
    const stats = computeStats(listSessions(store), window, recorded);
    const workit = eventStats(io.env, window);
    const envelope = {
      ...ok({ ...stats, workit, elapsedMs: Date.now() - started }),
      ...(warnings.length ? { warnings } : {}),
    };
    return emit(io, envelope, human);
  } finally {
    store.close();
  }
}
