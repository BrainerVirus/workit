// #912 by the CLI instead of a hook: a verb whose exit code is its answer
// (`check`, `ci wait`, `pr merge`, `release …`, `verify-delivery`) ends a
// non-zero exit with one stderr line naming it and the code, so `| tail` or
// `| head` on stdout cannot hide a red or refused call.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";

const BUN = process.execPath;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = (prefix: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const setup = () => {
  const root = temp("wk-exit-line-");
  spawnSync("git", ["init", "-q", "-b", "feature/exit-line"], {
    cwd: root,
    timeout: 10_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  mkdirSync(path.join(root, ".workit"));
  writeFileSync(
    path.join(root, ".workit", "checks.json"),
    JSON.stringify({
      checks: { red: [BUN, "-e", "process.exit(1)"], green: [BUN, "-e", "0"] },
    }),
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WORKIT_SESSION_ID: "s-exit-line",
    WORKIT_WORKSPACE_ROOT: "",
    WORKIT_STATE_DIR: temp("wk-exit-line-state-"),
    WORKIT_CONFIG_DIR: temp("wk-exit-line-config-"),
    WORKIT_LEASE: "",
  };
  for (const key of ["CLAUDECODE", "OPENCODE", "OPENCODE_SESSION_ID"]) delete env[key];
  return { root, env };
};

const run = async (argv: string[]) => {
  const { root, env } = setup();
  const out = { stdout: "", stderr: "" };
  const code = await main(argv, {
    cwd: root,
    env,
    stdout: (text) => void (out.stdout += text),
    stderr: (text) => void (out.stderr += text),
  });
  return { code, ...out, last: out.stderr.trimEnd().split("\n").at(-1) ?? "" };
};

test("Given a check that fails, When it exits, Then its last stderr line names the verb and the exit code", async () => {
  const { code, last } = await run(["check", "red"]);
  expect(code).not.toBe(0);
  expect(last).toBe(`workit: error: check did not pass (failed, exit ${code})`);
});

test("Given a check that passes, When it exits 0, Then no such line is printed", async () => {
  const { code, stderr } = await run(["check", "green"]);
  expect(code).toBe(0);
  expect(stderr).not.toContain("did not pass");
});

test("Given ci wait refused (no PR to wait on), When it exits non-zero, Then the same final stderr line names it", async () => {
  const { code, last } = await run(["ci", "wait", "--timeout", "1s"]);
  expect(code).not.toBe(0);
  expect(last).toMatch(
    new RegExp(`^workit: error: ci wait did not end green \\(\\w+, exit ${code}\\)$`, "u"),
  );
});

test("Given --json, When a check fails, Then stdout stays one JSON document and the line is on stderr only", async () => {
  const { code, stdout, last } = await run(["--json", "check", "red"]);
  expect(code).not.toBe(0);
  expect(JSON.parse(stdout).ok).toBe(false);
  expect(last).toMatch(
    new RegExp(`^workit: error: check did not pass \\(\\w+, exit ${code}\\)$`, "u"),
  );
});

test("Given a verb whose exit code is not its answer, When --json and it fails, Then stderr gets no added line", async () => {
  const { code, stdout, stderr } = await run(["--json", "ledger", "show", "no-such-id"]);
  expect(code).not.toBe(0);
  expect(JSON.parse(stdout).ok).toBe(false);
  expect(stderr).not.toContain("workit: error:");
});

test("Given an agent pipes ci wait into tail in Claude Code or OpenCode, When the hook sees it, Then it is not denied", () => {
  const { root, env } = setup();
  const command = "workit ci wait | tail -5";
  const event = { action: "shell", resources: [command], effect: "allow", message: undefined };
  evaluateShellPermission(root, event);
  expect(event.effect).toBe("allow");
  const payload = {
    hook_event_name: "PreToolUse",
    session_id: "s-exit-line",
    cwd: root,
    transcript_path: null,
    permission_mode: "default",
    tool_name: "Bash",
    tool_input: { command },
    tool_use_id: "toolu_1",
  };
  const out = dispatchHook(claudeCodeAdapter, payload, env).json as {
    hookSpecificOutput?: { permissionDecision?: string };
  };
  expect(out.hookSpecificOutput?.permissionDecision ?? "allow").not.toBe("deny");
});
