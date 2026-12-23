// One temp root per test run: test/shared/run-temp-setup.ts points TMPDIR, TMP
// and TEMP there, so removing the root removes every temp dir a test makes, or
// a process it gave its `process.env`. `Bun.spawnSync` without `env` passes the
// environment bun started with, the system temp dir in it. `bun test --isolate` and
// `--parallel` run the preloads again for each file, so there it is one root
// per file and no worker ever removes another's.
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { removeTree } from "@/packages/workit-core/src/core/remove-tree";
import { identityAlive, runnerIdentity } from "@/scripts/eval/tripwire";

/**
 * Short on purpose: macOS gives a 49-character TMPDIR and a unix socket path
 * may hold 103 characters.
 */
const RUN_ROOT_PREFIX = "wkt-";
/** The process that owns a root, as `<pid>.<start>`. */
export const OWNER_FILE = ".owner";
/** What `runnerIdentity` writes there, and nothing else. */
const OWNER = /^\d+\.\d+$/u;
const MAX_AGE_MS = 24 * 3600 * 1000;

/** The root is absolute even in a relative TMPDIR: its watcher runs from `/`. */
export const makeRunRoot = (base: string): string => {
  const root = mkdtempSync(path.join(path.resolve(base), RUN_ROOT_PREFIX));
  writeFileSync(path.join(root, OWNER_FILE), runnerIdentity());
  return root;
};

/** Give the owner back its access to every dir of the tree: a test may leave a mode-0 one. */
const unlockDirs = (dir: string): void => {
  chmodSync(dir, 0o700);
  for (const entry of readdirSync(dir, { withFileTypes: true }))
    if (entry.isDirectory()) unlockDirs(path.join(dir, entry.name));
};

/** Remove a root; the reason when it could not be (Windows: a process still holds a file in it). */
export const removeRunRoot = (root: string): string | null => {
  try {
    try {
      removeTree(root);
    } catch {
      unlockDirs(root);
      removeTree(root);
    }
    return null;
  } catch (error) {
    return existsSync(root) ? (error as Error).message : null;
  }
};

/**
 * Remove the roots in `base` whose run was killed before it could: older than
 * a day, made by this user, their owner gone. Only a real dir with a regular
 * owner file in the exact format counts, so nothing a run did not make is touched.
 */
export const sweepRunRoots = (base: string, now = Date.now()): string[] => {
  const me = process.getuid?.();
  return readdirSync(base)
    .filter((name) => name.startsWith(RUN_ROOT_PREFIX))
    .map((name) => path.join(base, name))
    .filter((root) => {
      try {
        const stat = lstatSync(root);
        const file = path.join(root, OWNER_FILE);
        const owner = lstatSync(file);
        if (!owner.isFile()) return false;
        const identity = readFileSync(file, "utf8");
        return (
          stat.isDirectory() &&
          (me === undefined || stat.uid === me) &&
          now - owner.mtimeMs > MAX_AGE_MS &&
          OWNER.test(identity) &&
          !identityAlive(identity) &&
          removeRunRoot(root) === null
        );
      } catch {
        return false; // no owner file, or another run removed it first
      }
    });
};

// Waits until the owner is gone or removed the root itself, then removes what
// is left, looking again for what a child still running wrote meanwhile.
const WATCH = `(
  while [ -d "$1" ] && kill -0 "$2"; do sleep 1; done
  for _ in 1 2 3; do
    if [ -d "$1" ]; then
      find "$1" -type d ! -perm -700 -exec chmod 700 {} \\;
      rm -rf -- "$1"
    fi
    sleep 1
  done
) </dev/null >/dev/null 2>&1 &`;

/**
 * Remove `root` once this process ends without doing so. Bun runs no afterAll
 * and emits no exit on Ctrl-C or --bail, and kills a parallel worker outright,
 * so a process outside the run has to. It is a grandchild in its own session:
 * bun kills a file's direct children when the file ends. Windows has no sh;
 * there an interrupted run waits for the sweep.
 */
export const watchRunRoot = (root: string): void => {
  if (process.platform === "win32") return;
  const child = spawn("/bin/sh", ["-c", WATCH, "workit-test-temp", root, String(process.pid)], {
    cwd: "/",
    detached: true,
    env: { PATH: "/usr/bin:/bin" },
    stdio: "ignore",
  });
  child.on("error", () => {});
  child.unref();
};
