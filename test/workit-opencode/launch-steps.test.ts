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
  test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { TaskStore, WorkitCore, type TaskRecord } from "@/packages/workit-core/src/core";
import definition from "@/packages/workit-opencode/src/v2/plugin";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { scope, taskStartRequest } from "../workit-core/task-fixtures";

setDefaultTimeout(30_000);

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
type Session = { parentID?: string; outcome?: string; agent?: string };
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

/** One plugin process on `root`, over the host's session table. */
const plugin = async (root: string, sessions: Record<string, Session>) => {
  const tools = new Map<string, any>();
  const hooks = new Map<string, (event: any) => Promise<void>>();
  const queue: unknown[] = [];
  let settled = () => {};
  const noop = async () => ({ dispose: async () => {} });
  const editor = { list: () => [], add: () => {}, get: () => undefined, update: () => {} };
  const teardown = await definition.setup({
    location: { directory: root },
    session: {
      get: async ({ sessionID }: { sessionID: string }) =>
        sessions[sessionID]
          ? { id: sessionID, ...sessions[sessionID], location: { directory: root } }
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
  const emit = (type: string, sessionID: string, data: Input = {}) =>
    new Promise<void>((resolve) => {
      settled = resolve;
      queue.push({ type, data: { sessionID, ...data } });
    });
  const call = async (name: string, input: unknown, sessionID: string) =>
    JSON.parse((await tools.get(name).execute(input, { sessionID })).content ?? "null");
  const launch = async (id: string, input: Input, sessionID = LEAD): Promise<string | null> => {
    try {
      await hooks.get("execute.before")!({ tool: "subagent", sessionID, id, input });
      return null;
    } catch (error) {
      return (error as Error).message;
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
  const began = (child: string) => emit("session.execution.started", child);
  /** The call's result as OpenCode 2 gives it: the child works in the background. */
  const started = async (id: string, input: Input, child: string) => {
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
    await emit("session.execution.started", child);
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
  const ended = async (child: string) => {
    sessions[child].outcome = "succeeded";
    await emit("session.execution.succeeded", child);
  };
  /** Launches and starts `child`; fails the test on a refusal. */
  const run = async (id: string, input: Input, child: string) => {
    expect(await launch(id, input)).toBeNull();
    await started(id, input, child);
  };
  return { call, launch, created, began, started, failed, ended, run };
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
  const assign = (objective: string, role = "implementer", actor = LEAD): string => {
    const made = core(actor).worker({
      schemaVersion: 1,
      action: "assign",
      taskId,
      assignment: {
        role,
        objective,
        scope: scope({ paths: ["."] }),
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

test("Given a follow-up sent while the implementer runs, When its next run starts after the last one ended, Then the same worker runs and reports; a start nobody asked for reopens nothing", async () => {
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
  await value.host.began("ses_fix");
  expect(value.by("ses_fix")?.data).toMatchObject({
    state: "stopped",
    report: { summary: "round 2" },
  });
});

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
  const general = { agent: "general", description: "Slice api", prompt: api.prompt };
  await value.host.run("call_api", general, "ses_api");
  await value.host.run("call_web", implementer("Slice web", web.prompt), "ses_web");
  const judge = { agent: "workit-reviewer", description: "Review", prompt: api.prompt };
  await value.host.run("call_r", judge, "ses_r");
  for (const host of [value.host, await value.restart()]) {
    const refusals = {
      unbound: await host.launch("call_1", implementer("Fix round", "Fix the open findings.")),
      held: await host.launch("call_2", implementer("Fix round", api.prompt)),
      judge: await host.launch("call_3", { ...implementer("Fix", "Fix it."), sessionID: "ses_r" }),
      invented: await host.launch("call_4", { prompt: "Go on.", sessionID: "ses_none" }),
    };
    const printed = Object.values(refusals).map(printedCalls);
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
  const id = value.assign("review the hotfix", "reviewer");
  const judge = { agent: "workit-verifier", description: "Verify", prompt: "Verify it." };
  expect(await value.host.launch("call_v", judge)).toBeNull();
  await value.host.created("ses_v", "Verify", "workit-verifier");
  expect(value.by("ses_v")).toMatchObject({ id, data: { state: "running" } });
});

test("Given an explore launch with a WORKTREE line, Then Workit assigns it no worker, and once assigned by the printed call it runs and never holds the worktree, also when continued", async () => {
  const value = await fixture();
  const { prompt, worktree } = await value.create("hotfix", "--branch", "fix/hotfix");
  const look = {
    agent: "explore",
    description: "Map the parser",
    prompt: `WORKTREE: ${worktree}\nMap the parser.`,
  };
  const own = value.assign("something else entirely");
  const refused = await value.host.launch("call_e", look);
  expect(value.workers()).toHaveLength(1);
  const assign = JSON.parse(/workit_worker (\{"action":"assign".*?\})/u.exec(refused ?? "")![1]);
  expect(assign).toMatchObject({ role: "investigator", objective: "Map the parser" });
  expect((await value.host.call("workit_worker", assign, LEAD)).ok).toBe(true);
  await value.host.run("call_e2", look, "ses_e");
  expect(value.by("ses_e")?.data.assignment.role).toBe("investigator");

  await value.host.run("call_i", implementer("Hotfix", prompt), "ses_i");
  expect(value.by("ses_i")?.data.state).toBe("running");
  await value.host.ended("ses_e");
  await value.host.run("call_e3", { ...look, sessionID: "ses_e" }, "ses_e");
  expect(value.by("ses_e")?.data.state).toBe("running");
  await value.host.ended("ses_i");
  expect(await value.host.launch("call_i2", implementer("Fix round", prompt))).toBeNull();
  expect(value.workers().find((entry) => entry.id === own)?.data.state).toBe("assigned");
});
