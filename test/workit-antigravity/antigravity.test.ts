import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  antigravityAdapter,
  createAntigravityAdapter,
  detectAntigravitySurface,
  dispatchHook,
} from "@workit-dev/core/hooks";
import { agentIdFromHostOnly } from "@workit-dev/core/src/agent-stamp";
import { providerOf } from "@workit-dev/core/src/core/model-fallback";
import {
  callTag,
  dropPostToolStamps,
  stampDir,
  stampHash,
} from "@workit-dev/core/src/hooks/stamp-hint";
import { listT3ActiveSubagents, readT3ThreadLineage } from "@workit-dev/core/src/hooks/t3-state";
import {
  hostSessionFromEnv,
  realHostSession,
  sessionClaimRefusal,
} from "@workit-dev/core/src/host-session";
import { hostIsolated } from "@workit-dev/core/src/hooks/worktree-confine";
import { startArgv } from "@workit-dev/core/src/sessions/launch";
import { resumeArgv } from "@workit-dev/core/src/sessions/resume-argv";
import { assertMcpHost } from "@workit-dev/mcp/src/server";
import { resolveAntigravityWorkspaceRoot } from "../../packages/workit-antigravity/scripts/launch-mcp";
import {
  antigravityWorkitPluginDir,
  installAntigravityPlugin,
  installedAntigravityPaths,
  isAntigravityWorkitInstalled,
  missingT3AntigravityLinks,
} from "../../packages/workit-cli/src/admin/antigravity-install";
import { planHostInstall } from "../../packages/workit-cli/src/admin/host-install";
import { applyUninstall, planUninstall } from "../../packages/workit-cli/src/admin/uninstall";
import { onNode } from "../shared/node-runtime";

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

  test("SessionStart renders strict protojson injectSteps and avoids duplicating T3 orchestration rules from rules/AGENTS.md", () => {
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
    const msg = steps[0].systemMessage.systemMessage;
    expect(msg).toContain("ANTIGRAVITY_CONVERSATION_ID=conv-lead");
    expect(msg).toContain("T3 Code Orchestration in Workit's AGENTS.md");
    expect(msg).not.toContain("orchestrator_capabilities");
    const rulesText = fs.readFileSync(
      path.resolve(import.meta.dir, "../../packages/workit-antigravity/rules/AGENTS.md"),
      "utf8",
    );
    expect(rulesText).toContain("orchestrator_capabilities");
    expect(rulesText).toContain("delegate_task");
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

  test("reads T3 Code statev2.sqlite lineage and active subagents", () => {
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
    });
    expect(listT3ActiveSubagents("thr-lead", env)).toEqual(["thr-child"]);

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

  test("Given GEMINI_HOME inside T3 Code's Antigravity provider dir, When installAntigravityPlugin or install-plugin.mjs runs, Then it installs into ~/.gemini and links T3 without ever creating a self-symlink", () => {
    const home = makeTemp("workit-agy-t3-selflink-");
    const t3Provider = path.join(
      home,
      ".t3",
      "userdata",
      "providers",
      "antigravity",
      "hash-self-1",
    );
    fs.mkdirSync(path.join(t3Provider, "config", "plugins"), { recursive: true });
    const t3Env = {
      HOME: home,
      GEMINI_HOME: t3Provider,
      T3_USERDATA_DIR: path.join(home, ".t3", "userdata"),
    };

    const expectedCanonical = path.join(home, ".gemini", "config", "plugins", "workit");
    expect(antigravityWorkitPluginDir(home, t3Env)).toBe(expectedCanonical);

    // Non-T3 GEMINI_HOME overrides are still honored.
    const customGemini = path.join(home, "custom-gemini");
    expect(antigravityWorkitPluginDir(home, { ...t3Env, GEMINI_HOME: customGemini })).toBe(
      path.join(customGemini, "config", "plugins", "workit"),
    );

    const installed = installAntigravityPlugin({ home, env: t3Env });
    expect(installed.canonical).toBe(expectedCanonical);
    const t3Link = path.join(t3Provider, "config", "plugins", "workit");
    expect(installed.linked).toEqual([t3Link]);
    expect(isAntigravityWorkitInstalled(home, t3Env)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.lstatSync(expectedCanonical).isSymbolicLink()).toBe(false);
      expect(fs.lstatSync(t3Link).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(t3Link)).toBe(fs.realpathSync(expectedCanonical));
    }

    // Even if install-plugin.mjs is invoked directly with --target == --link,
    // it refuses to replace the target with a self-referential symlink.
    const directTarget = path.join(home, "direct", "config", "plugins", "workit");
    const script = path.resolve(
      import.meta.dir,
      "../../packages/workit-antigravity/bin/install-plugin.mjs",
    );
    const run = spawnSync(
      process.execPath,
      [script, "--target", directTarget, "--link", directTarget],
      {
        encoding: "utf8",
        timeout: 10_000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(fs.lstatSync(directTarget).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(directTarget, "plugin.json"))).toBe(true);
  });

  test("refuses spoofed WORKIT_HOST=antigravity_* without ANTIGRAVITY_CONVERSATION_ID and detects Antigravity host shells", () => {
    for (const host of ["antigravity_cli", "antigravity_t3"]) {
      const refusal = sessionClaimRefusal(
        { WORKIT_HOST: host, WORKIT_SESSION_ID: "spoofed-session" },
        "spoofed-session",
      );
      expect(refusal).not.toBeNull();
      expect(refusal?.error).toContain("ANTIGRAVITY_CONVERSATION_ID");
    }
    expect(agentIdFromHostOnly({ ANTIGRAVITY_CONVERSATION_ID: "conv-1" })).toBe(true);
    expect(providerOf("gemini-4-neon")).toBe("google");
  });

  test.skipIf(!onNode())(
    "planHostInstall falls back to npx @workit-dev/antigravity when no local build is present",
    () => {
      const home = makeTemp("workit-agy-npx-");
      const env = {
        ...process.env,
        HOME: home,
        GEMINI_HOME: path.join(home, ".gemini"),
        T3_USERDATA_DIR: path.join(home, ".t3", "userdata"),
        WORKIT_ANTIGRAVITY_DIR: "",
      };
      const steps = planHostInstall("antigravity", { home, cwd: home, env });
      expect(steps.length).toBe(2);
      const installStep = steps[1];
      expect(installStep?.args).toContain("--package=@workit-dev/antigravity@latest");
      expect(installStep?.args).toContain("workit-antigravity-install");
      expect(installStep?.args).toContain("--target");
      expect(installStep?.args).toContain(antigravityWorkitPluginDir(home, env));
    },
  );

  test("dropPostToolStamps clears unclaimed stamps on Antigravity camelCase PostToolUse payloads", () => {
    const state = makeTemp("workit-agy-stamps-");
    const env = { WORKIT_STATE_DIR: state };
    const dir = stampDir(env, "conv-stamp-1");
    fs.mkdirSync(dir, { recursive: true });
    const stampFile = path.join(dir, `${stampHash("check")}.agent-1.${callTag("call-99")}-0`);
    fs.writeFileSync(stampFile, "");

    // Backgrounded command keeps its stamp.
    dropPostToolStamps(
      env,
      JSON.stringify({
        hookEventName: "PostToolUse",
        conversationId: "conv-stamp-1",
        toolCall: { id: "call-99", name: "run_command", args: { CommandLine: "workit check &" } },
      }),
    );
    expect(fs.existsSync(stampFile)).toBe(true);

    // Foreground command drops its unclaimed stamp.
    dropPostToolStamps(
      env,
      JSON.stringify({
        hookEventName: "PostToolUse",
        conversationId: "conv-stamp-1",
        toolCall: { id: "call-99", name: "run_command", args: { CommandLine: "workit check" } },
      }),
    );
    expect(fs.existsSync(stampFile)).toBe(false);
  });

  test("install-plugin.mjs refuses non-plugin targets and installedAntigravityPaths ignores foreign symlinks", () => {
    const tmp = makeTemp("workit-agy-ca14-");
    const victim = path.join(tmp, "victim");
    fs.mkdirSync(victim, { recursive: true });
    fs.writeFileSync(path.join(victim, "keep.txt"), "safe");

    const script = path.resolve(
      import.meta.dir,
      "../../packages/workit-antigravity/bin/install-plugin.mjs",
    );
    const bad = spawnSync(process.execPath, [script, "--target", victim], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(bad.status).toBe(64);
    expect(fs.existsSync(path.join(victim, "keep.txt"))).toBe(true);

    // Foreign symlink at T3 config/plugins/workit is never collected for uninstall.
    const home = makeTemp("workit-agy-foreign-");
    const foreignTarget = path.join(home, "unrelated-plugin");
    const t3Plugins = path.join(
      home,
      ".t3",
      "userdata",
      "providers",
      "antigravity",
      "hash-foreign",
      "config",
      "plugins",
    );
    fs.mkdirSync(foreignTarget, { recursive: true });
    fs.mkdirSync(t3Plugins, { recursive: true });
    if (process.platform !== "win32") {
      fs.symlinkSync(foreignTarget, path.join(t3Plugins, "workit"), "dir");
      const env = {
        HOME: home,
        GEMINI_HOME: path.join(home, ".gemini"),
        T3_USERDATA_DIR: path.join(home, ".t3", "userdata"),
      };
      expect(installedAntigravityPaths(home, env)).toEqual([]);
    }
  });

  test("descriptor matches observed capabilities and rewrite preserves original command arg key", () => {
    expect(antigravityAdapter.descriptor.events["question.post"]).toEqual({
      support: "native",
      native: "PostToolUse",
    });
    expect(antigravityAdapter.descriptor.interaction.questions).toBe("native");
    const writeCap = antigravityAdapter.descriptor.capabilities.find(
      (c) => c.name === "known_product_writes",
    );
    expect(writeCap?.assurance).toBe("unavailable");

    const cwd = makeTemp("workit-agy-postq-");
    const postQ = antigravityAdapter.parse(
      {
        hookEventName: "PostToolUse",
        conversationId: "conv-1",
        cwd,
        toolCall: { id: "q1", name: "ask_question", args: { questions: [] } },
      },
      {},
    );
    expect(postQ.ok).toBe(true);
    if (postQ.ok) expect(postQ.input.event.kind).toBe("question.post");

    const rendered = antigravityAdapter.render(
      {
        kind: "rewrite",
        command: "workit check -- test",
        input: { commandLine: "bun test" },
        text: null,
      },
      "PreToolUse",
    );
    expect(rendered.json).toEqual({ overwrite: { commandLine: "workit check -- test" } });
  });

  test("resolveAntigravityWorkspaceRoot accepts subdirectories inside an initialized workspace", () => {
    const base = makeTemp("workit-agy-subdir-");
    const repo = path.join(base, "repo");
    const subdir = path.join(repo, "packages", "app");
    const plugin = path.join(base, "plugin");
    fs.mkdirSync(subdir, { recursive: true });
    fs.mkdirSync(plugin, { recursive: true });
    spawnSync("git", ["init", "-q"], {
      cwd: repo,
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(resolveAntigravityWorkspaceRoot(subdir, {}, plugin, () => null)).toBe(
      fs.realpathSync(repo),
    );
  });

  test("Given the Antigravity hook launcher whose stdin never closes, When the deadline passes, Then it exits 0 with {} and records an input skip instead of hanging", async () => {
    const launcher = path.resolve(
      import.meta.dir,
      "../../packages/workit-antigravity/hooks/launcher.ts",
    );
    const state = makeTemp("workit-agy-stdin-stall-");
    const out = await new Promise<{
      status: number | null;
      stdout: string;
      stderr: string;
      killed: boolean;
    }>((resolve) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: process.env.PATH ?? "",
        WORKIT_HOOK_DEADLINE_MS: "150",
        WORKIT_STATE_DIR: state,
      };
      delete env.T3CODE_THREAD_ID;
      const child = spawn(process.execPath, [launcher], {
        stdio: ["pipe", "pipe", "pipe"],
        env,
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      let killed = false;
      child.stdout.on("data", (chunk) => (stdout += String(chunk)));
      child.stderr.on("data", (chunk) => (stderr += String(chunk)));
      const timer = setTimeout(() => {
        killed = true;
        child.kill("SIGKILL");
      }, 10_000);
      child.on("close", (status) => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr, killed });
      });
    });
    expect(out.killed).toBe(false);
    expect(out.status).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual({});
    expect(out.stderr).toContain("past the 150 ms hook deadline");
    expect(JSON.parse(fs.readFileSync(path.join(state, "hook-skips.jsonl"), "utf8"))).toMatchObject(
      {
        host: "antigravity_cli",
        event: null,
        outcome: "skip",
        stage: "input",
      },
    );
  });
});
