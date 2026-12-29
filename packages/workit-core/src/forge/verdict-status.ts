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
import type { CommitStatus, Forge } from "./types";

const CONTEXT = "workit/verdict";
const MAX_DESCRIPTION = 140;

/** Parsed facts from a `workit/verdict` commit status posted by `workit pr merge`. */
type ParsedVerdictStatus = {
  verdictId: string | null;
  kind: string | null;
  result: string | null;
  lane: string | null;
  freshness: "fresh" | "carried" | null;
  self: boolean;
  exempt: boolean;
  unverified: boolean;
  unreportedOk: boolean;
};

/**
 * Parse the newest `workit/verdict` commit status on a head commit. Returns
 * null when no passing `workit/verdict` status with a recognizable description
 * is present.
 */
export function parseVerdictStatus(statuses: readonly CommitStatus[]): ParsedVerdictStatus | null {
  const entry = statuses.find((status) => status.context === CONTEXT);
  if (!entry || entry.state !== "success" || !entry.description) return null;
  const tokens = entry.description.trim().split(/\s+/u);
  if (tokens[0] !== "verdict" || tokens.length < 3) return null;
  const verdictId = tokens[1] === "none" ? null : tokens[1];
  const parsed: ParsedVerdictStatus = {
    verdictId,
    kind: null,
    result: null,
    lane: null,
    freshness: null,
    self: false,
    exempt: false,
    unverified: false,
    unreportedOk: false,
  };
  for (const part of tokens.slice(2)) {
    if (part.startsWith("kind=")) parsed.kind = part.slice(5) || null;
    else if (part.startsWith("result=")) parsed.result = part.slice(7) || null;
    else if (part.startsWith("lane=")) parsed.lane = part.slice(5) || null;
    else if (part === "fresh" || part === "carried") parsed.freshness = part;
    else if (part === "self") parsed.self = true;
    else if (part === "exempt") parsed.exempt = true;
    else if (part === "unverified") parsed.unverified = true;
    else if (part === "unreported-ok") parsed.unreportedOk = true;
  }
  return parsed;
}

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
