import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeBlockers } from "@/packages/workit-core/src/core/policy/derive";
import {
  recordDecision,
  summarizeRow,
  rowLabels,
  type ReadRow,
} from "@/packages/workit-core/src/ledger";
import { legacyTask } from "./legacy-task";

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

test("given a 3.3.0 task with an open product choice, when a decider decides, then it stays open; the user's decision closes it", () => {
  const root = mkdtempSync(join(tmpdir(), "workit-decider-"));
  try {
    const { store, taskId } = legacyTask(root);
    const context = { cwd: root, actor: { host: "h", session: "s", agentId: null } };
    const open = () => {
      const task = store.readTask(taskId);
      if (!task.ok) throw new Error(task.error);
      return writeBlockers(task.data, root).length > 0;
    };
    expect(recordDecision(context, { what: "B", why: "reversible", by: "decider" }).ok).toBe(true);
    expect(open()).toBe(true);
    expect(recordDecision(context, { what: "B", why: "the user said so" }).ok).toBe(true);
    expect(open()).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("given a decider decision with views, when summarized, then it is labelled and shows each view", () => {
  const decider = row({ by: "decider", views: ["a: on", "b: off"] });
  expect(rowLabels(decider)).toContain("decider");
  expect(summarizeRow(decider).summary).toBe(
    "[decider] pick B (why: reversible; views: a: on | b: off)",
  );
  expect(rowLabels(row({}))).not.toContain("decider");
});
