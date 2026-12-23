import { expect, test } from "bun:test";
import {
  TASK_BRIEF_MAX_BYTES,
  boundTaskSummary,
} from "@/packages/workit-core/src/core/task-evaluation";
import type { TaskSummary } from "@/packages/workit-core/src/core/task-contract";

const id = "00000000-0000-4000-8000-000000000001";

const summary = (overrides: Partial<TaskSummary> = {}): TaskSummary => ({
  id,
  revision: id,
  workspaceRevision: id,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  runtime: null,
  objective: "ship it",
  status: "active",
  closure: null,
  progress: { summary: "going", nextAction: null, blockers: [] },
  ...overrides,
});

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

test("a small task keeps its text", () => {
  const brief = boundTaskSummary(summary());
  expect(brief).toMatchObject({
    objective: "ship it",
    progress: { summary: "going", nextAction: null, blockers: [] },
    truncated: false,
  });
});

test("any amount of text and blockers stays under the 4 KB bound", () => {
  const hostile = summary({
    objective: '"\\\n é'.repeat(2000),
    closure: {
      outcome: "stopped",
      at: "2026-01-01T00:00:00Z",
      summary: '"'.repeat(5000),
      decisionIds: [],
      evidenceIds: [],
    },
    progress: {
      summary: '"\n'.repeat(3000),
      nextAction: "é".repeat(3000),
      blockers: Array.from({ length: 200 }, () => ({
        reason: '"'.repeat(4000),
        dependentAction: "\n".repeat(4000),
        refs: [],
      })),
    },
  });
  const brief = boundTaskSummary(hostile);
  expect(bytes(brief)).toBeLessThan(TASK_BRIEF_MAX_BYTES);
  expect(brief.truncated).toBe(true);
  expect(JSON.parse(JSON.stringify(brief)).id).toBe(id);
});
