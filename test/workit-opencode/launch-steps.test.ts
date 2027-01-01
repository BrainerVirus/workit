// #1244: on OpenCode a lead launches and continues Workit subagents with no
// separate workit_worker call. Every case runs the plugin's registered hooks
// with the payloads OpenCode sends (a background `subagent` result, a child
// whose directory is the lead's checkout, an `outcome` that keeps the last
// run's value while the child runs again) on worktrees the CLI really makes.
import "@/test/shared/state-isolation";
import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  setDefaultTimeout,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import {
  TaskStore,
  WorkitCore,
  failure,
  success,
  type TaskRecord,
} from "@/packages/workit-core/src/core";
import { workerContextFor } from "@/packages/workit-opencode/src/runtime";
import definition from "@/packages/workit-opencode/src/v2/plugin";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { scope, taskStartRequest } from "../workit-core/task-fixtures";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

setDefaultTimeout(spawnHeavyTimeout());

let configHome: ConfigHome;
beforeAll(() => {
  configHome = useConfigHome("wk-oc-launch-");
});
afterAll(() => configHome.restore());

const cleanups: Array<() => void> = [];
afterEach(() => {
  setSystemTime();
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

const LEAD = "ses_lead";
type Session = {
  parentID?: string;
  outcome?: string;
  agent?: string;
  time?: { busy?: number; idle?: number; updated?: number };
  /** The session's last answer. */
  says?: string;
};
type Input = Record<string, unknown>;

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 10_000 });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const cli = async (cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) => {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    cwd,
    env: { ...process.env, WORKIT_HOST: "opencode", WORKIT_SESSION_ID: LEAD, ...env },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr };
};

/** The host's stamps, in order whatever a test does to the clock. */
let stamp = Date.now();

/** One plugin process on `root`, over the host's session table. */
const plugin = async (root: string, sessions: Record<string, Session>) => {
  const tools = new Map<string, any>();
  const hooks = new Map<string, (event: any) => Promise<void>>();
  const queue: unknown[] = [];
  /** A session lookup the host answers only once its promise settles. */
  const slow: Record<string, Promise<void>> = {};
  /** What the plugin asked the host: a session, or `below <session>` for its subagents. */
  const asks: string[] = [];
  let settled = () => {};
  const noop = async () => ({ dispose: async () => {} });
  const editor = { list: () => [], add: () => {}, get: () => undefined, update: () => {} };
  const teardown = await definition.setup({
    location: { directory: root },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        asks.push(sessionID);
        // The answer says how the session was when it was asked for.
        const asked = sessions[sessionID] && { ...sessions[sessionID] };
        await slow[sessionID];
        return asked ? { id: sessionID, ...asked, location: { directory: root } } : null;
      },
      list: async ({ parentID }: { parentID: string }) => {
        asks.push(`below ${parentID}`);
        const data = Object.entries(sessions).filter(([, entry]) => entry.parentID === parentID);
        return { data: data.map(([id, { time }]) => ({ id, time: { created: 0, ...time } })) };
      },
      hook: noop,
      context: async ({ sessionID }: { sessionID: string }) => {
        const text = sessions[sessionID]?.says;
        return text ? [{ type: "assistant", content: [{ type: "text", text }] }] : [];
      },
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
        fn({ add: (tool: any) => tools.set(tool.name, tool) });
        return { dispose: async () => {} };
      },
      hook: async (name: string, fn: (event: any) => Promise<void>) => void hooks.set(name, fn),
    },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            // Asking for the next event means the last one was handled.
            if (queue.length === 0) settled();
            while (!signal.aborted && queue.length === 0) await Bun.sleep(1);
            return signal.aborted
              ? { done: true, value: undefined }
              : { done: false, value: queue.shift() };
          },
        }),
      }),
    },
  } as never);
  cleanups.push(() => void (typeof teardown === "function" && teardown()));
  const emit = (type: string, sessionID: string, data: Input = {}, created = Date.now()) =>
    new Promise<void>((resolve) => {
      settled = resolve;
      queue.push({ type, created, data: { sessionID, ...data } });
    });
  const call = async (name: string, input: unknown, sessionID: string) =>
    JSON.parse((await tools.get(name).execute(input, { sessionID })).content ?? "null");
  const launch = async (id: string, input: Input, sessionID = LEAD): Promise<string | null> => {
    try {
      await hooks.get("execute.before")!({ tool: "subagent", sessionID, id, input });
      return null;
    } catch (error) {
      const { message } = error as Error;
      // Whatever the case, a lead reads a refusal in its context.
      expect(message.length, message).toBeLessThan(600);
      return message;
    }
  };
  /** The host's `session.created`: a subagent session carries its call's description as title. */
  const created = (child: string, title: unknown, agent?: string) => {
    sessions[child] ??= { parentID: LEAD };
    return emit("session.created", child, {
      parentID: LEAD,
      title,
      ...(agent && { agent }),
      location: { directory: root },
    });
  };
  /** A host that says when a session last ran says it before the run's event comes. */
  const mark = (id: string, at: "busy" | "idle") => {
    const session = sessions[id];
    if (session?.time) session.time = { ...session.time, [at]: (stamp += 1) };
  };
  const began = (child: string) => {
    mark(child, "busy");
    return emit("session.execution.started", child);
  };
  /** The call's result as OpenCode 2 gives it: the child works in the background. */
  const accepted = async (id: string, input: Input, child: string) => {
    sessions[child] ??= { parentID: LEAD };
    // The host keeps the agent a session was launched as.
    if (typeof input.agent === "string") sessions[child].agent ??= input.agent;
    await hooks.get("execute.after")!({
      tool: "subagent",
      sessionID: LEAD,
      id,
      input,
      status: "completed",
      result: {
        content: [
          {
            type: "text",
            text: `The subagent is working in the background (sessionID: ${child}). You will receive a <background-result kind="subagent"> message when it goes idle, and again after each later round of work.`,
          },
        ],
        metadata: { sessionID: child, status: "running", truncated: false },
      },
    });
  };
  /** That result, and the start of the child's run. */
  const started = async (id: string, input: Input, child: string) => {
    await accepted(id, input, child);
    await began(child);
  };
  const failed = (id: string, input: Input) =>
    hooks.get("execute.after")!({
      tool: "subagent",
      sessionID: LEAD,
      id,
      input,
      status: "error",
      error: { type: "unknown", message: "model not found" },
    });
  /** The call's result where the host runs the child in the foreground. */
  const finished = (id: string, input: Input, child: string, said = "done") => {
    sessions[child] = { parentID: LEAD, agent: String(input.agent), outcome: "succeeded" };
    const text = `<subagent id="${child}" state="completed">${said}</subagent>`;
    return hooks.get("execute.after")!({
      tool: "subagent",
      sessionID: LEAD,
      id,
      input,
      status: "completed",
      result: { content: [{ type: "text", text }], metadata: { sessionID: child } },
    });
  };
  const ended = async (child: string) => {
    sessions[child].outcome = "succeeded";
    mark(child, "idle");
    await emit("session.execution.succeeded", child);
  };
  /** Launches and starts `child`; fails the test on a refusal. */
  const run = async (id: string, input: Input, child: string) => {
    expect(await launch(id, input)).toBeNull();
    await started(id, input, child);
  };
  return {
    accepted,
    asks,
    slow,
    emit,
    call,
    launch,
    created,
    began,
    started,
    finished,
    failed,
    ended,
    run,
  };
};

const slice = (id: string) => ({
  id,
  branch: `feature/${id}`,
  tier: "standard",
  reason: "parallel",
  scope: [`src/${id}/**`],
  goal: `ship ${id}`,
  acceptance: [`Given the app, When ${id} runs, Then it works`],
  verify: ["workit check test"],
  forbidden: ["no edits outside SCOPE"],
});

const fixture = async ({ task = true }: { task?: boolean } = {}) => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-oc-launch-")));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "app");
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  for (const [key, value] of [
    ["user.name", "Workit Test"],
    ["user.email", "test@example.invalid"],
    ["commit.gpgsign", "false"],
    ["core.hooksPath", path.join(base, "no-hooks")],
  ])
    git(root, "config", key, value);
  writeFileSync(path.join(root, "base.txt"), "base\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "chore: base");
  const store = new TaskStore(root);
  const core = (actor: string) =>
    new WorkitCore(store, {
      root,
      caller: { host: "opencode", actor },
      capabilities: [],
      constraints: [],
      now: () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    });
  let taskId = "";
  const startTask = () => {
    const workspace = store.readWorkspace();
    const made = core(LEAD).task(
      taskStartRequest({
        expectedWorkspaceRevision: (workspace.ok && workspace.data?.revision) || null,
        intent: { objective: "wave", scope: scope({ paths: ["."] }), authorityRefs: [] },
      }),
    );
    if (!made.ok) throw new Error(made.error);
    taskId = (made.data as { id: string }).id;
  };
  if (task) startTask();
  const record = (): TaskRecord => {
    const read = store.readTask(taskId);
    if (!read.ok) throw new Error(read.error);
    return read.data;
  };
  const workers = () => record().workers;
  const by = (child: string) =>
    workers().find(
      (entry) => entry.data.session?.kind === "host" && entry.data.session.handle === child,
    );
  const assign = (
    objective: string,
    role = "implementer",
    actor = LEAD,
    description?: string,
  ): string => {
    const made = core(actor).worker({
      schemaVersion: 1,
      action: "assign",
      taskId,
      assignment: {
        role,
        objective,
        scope: scope({ paths: ["."], ...(description && { description }) }),
        decisionIds: [],
        requirementIds: [],
        candidateId: null,
        stoppingCondition: "report",
      },
    });
    if (!made.ok) throw new Error(made.error);
    return made.data.id;
  };
  /** `fanout worktree create`: the exact prompt it prints, and the worktree. */
  const create = async (...args: string[]) => {
    const made = await cli(root, ["fanout", "worktree", "create", ...args]);
    if (made.code !== 0) throw new Error(made.stderr);
    const spawn = made.stdout.split("\n").find((line) => line.startsWith("SPAWN: "))!;
    const prompt = JSON.parse(spawn.slice(spawn.indexOf("prompt: ") + 8)) as string;
    return { prompt, worktree: /^WORKTREE: (.+)$/mu.exec(prompt)![1] };
  };
  const plan = async (...ids: string[]) => {
    const file = path.join(base, "wave.json");
    writeFileSync(file, JSON.stringify({ name: "wave", trunk: "main", slices: ids.map(slice) }));
    const planned = await cli(root, ["fanout", "plan", file]);
    if (planned.code !== 0) throw new Error(planned.stderr);
  };
  const sessions: Record<string, Session> = { [LEAD]: {} };
  const host = await plugin(root, sessions);
  return {
    root,
    host,
    sessions,
    startTask,
    workers,
    by,
    assign,
    create,
    plan,
    restart: () => plugin(root, sessions),
  };
};

const implementer = (description: string, prompt: string): Input => ({
  agent: "workit-implementer",
  description,
  prompt,
});

const report = (summary: string) => ({
  action: "report",
  outcome: "completed",
  summary,
  evidenceIds: [],
  findingIds: [],
});

test("Given planned slices and no assign, When the lead launches the prompts `fanout worktree create` prints together, Then each child runs bound to its own slice and worktree", async () => {
  const value = await fixture();
  await value.plan("api", "web");
  const [api, web] = [await value.create("api"), await value.create("web")];
  const inputs = [
    implementer("Slice web", web.prompt),
    implementer("Slice api", api.prompt),
  ] as const;
  const refusals = await Promise.all([
    value.host.launch("call_web", inputs[0]),
    value.host.launch("call_api", inputs[1]),
  ]);
  expect(refusals).toEqual([null, null]);
  await value.host.started("call_api", inputs[1], "ses_api");
  await value.host.started("call_web", inputs[0], "ses_web");
  expect(value.workers()).toHaveLength(2);
  for (const [name, made] of [
    ["api", api],
    ["web", web],
  ] as const)
    expect(value.by(`ses_${name}`)?.data).toMatchObject({
      state: "running",
      binding: { role: "implementer", lead: LEAD },
      assignment: {
        role: "implementer",
        objective: `${name}: ship ${name}`,
        scope: { description: `WORKTREE: ${made.worktree}` },
      },
    });
});

test("Given an assignment made for another slice, When a planned slice launches, Then it gets its own worker and the other stays free", async () => {
  const value = await fixture();
  await value.plan("api", "web");
  const other = value.assign("web: build the page");
  const review = value.assign("review everything", "reviewer");
  const { prompt } = await value.create("api");
  await value.host.run("call_api", implementer("Slice api", prompt), "ses_api");
  expect(value.by("ses_api")?.data.assignment.objective).toBe("api: ship api");
  for (const id of [other, review])
    expect(value.workers().find((entry) => entry.id === id)?.data.state).toBe("assigned");
});

test("Given a worker the lead assigned for the slice, When it launches, Then that worker binds and none is added", async () => {
  const value = await fixture();
  await value.plan("api");
  const id = value.assign("Slice api");
  const { prompt } = await value.create("api");
  await value.host.run("call_api", implementer("Slice api", prompt), "ses_api");
  expect(value.workers()).toHaveLength(1);
  expect(value.by("ses_api")?.id).toBe(id);
});

test("Given a fix-round prompt with only a WORKTREE line of a Workit worktree, When it launches, Then an assignment is made from it and bound", async () => {
  const value = await fixture();
  const { worktree } = await value.create("hotfix", "--branch", "fix/hotfix");
  const input = {
    agent: "workit-implementer",
    prompt: `WORKTREE: ${worktree}\nTIER: standard\n\nFix the parser crash on empty input.`,
  };
  await value.host.run("call_fix", input, "ses_fix");
  expect(value.by("ses_fix")?.data).toMatchObject({
    state: "running",
    assignment: { role: "implementer", scope: { description: `WORKTREE: ${worktree}` } },
  });
});

test("Given a WORKTREE line that names no Workit worktree, When it launches, Then it is refused with the `worktree create` call and nothing is assigned", async () => {
  const value = await fixture();
  for (const named of [value.root, path.join(value.root, "missing")]) {
    const refused = await value.host.launch(
      "call_x",
      implementer("Fix it", `WORKTREE: ${named}\nFix it.`),
    );
    expect(refused).toContain("recovery_required");
    expect(refused).toContain("`workit fanout worktree create <slice>`");
  }
  expect(value.workers()).toHaveLength(0);
});

test("Given a planned slice whose worktree is not made, When its brief launches, Then the refusal names the exact create call", async () => {
  const value = await fixture();
  await value.plan("api");
  const refused = await value.host.launch(
    "call_api",
    implementer("Slice api", "Run `workit fanout brief api --name wave` and follow it exactly."),
  );
  expect(refused).toContain("`workit fanout worktree create api --name wave`");
});

test("Given two running workers, When a prompt names neither or an unknown worker, Then it is refused naming both, and no worker is added", async () => {
  const value = await fixture();
  await value.plan("api", "web", "docs");
  for (const id of ["api", "web"])
    await value.host.run(
      `call_${id}`,
      implementer(`Slice ${id}`, (await value.create(id)).prompt),
      `ses_${id}`,
    );
  const docs = await value.create("docs");
  const prompts = [
    "Fix the open findings.",
    docs.prompt.replace("WORKER: docs", "WORKER: 00000000-0000-4000-8000-000000000000"),
  ];
  for (const prompt of prompts) {
    const refused = await value.host.launch("call_x", implementer("Fix round", prompt));
    expect(refused).toContain("recovery_required");
    for (const child of ["ses_api", "ses_web"]) {
      expect(refused).toContain(value.by(child)!.id);
      expect(refused).toContain(`"sessionID":"${child}"`);
    }
  }
  expect(value.workers()).toHaveLength(2);
  // The unknown name's own correction passes.
  expect(await value.host.launch("call_docs", implementer("Docs", docs.prompt))).toBeNull();
});

test("Given two assignments that both name the slice, When it launches, Then it is refused naming both", async () => {
  const value = await fixture();
  await value.plan("api");
  const ids = [value.assign("api: the routes"), value.assign("api: the schema")];
  const { prompt } = await value.create("api");
  const refused = await value.host.launch("call_api", implementer("Slice api", prompt));
  for (const id of ids) expect(refused).toContain(`\`WORKER: ${id}\``);
  expect(value.workers()).toHaveLength(2);
});

test("Given a decider launch with no assignment or with a reviewer assigned for later, When it runs, Then it is a read-only judge and takes no assignment", async () => {
  const value = await fixture();
  const input = { agent: "workit-decider", description: "Decide it", prompt: "Decide one point." };
  await value.host.run("call_a", input, "ses_decider");
  const reviewer = value.assign("review the wave", "reviewer");
  await value.host.run("call_b", { ...input }, "ses_decider2");
  expect(value.workers().find((entry) => entry.id === reviewer)?.data.state).toBe("assigned");
  for (const child of ["ses_decider", "ses_decider2"]) {
    expect(value.by(`${LEAD}:${child}`)?.data.binding).toMatchObject({ role: "reviewer" });
    const reported = await value.host.call("workit_worker", report("pick A"), child);
    expect(reported.ok).toBe(true);
    const denied = await value.host.call(
      "workit_task",
      { action: "close", outcome: "stopped", summary: "no" },
      child,
    );
    expect(denied).toMatchObject({ ok: false, code: "permission_denied" });
  }
});

test("Given an implementer that reported, When the lead continues its sessionID, Then the same worker commits in its worktree and reports again, also after a plugin restart", async () => {
  const value = await fixture();
  await value.plan("api");
  const { prompt, worktree } = await value.create("api");
  await value.host.run("call_1", implementer("Slice api", prompt), "ses_api");
  const id = value.by("ses_api")!.id;
  expect((await value.host.call("workit_worker", report("round 1"), "ses_api")).ok).toBe(true);
  await value.host.ended("ses_api");
  expect(value.by("ses_api")?.data.state).toBe("stopped");

  for (const [round, host] of [
    [2, value.host],
    [3, await value.restart()],
  ] as const) {
    const input = {
      ...implementer("Slice api", `Fix round ${round}: the verifier failed one case.`),
      sessionID: "ses_api",
    };
    // The host still shows the last run's outcome while the child runs again.
    expect(value.sessions.ses_api.outcome).toBe("succeeded");
    await host.run(`call_${round}`, input, "ses_api");
    expect(value.workers()).toHaveLength(1);
    expect(value.by("ses_api")).toMatchObject({ id, data: { state: "running", report: null } });
    writeFileSync(path.join(worktree, "fix.txt"), `round ${round}\n`);
    const committed = await cli(
      value.root,
      ["git", "--cwd", worktree, "commit", "-m", `fix: round ${round}`, "--", "fix.txt"],
      { WORKIT_SESSION_ID: `${LEAD}:ses_api`, OPENCODE_SESSION_ID: "ses_api" },
    );
    expect(committed.code, committed.stderr).toBe(0);
    expect(git(worktree, "log", "-1", "--format=%s")).toBe(`fix: round ${round}`);
    const reported = await host.call("workit_worker", report(`round ${round}`), "ses_api");
    expect(reported).toMatchObject({ ok: true, data: { id } });
    await host.ended("ses_api");
    expect(value.by("ses_api")?.data).toMatchObject({
      state: "stopped",
      report: { summary: `round ${round}` },
    });
  }
});

test("Given a continuation that fails before the child runs, Then the worker is stopped again with its last report", async () => {
  const value = await fixture();
  const { prompt } = await value.create("hotfix", "--branch", "fix/hotfix");
  await value.host.run("call_1", implementer("Hotfix", prompt), "ses_fix");
  await value.host.call("workit_worker", report("round 1"), "ses_fix");
  await value.host.ended("ses_fix");
  const input = { ...implementer("Hotfix", "One more."), sessionID: "ses_fix" };
  expect(await value.host.launch("call_2", input)).toBeNull();
  await value.host.failed("call_2", input);
  expect(value.by("ses_fix")?.data).toMatchObject({
    state: "stopped",
    report: { summary: "round 1" },
  });
});

test("Given a finished implementer of one lead, When another lead continues it, Then it is refused and the worker stays stopped", async () => {
  const value = await fixture();
  const { prompt } = await value.create("hotfix", "--branch", "fix/hotfix");
  await value.host.run("call_1", implementer("Hotfix", prompt), "ses_fix");
  await value.host.ended("ses_fix");
  value.sessions.ses_other = {};
  value.assign("its own work", "implementer", "ses_other");
  const input = { ...implementer("Hotfix", "One more."), sessionID: "ses_fix" };
  const refused = await value.host.launch("call_2", input, "ses_other");
  expect(refused).toContain("delegation_lineage_denied");
  expect(value.by("ses_fix")?.data.state).toBe("stopped");
});

test("Given an implementer launched before the branch had a task, When the lead continues it, Then it is assigned on its worktree, also after a restart; one whose agent the host does not say is refused with a new launch", async () => {
  const value = await fixture({ task: false });
  const made = {
    a: await value.create("early-a", "--branch", "fix/early-a"),
    b: await value.create("early-b", "--branch", "fix/early-b"),
    c: await value.create("early-c", "--branch", "fix/early-c"),
  };
  await value.host.run("call_a", implementer("Early a", made.a.prompt), "ses_a");
  await value.host.run("call_b", implementer("Early b", made.b.prompt), "ses_b");
  await value.host.run("call_c", implementer("Early c", made.c.prompt), "ses_c");
  for (const child of ["ses_a", "ses_b", "ses_c"]) await value.host.ended(child);
  value.startTask();
  const more = (child: string, prompt: string) => ({
    ...implementer("Fix round", prompt),
    sessionID: child,
  });
  // The task is the lead's own, so its launches are managed from here on.
  await value.host.run("call_a2", more("ses_a", "Fix one case."), "ses_a");
  expect(value.by("ses_a")?.data).toMatchObject({
    state: "running",
    assignment: { scope: { description: `WORKTREE: ${made.a.worktree}` } },
  });
  const restarted = await value.restart();
  const line = `WORKTREE: ${made.b.worktree}`;
  delete value.sessions.ses_b.agent;
  const refused = await restarted.launch("call_b2", more("ses_b", `${line}\nFix one case.`));
  expect(refused).toContain("delegation_lineage_denied");
  expect(refused).toContain("launch a new workit-implementer subagent without a sessionID");
  expect(value.workers()).toHaveLength(1);
  await restarted.run("call_b3", implementer("Fix round", `${line}\nFix one case.`), "ses_b2");
  expect(value.by("ses_b2")?.data.state).toBe("running");
  const known = more("ses_c", `WORKTREE: ${made.c.worktree}\nFix one case.`);
  await restarted.run("call_c2", known, "ses_c");
  expect(value.by("ses_c")?.data.state).toBe("running");
});

test("Given a worktree a live worker holds, When a second launch or continuation names it, Then it is refused with the calls that go on; once that worker ends it passes", async () => {
  const value = await fixture();
  const { prompt } = await value.create("hotfix", "--branch", "fix/hotfix");
  const first = implementer("Hotfix", prompt);
  const again = implementer("Fix round", prompt);
  expect(await value.host.launch("call_1", first)).toBeNull();
  expect(await value.host.launch("call_dup", again)).toContain("already being launched");
  await value.host.started("call_1", first, "ses_one");
  const refused = await value.host.launch("call_2", again);
  expect(refused).toContain(`is held by worker ${value.by("ses_one")!.id}`);
  expect(refused).toContain('"sessionID":"ses_one"');
  // A verifier only reads it.
  const judge = { agent: "workit-verifier", description: "Verify", prompt };
  expect(await value.host.launch("call_v", judge)).toBeNull();
  await value.host.ended("ses_one");
  await value.host.run("call_3", again, "ses_two");
  expect(value.workers().filter((entry) => entry.data.state === "running")).toHaveLength(1);
  const back = { ...implementer("Hotfix", "One more."), sessionID: "ses_one" };
  expect(await value.host.launch("call_4", back)).toContain(
    `is held by worker ${value.by("ses_two")!.id}`,
  );
  // The printed cancel call, run as given, frees it.
  const printed = /workit_worker (\{"action":"cancel".*?\})/u.exec(
    (await value.host.launch("call_5", again)) ?? "",
  )![1];
  expect((await value.host.call("workit_worker", JSON.parse(printed), LEAD)).ok).toBe(true);
  expect(await value.host.launch("call_6", back)).toBeNull();
});

test("Given a worktree one lead's worker holds, When a lead with no task of its own launches on it, Then it is refused without a call that continues the other's child", async () => {
  const value = await fixture();
  const { prompt } = await value.create("hotfix", "--branch", "fix/hotfix");
  await value.host.run("call_1", implementer("Hotfix", prompt), "ses_one");
  value.sessions.ses_other = {};
  const refused = await value.host.launch("call_2", implementer("Mine", prompt), "ses_other");
  expect(refused).toContain(`is held by worker ${value.by("ses_one")!.id}`);
  expect(refused).toContain("belongs to another lead");
  expect(refused).not.toContain('"sessionID"');
  const free = await value.create("other", "--branch", "fix/other");
  expect(
    await value.host.launch("call_3", implementer("Mine", free.prompt), "ses_other"),
  ).toBeNull();
});

test("Given a launch OpenCode fails, When the lead launches again, Then it works at once: a worker Workit assigned is stopped, one the lead assigned is free again", async () => {
  const value = await fixture();
  const { prompt } = await value.create("hotfix", "--branch", "fix/hotfix");
  const input = () => implementer("Hotfix", prompt);
  expect(await value.host.launch("call_1", input())).toBeNull();
  await value.host.failed("call_1", input());
  expect(value.workers().map((entry) => entry.data.state)).toEqual(["stopped"]);

  const own = value.assign("Hotfix");
  const before = value.workers().at(-1)!.data;
  expect(await value.host.launch("call_2", input())).toBeNull();
  await value.host.failed("call_2", input());
  expect(value.workers().at(-1)).toMatchObject({ id: own, data: before });

  await value.host.run("call_3", input(), "ses_fix");
  expect(value.by("ses_fix")).toMatchObject({ id: own, data: { state: "running" } });
  expect(value.workers()).toHaveLength(2);
});

test("Given a failed launch whose child appears late, When nothing took its place, Then it runs bound; When the relaunch did, Then the relaunch keeps its worker and the late child gets none", async () => {
  const value = await fixture();
  pastStart();
  const { prompt } = await value.create("hotfix", "--branch", "fix/hotfix");
  const first = implementer("Hotfix", prompt);
  expect(await value.host.launch("call_1", first)).toBeNull();
  await value.host.failed("call_1", first);
  await value.host.created("ses_late", "Hotfix");
  expect(value.by("ses_late")?.data.state).toBe("running");
  expect(await value.host.launch("call_2", implementer("Hotfix", prompt))).toContain("is held by");
  await value.host.ended("ses_late");

  const failing = implementer("Hotfix", prompt);
  expect(await value.host.launch("call_3", failing)).toBeNull();
  await value.host.failed("call_3", failing);
  const again = implementer("Hotfix", prompt);
  expect(await value.host.launch("call_4", again)).toBeNull();
  // Only the title tells two children apart at session.created.
  expect(again.description).not.toBe(failing.description);
  await value.host.created("ses_later", failing.description);
  expect(value.by("ses_later")).toBeUndefined();
  const denied = await value.host.call("workit_worker", report("mine"), "ses_later");
  expect(denied).toMatchObject({ ok: false, code: "permission_denied" });
  await value.host.created("ses_real", again.description);
  await value.host.started("call_4", again, "ses_real");
  expect(value.by("ses_real")?.data.state).toBe("running");
  expect(value.workers().filter((entry) => entry.data.state === "running")).toHaveLength(1);
});

test("Given a verifier that reported, When the plugin restarts and the lead continues it with a WORKTREE line and no agent, Then it stays a judge and can report again", async () => {
  const value = await fixture();
  const { prompt, worktree } = await value.create("hotfix", "--branch", "fix/hotfix");
  const judge = { agent: "workit-verifier", description: "Verify", prompt };
  await value.host.run("call_1", judge, "ses_v");
  const said = await value.host.call("workit_worker", report("verified"), "ses_v");
  expect(said.ok).toBe(true);
  await value.host.ended("ses_v");
  const host = await value.restart();
  const more = {
    description: "Recheck",
    prompt: `WORKTREE: ${worktree}\nRecheck.`,
    sessionID: "ses_v",
  };
  await host.run("call_2", more, "ses_v");
  expect(value.workers().map((entry) => entry.data.assignment.role)).not.toContain("implementer");
  expect((await host.call("workit_worker", report("round 2"), "ses_v")).ok).toBe(true);
  // It never holds the worktree.
  expect(await host.launch("call_3", implementer("Hotfix", prompt))).toBeNull();
});

test("Given a verifier launched before the branch had a task, When the plugin restarts and the lead continues it with a WORKTREE line, Then it never becomes an implementer", async () => {
  const value = await fixture({ task: false });
  const { prompt, worktree } = await value.create("hotfix", "--branch", "fix/hotfix");
  await value.host.run("c1", { agent: "workit-verifier", description: "V", prompt }, "ses_v");
  await value.host.ended("ses_v");
  value.startTask();
  const more = { description: "x", prompt: `WORKTREE: ${worktree}\nagain`, sessionID: "ses_v" };
  const refused = await (await value.restart()).launch("c2", more);
  expect(refused).toContain("delegation_lineage_denied");
  expect(refused).toContain("workit-verifier");
  expect(value.workers()).toHaveLength(0);
});

test("Given a judge whose task closed, When the lead continues it on the next task with a WORKTREE line, Then it never becomes an implementer, with or without an assignment", async () => {
  for (const assigned of [false, true]) {
    const value = await fixture();
    const { prompt, worktree } = await value.create("hotfix", "--branch", "fix/hotfix");
    if (assigned) value.assign("review the hotfix", "reviewer");
    await value.host.run("c1", { agent: "workit-reviewer", description: "R", prompt }, "ses_r");
    await value.host.ended("ses_r");
    const close = { action: "close", outcome: "stopped", summary: "done" };
    expect((await value.host.call("workit_task", close, LEAD)).ok).toBe(true);
    value.startTask();
    const host = assigned ? value.host : await value.restart();
    const more = { description: "x", prompt: `WORKTREE: ${worktree}\nagain`, sessionID: "ses_r" };
    const refused = await host.launch("c2", more);
    if (assigned) expect(refused).toContain("launch a new workit-verifier");
    else expect(refused).toBeNull();
    expect(value.workers()).toHaveLength(0);
  }
});

test("Given a plugin reload between a launch and its start, Then the worktree stays held and the call's result still binds its child; a launch that never settles frees it after its time", async () => {
  const value = await fixture();
  const { prompt } = await value.create("hotfix", "--branch", "fix/hotfix");
  const first = implementer("Hotfix", prompt);
  expect(await value.host.launch("call_1", first)).toBeNull();
  const second = implementer("Second", prompt);
  const reloaded = await value.restart();
  expect(await reloaded.launch("call_2", second)).toContain("already being launched");
  await reloaded.started("call_1", first, "ses_one");
  expect(value.by("ses_one")?.data).toMatchObject({
    state: "running",
    assignment: { scope: { description: expect.stringMatching(/^WORKTREE: \S+$/u) } },
  });
  expect(await reloaded.launch("call_3", second)).toContain("is held by worker");
  await reloaded.ended("ses_one");

  expect(await reloaded.launch("call_4", implementer("Hotfix", prompt))).toBeNull();
  const last = await value.restart();
  expect(await last.launch("call_5", second)).toContain("already being launched");
  setSystemTime(new Date(Date.now() + 11 * 60_000));
  await last.run("call_6", second, "ses_two");
  expect(value.by("ses_two")?.data.state).toBe("running");
  expect(value.workers()).toHaveLength(2);
});

test("Given a finished or running judge, When the lead continues it as an implementer, Then it is refused with both next calls, also after a restart; continued as a judge it passes", async () => {
  const value = await fixture();
  const { prompt, worktree } = await value.create("hotfix", "--branch", "fix/hotfix");
  await value.host.run("c1", { agent: "workit-verifier", description: "V", prompt }, "ses_v");
  const more = (agent?: string) => ({
    ...(agent && { agent }),
    description: "Fix it",
    prompt: `WORKTREE: ${worktree}\nYou found it, fix it.`,
    sessionID: "ses_v",
  });
  const refuses = async (host: typeof value.host, id: string) => {
    const before = value.workers();
    const refused = await host.launch(id, more("workit-implementer"));
    expect(refused).toContain("delegation_lineage_denied: this child is a judge (workit-verifier)");
    expect(refused).toContain('subagent {"sessionID":"ses_v"');
    expect(refused).toContain("launch a new workit-implementer subagent without a sessionID");
    expect(value.workers()).toEqual(before);
  };
  await refuses(value.host, "c2");
  await value.host.ended("ses_v");
  await refuses(value.host, "c3");
  await value.host.run("c4", implementer("Hotfix", prompt), "ses_i");
  await refuses(value.host, "c5");
  const host = await value.restart();
  await refuses(host, "c6");
  expect(value.by("ses_i")?.data.state).toBe("running");
  expect(await host.launch("c7", more())).toBeNull();
  expect(await host.launch("c8", more("workit-verifier"))).toBeNull();
});

for (const reload of [false, true])
  test(`Given a launch that starts after its hold ran out${reload ? " and a plugin reload" : ""}, Then it binds on a free worktree and stays without a worker when another one runs there`, async () => {
    const value = await fixture();
    const { prompt, worktree } = await value.create("hotfix", "--branch", "fix/hotfix");
    const free = await value.create("free", "--branch", "fix/free");
    const first = implementer("First", prompt);
    const alone = implementer("Alone", free.prompt);
    expect(await value.host.launch("c1", first)).toBeNull();
    expect(await value.host.launch("c2", alone)).toBeNull();
    const other = value.assign("take the hotfix over", "implementer");
    const host = reload ? await value.restart() : value.host;
    setSystemTime(new Date(Date.now() + 11 * 60_000));
    const named = `WORKTREE: ${worktree}\nWORKER: ${other}\nGo on.`;
    await host.run("c3", implementer("Second", named), "ses_two");
    await host.started("c1", first, "ses_one");
    await host.started("c2", alone, "ses_free");
    expect(value.by("ses_two")?.data.state).toBe("running");
    expect(value.by("ses_free")?.data.state).toBe("running");
    expect(value.by("ses_one")).toBeUndefined();
    expect(
      value
        .workers()
        .map((entry) => entry.data.state)
        .toSorted(),
    ).toEqual(["running", "running", "stopped"]);
  });

test("Given a plugin reload between a launch and its failure, Then the failure frees the worktree", async () => {
  const value = await fixture();
  const { prompt } = await value.create("hotfix", "--branch", "fix/hotfix");
  const input = implementer("Hotfix", prompt);
  expect(await value.host.launch("call_1", input)).toBeNull();
  const reloaded = await value.restart();
  await reloaded.failed("call_1", input);
  expect(value.workers().map((entry) => entry.data.state)).toEqual(["stopped"]);
  expect(await reloaded.launch("call_2", implementer("Hotfix", prompt))).toBeNull();
});

test("Given a worker recorded on one worktree, When a launch names it by id on another, Then it is refused with both paths", async () => {
  const value = await fixture();
  const a = await value.create("aa", "--branch", "fix/aa");
  const b = await value.create("bb", "--branch", "fix/bb");
  expect(await value.host.launch("call_1", implementer("A", a.prompt))).toBeNull();
  const { id } = value.workers()[0];
  const host = await value.restart();
  setSystemTime(new Date(Date.now() + 11 * 60_000));
  const mixed = b.prompt.replace(/^WORKER: .*$/mu, `WORKER: ${id}`);
  const refused = await host.launch("call_2", implementer("B", mixed));
  expect(refused).toContain("recovery_required");
  for (const made of [a, b]) expect(refused).toContain(made.worktree);
  expect(value.workers().map((entry) => entry.data.state)).toEqual(["assigned"]);
  // Both corrections it names pass.
  expect(await host.launch("call_3", implementer("B", b.prompt))).toBeNull();
  const own = a.prompt.replace(/^WORKER: .*$/mu, `WORKER: ${id}`);
  await host.run("call_4", implementer("A", own), "ses_a");
  expect(value.by("ses_a")?.id).toBe(id);
});

test("Given a brief quoted in a code fence or with `>`, When a launch carries it, Then the quoted worktree is not its target", async () => {
  const value = await fixture();
  await value.plan("api");
  const api = await value.create("api");
  const docs = await value.create("docs", "--branch", "docs/more");
  const quotes = [
    `\`\`\`text\n${api.prompt}\n\`\`\``,
    `~~~~\n\`\`\`\n${api.prompt}\n~~~~`,
    api.prompt.replace(/^/gmu, "> "),
  ];
  for (const quote of quotes) {
    const refused = await value.host.launch(
      "call_x",
      implementer("Docs", `Write the docs. The api brief was:\n${quote}\n`),
    );
    expect(refused).toContain("no assigned Workit worker");
    expect(value.workers()).toHaveLength(0);
  }
  const prompt = `${docs.prompt}\n\nThe api brief was:\n${quotes[0]}`;
  await value.host.run("call_docs", implementer("Docs", prompt), "ses_docs");
  expect(value.by("ses_docs")?.data.assignment.scope.description).toBe(
    `WORKTREE: ${docs.worktree}`,
  );
});

test("Given a finished implementer whose worktree was removed and its path reused, When the lead continues it, Then it is refused and stays stopped", async () => {
  const value = await fixture();
  const { prompt, worktree } = await value.create("hotfix", "--branch", "fix/hotfix");
  await value.host.run("call_1", implementer("Hotfix", prompt), "ses_fix");
  await value.host.ended("ses_fix");
  git(value.root, "worktree", "remove", "--force", worktree);
  mkdirSync(worktree, { recursive: true });
  const input = { ...implementer("Hotfix", "One more."), sessionID: "ses_fix" };
  const refused = await value.host.launch("call_2", input);
  expect(refused).toContain("delegation_lineage_denied");
  expect(refused).toContain(worktree);
  expect(value.by("ses_fix")?.data.state).toBe("stopped");
});

test("Given a follow-up sent while the implementer runs, When its next run starts after the last one ended, Then the same worker runs and reports; its row follows a start nobody asked for too, and keeps the report", async () => {
  const value = await fixture();
  const { prompt } = await value.create("hotfix", "--branch", "fix/hotfix");
  await value.host.run("call_1", implementer("Hotfix", prompt), "ses_fix");
  const input = { ...implementer("Hotfix", "One more."), sessionID: "ses_fix" };
  expect(await value.host.launch("call_2", input)).toBeNull();
  await value.host.ended("ses_fix");
  await value.host.started("call_2", input, "ses_fix");
  expect(value.by("ses_fix")?.data.state).toBe("running");
  const reported = await value.host.call("workit_worker", report("round 2"), "ses_fix");
  expect(reported.ok).toBe(true);
  await value.host.ended("ses_fix");
  const row = () => value.by("ses_fix")?.data;
  expect(row()).toMatchObject({ state: "stopped", report: { summary: "round 2" } });
  await value.host.began("ses_fix");
  expect(row()).toMatchObject({ state: "running", report: { summary: "round 2" } });
  await value.host.ended("ses_fix");
  expect(row()).toMatchObject({ state: "stopped", report: { summary: "round 2" } });
});

/** Past the hold time after a start, in which session.created binds nothing. */
const pastStart = () => setSystemTime(new Date(Date.now() + 11 * 60_000));

/** The `subagent` calls a refusal prints. */
const printedCalls = (refused: string | null): Input[] =>
  [...(refused ?? "").matchAll(/subagent (\{"[^}]*\})/gu)].map((match) => JSON.parse(match[1]));

/** The input schema of OpenCode 2.6.7's `subagent` tool, read from its binary: no package exports it. */
const accepts = (input: Input): boolean =>
  ["agent", "description", "prompt"].every((key) => typeof input[key] === "string") &&
  (input.model === undefined || typeof input.model === "string") &&
  (input.sessionID === undefined || String(input.sessionID).startsWith("ses"));

test("Given a refusal that prints a subagent call, When it is sent as printed, Then OpenCode's schema accepts it, it runs as the child's own agent and Workit lets it through, also after a restart", async () => {
  const value = await fixture();
  await value.plan("api", "web");
  const [api, web] = [await value.create("api"), await value.create("web")];
  // A brief an ordinary agent runs: its continuation must not switch it to another agent.
  const own = value.assign("api: ship api");
  const general = {
    agent: "general",
    description: "Slice api",
    prompt: `WORKTREE: ${api.worktree}\nWORKER: ${own}\nBuild it.`,
  };
  await value.host.run("call_api", general, "ses_api");
  await value.host.run("call_web", implementer("Slice web", web.prompt), "ses_web");
  const judge = { agent: "workit-reviewer", description: "Review", prompt: api.prompt };
  await value.host.run("call_r", judge, "ses_r");
  for (const host of [value.host, await value.restart()]) {
    const refusals = {
      held: await host.launch("call_2", implementer("Fix round", api.prompt)),
      judge: await host.launch("call_3", { ...implementer("Fix", "Fix it."), sessionID: "ses_r" }),
      invented: await host.launch("call_4", { prompt: "Go on.", sessionID: "ses_none" }),
    };
    const printed = Object.values(refusals).map(printedCalls);
    // With several to choose from it prints the fields that turn the same call into a continuation.
    const fresh = implementer("Fix round", "Fix the open findings.");
    const fields = [
      ...(await host.launch("call_1", fresh))!.matchAll(/\{"sessionID"[^}]*\}/gu),
    ].map((match) => JSON.parse(match[0]));
    printed.unshift(fields.map((field) => ({ ...fresh, ...field })));
    expect(printed.map((calls) => calls.map(({ sessionID, agent }) => [sessionID, agent]))).toEqual(
      [
        [
          ["ses_api", "general"],
          ["ses_web", "workit-implementer"],
        ],
        [["ses_api", "general"]],
        [["ses_r", "workit-reviewer"]],
        [[undefined, "general"]],
      ],
    );
    for (const input of printed.flat()) expect(accepts(input), JSON.stringify(input)).toBe(true);
    for (const [index, input] of printed.slice(0, 3).flat().entries())
      expect(await host.launch(`call_again_${index}`, input)).toBeNull();
  }
});

for (const [name, title, agent] of [
  ["its own title", "Verify", "workit-verifier"],
  ["its own title and no agent", "Verify", undefined],
  ["the implementer's title", "Hotfix", "workit-verifier"],
  ["no title", undefined, "workit-verifier"],
] as const)
  test(`Given an implementer and a verifier launched in one block, When the verifier's session.created comes first with ${name}, Then each child is bound as what it is`, async () => {
    const value = await fixture();
    pastStart();
    const { prompt } = await value.create("hotfix", "--branch", "fix/hotfix");
    const work = implementer("Hotfix", prompt);
    const judge = { agent: "workit-verifier", description: title ?? "Verify", prompt };
    expect(
      await Promise.all([value.host.launch("call_i", work), value.host.launch("call_v", judge)]),
    ).toEqual([null, null]);
    await value.host.created("ses_v", title, agent);
    expect(value.by("ses_v")).toBeUndefined();
    await value.host.created("ses_i", "Hotfix", "workit-implementer");
    await value.host.started("call_v", judge, "ses_v");
    await value.host.started("call_i", work, "ses_i");
    expect(value.by("ses_i")?.data).toMatchObject({
      state: "running",
      assignment: { role: "implementer" },
    });
    expect(value.by(`${LEAD}:ses_v`)?.data.binding).toMatchObject({ role: "reviewer" });
    expect(value.workers()).toHaveLength(2);
  });

test("Given a failed implementer launch, When a judge with its title appears, Then the judge is not that launch's late child", async () => {
  const value = await fixture();
  pastStart();
  const { prompt } = await value.create("hotfix", "--branch", "fix/hotfix");
  const failing = implementer("Hotfix", prompt);
  expect(await value.host.launch("call_1", failing)).toBeNull();
  await value.host.failed("call_1", failing);
  // The event may leave the agent out: the host's session lookup says it.
  value.sessions.ses_v = { parentID: LEAD, agent: "workit-verifier" };
  await value.host.created("ses_v", "Hotfix");
  expect(value.by("ses_v")).toBeUndefined();
  await value.host.created("ses_late", "Hotfix", "workit-implementer");
  expect(value.by("ses_late")?.data.state).toBe("running");
});

test("Given a verifier launched for a reviewer assignment, When its session.created comes, Then it binds that assignment", async () => {
  const value = await fixture();
  pastStart();
  const id = value.assign("review the hotfix", "reviewer");
  const judge = { agent: "workit-verifier", description: "Verify", prompt: "Verify it." };
  expect(await value.host.launch("call_v", judge)).toBeNull();
  await value.host.created("ses_v", "Verify", "workit-verifier");
  expect(value.by("ses_v")).toMatchObject({ id, data: { state: "running" } });
});

/** An unassigned child is no worker to Workit's tools: no row, and no report as one. */
const hasNoWorker = async (value: Awaited<ReturnType<typeof fixture>>, child: string) => {
  for (const handle of [child, `${LEAD}:${child}`]) expect(value.by(handle)).toBeUndefined();
  const reported = await value.host.call("workit_worker", report("mine"), child);
  expect(reported).toMatchObject({ ok: false, code: "permission_denied" });
};

const audit = (agent: string, prompt = "Audit the parser; change nothing.") => ({
  agent,
  description: "Audit",
  prompt,
});

/** Starts `count` implementers, each on its own worktree, with ids as long as the host's. */
const crowd = async (value: Awaited<ReturnType<typeof fixture>>, count: number) => {
  const made = [];
  for (let index = 0; index < count; index += 1) {
    const one = await value.create(`slice-${index}`, "--branch", `fix/slice-${index}`);
    const child = `ses_d5f6f9890ffeJxs64khdl0q${index}`;
    const input = implementer(`Slice ${index}: ${"a long objective ".repeat(12)}`, one.prompt);
    await value.host.run(`call_w${index}`, input, child);
    made.push({ ...one, child });
  }
  return made;
};

for (const agent of ["general", "explore", "my-auditor"])
  test(`Given nothing assigned, When the lead launches ${agent}, with or without a WORKTREE line, Then it runs without a worker, holds nothing and continues, also after a restart`, async () => {
    const value = await fixture();
    const { prompt, worktree } = await value.create("hotfix", "--branch", "fix/hotfix");
    const spare = await value.create("spare", "--branch", "fix/spare");
    await value.host.run("call_a", audit(agent), "ses_a");
    await value.host.run("call_b", audit(agent, prompt), "ses_b");
    expect(value.workers()).toHaveLength(0);
    await hasNoWorker(value, "ses_b");
    // It holds no worktree, and runs on one an implementer holds.
    await value.host.run("call_i", implementer("Hotfix", prompt), "ses_i");
    await value.host.run("call_c", audit(agent, prompt), "ses_c");
    await value.host.ended("ses_b");
    for (const [index, host] of [value.host, await value.restart()].entries()) {
      const more = { ...audit(agent, `WORKTREE: ${worktree}\nLook again.`), sessionID: "ses_b" };
      await host.run(`call_more_${index}`, more, "ses_b");
      // Not even on a free worktree does it become an implementer.
      const turned = {
        ...implementer("Fix", `WORKTREE: ${spare.worktree}\nFix it.`),
        sessionID: "ses_a",
      };
      expect(await host.launch(`call_turn_${index}`, turned)).toContain(
        "delegation_lineage_denied",
      );
    }
    value.sessions.ses_other = {};
    value.assign("its own work", "implementer", "ses_other");
    const foreign = { ...audit(agent), sessionID: "ses_b" };
    expect(await value.host.launch("call_f", foreign, "ses_other")).toContain(
      "delegation_lineage_denied",
    );
    expect(value.workers().filter((entry) => entry.data.session !== null)).toHaveLength(1);
  });

test("Given eight running workers, When the lead launches a general agent, Then it runs without a worker", async () => {
  const value = await fixture();
  await crowd(value, 8);
  const before = value.workers();
  await value.host.run("call_a", audit("general"), "ses_a");
  expect(value.workers()).toEqual(before);
});

test("Given an active task, When nine general agents and an implementer launch in one step, Then all start, none is refused and the implementer gets the assigned worker", async () => {
  const value = await fixture();
  const id = value.assign("rewrite the parser");
  const readers = Array.from({ length: 9 }, (_, index) => [`call_${index}`, `ses_${index}`]);
  const work = implementer("Parser", "rewrite the parser");
  const answers = await Promise.all([
    ...readers.map(([call]) => value.host.launch(call, audit("general"))),
    value.host.launch("call_w", work),
  ]);
  expect(answers.filter((refused) => refused !== null)).toEqual([]);
  for (const [call, child] of readers) await value.host.started(call, audit("general"), child);
  await value.host.started("call_w", work, "ses_w");
  expect(value.workers()).toHaveLength(1);
  expect(value.by("ses_w")).toMatchObject({ id, data: { state: "running" } });
});

for (const state of ["cancelling", "unknown"] as const)
  test(`Given a worker whose stop is ${state}, When the lead launches, Then a general agent runs, and an implementer is refused with a call that frees it`, async () => {
    const value = await fixture();
    // Its launch was never seen to start, so the row is still the lead's own.
    const id = value.assign("rewrite the parser");
    rewrite(value, (row) => void (row.data.state = state), id);
    await value.host.run("call_2", audit("general"), "ses_b");
    const spare = await value.create("spare", "--branch", "fix/spare");
    const refused = await value.host.launch("call_3", implementer("Spare", spare.prompt));
    expect(refused).toContain("a cancelled worker remains uncertain");
    const call = JSON.parse(/workit_worker (\{.*?\})/u.exec(refused!)![1]);
    expect(await value.host.call("workit_worker", call, LEAD)).toMatchObject({ ok: true });
    expect(await value.host.launch("call_4", implementer("Spare", spare.prompt))).toBeNull();
  });

/** An implementer at work, on a host that says when a session runs. */
const working = async () => {
  const value = await fixture();
  const { prompt } = await value.create("hotfix", "--branch", "fix/hotfix");
  value.sessions.ses_a = { parentID: LEAD, agent: "workit-implementer", time: {} };
  await value.host.run("call_1", implementer("Hotfix", prompt), "ses_a");
  const row = () => value.by("ses_a")?.data;
  const says = (text: string) => void (value.sessions.ses_a.says = text);
  return { value, row, says, host: value.host };
};
const result = (text: string) => ({
  state: "stopped",
  report: { outcome: "completed", summary: `Its last message: ${text}` },
});

test("Given a worker whose child ends without a report, Then its row says completed with the child's last answer, and a later run's answer replaces it", async () => {
  const { row, says, host } = await working();
  says("Waiting for the tests.");
  await host.ended("ses_a");
  expect(row()).toMatchObject(result("Waiting for the tests."));
  // The child wakes by itself.
  await host.began("ses_a");
  expect(row()?.state).toBe("running");
  says("Fixed in abc123.");
  await host.ended("ses_a");
  expect(row()).toMatchObject(result("Fixed in abc123."));
});

test("Given a worker that reported itself, When its child ends, Then its own report stays", async () => {
  const { row, says, host } = await working();
  expect(await host.call("workit_worker", report("mine"), "ses_a")).toMatchObject({ ok: true });
  says("Bye.");
  await host.ended("ses_a");
  expect(row()).toMatchObject({ state: "stopped", report: { summary: "mine" } });
});

test("Given a child that ended while no plugin listened, When the lead goes on after a reload, Then the row has its answer", async () => {
  const { value, row, says } = await working();
  const reloaded = await value.restart();
  says("Done.");
  Object.assign(value.sessions.ses_a, { outcome: "succeeded", time: { busy: 1, idle: 2 } });
  await reloaded.emit("session.step.started", LEAD);
  await reloaded.emit("session.step.started", LEAD);
  expect(row()).toMatchObject(result("Done."));
});

test("Given an end first seen by a launch on the same worktree, Then the ended worker's row still gets its answer", async () => {
  const { value, row, says, host } = await working();
  says("Done.");
  Object.assign(value.sessions.ses_a, { outcome: "succeeded", time: { busy: 1, idle: 2 } });
  const { prompt } = await value.create("hotfix", "--branch", "fix/hotfix");
  expect(await host.launch("call_2", implementer("Next", prompt))).toBeNull();
  await host.emit("session.step.started", LEAD);
  expect(row()).toMatchObject(result("Done."));
});

test("Given a worker the lead cancelled, When its child's run then succeeds, Then its row says no result", async () => {
  const { value, row, says, host } = await working();
  const cancel = { action: "cancel", workerId: value.by("ses_a")!.id, reason: "not needed" };
  expect(await host.call("workit_worker", cancel, LEAD)).toMatchObject({ ok: true });
  says("Done all the same.");
  await host.ended("ses_a");
  expect(row()).toMatchObject({ state: "stopped", report: null });
});

for (const outcome of ["failed", "interrupted"])
  test(`Given a child whose run ${outcome}, Then its worker stops and is not completed`, async () => {
    const { value, row, says, host } = await working();
    says("Half way.");
    Object.assign(value.sessions.ses_a, { outcome, time: { busy: 1, idle: 2 } });
    await host.emit(`session.execution.${outcome}`, "ses_a");
    expect(row()).toMatchObject({ state: "stopped", report: null });
  });

/** How a run that the child began by itself ends without a success. */
const badEnds = ["failed", "interrupted", "cancelled"] as const;
for (const end of badEnds)
  test(`Given a completed worker whose child wakes by itself, When that run is ${end}, Then the row no longer says completed, and a worker's own report stays`, async () => {
    for (const own of [false, true]) {
      const { value, row, says, host } = await working();
      if (own) await host.call("workit_worker", report("mine"), "ses_a");
      says("All done.");
      await host.ended("ses_a");
      expect(row()?.report?.summary).toBe(own ? "mine" : "Its last message: All done.");
      await host.began("ses_a");
      says("Half way.");
      const cancel = { action: "cancel", workerId: value.by("ses_a")!.id, reason: "not needed" };
      if (end === "cancelled") await host.call("workit_worker", cancel, LEAD);
      const outcome = end === "cancelled" ? "interrupted" : end;
      const { time } = value.sessions.ses_a;
      Object.assign(value.sessions.ses_a, { outcome, time: { ...time, idle: time!.busy! + 1 } });
      await host.emit(`session.execution.${outcome}`, "ses_a");
      expect(row()?.state).toBe("stopped");
      expect(row()?.report?.summary).toBe(own ? "mine" : undefined);
    }
  });

test("Given a completed worker whose child woke and failed before its start was handled, Then the row no longer says completed", async () => {
  const { value, row, says, host } = await working();
  says("All done.");
  await host.ended("ses_a");
  const idle = value.sessions.ses_a.time!.idle!;
  const time = { busy: idle + 1, idle: idle + 2 };
  Object.assign(value.sessions.ses_a, { outcome: "failed", time });
  await host.emit("session.execution.started", "ses_a");
  await host.emit("session.execution.failed", "ses_a");
  expect(row()).toMatchObject({ state: "stopped", report: null });
});

/** Made up, and in two parts so that no scanner takes it for a real one. */
const TOKEN = `ghp_${"a1B2c3D4e5F6".repeat(3)}`;

test("Given a last message with a token, also one across the cut, Then the row keeps none of it", async () => {
  for (const before of ["", `${"word ".repeat(396)}`]) {
    const { row, says, host } = await working();
    says(`${before}Used ${TOKEN} to push.`);
    await host.ended("ses_a");
    const { summary } = row()!.report!;
    expect(summary).toContain("Used ");
    expect(summary).not.toContain("ghp_");
  }
});

test("Given a token in a launch's description or in the result of a child in the foreground, Then the row keeps none of it", async () => {
  const value = await fixture();
  const { prompt } = await value.create("hotfix", "--branch", "fix/hotfix");
  const input = implementer(`Push with ${TOKEN}`, prompt);
  expect(await value.host.launch("call_1", input)).toBeNull();
  await value.host.finished("call_1", input, "ses_a", `Pushed with ${TOKEN}.`);
  expect(value.by("ses_a")?.data.report?.summary).toContain("Pushed with");
  expect(JSON.stringify(value.workers())).not.toContain("ghp_");
});

test("Given an answer of any length cut inside a character, Then the row keeps its start", async () => {
  const { row, says, host } = await working();
  says(`${"a".repeat(1998)}${"😀".repeat(2000)}`);
  await host.ended("ses_a");
  const { summary } = row()!.report!;
  expect(summary).toStartWith("Its last message: aaa");
  expect(summary.length).toBeLessThan(2100);
});

test("Given one waiting assignment, When a general agent does not name it, Then it runs without a worker and the assignment waits; When it names it by id, Then it binds and holds its worktree", async () => {
  const value = await fixture();
  const { prompt, worktree } = await value.create("hotfix", "--branch", "fix/hotfix");
  const id = value.assign("rewrite the parser");
  const mentions = `Audit how worker ${id} would rewrite the parser.\n> WORKER: ${id}`;
  await value.host.run("call_a", audit("general", mentions), "ses_a");
  expect(value.by("ses_a")).toBeUndefined();
  expect(value.workers().map((entry) => entry.data.state)).toEqual(["assigned"]);
  const named = audit("general", `WORKTREE: ${worktree}\nWORKER: ${id}\nDo it.`);
  await value.host.run("call_b", named, "ses_b");
  expect(value.by("ses_b")).toMatchObject({ id, data: { state: "running" } });
  expect(await value.host.launch("call_c", implementer("Hotfix", prompt))).toContain("is held by");
});

test("Given a general agent with a worker and one without, launched together with one title, When the second's session.created comes first, Then it does not take the worker", async () => {
  const value = await fixture();
  pastStart();
  const id = value.assign("rewrite the parser");
  const work = audit("general", `WORKER: ${id}`);
  expect(await value.host.launch("call_w", work)).toBeNull();
  expect(await value.host.launch("call_a", audit("general"))).toBeNull();
  await value.host.created("ses_a", "Audit", "general");
  expect(value.by("ses_a")).toBeUndefined();
  await value.host.started("call_a", audit("general"), "ses_a");
  await value.host.started("call_w", work, "ses_w");
  expect(value.by("ses_w")).toMatchObject({ id, data: { state: "running" } });
  expect(value.by("ses_a")).toBeUndefined();
});

test("Given ten running workers, When a launch or continuation is refused, Then the refusal has under 600 characters, three workers by id and no objective", async () => {
  const value = await fixture();
  const made = await crowd(value, 10);
  const free = await value.create("spare", "--branch", "fix/spare");
  await value.host.run("call_r", { ...audit("workit-reviewer"), prompt: "Review." }, "ses_r");
  const long = "a very long request ".repeat(40);
  const unknown = free.prompt.replace(/^WORKER: .*$/mu, `WORKER: ${"x".repeat(300)}`);
  const refusals: Record<string, string | null> = {
    unbound: await value.host.launch("c1", implementer(long, long)),
    held: await value.host.launch("c2", implementer(long, made[0].prompt)),
    unknown: await value.host.launch("c3", implementer(long, unknown)),
    judge: await value.host.launch("c4", { ...implementer(long, long), sessionID: "ses_r" }),
    invented: await value.host.launch("c5", {
      ...audit(long, long),
      model: long,
      sessionID: `ses_${long}`,
    }),
    nested: await value.host.launch("c6", audit("workit-reviewer"), made[0].child),
    elsewhere: await value.host.launch("c7", {
      ...implementer(long, free.prompt),
      sessionID: "ses_r",
    }),
  };
  const ids = Array.from({ length: 5 }, (_, index) => value.assign(`${index} ${long}`));
  refusals.ambiguous = await value.host.launch("c8", implementer("Go", "Go on."));
  for (const [index, id] of ids.entries())
    await value.host.launch(`c_${index}`, implementer(`W ${index}`, `WORKER: ${id}`));
  refusals.unsettled = await value.host.launch("c9", implementer("Go", "Go on."));
  for (const [name, refused] of Object.entries(refusals)) {
    expect(refused, name).toMatch(/^(?:recovery_required|delegation_lineage_denied): /u);
    expect(refused!.length, `${name}: ${refused}`).toBeLessThan(600);
    expect(refused, name).not.toContain("a long objective");
    const named = [...value.workers()].filter((entry) => refused!.includes(entry.id));
    expect(named.length, name).toBeLessThanOrEqual(3);
  }
  expect(refusals.unbound).toMatch(/slice-0.*; and \d+ more$/u);
  expect(refusals.ambiguous).toContain("; and 2 more");
  expect(refusals.unsettled).toContain("; and 2 more");
});

const failedJudge = { agent: "workit-verifier", description: "Verify", prompt: "Verify it." };

for (const agent of ["general", "workit-verifier"])
  test(`Given a ${agent} launch without a worker that failed, When its child appears late beside a launch of the same title and agent with one, Then it never takes that worker`, async () => {
    const value = await fixture();
    pastStart();
    const loose = agent === "general" ? audit(agent) : { ...failedJudge };
    expect(await value.host.launch("call_g", loose)).toBeNull();
    const role = agent === "general" ? "implementer" : "reviewer";
    const id = value.assign("rewrite the parser", role);
    const work = { ...loose, prompt: `WORKER: ${id}` };
    expect(await value.host.launch("call_w", work)).toBeNull();
    // OpenCode titles both children alike when a hook after this one resets the description.
    work.description = String(loose.description);
    await value.host.failed("call_g", loose);
    await value.host.created("ses_g", loose.description, agent);
    expect(value.by("ses_g")).toBeUndefined();
    await value.host.started("call_w", work, "ses_w");
    expect(value.by("ses_w")).toMatchObject({ id, data: { state: "running" } });
  });

for (const kind of ["with", "without"])
  test(`Given a launch ${kind} a worker before a plugin reload, When its child appears beside a launch of the same title made after it, Then each call's result binds its own child`, async () => {
    const value = await fixture();
    const a = await value.create("aa", "--branch", "fix/aa");
    const b = await value.create("bb", "--branch", "fix/bb");
    const id = value.assign("bb: rewrite the parser");
    const named = `WORKTREE: ${b.worktree}\nWORKER: ${id}`;
    const first = kind === "with" ? implementer("Fix", a.prompt) : { ...audit("general") };
    const next = { ...first, prompt: named };
    expect(await value.host.launch("call_1", first)).toBeNull();
    const host = await value.restart();
    expect(await host.launch("call_2", next)).toBeNull();
    await host.created("ses_a", first.description, String(first.agent));
    expect(value.by("ses_a")).toBeUndefined();
    await host.started("call_1", first, "ses_a");
    await host.started("call_2", next, "ses_b");
    expect(value.by("ses_b")?.id).toBe(id);
    expect(value.by("ses_a")?.data.assignment.scope.description).toBe(
      kind === "with" ? `WORKTREE: ${a.worktree}` : undefined,
    );
  });

test("Given a launch from before a reload that is over ten minutes old with no result, When its child appears beside a newer launch of the same title, Then it does not take the newer launch's worker", async () => {
  const value = await fixture();
  const a = await value.create("aa", "--branch", "fix/aa");
  const b = await value.create("bb", "--branch", "fix/bb");
  const first = implementer("Fix", a.prompt);
  const next = implementer("Fix", b.prompt);
  expect(await value.host.launch("call_1", first)).toBeNull();
  const host = await value.restart();
  setSystemTime(new Date(Date.now() + 11 * 60_000));
  expect(await host.launch("call_2", next)).toBeNull();
  await host.created("ses_a", "Fix", "workit-implementer");
  expect(value.by("ses_a")).toBeUndefined();
  await host.started("call_1", first, "ses_a");
  await host.started("call_2", next, "ses_b");
  for (const [child, { worktree }] of [
    ["ses_a", a],
    ["ses_b", b],
  ] as const)
    expect(value.by(child)?.data).toMatchObject({
      state: "running",
      assignment: { scope: { description: `WORKTREE: ${worktree}` } },
    });
});

test("Given two launches with one title, When another plugin puts the second's description back, Then its child does not take the first one's worker", async () => {
  const value = await fixture();
  pastStart();
  const [a, b] = [value.assign("rewrite the parser"), value.assign("rewrite the exporter")];
  const first = implementer("Fix", `WORKER: ${a}`);
  const second = implementer("Fix", `WORKER: ${b}`);
  expect(await value.host.launch("call_a", first)).toBeNull();
  expect(await value.host.launch("call_b", second)).toBeNull();
  second.description = "Fix";
  await value.host.created("ses_b", "Fix", "workit-implementer");
  expect(value.by("ses_b")).toBeUndefined();
  await value.host.started("call_b", second, "ses_b");
  await value.host.started("call_a", first, "ses_a");
  expect(value.by("ses_b")?.id).toBe(b);
  expect(value.by("ses_a")?.id).toBe(a);
});

test("Given a reviewer assignment, When a judge names an implementer that is being launched, or a second judge comes beside the first, Then each runs without a worker", async () => {
  const value = await fixture();
  const work = value.assign("rewrite the parser");
  const review = value.assign("review the parser", "reviewer");
  expect(await value.host.launch("call_w", implementer("Parser", `WORKER: ${work}`))).toBeNull();
  const naming = { ...failedJudge, prompt: `Verify the work.\nWORKER: ${work}` };
  await value.host.run("call_n", naming, "ses_n");
  expect(value.by("ses_n")).toBeUndefined();
  expect(value.workers().find((entry) => entry.id === review)?.data.state).toBe("assigned");

  const [one, two] = [{ ...failedJudge }, { ...failedJudge, description: "Verify again" }];
  expect(await value.host.launch("call_1", one)).toBeNull();
  expect(await value.host.launch("call_2", two)).toBeNull();
  await value.host.started("call_2", two, "ses_2");
  await value.host.started("call_1", one, "ses_1");
  expect(value.by("ses_1")?.id).toBe(review);
  expect(value.by("ses_2")).toBeUndefined();
  expect(value.by(`${LEAD}:ses_2`)?.data.binding).toMatchObject({ role: "reviewer" });
});

/** Runs `act` while the `nth` ledger write fails; whether that write was reached. */
const failingWrite = async (nth: number, act: () => Promise<unknown>): Promise<boolean> => {
  let writes = 0;
  const spies = (["mutateTask", "mutateTaskAndWorkspace"] as const).map((name) => {
    const write = TaskStore.prototype[name] as (...args: unknown[]) => unknown;
    return spyOn(TaskStore.prototype, name).mockImplementation(function (
      this: TaskStore,
      ...args: unknown[]
    ) {
      writes += 1;
      return (writes === nth ? failure("busy", "locked") : write.apply(this, args)) as never;
    });
  });
  try {
    await act();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return writes >= nth;
};

for (const nth of [1, 2])
  test(`Given ledger write ${nth} of an implementer launch fails, When it is refused, Then no row is left, and the same launch then works`, async () => {
    const value = await fixture();
    const { prompt } = await value.create("hotfix", "--branch", "fix/hotfix");
    let refused: string | null = null;
    await failingWrite(nth, async () => {
      refused = await value.host.launch("call_1", implementer("Hotfix", prompt));
    });
    expect(value.workers()).toHaveLength(refused === null ? 1 : 0);
    const again = refused === null ? "call_1" : "call_2";
    const input = implementer("Hotfix", prompt);
    if (refused !== null) expect(await value.host.launch(again, input)).toBeNull();
    await value.host.started(again, input, "ses_fix");
    expect(value.workers()).toHaveLength(1);
    expect(value.by("ses_fix")?.data.state).toBe("running");
  });

for (const nth of [1, 2])
  test(`Given ledger write ${nth} of a child's start fails, Then its worktree stays held, also after a restart`, async () => {
    const value = await fixture();
    const { worktree } = await value.create("hotfix", "--branch", "fix/hotfix");
    const id = value.assign("take the hotfix over");
    const input = implementer("Hotfix", `WORKTREE: ${worktree}\nWORKER: ${id}`);
    expect(await value.host.launch("call_1", input)).toBeNull();
    // The start event that follows the call's result would write again.
    const reached = await failingWrite(nth, () => value.host.started("call_1", input, "ses_one"));
    expect(reached).toBe(true);
    const second = implementer("Second", `WORKTREE: ${worktree}\nGo on.`);
    const host = await value.restart();
    for (const one of [value.host, host])
      expect(await one.launch("call_2", second)).toMatch(/is held by worker/u);
  });

test("Given a worker left on another branch's task, When its move to this branch fails half-way, Then no copy of it is left here", async () => {
  const value = await fixture();
  const id = value.assign("the old work");
  git(value.root, "switch", "-q", "-c", "feature/next");
  value.startTask();
  const input = () => implementer("Old work", `WORKER: ${id}`);
  const reached = await failingWrite(2, async () => {
    expect(await value.host.launch("call_1", input())).not.toBeNull();
  });
  expect(reached).toBe(true);
  expect(value.workers().filter((entry) => entry.data.state !== "stopped")).toEqual([]);
  expect(await value.host.launch("call_2", input())).toBeNull();
});

test("Given an implementer launched before the branch had a task, When its continuation cannot start it as a worker, Then no assigned row is left and the same call then works", async () => {
  const value = await fixture({ task: false });
  const { prompt, worktree } = await value.create("hotfix", "--branch", "fix/hotfix");
  await value.host.run("call_1", implementer("Hotfix", prompt), "ses_old");
  await value.host.ended("ses_old");
  value.startTask();
  const more = { ...implementer("More", `WORKTREE: ${worktree}\nGo on.`), sessionID: "ses_old" };
  const reached = await failingWrite(2, async () => {
    expect(await value.host.launch("call_2", more)).toContain("recovery_required");
  });
  expect(reached).toBe(true);
  expect(value.workers().filter((entry) => entry.data.state !== "stopped")).toEqual([]);
  expect(await value.host.launch("call_3", more)).toBeNull();
  expect(value.by("ses_old")?.data.state).toBe("running");
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Host = Fixture["host"];

/** `ses_a` at work, beside `ses_b`, each on its own worktree. */
const pair = async () => {
  const value = await fixture();
  const a = await value.create("aa", "--branch", "fix/aa");
  const b = await value.create("bb", "--branch", "fix/bb");
  await value.host.run("call_a", implementer("A", a.prompt), "ses_a");
  await value.host.run("call_b", implementer("B", b.prompt), "ses_b");
  return { value, prompt: a.prompt };
};

/** Runs `act` while no ledger write is taken. */
const locked = async (act: () => Promise<unknown>) => {
  const spies = (["mutateTask", "mutateTaskAndWorkspace"] as const).map((name) =>
    spyOn(TaskStore.prototype, name).mockReturnValue(failure("busy", "locked") as never),
  );
  try {
    await act();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
};

/** An end the plugin has seen while the host does not answer; the result lets the host answer. */
const slowEnd = async (value: Fixture, end: () => Promise<unknown>) => {
  let answer = () => {};
  value.host.slow.ses_a = new Promise((resolve) => (answer = resolve));
  const written = end();
  await Bun.sleep(30);
  delete value.host.slow.ses_a;
  return () => {
    answer();
    return written;
  };
};

const cancelled = async (value: Fixture, host = value.host) => {
  const cancel = { action: "cancel", workerId: value.by("ses_a")!.id, reason: "its run ended" };
  expect(await host.call("workit_worker", cancel, LEAD)).toMatchObject({ ok: true });
};
const more = { ...implementer("More", "Go on."), sessionID: "ses_a" };

/** Continues `ses_a`, lets the old end come `between` that and its start; it must run and hold its worktree. */
const runsOn = async (
  value: Fixture,
  prompt: string,
  between: () => Promise<unknown>,
  host = value.host,
) => {
  expect(await host.launch("call_more", more)).toBeNull();
  await between();
  await host.started("call_more", more, "ses_a");
  expect(value.by("ses_a")?.data.state).toBe("running");
  const rival = await host.launch("call_rival", implementer("Rival", prompt));
  expect(rival).toMatch(/is held by worker/u);
  await host.ended("ses_a");
  expect(value.by("ses_a")?.data.state).toBe("stopped");
};

test("Given an end that waits on a slow host, When the lead cancels and continues the child meanwhile, Then the old end does not stop the new run", async () => {
  const { value, prompt } = await pair();
  const answer = await slowEnd(value, () => value.host.ended("ses_a"));
  await cancelled(value);
  await runsOn(value, prompt, answer);
});

test("Given a second end of one run that waits on a slow host, When the child is continued meanwhile, Then it does not stop the new run", async () => {
  const { value, prompt } = await pair();
  await value.host.ended("ses_a");
  const answer = await slowEnd(value, () => value.host.ended("ses_a"));
  await runsOn(value, prompt, answer);
});

test("Given a foreground result that ended the run, When its end event waits on a slow host and the child is continued, Then the event does not stop the new run", async () => {
  const value = await fixture();
  const { prompt } = await value.create("aa", "--branch", "fix/aa");
  const input = implementer("A", prompt);
  expect(await value.host.launch("call_a", input)).toBeNull();
  await value.host.finished("call_a", input, "ses_a");
  expect(value.by("ses_a")?.data.report).toMatchObject({ outcome: "completed" });
  const answer = await slowEnd(value, () => value.host.ended("ses_a"));
  await runsOn(value, prompt, answer);
});

test("Given an end still owed, When the lead cancels and continues the child and another run ends, Then the owed end does not stop the new run", async () => {
  const { value, prompt } = await pair();
  await locked(() => value.host.ended("ses_a"));
  await cancelled(value);
  await runsOn(value, prompt, () => value.host.ended("ses_b"));
});

test("Given a second end the host does not answer for, When the child is continued and another run ends, Then nothing is owed that stops the new run", async () => {
  const { value, prompt } = await pair();
  await value.host.ended("ses_a");
  value.host.slow.ses_a = Promise.reject(new Error("down"));
  value.host.slow.ses_a.catch(() => {});
  await value.host.ended("ses_a");
  delete value.host.slow.ses_a;
  await runsOn(value, prompt, () => value.host.ended("ses_b"));
});

test("Given a plugin reload between an end and its write, When the new plugin continues the child, Then neither the waiting nor an owed end of the old one stops the new run", async () => {
  for (const kind of ["waiting", "owed"]) {
    const { value, prompt } = await pair();
    let late = () => value.host.ended("ses_b") as Promise<unknown>;
    if (kind === "waiting") late = await slowEnd(value, () => value.host.ended("ses_a"));
    else await locked(() => value.host.ended("ses_a"));
    const host = await value.restart();
    await cancelled(value, host);
    await runsOn(value, prompt, late, host);
  }
});

test("Given a foreground result that waits on a slow host, When the child is cancelled and continued meanwhile, Then the result does not stop the new run", async () => {
  const { value, prompt } = await pair();
  await value.host.ended("ses_a");
  await value.host.run("call_2", more, "ses_a");
  const answer = await slowEnd(value, () => value.host.finished("call_2", more, "ses_a"));
  await cancelled(value);
  await runsOn(value, prompt, answer);
});

test("Given a store no one can read when an end comes, When the child is cancelled and continued, Then the owed end does not stop the new run", async () => {
  const { value, prompt } = await pair();
  const spy = spyOn(TaskStore.prototype, "listTasks");
  spy.mockReturnValue(failure("storage_error", "unreadable"));
  await value.host.ended("ses_a");
  spy.mockRestore();
  await cancelled(value);
  await runsOn(value, prompt, () => value.host.ended("ses_b"));
});

test("Given a continuation and a plugin reload, When its call fails, Then the worker is stopped and its worktree is free", async () => {
  const { value, prompt } = await pair();
  await value.host.ended("ses_a");
  expect(await value.host.launch("call_more", more)).toBeNull();
  const host = await value.restart();
  await host.failed("call_more", more);
  expect(value.by("ses_a")?.data.state).toBe("stopped");
  expect(await host.launch("call_next", implementer("Next", prompt))).toBeNull();
});

test("Given a child from before the branch had a task that is continued before a plugin reload, When the call fails, Then its new worker is stopped", async () => {
  const value = await fixture({ task: false });
  const { prompt, worktree } = await value.create("hotfix", "--branch", "fix/hotfix");
  await value.host.run("call_1", implementer("Hotfix", prompt), "ses_a");
  await value.host.ended("ses_a");
  value.startTask();
  const input = { ...more, prompt: `WORKTREE: ${worktree}\nGo on.` };
  expect(await value.host.launch("call_2", input)).toBeNull();
  expect(value.by("ses_a")?.data.state).toBe("running");
  await (await value.restart()).failed("call_2", input);
  expect(value.by("ses_a")?.data.state).toBe("stopped");
});

for (const seen of ["before", "after"])
  test(`Given a continuation whose child starts ${seen} a plugin reload, When its call succeeds or a later one fails, Then the worker stays running until the child ends`, async () => {
    const { value } = await pair();
    await value.host.ended("ses_a");
    expect(await value.host.launch("call_more", more)).toBeNull();
    if (seen === "before") await value.host.began("ses_a");
    const host = await value.restart();
    await host.started("call_more", more, "ses_a");
    expect(value.by("ses_a")?.data.state).toBe("running");
    expect(await host.launch("call_later", more)).toBeNull();
    for (const call of ["call_later", "call_more"]) await host.failed(call, more);
    expect(value.by("ses_a")?.data.state).toBe("running");
    await host.ended("ses_a");
    expect(value.by("ses_a")?.data.state).toBe("stopped");
  });

test("Given a continuation the lead cancelled and made again, When the first call fails late, Then the second one's worker stays running", async () => {
  const { value } = await pair();
  await value.host.ended("ses_a");
  expect(await value.host.launch("call_old", more)).toBeNull();
  await cancelled(value);
  expect(await value.host.launch("call_new", more)).toBeNull();
  await value.host.failed("call_old", more);
  expect(value.by("ses_a")?.data.state).toBe("running");
});

test("Given a lead's scope line `RUN: bun test only`, When its worker is continued twice, Then the child still sees that line and none of Workit's own", async () => {
  const value = await fixture();
  const { worktree } = await value.create("hotfix", "--branch", "fix/hotfix");
  const lines = `RUN: bun test only\nWORKTREE: ${worktree}`;
  const id = value.assign("the hotfix", "implementer", LEAD, lines);
  const prompt = `WORKTREE: ${worktree}\nWORKER: ${id}`;
  await value.host.run("call_1", implementer("Hotfix", prompt), "ses_a");
  const seen = () => {
    const context = workerContextFor(value.root, "ses_a", LEAD, new Map([["ses_a", LEAD]]));
    return JSON.parse(context!).scope.description;
  };
  for (const call of ["call_2", "call_3"]) {
    await value.host.ended("ses_a");
    expect(await value.host.launch(call, more)).toBeNull();
    expect(seen()).toBe(lines);
    await value.host.started(call, more, "ses_a");
    expect(seen()).toBe(lines);
  }
  // Once the child runs, nothing of Workit's is left on the row either.
  expect(value.by("ses_a")?.data.assignment.scope.description).toBe(lines);
});

/** What the host says of a session's run. */
const RUNS = { busy: stamp - 100, idle: stamp - 101 };
const IDLE = { busy: stamp - 201, idle: stamp - 200 };
/** Past the second in which a sent message starts its run. */
const later = () => setSystemTime(new Date(Date.now() + 1_100));

/** `ses_a` continued by a call that a plugin which has since reloaded let through. */
const forgotten = async () => {
  const { value, prompt } = await pair();
  await value.host.ended("ses_a");
  value.sessions[LEAD].time = RUNS;
  value.sessions.ses_a.time = IDLE;
  expect(await value.host.launch("call_more", more)).toBeNull();
  const host = await value.restart();
  const state = () => value.by("ses_a")?.data.state;
  return { value, prompt, host, state };
};

for (const [name, queue] of [
  ["an end", (host: Host) => host.ended("ses_a")],
  ["a whole run", (host: Host) => (void host.began("ses_a"), host.ended("ses_a"))],
] as const)
  test(`Given ${name} queued behind a slow event, When the lead cancels and continues the child meanwhile, Then it does not stop the new run, and the new run's own end does`, async () => {
    const { value, prompt } = await pair();
    value.sessions.ses_a.time = RUNS;
    let answer = () => {};
    value.host.slow.ses_new = new Promise((resolve) => (answer = resolve));
    // With no agent in the event, the plugin asks the host for it.
    void value.host.created("ses_new", "New");
    await Bun.sleep(30);
    const queued = queue(value.host);
    await cancelled(value);
    await runsOn(value, prompt, () => {
      answer();
      return queued;
    });
  });

for (const [back, ran] of [
  [2_000, 1_000],
  [2_000, 60_000],
  [3_600_000, 600_000],
] as const)
  test(`Given a clock that jumps back ${back} ms after a continuation, When the child ran ${ran} ms, Then its end stops the worker`, async () => {
    const { value, prompt } = await pair();
    value.sessions.ses_a.time = RUNS;
    await value.host.ended("ses_a");
    expect(await value.host.launch("call_more", more)).toBeNull();
    const at = Date.now();
    setSystemTime(new Date(at - back));
    await value.host.started("call_more", more, "ses_a");
    setSystemTime(new Date(at - back + ran));
    await value.host.ended("ses_a");
    expect(value.by("ses_a")?.data.state).toBe("stopped");
    expect(await value.host.launch("call_next", implementer("Next", prompt))).toBeNull();
  });

test("Given a child the lead cancelled and continued while it still ran, When that run took the message and ends, Then the worker is stopped", async () => {
  const { value } = await pair();
  value.sessions.ses_a.time = RUNS;
  await cancelled(value);
  expect(await value.host.launch("call_more", more)).toBeNull();
  await value.host.accepted("call_more", more, "ses_a");
  await value.host.ended("ses_a");
  expect(value.by("ses_a")?.data.state).toBe("stopped");
});

test("Given no continuation from before the plugin started, When sessions step, start and end, Then the store is read once for them all, beside the one read that records a start or an end", async () => {
  const { value } = await pair();
  const reads = async (act: () => Promise<unknown>) => {
    const spy = spyOn(TaskStore.prototype, "listTasks");
    await act();
    const { length } = spy.mock.calls;
    spy.mockRestore();
    return length;
  };
  const host = await value.restart();
  const step = () => host.emit("session.step.started", LEAD);
  expect(await reads(step)).toBe(1);
  expect(await reads(step)).toBe(0);
  expect(await reads(() => host.emit("session.step.started", "ses_a"))).toBe(0);
  expect(await reads(() => host.began("ses_a"))).toBe(1);
  expect(await reads(() => host.ended("ses_a"))).toBe(1);
  // One this plugin lets through is no reason to look.
  expect(await host.launch("call_more", more)).toBeNull();
  await host.accepted("call_more", more, "ses_a");
  expect(await reads(step)).toBe(0);
});

for (const [name, type, session] of [
  ["the lead's next step", "session.step.started", LEAD],
  ["the end of the lead's run", "session.execution.failed", LEAD],
  ["another run's end", "session.execution.succeeded", "ses_b"],
] as const)
  for (const [says, time, ends] of [
    ["is idle", IDLE, "stopped"],
    ["runs", RUNS, "running"],
    ["is of a host that does not say", undefined, "running"],
  ] as const)
    test(`Given a continuation whose call failed while no plugin listened, When ${name} comes and its child ${says}, Then the worker is ${ends}`, async () => {
      const { value, prompt, host, state } = await forgotten();
      value.sessions.ses_a.time = time;
      await host.emit(type, session);
      expect(state()).toBe(ends);
      const next = await host.launch("call_next", implementer("Next", prompt));
      expect(next === null).toBe(ends === "stopped");
    });

test("Given a continuation stopped as forgotten, When its child starts after all, Then the same worker runs again", async () => {
  const { host, state } = await forgotten();
  await host.emit("session.step.started", LEAD);
  expect(state()).toBe("stopped");
  await host.began("ses_a");
  expect(state()).toBe("running");
});

test("Given a continuation this plugin let through, When the lead's next step comes before the child starts, Then the worker stays running", async () => {
  const { value } = await pair();
  await value.host.ended("ses_a");
  value.sessions.ses_a.time = IDLE;
  expect(await value.host.launch("call_more", more)).toBeNull();
  // The event of the step that makes the call can come after it.
  await value.host.emit("session.step.started", LEAD, {}, Date.now() - 1000);
  expect(value.by("ses_a")?.data.state).toBe("running");
  await value.host.accepted("call_more", more, "ses_a");
  await value.host.emit("session.step.started", LEAD);
  expect(value.by("ses_a")?.data.state).toBe("running");
});

test("Given a continuation whose child started while no plugin listened, When its call fails late, Then the worker stays running while the host says the child runs", async () => {
  const { value, host, state } = await forgotten();
  value.sessions.ses_a.time = RUNS;
  await host.failed("call_more", more);
  expect(state()).toBe("running");
  await host.ended("ses_a");
  expect(state()).toBe("stopped");
});

test("Given a continuation from before a plugin reload, When its call fails and the host does not answer for the child, Then the worker is stopped", async () => {
  const { host, state } = await forgotten();
  host.slow.ses_a = Promise.reject(new Error("down"));
  host.slow.ses_a.catch(() => {});
  await host.failed("call_more", more);
  expect(state()).toBe("stopped");
});

const rivalOf = (host: Host, prompt: string, id = "call_rival") =>
  host.launch(id, implementer("Rival", prompt));

/** The host's answer about `ses_a` waits while `act` begins; the result lets it come, and gives what `act` did. */
const slowAnswer = async <T>(host: Host, act: () => Promise<T>): Promise<() => Promise<T>> => {
  let answer = () => {};
  host.slow.ses_a = new Promise((resolve) => (answer = resolve));
  const done = act();
  await Bun.sleep(30);
  delete host.slow.ses_a;
  return () => {
    answer();
    return done;
  };
};

/** A call let through for `ses_a`, which runs by now. */
const launchedA = async () => {
  const value = await fixture();
  const { prompt } = await value.create("aa", "--branch", "fix/aa");
  const input = implementer("A", prompt);
  const launch = async () => {
    expect(await value.host.launch("call_a", input)).toBeNull();
    value.sessions.ses_a = {
      parentID: LEAD,
      agent: "workit-implementer",
      time: { busy: RUNS.busy },
    };
  };
  /** Its run fails at once, on a usage limit say. */
  const fails = () => {
    Object.assign(value.sessions.ses_a, {
      outcome: "failed",
      time: { busy: RUNS.busy, idle: stamp },
    });
    return value.host.emit("session.execution.failed", "ses_a");
  };
  const created = () => value.host.created("ses_a", "A", "workit-implementer");
  const state = () => value.by("ses_a")?.data.state;
  return { value, host: value.host, prompt, input, launch, fails, created, state };
};

for (const late of [false, true])
  for (const first of ["result", "creation event"])
    test(`Given a child that fails while the host's answer about it is on its way, When its ${first} comes first, ${late ? "after" : "within"} the first ten minutes, Then its row is stopped and its worktree free`, async () => {
      const { host, prompt, input, launch, fails, created, state } = await launchedA();
      if (late) pastStart();
      await launch();
      if (first === "creation event") await created();
      const answer = await slowAnswer(host, () => host.accepted("call_a", input, "ses_a"));
      if (first === "result") await created();
      await fails();
      await answer();
      expect(state()).toBe("stopped");
      expect(await rivalOf(host, prompt)).toBeNull();
    });

test("Given a child whose call had its result while the host was down, When it fails during the look of the next launch, Then that launch gets its worktree", async () => {
  const { host, prompt, input, launch, fails, state } = await launchedA();
  await launch();
  host.slow.ses_a = Promise.reject(new Error("down"));
  host.slow.ses_a.catch(() => {});
  await host.accepted("call_a", input, "ses_a");
  expect(state()).toBeUndefined();
  const answer = await slowAnswer(host, () => rivalOf(host, prompt));
  await fails();
  expect(await answer()).toBeNull();
  expect(state()).toBe("stopped");
});

for (const cancels of [false, true])
  test(`Given a child that fails during the host's answer, When the lead ${cancels ? "cancels and continues it" : "sends it more work"} before the next one, Then its worker stays for that run`, async () => {
    const { value, host, prompt, input, launch, fails, state } = await launchedA();
    await launch();
    const answer = await slowAnswer(host, () => host.accepted("call_a", input, "ses_a"));
    await fails();
    // The look after the row is written waits.
    const look = await slowAnswer(host, answer);
    expect(state()).toBe("running");
    if (cancels) await cancelled(value);
    expect(await host.launch("call_more", more)).toBeNull();
    await look();
    expect(await rivalOf(host, prompt)).toContain("is held by worker");
    await host.started("call_more", more, "ses_a");
    expect(state()).toBe("running");
    await host.ended("ses_a");
    expect(state()).toBe("stopped");
  });

for (const [name, time] of [
  ["runs on", RUNS],
  ["has not started yet", undefined],
  ["is of a host that stops answering", { busy: RUNS.busy }],
] as const)
  test(`Given a launched child that ${name}, When its call has its result, Then its worker stays running`, async () => {
    const { value, host, prompt, input, launch, state } = await launchedA();
    await launch();
    value.sessions.ses_a.time = time;
    const answer = await slowAnswer(host, () => host.accepted("call_a", input, "ses_a"));
    if (name.endsWith("answering")) {
      value.sessions.ses_a.time = { busy: RUNS.busy, idle: stamp };
      host.slow.ses_a = Promise.reject(new Error("down"));
      host.slow.ses_a.catch(() => {});
    }
    await answer();
    expect(state()).toBe("running");
    expect(await rivalOf(host, prompt)).toContain("is held by worker");
  });

/** How often `act` reads every task of the store. */
const storeReads = async (act: () => Promise<unknown>): Promise<number> => {
  const spy = spyOn(TaskStore.prototype, "listTasks");
  await act();
  const { length } = spy.mock.calls;
  spy.mockRestore();
  return length;
};

for (const says of [true, false])
  test(`Given a follow-up whose run ends before the call has its result, on a host that ${says ? "says" : "does not say"} when a session runs, Then no launch takes the worktree until the follow-up's own run ended`, async () => {
    const { value, prompt } = await pair();
    if (says) value.sessions.ses_a.time = RUNS;
    expect(await value.host.launch("call_more", more)).toBeNull();
    await value.host.ended("ses_a");
    await value.host.accepted("call_more", more, "ses_a");
    const refused = await rivalOf(value.host, prompt);
    expect(refused).toContain(says ? "has not started a run yet" : "is held by worker");
    expect(printedCalls(refused)).toMatchObject([{ sessionID: "ses_a" }]);
    await value.host.began("ses_a");
    expect(value.by("ses_a")?.data.state).toBe("running");
    expect(await rivalOf(value.host, prompt)).toContain("is held by worker");
    await value.host.ended("ses_a");
    expect(value.by("ses_a")?.data.state).toBe("stopped");
    expect(await rivalOf(value.host, prompt)).toBeNull();
  });

for (const reload of ["no", "a"])
  test(`Given a running worker that took a follow-up and ends while its lead is mid-turn, with ${reload} plugin reload, When the lead launches there, Then the first launch goes through`, async () => {
    const { value, prompt } = await pair();
    for (const id of ["ses_a", LEAD]) value.sessions[id].time = RUNS;
    expect(await value.host.launch("call_more", more)).toBeNull();
    await value.host.accepted("call_more", more, "ses_a");
    await value.host.emit("session.step.started", LEAD);
    const host = reload === "a" ? await value.restart() : value.host;
    await host.ended("ses_a");
    await host.emit("session.step.started", LEAD);
    expect(await rivalOf(host, prompt)).toBeNull();
  });

test("Given a follow-up in a running child, When the lead steps, also after a plugin reload, Then no step but a plugin's first reads the store, and its end reads it as often as any other", async () => {
  const { value } = await pair();
  for (const id of ["ses_a", "ses_b", LEAD]) value.sessions[id].time = RUNS;
  expect(await value.host.launch("call_more", more)).toBeNull();
  const step = (host: Host) => () => host.emit("session.step.started", LEAD);
  // This plugin goes before the call has its result, so the row still names it.
  const host = await value.restart();
  expect(await storeReads(step(host))).toBe(1);
  for (const _ of [1, 2, 3]) expect(await storeReads(step(host))).toBe(0);
  const plain = await storeReads(() => host.ended("ses_b"));
  expect(await storeReads(() => host.ended("ses_a"))).toBeLessThanOrEqual(plain);
});

test("Given a follow-up that came after the run it was sent to, When the plugin reloads and the lead steps on, Then its worktree stays held and its worker runs on once it starts", async () => {
  const { value, prompt } = await pair();
  value.sessions.ses_a.time = IDLE;
  expect(await value.host.launch("call_more", more)).toBeNull();
  await value.host.emit("session.execution.succeeded", "ses_a");
  const host = await value.restart();
  await host.accepted("call_more", more, "ses_a");
  for (const _ of [1, 2, 3]) await host.emit("session.step.started", LEAD);
  expect(await rivalOf(host, prompt)).toContain("has not started a run yet");
  await host.began("ses_a");
  expect(value.by("ses_a")?.data.state).toBe("running");
});

test("Given a worker that reported, When a follow-up fails after the run it was sent to ended, Then the worktree is free at once and the report is back; one that fails while that run lasts leaves the worker running", async () => {
  const { value, prompt } = await pair();
  value.sessions.ses_a.time = RUNS;
  expect(await value.host.launch("call_1", more)).toBeNull();
  await value.host.failed("call_1", more);
  expect(value.by("ses_a")?.data.state).toBe("running");
  await value.host.call("workit_worker", report("round 1"), "ses_a");
  expect(await value.host.launch("call_2", more)).toBeNull();
  await value.host.ended("ses_a");
  expect(await rivalOf(value.host, prompt)).toContain("is held by worker");
  await value.host.failed("call_2", more);
  expect(value.by("ses_a")?.data.report).toMatchObject({ summary: "round 1" });
  expect(await rivalOf(value.host, prompt)).toBeNull();
});

for (const fails of ["call_1", "call_2"])
  test(`Given two follow-ups to one worker, When ${fails} fails and the run ends, Then the other still holds the worktree`, async () => {
    const { value, prompt } = await pair();
    for (const call of ["call_1", "call_2"]) expect(await value.host.launch(call, more)).toBeNull();
    await value.host.failed(fails, more);
    await value.host.ended("ses_a");
    expect(await rivalOf(value.host, prompt)).toContain("is held by worker");
    await value.host.began("ses_a");
    expect(value.by("ses_a")?.data.state).toBe("running");
  });

/** `ses_a` with a follow-up that came too late for its run and whose own run never starts. */
const neverStarts = async () => {
  const { value, prompt } = await pair();
  value.sessions.ses_a.time = IDLE;
  value.sessions[LEAD].time = RUNS;
  expect(await value.host.launch("call_more", more)).toBeNull();
  await value.host.accepted("call_more", more, "ses_a");
  await value.host.emit("session.execution.succeeded", "ses_a");
  return { value, prompt };
};

test("Given a follow-up that starts no run, When the refused launch is sent again unchanged, Then it goes through; without a launch the lead's next run frees the worktree, and a late start runs the same worker", async () => {
  const first = await neverStarts();
  expect(await rivalOf(first.value.host, first.prompt)).toContain("launch again unchanged");
  expect(await rivalOf(first.value.host, first.prompt)).toBeNull();

  const { value } = await neverStarts();
  await value.host.emit("session.execution.succeeded", LEAD);
  expect(value.by("ses_a")?.data.state).toBe("running");
  later();
  await value.host.emit("session.execution.started", LEAD);
  expect(value.by("ses_a")?.data.state).toBe("stopped");
  await value.host.began("ses_a");
  expect(value.by("ses_a")?.data.state).toBe("running");
});

test("Given a follow-up that starts no run, When another lead launches there twice, Then it is told to make its own worktree, and then let in", async () => {
  const { value, prompt } = await neverStarts();
  value.sessions.ses_other = {};
  const other = (id: string) => value.host.launch(id, implementer("Other", prompt), "ses_other");
  expect(await other("call_o1")).toContain("workit fanout worktree create <slice>");
  expect(await other("call_o2")).toBeNull();
});

test("Given a follow-up whose result comes after a plugin reload while its run goes on, When that run ends, Then the first launch goes through", async () => {
  const { value, prompt } = await pair();
  for (const id of ["ses_a", LEAD]) value.sessions[id].time = RUNS;
  expect(await value.host.launch("call_more", more)).toBeNull();
  const host = await value.restart();
  await host.accepted("call_more", more, "ses_a");
  await host.ended("ses_a");
  expect(await rivalOf(host, prompt)).toBeNull();
});

test("Given a follow-up whose call was cut off with its lead's run, When the child has ended too, Then the worker is stopped", async () => {
  const { value, prompt } = await pair();
  for (const id of ["ses_a", LEAD]) value.sessions[id].time = RUNS;
  expect(await value.host.launch("call_more", more)).toBeNull();
  await value.host.ended("ses_a");
  expect(value.by("ses_a")?.data.state).toBe("running");
  await value.host.emit("session.execution.interrupted", LEAD);
  later();
  await value.host.emit("session.execution.started", LEAD);
  expect(value.by("ses_a")?.data.state).toBe("stopped");
  expect(await rivalOf(value.host, prompt)).toBeNull();
});

test("Given a running worker with a follow-up, When the lead cancels it, Then its worktree is free at once", async () => {
  const { value, prompt } = await pair();
  expect(await value.host.launch("call_more", more)).toBeNull();
  await value.host.accepted("call_more", more, "ses_a");
  await cancelled(value);
  expect(await rivalOf(value.host, prompt)).toBeNull();
});

test("Given a follow-up whose row cannot be written, When it is sent, Then it is refused and can be sent again unchanged", async () => {
  const { value } = await pair();
  await locked(async () => {
    expect(await value.host.launch("call_more", more)).toContain("launch again unchanged");
  });
  expect(await value.host.launch("call_more", more)).toBeNull();
});

test("Given a launch lost before a plugin reload, When the lead's own run has ended, Then a later child binds at its session.created again", async () => {
  const value = await fixture();
  const a = await value.create("aa", "--branch", "fix/aa");
  const b = await value.create("bb", "--branch", "fix/bb");
  expect(await value.host.launch("call_lost", implementer("Lost", a.prompt))).toBeNull();
  const host = await value.restart();
  pastStart();
  const next = implementer("Next", b.prompt);
  expect(await host.launch("call_next", next)).toBeNull();
  await host.created("ses_early", "Next", "workit-implementer");
  expect(value.by("ses_early")).toBeUndefined();
  await host.started("call_next", next, "ses_early");
  await host.ended("ses_early");
  await host.ended(LEAD);
  const last = implementer("Last", b.prompt);
  expect(await host.launch("call_last", last)).toBeNull();
  await host.created("ses_last", "Last", "workit-implementer");
  expect(value.by("ses_last")?.data.state).toBe("running");
});

test("Given a brief with a BINDING line and no waiting worker, When general or explore launches it, Then it runs without a worker and holds nothing", async () => {
  const value = await fixture();
  await value.plan("api");
  const { prompt } = await value.create("api");
  const brief = await cli(value.root, ["fanout", "brief", "api"]);
  expect(brief.stdout).toMatch(/^BINDING: /mu);
  for (const agent of ["general", "explore"])
    await value.host.run(`call_${agent}`, audit(agent, brief.stdout), `ses_${agent}`);
  expect(value.workers()).toHaveLength(0);
  expect(await value.host.launch("call_i", implementer("Slice api", prompt))).toBeNull();
});

test("Given one waiting implementer assignment, When a judge names it by id, or `workit-notes` or a launch with no agent does not, Then they run without it and it stays free", async () => {
  const value = await fixture();
  const id = value.assign("rewrite the parser");
  const before = value.workers();
  const inputs = [
    { ...failedJudge, prompt: `Verify the work.\nWORKER: ${id}` },
    { agent: "workit-decider", description: "Decide", prompt: `WORKER: ${id}` },
    audit("workit-notes"),
    { description: "Look", prompt: "Look around." },
  ];
  for (const [index, input] of inputs.entries())
    expect(await value.host.launch(`call_${index}`, input)).toBeNull();
  expect(value.workers()).toEqual(before);
  await value.host.run("call_w", implementer("Parser", `WORKER: ${id}`), "ses_w");
  expect(value.by("ses_w")?.id).toBe(id);
});

test("Given a worker left on another branch's task, When a launch that names it is refused, Then no row on either task changes", async () => {
  const value = await fixture();
  const { worktree } = await value.create("hotfix", "--branch", "fix/hotfix");
  const id = value.assign("the old work");
  await value.host.run("call_1", implementer("Hotfix", `WORKTREE: ${worktree}\nGo.`), "ses_i");
  const started = value.by("ses_i")!.data;
  git(value.root, "switch", "-q", "-c", "feature/next");
  value.startTask();
  const rows = () => {
    const tasks = new TaskStore(value.root).listTasks();
    return tasks.ok && tasks.data.map(({ workers }) => workers);
  };
  const before = rows();
  const wrong = Buffer.from(
    JSON.stringify({
      v: 1,
      workerId: id,
      taskKey: "00000000-0000-4000-8000-000000000000",
      repo: started.binding!.repo,
      role: "implementer",
      lead: LEAD,
    }),
  ).toString("base64url");
  for (const prompt of [`WORKTREE: ${worktree}\nWORKER: ${id}`, `BINDING: ${wrong}`])
    expect(await value.host.launch("call_x", audit("general", prompt)), prompt).not.toBeNull();
  expect(rows()).toEqual(before);
  // Let through, it moves the worker it names and leaves the one waiting here alone.
  const here = value.assign("the new work");
  await value.host.run("call_2", audit("general", `WORKER: ${id}`), "ses_g");
  expect(value.by("ses_g")?.data.assignment.objective).toBe("the old work");
  expect(value.workers().find((entry) => entry.id === here)?.data.state).toBe("assigned");
});

test("Given random blocks of launches, starts, failures and reloads in any order, Then no child is ever bound to another's worker and a result binds its own", async () => {
  // This seed meets each wrong binding of the first version of #1281 within its 20 blocks.
  let seed = 5;
  const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
  const open = async () => {
    const value = await fixture();
    const trees = [
      await value.create("aa", "--branch", "fix/aa"),
      await value.create("bb", "--branch", "fix/bb"),
    ];
    return { value, trees, host: value.host };
  };
  let { value, trees, host } = await open();
  const wrong: string[] = [];
  let bound = 0;
  let early = 0;
  for (let block = 0; block < 20; block += 1) {
    // A new repository now and then keeps the ledger, and so the test, short.
    if (block % 10 === 9) {
      setSystemTime();
      for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
      ({ value, trees, host } = await open());
    }
    const ids = [value.assign(`parser ${block}`), value.assign(`exporter ${block}`)];
    if (random() < 0.6) pastStart();
    const titles = pick([["T"], ["T", "U"], ["T", "U", "V", "W"]]);
    const kinds: Record<string, Input & { worker?: string }> = {
      tree0: { agent: "workit-implementer", prompt: trees[0].prompt },
      tree1: { agent: "workit-implementer", prompt: trees[1].prompt },
      named: { agent: "general", prompt: `WORKER: ${ids[0]}`, worker: ids[0] },
      implements: { agent: "workit-implementer", prompt: `WORKER: ${ids[1]}`, worker: ids[1] },
      quotes: { agent: "general", prompt: `Audit.\n> WORKER: ${ids[0]}` },
      reads: { agent: "explore", prompt: trees[0].prompt },
      judges: { agent: "workit-verifier", prompt: trees[0].prompt },
    };
    const calls = Object.entries(kinds)
      .toSorted(() => random() - 0.5)
      .slice(0, 2 + Math.floor(random() * 3))
      .map(([kind, { worker, ...input }]) => ({
        id: `call_${kind}_${block}`,
        child: `ses_${kind}_${block}`,
        input: { ...input, description: pick(titles) } as Input,
        worker,
        fails: random() < 0.2,
      }));
    const log: string[] = [];
    let reloaded = false;
    const check = () => {
      for (const { data, id } of value.workers()) {
        const call = calls.find(
          ({ child }) => data.session?.kind === "host" && child === data.session.handle,
        );
        if (call && call.worker !== id) wrong.push(`${log.join(" ")}: ${call.child} has ${id}`);
      }
    };
    for (const call of calls) {
      const before = new Set(value.workers().map(({ id }) => id));
      expect(await host.launch(call.id, call.input), call.id).toBeNull();
      log.push(`launch ${call.id} ${String(call.input.description)}`);
      call.worker ??= value.workers().find(({ id }) => !before.has(id))?.id;
    }
    const steps = calls
      .flatMap((call) => [
        { call, step: "created" },
        { call, step: "result" },
      ])
      .toSorted(() => random() - 0.5);
    for (const { call, step } of steps) {
      if (random() < 0.05) {
        host = await value.restart();
        reloaded = true;
        log.push("reload");
      }
      log.push(`${step} ${call.id}`);
      const agent = String(call.input.agent);
      value.sessions[call.child] ??= { parentID: LEAD, agent };
      if (step === "created") {
        await host.created(call.child, call.input.description, random() < 0.5 ? agent : undefined);
        if (value.by(call.child)) early += 1;
      } else if (call.fails) await host.failed(call.id, call.input);
      else await host.started(call.id, call.input, call.child);
      check();
      expect(wrong).toEqual([]);
    }
    for (const call of calls) {
      // Only a launch on a worktree is written on its row, so only it outlives a reload.
      if (!call.fails && call.worker && !(reloaded && /named|implements/u.test(call.id))) {
        expect(value.by(call.child)?.id, log.join(" ")).toBe(call.worker);
        bound += 1;
      }
      // It lets its worktree go for the next block.
      if (call.id.startsWith("call_tree") && value.by(call.child)) await host.ended(call.child);
    }
  }
  expect(bound).toBeGreaterThan(20);
  // The rule still binds at session.created where nothing else fits.
  expect(early).toBeGreaterThan(5);
}, 60_000);

/** Run `n` of `ses_a` starts or ends at the host, as its stamps say; the event is only queued. */
const at = (value: Fixture, host: Host, what: "starts" | "ends", n: number) => {
  const [busy, idle] = [Date.now() + 10 * n, Date.now() + 10 * n + (what === "ends" ? 5 : -5)];
  Object.assign(value.sessions.ses_a, { time: { busy, idle } });
  if (what === "ends") value.sessions.ses_a.outcome = "succeeded";
  void host.emit(`session.execution.${what === "starts" ? "started" : "succeeded"}`, "ses_a");
};

/** The event stream waits at an event of `ses_b`; the result lets it go on, until all is handled. */
const stuck = async (host: Host) => {
  let go = () => {};
  host.slow.ses_b = new Promise((resolve) => (go = resolve));
  void host.emit("session.execution.succeeded", "ses_b");
  await Bun.sleep(20);
  delete host.slow.ses_b;
  return async () => {
    go();
    await host.emit("session.updated", "ses_b");
  };
};

/** `ses_a` in its first run, on a host that says so. */
const atWork = async () => {
  const { value, prompt } = await pair();
  value.sessions.ses_a.time = { busy: Date.now() - 1000 };
  return { value, prompt, host: value.host };
};

test("Given two messages sent after a run whose end is still queued, When the first fails, Then no launch takes the worktree before or during the second one's run, and the next one after it does", async () => {
  const { value, prompt, host } = await atWork();
  const go = await stuck(host);
  at(value, host, "ends", 1);
  expect(await host.launch("call_1", more)).toBeNull();
  expect(await host.launch("call_2", more)).toBeNull();
  await host.failed("call_1", more);
  await go();
  const waits = await rivalOf(host, prompt);
  expect(waits).toContain("has not started a run yet");
  expect(waits!.length).toBeLessThan(600);
  await host.accepted("call_2", more, "ses_a");
  expect(await rivalOf(host, prompt)).toContain("has not started a run yet");
  at(value, host, "starts", 2);
  expect(await rivalOf(host, prompt)).toMatch(/is held by worker/u);
  at(value, host, "ends", 2);
  await host.emit("session.updated", "ses_a");
  expect(await rivalOf(host, prompt)).toBeNull();
});

test("Given a message that waits for its run, When the lead makes the cancel call the refusal prints, Then the worktree is free at once", async () => {
  const { value, prompt, host } = await atWork();
  const go = await stuck(host);
  at(value, host, "ends", 1);
  for (const call of ["call_1", "call_2"]) expect(await host.launch(call, more)).toBeNull();
  await host.failed("call_1", more);
  await host.accepted("call_2", more, "ses_a");
  await go();
  const printed = /workit_worker (\{.*?\})/u.exec((await rivalOf(host, prompt)) ?? "")![1];
  expect(await host.call("workit_worker", JSON.parse(printed), LEAD)).toMatchObject({ ok: true });
  expect(await rivalOf(host, prompt)).toBeNull();
});

test("Given a cancelled worker continued as its child's run ends, Then no launch takes the worktree before or during the new run", async () => {
  const { value, prompt, host } = await atWork();
  await cancelled(value);
  expect(await host.launch("call_1", more)).toBeNull();
  at(value, host, "ends", 1);
  await host.emit("session.updated", "ses_a");
  expect(await rivalOf(host, prompt)).toMatch(/is held by worker/u);
  at(value, host, "starts", 2);
  await host.accepted("call_1", more, "ses_a");
  await host.emit("session.updated", "ses_a");
  expect(await rivalOf(host, prompt)).toMatch(/is held by worker/u);
});

test("Given a follow-up and a plugin reload, When its result comes before the older events are handled, Then no launch takes the worktree of the running child", async () => {
  const { value, prompt } = await atWork();
  expect(await value.host.launch("call_1", more)).toBeNull();
  const host = await value.restart();
  const go = await stuck(host);
  at(value, host, "ends", 1);
  at(value, host, "starts", 2);
  await host.accepted("call_1", more, "ses_a");
  await go();
  expect(await rivalOf(host, prompt)).toMatch(/is held by worker/u);
});

test("Given a continuation in any tick before an end is read, When the child runs again, Then no launch takes its worktree", async () => {
  for (let ticks = 0; ticks < 9; ticks += 1) {
    const { value, prompt, host } = await atWork();
    const go = await stuck(host);
    await cancelled(value);
    at(value, host, "ends", 1);
    const answer = await slowAnswer(host, () => host.launch("call_1", more));
    const sent = (async () => {
      for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
      return answer();
    })();
    const over = go();
    expect(await sent).toBeNull();
    await over;
    at(value, host, "starts", 2);
    await host.emit("session.updated", "ses_a");
    expect([ticks, await rivalOf(host, prompt)]).toEqual([ticks, expect.any(String)]);
  }
});

test("Given a cancelled worker, When the host still shows its child busy, Then a launch is refused naming the session and how to stop it, until its run is over", async () => {
  const { value, prompt, host } = await atWork();
  await cancelled(value);
  const refused = await rivalOf(host, prompt);
  expect(refused).toContain("its session ses_a still running");
  expect(refused).toContain("open session ses_a in OpenCode and press Esc");
  // This server runs it: a cancel would not free the worktree.
  expect(refused).not.toContain('"action":"cancel"');
  expect(printedCalls(refused)).toMatchObject([{ sessionID: "ses_a" }]);
  expect(refused!.length).toBeLessThan(600);
  value.sessions.ses_a.time = { busy: 1, idle: 2 };
  expect(await rivalOf(host, prompt)).toBeNull();
});

test("Given a stopped worker whose child is idle, When a subagent of that child runs, Then a launch waits for it", async () => {
  const { value, prompt, host } = await atWork();
  at(value, host, "ends", 1);
  await host.emit("session.updated", "ses_a");
  value.sessions.ses_below = { parentID: "ses_a", time: { busy: Date.now() } };
  expect(await rivalOf(host, prompt)).toContain("a subagent of its session ses_a still running");
  value.sessions.ses_below.time = { busy: 1, idle: 2 };
  expect(await rivalOf(host, prompt)).toBeNull();
});

test("Given two stopped workers of one worktree, When a third launches, Then the host is asked once for the lead and once for each of them; a step asks nothing", async () => {
  const { value, prompt, host } = await atWork();
  at(value, host, "ends", 1);
  await host.emit("session.updated", "ses_a");
  await host.run("call_c", implementer("C", prompt), "ses_c");
  value.sessions.ses_c.time = { busy: 1, idle: 2 };
  await host.ended("ses_c");
  await host.ended("ses_b");
  host.asks.length = 0;
  await host.emit("session.step.started", LEAD);
  expect(host.asks).toEqual([]);
  expect(await rivalOf(host, prompt)).toBeNull();
  // Of an idle child its own subagents are asked for too.
  expect(host.asks.toSorted()).toEqual(["below ses_a", "below ses_c", "ses_a", "ses_c", LEAD]);
});

for (const [changes, passes] of [
  [1, true],
  [3, false],
] as const)
  test(`Given a row that changes during ${changes} of the host's answers, When a launch asks about it, Then it ${passes ? "asks again and goes through" : "is refused with what to do"}`, async () => {
    const { value, prompt, host } = await atWork();
    at(value, host, "ends", 1);
    await host.emit("session.updated", "ses_a");
    const store = new TaskStore(value.root);
    let left: number = changes;
    Object.defineProperty(host.slow, "ses_a", {
      get: () => {
        const { data } = store.listTasks() as { data: TaskRecord[] };
        if (left > 0)
          store.mutateTask(data[0].id, data[0].revision, (task, { revision }) => {
            const [first, ...others] = structuredClone(task.workers);
            first.data.assignment.objective += "!";
            return success(revision, null, { ...task, workers: [first, ...others] });
          });
        left -= 1;
      },
    });
    host.asks.length = 0;
    const refused = await rivalOf(host, prompt);
    if (passes) expect(refused).toBeNull();
    else expect(refused).toContain("changed each of the 3 times");
    if (!passes) expect(refused).toContain("launch again unchanged");
    expect(host.asks.filter((id) => id === "ses_a")).toHaveLength(passes ? 2 : 3);
  });

for (const accepted of [true, false])
  test(`Given a message to a running child whose call was ${accepted ? "accepted" : "over"} while no plugin listened, When the run ends and a launch comes at once, Then it ${accepted ? "waits for the message's run and is refused" : "goes through"}`, async () => {
    const { value, prompt } = await atWork();
    const { busy } = value.sessions.ses_a.time!;
    expect(await value.host.launch("call_1", more)).toBeNull();
    const host = await value.restart();
    // Another plugin's end stopped the worker: only the message's own line is left on its row.
    const store = new TaskStore(value.root);
    const { data } = store.listTasks() as { data: TaskRecord[] };
    store.mutateTask(data[0].id, data[0].revision, (task, { revision }) => {
      const workers = structuredClone(task.workers);
      const row = workers.find(({ id }) => id === value.by("ses_a")!.id)!;
      row.data.state = "stopped";
      // A run is awaited for a second after its message: the steps above can take longer on a slow runner.
      const kept = row.data.assignment.scope;
      kept.description = kept.description.replace(/(?<=hold:)\d+/u, String(Date.now()));
      return success(revision, null, { ...task, workers });
    });
    value.sessions.ses_a.time = { busy, idle: Date.now() };
    const rival = rivalOf(host, prompt);
    await Bun.sleep(150);
    if (accepted) value.sessions.ses_a.time = { busy: Date.now(), idle: Date.now() - 1 };
    if (accepted) expect(await rival).toContain("its session ses_a still running");
    else expect(await rival).toBeNull();
  });

test("Given a message whose run is slow to start, When the refused launch is sent again at once, Then it is refused still when that run starts meanwhile", async () => {
  const { value, prompt, host } = await atWork();
  at(value, host, "ends", 1);
  await host.emit("session.updated", "ses_a");
  expect(await host.launch("call_1", more)).toBeNull();
  const reloaded = await value.restart();
  await reloaded.accepted("call_1", more, "ses_a");
  expect(await rivalOf(reloaded, prompt)).toContain("launch again unchanged");
  const rival = rivalOf(reloaded, prompt);
  await Bun.sleep(150);
  value.sessions.ses_a.time = { busy: Date.now(), idle: Date.now() - 1 };
  expect(await rival).toContain("is held by worker");
});

test("Given a child whose server was killed, When the lead cancels it after the restart, Then its worktree is free though the host shows it busy; a later step of its run holds it until it is silent for 10 minutes and the cancel is repeated", async () => {
  const { value, prompt } = await pair();
  const busy = Date.now() - 12 * 60_000;
  value.sessions.ses_a.time = { busy, updated: Date.now() - 60_000 };
  const uptime = spyOn(process, "uptime").mockReturnValue(30);
  cleanups.push(() => uptime.mockRestore());
  const host = await value.restart();
  // A step a minute ago can be another server's, which still runs it.
  expect(await rivalOf(host, prompt)).not.toContain('"action":"cancel"');
  value.sessions.ses_a.time = { busy, updated: busy + 1000 };
  const died = (await rivalOf(host, prompt))!;
  expect(died).toContain("no step for 11 minutes");
  const order = [
    "workit fanout worktree create",
    "launch again unchanged once it is over",
    "only if no other OpenCode server is open",
    '"action":"cancel"',
  ].map((part) => died.indexOf(part));
  expect(order).toEqual(order.toSorted((a, b) => a - b));
  expect(order[0]).toBeGreaterThan(0);
  await cancelled(value, host);
  expect(await rivalOf(host, prompt)).toBeNull();
  await host.failed("call_rival", implementer("Rival", prompt));

  // Another server runs it after all.
  setSystemTime(new Date(Date.now() + 5000));
  value.sessions.ses_a.time = { busy, updated: Date.now() };
  expect(await rivalOf(host, prompt, "call_2")).not.toContain('"action":"cancel"');
  pastStart();
  const refused = await rivalOf(host, prompt, "call_2");
  expect(refused).toContain("no step for 11 minutes");
  expect(refused!.length).toBeLessThan(600);
  const printed = /workit_worker (\{.*?\})/u.exec(refused!)![1];
  expect(await host.call("workit_worker", JSON.parse(printed), LEAD)).toMatchObject({ ok: true });
  expect(await rivalOf(host, prompt, "call_3")).toBeNull();
});

test("Given a host that never answers about an ended worker, When the lead launches there, Then the row decides after two seconds", async () => {
  const { value, prompt, host } = await atWork();
  at(value, host, "ends", 1);
  await host.emit("session.updated", "ses_a");
  let answer: (error: Error) => void = () => {};
  host.slow.ses_a = new Promise((_, reject) => (answer = reject));
  const waited = Bun.sleep(10_000).then(() => "still waits");
  expect(await Promise.race([rivalOf(host, prompt), waited])).toBeNull();
  // The late answer is an error: no one may trip over it.
  answer(new Error("host gone"));
  await Bun.sleep(5);
});

test("Given a follow-up cut off with its lead's run, When the child then ends, Then the first launch goes through", async () => {
  const { value, prompt, host } = await atWork();
  value.sessions[LEAD].time = { busy: Date.now() - 2000 };
  expect(await host.launch("call_more", more)).toBeNull();
  value.sessions[LEAD].time = { busy: Date.now() - 2000, idle: Date.now() };
  await host.emit("session.execution.interrupted", LEAD);
  const { busy } = value.sessions.ses_a.time!;
  Object.assign(value.sessions.ses_a, { time: { busy, idle: Date.now() }, outcome: "succeeded" });
  void host.emit("session.execution.succeeded", "ses_a");
  await host.emit("session.updated", "ses_a");
  value.sessions[LEAD].time = { busy: Date.now() + 1, idle: Date.now() };
  await host.emit("session.step.started", LEAD);
  expect(await rivalOf(host, prompt)).toBeNull();
});

test("Given a second message the lead steps past without a result, When its child does not run, Then the worktree is free once the lead went on", async () => {
  const { value, prompt } = await atWork();
  expect(await value.host.launch("call_1", more)).toBeNull();
  const { busy } = value.sessions.ses_a.time!;
  Object.assign(value.sessions.ses_a, { time: { busy, idle: Date.now() }, outcome: "succeeded" });
  await value.host.emit("session.execution.succeeded", "ses_a");
  const host = await value.restart();
  await host.emit("session.step.started", LEAD);
  expect(await host.launch("call_2", more)).toBeNull();
  later();
  for (const type of ["step.started", "execution.succeeded", "execution.started"])
    await host.emit(`session.${type}`, LEAD);
  expect(value.by("ses_a")?.data.state).toBe("stopped");
  // The host may have had it as the lead went on: its second counts from then.
  later();
  expect(await rivalOf(host, prompt)).toBeNull();
});

/** Changes the row of `ses_a` as another plugin or an older version would. */
const rewrite = (
  value: Fixture,
  change: (row: TaskRecord["workers"][number]) => void,
  id = value.by("ses_a")!.id,
) => {
  const store = new TaskStore(value.root);
  const { data } = store.listTasks() as { data: TaskRecord[] };
  const written = store.mutateTask(data[0].id, data[0].revision, (task, { revision }) => {
    const workers = structuredClone(task.workers);
    change(workers.find((entry) => entry.id === id)!);
    return success(revision, null, { ...task, workers });
  });
  expect(written.ok).toBe(true);
};

const endsQuietly = (value: Fixture) => {
  const { busy } = value.sessions.ses_a.time!;
  Object.assign(value.sessions.ses_a, { time: { busy, idle: Date.now() }, outcome: "succeeded" });
};

for (const how of ["no plugin heard", "the store did not take", "came before a stale answer"])
  test(`Given a child whose end ${how}, When the lead launches there, Then the launch goes through at once and the old row is stopped`, async () => {
    const { value, prompt, host } = await atWork();
    if (how.startsWith("came")) {
      // The host's answer from before the end comes after it.
      const answer = await slowAnswer(host, () => host.began("ses_a"));
      endsQuietly(value);
      await answer();
    } else {
      endsQuietly(value);
      if (how.startsWith("the store"))
        await locked(() => host.emit("session.execution.succeeded", "ses_a"));
    }
    expect(value.by("ses_a")?.data.state).toBe("running");
    expect(await rivalOf(host, prompt)).toBeNull();
    expect(value.by("ses_a")?.data.state).toBe("stopped");
  });

test("Given an end the store does not take while a message to the child has no result, When the message is over and the lead goes on, Then the row is stopped and the worktree free", async () => {
  const { value, prompt, host } = await atWork();
  expect(await host.launch("call_1", more)).toBeNull();
  endsQuietly(value);
  await locked(() => host.emit("session.execution.succeeded", "ses_a"));
  await host.failed("call_1", more);
  await host.emit("session.step.started", LEAD);
  expect(value.by("ses_a")?.data.state).toBe("stopped");
  expect(await rivalOf(host, prompt)).toBeNull();
});

test("Given a running worker whose child the host never answers for, When the lead launches elsewhere, Then the launch goes through, and the event of another child is handled", async () => {
  const { value, host } = await atWork();
  const { prompt } = await value.create("cc", "--branch", "fix/cc");
  host.slow.ses_a = new Promise(() => {});
  const waited = Bun.sleep(10_000).then(() => "still waits");
  const launched = host.launch("call_c", implementer("C", prompt));
  expect(await Promise.race([launched, waited])).toBeNull();
  void host.emit("session.execution.succeeded", "ses_a");
  value.sessions.ses_b.time = { busy: RUNS.busy, idle: stamp };
  await Promise.race([host.emit("session.execution.succeeded", "ses_b"), waited]);
  expect(value.by("ses_b")?.data.state).toBe("stopped");
});

for (const [version, line] of [
  ["3.2.1", "call_1"],
  ["3.3.0, a follow-up", "follow-up:call_1"],
  ["3.3.0, a late one", "late:call_1"],
  ["3.3.0 and a lease", `call_1\nCONTINUING CALL: hold:${stamp - 60_000}:5:call_1`],
])
  test(`Given a running row of ${version}, When the child runs or has ended, Then the host decides, and the row is left clean`, async () => {
    const { value, prompt } = await atWork();
    rewrite(value, ({ data }) => {
      data.assignment.scope.description += `\nRUN: 2\nCONTINUING CALL: ${line}`;
    });
    const host = await value.restart();
    expect(await rivalOf(host, prompt)).toContain("is held by worker");
    endsQuietly(value);
    expect(await rivalOf(host, prompt)).toBeNull();
    const { state, assignment } = value.by("ses_a")!.data;
    expect(state).toBe("stopped");
    expect(assignment.scope.description).not.toMatch(/RUN:|CONTINUING CALL:/u);
  });

test("Given a host that does not say when a session runs, and a follow-up open when the run ends, When the plugin reloads and the call fails, Then the worker is stopped and its worktree free", async () => {
  const { value, prompt } = await pair();
  expect(await value.host.launch("call_more", more)).toBeNull();
  await value.host.ended("ses_a");
  expect(value.by("ses_a")?.data.state).toBe("running");
  const host = await value.restart();
  await host.failed("call_more", more);
  expect(value.by("ses_a")?.data.state).toBe("stopped");
  expect(await rivalOf(host, prompt)).toBeNull();
});

test("Given a host that does not say when a session runs, and a continuation beside a message from before a reload, When the plugin reloads again and the continuation fails, Then the worker is stopped", async () => {
  const { value } = await pair();
  setSystemTime(new Date());
  expect(await value.host.launch("call_1", more)).toBeNull();
  const second = await value.restart();
  await second.ended("ses_a");
  expect(value.by("ses_a")?.data.state).toBe("stopped");
  expect(await second.launch("call_2", more)).toBeNull();
  await (await value.restart()).failed("call_2", more);
  expect(value.by("ses_a")?.data.state).toBe("stopped");
});

/** The host's stamps of a run 3.1 hours into one tool call, on a server that is older. */
const longCall = () => {
  const uptime = spyOn(process, "uptime").mockReturnValue(5 * 3600);
  cleanups.push(() => uptime.mockRestore());
  const busy = Date.now() - 3.1 * 3_600_000;
  return { busy, updated: busy + 1000 };
};

test("Given a child this server started, 3.1 hours into one tool call, When a rival launches, the plugin reloads and the child reports, Then it keeps its worktree and its report is taken", async () => {
  const { value, prompt } = await pair();
  value.sessions.ses_a.time = longCall();
  const host = await value.restart();
  expect(await rivalOf(host, prompt)).toContain("is held by worker");
  const reloaded = await value.restart();
  for (const _ of [1, 2]) await reloaded.emit("session.step.started", LEAD);
  expect(value.by("ses_a")?.data.state).toBe("running");
  expect(await reloaded.call("workit_worker", report("done"), "ses_a")).toMatchObject({ ok: true });
});

test("Given an idle child whose own subagent is 3.1 hours into one tool call, When a rival launches, Then it waits", async () => {
  const { value, prompt } = await pair();
  value.sessions.ses_below = { parentID: "ses_a", time: longCall() };
  const host = await value.restart();
  value.sessions.ses_a.time = { busy: stamp - 100, idle: stamp - 50 };
  await host.emit("session.execution.succeeded", "ses_a");
  expect(await rivalOf(host, prompt)).toContain("a subagent of its session ses_a still running");
});

for (const state of ["running", "stopped"])
  test(`Given a ${state} worker, When the lead cancels it during the look at its child's start, Then the cancel holds`, async () => {
    const { value, host } = await atWork();
    if (state === "stopped") {
      endsQuietly(value);
      await host.emit("session.execution.succeeded", "ses_a");
    }
    value.sessions.ses_a.time = { busy: Date.now() };
    const answer = await slowAnswer(host, () => host.emit("session.execution.started", "ses_a"));
    await cancelled(value);
    await answer();
    expect(value.by("ses_a")?.data.state).toBe("stopped");
  });

/** `ses_a` in a run a second server began after this one started, with its last step `quiet` minutes ago. */
const onSecondServer = async (quiet: number) => {
  const uptime = spyOn(process, "uptime").mockReturnValue(3600);
  cleanups.push(() => uptime.mockRestore());
  const { value, prompt } = await pair();
  const host = await value.restart();
  value.sessions.ses_a.time = { busy: 1, idle: 2 };
  await host.emit("session.execution.succeeded", "ses_a");
  const updated = Date.now() - quiet * 60_000;
  value.sessions.ses_a.time = { busy: updated - 1000, idle: 2, updated };
  return { value, prompt, host };
};

for (const state of ["stopped", "running"])
  test(`Given a ${state} worker whose run died with a second server, When the lead makes the first call the refusal prints, Then the worktree is free once that run ends`, async () => {
    const { value, prompt, host } = await onSecondServer(11);
    if (state === "running") rewrite(value, (row) => void (row.data.state = "running"));
    const refused = await rivalOf(host, prompt);
    expect(refused).toContain("no step for 11 minutes");
    expect(refused).not.toContain('"action":"cancel"');
    expect(refused!.length).toBeLessThan(600);
    const [first] = printedCalls(refused);
    expect(first).toMatchObject({ sessionID: "ses_a", agent: "workit-implementer" });
    expect(await host.launch("call_more", first)).toBeNull();
    value.sessions.ses_a.time = { busy: Date.now(), idle: 2, updated: Date.now() };
    await host.accepted("call_more", first, "ses_a");
    await host.emit("session.execution.started", "ses_a");
    value.sessions.ses_a.time.idle = Date.now() + 1;
    await host.emit("session.execution.succeeded", "ses_a");
    expect(await rivalOf(host, prompt)).toBeNull();
  });

for (const state of ["stopped", "running"])
  test(`Given a ${state} worker whose child a second server runs, When a rival launches, Then the refusal names no way to stop it or to take it over`, async () => {
    const { value, prompt, host } = await onSecondServer(1);
    if (state === "running") rewrite(value, (row) => void (row.data.state = "running"));
    const refused = await rivalOf(host, prompt);
    expect(refused).toContain("its session ses_a still running");
    expect(refused).toContain("workit fanout worktree create <slice>");
    expect(refused).not.toMatch(/"action":"cancel"|"sessionID"|press Esc/u);
  });

for (const reload of [false, true])
  test(`Given a worker the lead cancelled${reload ? " before a plugin reload" : ""}, When the start of the cancelled run is handled late, Then its row stays stopped, and a later run shows as running`, async () => {
    const { value, host: first } = await atWork();
    const began = Date.now();
    value.sessions.ses_a.time = { busy: began };
    if (reload) setSystemTime(new Date(began + 2000));
    await cancelled(value);
    const host = reload ? await value.restart() : first;
    await host.emit("session.execution.started", "ses_a", {}, began);
    expect(value.by("ses_a")?.data.state).toBe("stopped");
    const next = began + 5000;
    setSystemTime(new Date(next));
    value.sessions.ses_a.time = { busy: next };
    await host.emit("session.execution.started", "ses_a", {}, next);
    expect(value.by("ses_a")?.data.state).toBe("running");
  });

/** The host's stamps of `ses_a` alone, with no event. */
const says = (value: Fixture, what: "starts" | "ends") => {
  stamp = Math.max(stamp, Date.now()) + 1;
  const time = { ...value.sessions.ses_a.time, [what === "starts" ? "busy" : "idle"]: stamp };
  Object.assign(value.sessions.ses_a, { time, ...(what === "ends" && { outcome: "succeeded" }) });
};
const wait = (ms: number) => setSystemTime(new Date(Date.now() + ms));

/** `ses_a` after its first run, its worker stopped. */
const idleA = async () => {
  const made = await atWork();
  says(made.value, "ends");
  await made.host.emit("session.execution.succeeded", "ses_a");
  expect(made.value.by("ses_a")?.data.state).toBe("stopped");
  return made;
};

/** What a rival's launch is told when the message's run starts 100 ms after it asks. */
const rivalBeforeStart = async (value: Fixture, prompt: string, id = "call_rival") => {
  const rival = rivalOf(value.host, prompt, id);
  await Bun.sleep(100);
  says(value, "starts");
  return rival;
};

for (const pause of [0, 5000])
  test(`Given a message the host takes ${pause} ms after it was let through, When a refused launch comes again before its run starts, Then it is refused again`, async () => {
    const { value, host, prompt } = await idleA();
    expect(await host.launch("call_1", more)).toBeNull();
    if (pause) wait(pause);
    await host.accepted("call_1", more, "ses_a");
    expect(await rivalOf(host, prompt)).toContain("has not started a run yet");
    expect(await rivalBeforeStart(value, prompt, "call_r2")).toContain("is held by worker");
  });

test("Given a message the host takes 5000 ms after it was let through, When two launches come before the host answers about it, Then both are refused", async () => {
  const { value, host, prompt } = await idleA();
  expect(await host.launch("call_1", more)).toBeNull();
  wait(5000);
  const answer = await slowAnswer(host, () => host.accepted("call_1", more, "ses_a"));
  expect(await rivalOf(host, prompt)).toContain("has not started a run yet");
  expect(await rivalOf(host, prompt, "call_r2")).toContain("has not started a run yet");
  await answer();
  expect(await rivalBeforeStart(value, prompt, "call_r3")).toContain("is held by worker");
});

for (const pause of [0, 5000])
  test(`Given a message let through ${pause} ms before its lead's run is cut off, When a launch comes before the message's run starts, Then it is refused`, async () => {
    const { value, host, prompt } = await idleA();
    expect(await host.launch("call_1", more)).toBeNull();
    if (pause) wait(pause);
    await host.emit("session.execution.interrupted", LEAD);
    expect(await rivalBeforeStart(value, prompt)).toContain("is held by worker");
  });

for (const slow of [0, 1_100])
  test(`Given a launch whose answer about the child comes ${slow} ms late, When a message's run started meanwhile, Then it is refused`, async () => {
    const { value, host, prompt } = await idleA();
    expect(await host.launch("call_1", more)).toBeNull();
    await host.emit("session.execution.interrupted", LEAD);
    const go = await stuck(host);
    const answer = await slowAnswer(host, () => rivalOf(host, prompt));
    says(value, "starts");
    void host.emit("session.execution.started", "ses_a");
    if (slow) await Bun.sleep(slow);
    const rival = await answer();
    await go();
    expect(rival).toContain("is held by worker");
  });

for (const late of [false, true])
  test(`Given a message a running child takes, When the host's answer to its result comes ${late ? "after" : "before"} the end of that run, Then the row is stopped`, async () => {
    const { value, host } = await atWork();
    expect(await host.launch("call_1", more)).toBeNull();
    const answer = await slowAnswer(host, () => host.accepted("call_1", more, "ses_a"));
    if (!late) await answer();
    says(value, "ends");
    await host.emit("session.execution.succeeded", "ses_a");
    await answer();
    for (const type of ["step.started", "execution.succeeded", "execution.started"]) {
      wait(2000);
      await host.emit(`session.${type}`, LEAD);
    }
    expect(value.by("ses_a")?.data.state).toBe("stopped");
  });

test("Given a message sent before the child's first run and taken after it, When a launch comes before the message's run, Then it is refused", async () => {
  const value = await fixture();
  const { host } = value;
  const { prompt } = await value.create("aa", "--branch", "fix/aa");
  const input = implementer("A", prompt);
  expect(await host.launch("call_a", input)).toBeNull();
  value.sessions.ses_a = { parentID: LEAD, agent: "workit-implementer", time: {} };
  await host.accepted("call_a", input, "ses_a");
  // The plugin's first look at its rows is over.
  await host.emit("session.step.started", LEAD);
  expect(await host.launch("call_1", more)).toBeNull();
  says(value, "starts");
  const began = await slowAnswer(host, () => host.emit("session.execution.started", "ses_a"));
  says(value, "ends");
  await host.accepted("call_1", more, "ses_a");
  await began();
  await host.emit("session.execution.succeeded", "ses_a");
  expect(await rivalOf(host, prompt)).toContain("is held by worker");
});

for (const between of [false, true])
  test(`Given a second message sent ${between ? "before" : "after"} the first one's run, When the host takes it after that run, Then a launch before its own run is refused`, async () => {
    const { value, host, prompt } = await idleA();
    expect(await host.launch("call_1", more)).toBeNull();
    if (between) expect(await host.launch("call_2", more)).toBeNull();
    await host.accepted("call_1", more, "ses_a");
    says(value, "starts");
    await host.emit("session.execution.started", "ses_a");
    says(value, "ends");
    await host.emit("session.execution.succeeded", "ses_a");
    if (!between) expect(await host.launch("call_2", more)).toBeNull();
    await host.accepted("call_2", more, "ses_a");
    expect(await rivalBeforeStart(value, prompt)).toContain("is held by worker");
  });

for (const late of [false, true])
  test(`Given two messages to a running child, When the answer to the first result comes ${late ? "after" : "before"} the second is taken, Then the second still holds the worktree`, async () => {
    const { value, host, prompt } = await atWork();
    for (const id of ["call_1", "call_2"]) expect(await host.launch(id, more)).toBeNull();
    const answer = await slowAnswer(host, () => host.accepted("call_1", more, "ses_a"));
    if (!late) await answer();
    says(value, "ends");
    await host.accepted("call_2", more, "ses_a");
    await answer();
    expect(await rivalBeforeStart(value, prompt)).toContain("is held by worker");
  });

test("Given a child that wakes by itself while the host's idle answer is on its way, When that answer comes a second later, Then its worker runs and its report is taken", async () => {
  const { value, host } = await atWork();
  says(value, "ends");
  const answer = await slowAnswer(host, () => host.emit("session.execution.succeeded", "ses_a"));
  says(value, "starts");
  const began = host.emit("session.execution.started", "ses_a");
  await Bun.sleep(1_100);
  void answer();
  await began;
  expect(value.by("ses_a")?.data.state).toBe("running");
  expect(await host.call("workit_worker", report("done"), "ses_a")).toMatchObject({ ok: true });
});

test("Given two messages the host has while their results are lost, When the first one's run is over, Then a launch before the second one's run is refused", async () => {
  const { value, host, prompt } = await idleA();
  for (const id of ["call_1", "call_2"]) expect(await host.launch(id, more)).toBeNull();
  says(value, "starts");
  const began = Date.now();
  says(value, "ends");
  await Bun.sleep(5);
  await host.emit("session.execution.interrupted", LEAD);
  // The first run's start is handled only now.
  await host.emit("session.execution.started", "ses_a", {}, began);
  expect(await rivalBeforeStart(value, prompt)).toContain("is held by worker");
});

test("Given a message whose run starts and ends while the host answers about its result, When both are handled first, Then the row is stopped", async () => {
  const { value, host } = await idleA();
  expect(await host.launch("call_1", more)).toBeNull();
  says(value, "starts");
  const answer = await slowAnswer(host, () => host.accepted("call_1", more, "ses_a"));
  await host.emit("session.execution.started", "ses_a");
  says(value, "ends");
  await host.emit("session.execution.succeeded", "ses_a");
  await answer();
  expect(value.by("ses_a")?.data.state).toBe("stopped");
});

test("Given a message cut off with its lead's run, When another one's run starts and ends within its second, Then the row is stopped", async () => {
  const { value, host } = await idleA();
  expect(await host.launch("call_1", more)).toBeNull();
  await host.emit("session.execution.interrupted", LEAD);
  expect(await host.launch("call_2", more)).toBeNull();
  await host.accepted("call_2", more, "ses_a");
  says(value, "starts");
  const began = Date.now();
  says(value, "ends");
  await host.emit("session.execution.started", "ses_a", {}, began);
  await host.emit("session.execution.succeeded", "ses_a");
  expect(value.by("ses_a")?.data.state).toBe("stopped");
});
