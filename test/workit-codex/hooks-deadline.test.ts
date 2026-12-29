// Issue #309 on the Codex hook process (hooks/workit-hook.ts, the runtime entry):
// past its own deadline Codex gets its native PreToolUse shape naming the
// skip. WORKIT_HOOK_DEADLINE_MS=1 lets start-up spend the budget; no sleep.
import { afterAll, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { codexAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { fixture, tempRoot } from "@/test/workit-core/hooks/hook-fixtures";

const HOOK = path.resolve(import.meta.dir, "../../packages/workit-codex/hooks/workit-hook.ts");
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const dir = (make: () => string) => {
  const made = make();
  dirs.push(made);
  return made;
};

const runCodex = (payload: unknown, env: Record<string, string>) => {
  const cli: NodeJS.ProcessEnv = { ...process.env, ...env };
  delete cli.CODEX_INTERNAL_ORIGINATOR_OVERRIDE;
  delete cli.CODEX_ELECTRON_RESOURCES_PATH;
  const child = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: cli,
    timeout: 30_000,
  });
  return { status: child.status, json: JSON.parse(child.stdout), stderr: child.stderr };
};

const gitCommand = (cwd: string) =>
  fixture("codex", "pre-tool-use-bash", cwd, { tool_input: { command: "git status" } });

test("Given a Codex PreToolUse past the hook deadline, When Codex runs the hook, Then it gets PreToolUse output naming the skip and the skip is recorded", () => {
  const state = dir(() => mkdtempSync(path.join(tmpdir(), "workit-codex-deadline-state-")));
  const run = runCodex(gitCommand(dir(() => tempRoot("workit-codex-deadline-"))), {
    WORKIT_HOOK_DEADLINE_MS: "1",
    WORKIT_STATE_DIR: state,
  });
  expect(run.status).toBe(0);
  expect(run.json).toEqual({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      additionalContext: "workit context skipped: host under load",
    },
  });
  expect(JSON.parse(readFileSync(path.join(state, "hook-skips.jsonl"), "utf8"))).toMatchObject({
    host: "codex_cli",
    event: "shell.pre",
    outcome: "skip",
  });
});

test("Given a Codex raw push past the hard limit, When Codex runs the hook, Then it is denied unjudged and the deny is recorded", () => {
  const state = dir(() => mkdtempSync(path.join(tmpdir(), "workit-codex-deadline-state-")));
  const payload = fixture(
    "codex",
    "pre-tool-use-bash",
    dir(() => tempRoot("workit-codex-deadline-")),
    {
      tool_input: { command: "git push origin HEAD" },
    },
  );
  const run = runCodex(payload, { WORKIT_HOOK_DEADLINE_MS: "1", WORKIT_STATE_DIR: state });
  expect(run.status).toBe(0);
  expect(run.json).toEqual({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason:
        "workit: host under load, this call was not judged. Retry once; if it repeats, stop and report (lead: run the workit verb, e.g. workit pr merge).",
    },
  });
  expect(JSON.parse(readFileSync(path.join(state, "hook-skips.jsonl"), "utf8"))).toMatchObject({
    host: "codex_cli",
    event: "shell.pre",
    outcome: "deny",
  });
});

test("Given a fast Codex PreToolUse, When Codex runs the hook, Then its output is the plain dispatch output", () => {
  const cwd = dir(() => tempRoot("workit-codex-deadline-"));
  const state = dir(() => mkdtempSync(path.join(tmpdir(), "workit-codex-deadline-state-")));
  const run = runCodex(gitCommand(cwd), { WORKIT_STATE_DIR: state });
  expect(run.status).toBe(0);
  expect(run.json).toEqual(dispatchHook(codexAdapter, gitCommand(cwd), {}).json);
  expect(run.stderr).not.toContain("host under load");
});

test("Given the Codex hook launcher whose stdin never closes, When the deadline passes, Then it exits 0 with {} and records an input skip instead of hanging", async () => {
  const launcher = path.resolve(import.meta.dir, "../../packages/workit-codex/hooks/launcher.ts");
  const state = dir(() => mkdtempSync(path.join(tmpdir(), "workit-codex-stdin-stall-")));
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
    delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE;
    delete env.CODEX_ELECTRON_RESOURCES_PATH;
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
  expect(JSON.parse(readFileSync(path.join(state, "hook-skips.jsonl"), "utf8"))).toMatchObject({
    host: "codex_cli",
    event: null,
    outcome: "skip",
    stage: "input",
  });
});
