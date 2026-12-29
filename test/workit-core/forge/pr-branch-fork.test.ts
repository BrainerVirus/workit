// #1445 item 4: a fork PR whose head branch is `main` (or another protected
// branch) must never advise merging the fork's commit into local `main`.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileUnder } from "@/packages/workit-core/src/forge/pr-branch";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 30_000 });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

test("Given a fork PR on main while local main stands on another commit, When fileUnder runs, Then it refuses without advising a merge into local main", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-fork-main-"));
  dirs.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Workit Test");
  git(root, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(root, "a.txt"), "base\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "switch", "-q", "--detach");
  writeFileSync(path.join(root, "a.txt"), "fork change\n");
  git(root, "commit", "-qam", "fork commit");
  const forkHead = git(root, "rev-parse", "HEAD");

  const filed = fileUnder(root, "main", forkHead, {
    remote: "origin",
    ref: "refs/pull/42/head",
    head: forkHead,
    branches: [],
  });
  expect(filed.ok).toBe(false);
  if (filed.ok) throw new Error("expected refusal");
  expect(filed.unblock).toContain("do not merge a fork PR into local main");
  expect(filed.unblock).not.toContain("git switch main");
  expect(filed.unblock).not.toContain("git merge --ff-only");
  expect(filed.unblock).not.toContain("git branch main");
});
