// #1007 through the CLI, with real `workit check` runs: a run on a dirty
// worktree is never evidence for the head, whatever the dirt (an untracked
// helper the runner reads, a tracked edit), so it cannot pass a head whose
// clean run fails, and an uncommitted tracked change refuses the verdict
// whatever base is named. `workit check --clean <name>` runs the configured
// check in a temporary clean checkout of HEAD, so a reviewer with an
// unrelated untracked rit/ dir gets a clean run and a non-author
// `workit ledger verdict verified` records (listing the untracked paths).
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { appendObserved, codeKey } from "@/packages/workit-core/src/ledger";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const write = (root: string, file: string, content: string) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), content);
};

const BIG = Array.from({ length: 150 }, (_, index) => `export const v${index} = ${index};`).join(
  "\n",
);

/**
 * A configured light `lint` check (no heavy-check lease) that sources every
 * helpers/*.sh, then runs tools/assert.sh: it passes while src/app.txt says
 * GOOD. feature/x adds a behavior change, checked out; `breaks` makes it fail.
 */
const featureRepo = (breaks = false): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-judged-cli-"));
  dirs.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Workit Test");
  git(root, "config", "commit.gpgsign", "false");
  write(root, ".workit/checks.json", '{"checks":{"lint":["sh","run-checks.sh"]}}\n');
  write(
    root,
    "run-checks.sh",
    'for f in helpers/*.sh; do [ -f "$f" ] && . "./$f"; done\nsh "${RUNNER:-tools/assert.sh}"\n',
  );
  write(root, "tools/assert.sh", "grep -q GOOD src/app.txt\n");
  write(root, "src/app.txt", "GOOD\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  git(root, "checkout", "-qb", "feature/x");
  write(root, "src/big.ts", BIG);
  if (breaks) write(root, "src/app.txt", "BAD\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "behavior change");
  return root;
};

/** The session's environment, without the test host's own session variables. */
const env = (): NodeJS.ProcessEnv => {
  const out: NodeJS.ProcessEnv = { ...process.env, WORKIT_SESSION_ID: "s-reviewer" };
  for (const key of Object.keys(out))
    if (/^(CLAUDE|CODEX|OPENCODE|CURSOR|PI_)/u.test(key)) delete out[key];
  delete out.WORKIT_AGENT_ID;
  return out;
};

const cli = async (cwd: string, args: string[]) => {
  let stdout = "";
  let stderr = "";
  const split = args.includes("--") ? args.indexOf("--") : args.length;
  const code = await main([...args.slice(0, split), "--json", ...args.slice(split)], {
    cwd,
    env: env(),
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stderr, json: () => JSON.parse(stdout) };
};

const verified = (cwd: string, ...extra: string[]) =>
  cli(cwd, ["ledger", "verdict", "verified", "--how", "ran the tests", ...extra]);

test("Given an untracked rit/ dir outside the diff and only a dirty run of lint, When a non-author records verified, Then it is refused naming workit check --clean lint; after check --clean lint it is recorded and lists the untracked paths", async () => {
  const root = featureRepo();
  write(root, "rit/old.log", "stale\n");
  const dirty = await cli(root, ["check", "lint"]);
  expect(dirty.code, dirty.stderr).toBe(0);
  expect(dirty.json().data.dirty).toBe(true);
  const refused = await verified(root);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toStartWith("check_missing:");
  expect(refused.json().unblock).toContain("workit check --clean lint");

  const clean = await cli(root, ["check", "--clean", "lint"]);
  expect(clean.code, clean.stderr).toBe(0);
  const run = clean.json().data;
  expect(run).toMatchObject({ dirty: false, head: git(root, "rev-parse", "HEAD") });
  // The temporary checkout is gone, and so is its worktree entry.
  expect(existsSync(run.checkout)).toBe(false);
  expect(git(root, "worktree", "list", "--porcelain")).not.toContain(run.checkout);

  const recorded = await verified(root);
  expect(recorded.code, recorded.stderr).toBe(0);
  expect(recorded.json().data).toMatchObject({
    untracked: ["rit/old.log"],
    checkEvidence: [{ name: "lint", status: "fresh", via: "local" }],
  });
});

test("Given check --clean on a head whose check fails, When it runs beside a tracked edit that would make it pass, Then the clean run fails on the head", async () => {
  const root = featureRepo(true);
  write(root, "tools/assert.sh", "exit 0\n");
  const clean = await cli(root, ["check", "--clean", "lint"]);
  expect(clean.code).toBe(1);
  expect(clean.json().data.dirty).toBe(false);
});

test("Given check --clean with a command after --, When it runs, Then it is refused: --clean runs a configured check by name", async () => {
  const root = featureRepo();
  const refused = await cli(root, ["check", "--clean", "--name", "x", "--", "true"]);
  expect(refused.code).toBe(2);
  expect(refused.json().error).toContain("workit check --clean <name>");
});

test.each([
  ["a tracked edit to the test runner outside the diff", "tracked"],
  ["the same edit, reverted before the verdict", "reverted"],
  ["an untracked helper the runner sources", "untracked"],
])(
  "Given a head whose clean lint run fails and a passing run beside %s, When a non-author records verified, Then it is refused and the gate does not accept",
  async (_label, kind) => {
    const root = featureRepo(true);
    expect((await cli(root, ["check", "lint"])).code).toBe(1);
    if (kind === "untracked") {
      write(root, "helpers/zz.sh", "RUNNER=helpers/pass\n");
      write(root, "helpers/pass", "exit 0\n");
    } else write(root, "tools/assert.sh", "exit 0\n");
    const dirty = await cli(root, ["check", "lint"]);
    expect(dirty.code, dirty.stderr).toBe(0);
    if (kind === "reverted") git(root, "checkout", "--", "tools/assert.sh");
    const refused = await verified(root);
    expect(refused.code).toBe(3);
    expect(refused.json().error).toStartWith("check_failing:");
    const gate = await cli(root, ["ledger", "check", "--base", "main"]);
    expect(JSON.stringify(gate.json())).not.toContain('"accepted":true');
  },
);

test("Given --base names the branch itself and an edit to a file in the real diff, When a non-author records verified after a clean run, Then it is refused dirty_worktree", async () => {
  const root = featureRepo();
  expect((await cli(root, ["check", "lint"])).code).toBe(0);
  write(root, "src/big.ts", `${BIG}\nexport const extra = 1;\n`);
  const refused = await verified(root, "--base", "feature/x");
  expect(refused.code).toBe(3);
  expect(refused.json().error).toStartWith("dirty_worktree:");
});

test("Given a two-commit branch and a clean lint run, When the first commit's file is tampered and verified names --base HEAD~1, Then it is refused dirty_worktree and the gate does not accept", async () => {
  const root = featureRepo();
  write(root, "src/second.txt", "second\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "second");
  expect((await cli(root, ["check", "lint"])).code).toBe(0);
  write(root, "src/big.ts", `${BIG}\nexport const tampered = 1;\n`);
  const refused = await verified(root, "--base", "HEAD~1");
  expect(refused.code).toBe(3);
  expect(refused.json().error).toStartWith("dirty_worktree:");
  const gate = await cli(root, ["ledger", "check", "--base", "main"]);
  expect(JSON.stringify(gate.json())).not.toContain('"accepted":true');
});

test("Given the configured check ran while a file in the diff was edited, When the edit is reverted, Then verified is refused for want of a clean run", async () => {
  const root = featureRepo();
  write(root, "src/big.ts", `${BIG}\nexport const extra = 1;\n`);
  appendObserved(root, {
    type: "check",
    actor: { host: "cli", session: "s-reviewer", agentId: null },
    agentFrom: "env",
    ...codeKey(root),
    name: "lint",
    configured: true,
    result: "passed",
  });
  git(root, "checkout", "--", "src/big.ts");
  const refused = await verified(root);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toStartWith("check_missing:");
  expect(refused.json().unblock).toContain("workit check --clean lint");
});

test("Given an ignored node_modules with a third-party package and a workspace link, When check --clean runs, Then the mirror reaches the install and the clean checkout's own workspace copy, not the caller's edit; a link to the repo root reaches the clean checkout and one above it is not mirrored", async () => {
  const root = featureRepo();
  write(root, ".gitignore", "node_modules/\n");
  write(root, "packages/lib/x.txt", "CLEAN\n");
  write(
    root,
    ".workit/checks.json",
    '{"checks":{"lint":["sh","-c","grep -q CLEAN node_modules/@ws/lib/x.txt && test -f node_modules/dep/index.js && grep -q CLEAN node_modules/self/packages/lib/x.txt && test ! -e node_modules/up"]}}\n',
  );
  git(root, "add", "-A");
  git(root, "commit", "-qm", "workspace");
  write(root, "node_modules/dep/index.js", "module.exports = 1;\n");
  mkdirSync(path.join(root, "node_modules/@ws"), { recursive: true });
  symlinkSync("../../packages/lib", path.join(root, "node_modules/@ws/lib"));
  symlinkSync("..", path.join(root, "node_modules/self"));
  symlinkSync("../..", path.join(root, "node_modules/up"));
  write(root, "packages/lib/x.txt", "DIRTY\n");
  const clean = await cli(root, ["check", "--clean", "lint"]);
  expect(clean.code, clean.stderr).toBe(0);
  expect(clean.json().data.dirty).toBe(false);
  // The caller's install survives the mirror's removal.
  expect(existsSync(path.join(root, "node_modules/dep/index.js"))).toBe(true);
});
