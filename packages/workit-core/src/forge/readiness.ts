// Whether CI for a head is ready, waiting or failed (#1050): the one pure
// rule every `workit ci wait` path (PR and --branch) asks. Ready needs a
// passing set, or a forge that says no CI runs past the grace; an empty,
// still-registering or all-skipped set is never a pass.

export type ReadinessInput = {
  /** What reported on the head; a skipped-only set reports nothing. */
  reported: { failing: boolean; pending: boolean; passing: boolean };
  /** A check the head needs has not reported yet. */
  missingRequired: boolean;
  /** CI runs on the head (true), none does (false), or unknown (null). */
  ci: boolean | null;
  /** The head the wait is for; null takes whatever the forge reports. */
  headPolled: string | null;
  /** The head the forge reported the checks on; null when it did not say. */
  headNow: string | null;
  /** Still inside NO_CHECKS_GRACE_MS: an empty set may yet register. */
  grace: boolean;
  /** `allow`: past the grace, a set that never reported reads ready. */
  policy: { unreported: "wait" | "allow" };
  /** CI is done but the forge still decides (merge queue, mergeability computing): a ready head waits (ci wait). */
  forgeSettling?: boolean;
};

export type Readiness =
  | {
      state: "ready";
      head: string | null;
      reason: "passing" | "no_ci" | "unreported_override";
    }
  | { state: "failed"; reason: "checks_failing" }
  | {
      state: "waiting";
      reason:
        | "head_mismatch"
        | "checks_pending"
        | "checks_not_registered"
        | "no_checks_yet"
        | "forge_settling";
    };

/** A ready verdict that names the head it read: the only head a forge merge sends. */
export type ReadyHead = Extract<Readiness, { state: "ready" }> & { head: string };

export function readiness(input: ReadinessInput): Readiness {
  const verdict = ciReadiness(input);
  return verdict.state === "ready" && input.forgeSettling === true
    ? { state: "waiting", reason: "forge_settling" }
    : verdict;
}

function ciReadiness(input: ReadinessInput): Readiness {
  const { reported, missingRequired, ci, headPolled, headNow, grace } = input;
  if (headPolled && headNow && !headNow.startsWith(headPolled))
    return { state: "waiting", reason: "head_mismatch" };
  const head = headNow ?? headPolled;
  // Fail-fast: a failing check ends the wait while others still run.
  if (reported.failing) return { state: "failed", reason: "checks_failing" };
  if (reported.pending) return { state: "waiting", reason: "checks_pending" };
  if (reported.passing && !missingRequired) return { state: "ready", head, reason: "passing" };
  // Nothing reported and nothing required: only a forge that says no CI runs makes it ready.
  const empty = !reported.passing && !missingRequired;
  if (!grace && empty && ci === false) return { state: "ready", head, reason: "no_ci" };
  if (!grace && ci !== false && input.policy.unreported === "allow")
    return { state: "ready", head, reason: "unreported_override" };
  // A required check still to report is pending; an empty set is still to register.
  if (!empty) return { state: "waiting", reason: "checks_pending" };
  return { state: "waiting", reason: grace ? "no_checks_yet" : "checks_not_registered" };
}
