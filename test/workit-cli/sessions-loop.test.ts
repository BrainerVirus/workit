// #1138: end-to-end CLI tests for `workit sessions loop` inside real linked git
// worktrees with real configured `.workit/checks.json` checks and deterministic
// fake headless host executables on PATH.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { readLedger } from "@/packages/workit-core/src/ledger";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const setupRepo = (
  options: {
    branch?: string;
    checks?: Record<string, string | string[]>;
  } = {},
) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-sessions-loop-")));
  dirs.push(root);
  const mainDir = path.join(root, "repo");
  const worktreeDir = path.join(root, "wt");
  const binDir = path.join(root, "bin");
  const stateDir = path.join(root, "state");
  const configDir = path.join(root, "config");
  mkdirSync(mainDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    HOME: root,
    USERPROFILE: root,
    WORKIT_STATE_DIR: stateDir,
    WORKIT_CONFIG_DIR: configDir,
    WORKIT_SESSION_ID: "loop-cli-session",
    WORKIT_SESSION_TOKEN: "tok-worker-123",
    GIT_AUTHOR_NAME: "alice",
    GIT_AUTHOR_EMAIL: "alice@acme.test",
    GIT_COMMITTER_NAME: "alice",
    GIT_COMMITTER_EMAIL: "alice@acme.test",
  };
  delete env.WORKIT_WORKSPACE_ROOT;
  delete env.WORKIT_HOST;
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.OPENCODE_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  delete env.ANTIGRAVITY_CONVERSATION_ID;

  const git = (cwd: string, ...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env, encoding: "utf8", timeout: 30_000 });
    expect(res.status, `git ${args.join(" ")}: ${res.stderr}`).toBe(0);
  };

  git(mainDir, "init", "-q", "-b", "main");
  if (options.checks) {
    mkdirSync(path.join(mainDir, ".workit"), { recursive: true });
    writeFileSync(
      path.join(mainDir, ".workit", "checks.json"),
      JSON.stringify({ checks: options.checks }),
    );
  }
  writeFileSync(path.join(mainDir, "status.txt"), "broken\n");
  git(mainDir, "add", ".");
  git(mainDir, "commit", "-q", "-m", "chore: seed");

  const branch = options.branch ?? "feature/loop-test";
  git(mainDir, "worktree", "add", "-q", "-b", branch, worktreeDir, "main");
  return { root, mainDir, worktreeDir, binDir, env };
};

const writeExecutable = (dir: string, name: string, script: string) => {
  const file = path.join(dir, name);
  writeFileSync(file, script);
  chmodSync(file, 0o755);
  return file;
};

const cli = async (cwd: string, env: NodeJS.ProcessEnv, argv: string[]) => {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    cwd,
    env,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr };
};

const posixTest = test.skipIf(process.platform === "win32");

posixTest(
  "Given round 1 check fails and round 2 fixes it, When `workit sessions loop` runs, Then round 2 receives the exact failing tail, stops at round 2 with exit 0, and records both rounds in an intact ledger",
  async () => {
    const { root, worktreeDir, binDir, env } = setupRepo({
      checks: {
        test: [
          "sh",
          "-c",
          'if [ "$(cat status.txt)" = "fixed" ]; then echo "ALL GREEN"; exit 0; else echo "ERR_MARKER_42: status is still $(cat status.txt)"; exit 2; fi',
        ],
      },
    });
    const round1Prompt = path.join(root, "prompt-1.txt");
    const round2Prompt = path.join(root, "prompt-2.txt");
    writeExecutable(
      binDir,
      "claude",
      `#!/bin/sh
if [ "$WORKIT_LOOP_ROUND" = "1" ]; then
  printf '%s' "$2" > '${round1Prompt}'
  exit 0
fi
printf '%s' "$2" > '${round2Prompt}'
printf 'fixed\n' > status.txt
exit 0
`,
    );

    const res = await cli(worktreeDir, env, [
      "sessions",
      "loop",
      "make status.txt fixed",
      "--check",
      "test",
      "--host",
      "claude-code",
      "--max-rounds",
      "3",
      "--json",
    ]);
    expect(res.code, res.stderr).toBe(0);
    const envelope = JSON.parse(res.stdout);
    expect(envelope.ok).toBe(true);
    expect(envelope.code).toBe("ok");
    expect(envelope.data.status).toBe("passed");
    expect(envelope.data.roundsRun).toBe(2);
    expect(envelope.data.rounds).toHaveLength(2);
    expect(envelope.data.rounds[0]).toMatchObject({
      round: 1,
      status: "check_failed",
      failingCheck: { name: "test", exitCode: 2 },
    });
    expect(envelope.data.rounds[1]).toMatchObject({
      round: 2,
      status: "passed",
    });

    const p1 = readFileSync(round1Prompt, "utf8");
    const p2 = readFileSync(round2Prompt, "utf8");
    expect(p1).toContain("make status.txt fixed");
    expect(p1).not.toContain("ERR_MARKER_42");
    expect(p2).toContain("make status.txt fixed");
    expect(p2).toContain('failed check "test" (exit 2)');
    expect(p2).toContain("ERR_MARKER_42: status is still broken");

    // Ledger contains both check rows and both loop round rows, hash-chained cleanly.
    const ledger = readLedger(worktreeDir, { integrity: true });
    expect(ledger.ok).toBe(true);
    if (!ledger.ok) throw new Error(ledger.error);
    expect(ledger.value.integrity?.unverified).toEqual([]);
    expect(ledger.value.rows.filter((r) => r.type === "check")).toHaveLength(2);
    expect(ledger.value.rows.filter((r) => r.type === "sessions.loop.round")).toHaveLength(2);

    // `workit ledger list` renders the recorded rounds cleanly.
    const listed = await cli(worktreeDir, env, ["ledger", "list", "--type", "sessions.loop.round"]);
    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.stdout).toContain("round 1/3 [claude-code]: check_failed (test exit 2)");
    expect(listed.stdout).toContain("round 2/3 [claude-code]: passed");
  },
);

posixTest(
  "Given a check that never passes, When `workit sessions loop` runs with default max-rounds, Then it stops after 3 rounds with exit 1, names the failing check and next step, and records all 3 rounds",
  async () => {
    const { worktreeDir, binDir, env } = setupRepo({
      checks: {
        test: ["sh", "-c", 'echo "PERSISTENT_FAIL"; exit 3'],
      },
    });
    writeExecutable(binDir, "claude", "#!/bin/sh\nexit 0\n");

    const res = await cli(worktreeDir, env, [
      "sessions",
      "loop",
      "fix persistent failure",
      "--host",
      "claude-code",
    ]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("exhausted 3/3 round(s)");
    expect(res.stderr).toContain('last failing check "test" (exit 3)');
    expect(res.stderr).toContain("decider or human");

    const ledger = readLedger(worktreeDir, { integrity: true });
    expect(ledger.ok).toBe(true);
    if (!ledger.ok) throw new Error(ledger.error);
    expect(ledger.value.integrity?.unverified).toEqual([]);
    expect(ledger.value.rows.filter((r) => r.type === "sessions.loop.round")).toHaveLength(3);
  },
);

posixTest(
  "Given --file, --host codex, --model and multiple --check flags, When loop runs, Then codex receives --model, preserves worker session token, and runs checks in order",
  async () => {
    const { root, worktreeDir, binDir, env } = setupRepo({
      checks: {
        lint: ["sh", "-c", 'if [ -f lint.ok ]; then exit 0; else echo "LINT_BROKEN"; exit 1; fi'],
        test: ["sh", "-c", 'if [ -f test.ok ]; then exit 0; else echo "TEST_BROKEN"; exit 1; fi'],
      },
    });
    const briefFile = path.join(root, "brief.txt");
    writeFileSync(briefFile, "pass both lint and test\n");
    const seenFile = path.join(root, "codex-seen.txt");
    writeExecutable(
      binDir,
      "codex",
      `#!/bin/sh
printf '%s|%s|%s|%s|%s|%s\n' "$1" "$2" "$3" "$WORKIT_SESSION_ID" "$WORKIT_SESSION_TOKEN" "$WORKIT_WORKSPACE_ROOT" >> '${seenFile}'
if [ "$WORKIT_LOOP_ROUND" = "1" ]; then
  touch lint.ok
elif [ "$WORKIT_LOOP_ROUND" = "2" ]; then
  touch test.ok
fi
exit 0
`,
    );

    const res = await cli(worktreeDir, env, [
      "sessions",
      "loop",
      "--file",
      briefFile,
      "--check",
      "lint",
      "--check",
      "test",
      "--host",
      "codex",
      "--model",
      "gpt-5",
      "--max-rounds",
      "3",
      "--json",
    ]);
    expect(res.code, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout).data;
    expect(data.roundsRun).toBe(2);
    expect(data.checks).toEqual(["lint", "test"]);
    expect(data.rounds[0].failingCheck).toMatchObject({ name: "test", exitCode: 1 });
    expect(data.rounds[1].status).toBe("passed");

    const seen = readFileSync(seenFile, "utf8").trim().split("\n");
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe("exec|--model|gpt-5|loop-cli-session|tok-worker-123|");
  },
);

posixTest(
  "Given a headless host that exits non-zero or times out, When loop runs, Then it stops immediately without wasting further rounds",
  async () => {
    const { worktreeDir, binDir, env } = setupRepo({
      checks: { test: ["sh", "-c", "exit 0"] },
    });
    writeExecutable(binDir, "claude", "#!/bin/sh\necho 'host boom' >&2\nexit 7\n");
    const failed = await cli(worktreeDir, env, [
      "sessions",
      "loop",
      "--prompt",
      "do work",
      "--check",
      "test",
      "--host",
      "claude-code",
      "--json",
    ]);
    expect(failed.code).toBe(1);
    const failedData = JSON.parse(failed.stdout).data;
    expect(failedData.roundsRun).toBe(1);
    expect(failedData.rounds[0]).toMatchObject({ status: "host_failed", hostExitCode: 7 });

    writeExecutable(binDir, "claude", "#!/bin/sh\nsleep 5\n");
    const timedOut = await cli(worktreeDir, env, [
      "sessions",
      "loop",
      "--brief",
      "do slow work",
      "--check",
      "test",
      "--host",
      "claude-code",
      "--timeout",
      "0.2",
      "--json",
    ]);
    expect(timedOut.code).toBe(1);
    const timedOutData = JSON.parse(timedOut.stdout).data;
    expect(timedOutData.roundsRun).toBe(1);
    expect(timedOutData.rounds[0]).toMatchObject({ status: "host_timed_out", hostTimedOut: true });
  },
);

test("Given main checkout, invalid flags, missing brief, or missing/unknown check name, When loop runs, Then it refuses before spawning any host", async () => {
  const { mainDir, worktreeDir, binDir, env } = setupRepo();
  const marker = path.join(mainDir, "host-ran");
  writeExecutable(binDir, "claude", `#!/bin/sh\ntouch '${marker}'\nexit 0\n`);

  // Main checkout refused (blocked, exit 3).
  const onMain = await cli(mainDir, env, ["sessions", "loop", "do work", "--check", "test"]);
  expect(onMain.code).toBe(3);
  expect(onMain.stderr).toContain("linked git worktree");

  // Protected branch in a linked worktree refused (blocked, exit 3).
  const protectedWt = setupRepo({ branch: "develop", checks: { test: "true" } });
  const onProtected = await cli(protectedWt.worktreeDir, protectedWt.env, [
    "sessions",
    "loop",
    "do work",
    "--check",
    "test",
  ]);
  expect(onProtected.code).toBe(3);
  expect(onProtected.stderr).toContain('protected branch "develop"');

  // Missing default check when repo configures no checks (invalid_input, exit 2).
  const noDefaultCheck = await cli(worktreeDir, env, ["sessions", "loop", "do work"]);
  expect(noDefaultCheck.code).toBe(2);
  expect(noDefaultCheck.stderr).toContain("missing --check");

  // Unknown check name refused (not_found, exit 1).
  const unknownCheck = await cli(worktreeDir, env, [
    "sessions",
    "loop",
    "do work",
    "--check",
    "does-not-exist",
  ]);
  expect(unknownCheck.code).toBe(1);
  expect(unknownCheck.stderr).toContain('no configured check named "does-not-exist"');

  // Invalid flags refused (usage, exit 2).
  for (const argv of [
    ["sessions", "loop"],
    ["sessions", "loop", "a", "--prompt", "b"],
    ["sessions", "loop", "a", "--max-rounds", "0"],
    ["sessions", "loop", "a", "--tail", "abc"],
    ["sessions", "loop", "a", "--timeout", "0"],
    ["sessions", "loop", "a", "--host", "bogus"],
    ["sessions", "loop", "a", "--model", "-bad"],
  ]) {
    const bad = await cli(worktreeDir, env, argv);
    expect(bad.code, argv.join(" ")).toBe(2);
  }

  // Host was never spawned on any refusal.
  expect(() => readFileSync(marker, "utf8")).toThrow();
});
