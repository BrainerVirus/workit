// #1007 through the CLI: a configured check that ran beside an untracked
// directory the PR does not touch is a fresh run of the head, so a
// non-author `workit ledger verdict verified` records (listing the untracked
// paths) instead of check_missing or head_moved. A run beside an edit to a
// file in the diff is still no evidence.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

/** A configured `test` check on main; feature/x adds a behavior change, checked out. */
const featureRepo = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-judged-cli-"));
  dirs.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Workit Test");
  git(root, "config", "commit.gpgsign", "false");
  write(root, "package.json", JSON.stringify({ scripts: { test: "x" } }));
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  git(root, "checkout", "-qb", "feature/x");
  write(root, "src/big.ts", BIG);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "behavior change");
  return root;
};

/** The configured `test` run as the CLI records it, keyed to the worktree as it is now. */
const testRun = (root: string) =>
  appendObserved(root, {
    type: "check",
    actor: { host: "cli", session: "s-reviewer", agentId: null },
    agentFrom: "env",
    ...codeKey(root),
    name: "test",
    configured: true,
    result: "passed",
  });

const verified = async (cwd: string) => {
  let stdout = "";
  let stderr = "";
  const code = await main(["ledger", "verdict", "verified", "--how", "ran the tests", "--json"], {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "s-reviewer" },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stderr, json: () => JSON.parse(stdout) };
};

test("Given the configured test ran beside an untracked rit/ dir outside the diff, When a non-author records verified, Then it is recorded and lists the untracked paths", async () => {
  const root = featureRepo();
  write(root, "rit/old.log", "stale\n");
  testRun(root);
  const recorded = await verified(root);
  expect(recorded.code, recorded.stderr).toBe(0);
  expect(recorded.json().data).toMatchObject({
    untracked: ["rit/old.log"],
    checkEvidence: [{ name: "test", status: "fresh", via: "local" }],
  });
});

test("Given the configured test ran while a file in the diff was edited, When the edit is reverted, Then verified is refused for want of a clean run", async () => {
  const root = featureRepo();
  write(root, "src/big.ts", `${BIG}\nexport const extra = 1;\n`);
  testRun(root);
  git(root, "checkout", "--", "src/big.ts");
  const refused = await verified(root);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toStartWith("check_missing:");
});
