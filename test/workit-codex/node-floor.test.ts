// #424: the Codex hook entry fails open on a Node below the package's own
// engines minimum, before the Workit runtime loads (source and split dist).
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { asInCheckout, bareNodeEnv, fakeNode } from "../shared/helpers/hook-node";

// Never the shared /tmp itself: a hook resolving the store there would move a
// stray /tmp/.workit into this run's throwaway state dir (#892).
const HOOK_CWD = mkdtempSync(path.join(tmpdir(), "wk-hook-cwd-"));

const LAUNCHER = path.resolve(import.meta.dir, "../../packages/workit-codex/hooks/launcher.ts");
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const payload = JSON.stringify({
  hook_event_name: "PreToolUse",
  session_id: "s",
  cwd: HOOK_CWD,
  tool_name: "bash",
  tool_input: { command: "ls" },
});

const builtDist = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "wk-codex-floor-"));
  dirs.push(dir);
  const pkg = path.join(dir, "plugin");
  mkdirSync(pkg);
  asInCheckout(pkg);
  writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({ type: "module", engines: { node: ">=24" } }),
  );
  mkdirSync(path.join(pkg, "dist"));
  const built = spawnSync(
    process.execPath,
    [
      "build",
      LAUNCHER,
      "--splitting",
      "--outdir",
      path.join(pkg, "dist"),
      "--entry-naming",
      "workit-hook.js",
      "--chunk-naming",
      "workit-hook-[hash].js",
      "--target",
      "node",
      "--format",
      "esm",
    ],
    { encoding: "utf8" },
  );
  if (built.status !== 0) throw new Error(built.stderr || built.stdout);
  return path.join(pkg, "dist", "workit-hook.js");
};

for (const entry of ["source", "dist"] as const)
  test(`[${entry}] Given Node 20, When the Codex hook runs, Then it answers {} and names both versions`, () => {
    const env = bareNodeEnv({ WORKIT_HOOK_NODE_VERSION: "20.11.1" });
    const child =
      entry === "source"
        ? spawnSync(process.execPath, [LAUNCHER], { input: payload, encoding: "utf8", env })
        : spawnSync("node", [builtDist()], { input: payload, encoding: "utf8", env });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({});
    expect(child.stderr.trim()).toBe(
      "[workit] Codex hook unavailable: needs Node >=24, found 20.11.1",
    );
  }, 60_000);

test("Given Node 20 and a start.sh that has another to ask, Then the hook ends with no answer, so that one is asked", () => {
  const env = bareNodeEnv({ WORKIT_HOOK_NODE_VERSION: "20.11.1" });
  const args = [LAUNCHER, "--asked", "native next", "0"];
  const child = spawnSync(process.execPath, args, {
    input: payload,
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
  expect([child.status, child.stdout, child.stderr]).toEqual([1, "", ""]);
});

const SESSION_START = JSON.stringify({ hook_event_name: "SessionStart", session_id: "s1" });
const runSource = (env: Record<string, string>, input = payload, args: string[] = []) =>
  spawnSync(process.execPath, [LAUNCHER, ...args], {
    input,
    encoding: "utf8",
    env: bareNodeEnv({ WORKIT_HOOK_NODE_VERSION: "20.11.1", ...env }),
  });

test("Given Node 20 on PATH and a Node 24 resolved, When the Codex hook fires, Then it re-runs on it with stdin, stdout, stderr and the exit code passed through", () => {
  // The variable stops no re-run.
  const child = runSource({ WORKIT_NODE: fakeNode(), WORKIT_HOOK_REEXEC: "1" });
  expect(child.status).toBe(3);
  expect(child.stdout).toContain(`ARGV ${LAUNCHER}`);
  expect(child.stdout).toContain(payload);
  expect(child.stderr).toContain("guard=1 version=unset");
});

test("Given a launcher that was re-run already, When the PATH node is still too old, Then the Codex hook fails open instead of looping", () => {
  const child = runSource({ WORKIT_NODE: fakeNode() }, payload, ["--again"]);
  expect(child.status).toBe(0);
  expect(JSON.parse(child.stdout)).toEqual({});
});

test("Given no Node 24, When Codex fires SessionStart, Then the hook output tells the agent the hooks are off", () => {
  const child = runSource({}, SESSION_START);
  expect(child.status).toBe(0);
  const out = JSON.parse(child.stdout);
  expect(out.hookSpecificOutput.hookEventName).toBe("SessionStart");
  expect(out.hookSpecificOutput.additionalContext).toContain("Workit hooks are off");
});

// An account without a record and no HOME: every event answers, none with a stack.
const NO_HOME = path.join(HOOK_CWD, "no-home.mjs");
writeFileSync(
  NO_HOME,
  `import os from "node:os";
const none = () => { throw new Error("uv_os_homedir returned ENOENT"); };
os.homedir = none; os.userInfo = none;`,
);
test("Given no home directory, When Codex hooks fire, Then each fails open with one line that says to set HOME", () => {
  const dist = builtDist();
  for (const event of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"]) {
    const input = JSON.stringify({
      hook_event_name: event,
      session_id: "s1",
      cwd: HOOK_CWD,
      ...(event.endsWith("ToolUse")
        ? { tool_name: "bash", tool_input: { command: "git commit -m x" } }
        : {}),
    });
    const child = spawnSync("node", ["--import", pathToFileURL(NO_HOME).href, dist], {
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
    expect(child.status, `${event}: ${child.stderr}`).toBe(0);
    expect(child.stderr.trim(), event).toMatch(
      /^\[workit\] Codex hook unavailable: [^\n]*no home directory: [^\n]*set HOME [^\n]*$/u,
    );
    expect(() => JSON.parse(child.stdout), event).not.toThrow();
  }
  const old = spawnSync("node", ["--import", pathToFileURL(NO_HOME).href, dist], {
    input: payload,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...bareNodeEnv({ WORKIT_HOOK_NODE_VERSION: "20.11.1" }),
      HOME: "",
      USERPROFILE: "",
      WORKIT_STATE_DIR: "",
      XDG_STATE_HOME: "",
    },
  });
  expect(old.status, `below the floor: ${old.stderr}`).toBe(0);
  expect(old.stderr.trim()).toMatch(/^\[workit\] Codex hook unavailable: [^\n]*$/u);
  expect(JSON.parse(old.stdout)).toEqual({});
}, 60_000);
