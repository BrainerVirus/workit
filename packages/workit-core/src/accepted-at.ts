// When a verdict is accepted at a branch's head (#1050): one pure relation over
// facts ledger.ts and verdict-cover.ts read (the IO stays there). A verdict's own
// code is fresh (sameHead) or carried: by its keys (keysEqual, D18) with exact
// blobs or a clean rebase (exact, #334, #468; a failure, which fails closed, by
// its keys alone), by observed restacks (restacked, S12) or by a drift of lane
// none or tests only (driftCarries). It is accepted when trusted (it passes with
// no trust or independence reason) and not blocked (a current independent
// failure or a tampered ledger); else a stack or a set verdict (#891) may cover
// the head. A fact may be a thunk, read only when no earlier route decides.
type Fact = boolean | (() => boolean);
const OWN = ["sameHead", "keysEqual", "exact", "restacked", "driftCarries", "failing"] as const;
export type OwnFacts = Readonly<Record<(typeof OWN)[number], Fact>>;
export type AcceptFacts = OwnFacts &
  Readonly<Record<"trusted" | "blocked" | "stackCovers" | "setCovers", Fact>>;
type Refusal = "stale" | "failing" | "untrusted" | "blocked" | "uncovered";
export type Acceptance = { route: "fresh" | "carried" | "stack" | "set" } | { reasons: Refusal[] };

/** The facts of no verdict: nothing of its own matches the head. */
export const NO_VERDICT = Object.fromEntries(OWN.map((fact) => [fact, false])) as OwnFacts;

const read = (fact: Fact): boolean => (typeof fact === "function" ? fact() : fact);

/** How the verdict's own code matches the head, or null when it is stale. */
export function ownMatch(facts: OwnFacts): "fresh" | "keys" | "restack" | "drift" | null {
  if (read(facts.sameHead)) return "fresh";
  if (read(facts.keysEqual) && (read(facts.failing) || read(facts.exact))) return "keys";
  if (read(facts.restacked)) return "restack";
  return read(facts.driftCarries) ? "drift" : null;
}

/** The route that accepts the branch at its head: its own verdict, else a stack, else a set. */
export function acceptedAt(facts: AcceptFacts): Acceptance {
  const own = ownMatch(facts);
  const failing = read(facts.failing);
  const trusted = read(facts.trusted);
  const blocked = read(facts.blocked);
  if (own && !failing && trusted && !blocked)
    return { route: own === "fresh" ? "fresh" : "carried" };
  if (!blocked && read(facts.stackCovers)) return { route: "stack" };
  if (!blocked && read(facts.setCovers)) return { route: "set" };
  const reasons: Refusal[] = own ? [] : ["stale"];
  if (failing) reasons.push("failing");
  if (!trusted) reasons.push("untrusted");
  reasons.push(blocked ? "blocked" : "uncovered");
  return { reasons };
}
