// The temp dir of many Windows accounts is spelled with an 8.3 short name
// (`C:\Users\RUNNER~1\AppData\Local\Temp`) while git answers with the long one,
// and it sits on another drive than the repository. CI's own temp dir is on the
// checkout's drive under its long name, so these cases bring both conditions
// themselves. Elsewhere a symlink is the second spelling.
import "@/test/shared/state-isolation";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountHome, testRunWriteRefusal } from "@/packages/workit-core/src/core/account-home";
import {
  managedWorktreeRoot,
  placeOf,
  restoreTrash,
  trashEntries,
} from "@/packages/workit-core/src/core/cleanup";
import { resolveWorkspaceFromEntries } from "@/packages/workit-core/src/core/workspaces";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { resolveStore } from "@/packages/workit-core/src/store/paths";
import { samePath } from "@/test/helpers/same-path";
import { removeDir } from "@/test/shared/helpers/remove-dir";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import { git, reset, setup, slice, sweep } from "./cleanup-world";
import { fixture } from "./hooks/hook-fixtures";

setDefaultTimeout(spawnHeavyTimeout());

const WINDOWS = process.platform === "win32";
const CLI = path.resolve(import.meta.dir, "../../packages/workit-cli/src/main.ts");
const TEMP_KEYS = ["TMPDIR", "TMP", "TEMP"] as const;
const before = Object.fromEntries(TEMP_KEYS.map((key) => [key, process.env[key]]));

let made: string;
/** The same directory twice: as Windows or a symlink shortens it, and its real path. */
let short: string;
let long: string;

/** The 8.3 spelling of `dir`; `dir` itself on a volume that makes none. */
const shortName = (dir: string): string => {
  // Asked from inside the directory: a path on the command line would need cmd's quoting.
  const script = path.join(dir, "short.cmd");
  writeFileSync(script, '@for %%I in ("%CD%") do @echo %%~sI\r\n');
  const run = spawnSync("cmd.exe", ["/d", "/c", "short.cmd"], {
    cwd: dir,
    encoding: "utf8",
    timeout: spawnHeavyTimeout(),
  });
  expect(run.status, run.stderr).toBe(0);
  return run.stdout.trim();
};

beforeAll(() => {
  const base = WINDOWS
    ? path.join(accountHome() ?? os.homedir(), "AppData", "Local", "Temp")
    : os.tmpdir();
  made = realpathSync.native(mkdtempSync(path.join(base, "wk-short-temp-")));
  long = path.join(made, "long name");
  mkdirSync(long);
  if (WINDOWS) short = shortName(long);
  else symlinkSync(long, (short = path.join(made, "short")));
  for (const key of TEMP_KEYS) process.env[key] = short;
});
afterAll(() => {
  for (const key of TEMP_KEYS)
    if (before[key] === undefined) delete process.env[key];
    else process.env[key] = before[key];
  reset();
  removeDir(made);
});

const world = () => setup(mkdtempSync(path.join(os.tmpdir(), "wk-")));

test("Given the temp dir of these cases, Then it is spelled two ways, and on CI's Windows with an 8.3 name on another drive than the checkout", () => {
  expect(realpathSync.native(short)).toBe(long);
  // A developer's Windows may make no short names, or have the checkout on C: too.
  if (WINDOWS && !process.env.GITHUB_ACTIONS) return;
  expect(short).not.toBe(long);
  if (!WINDOWS) return;
  const drive = (dir: string) => path.parse(dir).root.toLowerCase();
  expect(short).toMatch(/~\d/u);
  expect(drive(short)).not.toBe(drive(import.meta.dir));
});

test("Given a repository and a state dir under a short temp path, When a merged worktree is swept and restored, Then it goes to the trash and comes back to its place", () => {
  const at = world();
  const item = slice(at, "x");
  git(at.main, "fetch", "-q", "origin");
  // Git answers with the long name, the environment has the short one.
  expect(placeOf(realpathSync.native(item.dir), at.env)).toBe("managed");
  expect(placeOf(realpathSync.native(at.main), at.env)).toBe("scratch");

  const swept = sweep(at);
  expect(swept).toMatchObject({ kept: [], notes: [], deletedBranches: ["feature/x"] });
  expect(swept.removed).toHaveLength(1);
  const [entry] = trashEntries(at.main);
  const trash = path.join(managedWorktreeRoot(at.env), "proj", ".trash", "x");
  expect(samePath(entry.path, trash)).toBe(true);

  const back = restoreTrash(at.main, "x");
  expect(back).toMatchObject({ branch: "feature/x", notes: [] });
  expect(git(item.dir, "status", "--porcelain", "--branch")).toBe("## feature/x");
  expect(git(item.dir, "rev-parse", "HEAD")).toBe(item.head);
});

test("Given one repository spelled short and long, Then its store and its workspace are the same, and an account's settings are guarded by either spelling", () => {
  const { main } = world();
  const real = realpathSync.native(main);
  expect(resolveStore(main)).toEqual(resolveStore(real));
  for (const [glob, cwd] of [
    [path.dirname(main), real],
    [path.dirname(real), main],
  ])
    expect(resolveWorkspaceFromEntries(cwd, [{ name: "w", glob: `${glob}/**` }])?.name).toBe("w");

  // The account record has the long name, a path built from the environment the short one.
  const settings = path.join(short, "home", ".claude", "settings.json");
  expect(testRunWriteRefusal(settings, path.join(long, "home"))).toContain("refusing to write");
});

test("Given a command started with a short temp path from a checkout on another drive, When it makes a slice worktree, Then its worker may write there by either spelling and not in the lead's checkout", () => {
  const at = world();
  const run = spawnSync(
    process.execPath,
    [CLI, "fanout", "worktree", "create", "a", "--base", "main", "--json"],
    {
      cwd: at.main,
      env: { ...at.env, WORKIT_SESSION_ID: "lead-short" },
      encoding: "utf8",
      timeout: spawnHeavyTimeout(),
    },
  );
  expect(run.status, run.stderr).toBe(0);
  const tree = JSON.parse(run.stdout).data.path as string;
  expect(git(tree, "status", "--porcelain")).toBe("");
  const written = (file: string) => {
    const payload = fixture("claude-code", "pre-tool-use-write", tree, {
      tool_name: "Write",
      tool_input: { file_path: file, content: "x" },
      agent_id: "impl-short",
      agent_type: "workit:implementer",
    });
    const out = dispatchHook(claudeCodeAdapter, payload, {}).json as {
      hookSpecificOutput?: { permissionDecision?: string };
    };
    return out.hookSpecificOutput?.permissionDecision;
  };
  const shortTree = tree.replace(realpathSync.native(short), short);
  for (const dir of [realpathSync.native(tree), shortTree])
    expect(written(path.join(dir, "a.ts"))).not.toBe("deny");
  expect(written(path.join(at.main, "a.ts"))).toBe("deny");
});
