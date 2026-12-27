import { expect, test } from "bun:test";
import { summarizeRow, rowLabels, type ReadRow } from "@/packages/workit-core/src/ledger";

const row = (extra: Record<string, unknown>): ReadRow =>
  ({
    v: 1,
    id: "r1",
    at: "2030-01-02T00:00:00.000Z",
    type: "decision",
    actor: { host: "h", session: "s", agentId: null },
    branch: "feature/x",
    seq: 1,
    superseded: false,
    supersedeIgnored: false,
    what: "pick B",
    why: "reversible",
    ...extra,
  }) as unknown as ReadRow;

test("given a decider decision with views, when summarized, then it is labelled and shows each view", () => {
  const decider = row({ by: "decider", views: ["a: on", "b: off"] });
  expect(rowLabels(decider)).toContain("decider");
  expect(summarizeRow(decider).summary).toBe(
    "[decider] pick B (why: reversible; views: a: on | b: off)",
  );
  expect(rowLabels(row({}))).not.toContain("decider");
});
