// A finished verifier or reviewer through the real `node bin/workit-hook.mjs`:
// SubagentStart (runtime) records it in the session marker, SubagentStop (the
// launcher alone) removes it, so the stop gate stops counting it as running.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PLUGIN_DIR, runHook } from "./plugin-helpers";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const temp = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};

const home = temp("wk-claude-judge-home-");
const env = {
  HOME: home,
  CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
  WORKIT_STATE_DIR: temp("wk-claude-judge-state-"),
};
// Loading the runtime from here fails loudly: there is no such bun.
const noRuntime = {
  ...env,
  WORKIT_CLAUDE_RUNTIME: "source",
  WORKIT_BUN: path.join(home, "no-bun"),
};

/** The captured payload `name`, in `cwd`, for one agent. */
const payload = (name: string, cwd: string, agent: string) => ({
  ...JSON.parse(
    readFileSync(
      path.resolve(import.meta.dir, `../fixtures/hooks/claude-code/${name}.json`),
      "utf8",
    ),
  ),
  cwd,
  agent_id: agent,
  agent_type: "workit:verifier",
});

const repo = () => {
  const root = temp("wk-claude-judge-repo-");
  spawnSync("git", ["init", "-q", "-b", "feature/x"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20_000,
  });
  return root;
};

const start = (root: string, agent: string) => {
  const run = runHook(PLUGIN_DIR, payload("subagent-start", root, agent), env);
  expect(run.status, run.stderr).toBe(0);
};

const stop = (cwd: string, agent: string) => {
  const run = runHook(PLUGIN_DIR, payload("subagent-stop", cwd, agent), noRuntime);
  expect([run.status, run.stderr, run.json]).toEqual([0, "", {}]);
};

const marker = (root: string) => {
  const dir = path.join(root, ".git", "workit", "hooks");
  const names = readdirSync(dir);
  expect(names).toHaveLength(1);
  const file = path.join(dir, names[0]);
  return { file, text: readFileSync(file, "utf8") };
};

test("Given two verifiers started, When one stops and then the other, Then judges ends empty", () => {
  const root = repo();
  start(root, "agent-1");
  start(root, "agent-2");
  expect(JSON.parse(marker(root).text).judges).toEqual(["agent-1", "agent-2"]);
  stop(root, "agent-1");
  expect(JSON.parse(marker(root).text).judges).toEqual(["agent-2"]);
  stop(root, "agent-2");
  expect(JSON.parse(marker(root).text).judges).toEqual([]);
}, 60_000);

test("Given a running verifier, When an unknown id stops, Then the marker is unchanged", () => {
  const root = repo();
  start(root, "agent-1");
  const { file, text } = marker(root);
  // Spacing a rewrite would lose.
  const spaced = JSON.stringify(JSON.parse(text), null, 2);
  writeFileSync(file, spaced);
  stop(root, "agent-unknown");
  expect(marker(root).text).toBe(spaced);
}, 60_000);

test("Given a verifier that stops on a usage limit message, When the runtime cannot load, Then judges is still empty", () => {
  const root = repo();
  start(root, "agent-1");
  const run = runHook(
    PLUGIN_DIR,
    {
      ...payload("subagent-stop", root, "agent-1"),
      last_assistant_message: "You've hit your usage limit",
    },
    noRuntime,
  );
  expect(run.status, run.stderr).toBe(0);
  expect(run.stderr).toContain("hook unavailable");
  expect(JSON.parse(marker(root).text).judges).toEqual([]);
}, 60_000);

test("Given a session's stamps, When a subagent stops or the lead wakes without a prompt, Then the launcher stamps the one itself and leaves the other to the runtime", () => {
  const root = repo();
  start(root, "agent-9");
  const { session_id: session } = payload("subagent-start", root, "agent-9") as {
    session_id: string;
  };
  const dir = path.join(env.WORKIT_STATE_DIR, "procs", "idle", "sessions", session);
  const stamp = (name: string) => readFileSync(path.join(dir, name), "utf8").split(" ")[0];
  expect(stamp("a-agent-9")).toBe("busy");
  stop(root, "agent-9");
  expect(stamp("a-agent-9")).toBe("idle");

  const call = {
    hook_event_name: "PreToolUse",
    session_id: session,
    cwd: root,
    permission_mode: "default",
    tool_name: "Bash",
    tool_input: { command: "ls" },
    tool_use_id: "toolu_1",
  };
  writeFileSync(path.join(dir, "lead"), "idle - - 1\n");
  expect(runHook(PLUGIN_DIR, call, env).status).toBe(0);
  expect(stamp("lead")).toBe("busy");
  // At work already: the launcher answers alone, as before.
  expect(runHook(PLUGIN_DIR, call, noRuntime)).toMatchObject({ status: 0, stderr: "", json: {} });
});
