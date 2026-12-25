// A local git call that a busy computer slows down is not a broken repository:
// its limit lies far above any slow run, and past it the message says what
// happened. The git here is a fake that never answers.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitRun } from "@/packages/workit-core/src/fanout";
import { GIT_TIMEOUTS } from "@/packages/workit-core/src/git/bounds";
import { resolveStore } from "@/packages/workit-core/src/store/paths";

const PATH = process.env.PATH;
const limits = { ...GIT_TIMEOUTS };
const dirs: string[] = [];
afterEach(() => {
  process.env.PATH = PATH;
  Object.assign(GIT_TIMEOUTS, limits);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const stuckGit = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-git-bounds-"));
  dirs.push(dir);
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "git"), "#!/bin/sh\nexec sleep 600\n");
  chmodSync(path.join(bin, "git"), 0o755);
  process.env.PATH = `${bin}${path.delimiter}${PATH ?? ""}`;
  Object.assign(GIT_TIMEOUTS, { local: 100 });
  return dir;
};

// The fake git is a POSIX shell script.
test.skipIf(process.platform === "win32")(
  "Given git that does not answer, When its limit stops it, Then the message names the command, the limit and a busy computer, not the repository",
  () => {
    const run = gitRun(stuckGit(), ["worktree", "list", "--porcelain"]);
    expect(run.ok).toBe(false);
    expect(run.stderr).toBe(
      "git worktree list did not finish in 0.1 s and was stopped: the computer is busy or the disk is slow; run the command again",
    );
  },
);

test.skipIf(process.platform === "win32")(
  "Given git that does not answer, When the store is looked up, Then nobody is told to fix the repository",
  () => {
    const cwd = stuckGit();
    // A `.git` that is no plain layout: only git itself can tell.
    mkdirSync(path.join(cwd, ".git"));
    const found = resolveStore(cwd);
    if (!(found instanceof Error)) throw new Error("the store was found without git");
    expect(found.message).toContain("the computer is busy or the disk is slow");
    expect(found.message).not.toContain("fix the repository");
  },
);
