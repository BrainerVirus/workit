// What a lead can go on with (docs/specs/catch-up.md): the slices of its plans
// that nobody began, else its recorded next step. Facts of the plans and the
// ledger alone.
import { redactProse } from "../forge/redact";
import { lastStep, pieceRows, recentWork } from "../ledger-queries";
import { ledgerPath, passes, str, type StoredRow } from "../ledger";
import { quoted, type OpenAsk } from "../needs-you";
import { resolveStore } from "../store/paths";
import { cut } from "./needs-you";
import { readPlans } from "./standing";

const merged = (row: StoredRow): boolean =>
  row.observer === "workit_cli" &&
  (row.type === "pr.merged" ||
    (row.type === "pr.status" && row.state === "merged") ||
    (row.type === "delivery.verified" && row.expect === "merged"));

const LATER: ReadonlySet<string> = new Set(["commit.recorded", "pr.created", "pr.merged"]);
/** How old a recorded step is, once its session went on with something after it; else nothing. */
const agedNote = (cwd: string, session: string, { at }: StoredRow): string => {
  const file = ledgerPath(cwd);
  const now = Date.now();
  const read =
    file.ok &&
    recentWork(
      file.value,
      now,
      () => Date.parse(at),
      () => false,
    );
  const later =
    read &&
    read.ok &&
    read.value.rows.some(
      (row) => row.at > at && row.actor.session === session && LATER.has(row.type),
    );
  if (!later) return "";
  const minutes = Math.round((now - Date.parse(at)) / 60_000);
  return ` (recorded ${minutes < 120 ? `${minutes}m` : `${Math.round(minutes / 60)}h`} ago, and work went on since: is it still open?)`;
};

/** At most this many are named. */
const PIECES = 3;

/**
 * What the lead `session` can go on with, first to last: slices of its plans
 * that nobody began, whose dependencies landed (or, for a stacked one, passed a
 * review of another session) and that nothing parked blocks; else the recorded
 * next step, quoted.
 */
export const freePieces = (cwd: string, session: string, parked: readonly OpenAsk[]): string[] => {
  const store = resolveStore(cwd);
  if (store instanceof Error) return [];
  const blocked = new Set(parked.flatMap(({ piece }) => (piece ? [piece.toLowerCase()] : [])));
  const blocks = (...names: string[]) => names.some((name) => blocked.has(name.toLowerCase()));
  const plans = readPlans(store.dir).filter(({ leads }) => leads.includes(session));
  const read = pieceRows(cwd, new Set(plans.flatMap(({ branches }) => branches)));
  if (!read.ok) return [];
  const free = plans.flatMap(({ slices }) => {
    const rows = new Map(
      slices.map(({ id, branch, since }) => [
        id,
        read.value.filter((row) => row.branch === branch && row.at >= since),
      ]),
    );
    const done = (id: string, base: string): boolean => {
      const own = rows.get(id) ?? [];
      const review = own.findLast((row) => row.type === "verdict" && row.self !== true);
      return (
        own.some(merged) ||
        (slices.some((slice) => slice.id === id && slice.branch === base) &&
          review !== undefined &&
          passes(String(review.result)))
      );
    };
    return slices.flatMap(({ id, branch, base, dependsOn }) =>
      !rows.get(id)?.length && !blocks(id, branch) && dependsOn.every((dep) => done(dep, base))
        ? [id]
        : [],
    );
  });
  if (free.length) return free.slice(0, PIECES).map((id) => `slice ${cut(quoted(id), 60)}`);
  const step = lastStep(cwd, session);
  const next = step.ok ? step.value : null;
  return next && !blocks(next.branch ?? "")
    ? [
        `the recorded next step "${cut(quoted(redactProse(str(next.next) ?? "")), 120)}"${agedNote(cwd, session, next)}`,
      ]
    : [];
};
