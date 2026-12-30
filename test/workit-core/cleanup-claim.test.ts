// A cleanup, a purge and a restore of one worktree exclude each other, and what
// one of them leaves when it is killed the next one takes over. Each case stops
// a real process at one step and there runs the restore, or kills it.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { sweepBranches } from "@/packages/workit-core/src/core/cleanup";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import {
  comesBack,
  expectKilled,
  gitHook,
  job,
  KILL_SELF,
  runScript,
  start,
} from "./cleanup-claim-world";
import { actor, git, merged, reset, setup, slice, sweep } from "./cleanup-world";

// A case here starts up to ten processes one after another: 15.6 s on a loaded runner.
setDefaultTimeout(spawnHeavyTimeout() * 3);
afterEach(reset);

const STEPS = [
  { op: "sweep", match: "worktree move" },
  { op: "sweep", match: "update-ref --no-deref HEAD" },
  { op: "sweep", match: "update-ref refs/workit/trash" },
  { op: "sweep", match: "update-ref --no-deref -d refs/heads" },
  { op: "merge", match: "update-ref refs/workit/trash" },
  { op: "merge", match: "update-ref --no-deref -d refs/heads" },
] as const;

for (const { op, match } of STEPS)
  for (const when of ["before", "after"] as const) {
    test(`Given a ${op} that is ${when} its \`git ${match}\`, When a restore runs right then, Then nothing is lost`, () => {
      const world = setup();
      const item = slice(world, "x");
      git(world.main, "fetch", "-q", "origin");
      const restore = job(world, item, "restore");
      const log = path.join(world.root, "restore.log");
      const { prelude, hit } = gitHook(world, match, when, runScript(restore, log));
      const run = start(world, job(world, item, op, prelude));
      expect(run.status, run.stderr).toBe(0);
      expect(existsSync(hit)).toBe(true);
      expect(readFileSync(log, "utf8")).toMatch(/is working on it \(pid \d+\); try again|"path":/u);
      comesBack(world, item);
    });

    test(`Given a ${op} killed ${when} its \`git ${match}\`, Then a restore brings the worktree back; so it does after one more cleanup`, async () => {
      for (const again of [false, true]) {
        const world = setup();
        const item = slice(world, "x");
        git(world.main, "fetch", "-q", "origin");
        const { prelude, hit } = gitHook(world, match, when, KILL_SELF);
        expectKilled(start(world, job(world, item, op, prelude)));
        expect(existsSync(hit)).toBe(true);
        if (again) {
          sweep(world);
          sweepBranches(world.main, { apply: true, actor, forge: null });
          await merged(world, item, world.main);
        }
        comesBack(world, item);
      }
    });
  }
