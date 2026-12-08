import { describe, expect, test } from "bun:test";
import {
  acceptedAt,
  ownMatch,
  type AcceptFacts,
  type Acceptance,
} from "@/packages/workit-core/src/accepted-at";

const NAMES = [
  "sameHead",
  "keysEqual",
  "exact",
  "restacked",
  "driftCarries",
  "failing",
  "trusted",
  "blocked",
  "stackCovers",
  "setCovers",
] as const;
type Plain = Record<(typeof NAMES)[number], boolean>;

/** Every combination of the ten facts, as plain booleans. */
const combinations = (): Plain[] =>
  Array.from(
    { length: 2 ** NAMES.length },
    (_, bits) =>
      Object.fromEntries(NAMES.map((name, index) => [name, Boolean(bits & (1 << index))])) as Plain,
  );

// The rule as the ledger states it, written apart from the implementation: a
// verdict's own code still holds when it judged this head, or its keys match
// and (it is a failure, or its files are exact), or a restack links it, or a
// drift carries it. That counts only for a trusted pass on an unblocked
// branch. Otherwise an unblocked branch takes a stack cover before a set
// cover, and anything else is refused with every reason that applies.
function expected(f: Plain): Acceptance {
  const keys = f.keysEqual && (f.exact || f.failing);
  const holds = f.sameHead || keys || f.restacked || f.driftCarries;
  if (holds && f.trusted && !f.failing && !f.blocked)
    return { route: f.sameHead ? "fresh" : "carried" };
  if (!f.blocked && f.stackCovers) return { route: "stack" };
  if (!f.blocked && f.setCovers) return { route: "set" };
  const reasons: string[] = [];
  if (!holds) reasons.push("stale");
  if (f.failing) reasons.push("failing");
  if (!f.trusted) reasons.push("untrusted");
  reasons.push(f.blocked ? "blocked" : "uncovered");
  return { reasons } as Acceptance;
}

describe("acceptedAt", () => {
  test("every one of the 1024 fact combinations names the expected route or refusal", () => {
    const rows = combinations();
    expect(rows).toHaveLength(1024);
    const mismatches = rows.filter(
      (facts) => !Bun.deepEquals(acceptedAt(facts), expected(facts), true),
    );
    expect(mismatches).toEqual([]);
  });

  test("every route and every refusal is reachable", () => {
    const seen = new Set<string>();
    for (const facts of combinations()) {
      const at = acceptedAt(facts);
      if ("route" in at) seen.add(at.route);
      else for (const reason of at.reasons) seen.add(reason);
    }
    expect([...seen].toSorted()).toEqual([
      "blocked",
      "carried",
      "failing",
      "fresh",
      "set",
      "stack",
      "stale",
      "uncovered",
      "untrusted",
    ]);
  });

  test("a thunk fact is read only when no earlier route decides", () => {
    const reads: string[] = [];
    const lazy = (name: string, value: boolean) => () => {
      reads.push(name);
      return value;
    };
    const facts = (over: Partial<AcceptFacts>): AcceptFacts => ({
      sameHead: lazy("sameHead", true),
      keysEqual: lazy("keysEqual", false),
      exact: lazy("exact", false),
      restacked: lazy("restacked", false),
      driftCarries: lazy("driftCarries", false),
      failing: false,
      trusted: true,
      blocked: false,
      stackCovers: lazy("stackCovers", true),
      setCovers: lazy("setCovers", true),
      ...over,
    });

    expect(acceptedAt(facts({}))).toEqual({ route: "fresh" });
    expect(reads).toEqual(["sameHead"]);

    reads.length = 0;
    expect(acceptedAt(facts({ trusted: false }))).toEqual({ route: "stack" });
    expect(reads).toEqual(["sameHead", "stackCovers"]);

    reads.length = 0;
    expect(acceptedAt(facts({ trusted: false, blocked: true }))).toEqual({
      reasons: ["untrusted", "blocked"],
    });
    expect(reads).toEqual(["sameHead"]);
  });
});

describe("ownMatch", () => {
  test("names how the verdict's own code holds, in route order", () => {
    const base = combinations()[0];
    expect(ownMatch({ ...base, sameHead: true, keysEqual: true, exact: true })).toBe("fresh");
    expect(ownMatch({ ...base, keysEqual: true, exact: true, restacked: true })).toBe("keys");
    expect(ownMatch({ ...base, keysEqual: true, failing: true })).toBe("keys");
    expect(ownMatch({ ...base, keysEqual: true, restacked: true })).toBe("restack");
    expect(ownMatch({ ...base, exact: true, driftCarries: true })).toBe("drift");
    expect(ownMatch({ ...base, keysEqual: true, exact: false })).toBeNull();
  });
});
