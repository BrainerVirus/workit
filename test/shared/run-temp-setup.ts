// Imported first by the test/shared/temp-cleanup.ts preload, before any module
// that could read the temp dir as it loads. See run-temp.ts.
import { afterAll } from "bun:test";
import { tmpdir } from "node:os";
import { makeRunRoot, removeRunRoot, sweepRunRoots, watchRunRoot } from "./run-temp";
import { REMOVE_HOOK_MS } from "./timeouts";

const systemTemp = tmpdir();
// For real-state-guard.ts, and tests that check nothing lands there.
process.env.WORKIT_TEST_SYSTEM_TEMP = systemTemp;

const root = makeRunRoot(systemTemp);
watchRunRoot(root);
for (const key of ["TMPDIR", "TMP", "TEMP"]) process.env[key] = root;

afterAll(() => {
  const failed = removeRunRoot(root);
  if (failed) console.error(`test temp root left for a later run to remove: ${root}: ${failed}`);
}, REMOVE_HOOK_MS);

// Once per process, not per file: reading a crowded temp dir takes a while.
if (process.uptime() < 10) sweepRunRoots(systemTemp);
