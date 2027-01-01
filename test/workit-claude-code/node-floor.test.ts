// #424: a Node below the package's own engines minimum no longer fails the
// Claude Code launcher open when a Node >= 24 exists: it re-runs the hook on
// that one. With none, it fails open (one stderr line) and SessionStart tells
// the agent once.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { bareNodeEnv, fakeNode } from "../shared/helpers/hook-node";
import { PLUGIN_DIR } from "./plugin-helpers";

// Never the shared /tmp itself: a hook resolving the store there would move a
// stray /tmp/.workit into this run's throwaway state dir (#892).
const HOOK_CWD = mkdtempSync(path.join(tmpdir(), "wk-hook-cwd-"));

const LAUNCHER = path.join(PLUGIN_DIR, "bin", "workit-hook.mjs");
const PRE_TOOL = JSON.stringify({
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  cwd: HOOK_CWD,
});
const SESSION_START = JSON.stringify({ hook_event_name: "SessionStart", session_id: "s1" });
const run = (
  version: string,
  env: Record<string, string> = {},
  input = PRE_TOOL,
  args: string[] = [],
) =>
  spawnSync("node", [LAUNCHER, ...args], {
    input,
    encoding: "utf8",
    env: bareNodeEnv({ WORKIT_HOOK_NODE_VERSION: version, ...env }),
  });

test("Given Node 20 on PATH and no Node 24 anywhere, When the launcher runs, Then it answers {} with exit 0 and names both versions", () => {
  const child = run("20.11.1");
  expect(child.status).toBe(0);
  expect(JSON.parse(child.stdout)).toEqual({});
  expect(child.stderr.trim()).toBe(
    "[workit] Claude Code hook unavailable: needs Node >=24, found 20.11.1",
  );
});

test("Given Node 24, When the launcher runs, Then the floor message is not written", () => {
  expect(run("24.0.0").stderr).not.toContain("needs Node");
});

test("Given Node 20 on PATH and a Node 24 resolved, When the hook fires, Then the launcher re-runs on it with stdin, stdout, stderr and the exit code passed through", () => {
  const node = fakeNode();
  // The variable stops no re-run.
  const child = run("20.11.1", { WORKIT_NODE: node, WORKIT_HOOK_REEXEC: "1" });
  expect(child.status).toBe(3);
  expect(child.stdout).toContain(`ARGV ${LAUNCHER}`);
  expect(child.stdout).toContain(PRE_TOOL);
  // The child carries the guard and a real (not the faked) version.
  expect(child.stderr).toContain("guard=1 version=unset");
  expect(child.stderr).not.toContain("hook unavailable");
});

test("Given a launcher that was re-run already, When the PATH node is still too old, Then the launcher fails open instead of looping", () => {
  const child = run("20.11.1", { WORKIT_NODE: fakeNode() }, PRE_TOOL, ["--again"]);
  expect(child.status).toBe(0);
  expect(JSON.parse(child.stdout)).toEqual({});
  expect(child.stderr).toContain("needs Node >=24, found 20.11.1");
});

test("Given Node 20 and no Node 24, When SessionStart fires, Then additionalContext tells the agent the hooks are off and how to fix it", () => {
  const child = run("22.19.0", {}, SESSION_START);
  expect(child.status).toBe(0);
  const out = JSON.parse(child.stdout);
  expect(out.hookSpecificOutput.hookEventName).toBe("SessionStart");
  expect(out.hookSpecificOutput.additionalContext).toContain("Workit hooks are off");
  expect(out.hookSpecificOutput.additionalContext).toContain("22.19.0");
  expect(out.hookSpecificOutput.additionalContext).toContain("workit setup");
});

// An account without a record and no HOME: every event answers, none with a stack.
const NO_HOME = path.join(HOOK_CWD, "no-home.mjs");
writeFileSync(
  NO_HOME,
  `import os from "node:os";
const none = () => { throw new Error("uv_os_homedir returned ENOENT"); };
os.homedir = none; os.userInfo = none;`,
);
for (const event of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"])
  test(`Given no home directory, When ${event} fires, Then the launcher fails open with one line that says to set HOME`, () => {
    const input = JSON.stringify({
      hook_event_name: event,
      session_id: "s1",
      cwd: HOOK_CWD,
      ...(event.endsWith("ToolUse")
        ? { tool_name: "Bash", tool_input: { command: "git commit -m x" } }
        : {}),
    });
    const child = spawnSync("node", ["--import", pathToFileURL(NO_HOME).href, LAUNCHER], {
      input,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...bareNodeEnv({}),
        HOME: "",
        USERPROFILE: "",
        WORKIT_STATE_DIR: "",
        XDG_STATE_HOME: "",
      },
    });
    expect(child.status, child.stderr).toBe(0);
    expect(child.stderr.trim()).toMatch(
      /^\[workit\] Claude Code hook unavailable: no home directory: [^\n]*set HOME [^\n]*$/u,
    );
    const loud = event === "SessionStart" || event === "UserPromptSubmit";
    expect(JSON.parse(child.stdout).systemMessage?.includes("set HOME") ?? false).toBe(loud);
  });

test("Given PreCompact when the launcher fails open (below-floor Node or no HOME), Then stdout is completely empty instead of {}", () => {
  const preCompact = JSON.stringify({
    hook_event_name: "PreCompact",
    session_id: "s1",
    cwd: HOOK_CWD,
    trigger: "auto",
  });
  const belowFloor = run("20.11.1", {}, preCompact);
  expect(belowFloor.status).toBe(0);
  expect(belowFloor.stdout).toBe("");
  expect(belowFloor.stderr).toContain("Claude Code hook unavailable: needs Node >=24");

  const noHome = spawnSync("node", ["--import", pathToFileURL(NO_HOME).href, LAUNCHER], {
    input: preCompact,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...bareNodeEnv({}),
      HOME: "",
      USERPROFILE: "",
      WORKIT_STATE_DIR: "",
      XDG_STATE_HOME: "",
    },
  });
  expect(noHome.status, noHome.stderr).toBe(0);
  expect(noHome.stdout).toBe("");
  expect(noHome.stderr).toContain("Claude Code hook unavailable: no home directory");
});
