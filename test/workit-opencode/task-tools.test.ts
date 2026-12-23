import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TaskStore, WorkitCore, success } from "@/packages/workit-core/src/core";
import { taskStartRequest } from "@/test/workit-core/task-fixtures";
import { createWorkitTools } from "@/packages/workit-opencode/src/tools/workit";
import definition from "@/packages/workit-opencode/src/v2/plugin";

const decisionFixture = (actor: string) => {
  const root = mkdtempSync(join(tmpdir(), `workit-opencode-decision-${actor}-`));
  const store = new TaskStore(root);
  const core = new WorkitCore(store, {
    root,
    caller: { host: "opencode", actor },
    capabilities: [],
    constraints: [],
    now: "2026-01-01T00:00:00Z",
  });
  const started = core.task(taskStartRequest());
  if (!started.ok) throw new Error(started.error);
  const task = store.readTask((started.data as { id: string }).id);
  const workspace = store.readWorkspace();
  if (!task.ok || !workspace.ok || !workspace.data) throw new Error("decision fixture failed");
  const tools = createWorkitTools({
    client: { session: { get: async () => ({ data: { id: actor, directory: root } }) } },
  }) as any;
  return {
    root,
    actor,
    task: task.data,
    workspace: workspace.data,
    tools,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
};

test("OpenCode context.read returns Git context without approval or Workit writes", async () => {
  const root = mkdtempSync(join(tmpdir(), "workit-opencode-context-read-"));
  try {
    for (const args of [
      ["init", "-q"],
      ["config", "user.email", "test@example.invalid"],
      ["config", "user.name", "Workit Test"],
    ])
      spawnSync("git", args, { cwd: root });
    writeFileSync(join(root, "fixture.txt"), "fixture\n");
    spawnSync("git", ["add", "fixture.txt"], { cwd: root });
    spawnSync("git", ["commit", "-qm", "fixture"], { cwd: root });
    const before = spawnSync("git", ["status", "--porcelain=v1"], {
      cwd: root,
      encoding: "utf8",
    }).stdout;
    const tools = createWorkitTools();
    const result = await (tools as any).workit_context.execute(
      { kind: "git" },
      { directory: root, sessionID: "context-read" },
    );
    const value = JSON.parse(typeof result === "string" ? result : result.output);
    expect(value).toMatchObject({
      ok: true,
      data: { kind: "git", context: { workspace_root: root } },
    });
    expect(typeof value.data.context.branch).toBe("string");
    expect(
      spawnSync("git", ["status", "--porcelain=v1"], { cwd: root, encoding: "utf8" }).stdout,
    ).toBe(before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenCode context.read release includes a deterministic draft without writing", async () => {
  const root = mkdtempSync(join(tmpdir(), "workit-opencode-release-context-"));
  try {
    for (const args of [
      ["init", "-q"],
      ["config", "user.email", "test@example.invalid"],
      ["config", "user.name", "Workit Test"],
    ])
      spawnSync("git", args, { cwd: root });
    writeFileSync(join(root, "initial.txt"), "initial\n");
    spawnSync("git", ["add", "initial.txt"], { cwd: root });
    spawnSync("git", ["commit", "-qm", "fixture"], { cwd: root });
    writeFileSync(join(root, "release.txt"), "release\n");
    spawnSync("git", ["add", "release.txt"], { cwd: root });
    spawnSync("git", ["commit", "-qm", "release candidate"], { cwd: root });
    const before = spawnSync("git", ["status", "--porcelain=v1"], {
      cwd: root,
      encoding: "utf8",
    }).stdout;
    const tools = createWorkitTools() as any;
    const result = await tools.workit_context.execute(
      { kind: "release", range: "HEAD~1...HEAD" },
      { directory: root, sessionID: "release-context" },
    );
    const value = JSON.parse(typeof result === "string" ? result : result.output);
    expect(value).toMatchObject({ ok: true, data: { kind: "release" } });
    expect(value.data.context).toContain("## Release Notes Draft");
    expect(value.data.context).toContain("release candidate");
    expect(value.data.context).toContain("release.txt");
    expect(
      spawnSync("git", ["status", "--porcelain=v1"], { cwd: root, encoding: "utf8" }).stdout,
    ).toBe(before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenCode context.read rejects option-like ranges before invoking Git", async () => {
  const root = mkdtempSync(join(tmpdir(), "workit-opencode-context-range-"));
  const injected = join(tmpdir(), `workit-context-output-${process.pid}`);
  rmSync(injected, { force: true });
  try {
    for (const args of [
      ["init", "-q"],
      ["config", "user.email", "test@example.invalid"],
      ["config", "user.name", "Workit Test"],
    ])
      spawnSync("git", args, { cwd: root });
    writeFileSync(join(root, "fixture.txt"), "fixture\n");
    spawnSync("git", ["add", "fixture.txt"], { cwd: root });
    spawnSync("git", ["commit", "-qm", "fixture"], { cwd: root });
    const tools = createWorkitTools() as any;
    const result = await tools.workit_context.execute(
      { kind: "changelog", range: `--output=${injected}` },
      { directory: root, sessionID: "context-range" },
    );
    expect(JSON.parse(typeof result === "string" ? result : result.output)).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
    expect(existsSync(injected)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(injected, { force: true });
  }
});

test("OpenCode context.read reports Git capability failure for a non-repository", async () => {
  const root = mkdtempSync(join(tmpdir(), "workit-opencode-context-nonrepo-"));
  try {
    const tools = createWorkitTools() as any;
    const result = await tools.workit_context.execute(
      { kind: "git" },
      { directory: root, sessionID: "context-nonrepo" },
    );
    expect(JSON.parse(typeof result === "string" ? result : result.output)).toMatchObject({
      ok: false,
      code: "capability_unavailable",
      details: { capability: "git" },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("context rejects mutation-shaped arguments without Git or Workit effects", async () => {
  const root = mkdtempSync(join(tmpdir(), "workit-opencode-context-mutation-"));
  try {
    for (const args of [
      ["init", "-q"],
      ["config", "user.email", "test@example.invalid"],
      ["config", "user.name", "Workit Test"],
    ])
      spawnSync("git", args, { cwd: root });
    writeFileSync(join(root, "fixture.txt"), "fixture\n");
    spawnSync("git", ["add", "fixture.txt"], { cwd: root });
    spawnSync("git", ["commit", "-qm", "fixture"], { cwd: root });
    const before = spawnSync("git", ["status", "--porcelain=v1"], {
      cwd: root,
      encoding: "utf8",
    }).stdout;
    const tools = createWorkitTools() as any;
    const result = await tools.workit_context.execute(
      { kind: "git", operation: "git.commit", payload: { message: "must-not-run" } },
      { directory: root, sessionID: "context-mutation" },
    );
    expect(JSON.parse(typeof result === "string" ? result : result.output)).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
    expect(
      spawnSync("git", ["status", "--porcelain=v1"], { cwd: root, encoding: "utf8" }).stdout,
    ).toBe(before);
    expect(existsSync(join(root, ".workit"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenCode YouTrack context reads a fixed file without migration or secret fields", async () => {
  const root = mkdtempSync(join(tmpdir(), "workit-opencode-context-youtrack-"));
  const configHome = mkdtempSync(join(tmpdir(), "workit-opencode-config-"));
  const previous = {
    xdg: process.env.XDG_CONFIG_HOME,
    direct: process.env.WORKIT_YOUTRACK_CONFIG,
    toolkit: process.env.WORKIT_CONFIG,
    toolkitDir: process.env.WORKIT_CONFIG_DIR,
  };
  try {
    delete process.env.WORKIT_YOUTRACK_CONFIG;
    delete process.env.WORKIT_CONFIG;
    delete process.env.WORKIT_CONFIG_DIR;
    process.env.XDG_CONFIG_HOME = configHome;
    const current = join(configHome, "workit");
    mkdirSync(current, { recursive: true });
    writeFileSync(
      join(current, "youtrack.json"),
      JSON.stringify({
        baseUrl: "https://youtrack.example.test",
        tokenFile: "secret.token",
        hidden: "do-not-return",
      }),
    );
    const tools = createWorkitTools() as any;
    const result = await tools.workit_context.execute(
      { kind: "youtrack", mode: "meetings" },
      { directory: root, sessionID: "context-youtrack" },
    );
    const value = JSON.parse(typeof result === "string" ? result : result.output);
    expect(value).toMatchObject({
      ok: true,
      data: { context: { config: { baseUrl: "https://youtrack.example.test" } } },
    });
    expect(JSON.stringify(value)).not.toContain("secret.token");
    expect(JSON.stringify(value)).not.toContain("do-not-return");
  } finally {
    if (previous.xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous.xdg;
    if (previous.direct === undefined) delete process.env.WORKIT_YOUTRACK_CONFIG;
    else process.env.WORKIT_YOUTRACK_CONFIG = previous.direct;
    if (previous.toolkit === undefined) delete process.env.WORKIT_CONFIG;
    else process.env.WORKIT_CONFIG = previous.toolkit;
    if (previous.toolkitDir === undefined) delete process.env.WORKIT_CONFIG_DIR;
    else process.env.WORKIT_CONFIG_DIR = previous.toolkitDir;
    rmSync(root, { recursive: true, force: true });
    rmSync(configHome, { recursive: true, force: true });
  }
});

test("OpenCode YouTrack context rejects spec and plan paths outside the workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "workit-opencode-context-youtrack-root-"));
  const outside = mkdtempSync(join(tmpdir(), "workit-opencode-context-youtrack-outside-"));
  const configPath = join(root, "youtrack.json");
  const outsideSpec = join(outside, "spec.md");
  const link = join(root, "linked-spec.md");
  const previous = process.env.WORKIT_YOUTRACK_CONFIG;
  try {
    writeFileSync(
      configPath,
      JSON.stringify({ baseUrl: "https://youtrack.example.test", greetings: { morning: "hello" } }),
    );
    writeFileSync(outsideSpec, "**YouTrack:** NSR-40\n");
    symlinkSync(outsideSpec, link);
    process.env.WORKIT_YOUTRACK_CONFIG = configPath;
    const tools = createWorkitTools() as any;
    for (const specPath of [outsideSpec, "linked-spec.md"]) {
      const result = await tools.workit_context.execute(
        { kind: "youtrack", specPath },
        { directory: root, sessionID: "context-youtrack-boundary" },
      );
      expect(JSON.parse(typeof result === "string" ? result : result.output)).toMatchObject({
        ok: false,
        code: "capability_unavailable",
      });
    }
  } finally {
    if (previous === undefined) delete process.env.WORKIT_YOUTRACK_CONFIG;
    else process.env.WORKIT_YOUTRACK_CONFIG = previous;
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("stated design choices need no receipt and never authorize an action", async () => {
  const fixture = decisionFixture("stated-choice");
  try {
    const record = (purpose: "design" | "action", callRef: string) =>
      fixture.tools.workit_decision.execute(
        {
          schemaVersion: 1,
          action: "record",
          taskId: fixture.task.id,
          expectedRevision: fixture.task.revision,
          purpose,
          binding: {
            taskId: fixture.task.id,
            workspaceId: fixture.workspace.id,
            scope: fixture.task.intent.data.scope,
            presented: "Take the second approach?",
            contentRefs: [],
            statedChoice: { ref: callRef, text: "take the second one" },
          },
          response: "stated",
          requirementIds: [],
        },
        { directory: fixture.root, sessionID: fixture.actor },
      );
    const stated = await record("design", "design-choice");
    expect(JSON.parse(typeof stated === "string" ? stated : stated.output)).toMatchObject({
      ok: true,
    });
    const action = await record("action", "action-choice");
    expect(JSON.parse(typeof action === "string" ? action : action.output).ok).toBe(false);
  } finally {
    fixture.cleanup();
  }
});

/** The real V2 plugin on a fake host: `ses_lead` owns a task, `ses_child` is its unbound child. */
const plugin = async () => {
  const root = mkdtempSync(join(tmpdir(), "workit-opencode-replay-"));
  for (const args of [
    ["init", "-q", "-b", "feature/replay"],
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base"],
  ])
    spawnSync("git", args, { cwd: root, timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] });
  const registered = new Map<string, any>();
  const parents: Record<string, string | undefined> = {
    ses_lead: undefined,
    ses_child: "ses_lead",
  };
  const noop = async () => ({ dispose: async () => {} });
  const editor = {
    list: () => [],
    get: () => undefined,
    add: (tool: any) => void registered.set(tool.name, tool),
    update: () => {},
    remove: () => {},
  };
  const domain = {
    list: async () => ({ data: [] }),
    transform: async (fn: (value: unknown) => void) => {
      fn(editor);
      return { dispose: async () => {} };
    },
    hook: noop,
  };
  const teardown = await definition.setup({
    location: { directory: root },
    session: {
      get: async ({ sessionID }: { sessionID: string }) =>
        sessionID in parents
          ? { id: sessionID, parentID: parents[sessionID], location: { directory: root } }
          : null,
      hook: noop,
      context: async () => [],
      synthetic: async () => {},
    },
    skill: domain,
    command: domain,
    permission: { hook: noop },
    tool: domain,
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
  } as never);
  const call = async (name: string, input: unknown, sessionID = "ses_lead") =>
    JSON.parse((await registered.get(name).execute(input, { sessionID })).content);
  return {
    root,
    call,
    cleanup: () => {
      if (typeof teardown === "function") void teardown();
      rmSync(root, { recursive: true, force: true });
    },
  };
};

const SHA = "0535e17c9bdc94c5f93f6078c34f08973fa2b38c";
const RECORD = { action: "record", claim: "c", consequence: "q", paths: ["src"] };

test("Given each finding record payload OpenCode agents had refused, When replayed through the plugin, Then it is recorded open and the result names every ignored field", async () => {
  const host = await plugin();
  try {
    const seed = await host.call("workit_finding", RECORD);
    expect(seed.ok, JSON.stringify(seed)).toBe(true);
    expect(seed).not.toHaveProperty("notes");
    for (const [extra, ignored] of [
      [{ candidateId: SHA }, ["candidateId"]],
      [
        { candidateId: SHA.slice(0, 12), scope: "the retry loop", refs: ["src/a.ts"] },
        ["candidateId"],
      ],
      [{ candidateId: "0535171" }, ["candidateId"]],
      [{ candidateId: "e2e-0535e17" }, ["candidateId"]],
      [{ candidateId: SHA, disposition: "open" }, ["candidateId", "disposition"]],
      [
        { disposition: "open", reason: "seen in review", refs: ["src/a.ts"] },
        ["disposition", "reason"],
      ],
      [{ disposition: "deferred", reason: "later" }, ["disposition", "reason"]],
      [{ reason: "seen in review" }, ["reason"]],
      [
        {
          taskId: "",
          candidateId: "",
          scope: "",
          findingId: "",
          evidenceIds: [],
          expectedRevision: "",
        },
        ["taskId", "candidateId", "scope", "findingId", "evidenceIds", "expectedRevision"],
      ],
    ] as [Record<string, unknown>, string[]][])
      for (const session of ["ses_lead", "ses_child"]) {
        const result = await host.call("workit_finding", { ...RECORD, ...extra }, session);
        const label = `${session} ${JSON.stringify(extra)} ${JSON.stringify(result)}`;
        expect(result.ok, label).toBe(true);
        expect(result.data.data, label).toMatchObject({
          claim: "c",
          scope: { paths: ["src"] },
          candidateId: null,
          disposition: "open",
        });
        for (const name of ignored) expect(result.notes.join("; "), label).toContain(name);
      }
    const missing = await host.call("workit_finding", {
      action: "record",
      claim: "c",
      candidateId: SHA,
    });
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("finding record requires consequence");
  } finally {
    host.cleanup();
  }
});

test("Given a child that sends an empty taskId on a branch with no task, When it records, Then no task is created", async () => {
  const host = await plugin();
  try {
    const refused = await host.call("workit_finding", { ...RECORD, taskId: "" }, "ses_child");
    expect(refused).toMatchObject({ ok: false, code: "not_found" });
    const tasks = new TaskStore(host.root).listTasks();
    expect(tasks.ok && tasks.data).toEqual([]);
    expect((await host.call("workit_finding", { ...RECORD, taskId: "" })).ok).toBe(true);
  } finally {
    host.cleanup();
  }
});

test("Given a resolve with a short evidence id, When replayed, Then it resolves; with none or an unknown one, the refusal shows the call that works", async () => {
  const host = await plugin();
  try {
    const finding = await host.call("workit_finding", RECORD);
    const evidence = await host.call("workit_evidence", {
      action: "record",
      kind: "check",
      claim: "fixed",
      result: "passed",
      exitCode: 0,
    });
    expect(evidence.ok, JSON.stringify(evidence)).toBe(true);
    const resolve = {
      action: "resolve",
      findingId: finding.data.id.slice(0, 8),
      disposition: "fixed",
      reason: "done",
    };
    for (const evidenceIds of [undefined, ["deadbeef"]]) {
      const refused = await host.call("workit_finding", { ...resolve, evidenceIds });
      expect(refused.ok).toBe(false);
      const example = JSON.parse(/Example: (\{.*\})$/.exec(refused.error)![1]);
      expect(example).toMatchObject({
        findingId: finding.data.id,
        evidenceIds: [evidence.data.id],
      });
    }
    const done = await host.call("workit_finding", {
      ...resolve,
      evidenceIds: [evidence.data.id.slice(0, 8)],
    });
    expect(done.ok, JSON.stringify(done)).toBe(true);
    expect(done.data.data).toMatchObject({
      disposition: "fixed",
      resolution: { evidenceIds: [evidence.data.id] },
    });
  } finally {
    host.cleanup();
  }
});

test("Given an assign with a workerId and a git SHA, When replayed, Then the worker is assigned unpinned and the result names both", async () => {
  const host = await plugin();
  try {
    const assigned = await host.call("workit_worker", {
      action: "assign",
      workerId: "slice-a",
      role: "implementer",
      objective: "build slice-a",
      paths: ["src"],
      stoppingCondition: "report",
      candidateId: SHA,
    });
    expect(assigned.ok, JSON.stringify(assigned)).toBe(true);
    expect(assigned.data.id).not.toBe("slice-a");
    expect(assigned.data.data.assignment.candidateId).toBeNull();
    expect(assigned.notes.join("; ")).toContain("workerId");
    expect(assigned.notes.join("; ")).toContain(SHA);
  } finally {
    host.cleanup();
  }
});

test("Given an assign with an empty paths list, When replayed, Then the worker gets no path, never the whole checkout", async () => {
  const host = await plugin();
  try {
    const assign = {
      action: "assign",
      role: "implementer",
      objective: "build slice-a",
      stoppingCondition: "report",
    };
    for (const paths of [[], ""]) {
      const assigned = await host.call("workit_worker", { ...assign, paths });
      expect(assigned.ok, JSON.stringify(assigned)).toBe(true);
      expect(assigned.data.data.assignment.scope.paths).toEqual([]);
    }
    const refused = await host.call("workit_worker", { ...assign, paths: [""] });
    expect(refused).toMatchObject({ ok: false, code: "invalid_input" });
  } finally {
    host.cleanup();
  }
});

test("Given a reviewer assign without requirement ids, When the printed example is sent, Then it assigns with the same paths, not the whole checkout", async () => {
  const host = await plugin();
  try {
    const assessed = new WorkitCore(new TaskStore(host.root), {
      root: host.root,
      caller: { host: "opencode", actor: "ses_lead" },
      capabilities: [],
      constraints: [],
      now: "2026-01-01T00:00:00Z",
    }).policy({ action: "assess", riskTier: "high", behaviorChange: true });
    expect(assessed.ok, JSON.stringify(assessed)).toBe(true);
    const refused = await host.call("workit_worker", {
      action: "assign",
      role: "reviewer",
      objective: "review slice-a",
      stoppingCondition: "report",
      paths: ["src"],
    });
    expect(refused.ok).toBe(false);
    const example = JSON.parse(/Example: (\{.*\})$/.exec(refused.error)![1]);
    const assigned = await host.call("workit_worker", example);
    expect(assigned.ok, JSON.stringify(assigned)).toBe(true);
    expect(assigned.data.data.assignment.scope.paths).toEqual(["src"]);
  } finally {
    host.cleanup();
  }
});

test("Given a worker report citing evidence its task does not hold, When refused, Then the example is the report without it, and that report succeeds", () => {
  const root = mkdtempSync(join(tmpdir(), "workit-opencode-report-"));
  try {
    const store = new TaskStore(root);
    const core = (actor: string, workerId: string | null = null) =>
      new WorkitCore(store, {
        root,
        caller: { host: "opencode", actor },
        capabilities: [],
        constraints: [],
        now: "2026-01-01T00:00:00Z",
        workerId,
        nativeWorker: {
          verifyWorker: ({ expected, caller }) =>
            success(null, null, {
              kind: "host_observed",
              host: caller.host,
              session: expected.session,
              workerId: expected.workerId,
            }),
        },
      });
    const lead = core("ses_lead");
    const started = lead.task(taskStartRequest());
    if (!started.ok) throw new Error(started.error);
    const taskId = (started.data as { id: string }).id;
    const assigned = lead.worker({
      action: "assign",
      role: "implementer",
      objective: "o",
      stoppingCondition: "s",
      taskId,
    });
    if (!assigned.ok) throw new Error(assigned.error);
    const task = store.readTask(taskId);
    const workspace = store.readWorkspace();
    if (!task.ok || !workspace.ok || !workspace.data) throw new Error("state missing");
    const running = lead.observeWorkerLifecycle({
      taskId,
      workerId: assigned.data.id,
      expectedRevision: task.data.revision,
      expectedWorkspaceRevision: workspace.data.revision,
      state: "running",
      session: { kind: "host", host: "opencode", handle: "ses_worker" },
      observation: { event: "running" },
    });
    if (!running.ok) throw new Error(running.error);
    const worker = core("ses_worker", assigned.data.id);
    const unknown = "01234567-89ab-4cde-8f01-23456789abcd";
    const refused = worker.worker({
      action: "report",
      workerId: assigned.data.id,
      outcome: "completed",
      summary: "done",
      evidenceIds: [unknown],
      candidateId: SHA.slice(0, 12),
    });
    if (refused.ok) throw new Error("an unknown evidence id was accepted");
    expect(refused.error).toContain(unknown);
    const example = JSON.parse(/Example: (\{.*\})$/.exec(refused.error)![1]);
    expect(example).not.toHaveProperty("evidenceIds");
    expect(worker.worker(example)).toMatchObject({ ok: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
