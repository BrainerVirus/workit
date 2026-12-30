// `workit stats [--since <date>] [--until <date>]` (#1047 step 0,
// docs/specs/stats.md): syncs index.db like `workit sessions list`, then
// prints the baseline metrics of the window (default: the last 7 days), each
// with its n. `--json` is one small envelope for agents. `--audit` (#1051)
// prints instead the share of this repository's merged PRs that carry a
// non-author verdict at the merged head, with every miss by class.
// `export`, `sync`, `--all`, and `--compare` (#1257) provide anonymous
// integer-only daily rollups across one user's machines.
import { openIndexDb } from "@workit-dev/core/src/store/index-db/schema";
import { listSessions, syncIndex } from "@workit-dev/core/src/store/index-db/sync";
import { eventStats, recordedHandoffs, type EventStats } from "@workit-dev/core/src/stats/events";
import {
  computeStats,
  fitReviews,
  type Stats,
  type StatsWindow,
} from "@workit-dev/core/src/stats/stats";
import {
  computeAudit,
  computeAuditFromStatuses,
  formatAuditLines,
  scanAudit,
  type AuditReport,
  type AuditSource,
  type ForgeCommitStatuses,
  type ForgeMerged,
} from "@workit-dev/core/src/stats/audit";
import { cloneResolver } from "@workit-dev/core/src/stats/ledgers";
import {
  buildTelemetryPayload,
  compareTelemetryVersions,
  loadSyncedPayloads,
  mergeTelemetryPayloads,
  parseMonthWindow,
  parseVersionTuple,
  syncTelemetry,
  utcDayInt,
  type DayRangeFilter,
  type MergedTelemetryStats,
  type TelemetrySyncResult,
  type VersionComparison,
} from "@workit-dev/core/src/stats/telemetry";
import { resolveForge } from "@workit-dev/core/src/forge/resolve";
import type { CommitStatus, MergedPr } from "@workit-dev/core/src/forge/types";
import { parseVerdictStatus } from "@workit-dev/core/src/forge/verdict-status";
import { emit, fail, ok, type Io } from "../output";
import { announceResolution, forgeDeps } from "./forge-common";

const USAGE =
  "workit stats [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--audit [--source ledger|statuses]] [--all] [--compare <old> <new>] | workit stats export [--preview] [--month <yyyy-mm>] | workit stats sync [--setup <dest> [--account <login>]] [--month <yyyy-mm>] [--yes]";
const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 7;
/** `--json` promises under 2,000 bytes; the rest is for what `emit` adds. */
const JSON_BYTES = 1_950;
/** Bound on reaching the forge for the merged-PR list. */
const FORGE_BUDGET_MS = 30_000;
/** Bound on reading commit statuses across all merged PRs in the window (5 min for busy 200+ PR weeks). */
const AUDIT_STATUS_BUDGET_MS = 300_000;
/** Lookback window (days) when checking whether `workit/verdict` existed before the window. */
const PRE_STATUS_LOOKBACK_DAYS = 30;
/** Cap on pre-window merged PR heads checked to detect prior `workit/verdict` statuses. */
const PRE_STATUS_LOOKBACK_PRS = 5;

const mergedOrder = (a: MergedPr, b: MergedPr): number => {
  const diff = Date.parse(a.mergedAt) - Date.parse(b.mergedAt);
  return Number.isNaN(diff) || diff === 0 ? a.number - b.number : diff;
};

const allHeads = (prs: readonly MergedPr[]): Set<string> => {
  const set = new Set<string>();
  for (const pr of prs) if (pr.head) set.add(pr.head);
  return set;
};

/** How `stats --audit` reads merged PRs and commit statuses; tests swap them for fakes. */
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

  commitStatuses: (io: Io, prs: readonly MergedPr[], window: StatsWindow): ForgeCommitStatuses => {
    const resolved = resolveForge(io.cwd, {
      env: io.env,
      runner: forgeDeps.runner,
      now: forgeDeps.now,
      deadline: forgeDeps.now() + AUDIT_STATUS_BUDGET_MS,
    });
    if (!resolved.ok) {
      const unreadableShas = allHeads(prs);
      return {
        bySha: new Map(),
        ...(unreadableShas.size > 0 ? { unreadableShas } : {}),
        error: resolved.error,
      };
    }
    const { forge } = resolved.data;
    if (!forge.commitStatuses) {
      const unreadableShas = allHeads(prs);
      return {
        bySha: new Map(),
        ...(unreadableShas.size > 0 ? { unreadableShas } : {}),
        error: `${forge.kind} does not expose commit statuses for workit/verdict`,
      };
    }
    const bySha = new Map<string, readonly CommitStatus[]>();
    const unreadableShas = new Set<string>();
    let error: string | undefined;
    let aborted = false;
    for (const pr of prs) {
      if (!pr.head || bySha.has(pr.head) || unreadableShas.has(pr.head)) continue;
      if (aborted) {
        unreadableShas.add(pr.head);
        continue;
      }
      const res = forge.commitStatuses(pr.head);
      if (res.ok) {
        bySha.set(pr.head, res.data);
      } else {
        unreadableShas.add(pr.head);
        error ??= res.error;
        if (res.code === "blocked" || res.code === "unavailable") aborted = true;
      }
    }
    let seenBeforeWindow = false;
    if (!aborted && prs.length > 0) {
      const earliestReadable = prs
        .toSorted(mergedOrder)
        .find((pr) => pr.head === null || bySha.has(pr.head));
      const earliestHasStatus =
        earliestReadable?.head != null &&
        parseVerdictStatus(bySha.get(earliestReadable.head) ?? []) !== null;
      if (earliestReadable && !earliestHasStatus) {
        const before = forge.mergedPrs(
          new Date(window.sinceMs - PRE_STATUS_LOOKBACK_DAYS * DAY_MS).toISOString(),
          new Date(window.sinceMs).toISOString(),
        );
        if (before.ok) {
          const recent = before.data.prs
            .filter((pr): pr is MergedPr & { head: string } => pr.head !== null)
            .toSorted((a, b) => mergedOrder(b, a))
            .slice(0, PRE_STATUS_LOOKBACK_PRS);
          for (const pr of recent) {
            let list = bySha.get(pr.head);
            if (!list) {
              const res = forge.commitStatuses(pr.head);
              if (!res.ok) {
                if (res.code === "blocked" || res.code === "unavailable") break;
                continue;
              }
              list = res.data;
              bySha.set(pr.head, list);
            }
            if (parseVerdictStatus(list)) {
              seenBeforeWindow = true;
              break;
            }
          }
        }
      }
    }
    return {
      bySha,
      ...(unreadableShas.size > 0 ? { unreadableShas } : {}),
      ...(seenBeforeWindow ? { seenBeforeWindow: true } : {}),
      ...(error ? { error } : {}),
    };
  },
};

/** Midnight UTC of a `YYYY-MM-DD` day, or null. */
const dayMs = (value: string): number | null => {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== value ? null : ms;
};

type ParsedShow = {
  mode: "show";
  window: StatsWindow;
  explicitRange: boolean;
  audit: boolean;
  source: AuditSource | null;
  all: boolean;
  compare: [string, string] | null;
};

type ParsedExport = {
  mode: "export";
  preview: boolean;
  month: string | undefined;
};

type ParsedSync = {
  mode: "sync";
  setup: string | undefined;
  account: string | undefined;
  month: string | undefined;
  yes: boolean;
};

type ParsedArgs = ParsedShow | ParsedExport | ParsedSync;

const readValue = (arg: string, argv: string[], index: number): [string | undefined, number] =>
  arg.includes("=") ? [arg.slice(arg.indexOf("=") + 1), index] : [argv[index + 1], index + 1];

const parseExportArgs = (argv: string[]): ParsedExport | { bad: string } => {
  let preview = false;
  let month: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") continue;
    if (arg === "--") {
      if (i + 1 < argv.length) return { bad: `unexpected argument ${argv[i + 1]}` };
      break;
    }
    if (arg === "--preview") {
      preview = true;
      continue;
    }
    if (arg === "--month" || arg.startsWith("--month=")) {
      const [value, next] = readValue(arg, argv, i);
      i = next;
      if (!value || !parseMonthWindow(value))
        return { bad: `--month takes YYYY-MM (UTC), got ${value ?? "nothing"}` };
      month = value;
      continue;
    }
    return { bad: `unknown argument ${arg}` };
  }
  return { mode: "export", preview, month };
};

const parseSyncArgs = (argv: string[]): ParsedSync | { bad: string } => {
  let setup: string | undefined;
  let account: string | undefined;
  let month: string | undefined;
  let yes = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") continue;
    if (arg === "--") {
      if (i + 1 < argv.length) return { bad: `unexpected argument ${argv[i + 1]}` };
      break;
    }
    if (arg === "--yes") {
      yes = true;
      continue;
    }
    if (arg === "--setup" || arg.startsWith("--setup=")) {
      const [value, next] = readValue(arg, argv, i);
      i = next;
      if (!value)
        return { bad: "--setup requires a destination (dir:<path> or github:<owner>/<repo>)" };
      setup = value;
      continue;
    }
    if (arg === "--account" || arg.startsWith("--account=")) {
      const [value, next] = readValue(arg, argv, i);
      i = next;
      if (!value) return { bad: "--account requires a GitHub login" };
      account = value;
      continue;
    }
    if (arg === "--month" || arg.startsWith("--month=")) {
      const [value, next] = readValue(arg, argv, i);
      i = next;
      if (!value || !parseMonthWindow(value))
        return { bad: `--month takes YYYY-MM (UTC), got ${value ?? "nothing"}` };
      month = value;
      continue;
    }
    return { bad: `unknown argument ${arg}` };
  }
  return { mode: "sync", setup, account, month, yes };
};

/**
 * The window: `--since` from its UTC midnight, `--until` through the end of
 * its UTC day. Without --since the window starts 7 days before its end; without
 * --until it ends now.
 */
const parseShowArgs = (argv: string[], nowMs: number): ParsedShow | { bad: string } => {
  const days: { since?: number; until?: number } = {};
  let audit = false;
  let all = false;
  let source: AuditSource | null = null;
  let compare: [string, string] | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") continue;
    if (arg === "--") {
      if (i + 1 < argv.length) return { bad: `unexpected positional argument ${argv[i + 1]}` };
      break;
    }
    if (arg === "--audit") {
      audit = true;
      continue;
    }
    if (arg === "--all") {
      all = true;
      continue;
    }
    if (arg === "--compare" || arg.startsWith("--compare=")) {
      const [oldVer, next] = readValue(arg, argv, i);
      const newVer = argv[next + 1];
      i = next + 1;
      if (!oldVer || !newVer || oldVer.startsWith("-") || newVer.startsWith("-"))
        return { bad: "--compare takes two versions: --compare <old> <new>" };
      if (!parseVersionTuple(oldVer) || !parseVersionTuple(newVer))
        return { bad: `--compare takes semver versions like 4.3.0 4.4.0, got ${oldVer} ${newVer}` };
      compare = [oldVer, newVer];
      continue;
    }
    if (arg === "--source" || arg.startsWith("--source=")) {
      const [value, next] = readValue(arg, argv, i);
      i = next;
      if (value === "ledger") source = "ledger";
      else if (value === "statuses" || value === "commit-statuses") source = "commit-statuses";
      else return { bad: `--source takes ledger or statuses, got ${value ?? "nothing"}` };
      continue;
    }
    const name =
      arg === "--since" || arg.startsWith("--since=")
        ? "since"
        : arg === "--until" || arg.startsWith("--until=")
          ? "until"
          : null;
    if (!name) return { bad: `unknown argument ${arg}` };
    const [value, next] = readValue(arg, argv, i);
    i = next;
    const ms = value === undefined ? null : dayMs(value);
    if (ms === null)
      return { bad: `--${name} takes a date as YYYY-MM-DD (UTC), got ${value ?? "nothing"}` };
    days[name] = ms;
  }
  if (source !== null && !audit) return { bad: "--source is only used with --audit" };
  const modes = [audit, all, compare !== null].filter(Boolean).length;
  if (modes > 1) return { bad: "pass at most one of --audit, --all, and --compare" };
  const explicitRange = days.since !== undefined || days.until !== undefined;
  const untilMs = days.until === undefined ? nowMs : days.until + DAY_MS;
  const sinceMs = days.since ?? untilMs - DEFAULT_DAYS * DAY_MS;
  if (sinceMs >= untilMs) return { bad: "--since must be before --until" };
  return { mode: "show", window: { sinceMs, untilMs }, explicitRange, audit, source, all, compare };
};

const parseArgs = (argv: string[], nowMs: number): ParsedArgs | { bad: string } => {
  const [sub, ...rest] = argv;
  if (sub === "export") return parseExportArgs(rest);
  if (sub === "sync") return parseSyncArgs(rest);
  if (sub === "show") return parseShowArgs(rest, nowMs);
  return parseShowArgs(argv, nowMs);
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

/** One line per role, model and effort. A blocked review judged nothing, so no share counts it. */
const reviewLines = ({ rows, leftOut }: Stats["firstReviews"]): string[] => {
  if (!rows.length) return ["first reviews passed: none in the window"];
  const cells = [
    ["role", "model", "effort", "passed", "blocked"],
    ...rows.map(({ role, model, effort, passed, failed, blocked }) => {
      const judged = passed + failed;
      const share = judged ? ` (${percent(passed / judged)})` : "";
      return [role, model, effort, `${passed}/${judged}${share}`, String(blocked)];
    }),
  ];
  const widths = cells[0].map((_, at) => Math.max(...cells.map((row) => row[at].length)));
  return [
    "first reviews passed, by who built and by who judged:",
    ...cells.map((row) =>
      `  ${row.map((cell, at) => cell.padEnd(widths[at])).join("  ")}`.trimEnd(),
    ),
    ...(leftOut ? [`  ${leftOut} more with fewer reviews left out`] : []),
  ];
};

const human = (data: Stats & { workit: EventStats | null; elapsedMs: number }): string[] => {
  const { handoffs, hookDenials, tokens, checks, verdicts } = data;
  const { coverage } = tokens;
  const denialLine = (name: string, side: Stats["hookDenials"]["lead"]) =>
    `${name} ${count(side.per1k)} (${count(side.denials)} in ${count(side.toolCalls)} calls, n ${side.n})`;
  const refusals = data.refusalRate.map(
    (model) =>
      `${model.model} ${model.rate === null ? "-" : `${(model.rate * 100).toFixed(1)}%`} (${model.refusals}/${model.workitCalls}, n ${model.n})`,
  );
  const verdictTiers = verdicts.byTier.map(
    (entry) =>
      `${entry.tier} ${entry.failed}/${entry.total} failed${entry.blocked ? ` (${entry.blocked} blocked)` : ""}`,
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
    `verdict failures by tier: ${verdictTiers.join(", ") || "none"} (n ${verdicts.total})`,
    ...reviewLines(data.firstReviews),
    ...eventLines(data.workit),
    `took ${data.elapsedMs} ms`,
  ];
};

const humanMerged = (data: MergedTelemetryStats & { destination: string | null }): string[] => {
  const hosts = Object.entries(data.hookDenials.byHost).map(([host, n]) => `${host} ${n}`);
  const classes = Object.entries(data.checks.byClass).map(
    ([cls, info]) => `${cls} n ${info.n} (p95 ${seconds(info.p95Ms)})`,
  );
  const ledgerClasses = Object.entries(data.ledgerChecks.byClass).map(
    ([cls, info]) => `${cls} n ${info.n} (p95 ${seconds(info.p95Ms)})`,
  );
  const families = Object.entries(data.tokens.byFamily).map(([fam, tok]) => `${fam} ${count(tok)}`);
  return [
    `merged across ${data.machines} machine(s) (${data.files} file(s)${data.invalidFiles ? `, ${data.invalidFiles} invalid dropped` : ""})${data.destination ? ` from ${data.destination}` : ""}`,
    `range: ${data.window.since ?? "-"}..${data.window.until ?? "-"}`,
    `runs: ${count(data.runs.total)}, ${data.runs.refusalRate === null ? "-" : percent(data.runs.refusalRate)} refused (${count(data.runs.refusals)}), ${count(data.runs.handoffs)} CLI hand-offs; p95 ${seconds(data.runs.p95Ms)}`,
    `hook denials: ${count(data.hookDenials.total)}${hosts.length ? ` (${hosts.join(", ")})` : ""}`,
    `checks: n ${count(data.checks.n)} (${count(data.checks.failed)} failed), p50 ${seconds(data.checks.p50Ms)}, p95 ${seconds(data.checks.p95Ms)}${classes.length ? ` [${classes.join("; ")}]` : ""}`,
    ...(data.ledgerChecks.n > 0
      ? [
          `ledger checks: n ${count(data.ledgerChecks.n)} (${count(data.ledgerChecks.failed)} failed), p50 ${seconds(data.ledgerChecks.p50Ms)}, p95 ${seconds(data.ledgerChecks.p95Ms)}${ledgerClasses.length ? ` [${ledgerClasses.join("; ")}]` : ""}`,
        ]
      : []),
    `sessions: ${count(data.sessions.lead)} lead, ${count(data.sessions.subagent)} subagent (${count(data.sessions.toolCalls)} tool calls); hand-offs ${count(data.handoffs.total)} (n ${count(data.handoffs.n)})`,
    `tokens: ${count(data.tokens.totalWeighted)} weighted${families.length ? ` (${families.join(", ")})` : ""}; ${count(data.tokens.prs)} PRs (${count(data.tokens.weightedPerPr)} weighted/PR)`,
  ];
};

const humanCompare = (data: VersionComparison): string[] => {
  const lines = [
    `compare ${data.oldVersion} -> ${data.newVersion} (same OS, n >= ${data.minN}, regression > +${Math.round(data.regressionThreshold * 100)}%)`,
  ];
  if (data.metrics.length === 0) {
    lines.push(
      `no comparable metrics (omitted: ${data.omitted.lowN} below n=${data.minN}, ${data.omitted.unmatchedOs} unmatched OS)`,
    );
    return lines;
  }
  for (const m of data.metrics) {
    const delta =
      m.deltaPct === null
        ? "inf"
        : `${m.deltaPct >= 0 ? "+" : ""}${(m.deltaPct * 100).toFixed(1)}%`;
    const flag = m.regression ? " [REGRESSION]" : "";
    lines.push(
      `  [${m.os}] ${m.metric}: ${m.oldValue} (n=${m.oldN}) -> ${m.newValue} (n=${m.newN}) (${delta})${flag}`,
    );
  }
  if (data.regressions.length > 0) lines.push(`regressions flagged: ${data.regressions.length}`);
  if (data.omitted.lowN || data.omitted.unmatchedOs)
    lines.push(
      `omitted: ${data.omitted.lowN} below n=${data.minN}, ${data.omitted.unmatchedOs} unmatched OS`,
    );
  return lines;
};

const monthsInWindow = (window: StatsWindow): string[] => {
  const out: string[] = [];
  const start = new Date(window.sinceMs);
  let year = start.getUTCFullYear();
  let month = start.getUTCMonth();
  for (let idx = 0; idx < 24; idx += 1) {
    const startMs = Date.UTC(year, month, 1);
    if (startMs >= window.untilMs) break;
    out.push(`${String(year).padStart(4, "0")}-${String(month + 1).padStart(2, "0")}`);
    month += 1;
    if (month === 12) {
      month = 0;
      year += 1;
    }
  }
  return out;
};

/** `--audit`: no index.db sync; local ledger when present, else forge `workit/verdict` statuses. */
const runAudit = (io: Io, window: StatsWindow, requestedSource: AuditSource | null): number => {
  const clone = cloneResolver()(io.cwd);
  if (!clone)
    return emit(
      io,
      fail("invalid_input", `${io.cwd} is not inside a git clone: ${USAGE}`, {
        unblock: "run it from the repository to audit, or pass --cwd <checkout>",
      }),
    );
  const source: AuditSource = requestedSource ?? (clone.ledger ? "ledger" : "commit-statuses");
  const merged = statsDeps.merged(io, window);
  const audit =
    source === "ledger"
      ? computeAudit(scanAudit(clone.ledger, window), merged, window)
      : computeAuditFromStatuses(
          merged,
          "prs" in merged ? statsDeps.commitStatuses(io, merged.prs, window) : { bySha: new Map() },
        );
  const shown = {
    since: new Date(window.sinceMs).toISOString(),
    until: new Date(window.untilMs).toISOString(),
  };
  return emit(io, ok<AuditReport>({ repo: clone.repo, window: shown, audit }), formatAuditLines);
};

const runExport = (io: Io, parsed: ParsedExport): number => {
  const built = buildTelemetryPayload({ env: io.env, month: parsed.month });
  return emit(
    io,
    ok({
      path: built.path,
      month: built.month,
      bytes: built.bytes,
      byteLength: Buffer.byteLength(built.bytes, "utf8"),
      probeBurstsDropped: built.probeBurstsDropped,
      payload: built.payload,
    }),
    () => built.bytes.trimEnd(),
  );
};

const runSync = (io: Io, parsed: ParsedSync): number => {
  const result: TelemetrySyncResult = syncTelemetry({
    env: io.env,
    setup: parsed.setup,
    account: parsed.account,
    month: parsed.month,
    yes: parsed.yes,
    runner: forgeDeps.runner,
  });
  if (!result.ok)
    return emit(
      io,
      fail(result.code, result.error, {
        ...(result.unblock ? { unblock: result.unblock } : {}),
        ...(result.data ? { data: result.data } : {}),
      }),
    );
  if (!result.synced) {
    return emit(
      io,
      ok({ synced: false, reason: result.reason, detail: result.detail }),
      () => result.detail,
    );
  }
  return emit(
    io,
    ok({
      synced: true,
      destination: result.destination,
      path: result.path,
      month: result.month,
      bytes: result.bytes,
      rows: result.rows,
      schemaVersion: result.schemaVersion,
      probeBurstsDropped: result.probeBurstsDropped,
    }),
    () =>
      `synced ${result.path} (${result.bytes} bytes, ${result.rows} rows, schema v${result.schemaVersion}) to ${result.destination}`,
  );
};

/** Exclusive UTC YYYYMMDD after the last millisecond covered by `untilMs`. */
const exclusiveUntilDayInt = (untilMs: number): number =>
  utcDayInt(Math.floor((untilMs - 1) / DAY_MS) * DAY_MS + DAY_MS);

const runAll = (io: Io, parsed: ParsedShow): number => {
  const loaded = loadSyncedPayloads({
    env: io.env,
    runner: forgeDeps.runner,
    localMonths: parsed.explicitRange ? monthsInWindow(parsed.window) : undefined,
  });
  for (const warning of loaded.warnings) io.stderr(`workit: warning: ${warning}\n`);
  const filter: DayRangeFilter = parsed.explicitRange
    ? {
        sinceDayInt: utcDayInt(parsed.window.sinceMs),
        untilDayInt: exclusiveUntilDayInt(parsed.window.untilMs),
      }
    : {};
  const merged = mergeTelemetryPayloads(loaded.payloads, filter);
  const totalInvalid = loaded.invalidFiles + merged.invalidFiles;
  const data = { ...merged, invalidFiles: totalInvalid, destination: loaded.destination };
  return emit(
    io,
    { ...ok(data), ...(loaded.warnings.length ? { warnings: loaded.warnings } : {}) },
    humanMerged,
  );
};

const runCompare = (io: Io, parsed: ParsedShow, versions: [string, string]): number => {
  const loaded = loadSyncedPayloads({
    env: io.env,
    runner: forgeDeps.runner,
    localMonths: parsed.explicitRange ? monthsInWindow(parsed.window) : undefined,
  });
  for (const warning of loaded.warnings) io.stderr(`workit: warning: ${warning}\n`);
  const filter: DayRangeFilter = parsed.explicitRange
    ? {
        sinceDayInt: utcDayInt(parsed.window.sinceMs),
        untilDayInt: exclusiveUntilDayInt(parsed.window.untilMs),
      }
    : {};
  const comparison = compareTelemetryVersions(loaded.payloads, versions[0], versions[1], filter);
  const data = {
    ...comparison,
    invalidFiles: loaded.invalidFiles + comparison.invalidFiles,
  };
  return emit(
    io,
    { ...ok(data), ...(loaded.warnings.length ? { warnings: loaded.warnings } : {}) },
    humanCompare,
  );
};

export async function run(argv: string[], io: Io): Promise<number> {
  const started = Date.now();
  const parsed = parseArgs(argv, started);
  if ("bad" in parsed) return emit(io, fail("invalid_input", `${parsed.bad}: ${USAGE}`));
  if (parsed.mode === "export") return runExport(io, parsed);
  if (parsed.mode === "sync") return runSync(io, parsed);
  if (parsed.audit) return runAudit(io, parsed.window, parsed.source);
  if (parsed.all) return runAll(io, parsed);
  if (parsed.compare) return runCompare(io, parsed, parsed.compare);
  const { window } = parsed;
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
    const envelope = (data: Stats) => ({
      ...ok({ ...data, workit, elapsedMs: Date.now() - started }),
      ...(warnings.length ? { warnings } : {}),
    });
    const small = (data: Stats) => Buffer.byteLength(JSON.stringify(envelope(data))) < JSON_BYTES;
    return emit(io, envelope(io.json ? fitReviews(stats, small) : stats), human);
  } finally {
    store.close();
  }
}
