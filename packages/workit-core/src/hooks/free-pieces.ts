// What a lead can go on with (docs/specs/catch-up.md): the slices of its plans
// that nobody began, else its recorded next step. Facts of the plans and the
// ledger alone.
import { redactProse } from "../forge/redact";
import { lastStep, pieceRows } from "../ledger-queries";
import { passes, str, type StoredRow } from "../ledger";
import { quoted, type OpenAsk } from "../needs-you";
import { resolveStore } from "../store/paths";
import { cut } from "./needs-you";
import { readPlans } from "./standing";

const merged = (row: StoredRow): boolean =>
  row.observer === "workit_cli" &&
  (row.type === "pr.merged" ||
    (row.type === "pr.status" && row.state === "merged") ||
    (row.type === "delivery.verified" && row.expect === "merged"));

/** At most this many are named. */
const PIECES = 3;

/** Whether something parked blocks one of these names. */
const blocker = (parked: readonly OpenAsk[]) => {
  const blocked = new Set(parked.flatMap(({ piece }) => (piece ? [piece.toLowerCase()] : [])));
  return (...names: string[]): boolean => names.some((name) => blocked.has(name.toLowerCase()));
};

/**
 * Slices of the plans of the lead `session` that nobody began, whose dependencies
 * landed (or, for a stacked one, passed a review of another session) and that
 * nothing parked blocks.
 */
export const freeSlices = (cwd: string, session: string, parked: readonly OpenAsk[]): string[] => {
  const store = resolveStore(cwd);
  if (store instanceof Error) return [];
  const blocks = blocker(parked);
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
  return free.slice(0, PIECES).map((id) => `slice ${cut(quoted(id), 60)}`);
};

/** What the lead `session` can go on with, first to last: its free slices, else the recorded next step, quoted. */
export const freePieces = (cwd: string, session: string, parked: readonly OpenAsk[]): string[] => {
  const slices = freeSlices(cwd, session, parked);
  if (slices.length) return slices;
  const step = lastStep(cwd, session);
  const next = step.ok ? step.value : null;
  return next && !blocker(parked)(next.branch ?? "")
    ? [`the recorded next step "${cut(quoted(redactProse(str(next.next) ?? "")), 120)}"`]
    : [];
};
