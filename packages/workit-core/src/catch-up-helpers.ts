// The helpers whose run failed and that nobody took up since
// (docs/specs/catch-up.md). hooks/helper-failed.ts writes the rows.
import { str, type StoredRow } from "./ledger";

export const HELPER_FAILED = "helper.failed";
/** Its `helpers` are the failed ones that it takes up. */
export const HELPER_TAKEN_UP = "helper.taken_up";
/**
 * A helper with no branch never lands, and a lead may do its work without a new
 * one: nothing would ever end such a failure. Three days last over a weekend.
 */
export const HELPER_FAILED_MS = 3 * 24 * 60 * 60_000;

/** The newest failure of each helper, oldest first. */
export const failedHelpers = (rows: readonly StoredRow[], now: number): StoredRow[] => {
  const open = new Map<string, StoredRow>();
  for (const row of rows) {
    const helper = row.type === HELPER_FAILED && str(row.helper);
    if (helper) {
      open.delete(helper);
      open.set(helper, row);
    } else if (row.type === HELPER_TAKEN_UP && Array.isArray(row.helpers))
      for (const each of row.helpers) open.delete(String(each));
  }
  return [...open.values()].filter((row) => now - Date.parse(row.at) <= HELPER_FAILED_MS);
};
