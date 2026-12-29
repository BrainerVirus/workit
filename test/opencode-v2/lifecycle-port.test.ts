import { expect, setSystemTime, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore, WorkitCore, failure } from "@/packages/workit-core/src/core";
import { parseAdvertisedOperation } from "@/packages/workit-core/src/core/operation-input";
import { scope, taskStartRequest } from "@/test/workit-core/task-fixtures";
import { planFanout } from "@/packages/workit-core/src/fanout";
import { stateDir } from "@/packages/workit-core/src/core/workit-paths.mjs";
import {
  DENY_HOSTS,
  DENY_SPOOL_DIR,
  denyRuleId,
} from "@/packages/workit-core/src/hooks/deny-spool";
import { createV2Lifecycle, type V2SessionInfo } from "@/packages/workit-opencode/src/v2/lifecycle";
import { useConfigHome } from "@/test/shared/grant-home";

const git = (cwd: string, args: string[]) => spawnSync("git", args, { cwd });

// A launch for the fixture's first worker (the reviewer): with several workers
// assigned, a launch binds the one its prompt is for (#640), never the oldest.
const REVIEWER = { agent: "workit-verifier", prompt: "Review it." };
// The one waiting worker, whatever its role, binds a Workit implementer launch.
const ANY = { agent: "workit-implementer", prompt: "Go on." };

const fixture = (taskActor = "coordinator", coordinator = "coordinator") => {
  const root = mkdtempSync(join(tmpdir(), "workit-v2-lifecycle-"));
  for (const args of [
    ["init", "-q", "-b", "feature/v2-lifecycle"],
    ["config", "user.email", "test@example.invalid"],
    ["config", "user.name", "Workit Test"],
  ])
    git(root, args);
  writeFileSync(join(root, "base.txt"), "base\n");
  git(root, ["add", "base.txt"]);
  git(root, ["commit", "-qm", "base"]);
  const store = new TaskStore(root);
  // A monotonic clock keeps worker ordering deterministic: a launch that fits
  // two copies of one brief takes the newest, and equal timestamps would make
  // that order depend on random ids.
  let tick = 0;
  const creator = new WorkitCore(store, {
    root,
    caller: { host: "opencode", actor: taskActor },
    capabilities: [],
    constraints: [],
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString(),
  });
  const started = creator.task(
    taskStartRequest({
      intent: { objective: "v2 lifecycle", scope: scope({ paths: ["."] }), authorityRefs: [] },
    }),
  );
  if (!started.ok) throw new Error(started.error);
  const task = store.readTask((started.data as { id: string }).id);
  const workspace = store.readWorkspace();
  if (!task.ok || !workspace.ok || !workspace.data) throw new Error("fixture missing");
  const core =
    taskActor === coordinator
      ? creator
      : new WorkitCore(store, {
          root,
          caller: { host: "opencode", actor: coordinator },
          capabilities: [],
          constraints: [],
          now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString(),
        });
  const assignWorker = (role: "reviewer" | "investigator") => {
    const current = store.readTask(task.data.id);
    const currentWorkspace = store.readWorkspace();
    if (!current.ok || !currentWorkspace.ok || !currentWorkspace.data)
      throw new Error("state missing");
    const assigned = core.worker({
      schemaVersion: 1,
      action: "assign",
      taskId: current.data.id,
      expectedRevision: current.data.revision,
      expectedWorkspaceRevision: currentWorkspace.data.revision,
      assignment: {
        role,
        objective: "review",
        scope: scope({ paths: ["review"] }),
        decisionIds: [],
        requirementIds: [],
        candidateId: null,
        stoppingCondition: "report",
      },
    });
    if (!assigned.ok) throw new Error(assigned.error);
  };
  assignWorker("reviewer");
  const sessions = new Map<string, V2SessionInfo>([
    [coordinator, { id: coordinator, directory: root }],
  ]);
  const lifecycle = createV2Lifecycle({
    root,
    getSession: async (sessionID) => sessions.get(sessionID) ?? null,
  });
  // Past the hold time after a start, in which session.created binds nothing.
  setSystemTime(new Date(Date.now() + 11 * 60_000));
  const worker = (index = 0) => {
    const current = store.readTask(task.data.id);
    if (!current.ok) throw new Error(current.error);
    return current.data.workers[index];
  };
  const revisions = () => {
    const current = store.readTask(task.data.id);
    const currentWorkspace = store.readWorkspace();
    if (!current.ok || !currentWorkspace.ok || !currentWorkspace.data)
      throw new Error("state missing");
    return {
      expectedRevision: current.data.revision,
      expectedWorkspaceRevision: currentWorkspace.data.revision,
    };
  };
  return {
    root,
    store,
    core,
    taskId: task.data.id,
    sessions,
    lifecycle,
    worker,
    assignWorker,
    revisions,
    cleanup: () => {
      setSystemTime();
      rmSync(root, { recursive: true, force: true });
    },
  };
};

const switchToNewTask = (value: ReturnType<typeof fixture>, branch: string) => {
  git(value.root, ["switch", "-q", "-c", branch]);
  const started = value.core.task(
    taskStartRequest({
      expectedWorkspaceRevision: value.revisions().expectedWorkspaceRevision,
      intent: { objective: "branch task", scope: scope({ paths: ["."] }), authorityRefs: [] },
    }),
  );
  if (!started.ok) throw new Error(started.error);
  return (started.data as { id: string }).id;
};

test("a launch after a branch switch rebinds the lone stale worker to the branch's task", async () => {
  const value = fixture();
  try {
    const staleId = value.worker().id;
    const branchTask = switchToNewTask(value, "feature/other");
    await value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: ANY,
    });
    const old = value.store.readTask(value.taskId);
    const next = value.store.readTask(branchTask);
    if (!old.ok || !next.ok) throw new Error("tasks missing");
    const oldWorker = old.data.workers.find((entry) => entry.id === staleId)!;
    expect(oldWorker.data.state).toBe("stopped");
    expect(next.data.progress.summary).toContain(`rebound from task ${value.taskId}`);
    expect(next.data.workers).toHaveLength(1);
    expect(next.data.workers[0].data.state).toBe("assigned");
    expect(next.data.workers[0].data.assignment.objective).toBe("review");
    expect(value.lifecycle.pendingLaunch("coordinator")).toBe(true);
  } finally {
    value.cleanup();
  }
});

test("an ambiguous branch switch is denied with the branch-scoped hint and rebinds nothing", async () => {
  const value = fixture();
  try {
    value.assignWorker("investigator");
    const branchTask = switchToNewTask(value, "feature/other");
    await expect(
      value.lifecycle.executeBefore({
        tool: "subagent",
        sessionID: "coordinator",
        id: "call_1",
        input: ANY,
      }),
    ).rejects.toThrow(/branch-scoped/);
    const old = value.store.readTask(value.taskId);
    const next = value.store.readTask(branchTask);
    if (!old.ok || !next.ok) throw new Error("tasks missing");
    expect(old.data.workers.map((entry) => entry.data.state)).toEqual(["assigned", "assigned"]);
    expect(next.data.workers).toHaveLength(0);
  } finally {
    value.cleanup();
  }
});

test("session.created never consumes an assigned worker without a matching subagent result", async () => {
  const value = fixture();
  try {
    await value.lifecycle.handleEvent({
      type: "session.created",
      data: {
        sessionID: "ses_child1",
        parentID: "coordinator",
        location: { directory: value.root },
      },
    });
    expect(value.worker().data.state).toBe("assigned");
    expect(value.worker().data.session).toBeNull();
  } finally {
    value.cleanup();
  }
});

test("a fresh managed launch correlates in memory, then binds the observed child", async () => {
  const value = fixture();
  try {
    await value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: { description: "child", prompt: `WORKER: ${value.worker().id}`, agent: "general" },
    });
    // The correlation is in memory only: no dispatching state is written.
    expect(value.worker().data).toMatchObject({ state: "assigned", session: null });
    expect(value.lifecycle.pendingLaunch("coordinator")).toBe(true);
    value.sessions.set("ses_child1", {
      id: "ses_child1",
      parentID: "coordinator",
      directory: value.root,
    });
    await value.lifecycle.executeAfter({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: REVIEWER,
      status: "completed",
      result: {
        metadata: { sessionID: "ses_child1" },
        content: [
          {
            type: "text",
            text: '<subagent sessionID="ses_child1" state="completed">ok</subagent>',
          },
        ],
      },
    });
    const worker = value.worker();
    expect(worker.data.session).toEqual({
      kind: "host",
      host: "opencode",
      handle: "ses_child1",
    });
    expect(worker.data.state).toBe("stopped");
    expect(worker.data.report).toEqual({
      outcome: "completed",
      summary: '<subagent sessionID="ses_child1" state="completed">ok</subagent>',
      evidenceIds: [],
      findingIds: [],
    });
    expect(value.lifecycle.pendingLaunch("coordinator")).toBe(false);
  } finally {
    value.cleanup();
  }
});

test("a normal launch looks its child up at most twice, whichever of its result and its creation comes first", async () => {
  for (const createdFirst of [true, false]) {
    const value = fixture();
    try {
      const child = { id: "ses_child1", parentID: "coordinator", directory: value.root };
      const call = { tool: "subagent", sessionID: "coordinator", id: "call_1", input: REVIEWER };
      await value.lifecycle.executeBefore(call);
      value.sessions.set(child.id, { ...child, running: true, busy: Date.now() });
      const looks = spyOn(value.sessions, "get");
      const created = () =>
        value.lifecycle.handleEvent({
          type: "session.created",
          data: {
            sessionID: child.id,
            parentID: child.parentID,
            agent: REVIEWER.agent,
            location: { directory: value.root },
          },
        });
      if (createdFirst) await created();
      await value.lifecycle.executeAfter({
        ...call,
        status: "completed",
        result: { metadata: { sessionID: child.id }, content: [] },
      });
      if (!createdFirst) await created();
      expect(value.worker().data.state).toBe("running");
      expect(looks.mock.calls.filter(([id]) => id === child.id).length).toBeLessThanOrEqual(2);
    } finally {
      value.cleanup();
    }
  }
});

test("a resumed V2 coordinator claims its own assigned worker on an older task", async () => {
  const value = fixture("creator", "coordinator");
  try {
    await value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: REVIEWER,
    });
    expect(value.worker().data.state).toBe("assigned");
    value.sessions.set("ses_child1", {
      id: "ses_child1",
      parentID: "coordinator",
      directory: value.root,
    });
    await value.lifecycle.executeAfter({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: REVIEWER,
      status: "completed",
      result: { metadata: { sessionID: "ses_child1" }, content: [] },
    });
    expect(value.worker().data.state).toBe("running");
    await expect(
      value.lifecycle.executeBefore({
        tool: "subagent",
        sessionID: "coordinator",
        id: "continue",
        input: { sessionID: "ses_child1" },
      }),
    ).resolves.toBeUndefined();

    const reloaded = createV2Lifecycle({
      root: value.root,
      getSession: async (sessionID) => value.sessions.get(sessionID) ?? null,
    });
    value.sessions.set("ses_child1", {
      id: "ses_child1",
      parentID: "other",
      directory: value.root,
    });
    await reloaded.handleEvent({
      type: "session.execution.succeeded",
      data: { sessionID: "ses_child1" },
    });
    expect(value.worker().data.state).toBe("running");
    value.sessions.set("ses_child1", {
      id: "ses_child1",
      parentID: "coordinator",
      directory: value.root,
    });
    await reloaded.handleEvent({
      type: "session.execution.succeeded",
      data: { sessionID: "ses_child1" },
    });
    expect(value.worker().data.state).toBe("stopped");
  } finally {
    value.cleanup();
  }
});

test("concurrent fresh launches never reserve the same worker twice", async () => {
  const value = fixture();
  try {
    const first = value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: ANY,
    });
    const second = value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_2",
      input: ANY,
    });
    await first;
    await expect(second).rejects.toThrow(/unsettled/);
    expect(value.worker().data.state).toBe("assigned");
  } finally {
    value.cleanup();
  }
});

test("session.created settles the exact live launch before the child runs", async () => {
  const value = fixture();
  try {
    await value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: REVIEWER,
    });
    await value.lifecycle.handleEvent({
      type: "session.created",
      data: {
        sessionID: "ses_child1",
        parentID: "coordinator",
        location: { directory: value.root },
      },
    });
    expect(value.worker().data).toMatchObject({
      state: "running",
      session: { handle: "ses_child1" },
    });
    expect(value.lifecycle.pendingLaunch("coordinator")).toBe(false);
  } finally {
    value.cleanup();
  }
});

test("a fresh managed launch with no assigned worker is denied before spawn", async () => {
  const value = fixture();
  try {
    const first = value.worker();
    const cancelled = value.core.worker({
      schemaVersion: 1,
      action: "cancel",
      taskId: value.taskId,
      ...value.revisions(),
      workerId: first.id,
      reason: "consume the only worker",
    });
    expect(cancelled.ok).toBe(true);
    await expect(
      value.lifecycle.executeBefore({
        tool: "subagent",
        sessionID: "coordinator",
        id: "call_1",
        input: ANY,
      }),
    ).rejects.toThrow(/no assigned Workit worker/);
  } finally {
    value.cleanup();
  }
});

const lateChild = (value: ReturnType<typeof fixture>) => {
  value.sessions.set("ses_child1", {
    id: "ses_child1",
    parentID: "coordinator",
    directory: value.root,
  });
  return value.lifecycle.handleEvent({
    type: "session.created",
    data: {
      sessionID: "ses_child1",
      parentID: "coordinator",
      location: { directory: value.root },
    },
  });
};

test("a result that names no child retains its launch until a late child is observed", async () => {
  const value = fixture();
  const launch = { tool: "subagent", sessionID: "coordinator", input: ANY };
  try {
    await value.lifecycle.executeBefore({ ...launch, id: "call_1" });
    await value.lifecycle.executeAfter({
      ...launch,
      id: "call_1",
      status: "completed",
      result: { content: "missing child metadata" },
    });
    expect(value.worker().data.state).toBe("assigned");
    expect(value.lifecycle.pendingLaunch("coordinator")).toBe(true);
    await expect(value.lifecycle.executeBefore({ ...launch, id: "call_2" })).rejects.toThrow(
      /unsettled launches hold every assigned worker.*workit_worker \{"action":"cancel"/,
    );
    await lateChild(value);
    expect(value.worker().data.state).toBe("running");
    expect(value.lifecycle.pendingLaunch("coordinator")).toBe(false);
  } finally {
    value.cleanup();
  }
});

test("a failed launch frees its worker at once; its late child binds only while nothing took the worker", async () => {
  for (const relaunched of [false, true]) {
    const value = fixture();
    const launch = { tool: "subagent", sessionID: "coordinator", input: ANY };
    try {
      await value.lifecycle.executeBefore({ ...launch, id: "call_1" });
      await value.lifecycle.executeAfter({
        ...launch,
        id: "call_1",
        status: "error",
        error: { message: "provider failure" },
      });
      expect(value.worker().data.state).toBe("assigned");
      expect(value.lifecycle.pendingLaunch("coordinator")).toBe(false);
      if (relaunched) await value.lifecycle.executeBefore({ ...launch, id: "call_2" });
      await lateChild(value);
      expect(value.worker().data.state).toBe(relaunched ? "assigned" : "running");
      expect(value.lifecycle.pendingLaunch("coordinator")).toBe(relaunched);
    } finally {
      value.cleanup();
    }
  }
});

test("a reported child is retried and settled from session evidence", async () => {
  const value = fixture();
  try {
    value.assignWorker("investigator");
    await value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: REVIEWER,
    });
    await value.lifecycle.executeAfter({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: REVIEWER,
      status: "completed",
      result: { metadata: { sessionID: "ses_child1" }, content: [] },
    });
    expect(value.lifecycle.pendingLaunch("coordinator")).toBe(true);

    value.sessions.set("ses_child1", {
      id: "ses_child1",
      parentID: "coordinator",
      directory: value.root,
      outcome: "succeeded",
    });
    await value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_2",
      input: REVIEWER,
    });
    expect(value.worker().data.state).toBe("stopped");
    expect(value.worker(1).data.state).toBe("assigned");
  } finally {
    value.cleanup();
  }
});

test("failed completion observation keeps its launch and report for retry", async () => {
  const value = fixture();
  try {
    value.assignWorker("investigator");
    await value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: REVIEWER,
    });
    value.sessions.set("ses_child1", {
      id: "ses_child1",
      parentID: "coordinator",
      directory: value.root,
    });
    const lookup = value.sessions.get.bind(value.sessions);
    let childReads = 0;
    value.sessions.get = (sessionID) => {
      if (sessionID === "ses_child1" && ++childReads === 2)
        return {
          id: sessionID,
          parentID: "other-coordinator",
          directory: value.root,
        };
      return lookup(sessionID);
    };
    await value.lifecycle.executeAfter({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: REVIEWER,
      status: "completed",
      result: {
        metadata: { sessionID: "ses_child1" },
        content: '<subagent sessionID="ses_child1" state="completed">done</subagent>',
      },
    });
    expect(value.worker().data.state).toBe("running");
    expect(value.lifecycle.pendingLaunch("coordinator")).toBe(true);

    value.sessions.get = lookup;
    await value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_2",
      input: REVIEWER,
    });
    expect(value.worker().data.state).toBe("stopped");
    expect(value.worker().data.report).toEqual({
      outcome: "completed",
      summary: '<subagent sessionID="ses_child1" state="completed">done</subagent>',
      evidenceIds: [],
      findingIds: [],
    });
    expect(value.worker(1).data.state).toBe("assigned");
  } finally {
    value.cleanup();
  }
});

test("explicit failed session outcome overrides a completed result marker", async () => {
  const value = fixture();
  try {
    await value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: REVIEWER,
    });
    value.sessions.set("ses_child1", {
      id: "ses_child1",
      parentID: "coordinator",
      directory: value.root,
      outcome: "failed",
    });
    await value.lifecycle.executeAfter({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: REVIEWER,
      status: "completed",
      result: {
        metadata: { sessionID: "ses_child1" },
        content: '<subagent sessionID="ses_child1" state="completed">done</subagent>',
      },
    });
    expect(value.worker().data.state).toBe("stopped");
    expect(value.worker().data.report).toBeNull();
    expect(value.lifecycle.pendingLaunch("coordinator")).toBe(false);
  } finally {
    value.cleanup();
  }
});

test("a direct child in another workspace is not bound to the task", async () => {
  const value = fixture();
  try {
    await value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: REVIEWER,
    });
    value.sessions.set("ses_other_checkout", {
      id: "ses_other_checkout",
      parentID: "coordinator",
      directory: join(value.root, "other-checkout"),
    });
    await value.lifecycle.executeAfter({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: REVIEWER,
      status: "completed",
      result: { metadata: { sessionID: "ses_other_checkout" }, content: [] },
    });
    expect(value.worker().data.state).toBe("assigned");
    expect(value.lifecycle.pendingLaunch("coordinator")).toBe(true);
    expect(value.lifecycle.directChildren.has("ses_other_checkout")).toBe(false);
  } finally {
    value.cleanup();
  }
});

test("a lead-settled stop clears an ambiguous dispatch before the next launch", async () => {
  const value = fixture();
  try {
    value.assignWorker("investigator");
    await value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: REVIEWER,
    });
    await value.lifecycle.executeAfter({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: REVIEWER,
      status: "error",
      error: { message: "provider failure" },
    });
    const stopped = value.core.worker({
      schemaVersion: 1,
      action: "cancel",
      taskId: value.taskId,
      ...value.revisions(),
      workerId: value.worker().id,
      reason: "confirmed that no child session remains",
    });
    expect(stopped.ok).toBe(true);
    await value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_2",
      input: ANY,
    });
    expect(value.worker(1).data.state).toBe("assigned");
    expect(value.lifecycle.pendingLaunch("coordinator")).toBe(true);
  } finally {
    value.cleanup();
  }
});

test("continuation requires an existing running worker binding", async () => {
  const value = fixture();
  try {
    value.sessions.set("ses_child1", {
      id: "ses_child1",
      parentID: "coordinator",
      directory: value.root,
    });
    await expect(
      value.lifecycle.executeBefore({
        tool: "subagent",
        sessionID: "coordinator",
        id: "call_1",
        input: { sessionID: "ses_child1", prompt: "continue" },
      }),
    ).rejects.toThrow(/running Workit worker/);

    await expect(
      value.lifecycle.executeBefore({
        tool: "subagent",
        sessionID: "coordinator",
        id: "call_2",
        input: { sessionID: "ses_unknown" },
      }),
    ).rejects.toThrow(/continuation sessionID/);
  } finally {
    value.cleanup();
  }
});

const reportedChild = async (value: ReturnType<typeof fixture>) => {
  value.assignWorker("investigator");
  const launch = { tool: "subagent", sessionID: "coordinator", id: "call_1", input: REVIEWER };
  await value.lifecycle.executeBefore(launch);
  await value.lifecycle.executeAfter({
    ...launch,
    status: "completed",
    result: { metadata: { sessionID: "ses_child1" }, content: [] },
  });
  value.sessions.set("ses_child1", {
    id: "ses_child1",
    parentID: "coordinator",
    directory: value.root,
    outcome: "succeeded",
  });
  await value.lifecycle.executeBefore({ ...launch, id: "call_2" });
  expect(value.worker().data.state).toBe("stopped");
};

const continueChild = (value: ReturnType<typeof fixture>) =>
  value.lifecycle.executeBefore({
    tool: "subagent",
    sessionID: "coordinator",
    id: "call_3",
    input: { sessionID: "ses_child1" },
  });

test("continuing a reported clean worker is refused with the exact resume-brief command", async () => {
  const value = fixture();
  try {
    const planned = planFanout(value.root, {
      raw: {
        name: "w",
        trunk: "main",
        slices: [
          {
            id: "slice-a",
            branch: "feature/v2-lifecycle",
            tier: "mundane",
            reason: "parallel",
            scope: ["a.ts"],
            goal: "g",
            acceptance: ["Given a, When b, Then c"],
            verify: ["workit check test"],
            forbidden: ["none"],
          },
        ],
      },
      name: null,
      trunk: null,
      actor: { host: "opencode", session: "coordinator", agentId: null },
    });
    expect(planned).toMatchObject({ ok: true });
    await reportedChild(value);
    const spoolDir = join(stateDir(process.env), DENY_SPOOL_DIR);
    const spooled = () =>
      existsSync(spoolDir)
        ? readdirSync(spoolDir)
            .filter((name) => !name.startsWith(".") && name.endsWith(".jsonl"))
            .toSorted()
            .flatMap((name) =>
              readFileSync(join(spoolDir, name), "utf8").split("\n").filter(Boolean),
            )
        : [];
    const before = spooled().length;
    await expect(continueChild(value)).rejects.toThrow(
      /delegation_lineage_denied: .*holds no live state.*: workit fanout brief slice-a --name w --mode resume$/,
    );
    // The refused launch is spooled as one OpenCode delegation-lineage denial.
    const added = spooled().slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]?.split(" ").slice(1).map(Number)).toEqual([
      (DENY_HOSTS as readonly string[]).indexOf("opencode"),
      denyRuleId("delegation_lineage_denied: x"),
    ]);
  } finally {
    value.cleanup();
  }
});

test("an unexpected exception in the launch veto fails the launch but spools nothing; a deliberate refusal spools one line", async () => {
  const value = fixture();
  try {
    const spoolDir = join(stateDir(process.env), DENY_SPOOL_DIR);
    const spooled = () =>
      existsSync(spoolDir)
        ? readdirSync(spoolDir)
            .filter((name) => !name.startsWith(".") && name.endsWith(".jsonl"))
            .toSorted()
            .flatMap((name) =>
              readFileSync(join(spoolDir, name), "utf8").split("\n").filter(Boolean),
            )
        : [];
    const before = spooled().length;
    // #1061: an internal failure (here the tool input itself throws) is no Workit denial.
    const broken = {
      get sessionID(): string {
        throw new TypeError("internal: input unreadable");
      },
    };
    await expect(
      value.lifecycle.executeBefore({
        tool: "subagent",
        sessionID: "coordinator",
        id: "call_broken",
        input: broken,
      }),
    ).rejects.toThrow("internal: input unreadable");
    expect(spooled().slice(before)).toEqual([]);

    await expect(
      value.lifecycle.executeBefore({
        tool: "subagent",
        sessionID: "coordinator",
        id: "call_refused",
        input: { sessionID: "ses_missing" },
      }),
    ).rejects.toThrow(/^delegation_lineage_denied: a continuation sessionID must name an existing/);
    const added = spooled().slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]?.split(" ").slice(1).map(Number)).toEqual([
      (DENY_HOSTS as readonly string[]).indexOf("opencode"),
      denyRuleId("delegation_lineage_denied: x"),
    ]);
  } finally {
    value.cleanup();
  }
});

const planSlice = (value: ReturnType<typeof fixture>, branch: string) =>
  planFanout(value.root, {
    raw: {
      name: "w",
      trunk: "main",
      slices: [
        {
          id: "slice-a",
          branch,
          tier: "mundane",
          reason: "parallel",
          scope: ["a.ts"],
          goal: "g",
          acceptance: ["Given a, When b, Then c"],
          verify: ["workit check test"],
          forbidden: ["none"],
        },
      ],
    },
    name: null,
    trunk: null,
    actor: { host: "opencode", session: "coordinator", agentId: null },
  });

test("a refused continuation of a judge with no fanout plan says to launch a new judge, never a slice brief (#1150)", async () => {
  const value = fixture();
  try {
    await reportedChild(value);
    await expect(continueChild(value)).rejects.toThrow(
      /holds no live state.*; for another round, launch a new workit-verifier \(or workit-reviewer\) subagent without a sessionID/,
    );
  } finally {
    value.cleanup();
  }
});

test("the resume brief finds a slice by its -try<n> attempt branch and nothing looser", async () => {
  const value = fixture();
  try {
    expect(planSlice(value, "feature/x")).toMatchObject({ ok: true });
    await reportedChild(value);
    const cases: [string, string | null][] = [
      ["feature/x-try2", "slice-a"],
      ["feature/x-tryx", null],
      ["feature/x-try", null],
      ["feature/x-other", null],
    ];
    for (const [index, [branch, expected]] of cases.entries()) {
      const directory = join(value.root, `wt-${index}`);
      git(value.root, ["worktree", "add", "-q", "-b", branch, directory]);
      value.sessions.set("ses_child1", {
        id: "ses_child1",
        parentID: "coordinator",
        directory,
        outcome: "succeeded",
      });
      await expect(continueChild(value)).rejects.toThrow(
        expected
          ? new RegExp(
              `holds no live state.*: workit fanout brief ${expected} --name w --mode resume$`,
            )
          : /holds no live state.*; for another round, launch a new workit-verifier/,
      );
    }
  } finally {
    value.cleanup();
  }
});

test("continuing a reported worker whose worktree no longer exists is refused as holding no live state", async () => {
  const value = fixture();
  try {
    await reportedChild(value);
    value.sessions.set("ses_child1", {
      id: "ses_child1",
      parentID: "coordinator",
      directory: join(value.root, "removed-worktree"),
      outcome: "succeeded",
    });
    await expect(continueChild(value)).rejects.toThrow(/already reported and holds no live state/);
  } finally {
    value.cleanup();
  }
});

test("continuing a reported worker that holds uncommitted changes is allowed", async () => {
  const value = fixture();
  try {
    await reportedChild(value);
    writeFileSync(join(value.root, "wip.txt"), "unfinished\n");
    await continueChild(value);
  } finally {
    value.cleanup();
  }
});

test("continuing a worker whose process is still running is allowed", async () => {
  const value = fixture();
  try {
    value.sessions.set("ses_child1", {
      id: "ses_child1",
      parentID: "coordinator",
      directory: value.root,
    });
    value.assignWorker("investigator");
    const launch = { tool: "subagent", sessionID: "coordinator", id: "call_1", input: REVIEWER };
    await value.lifecycle.executeBefore(launch);
    await value.lifecycle.executeAfter({
      ...launch,
      status: "completed",
      result: { metadata: { sessionID: "ses_child1" }, content: [] },
    });
    await value.lifecycle.handleEvent({
      type: "session.execution.started",
      data: { sessionID: "ses_child1" },
    });
    expect(value.worker().data.state).toBe("running");
    await continueChild(value);
  } finally {
    value.cleanup();
  }
});

test("nested launches are denied and unmanaged native use stays untouched", async () => {
  const value = fixture();
  try {
    value.sessions.set("ses_child1", {
      id: "ses_child1",
      parentID: "coordinator",
      directory: value.root,
    });
    await expect(
      value.lifecycle.executeBefore({
        tool: "subagent",
        sessionID: "ses_child1",
        id: "call_1",
        input: REVIEWER,
      }),
    ).rejects.toThrow(/delegation_lineage_denied: .*launched directly by the coordinator/);

    value.sessions.set("ses_other", { id: "ses_other", directory: value.root });
    await value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "ses_other",
      id: "call_2",
      input: REVIEWER,
    });
    await value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "ses_other",
      id: "call_3",
      input: REVIEWER,
    });
    expect(value.lifecycle.pendingLaunch("ses_other")).toBe(false);
  } finally {
    value.cleanup();
  }
});

test("execution.succeeded and sparse deletion stop bound children", async () => {
  const value = fixture();
  try {
    value.sessions.set("ses_child1", {
      id: "ses_child1",
      parentID: "coordinator",
      directory: value.root,
    });
    await value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: REVIEWER,
    });
    await value.lifecycle.executeAfter({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: REVIEWER,
      status: "completed",
      result: { metadata: { sessionID: "ses_child1" }, content: [] },
    });
    expect(value.worker().data.state).toBe("running");
    value.sessions.delete("ses_child1");
    await value.lifecycle.handleEvent({
      type: "session.deleted",
      data: { sessionID: "ses_child1" },
      location: { directory: value.root },
    });
    expect(value.worker().data.state).toBe("stopped");
    expect(value.worker().data.session).toEqual({
      kind: "host",
      host: "opencode",
      handle: "ses_child1",
    });
  } finally {
    value.cleanup();
  }
});

/** The fixture's worker bound to its running child `ses_child1`. */
const runningChild = async (value: ReturnType<typeof fixture>) => {
  const call = { tool: "subagent", sessionID: "coordinator", id: "call_1", input: REVIEWER };
  await value.lifecycle.executeBefore(call);
  value.sessions.set("ses_child1", {
    id: "ses_child1",
    parentID: "coordinator",
    directory: value.root,
  });
  const result = { metadata: { sessionID: "ses_child1" }, content: [] };
  await value.lifecycle.executeAfter({ ...call, status: "completed", result });
  expect(value.worker().data.state).toBe("running");
};

test("Given a worker that ends while another write bumps the revisions, Then its row is stopped", async () => {
  const value = fixture();
  try {
    await runningChild(value);
    const lookup = value.sessions.get.bind(value.sessions);
    // Assigning another worker writes the task and the workspace.
    value.sessions.get = (sessionID) => {
      if (sessionID === "ses_child1") value.assignWorker("investigator");
      return lookup(sessionID);
    };
    await value.lifecycle.handleEvent({
      type: "session.execution.succeeded",
      data: { sessionID: "ses_child1" },
    });
    expect(value.worker().data.state).toBe("stopped");
  } finally {
    value.cleanup();
  }
});

test("Given another process that writes between the read and the write of a worker's end, Then its row is stopped", async () => {
  const value = fixture();
  try {
    await runningChild(value);
    const write = TaskStore.prototype.mutateTask;
    const spy = spyOn(TaskStore.prototype, "mutateTask");
    spy.mockImplementationOnce(function (this: TaskStore, ...input) {
      spy.mockRestore();
      value.assignWorker("investigator");
      return write.apply(this, input);
    });
    await value.lifecycle.handleEvent({
      type: "session.execution.succeeded",
      data: { sessionID: "ses_child1" },
    });
    expect(value.worker().data.state).toBe("stopped");
  } finally {
    value.cleanup();
  }
});

const END = { type: "session.execution.succeeded", data: { sessionID: "ses_child1" } };
const DELETED = { type: "session.deleted", data: { sessionID: "ses_child1" } };
const LEAD_END = { type: "session.execution.failed", data: { sessionID: "coordinator" } };
for (const [name, end, next] of [
  ["its session's next event", END, { ...END, type: "session.updated" }],
  ["another session's run end", END, LEAD_END],
  ["another session's run end, for a deleted session", DELETED, LEAD_END],
] as const)
  for (const cause of ["store", "host"])
    test.skipIf(cause === "host" && end === DELETED)(
      `Given a worker's end that the ${cause} does not take for a moment, When ${name} comes, Then the end is written`,
      async () => {
        const value = fixture();
        try {
          await runningChild(value);
          const lookup = value.sessions.get.bind(value.sessions);
          const spy = spyOn(TaskStore.prototype, "mutateTask");
          if (cause === "store") spy.mockReturnValue(failure("busy", "locked"));
          else value.sessions.get = () => undefined;
          await value.lifecycle.handleEvent(end);
          // Still not taken: it stays owed.
          await value.lifecycle.handleEvent(next);
          spy.mockRestore();
          expect(value.worker().data.state).toBe("running");
          value.sessions.get = lookup;
          if (end === DELETED) value.sessions.delete("ses_child1");
          await value.lifecycle.handleEvent(next);
          expect(value.worker().data.state).toBe("stopped");
        } finally {
          value.cleanup();
        }
      },
    );

test("Given a worker's end that could not be written, When its session runs again, Then the old end does not stop the new run", async () => {
  const value = fixture();
  try {
    await runningChild(value);
    const spy = spyOn(TaskStore.prototype, "mutateTask");
    spy.mockReturnValue(failure("busy", "locked"));
    await value.lifecycle.handleEvent(END);
    spy.mockRestore();
    await value.lifecycle.handleEvent({ ...END, type: "session.execution.started" });
    await value.lifecycle.handleEvent(LEAD_END);
    expect(value.worker().data.state).toBe("running");
  } finally {
    value.cleanup();
  }
});

test("execution.started and terminal execution events map to running and stopped", async () => {
  const value = fixture();
  try {
    value.sessions.set("ses_child1", {
      id: "ses_child1",
      parentID: "coordinator",
      directory: value.root,
    });
    await value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: REVIEWER,
    });
    await value.lifecycle.executeAfter({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: REVIEWER,
      status: "completed",
      result: { metadata: { sessionID: "ses_child1" }, content: [] },
    });
    await value.lifecycle.handleEvent({
      type: "session.execution.started",
      data: { sessionID: "ses_child1" },
    });
    expect(value.worker().data.state).toBe("running");
    await value.lifecycle.handleEvent({
      type: "session.execution.succeeded",
      data: { sessionID: "ses_child1" },
    });
    expect(value.worker().data.state).toBe("stopped");
  } finally {
    value.cleanup();
  }
});

test("a second worker launches while the first launch is still open (#640)", async () => {
  const value = fixture();
  try {
    value.assignWorker("investigator");
    await value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_1",
      input: REVIEWER,
    });
    await value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_2",
      input: ANY,
    });
    // Both workers are reserved: a third launch has none left.
    await expect(
      value.lifecycle.executeBefore({
        tool: "subagent",
        sessionID: "coordinator",
        id: "call_3",
        input: ANY,
      }),
    ).rejects.toThrow(/unsettled/);
    for (const [call, child] of [
      ["call_2", "ses_child2"],
      ["call_1", "ses_child1"],
    ]) {
      value.sessions.set(child, { id: child, parentID: "coordinator", directory: value.root });
      await value.lifecycle.executeAfter({
        tool: "subagent",
        sessionID: "coordinator",
        id: call,
        input: {},
        status: "completed",
        result: { metadata: { sessionID: child } },
      });
    }
    expect(value.worker(0).data.session).toMatchObject({ handle: "ses_child1" });
    expect(value.worker(1).data.session).toMatchObject({ handle: "ses_child2" });
  } finally {
    value.cleanup();
  }
});

// #1150: each OpenCode refusal around worker launches names a way forward
// that works when run as printed.
const cancelFixtureWorker = (value: ReturnType<typeof fixture>) => {
  const cancelled = value.core.worker({
    schemaVersion: 1,
    action: "cancel",
    taskId: value.taskId,
    workerId: value.worker().id,
    reason: "not needed",
    ...value.revisions(),
  });
  if (!cancelled.ok) throw new Error(cancelled.error);
};

test("G no worker assigned on the branch's task, W the lead launches workit-verifier, T the judge launches without an assignment and continues as a native child (#1150)", async () => {
  const value = fixture();
  try {
    cancelFixtureWorker(value);
    const launch = {
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_v",
      input: { agent: "workit-verifier", description: "verify PR 6", prompt: "Verify PR #6." },
    };
    await value.lifecycle.executeBefore(launch);
    value.sessions.set("ses_judge", {
      id: "ses_judge",
      parentID: "coordinator",
      directory: value.root,
      outcome: "succeeded",
    });
    await value.lifecycle.executeAfter({
      ...launch,
      status: "completed",
      result: { metadata: { sessionID: "ses_judge" }, content: [] },
    });
    await value.lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_v2",
      input: { sessionID: "ses_judge", agent: "workit-verifier" },
    });
  } finally {
    value.cleanup();
  }
});

test("G no worker assigned, W the lead launches a slice worker, T the refusal names a workit_worker assign call that works as printed, and the launch then binds", async () => {
  const value = fixture();
  try {
    cancelFixtureWorker(value);
    const launch = {
      tool: "subagent",
      sessionID: "coordinator",
      id: "call_i",
      input: { agent: "workit-implementer", description: "fix the parser", prompt: "Fix it." },
    };
    const refusal = await value.lifecycle.executeBefore(launch).then(
      () => "",
      (error: Error) => error.message,
    );
    const call = /workit_worker (\{.*?\})/u.exec(refusal)?.[1];
    expect(call, refusal).toBeDefined();
    const args = JSON.parse(call!) as Record<string, unknown>;
    expect(args).toMatchObject({
      action: "assign",
      role: "implementer",
      objective: "fix the parser",
    });
    const parsed = parseAdvertisedOperation("worker", args, "opencode");
    expect(parsed.ok).toBe(true);
    const assigned = value.core.worker(parsed.ok ? parsed.data : null);
    expect(assigned.ok, assigned.ok ? "" : assigned.error).toBe(true);
    await value.lifecycle.executeBefore(launch);
  } finally {
    value.cleanup();
  }
});

test("G a subagent session, W delegation.maxDepth is opted out to 1 and it launches an explore child, T the refusal says a worker cannot delegate and names its own tools instead (#1141)", async () => {
  const home = useConfigHome("workit-lifecycle-port-d1-");
  const value = fixture();
  try {
    writeFileSync(
      join(home.configDir, "config.json"),
      JSON.stringify({ delegation: { maxDepth: 1 } }),
    );
    value.sessions.set("ses_worker", {
      id: "ses_worker",
      parentID: "coordinator",
      directory: value.root,
    });
    await expect(
      value.lifecycle.executeBefore({
        tool: "subagent",
        sessionID: "ses_worker",
        id: "call_e",
        input: { agent: "explore", prompt: "find the parser" },
      }),
    ).rejects.toThrow(
      /delegation_lineage_denied: .*this session is itself a subagent.*#1141.*your own read, grep and glob tools/,
    );
  } finally {
    value.cleanup();
    home.restore();
  }
});
