import { describe, expect, test } from "bun:test";
import { readiness, type ReadinessInput } from "@/packages/workit-core/src/forge/readiness";

// #1050: the empty, still-registering or all-skipped set read ready five
// times. Every input combination is checked against the rule as written in
// the issue, not as the reducer orders its branches.

const HEAD = "abc1234def";
const heads = {
  same: { headPolled: "abc1234", headNow: HEAD },
  moved: { headPolled: "abc1234", headNow: "fff9999aaa" },
  unpolled: { headPolled: null, headNow: HEAD },
} as const;

type Row = ReadinessInput & { label: string; moved: boolean };

const rows: Row[] = [];
for (const failing of [false, true])
  for (const pending of [false, true])
    for (const passing of [false, true])
      for (const missingRequired of [false, true])
        for (const ci of [true, false, null])
          for (const [headCase, head] of Object.entries(heads))
            for (const grace of [false, true])
              for (const unreported of ["wait", "allow"] as const)
                for (const forgeSettling of [false, true])
                  rows.push({
                    label: JSON.stringify({
                      failing,
                      pending,
                      passing,
                      missingRequired,
                      ci,
                      headCase,
                      grace,
                      unreported,
                      forgeSettling,
                    }),
                    moved: headCase === "moved",
                    reported: { failing, pending, passing },
                    missingRequired,
                    ci,
                    ...head,
                    grace,
                    policy: { unreported },
                    forgeSettling,
                  });

/** The rule: what each row must read, by state and (when ready) reason. */
function expected(row: Row): { state: string; reason?: string } {
  // A head the forge is still settling (merge queue, mergeability unknown) is
  // never ready, whatever the checks say; the ci wait path alone sets it.
  const base = expectedChecks(row);
  return row.forgeSettling && base.state === "ready"
    ? { state: "waiting", reason: "forge_settling" }
    : base;
}

function expectedChecks(row: Row): { state: string; reason?: string } {
  const { failing, pending, passing } = row.reported;
  if (row.moved) return { state: "waiting" };
  if (failing) return { state: "failed" };
  if (pending) return { state: "waiting" };
  if (passing && !row.missingRequired) return { state: "ready", reason: "passing" };
  const settled = !row.grace;
  if (settled && !passing && !row.missingRequired && row.ci === false)
    return { state: "ready", reason: "no_ci" };
  if (settled && row.ci !== false && row.policy.unreported === "allow")
    return { state: "ready", reason: "unreported_override" };
  return { state: "waiting" };
}

describe("readiness: every input combination", () => {
  test("Given every combination, When the reducer reads it, Then each row matches the rule", () => {
    expect(rows).toHaveLength(1152);
    const mismatches = rows.flatMap((row) => {
      const got = readiness(row);
      const want = expected(row);
      const same =
        got.state === want.state &&
        (want.reason === undefined || got.reason === want.reason) &&
        (got.state !== "ready" || got.head === HEAD);
      return same ? [] : [`${row.label}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`];
    });
    expect(mismatches).toEqual([]);
  });

  test("Given the wait policy, When the table is read, Then only a passing set or no CI past the grace is ready", () => {
    const ready = rows.filter(
      (row) => row.policy.unreported === "wait" && readiness(row).state === "ready",
    );
    // passing: 2 unmoved head cases x 3 ci x 2 grace; no_ci: 2 head cases, settled.
    expect(ready).toHaveLength(14);
    for (const row of ready) {
      expect(row.reported.failing || row.reported.pending || row.missingRequired).toBe(false);
      expect(row.moved).toBe(false);
    }
  });

  test("Given an empty or skipped-only set, When CI runs or is unknown, Then it waits at any age under the wait policy", () => {
    for (const ci of [true, null])
      for (const grace of [true, false])
        expect(
          readiness({
            reported: { failing: false, pending: false, passing: false },
            missingRequired: false,
            ci,
            headPolled: null,
            headNow: HEAD,
            grace,
            policy: { unreported: "wait" },
          }),
        ).toEqual({
          state: "waiting",
          reason: grace ? "no_checks_yet" : "checks_not_registered",
        });
  });

  test("Given no CI inside the grace, When read, Then it still waits: the grace never ends green", () => {
    expect(
      readiness({
        reported: { failing: false, pending: false, passing: false },
        missingRequired: false,
        ci: false,
        headPolled: null,
        headNow: HEAD,
        grace: true,
        policy: { unreported: "wait" },
      }),
    ).toEqual({ state: "waiting", reason: "no_checks_yet" });
  });
});
