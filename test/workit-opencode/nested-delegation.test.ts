// Issue #1141: default-on nested delegation (delegation.maxDepth: 2, opt-out 1)
// on OpenCode, conditional worker-order rule, a note beside a helper that may
// write or stands deeper (#1514), none that writes below a judge, and <lead>:<worker>:<helper> shell/verdict lineage.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { TaskStore, WorkitCore } from "@/packages/workit-core/src/core";
import { worktreeLine } from "@/packages/workit-core/src/core/worker-binding";
import { hostSessionFromEnv, sessionClaimRefusal } from "@/packages/workit-core/src/host-session";
import { FANOUT_TOKEN_FILE } from "@/packages/workit-core/src/hooks/worktree-confine";
import {
  NESTED_DELEGATION_ORDER,
  WORKER_ORDERS,
  workerOrders,
} from "@/packages/workit-core/src/worker-orders";
import { injectAgentContext, type SystemPart } from "@/packages/workit-opencode/src/v2/injection";
import { createV2Lifecycle, type V2SessionInfo } from "@/packages/workit-opencode/src/v2/lifecycle";
import definition from "@/packages/workit-opencode/src/v2/plugin";
import { showNotes } from "@/packages/workit-opencode/src/v2/shell";
import { useConfigHome } from "@/test/shared/grant-home";
import { scope, taskStartRequest } from "@/test/workit-core/task-fixtures";

const git = (cwd: string, args: string[]) =>
  spawnSync("git", args, { cwd, encoding: "utf8", timeout: 10_000 });

const writeDelegationConfig = (configDir: string, maxDepth?: 1 | 2) => {
  const doc = maxDepth === undefined ? {} : { delegation: { maxDepth } };
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify(doc));
};

const setupLifecycle = () => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "workit-nested-1141-")));
  const root = path.join(base, "repo");
  const wt = path.join(base, "wt-slice-a");
  const otherWt = path.join(base, "wt-slice-b");
  mkdirSync(root, { recursive: true });
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["config", "user.email", "test@example.invalid"],
    ["config", "user.name", "Workit Test"],
  ])
    git(root, args);
  writeFileSync(path.join(root, "base.txt"), "base\n");
  git(root, ["add", "base.txt"]);
  git(root, ["commit", "-qm", "base"]);
  git(root, ["checkout", "-qb", "feature/nested"]);
  git(root, ["worktree", "add", "-q", "-b", "feature/slice-a", wt]);
  git(root, ["worktree", "add", "-q", "-b", "feature/slice-b", otherWt]);
  for (const dir of [wt, otherWt]) {
    const admin = git(dir, ["rev-parse", "--git-dir"]).stdout.trim();
    writeFileSync(path.resolve(dir, admin, FANOUT_TOKEN_FILE), "fanout\n");
  }

  const store = new TaskStore(root);
  const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const core = new WorkitCore(store, {
    root,
    caller: { host: "opencode", actor: "ses_lead" },
    capabilities: [],
    constraints: [],
    now,
  });
  const started = core.task(
    taskStartRequest({
      intent: { objective: "nested test", scope: scope({ paths: ["."] }), authorityRefs: [] },
    }),
  );
  if (!started.ok) throw new Error(started.error);
  const taskId = (started.data as { id: string }).id;
  const assigned = core.worker({
    schemaVersion: 1,
    action: "assign",
    taskId,
    assignment: {
      role: "implementer",
      objective: "slice-a: build parser",
      scope: {
        description: worktreeLine(wt),
        paths: ["packages/parser", "test/parser"],
        exclusions: [],
      },
      decisionIds: [],
      requirementIds: [],
      candidateId: null,
      stoppingCondition: "report when done",
    },
  });
  if (!assigned.ok) throw new Error(assigned.error);
  const workerId = assigned.data.id;

  const sessions = new Map<string, V2SessionInfo>([
    ["ses_lead", { id: "ses_lead", directory: root }],
    [
      "ses_worker",
      { id: "ses_worker", parentID: "ses_lead", directory: root, agent: "workit-implementer" },
    ],
    ["ses_helper", { id: "ses_helper", parentID: "ses_worker", directory: root, agent: "explore" }],
  ]);
  const lifecycle = createV2Lifecycle({
    root,
    getSession: async (sessionID) => sessions.get(sessionID) ?? null,
  });
  // Bind ses_worker to the assigned implementer row via the coordinator launch flow.
  const bindWorker = async () => {
    await lifecycle.executeBefore({
      tool: "subagent",
      sessionID: "ses_lead",
      id: "call_lead_worker",
      input: {
        agent: "workit-implementer",
        description: "slice-a",
        prompt: `${worktreeLine(wt)}\nWORKER: ${workerId}\nImplement parser.`,
      },
    });
    await lifecycle.executeAfter({
      tool: "subagent",
      sessionID: "ses_lead",
      id: "call_lead_worker",
      input: {
        agent: "workit-implementer",
        description: "slice-a",
        prompt: `${worktreeLine(wt)}\nWORKER: ${workerId}\nImplement parser.`,
      },
      status: "completed",
      result: { metadata: { sessionID: "ses_worker" } },
    });
  };

  return {
    root,
    wt,
    otherWt,
    store,
    taskId,
    workerId,
    sessions,
    lifecycle,
    bindWorker,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
};

describe("workerOrders conditional nested rule (#1141)", () => {
  test("Given delegation.maxDepth unset or 2, When workerOrders runs, Then it appends the one-line spawner rule; When maxDepth is 1 (opt-out), Then it omits the nested rule", () => {
    const home = useConfigHome("workit-orders-depth-");
    try {
      const defaultDepth = workerOrders("/tmp/wt-default");
      expect(defaultDepth).toContain(NESTED_DELEGATION_ORDER);
      expect(defaultDepth).toContain("/tmp/wt-default");
      expect(defaultDepth.split("\n")[0]).toBe(WORKER_ORDERS.split("\n")[0]);

      writeDelegationConfig(home.configDir, 1);
      expect(workerOrders(null)).toBe(WORKER_ORDERS);

      writeDelegationConfig(home.configDir, 2);
      const depth2 = workerOrders("/tmp/wt-a");
      expect(depth2).toContain(NESTED_DELEGATION_ORDER);
      expect(depth2).toContain("/tmp/wt-a");
      expect(depth2.split("\n")[0]).toBe(WORKER_ORDERS.split("\n")[0]);
      // Explicit override to 1 (used for depth-2 children themselves) omits the rule even when config is 2.
      expect(workerOrders(null, { maxDepth: 1 })).toBe(WORKER_ORDERS);
    } finally {
      home.restore();
    }
  });
});

describe("OpenCode nested delegation lifecycle (#1141)", () => {
  test("Given delegation.maxDepth 1 (opt-out), When a depth-1 worker tries to launch explore, Then delegation_lineage_denied refuses it unchanged", async () => {
    const home = useConfigHome("workit-nested-optout-");
    const env = setupLifecycle();
    try {
      writeDelegationConfig(home.configDir, 1);
      await expect(
        env.lifecycle.executeBefore({
          tool: "subagent",
          sessionID: "ses_worker",
          id: "call_d1_optout",
          input: { agent: "explore", description: "read parser", prompt: "Find AST nodes." },
        }),
      ).rejects.toThrow(
        /delegation_lineage_denied: .*this session is itself a subagent.*#1141.*your own read, grep and glob tools/,
      );
    } finally {
      env.cleanup();
      home.restore();
    }
  });

  test("Given delegation.maxDepth unset (default 2), When a depth-1 worker launches a read-only explore helper, Then it succeeds with worker orders on line 1, inherits parent worktree/scope, and creates no new worker row", async () => {
    const home = useConfigHome("workit-nested-d2-ok-");
    const env = setupLifecycle();
    try {
      writeDelegationConfig(home.configDir, undefined);
      await env.bindWorker();
      const beforeCount = env.store.readTask(env.taskId);
      expect(beforeCount.ok).toBe(true);
      const workersBefore = beforeCount.ok ? beforeCount.data.workers.length : 0;

      const input = {
        agent: "explore",
        description: "scan ast",
        prompt: "Locate every call site of parseExpr.",
      };
      await env.lifecycle.executeBefore({
        tool: "subagent",
        sessionID: "ses_worker",
        id: "call_helper_1",
        input,
      });

      const lines = input.prompt.split("\n");
      expect(lines[0]).toBe(WORKER_ORDERS.split("\n")[0]);
      expect(input.prompt).toContain(env.wt);
      expect(input.prompt).toContain(`WORKTREE: ${env.wt}`);
      expect(input.prompt).toContain("SCOPE: packages/parser, test/parser");
      expect(input.prompt).toContain("Locate every call site of parseExpr.");
      // Depth-2 child itself does not get the spawner line for depth 3.
      expect(input.prompt).not.toContain(NESTED_DELEGATION_ORDER);

      await env.lifecycle.executeAfter({
        tool: "subagent",
        sessionID: "ses_worker",
        id: "call_helper_1",
        input,
        status: "completed",
        result: { metadata: { sessionID: "ses_helper" } },
      });

      // No new worker row was created in TaskStore.
      const afterCount = env.store.readTask(env.taskId);
      expect(afterCount.ok && afterCount.data.workers.length).toBe(workersBefore);
    } finally {
      env.cleanup();
      home.restore();
    }
  });

  test("Given delegation.maxDepth 2, When a depth-1 worker copies its own depth-2 WORKER ORDERS with leading whitespace or a stub header, Then it is replaced cleanly with canonical depth-1 orders for the parent worktree", async () => {
    const home = useConfigHome("workit-nested-d2-canonical-");
    const env = setupLifecycle();
    try {
      writeDelegationConfig(home.configDir, 2);
      await env.bindWorker();
      const copied = {
        agent: "explore",
        description: "scan ast",
        prompt: `\n  ${workerOrders(null, { maxDepth: 2 })}\n\nFind parser helpers.`,
      };
      await env.lifecycle.executeBefore({
        tool: "subagent",
        sessionID: "ses_worker",
        id: "call_helper_copied",
        input: copied,
      });
      const lines = copied.prompt.split("\n");
      expect(lines[0]).toBe(WORKER_ORDERS.split("\n")[0]);
      expect(copied.prompt).not.toContain(NESTED_DELEGATION_ORDER);
      expect(copied.prompt).not.toContain("<worktree>");
      expect(copied.prompt).toContain(env.wt);
      expect(copied.prompt).toContain(`WORKTREE: ${env.wt}`);
      expect(copied.prompt).toContain("SCOPE: packages/parser, test/parser");
      expect(copied.prompt).toContain("Find parser helpers.");
      // No duplicated WORKER ORDERS block.
      expect(copied.prompt.match(/WORKER ORDERS \(/g)?.length).toBe(1);

      const stub = {
        agent: "explore",
        description: "stub header",
        prompt: "WORKER ORDERS (custom)\n  - bogus\nRead symbols.",
      };
      await env.lifecycle.executeBefore({
        tool: "subagent",
        sessionID: "ses_worker",
        id: "call_helper_stub",
        input: stub,
      });
      expect(stub.prompt.split("\n")[0]).toBe(WORKER_ORDERS.split("\n")[0]);
      expect(stub.prompt).not.toContain("bogus");
      expect(stub.prompt).toContain("Read symbols.");
    } finally {
      env.cleanup();
      home.restore();
    }
  });

  test("Given delegation.maxDepth 2, When a depth-1 worker tries to target another worktree for its depth-2 helper, Then it is refused", async () => {
    const home = useConfigHome("workit-nested-d2-wt-");
    const env = setupLifecycle();
    try {
      writeDelegationConfig(home.configDir, 2);
      await env.bindWorker();
      await expect(
        env.lifecycle.executeBefore({
          tool: "subagent",
          sessionID: "ses_worker",
          id: "call_other_wt",
          input: {
            agent: "explore",
            description: "wrong wt",
            prompt: `${worktreeLine(env.otherWt)}\nRead files there.`,
          },
        }),
      ).rejects.toThrow(/delegation_lineage_denied: .*parent worker's worktree/);
    } finally {
      env.cleanup();
      home.restore();
    }
  });

  /** Launches `input` from `sessionID` and returns the note the model gets with the result. */
  const launched = async (
    env: ReturnType<typeof setupLifecycle>,
    sessionID: string,
    input: Record<string, unknown>,
  ): Promise<string> => {
    await env.lifecycle.executeBefore({ tool: "subagent", sessionID, id: "call_nested", input });
    const event = { sessionID, status: "completed" as const, result: { content: "" } };
    showNotes(event);
    return event.result.content;
  };

  test("Given delegation.maxDepth 2, When a depth-1 worker launches a write-capable agent, Then it runs with worker orders and a note; a judge is still refused", async () => {
    const home = useConfigHome("workit-nested-d2-refuse-");
    const env = setupLifecycle();
    try {
      writeDelegationConfig(home.configDir, 2);
      await env.bindWorker();
      for (const input of [
        { agent: "workit-implementer", prompt: "Edit files." },
        { agent: "general", prompt: "Run commands and edit." },
        { prompt: "Unnamed default agent." },
        { agent: "explore", prompt: "ROLE: implementer\nEdit files." },
      ]) {
        expect(await launched(env, "ses_worker", input), JSON.stringify(input)).toContain(
          "ask the coordinator for another worker",
        );
        expect(input.prompt.split("\n")[0]).toBe(WORKER_ORDERS.split("\n")[0]);
        expect(input.prompt).toContain(`WORKTREE: ${env.wt}`);
      }
      const reading = { agent: "explore", prompt: "Read." };
      expect(await launched(env, "ses_worker", reading)).toBe("");
      for (const input of [
        { agent: "workit-verifier", prompt: "Verify my changes." },
        { agent: "workit-reviewer", prompt: "Review my changes." },
        { agent: "workit-decider", prompt: "Decide." },
        { agent: "explore", prompt: "ROLE: verifier\nVerify my changes." },
        { agent: "general", prompt: "Go.\n  role: Reviewer\nReview my changes." },
      ])
        await expect(launched(env, "ses_worker", input), JSON.stringify(input)).rejects.toThrow(
          /delegation_lineage_denied: .*cannot spawn a judge.*independent/,
        );
    } finally {
      env.cleanup();
      home.restore();
    }
  });

  test("Given a judge, or a session that may be one, When it or its helper launches an agent that may write, Then it is refused and a read-only helper runs", async () => {
    const home = useConfigHome("workit-nested-judge-");
    const env = setupLifecycle();
    try {
      writeDelegationConfig(home.configDir, 2);
      const session = (id: string, parentID: string, agent?: string) =>
        env.sessions.set(id, { id, parentID, directory: env.root, ...(agent ? { agent } : {}) });
      session("ses_judge", "ses_lead", "workit-verifier");
      session("ses_judge_helper", "ses_judge", "explore");
      session("ses_unnamed", "ses_lead");
      for (const caller of ["ses_judge", "ses_judge_helper", "ses_unnamed"]) {
        for (const input of [
          { agent: "general", prompt: "Fix it." },
          { agent: "Explore", prompt: "Fix it." },
          { prompt: "Fix it." },
          { agent: "explore", prompt: "ROLE: implementer\nFix it." },
        ])
          await expect(launched(env, caller, input), caller).rejects.toThrow(
            /delegation_lineage_denied: a judge changes nothing/,
          );
        await launched(env, caller, { agent: "explore", prompt: "Read." });
      }
    } finally {
      env.cleanup();
      home.restore();
    }
  });

  test("Given delegation.maxDepth 2, When a helper launches a helper of its own, Then it runs in the worker's worktree with a note; a loop of parents or another lead's child is refused", async () => {
    const home = useConfigHome("workit-nested-d3-");
    const env = setupLifecycle();
    try {
      writeDelegationConfig(home.configDir, 2);
      await env.bindWorker();
      const input = { agent: "explore", description: "go deeper", prompt: "Read more." };
      expect(await launched(env, "ses_helper", input)).toContain("one level down");
      expect(input.prompt).toContain(`WORKTREE: ${env.wt}`);
      await expect(
        launched(env, "ses_helper", { ...input, prompt: `${worktreeLine(env.otherWt)}\nRead.` }),
      ).rejects.toThrow(/delegation_lineage_denied: .*parent worker's worktree/);
      await expect(
        launched(env, "ses_helper", { sessionID: "ses_d3", agent: "explore", prompt: "Go on." }),
      ).rejects.toThrow(/delegation_lineage_denied: .*names none/);
      const directory = env.root;
      env.sessions.set("ses_a", { id: "ses_a", parentID: "ses_b", directory, agent: "general" });
      env.sessions.set("ses_b", { id: "ses_b", parentID: "ses_a", directory, agent: "general" });
      await expect(launched(env, "ses_a", { ...input })).rejects.toThrow(
        /delegation_lineage_denied: .*direct children of the coordinator/,
      );
    } finally {
      env.cleanup();
      home.restore();
    }
  });

  test("Given delegation.maxDepth 2, When a depth-1 worker continues its own depth-2 explore helper, Then it passes, while a judge or another worktree is refused", async () => {
    const home = useConfigHome("workit-nested-cont-");
    const env = setupLifecycle();
    try {
      writeDelegationConfig(home.configDir, 2);
      await env.bindWorker();
      await env.lifecycle.executeBefore({
        tool: "subagent",
        sessionID: "ses_worker",
        id: "call_cont_ok",
        input: { sessionID: "ses_helper", agent: "explore", prompt: "One more grep." },
      });
      await expect(
        env.lifecycle.executeBefore({
          tool: "subagent",
          sessionID: "ses_worker",
          id: "call_cont_other_wt",
          input: {
            sessionID: "ses_helper",
            agent: "explore",
            prompt: `${worktreeLine(env.otherWt)}\nRead there.`,
          },
        }),
      ).rejects.toThrow(/delegation_lineage_denied: .*parent worker's worktree/);
      await expect(
        env.lifecycle.executeBefore({
          tool: "subagent",
          sessionID: "ses_worker",
          id: "call_cont_judge",
          input: { sessionID: "ses_helper", agent: "workit-verifier", prompt: "Verify it." },
        }),
      ).rejects.toThrow(/delegation_lineage_denied: .*cannot spawn a judge/);
    } finally {
      env.cleanup();
      home.restore();
    }
  });
});

describe("OpenCode depth-2 context injection and shell lineage (#1141)", () => {
  test("Given a depth-2 nested child, When injectAgentContext runs, Then it omits the verdict line and delivers plain worker orders while a depth-1 child gets the nested spawner rule under maxDepth 2", () => {
    const home = useConfigHome("workit-nested-inject-");
    const env = setupLifecycle();
    try {
      writeDelegationConfig(home.configDir, 2);
      const directChildren = new Map<string, string>([
        ["ses_worker", "ses_lead"],
        ["ses_helper", "ses_worker"],
      ]);
      const d1System: SystemPart[] = [];
      injectAgentContext(
        env.root,
        { id: "ses_worker", parentID: "ses_lead", directory: env.root },
        directChildren,
        d1System,
      );
      const d1Text = d1System.map((p) => String(p.text)).join("\n");
      expect(d1Text).toContain(NESTED_DELEGATION_ORDER);

      const d2System: SystemPart[] = [];
      injectAgentContext(
        env.root,
        { id: "ses_helper", parentID: "ses_worker", directory: env.root, nested: true },
        directChildren,
        d2System,
      );
      const d2Text = d2System.map((p) => String(p.text)).join("\n");
      expect(d2Text).toContain(WORKER_ORDERS);
      expect(d2Text).not.toContain(NESTED_DELEGATION_ORDER);
      expect(d2Text).not.toContain("<workit-verdict-line>");
    } finally {
      env.cleanup();
      home.restore();
    }
  });

  test("Given a depth-2 helper shell in OpenCode V2, When shell.create.before runs, Then WORKIT_SESSION_ID preserves the full <lead>:<worker>:<helper> lineage", async () => {
    const env = setupLifecycle();
    const toolHooks = new Map<string, (event: any) => Promise<void>>();
    const shellHooks = new Map<string, (event: any) => Promise<void> | void>();
    const noop = async () => ({ dispose: async () => {} });
    const ctx = {
      location: { directory: env.root },
      session: {
        get: async ({ sessionID }: { sessionID: string }) => {
          const s = env.sessions.get(sessionID);
          return s
            ? {
                id: s.id,
                ...(s.parentID ? { parentID: s.parentID } : {}),
                location: { directory: s.directory ?? env.root },
              }
            : null;
        },
        hook: noop,
        context: async () => [],
        synthetic: async () => {},
      },
      skill: {
        list: async () => ({ data: [] }),
        transform: async (fn: (editor: unknown) => void) =>
          fn({
            list: () => [],
            add: () => {},
            get: () => undefined,
            update: () => {},
            remove: () => {},
          }),
      },
      command: {
        list: async () => ({ data: [] }),
        transform: async (fn: (editor: unknown) => void) => fn({ add: () => {} }),
      },
      permission: { hook: noop },
      shell: {
        hook: async (name: string, fn: (event: any) => Promise<void> | void) => {
          shellHooks.set(name, fn);
        },
      },
      tool: {
        transform: async (fn: (editor: unknown) => void) => {
          fn({ add: () => {} });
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
    try {
      const command = "workit ledger check";
      await toolHooks.get("execute.before")!({
        tool: "shell",
        sessionID: "ses_helper",
        id: "call_sh",
        input: { command },
      });
      const event = {
        command,
        cwd: env.root,
        timeout: 0,
        shell: "bash",
        env: {} as Record<string, string | undefined>,
      };
      await shellHooks.get("create.before")!(event);
      const shellEnv: NodeJS.ProcessEnv = { ...event.env, OPENCODE_SESSION_ID: "ses_helper" };
      expect(shellEnv.WORKIT_SESSION_ID).toBe("ses_lead:ses_worker:ses_helper");
      expect(hostSessionFromEnv(shellEnv)).toEqual({
        host: "opencode",
        session: "ses_lead:ses_worker:ses_helper",
      });
      expect(sessionClaimRefusal(shellEnv, "ses_lead:ses_worker:ses_helper")).toBeNull();
    } finally {
      if (typeof teardown === "function") void teardown();
      env.cleanup();
    }
  });

  test("Given session.get transiently fails for ses_worker while directChildren knows ses_worker -> ses_lead, When ses_helper opens a shell, Then WORKIT_SESSION_ID still preserves ses_lead:ses_worker:ses_helper", async () => {
    const env = setupLifecycle();
    const toolHooks = new Map<string, (event: any) => Promise<void>>();
    const shellHooks = new Map<string, (event: any) => Promise<void> | void>();
    const queue: any[] = [];
    let workerUnavailable = false;
    const noop = async () => ({ dispose: async () => {} });
    const ctx = {
      location: { directory: env.root },
      session: {
        get: async ({ sessionID }: { sessionID: string }) => {
          if (workerUnavailable && sessionID === "ses_worker") return null;
          const s = env.sessions.get(sessionID);
          return s
            ? {
                id: s.id,
                ...(s.parentID ? { parentID: s.parentID } : {}),
                location: { directory: s.directory ?? env.root },
              }
            : null;
        },
        hook: noop,
        context: async () => [],
        synthetic: async () => {},
      },
      skill: {
        list: async () => ({ data: [] }),
        transform: async (fn: (editor: unknown) => void) =>
          fn({
            list: () => [],
            add: () => {},
            get: () => undefined,
            update: () => {},
            remove: () => {},
          }),
      },
      command: {
        list: async () => ({ data: [] }),
        transform: async (fn: (editor: unknown) => void) => fn({ add: () => {} }),
      },
      permission: { hook: noop },
      shell: {
        hook: async (name: string, fn: (event: any) => Promise<void> | void) => {
          shellHooks.set(name, fn);
        },
      },
      tool: {
        transform: async (fn: (editor: unknown) => void) => {
          fn({ add: () => {} });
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
              while (!signal.aborted) {
                if (queue.length > 0) return { done: false, value: queue.shift() };
                await Bun.sleep(5);
              }
              return { done: true, value: undefined };
            },
          }),
        }),
      },
    };
    const teardown = await definition.setup(ctx as never);
    try {
      // Populate lifecycle.directChildren with ses_worker -> ses_lead via session.created.
      queue.push({
        type: "session.created",
        data: {
          sessionID: "ses_worker",
          parentID: "ses_lead",
          location: { directory: env.root },
          agent: "workit-implementer",
        },
      });
      await Bun.sleep(50);

      // Now simulate transient session.get("ses_worker") failure.
      workerUnavailable = true;
      const command = "workit ledger verdict verified --how ok";
      await toolHooks.get("execute.before")!({
        tool: "shell",
        sessionID: "ses_helper",
        id: "call_sh_fallback",
        input: { command },
      });
      const event = {
        command,
        cwd: env.root,
        timeout: 0,
        shell: "bash",
        env: {} as Record<string, string | undefined>,
      };
      await shellHooks.get("create.before")!(event);
      expect(event.env.WORKIT_SESSION_ID).toBe("ses_lead:ses_worker:ses_helper");
    } finally {
      if (typeof teardown === "function") void teardown();
      env.cleanup();
    }
  });
});
