// #1205 slice 2: an OpenCode launch reads its brief's BINDING: line, persists
// the binding on the worker it starts, and the Workit tools resolve the child
// from that persisted binding, so a restarted plugin still knows it. A judge
// launched without an assignment gets a reviewer binding on the lead's task.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { TaskStore, WorkitCore, type TaskRecord } from "@/packages/workit-core/src/core";
import { mintBinding, repoIdentity } from "@/packages/workit-core/src/core/lineage";
import { bindingLine } from "@/packages/workit-core/src/core/worker-binding";
import { createWorkitTools } from "@/packages/workit-opencode/src/tools/workit";
import definition from "@/packages/workit-opencode/src/v2/plugin";
import { scope, taskStartRequest } from "../workit-core/task-fixtures";

type Registered = {
  name: string;
  execute: (input: unknown, context: { sessionID: string }) => Promise<{ content?: string }>;
};
type Sessions = Record<string, { parentID?: string; directory?: string }>;

const repository = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "workit-v2-binding-"));
  const run = (args: string[]) =>
    spawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  run(["init", "-q", "-b", "feature/binding"]);
  run(["config", "user.email", "test@example.invalid"]);
  run(["config", "user.name", "Workit Test"]);
  writeFileSync(path.join(root, "base.txt"), "base\n");
  run(["add", "base.txt"]);
  run(["commit", "-qm", "base"]);
  return root;
};

/** One plugin process: the OpenCode V2 context it touches, over a shared session table. */
const plugin = async (root: string, sessions: Sessions) => {
  const registered: Registered[] = [];
  const toolHooks = new Map<string, (event: any) => Promise<void>>();
  const noop = async () => ({ dispose: async () => {} });
  const editor = { list: () => [], add: () => {}, get: () => undefined, update: () => {} };
  const ctx = {
    location: { directory: root },
    session: {
      get: async ({ sessionID }: { sessionID: string }) =>
        sessions[sessionID]
          ? {
              id: sessionID,
              ...(sessions[sessionID].parentID ? { parentID: sessions[sessionID].parentID } : {}),
              location: { directory: sessions[sessionID].directory ?? root },
            }
          : null,
      hook: noop,
      context: async () => [],
      synthetic: async () => {},
    },
    skill: {
      list: async () => ({ data: [] }),
      transform: async (fn: (value: unknown) => void) => fn({ ...editor, remove: () => {} }),
    },
    command: {
      list: async () => ({ data: [] }),
      transform: async (fn: (value: unknown) => void) => fn({ add: () => {} }),
    },
    permission: { hook: noop },
    tool: {
      transform: async (fn: (value: unknown) => void) => {
        fn({ add: (tool: Registered) => registered.push(tool) });
        return { dispose: async () => {} };
      },
      hook: async (name: string, fn: (event: any) => Promise<void>) => {
        toolHooks.set(name, fn);
      },
    },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            while (!signal.aborted) await Bun.sleep(5);
            return { done: true, value: undefined };
          },
        }),
      }),
    },
  };
  const teardown = await definition.setup(ctx as never);
  const call = async (name: string, input: unknown, sessionID: string) => {
    const tool = registered.find((entry) => entry.name === name)!;
    return JSON.parse((await tool.execute(input, { sessionID })).content ?? "null");
  };
  /** The lead's `subagent` call, refused (the thrown text) or let through (null). */
  const launch = async (id: string, input: Record<string, unknown>): Promise<string | null> => {
    try {
      await toolHooks.get("execute.before")!({
        tool: "subagent",
        sessionID: "ses_lead",
        id,
        input,
      });
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  /** The call's result: OpenCode made child `child` of the lead. */
  const started = async (id: string, input: Record<string, unknown>, child: string) => {
    sessions[child] = { parentID: "ses_lead" };
    await toolHooks.get("execute.after")!({
      tool: "subagent",
      sessionID: "ses_lead",
      id,
      input,
      status: "completed",
      result: { metadata: { sessionID: child }, content: "" },
    });
  };
  return {
    call,
    launch,
    started,
    cleanup: () => {
      if (typeof teardown === "function") void teardown();
    },
  };
};

const fixture = async (sessions: Sessions = {}) => {
  const root = repository();
  const table: Sessions = { ses_lead: {}, ...sessions };
  const store = new TaskStore(root);
  const lead = new WorkitCore(store, {
    root,
    caller: { host: "opencode", actor: "ses_lead" },
    capabilities: [],
    constraints: [],
    now: () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  });
  const started = lead.task(
    taskStartRequest({
      intent: { objective: "fan out", scope: scope({ paths: ["."] }), authorityRefs: [] },
    }),
  );
  if (!started.ok) throw new Error(started.error);
  const taskId = (started.data as { id: string }).id;
  const assign = (slice: string): string => {
    const assigned = lead.worker({
      schemaVersion: 1,
      action: "assign",
      taskId,
      assignment: {
        role: "implementer",
        objective: `${slice}: build its part of the change`,
        scope: scope({ paths: ["."] }),
        decisionIds: [],
        requirementIds: [],
        candidateId: null,
        stoppingCondition: "report",
      },
    });
    if (!assigned.ok) throw new Error(assigned.error);
    return assigned.data.id;
  };
  const location = store.location();
  if (!location.ok) throw new Error(location.error);
  const repo = repoIdentity(location.data);
  /** A generated brief's text: its BINDING: line names the slice, the task and this repository. */
  const brief = (slice: string, overrides: { repo?: string; taskKey?: string | null } = {}) => {
    const minted = mintBinding({
      workerId: slice,
      taskKey: overrides.taskKey === undefined ? taskId : overrides.taskKey,
      repo: overrides.repo ?? repo,
      role: "implementer",
      lead: "ses_lead",
    });
    if (!minted.ok) throw new Error(minted.error);
    return `MODE: new\n${bindingLine(minted.data)}\nGOAL: build its part of the change\nTIER: standard`;
  };
  const task = (): TaskRecord => {
    const read = store.readTask(taskId);
    if (!read.ok) throw new Error(read.error);
    return read.data;
  };
  const worker = (id: string) => task().workers.find((entry) => entry.id === id);
  const host = await plugin(root, table);
  return {
    root,
    table,
    taskId,
    repo,
    assign,
    brief,
    task,
    worker,
    host,
    restart: () => plugin(root, table),
    cleanup: () => {
      host.cleanup();
      rmSync(root, { recursive: true, force: true });
    },
  };
};

const report = (summary: string, evidenceIds: string[] = []) => ({
  action: "report",
  outcome: "completed",
  summary,
  evidenceIds,
  findingIds: [],
});

/** A judge's review evidence: its review session is its `<lead>:<child>` identity. */
const review = (claim: string, reviewSession = "ses_lead:ses_judge") => ({
  action: "record",
  kind: "review",
  claim,
  result: "passed",
  summary: claim,
  reviewSession,
});

test("Given 10 parallel launches whose prompts are generated briefs with BINDING: lines, When they launch, Then each binds its own worker with no recovery_required", async () => {
  const value = await fixture();
  try {
    const slices = Array.from({ length: 10 }, (_, index) => `slice-${index}`);
    const ids = slices.map((slice) => value.assign(slice));
    const inputs = slices.map((slice, index) => ({
      description: `worker ${index}`,
      prompt: value.brief(slice),
      agent: "general",
    }));
    // Without the line the same prompts fit every worker equally.
    const bare = await value.host.launch("call_bare", {
      ...inputs[0],
      prompt: "GOAL: build",
      agent: "workit-implementer",
    });
    expect(bare).toContain("recovery_required");
    // Reverse order: a launch never takes the oldest assignment.
    const refusals = await Promise.all(
      inputs.map((input, index) => value.host.launch(`call_${index}`, input)).toReversed(),
    );
    expect(refusals).toEqual(Array.from({ length: 10 }, () => null));
    await Promise.all(
      inputs.map((input, index) => value.host.started(`call_${index}`, input, `ses_w${index}`)),
    );
    ids.forEach((id, index) => {
      expect(value.worker(id)?.data).toMatchObject({
        state: "running",
        session: { handle: `ses_w${index}` },
        binding: {
          workerId: id,
          taskKey: value.taskId,
          repo: value.repo,
          role: "implementer",
          lead: "ses_lead",
        },
      });
    });
  } finally {
    value.cleanup();
  }
});

test("Given an assigned worker, When its launch is refused for an unknown TIER, Then the corrected launch still binds it", async () => {
  const value = await fixture();
  try {
    const id = value.assign("docs");
    const input = (tier: string) => ({
      description: "docs",
      prompt: value
        .brief("docs")
        .replace(/^TIER:.*$/mu, "")
        .concat(`\n${tier}`),
      agent: "workit-implementer",
    });
    expect(await value.host.launch("call_bad", input("TIER: urgent"))).toContain("is not a tier");
    expect(await value.host.launch("call_docs", input("TIER: standard"))).toBeNull();
    await value.host.started("call_docs", input("TIER: standard"), "ses_docs");
    expect(value.worker(id)?.data).toMatchObject({ state: "running" });
  } finally {
    value.cleanup();
  }
});

test("Given a launched child, When the plugin is rebuilt with no in-memory lineage, Then the child still resolves to its worker from the persisted binding and reports", async () => {
  const value = await fixture();
  try {
    const id = value.assign("docs");
    const input = { description: "docs", prompt: value.brief("docs"), agent: "general" };
    expect(await value.host.launch("call_docs", input)).toBeNull();
    await value.host.started("call_docs", input, "ses_docs");
    const restarted = await value.restart();
    try {
      const reported = await restarted.call("workit_worker", report("docs done"), "ses_docs");
      expect(reported).toMatchObject({ ok: true, data: { id } });
      expect(value.worker(id)?.data.report).toMatchObject({ summary: "docs done" });
    } finally {
      restarted.cleanup();
    }
  } finally {
    value.cleanup();
  }
});

test("Given a launched child, When the shared Workit tools run with an empty direct-children map, Then they resolve its worker from the persisted binding", async () => {
  const value = await fixture();
  try {
    const id = value.assign("docs");
    const input = { description: "docs", prompt: value.brief("docs"), agent: "general" };
    expect(await value.host.launch("call_docs", input)).toBeNull();
    await value.host.started("call_docs", input, "ses_docs");
    const tools = createWorkitTools({
      directChildren: new Map(),
      client: {
        session: {
          get: async ({ path: { id: sessionID } }) => ({
            data: { id: sessionID, ...value.table[sessionID], directory: value.root },
          }),
        },
      },
    });
    const reported = JSON.parse(
      await tools.workit_worker.execute(report("docs done"), {
        directory: value.root,
        sessionID: "ses_docs",
      }),
    );
    expect(reported).toMatchObject({ ok: true, data: { id } });
  } finally {
    value.cleanup();
  }
});

test("Given a judge launched without an assignment, When it records review evidence and reports, Then both are recorded on the lead's task under its own worker; a lifecycle call is refused", async () => {
  const value = await fixture();
  try {
    value.assign("docs");
    const input = {
      description: "verify",
      prompt: "verify the docs slice",
      agent: "workit-verifier",
    };
    expect(await value.host.launch("call_judge", input)).toBeNull();
    await value.host.started("call_judge", input, "ses_judge");
    const judgeRow = value
      .task()
      .workers.find(
        (entry) =>
          entry.data.session?.kind === "host" && entry.data.session.handle === "ses_lead:ses_judge",
      );
    expect(judgeRow?.data).toMatchObject({
      state: "stopped",
      report: null,
      binding: { role: "reviewer", taskKey: value.taskId, lead: "ses_lead" },
    });
    // A restarted plugin still knows the judge: the lead may continue it.
    const restarted = await value.restart();
    try {
      expect(await restarted.launch("call_again", { ...input, sessionID: "ses_judge" })).toBeNull();
      const evidence = await restarted.call(
        "workit_evidence",
        review("the docs match"),
        "ses_judge",
      );
      expect(evidence).toMatchObject({
        ok: true,
        data: { provenance: { session: { handle: "ses_lead:ses_judge" }, workerId: null } },
      });
      const reported = await restarted.call(
        "workit_worker",
        report("verified", [evidence.data.id]),
        "ses_judge",
      );
      expect(reported).toMatchObject({ ok: true, data: { id: judgeRow!.id } });
      expect(value.worker(judgeRow!.id)?.data.report).toMatchObject({
        summary: "verified",
        evidenceIds: [evidence.data.id],
      });
      const closed = await restarted.call(
        "workit_task",
        { action: "close", outcome: "stopped", summary: "no" },
        "ses_judge",
      );
      expect(closed).toMatchObject({ ok: false, code: "permission_denied" });
      expect(value.task().status).toBe("active");
    } finally {
      restarted.cleanup();
    }
  } finally {
    value.cleanup();
  }
});

test("Given a BINDING: line from another repository or naming an unassigned worker, When it launches, Then it is refused with the retry that passes", async () => {
  const value = await fixture();
  try {
    value.assign("docs");
    const foreign = await value.host.launch("call_foreign", {
      description: "docs",
      prompt: value.brief("docs", { repo: "0123456789abcdef" }),
      agent: "general",
    });
    expect(foreign).toContain(
      "delegation_lineage_denied: this launch's BINDING: line is for repository 0123456789abcdef",
    );
    expect(foreign).toContain("`workit fanout brief docs --name <plan>`");
    const stale = await value.host.launch("call_stale", {
      description: "docs",
      prompt: value.brief("docs", { taskKey: "00000000-0000-4000-8000-000000000000" }),
      agent: "general",
    });
    expect(stale).toContain(`but the current branch's task is ${value.taskId}`);

    const input = {
      description: "ghost",
      prompt: value.brief("ghost"),
      agent: "workit-implementer",
    };
    const unassigned = await value.host.launch("call_ghost", input);
    expect(unassigned).toContain("BINDING: line names worker ghost");
    // The refusal's own assign call, run as printed, lets the same launch through.
    const printed = /workit_worker (\{.*?\}), then launch again|workit_worker (\{.*\})$/u.exec(
      unassigned ?? "",
    );
    const assign = JSON.parse(printed?.[1] ?? printed?.[2] ?? "null");
    expect(assign).toMatchObject({ action: "assign", taskId: value.taskId });
    expect((await value.host.call("workit_worker", assign, "ses_lead")).ok).toBe(true);
    expect(await value.host.launch("call_ghost", input)).toBeNull();
  } finally {
    value.cleanup();
  }
});

test("Given a grandchild or a child of a foreign lead, When it calls a Workit tool as a worker, Then it is refused", async () => {
  const elsewhere = mkdtempSync(path.join(os.tmpdir(), "workit-v2-binding-elsewhere-"));
  const value = await fixture({
    ses_foreign_lead: { directory: elsewhere },
    ses_foreign_child: { parentID: "ses_foreign_lead" },
  });
  try {
    value.assign("docs");
    const input = { description: "docs", prompt: value.brief("docs"), agent: "general" };
    expect(await value.host.launch("call_docs", input)).toBeNull();
    await value.host.started("call_docs", input, "ses_docs");
    value.table.ses_grandchild = { parentID: "ses_docs" };
    for (const session of ["ses_grandchild", "ses_foreign_child"]) {
      const refused = await value.host.call("workit_worker", report("not mine"), session);
      expect(refused, session).toMatchObject({ ok: false, code: "permission_denied" });
      expect(refused.error, session).toContain("no validated Workit worker");
    }
  } finally {
    value.cleanup();
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("Given a BINDING: line whose worker is already launching, When the same brief launches again, Then the refusal says to wait or cancel, never to assign", async () => {
  const value = await fixture();
  try {
    const id = value.assign("docs");
    // Another free worker: the duplicate launch is not just "every worker is launching".
    value.assign("src");
    const input = { description: "docs", prompt: value.brief("docs"), agent: "general" };
    expect(await value.host.launch("call_first", input)).toBeNull();
    const again = await value.host.launch("call_again", { ...input, description: "docs again" });
    expect(again).toContain(`worker ${id} is already being launched by another subagent call`);
    expect(again).toContain(`"action":"cancel","workerId":"${id}"`);
    expect(again).not.toContain('"action":"assign"');
  } finally {
    value.cleanup();
  }
});

test("Given a prompt with a BINDING: line and a WORKER: line naming another worker, When it launches, Then the BINDING: line wins", async () => {
  const value = await fixture();
  try {
    const [docs, src] = ["docs", "src"].map((slice) => value.assign(slice));
    const input = {
      description: "docs",
      prompt: `WORKER: ${src}\n${value.brief("docs")}`,
      agent: "general",
    };
    expect(await value.host.launch("call_docs", input)).toBeNull();
    await value.host.started("call_docs", input, "ses_docs");
    expect(value.worker(docs)?.data).toMatchObject({
      state: "running",
      binding: { workerId: docs },
    });
    expect(value.worker(src)?.data.state).toBe("assigned");
  } finally {
    value.cleanup();
  }
});

test("Given a prompt with only a hand-written WORKER: <id> line, When it launches, Then it binds as on main, and the started worker gets a binding too", async () => {
  const value = await fixture();
  try {
    const ids = ["docs", "src"].map((slice) => value.assign(slice));
    const input = {
      description: "src",
      prompt: `WORKER: ${ids[1]}\nGOAL: build`,
      agent: "general",
    };
    expect(await value.host.launch("call_src", input)).toBeNull();
    await value.host.started("call_src", input, "ses_src");
    expect(value.worker(ids[1])?.data).toMatchObject({
      state: "running",
      session: { handle: "ses_src" },
      binding: { workerId: ids[1], taskKey: value.taskId, repo: value.repo, lead: "ses_lead" },
    });
    expect(value.worker(ids[0])?.data.state).toBe("assigned");
    // So its report may leave out the worker id (main refused that as invalid_input).
    const reported = await value.host.call("workit_worker", report("src done"), "ses_src");
    expect(reported).toMatchObject({ ok: true, data: { id: ids[1] } });
  } finally {
    value.cleanup();
  }
});

test("Given a launch, a worker report and a judge verdict, Then the ledger ties the worker's evidence and report to one worker id, and the verdict to the judge's", async () => {
  const value = await fixture();
  try {
    const id = value.assign("docs");
    const input = { description: "docs", prompt: value.brief("docs"), agent: "general" };
    expect(await value.host.launch("call_docs", input)).toBeNull();
    await value.host.started("call_docs", input, "ses_docs");
    const finding = await value.host.call(
      "workit_finding",
      { action: "record", claim: "an edge case is open", consequence: "a crash", scope: scope() },
      "ses_docs",
    );
    expect(finding).toMatchObject({ ok: true, data: { provenance: { workerId: id } } });
    const reported = await value.host.call(
      "workit_worker",
      { ...report("docs done"), findingIds: [finding.data.id] },
      "ses_docs",
    );
    expect(reported).toMatchObject({ ok: true, data: { id } });

    const judge = { description: "verify", prompt: "verify docs", agent: "workit-verifier" };
    expect(await value.host.launch("call_judge", judge)).toBeNull();
    await value.host.started("call_judge", judge, "ses_judge");
    const verdict = await value.host.call("workit_evidence", review("docs verified"), "ses_judge");
    expect(verdict.ok).toBe(true);
    const judged = await value.host.call(
      "workit_worker",
      report("verified", [verdict.data.id]),
      "ses_judge",
    );
    expect(judged.ok).toBe(true);

    const task = value.task();
    const worker = task.workers.find((entry) => entry.id === id)!;
    expect(worker.data.report).toMatchObject({
      summary: "docs done",
      findingIds: [finding.data.id],
    });
    expect(task.findings.find((entry) => entry.id === finding.data.id)?.provenance.workerId).toBe(
      id,
    );
    const judgeRow = task.workers.find((entry) => entry.id === judged.data.id)!;
    expect(judgeRow.data.report).toMatchObject({ evidenceIds: [verdict.data.id] });
    expect(
      task.evidence.find((entry) => entry.id === verdict.data.id)?.provenance.session,
    ).toMatchObject({
      handle: "ses_lead:ses_judge",
    });
  } finally {
    value.cleanup();
  }
});
