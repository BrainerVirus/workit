// #1244: on OpenCode a lead launches and continues Workit subagents with no
// separate workit_worker call. Every case runs the plugin's registered hooks
// with the payloads OpenCode sends (a background `subagent` result, a child
// whose directory is the lead's checkout, an `outcome` that keeps the last
// run's value while the child runs again) on worktrees the CLI really makes.
import "@/test/shared/state-isolation";
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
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
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

const LEAD = "ses_lead";
type Session = { parentID?: string; outcome?: string };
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
  const emit = (type: string, sessionID: string) =>
    new Promise<void>((resolve) => {
      settled = resolve;
      queue.push({ type, data: { sessionID } });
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
  /** The call's result as OpenCode 2 gives it: the child works in the background. */
  const started = async (id: string, input: Input, child: string) => {
    sessions[child] ??= { parentID: LEAD };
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
  return { call, launch, started, failed, ended, run };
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
    const made = core(LEAD).task(
      taskStartRequest({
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

test("Given an implementer launched before the branch had a task, When the lead continues it, Then it is assigned on its worktree; after a restart the refusal asks for the WORKTREE line, which passes", async () => {
  const value = await fixture({ task: false });
  const made = {
    a: await value.create("early-a", "--branch", "fix/early-a"),
    b: await value.create("early-b", "--branch", "fix/early-b"),
  };
  await value.host.run("call_a", implementer("Early a", made.a.prompt), "ses_a");
  await value.host.run("call_b", implementer("Early b", made.b.prompt), "ses_b");
  for (const child of ["ses_a", "ses_b"]) await value.host.ended(child);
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
  const refused = await restarted.launch("call_b2", more("ses_b", "Fix one case."));
  expect(refused).toContain("for another round of an implementer, repeat this same call with");
  expect(refused).not.toContain("workit-verifier");
  const input = more("ses_b", `WORKTREE: ${made.b.worktree}\nFix one case.`);
  await restarted.run("call_b3", input, "ses_b");
  expect((await restarted.call("workit_worker", report("fixed"), "ses_b")).ok).toBe(true);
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
