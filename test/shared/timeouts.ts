// Per-test budgets for git- and spawn-heavy tests (#415). One place for the
// numbers, so a flake under load is fixed by naming the kind of test, not by a
// magic number in each file.

/** Windows runners run spawn- and git-heavy tests about 3x slower than Linux and macOS. */
const WINDOWS_SLOWDOWN = 3;

/**
 * The default per-test timeout `bun scripts/test.ts` passes (`--timeout`) to the
 * unit and packaging tiers and to every CI shard: a test that spawns a process
 * or runs git stretches past bun's 5 s default when files share the machine.
 */
export const LOADED_TIMEOUT_MS = 15_000;

/** `ms` on Linux and macOS, `WINDOWS_SLOWDOWN` times `ms` on Windows. */
export const windowsScaled = (ms: number): number =>
  process.platform === "win32" ? ms * WINDOWS_SLOWDOWN : ms;

/**
 * The budget for one test that runs git or spawns several processes (a repo
 * fixture, a CLI child per assertion): 15 s, 45 s on Windows. Pass it as the
 * third argument to `test`, or to `setDefaultTimeout` for a file of them.
 */
export const spawnHeavyTimeout = (): number => windowsScaled(LOADED_TIMEOUT_MS);

/**
 * The budget for a generated-model test (a fixed-seed loop of ~100 config
 * writes and resolutions): about 1-2 s on a dev machine, past 15 s on a loaded
 * macOS CI runner (three red runs on 2026-12-08). 60 s, 180 s on Windows.
 */
export const modelTimeout = (): number => windowsScaled(60_000);

/**
 * The budget for a shared hook that removes temp dirs. It is registered before
 * a file can set its own default, so it would get the run's 15 s: deleting a
 * worker's temp root took 17 s on a Windows runner.
 */
export const REMOVE_HOOK_MS = 120_000;
