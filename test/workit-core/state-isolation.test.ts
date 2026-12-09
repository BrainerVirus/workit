// #1132: a hook a test runs with an env that has no WORKIT_STATE_DIR (an empty
// one, or one that drops it) resolved the state dir from the developer's real
// home and counted its run in ~/.local/state/workit/hook-runs, which doctor then
// read as a live host. The state-isolation preload gives that fallback a
// run-scoped home, and asserts it before any test runs.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { stateDir } from "@/packages/workit-core/src/core/workit-paths.mjs";
import { readHookRuns, recordHookRun } from "@/packages/workit-core/src/hooks/hook-runs";
import { assertIsolatedState } from "@/test/shared/real-state-guard";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = (prefix: string): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

/** The home the preload found before it moved HOME, USERPROFILE and os.homedir(). */
const accountHome = process.env.WORKIT_TEST_ACCOUNT_HOME ?? "";

test("Given a hook run with an empty env, When it records the run, Then it lands under the run's temp home, never the account's", () => {
  const home = process.env.HOME ?? "";
  expect(home).not.toBe(accountHome);
  expect(os.homedir()).toBe(home);
  recordHookRun("codex_cli", "PreToolUse", {});
  const dir = stateDir({});
  expect(dir.startsWith(home + path.sep)).toBe(true);
  expect(readHookRuns(dir)).toContainEqual(
    expect.objectContaining({ host: "codex_cli", event: "PreToolUse" }),
  );
});

test("Given a state dir that resolves under the account's home, When the isolation is asserted, Then it fails naming the leak", () => {
  // An empty env falls back to os.homedir(), which the preload set to the run's home.
  const state = temp("wk-isolation-state-");
  const home = process.env.HOME ?? "";
  const assert = (env: NodeJS.ProcessEnv) => () => assertIsolatedState(state, home, env, "linux");
  expect(assert({ WORKIT_STATE_DIR: state, HOME: home })).not.toThrow();
  expect(assert({ WORKIT_STATE_DIR: state, HOME: accountHome })).toThrow(
    `an env without WORKIT_STATE_DIR: ${path.join(accountHome, ".local", "state", "workit")}`,
  );
  expect(
    assert({ WORKIT_STATE_DIR: path.join(accountHome, ".local", "state", "workit"), HOME: home }),
  ).toThrow("the run's env");
});
