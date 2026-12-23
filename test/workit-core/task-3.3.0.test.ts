// A task of 3.3.0 with policy, evidence and import records stays readable and
// whole: Workit 4 has no verb for them, and loses none of them on a write.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTaskCommand } from "@/packages/workit-cli/src/task";
import {
  TaskStore,
  WorkitCore,
  success,
  type OperationContext,
} from "@/packages/workit-core/src/core";
import { writeBlockers } from "@/packages/workit-core/src/core/policy/derive";
import { closeDeliveredTasks } from "@/packages/workit-core/src/core/task-delivery";
import { sessionCompactContext } from "@/packages/workit-core/src/hooks/context";
import { legacyTask } from "./legacy-task";
import { checkObservation } from "./task-fixtures";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const world = () => {
  const root = mkdtempSync(join(tmpdir(), "workit-330-"));
  roots.push(root);
  for (const args of [
    ["init", "-q", "-b", "feature/x"],
    ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"],
  ])
    spawnSync("git", args, { cwd: root, timeout: 10_000 });
  const { store, taskId, record } = legacyTask(root);
  const context: OperationContext = {
    root,
    caller: { host: "workit_cli", actor: "lead" },
    capabilities: [],
    constraints: [],
    now: () => new Date().toISOString(),
    nativeWorker: {
      verifyWorker: ({ expected, caller }) =>
        success(null, null, {
          kind: "host_observed",
          host: caller.host,
          session: expected.session,
          workerId: expected.workerId,
        }),
    },
  };
  return { root, store, taskId, record, context, core: new WorkitCore(store, context) };
};
const ok = <T>(result: { ok: true; data: T } | { ok: false; error: string }): T => {
  if (!result.ok) throw new Error(result.error);
  return result.data;
};

test("G a 3.3.0 task, W every kept family writes to it, T its judgments, policy, evidence, candidates, origin and links are all still there", () => {
  const { store, taskId, record, core } = world();
  ok(core.task({ action: "progress", taskId, summary: "resumed on 4.0" }));
  ok(core.task({ action: "pause", taskId, reason: "lunch" }));
  // The fixture's helper still runs; a task resumes with none running.
  for (const worker of ok(store.readTask(taskId)).workers)
    ok(core.worker({ action: "cancel", taskId, workerId: worker.id, reason: "over" }));
  // An imported task of 3.x resumed only after a policy judgment.
  ok(core.task({ action: "resume", taskId }));
  const finding = ok(core.finding({ action: "record", taskId, claim: "c", consequence: "q" }));
  ok(
    core.decision({
      action: "record",
      taskId,
      purpose: "design",
      response: "stated",
      presented: "A?",
      choice: "A",
    }),
  );
  ok(
    core.worker({
      action: "assign",
      taskId,
      role: "implementer",
      objective: "o",
      stoppingCondition: "s",
    }),
  );
  ok(core.observeCheck({ taskId, observation: checkObservation() }));

  const after = ok(new TaskStore(store.root).readTask(taskId));
  for (const key of ["judgments", "policy", "policyChanges", "origin"] as const)
    expect(after[key], key).toEqual(record[key] as never);
  expect(after.candidates.slice(0, record.candidates.length)).toEqual(record.candidates as never);
  expect(after.evidence.slice(0, -1)).toEqual(record.evidence as never);
  expect(after.findings.slice(0, -1)).toEqual(record.findings as never);
  expect(after.workers[0].data).toEqual({ ...record.workers[0].data, state: "stopped" } as never);
  expect(after.decisions.slice(0, -1)).toEqual(record.decisions as never);
  expect(after.findings.at(-1)?.id).toBe(finding.id);
});

test("G a 3.3.0 task, W it is listed, inspected, injected, swept and handed over, T each reads it", async () => {
  const { root, store, taskId, core, context } = world();
  expect(ok(core.task({ action: "list" }))).toHaveLength(1);
  for (const view of ["summary", "full"]) ok(core.task({ action: "inspect", taskId, view }));
  expect(sessionCompactContext(store, { host: "opencode", handle: "ses_lead" }, context)).toContain(
    "a 3.3.0 task",
  );
  expect(closeDeliveredTasks(store, "2026-12-23T00:00:00Z")).toBe(0);
  let out = "";
  const code = await runTaskCommand(["handoff", "--task", taskId, "--json"], {
    cwd: root,
    out: { write: (text) => void (out += text) },
    err: { write: () => {} },
  });
  expect(code).toBe(0);
  const { bundle } = JSON.parse(out).data;
  expect(bundle.task.judgments).toHaveLength(1);
  expect(bundle.task.candidates).toEqual([]);
  expect(JSON.stringify(bundle)).not.toContain("ses_worker");
});

test("G a 3.3.0 task judged to need a plan and a product choice, T only the choice still blocks a write: no verb is left to record a plan", () => {
  const { root, store, taskId } = world();
  expect(writeBlockers(ok(store.readTask(taskId)), root).map((item) => item.ruleId)).toEqual([
    "decision:product",
  ]);
});

test("G a 3.3.0 task with unmet requirements, W it is closed as verified, T only its open finding refuses it", () => {
  const { store, taskId, core } = world();
  const close = () => core.task({ action: "close", taskId, outcome: "verified", summary: "done" });
  // Its helper still runs in the fixture: the lead ends it first.
  for (const worker of ok(store.readTask(taskId)).workers)
    ok(core.worker({ action: "cancel", taskId, workerId: worker.id, reason: "over" }));
  expect(close()).toMatchObject({
    ok: false,
    error: "open findings must be resolved before closure",
  });
  const open = ok(store.readTask(taskId)).findings.find(
    (entry) => entry.data.disposition === "open",
  )!;
  ok(
    core.finding({
      action: "resolve",
      taskId,
      findingId: open.id,
      disposition: "deferred",
      reason: "next release",
    }),
  );
  expect(close()).toMatchObject({ ok: true, data: { status: "closed" } });
});
