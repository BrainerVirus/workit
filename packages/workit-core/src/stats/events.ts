// The `workit` part of `workit stats` (docs/specs/stats.md#workit-events):
// what Workit itself recorded in workit.db for the window: runs, refusals,
// hand-offs, hook denials and check cost. workit.db starts empty, so `since`
// names its first row: a window before it has n 0, not a zero rate.
import { DENY_HOSTS } from "../hooks/deny-spool";
import { REASON_IDS } from "../store/events/enums";
import { openEventsStore } from "../store/events/store";
import type { StatsWindow } from "./stats";

const DAY_MS = 86_400_000;
const TOP = 3;
/** CODE_IDS: 0 none, 2 ok. Any other code is a refusal or a failure. */
const NOT_REFUSED = "(0, 2)";

const round = (value: number, digits: number): number => {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
};

/** Nearest-rank percentile of a column over the window's check rows. */
const p95 = (values: readonly number[]): number | null => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted.length ? sorted[Math.max(0, Math.ceil(0.95 * sorted.length) - 1)] : null;
};

export type EventStats = {
  since: string | null;
  runs: number;
  refusalRate: number | null;
  handoffs: number;
  handoffsPerWeek: number | null;
  /** The top refusal reasons: name -> runs. */
  reasons: Record<string, number>;
  /** `hosts`: the top hosts by denials: name -> denials. */
  hookDenials: { total: number; hosts: Record<string, number> };
  checks: { n: number; p95Ms: number | null; cpuP95Ms: number | null; rssP95Kb: number | null };
};

/** The window's numbers from `<state>/workit.db`; null when it cannot be opened. */
export const eventStats = (env: NodeJS.ProcessEnv, window: StatsWindow): EventStats | null => {
  let store;
  try {
    store = openEventsStore({ env, busyTimeoutMs: 250 });
  } catch {
    return null;
  }
  try {
    const db = store.db;
    const range = { since: window.sinceMs, until: window.untilMs };
    const first = db.get("SELECT min(at) AS at FROM runs");
    const totals = db.get(
      `SELECT count(*) AS runs, coalesce(sum(code NOT IN ${NOT_REFUSED}), 0) AS refused,
         coalesce(sum(handoff), 0) AS handoffs
       FROM runs WHERE at >= $since AND at < $until`,
      range,
    );
    const runs = Number(totals?.runs ?? 0);
    const handoffs = Number(totals?.handoffs ?? 0);
    const days = (window.untilMs - window.sinceMs) / DAY_MS;
    const reasons = db
      .all(
        `SELECT reason, count(*) AS runs FROM runs
         WHERE at >= $since AND at < $until AND reason > 0
         GROUP BY reason ORDER BY runs DESC, reason LIMIT ${TOP}`,
        range,
      )
      .map((row): [string, number] => [
        REASON_IDS[Number(row.reason)] ?? "other",
        Number(row.runs),
      ]);
    const hosts = db
      .all(
        `SELECT host, count(*) AS denials FROM hook_denials
         WHERE at >= $since AND at < $until GROUP BY host ORDER BY denials DESC, host`,
        range,
      )
      .map((row): [string, number] => [
        DENY_HOSTS[Number(row.host)] ?? "other",
        Number(row.denials),
      ]);
    const checks = db.all(
      "SELECT duration_ms, cpu_ms, max_rss_kb FROM checks WHERE at >= $since AND at < $until",
      range,
    );
    const column = (name: string): number[] =>
      checks.flatMap((row) => (row[name] === null ? [] : [Number(row[name])]));
    return {
      since:
        first?.at === null || first?.at === undefined
          ? null
          : new Date(Number(first.at)).toISOString(),
      runs,
      refusalRate: runs > 0 ? round(Number(totals?.refused ?? 0) / runs, 3) : null,
      handoffs,
      handoffsPerWeek: runs > 0 && days > 0 ? round((handoffs * 7) / days, 2) : null,
      reasons: Object.fromEntries(reasons),
      hookDenials: {
        total: hosts.reduce((sum, [, denials]) => sum + denials, 0),
        hosts: Object.fromEntries(hosts.slice(0, TOP)),
      },
      checks: {
        n: checks.length,
        p95Ms: p95(column("duration_ms")),
        cpuP95Ms: p95(column("cpu_ms")),
        rssP95Kb: p95(column("max_rss_kb")),
      },
    };
  } catch {
    return null;
  } finally {
    store.close();
  }
};
