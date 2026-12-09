// The `workit/verdict` commit status `pr merge` posts on the head the gate
// read, once the forge reports the PR merged (#1133). GitHub only: a forge
// without `setCommitStatus` (GitLab, whose status API adds an external
// pipeline job everyone on the project sees) gets no post. It lets an audit
// without this checkout's ledger (a CI runner) see which merged heads Workit
// gated, and how. It is attestation only: anyone with push rights can write
// a status, so the local ledger stays authoritative.
//
// The description is one line of space-separated tokens (at most 140
// characters, GitHub's cap):
//   verdict <id> kind=<kind> result=<result> lane=<lane> fresh|carried[ self][ unreported-ok]
//   verdict none lane=<lane> exempt[ unreported-ok]      (lane none: no verdict needed)
//   verdict none lane=<lane> unverified[ unreported-ok]  (--unverified bypass)
import type { ReadRow } from "../ledger";
import type { ReviewLane } from "../core/policy/lane";
import type { Forge } from "./types";

const CONTEXT = "workit/verdict";
const MAX_DESCRIPTION = 140;

/** What the merge result records about the status: posted, or why not (the merge stands). */
export type VerdictStatusOutcome = { context: string; description: string } & (
  | { posted: true }
  | { posted: false; error: string }
);

type VerdictStatusFacts = {
  /** The verdict row the gate accepted (the author's own under lane self); null without one. */
  verdict: ReadRow | null;
  lane: ReviewLane;
  /** The head the gate read and the forge merged. */
  head: string;
  unverified: boolean;
  unreportedOk: boolean;
};

const token = (value: unknown): string =>
  typeof value === "string" && value ? value.replaceAll(/\s+/gu, "-") : "unknown";

function verdictStatusDescription(facts: VerdictStatusFacts): string {
  const { verdict } = facts;
  const parts = verdict
    ? [
        `verdict ${token(String(verdict.id))}`,
        `kind=${token(verdict.kind)}`,
        `result=${token(verdict.result)}`,
        `lane=${facts.lane}`,
        // A stack, set or carried verdict judged another head than the merged one.
        verdict.head === facts.head ? "fresh" : "carried",
        ...(verdict.self === true ? ["self"] : []),
      ]
    : ["verdict none", `lane=${facts.lane}`, facts.unverified ? "unverified" : "exempt"];
  if (facts.unreportedOk) parts.push("unreported-ok");
  return parts.join(" ").slice(0, MAX_DESCRIPTION);
}

/**
 * Post the status; best effort: a refusal or a throw comes back as `error`,
 * never as a failure. Null when the forge posts no statuses (GitLab).
 */
export function postVerdictStatus(
  forge: Forge,
  facts: VerdictStatusFacts,
): VerdictStatusOutcome | null {
  if (!forge.setCommitStatus) return null;
  const description = verdictStatusDescription(facts);
  const base = { context: CONTEXT, description };
  try {
    const posted = forge.setCommitStatus(facts.head, {
      context: CONTEXT,
      state: "success",
      description,
    });
    return posted.ok ? { ...base, posted: true } : { ...base, posted: false, error: posted.error };
  } catch (error) {
    return {
      ...base,
      posted: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
