// Retro 2026-11-03 class 1: on a repo pinning Node 22 every Workit hook failed
// open silently (~4000 runs, `{}` and exit 0), verifiers got no session and
// doctor said healthy. A hook that cannot load or crashes now tells the user
// and the agent on the events the host shows (Claude Code and Codex:
// systemMessage + additionalContext)
// and records a hook-runs failure row that `workit doctor` reads.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readHookRuns } from "@/packages/workit-core/src/hooks/hook-runs";
import { bareNodeEnv, scratchDir } from "../../shared/helpers/hook-node";

// Never the shared /tmp itself: a hook resolving the store there would move a
// stray /tmp/.workit into this run's throwaway state dir (#892).
const HOOK_CWD = mkdtempSync(path.join(tmpdir(), "wk-hook-cwd-"));

const REPO = path.resolve(import.meta.dir, "../../..");
const CLAUDE = path.join(REPO, "packages/workit-claude-code");
const CODEX_LAUNCHER = path.join(REPO, "packages/workit-codex/hooks/launcher.ts");
const ANTIGRAVITY_LAUNCHER = path.join(REPO, "packages/workit-antigravity/hooks/launcher.ts");
const NODE = spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();

const event = (name: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ hook_event_name: name, session_id: "s1", cwd: HOOK_CWD, ...extra });

const failures = (env: Record<string, string>) =>
  readHookRuns(env.WORKIT_STATE_DIR).filter((row) => row.failure !== undefined);

const claude = (entry: string, input: string, env: Record<string, string>) =>
  spawnSync(NODE, [entry], { input, encoding: "utf8", env });

test("Given Node 22 and no Node 24, When Claude Code runs UserPromptSubmit, Then the user and the agent are told the cause and the fix, and a failure row is recorded", () => {
  const env = bareNodeEnv({ WORKIT_HOOK_NODE_VERSION: "22.1.0" });
  const child = claude(path.join(CLAUDE, "bin/workit-hook.mjs"), event("UserPromptSubmit"), env);
  expect(child.status).toBe(0);
  const out = JSON.parse(child.stdout);
  expect(out.systemMessage).toContain("Workit hooks are off");
  expect(out.systemMessage).toContain("22.1.0");
  expect(out.systemMessage).toContain("workit doctor");
  expect(out.hookSpecificOutput).toEqual({
    hookEventName: "UserPromptSubmit",
    additionalContext: out.systemMessage,
  });
  expect(failures(env)).toEqual([
    expect.objectContaining({
      host: "claude_code",
      event: "UserPromptSubmit",
      count: 1,
      failure: "needs Node >=24, found 22.1.0",
    }),
  ]);
});

test("Given Node 22, When a verifier's SubagentStart fires, Then it is told no session was issued and to run workit doctor", () => {
  const env = bareNodeEnv({ WORKIT_HOOK_NODE_VERSION: "22.1.0" });
  const child = claude(
    path.join(CLAUDE, "bin/workit-hook.mjs"),
    event("SubagentStart", { agent_id: "a1", agent_type: "workit:verifier" }),
    env,
  );
  const out = JSON.parse(child.stdout);
  expect(out.hookSpecificOutput.hookEventName).toBe("SubagentStart");
  expect(out.hookSpecificOutput.additionalContext).toContain("no_session");
  expect(out.hookSpecificOutput.additionalContext).toContain("`workit doctor`");
  expect(failures(env).map((row) => row.event)).toEqual(["SubagentStart"]);
});

test("Given Node 22, When PreToolUse fires twice, Then it answers {} (never blocks) and the failure row counts both", () => {
  const env = bareNodeEnv({ WORKIT_HOOK_NODE_VERSION: "22.1.0" });
  for (let i = 0; i < 2; i++) {
    const child = claude(
      path.join(CLAUDE, "bin/workit-hook.mjs"),
      event("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" } }),
      env,
    );
    expect(JSON.parse(child.stdout)).toEqual({});
  }
  expect(failures(env)).toEqual([expect.objectContaining({ event: "PreToolUse", count: 2 })]);
});

/** An installed Claude Code layout (bin/ and package.json) with `dist` as its bundle. */
const claudeInstall = (dist: string) => {
  const root = path.join(scratchDir("wk-claude-loud-"), "workit");
  cpSync(path.join(CLAUDE, "bin"), path.join(root, "bin"), { recursive: true });
  copyFileSync(path.join(CLAUDE, "package.json"), path.join(root, "package.json"));
  mkdirSync(path.join(root, "dist"));
  writeFileSync(path.join(root, "dist", "workit-hook.js"), dist);
  return path.join(root, "bin", "workit-hook.mjs");
};

test("Given a Claude Code bundle that throws on import, When SessionStart fires, Then the systemMessage names the error and the fix, and a failure row is recorded", () => {
  const env = bareNodeEnv();
  const entry = claudeInstall('throw new Error("bundle exploded");\n');
  const child = claude(entry, event("SessionStart", { source: "startup" }), env);
  expect(child.status).toBe(0);
  const out = JSON.parse(child.stdout);
  expect(out.systemMessage).toContain("bundle exploded");
  expect(out.systemMessage).toContain("workit upgrade");
  expect(out.hookSpecificOutput.hookEventName).toBe("SessionStart");
  expect(failures(env)).toEqual([
    expect.objectContaining({ host: "claude_code", event: "SessionStart" }),
  ]);
  expect(failures(env)[0].failure).toContain("bundle exploded");
});

test("Given a Claude Code runtime that crashes while answering, When UserPromptSubmit fires, Then it fails loud instead of a bare exit 1", () => {
  const env = bareNodeEnv();
  const entry = claudeInstall(
    'export const runClaudeHook = async () => { throw new Error("runtime fell over"); };\n',
  );
  const child = claude(entry, event("UserPromptSubmit"), env);
  expect(child.status).toBe(0);
  expect(JSON.parse(child.stdout).systemMessage).toContain("runtime fell over");
  expect(failures(env)[0].failure).toContain("crashed (runtime fell over)");
});

test("Given Node 22, When Codex runs SessionStart, Then the systemMessage and additionalContext name the cause and a failure row is recorded", () => {
  const env = bareNodeEnv({ WORKIT_HOOK_NODE_VERSION: "22.1.0" });
  const child = spawnSync(process.execPath, [CODEX_LAUNCHER], {
    input: event("SessionStart", { source: "startup" }),
    encoding: "utf8",
    env,
  });
  expect(child.status, child.stderr).toBe(0);
  const out = JSON.parse(child.stdout);
  expect(out.systemMessage).toContain("Workit hooks are off");
  expect(out.hookSpecificOutput.additionalContext).toBe(out.systemMessage);
  expect(failures(env)).toEqual([
    expect.objectContaining({
      host: "codex_cli",
      event: "SessionStart",
      failure: "needs Node >=24, found 22.1.0",
    }),
  ]);
});

test("Given Node 22 and no Node 24, When Antigravity starts a session or calls a tool, Then the session is told, the call goes on, and each failure row names its event", () => {
  const env = bareNodeEnv({ WORKIT_HOOK_NODE_VERSION: "22.1.0" });
  delete env.T3CODE_THREAD_ID;
  const hook = (hookEventName: string) => {
    const child = spawnSync(process.execPath, [ANTIGRAVITY_LAUNCHER], {
      input: JSON.stringify({ hookEventName, conversationId: "s1", cwd: HOOK_CWD }),
      encoding: "utf8",
      env,
      timeout: 30_000,
    });
    expect(child.status, child.stderr).toBe(0);
    return JSON.parse(child.stdout);
  };
  const [step] = hook("SessionStart").injectSteps;
  expect(step.systemMessage.systemMessage).toContain("Workit hooks are off");
  expect(step.systemMessage.systemMessage).toContain("22.1.0");
  expect(hook("PreToolUse")).toEqual({});
  expect(
    failures(env)
      .map(({ host, event: name }) => `${host} ${name}`)
      .toSorted(),
  ).toEqual(["antigravity_cli PreToolUse", "antigravity_cli SessionStart"]);
});
