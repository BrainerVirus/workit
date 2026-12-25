// Per-test budgets for git- and spawn-heavy tests (#415). One place for the
// numbers, so a flake under load is fixed by naming the kind of test, not by a
// magic number in each file.

/** Windows runners run spawn- and git-heavy tests about 3x slower than Linux and macOS. */
const WINDOWS_SLOWDOWN = 3;

/**
 * The default per-test timeout `bun scripts/test.ts` passes (`--timeout`) to the
 * unit and packaging tiers and to every CI shard. It only ends a test that
 * hangs: past it bun also kills the test's child processes, so a budget near a
 * slow run's time reads as "git was killed" on a busy machine (#1406: 15 s was
 * passed at load 12 to 18). A passing test never waits for it.
 */
export const LOADED_TIMEOUT_MS = 120_000;

/** `ms` on Linux and macOS, `WINDOWS_SLOWDOWN` times `ms` on Windows. */
export const windowsScaled = (ms: number): number =>
  process.platform === "win32" ? ms * WINDOWS_SLOWDOWN : ms;

/**
 * The budget for one test that runs git or spawns several processes (a repo
 * fixture, a CLI child per assertion). Pass it as the third argument to
 * `test`, or to `setDefaultTimeout` for a file of them, so that a plain
 * `bun test <file>` has it too.
 */
export const spawnHeavyTimeout = (): number => LOADED_TIMEOUT_MS;

/** The budget for a generated-model test (a fixed-seed loop of ~100 config writes and resolutions). */
export const modelTimeout = (): number => windowsScaled(LOADED_TIMEOUT_MS);

/**
 * The budget for a shared hook that removes temp dirs. It is registered before
 * a file can set its own default, so it would get bun's own 5 s in a plain `bun test`: deleting a
 * worker's temp root took 17 s on a Windows runner.
 */
export const REMOVE_HOOK_MS = 120_000;
