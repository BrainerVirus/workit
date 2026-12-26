import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  antigravityAdapter,
  createAntigravityAdapter,
  detectAntigravitySurface,
  dispatchHook,
} from "@workit-dev/core/hooks";
import { listT3ActiveSubagents, readT3ThreadLineage } from "@workit-dev/core/src/hooks/t3-state";
import { hostSessionFromEnv, realHostSession } from "@workit-dev/core/src/host-session";
import { hostIsolated } from "@workit-dev/core/src/hooks/worktree-confine";
import { resumeArgv, startArgv } from "@workit-dev/core/src/sessions/launch";
import { assertMcpHost } from "@workit-dev/mcp/src/server";
import { resolveAntigravityWorkspaceRoot } from "../../packages/workit-antigravity/scripts/launch-mcp";
import {
  antigravityWorkitPluginDir,
  installAntigravityPlugin,
  isAntigravityWorkitInstalled,
  missingT3AntigravityLinks,
} from "../../packages/workit-cli/src/admin/antigravity-install";
import { applyUninstall, planUninstall } from "../../packages/workit-cli/src/admin/uninstall";

const temps: string[] = [];
const makeTemp = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const createMockT3Db = (userdataDir: string): Database => {
  fs.mkdirSync(userdataDir, { recursive: true });
  const db = new Database(path.join(userdataDir, "statev2.sqlite"));
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_subagents (
      subagent_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      child_thread_id TEXT,
      status TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
  `);
  return db;
};

describe("Antigravity & T3 Code adapter", () => {
  test("detects antigravity_cli vs antigravity_t3 from T3CODE_THREAD_ID and derives session", () => {
    expect(detectAntigravitySurface({})).toBe("antigravity_cli");
    expect(detectAntigravitySurface({ T3CODE_THREAD_ID: "thr-1" })).toBe("antigravity_t3");

    const cliEnv = { ANTIGRAVITY_CONVERSATION_ID: "conv-123" };
    expect(hostSessionFromEnv(cliEnv)).toEqual({ host: "antigravity_cli", session: "conv-123" });
    expect(realHostSession(cliEnv)).toEqual({
      host: "antigravity_cli",
      session: "conv-123",
      kind: "derived",
    });

    const t3Env = { ANTIGRAVITY_CONVERSATION_ID: "conv-456", T3CODE_THREAD_ID: "thr-9" };
    expect(realHostSession(t3Env)).toEqual({
      host: "antigravity_t3",
      session: "conv-456",
      kind: "derived",
    });
  });

  test("SessionStart renders strict protojson injectSteps with T3 guidance when inside T3 Code", () => {
    const cwd = makeTemp("workit-agy-cwd-");
    const result = dispatchHook(
      antigravityAdapter,
      {
        hookEventName: "SessionStart",
        conversationId: "conv-lead",
        cwd,
      },
      { ANTIGRAVITY_CONVERSATION_ID: "conv-lead", T3CODE_THREAD_ID: "thr-lead" },
    );
    expect(result.error).toBeNull();
    expect(result.exitCode).toBe(0);
    expect(Object.keys(result.json)).toEqual(["injectSteps"]);
    const steps = result.json.injectSteps as Array<{ systemMessage: { systemMessage: string } }>;
    expect(steps.length).toBe(1);
    expect(steps[0].systemMessage.systemMessage).toContain("delegate_task");
    expect(steps[0].systemMessage.systemMessage).toContain("ANTIGRAVITY_CONVERSATION_ID=conv-lead");
  });

  test("SessionStart detects native Antigravity subagent via ANTIGRAVITY_ROOT_CONVERSATION_ID", () => {
    const cwd = makeTemp("workit-agy-sub-");
    const parsed = antigravityAdapter.parse(
      {
        hookEventName: "SessionStart",
        conversationId: "conv-child",
        cwd,
        lastUserInput: "Act as workit-reviewer and review the PR",
      },
      {
        ANTIGRAVITY_CONVERSATION_ID: "conv-child",
        ANTIGRAVITY_ROOT_CONVERSATION_ID: "conv-root",
      },
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.input.session.id).toBe("conv-root");
    expect(parsed.input.session.agentId).toBe("conv-child");
    expect(parsed.input.session.parentId).toBe("conv-root");
    expect(parsed.input.event.kind).toBe("subagent.start");
    if (parsed.input.event.kind === "subagent.start") {
      expect(parsed.input.event.agentType).toBe("workit-reviewer");
    }
  });

  test("PreToolUse parses Path on write_file/edit_file and never emits explicit allow", () => {
    const cwd = makeTemp("workit-agy-pre-");
    const parsed = antigravityAdapter.parse(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-1",
        cwd,
        toolCall: {
          id: "call-1",
          name: "edit_file",
          args: { Path: path.join(cwd, "src", "index.ts") },
        },
      },
      {},
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.input.event.kind).toBe("write.pre");
    if (parsed.input.event.kind === "write.pre") {
      expect(parsed.input.event.paths).toEqual([path.join(cwd, "src", "index.ts")]);
    }

    const rendered = antigravityAdapter.render({ kind: "none" }, "PreToolUse");
    expect(rendered.json).toEqual({});
    expect(rendered.json).not.toHaveProperty("decision");
  });

  test("PreToolUse renders ask for user-only workit verbs and overwrite for rewrites", () => {
    const cwd = makeTemp("workit-agy-ask-");
    const res = dispatchHook(
      antigravityAdapter,
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-1",
        cwd,
        toolCall: {
          id: "call-2",
          name: "run_command",
          args: { CommandLine: "workit grant set push true" },
        },
      },
      {},
    );
    expect(res.json).toMatchObject({ decision: "ask" });

    const rewritten = antigravityAdapter.render(
      { kind: "rewrite", command: "workit check --heavy -- bun test", input: null, text: null },
      "PreToolUse",
    );
    expect(rewritten.json).toEqual({
      overwrite: { CommandLine: "workit check --heavy -- bun test" },
    });
  });

  test("PreToolUse gates workit-implementer spawn without WORKTREE unless T3 isolation=worktree", () => {
    const cwd = makeTemp("workit-agy-spawn-");
    // T3 Code delegate_task uses schema enum `role: "implementation"`, not `"workit-implementer"`.
    const denied = dispatchHook(
      antigravityAdapter,
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-lead",
        cwd,
        toolCall: {
          id: "call-3",
          name: "mcp_t3-code_delegate_task",
          args: {
            role: "implementation",
            task: "Edit src/app.ts directly",
            isolation: "shared",
          },
        },
      },
      { T3CODE_THREAD_ID: "thr-lead" },
    );
    expect(denied.json).toMatchObject({ decision: "deny" });
    expect(String(denied.json.reason)).toContain("workit fanout worktree create");

    // Explicit non-implementer role (e.g. review/general) is NOT hijacked by prompt text mentioning workit-implementer.
    const allowedGeneral = dispatchHook(
      antigravityAdapter,
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-lead",
        cwd,
        toolCall: {
          id: "call-3b",
          name: "mcp_t3-code_delegate_task",
          args: {
            role: "general",
            task: "Normalize workit-implementer role handling in docs",
            isolation: "shared",
          },
        },
      },
      { T3CODE_THREAD_ID: "thr-lead" },
    );
    expect(allowedGeneral.json).toEqual({});

    const allowedT3Worktree = dispatchHook(
      antigravityAdapter,
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-lead",
        cwd,
        toolCall: {
          id: "call-4",
          name: "mcp_t3-code_delegate_task",
          args: {
            role: "implementation",
            task: "Edit src/app.ts in its own T3 worktree",
            isolation: "worktree",
          },
        },
      },
      { T3CODE_THREAD_ID: "thr-lead" },
    );
    expect(allowedT3Worktree.json).toEqual({});
  });

  test("MCP server accepts antigravity_cli and antigravity_t3 hosts and resolves workspace root from cwd", () => {
    expect(() => assertMcpHost("antigravity_cli")).not.toThrow();
    expect(() => assertMcpHost("antigravity_t3")).not.toThrow();

    const plugin = makeTemp("workit-agy-plugin-");
    const project = makeTemp("workit-agy-project-");
    expect(resolveAntigravityWorkspaceRoot(project, { PWD: project }, plugin, () => null)).toBe(
      fs.realpathSync(project),
    );
    expect(resolveAntigravityWorkspaceRoot(project, {}, plugin, () => null)).toBe(
      fs.realpathSync(project),
    );
    expect(resolveAntigravityWorkspaceRoot(plugin, { PWD: plugin }, plugin, () => null)).toBeNull();
    expect(resolveAntigravityWorkspaceRoot(plugin, { PWD: plugin }, plugin, () => project)).toBe(
      fs.realpathSync(project),
    );
    expect(
      resolveAntigravityWorkspaceRoot(
        plugin,
        { WORKIT_WORKSPACE_ROOT: project },
        plugin,
        () => null,
      ),
    ).toBe(fs.realpathSync(project));
  });

  test("hostIsolated recognizes a verified T3 Code linked worktree via statev2.sqlite", () => {
    const base = makeTemp("workit-t3-wt-");
    const repo = path.join(base, "repo");
    const admin = path.join(repo, ".git", "worktrees", "slice-a");
    const wt = path.join(base, "wt-slice-a");
    fs.mkdirSync(admin, { recursive: true });
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${admin}\n`, "utf8");
    fs.writeFileSync(path.join(admin, "gitdir"), `${path.join(wt, ".git")}\n`, "utf8");
    const userdata = path.join(base, "t3");
    const db = createMockT3Db(userdata);
    db.run("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?)", [
      "thr-wt",
      null,
      null,
      JSON.stringify({
        lineage: { relationshipToParent: "subagent", parentThreadId: "thr-lead" },
        worktreePath: wt,
      }),
    ]);
    db.close();

    const t3Adapter = createAntigravityAdapter({
      readLineage: readT3ThreadLineage,
      listActiveSubagents: listT3ActiveSubagents,
    });
    const parsed = t3Adapter.parse(
      { hookEventName: "SessionStart", conversationId: "conv-child", cwd: wt },
      { T3CODE_THREAD_ID: "thr-wt", T3_USERDATA_DIR: userdata },
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(hostIsolated(wt, "conv-child", parsed.input.session.worktreePath ?? null)).toBe(true);
    expect(hostIsolated(wt, "conv-child", "/tmp/other-worktree")).toBe(false);
    expect(hostIsolated(wt, "conv-child", null)).toBe(false);
  });

  test("reads T3 Code statev2.sqlite lineage, active subagents, and closed threads", () => {
    const userdata = makeTemp("workit-t3-state-");
    const db = createMockT3Db(userdata);
    db.run("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?)", [
      "thr-child",
      null,
      null,
      JSON.stringify({
        lineage: {
          relationshipToParent: "subagent",
          parentThreadId: "thr-lead",
          rootThreadId: "thr-lead",
        },
        worktreePath: "/tmp/wt-1",
      }),
    ]);
    db.run("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?)", [
      "thr-archived",
      "2026-12-26T00:00:00Z",
      null,
      JSON.stringify({}),
    ]);
    db.run("INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, ?, ?)", [
      "sub-1",
      "thr-lead",
      "thr-child",
      "running",
      JSON.stringify({ role: "review" }),
    ]);
    db.run("INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, ?, ?)", [
      "sub-2",
      "thr-lead",
      "thr-done",
      "completed",
      JSON.stringify({ role: "test" }),
    ]);
    db.close();

    const env = { T3_USERDATA_DIR: userdata };
    const lineage = readT3ThreadLineage("thr-child", env);
    expect(lineage).toEqual({
      threadId: "thr-child",
      isSubagent: true,
      parentThreadId: "thr-lead",
      rootThreadId: "thr-lead",
      worktreePath: "/tmp/wt-1",
      role: "review",
      closed: false,
    });
    expect(listT3ActiveSubagents("thr-lead", env)).toEqual(["thr-child"]);
    expect(readT3ThreadLineage("thr-archived", env)?.closed).toBe(true);
    expect(readT3ThreadLineage("thr-child", env)?.closed).toBe(false);

    // Stop hook reports background active subagents from T3 state.
    const cwd = makeTemp("workit-agy-stop-");
    const t3Adapter = createAntigravityAdapter({
      readLineage: readT3ThreadLineage,
      listActiveSubagents: listT3ActiveSubagents,
    });
    const parsedStop = t3Adapter.parse(
      { hookEventName: "Stop", conversationId: "conv-lead", cwd, continuationActive: false },
      { T3CODE_THREAD_ID: "thr-lead", T3_USERDATA_DIR: userdata },
    );
    expect(parsedStop.ok).toBe(true);
    if (parsedStop.ok && parsedStop.input.event.kind === "stop") {
      expect(parsedStop.input.event.background).toBe(true);
      expect(parsedStop.input.event.backgroundIds).toEqual(["thr-child"]);
    }
  });

  test("sessions launch argv supports antigravity", () => {
    expect(resumeArgv("antigravity", "conv-abc")).toEqual(["agy", "--resume", "conv-abc"]);
    expect(startArgv("antigravity", "Continue work")).toEqual(["agy", "-i", "Continue work"]);
  });

  test("installs canonical plugin + T3 Code provider symlinks and cleanly uninstalls both", () => {
    const home = makeTemp("workit-agy-home-");
    const t3ProviderConfig = path.join(
      home,
      ".t3",
      "userdata",
      "providers",
      "antigravity",
      "hash1234",
      "config",
    );
    fs.mkdirSync(path.join(t3ProviderConfig, "plugins"), { recursive: true });
    const env = {
      HOME: home,
      GEMINI_HOME: path.join(home, ".gemini"),
      T3_USERDATA_DIR: path.join(home, ".t3", "userdata"),
    };

    expect(isAntigravityWorkitInstalled(home, env)).toBe(false);
    const installed = installAntigravityPlugin({ home, env });
    expect(installed.canonical).toBe(antigravityWorkitPluginDir(home, env));
    expect(installed.linked).toEqual([path.join(t3ProviderConfig, "plugins", "workit")]);
    expect(isAntigravityWorkitInstalled(home, env)).toBe(true);
    expect(missingT3AntigravityLinks(home, env)).toEqual([]);

    const plan = planUninstall({ home, env });
    const agyPlan = plan.hosts.find((h) => h.host === "antigravity");
    expect(agyPlan?.installed).toBe(true);
    expect(agyPlan?.actions.length).toBe(2);

    const applied = applyUninstall({ hosts: agyPlan ? [agyPlan] : [] }, { home, env });
    expect(applied.ok).toBe(true);
    expect(isAntigravityWorkitInstalled(home, env)).toBe(false);
  });
});
