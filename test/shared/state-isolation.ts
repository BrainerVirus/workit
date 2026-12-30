// bun test preload (bunfig.toml): give the whole run a throwaway Workit state
// dir. Processes the suite spawns (the Cursor MCP server, the hook launcher,
// the CLI) inherit it, so their logs and heartbeats never land in the real
// ~/.local/state/workit. Tests that need a specific state dir still set
// WORKIT_STATE_DIR (or HOME/XDG_STATE_HOME after clearing it) themselves.
import { afterEach } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { TEST_RUN_ENV, grantsHome } from "@/packages/workit-core/src/core/account-home";
import { assertIsolatedState, guardRealHome, guardRealState } from "./real-state-guard";
import { TEST_RUN_REFUSALS } from "@/packages/workit-core/src/store/folder-store";

// Fail the run if a test left a worktree in the real state dir (a child given
// an env without this run's WORKIT_STATE_DIR), or changed the account's
// grants, seal or host settings (#859). Before the env below changes.
guardRealState();
guardRealHome();

// A host shell running the suite (OpenCode, Pi, Codex, a Claude Code-launched
// host) exports its own session id, which the CLI treats as the real session:
// a test's own WORKIT_SESSION_ID would then read as forged, and Claude Code's
// own marks, or Cursor's, make any of those variables a foreign host's (#981,
// #986). A subagent's WORKIT_SESSION_ID (`<lead>:<agent>`) made session
// teardown refuse, so the suite failed only under workers and verifiers.
// Tests that need a host session set these themselves.
for (const key of [
  "WORKIT_SESSION_ID",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CURSOR_AGENT",
  "OPENCODE_SESSION_ID",
  "PI_SESSION_ID",
  "CODEX_THREAD_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "ANTIGRAVITY_ROOT_CONVERSATION_ID",
  "T3CODE_THREAD_ID",
  "WORKIT_HOST",
  "WORKIT_AGENT_ID",
])
  delete process.env[key];

// A shell's (or CI runner's) XDG dirs would point a test that sets only HOME
// at the developer's real ~/.config (OpenCode config, Workit config): every
// test resolves them under its own HOME unless it sets them itself.
for (const key of ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"])
  delete process.env[key];

// A shell that exports a host's config dir (often the developer's real one)
// would point a test's host commands and settings at it, which the run marker
// then refuses (#859): every test resolves them under its own HOME unless it
// sets them itself.
for (const key of [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GEMINI_HOME",
  "T3_USERDATA_DIR",
  "PI_CODING_AGENT_DIR",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CONFIG",
])
  delete process.env[key];

// An agent's shell (or a git hook) exports git settings that beat a test's own
// `git -c`: GIT_EDITOR=false failed `git merge --continue`, and a GIT_DIR would
// aim every fixture at the real repo. Tests set what they need themselves.
// GIT_TERMINAL_PROMPT stays: it only stops git from waiting on a prompt.
for (const key of Object.keys(process.env))
  if (/^GIT_/i.test(key) && key.toUpperCase() !== "GIT_TERMINAL_PROMPT") delete process.env[key];

// Always a fresh dir, never an inherited one: `bun test --parallel` workers
// inherit the coordinator's env, and a shared dir made every worker share one
// ledger and its locks, and the first worker to finish deleted it under the
// rest (CI hangs, #415).
// Both dirs sit in this run's temp root, which run-temp-setup.ts removes.
const dir = path.join(tmpdir(), "state");
mkdirSync(dir);
process.env.WORKIT_STATE_DIR = dir;
// Never let a test reach the developer's real, logged-in ytrack (youtrack-ytrack.ts findYtrack).
process.env.WORKIT_NO_YTRACK = "1";
// Past its deadline (8 s for a Claude Code tool call) a hook answers only
// "context skipped" with no decision (hooks/deadline.ts, #309), so a guard test
// on a slow runner silently saw an allow (verifier-confine, 9.2 s on Windows).
// Guard tests test the guard, not the clock: a spawned hook gets 120 s, past
// the callers' own spawn timeouts, so slowness fails loud. Deadline tests set
// WORKIT_HOOK_DEADLINE_MS or pass deadlineMs themselves, which win.
process.env.WORKIT_HOOK_DEADLINE_MS = "120000";
// Never let the runner's own load hold a heavy check back (core/pressure.ts):
// the pressure gate's tests inject their own reading.
process.env.WORKIT_NO_PRESSURE_GATE = "1";

// Workit falls back to $HOME, else os.homedir(), for a state dir when an env
// has no WORKIT_STATE_DIR: a test that hands a hook an empty env
// (`dispatchHook(adapter, payload, {})`) or spawns a child with one that drops
// it wrote the developer's real ~/.local/state/workit (hook-runs counts a
// doctor then read as live hosts, #1132). Give both fallbacks a run-scoped
// home: children inherit HOME, and in-process callers read os.homedir(), which
// bun caches at startup, so it is replaced too. Tests that need a home of their
// own still set HOME (or spy os.homedir) themselves. Package caches stay where
// they were, so installs in a child do not refetch everything.
const realHome = os.homedir();
// The account's own home, for tests that check nothing lands there: on Windows
// os.userInfo() reads USERPROFILE, which is moved below.
process.env.WORKIT_TEST_ACCOUNT_HOME = realHome;
process.env.BUN_INSTALL_CACHE_DIR ??= process.env.BUN_INSTALL
  ? path.join(process.env.BUN_INSTALL, "install", "cache")
  : path.join(realHome, ".bun", "install", "cache");
if (process.platform !== "win32") process.env.npm_config_cache ??= path.join(realHome, ".npm");
const home = path.join(tmpdir(), "home");
mkdirSync(home);
process.env.HOME = home;
if (process.platform === "win32") process.env.USERPROFILE = home;
os.homedir = () => home;
assertIsolatedState(dir, home);

// A test (or a hook or CLI child it spawned) that resolved a folder store at
// the temp dir itself, a parent of it, or a folder outside it holding a
// .workit: the move would carry a real `.workit` into this run's state dir,
// deleted below (#892). Hooks fail open, so the refusal is recorded here and
// fails the test that caused it.
afterEach(() => {
  const file = path.join(dir, TEST_RUN_REFUSALS);
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  rmSync(file, { force: true });
  throw new Error(`folder-store guard tripped:\n${text}`);
});

// When the person was here last, and came back, holds for every session of a state dir, and a worker's
// test files share this one: left behind, it made a session of the next file show its open questions.
afterEach(() => {
  for (const stamp of ["person.seen", "person.back"])
    rmSync(path.join(dir, stamp), { force: true });
});

// Grants are read from the OS account's home, which no env var moves (D15):
// in-process, every test reads them from a run-scoped temp home instead, so
// the real account's workspaces.json and its seal are never read here
// (useConfigHome swaps in its own home). Child processes still read the
// account record (D15): the run marker they inherit changes nothing they read
// and only makes them refuse to write the account's seal, grants or host
// settings (core/account-home.ts testRunWriteRefusal). Keep grant assertions
// in-process.
process.env[TEST_RUN_ENV] = dir;
const accountHomeForRun = path.join(dir, "account-home");
grantsHome.resolve = () => accountHomeForRun;

// Throwaway test repos never need git's auto-maintenance, which every commit
// started as an extra process (53 of 1,285 spawns in ledger-gates; costly on
// Windows). A test that sets GIT_CONFIG_COUNT itself replaces these.
process.env.GIT_CONFIG_COUNT = "2";
process.env.GIT_CONFIG_KEY_0 = "maintenance.auto";
process.env.GIT_CONFIG_VALUE_0 = "false";
process.env.GIT_CONFIG_KEY_1 = "gc.auto";
process.env.GIT_CONFIG_VALUE_1 = "0";
