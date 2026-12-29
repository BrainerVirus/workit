// #1412: a git call stopped at its limit is a result of its own, never an
// empty answer.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { forgetGitDirs, gitDirs, originUrl } from "@/packages/workit-core/src/git/facts";
import { defaultBase } from "@/packages/workit-core/src/git/default-base";
import { sweepWorktrees } from "@/packages/workit-core/src/core/cleanup";
import { gitBranch, gitCommit, gitError } from "@/packages/workit-core/src/git/ops";
import { currentBranch, remoteNames, resolveRef } from "@/packages/workit-core/src/git/rev";
import {
  callGit,
  changesRepository,
  gitStep,
  gitStops,
  GitStopped,
  limitGitPerTurn,
  stoppedWay,
  withGitBudget,
} from "@/packages/workit-core/src/git/run";
import { hangGit, killGit, restoreGit } from "@/test/shared/helpers/hung-git";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

setDefaultTimeout(spawnHeavyTimeout());
beforeEach(() => {
  forgetGitDirs();
  gitStops.clear();
});
afterEach(() => {
  restoreGit();
  gitStops.clear();
  gitStops.endAtFirst(false);
});

const plain = (): string => mkdtempSync(path.join(os.tmpdir(), "wk-stopped-"));
const repo = (): string => {
  const root = plain();
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
      cwd: root,
      timeout: 60_000,
    });
  git("init", "-q", "-b", "main");
  writeFileSync(path.join(root, "f"), "1\n");
  git("add", "f");
  git("commit", "-q", "-m", "one");
  return root;
};

test("Given a git that never answers, When a helper reads the repository, Then it throws that git was stopped, where git's own no is still null or empty", () => {
  const root = repo();
  expect(remoteNames(root)).toEqual([]);
  expect(originUrl(root)).toBeNull();
  expect(resolveRef(root, "refs/heads/none")).toBeNull();
  const outside = plain();
  expect(gitDirs(outside)).toBeNull();
  forgetGitDirs();
  hangGit();
  for (const read of [
    () => remoteNames(root),
    () => originUrl(root),
    () => resolveRef(root, "refs/heads/main"),
    () => gitDirs(root),
    () => currentBranch(root),
  ])
    expect(read).toThrow(GitStopped);
});

test("Given a stopped call, When its words are read, Then they name the subcommand, the time and that the computer may be busy, never an argument", () => {
  hangGit();
  const call = callGit("/", ["-c", "http.x=y", "ls-remote", "https://user:secret@example.test/r"]);
  expect(call).toMatchObject({ stopped: true, command: "git ls-remote", ms: 20_000 });
  expect(() => remoteNames("/")).toThrow(
    "git did not answer in time (`git remote` was stopped after 20 s); the computer or the disk may be busy",
  );
});

test("Given a repository on which git itself crashes when it opens what each ref names, When the default base is read, Then it is asked ref by ref; a git that somebody ended is not", () => {
  const cwd = repo();
  // The listing that opens each object, not the ones of names alone.
  const opensNone = (args: string[]) => !args.some((arg) => arg.includes("objecttype"));
  // The systems and builds differ in the signal of the same crash: macOS on arm64 gives SIGTRAP.
  for (const signal of ["SIGABRT", "SIGSEGV", "SIGBUS", "SIGTRAP", "SIGILL", "SIGFPE"] as const) {
    killGit(signal, opensNone);
    expect(defaultBase(cwd)).toBe("main");
    restoreGit();
  }
  killGit("SIGTERM", opensNone);
  expect(() => defaultBase(cwd)).toThrow(GitStopped);
});

test("Given a flow that changes the repository, When its change is stopped, Then the flow gets a failed step to clean up after; a stopped read ends it", () => {
  hangGit();
  const step = gitStep("/", ["switch", "-c", "feature/x"]);
  expect(step).toMatchObject({ ok: false, timedOut: true });
  expect(gitError(step)).toContain("`git switch` was stopped after 20 s");
  expect(() => gitStep("/", ["status", "--porcelain"])).toThrow(GitStopped);
});

test("Given a commit whose hook hangs, When it is stopped, Then its error has the time and what the hook had printed", () => {
  hangGit(() => false, "lint: 3 files checked\n");
  const said = gitError(gitStep("/", ["commit", "-m", "x"]));
  expect(said).toContain("`git commit` was stopped after 20 s");
  expect(said).toContain("lint: 3 files checked");
});

test("Given a git that something else killed, When it is read, Then it is stopped, not empty, and nobody says that time ran out; a killed change is a failed step", () => {
  killGit("SIGTERM");
  expect(() => remoteNames("/")).toThrow("git gave no answer (`git remote` was killed by SIGTERM)");
  const step = gitStep("/", ["commit", "-m", "x"]);
  expect(step).toMatchObject({ ok: false, timedOut: false, signal: "SIGTERM" });
  expect(step.error).not.toContain("in time");
});

test("Given a git that something else killed, When its error is told, Then it does not say that time ran out", () => {
  const said = gitError({ stderr: "", stdout: "", signal: "SIGTERM", timedOut: false });
  expect(said).toBe("git was killed by SIGTERM and printed nothing");
});

test("Given git calls that read or change, Then each is told apart by its words", () => {
  for (const args of [
    ["commit", "-m", "x"],
    ["-c", "a=b", "rebase", "--continue"],
    ["branch", "-D", "x"],
    ["config", "a.b", "c"],
    ["worktree", "add", "d"],
    ["symbolic-ref", "HEAD", "refs/heads/x"],
    ["tag", "-a", "v1", "-m", "x"],
  ])
    expect(changesRepository(args), args.join(" ")).toBe(true);
  for (const args of [
    ["config", "--get", "a.b"],
    ["branch", "--show-current"],
    ["branch"],
    ["worktree", "list", "--porcelain"],
    ["symbolic-ref", "-q", "HEAD"],
    ["remote", "get-url", "origin"],
    ["remote"],
    ["tag", "--merged", "HEAD"],
    ["log", "-1"],
  ])
    expect(changesRepository(args), args.join(" ")).toBe(false);
});

test("Given a budget, When every call in it hangs, Then all together take the budget and no more, and the first stop is told also where it was caught", () => {
  const git = hangGit();
  const { value, stop } = withGitBudget(5_000, () => {
    for (let n = 0; n < 6; n += 1)
      try {
        remoteNames("/");
      } catch {
        // As a caller that takes any failure for "nothing".
      }
    return "done";
  });
  expect(value).toBe("done");
  expect(git.spent()).toBe(5_000);
  expect(stop).toMatchObject({ stopped: true, command: "git remote", ms: 5_000 });
});

test("Given a budget inside a smaller one, Then the smaller one holds", () => {
  const git = hangGit();
  withGitBudget(1_000, () => withGitBudget(5_000, () => callGit("/", ["status"])));
  expect(git.spent()).toBe(1_000);
});

test("Given a host that runs Workit in its own process, When git hangs, Then one turn of its loop waits for the bound once, and the next turn has its own", async () => {
  const git = hangGit();
  limitGitPerTurn(3_000);
  callGit("/", ["status"]);
  callGit("/", ["status"]);
  await Promise.resolve();
  callGit("/", ["status"]);
  expect(git.spent()).toBe(3_000);
  await new Promise((resolve) => setTimeout(resolve, 5));
  callGit("/", ["status"]);
  expect(git.spent()).toBe(6_000);
});

test("Given a CLI verb whose first read was stopped and caught, When it reads again, Then it does not wait again; after a change it may still read", () => {
  const git = hangGit();
  gitStops.endAtFirst(true);
  expect(callGit("/", ["status"]).stopped).toBe(true);
  expect(() => callGit("/", ["status"])).toThrow(GitStopped);
  expect(git.calls).toHaveLength(1);
  gitStops.clear();
  gitStep("/", ["commit", "-m", "x"]);
  callGit("/", ["status"]);
  expect(git.calls).toHaveLength(3);
  expect(stoppedWay()).toContain("`git commit` had already run");
});

test("Given a repository, When git hangs, Then workit git branch does not say that there is none", () => {
  const root = repo();
  hangGit();
  expect(() => gitBranch(root, { name: "feature/x" })).toThrow(GitStopped);
});

// #1432: a git that crashes on a damaged repository in for-each-ref --contains
// (branchesContaining) or goneUpstreams is a refusal naming `git fsck`, never "run it again".
test("Given a for-each-ref that crashes during git commit --amend, Then it refuses and names git fsck; SIGTERM still stops", () => {
  const cwd = repo();
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
      cwd,
      timeout: 60_000,
    });
  git("switch", "-q", "-c", "feature/amend-crash");
  writeFileSync(path.join(cwd, "f"), "2\n");
  git("add", "f");
  git("commit", "-q", "-m", "feat: two");

  const actor = { host: "test", session: "s-amend", agentId: null };
  const notContains = (args: string[]) =>
    !(args.includes("for-each-ref") && args.includes("--contains"));
  for (const signal of ["SIGABRT", "SIGSEGV", "SIGBUS", "SIGTRAP", "SIGILL", "SIGFPE"] as const) {
    killGit(signal, notContains);
    const result = gitCommit(cwd, { amend: true, message: "feat: two edited", actor });
    restoreGit();
    expect(result.ok, signal).toBe(false);
    if (!result.ok) {
      expect(result.error, signal).toContain("git fsck");
      expect(result.unblock, signal).toContain("git fsck");
    }
  }
  killGit("SIGTERM", notContains);
  expect(() => gitCommit(cwd, { amend: true, message: "feat: two edited", actor })).toThrow(
    GitStopped,
  );
});

test("Given a for-each-ref that crashes during sweepWorktrees (goneUpstreams), Then it refuses with a note naming git fsck; SIGTERM still stops", () => {
  const cwd = repo();
  const actor = { host: "test", session: "s-sweep", agentId: null };
  const notGoneUpstreams = (args: string[]) =>
    !(args.includes("for-each-ref") && args.some((arg) => arg.includes("upstream:track")));
  for (const signal of ["SIGABRT", "SIGSEGV", "SIGBUS", "SIGTRAP", "SIGILL", "SIGFPE"] as const) {
    killGit(signal, notGoneUpstreams);
    const sweep = sweepWorktrees(cwd, { apply: false, actor });
    restoreGit();
    expect(sweep.notes.join("\n"), signal).toContain("git fsck");
    expect(sweep.removed, signal).toEqual([]);
  }
  killGit("SIGTERM", notGoneUpstreams);
  expect(() => sweepWorktrees(cwd, { apply: false, actor })).toThrow(GitStopped);
});
