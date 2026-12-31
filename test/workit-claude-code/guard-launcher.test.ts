// The launcher's fast paths answer `{}` before the runtime loads. A shell
// write that names the default state dir's approvals registry, however it is
// spelled, must reach the runtime, whose write gate denies it, even in a repo
// with no task store (#818).
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { configDir, stateDir } from "@/packages/workit-core/src/core/workit-paths.mjs";
import { PLUGIN_DIR, runHook } from "./plugin-helpers";

const base = realpathSync(mkdtempSync(path.join(tmpdir(), "wk-claude-guard-launcher-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const repo = path.join(base, "repo");
// Where Workit keeps them on this system, under the throwaway home.
const FOLDERS = {
  HOME: base,
  USERPROFILE: base,
  APPDATA: path.join(base, "AppData", "Roaming"),
  LOCALAPPDATA: path.join(base, "AppData", "Local"),
};
const state = stateDir(FOLDERS);
const config = configDir(FOLDERS);
/** A path as a POSIX shell is given it: forward slashes. */
const sh = (file: string) => file.replaceAll("\\", "/");
const below = sh(path.relative(base, state));
mkdirSync(path.join(state, "approvals", "grants"), { recursive: true });
spawnSync("git", ["init", "-q", "-b", "feature/x", repo]);
const env = {
  ...FOLDERS,
  CLAUDE_CONFIG_DIR: path.join(base, ".claude"),
  CLAUDE_CODE_ENTRYPOINT: "cli",
  WORKIT_STATE_DIR: undefined,
  XDG_STATE_HOME: undefined,
  XDG_CONFIG_HOME: undefined,
  WORKIT_CONFIG: undefined,
  WORKIT_CONFIG_DIR: undefined,
};

type Output = {
  hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
};
const decide = (toolName: string, toolInput: Record<string, unknown>) => {
  const run = runHook(
    PLUGIN_DIR,
    {
      hook_event_name: "PreToolUse",
      session_id: "11111111-2222-3333-4444-555555555555",
      transcript_path: "/tmp/x.jsonl",
      cwd: repo,
      permission_mode: "default",
      tool_name: toolName,
      tool_input: toolInput,
      tool_use_id: "toolu_guard",
    },
    env,
  );
  expect(run.status, run.stderr).toBe(0);
  return (run.json as Output).hookSpecificOutput;
};

test("Given a repo with no task store, When a shell write or an edit names the default approvals dir in any spelling, Then the launcher sends it to the runtime, which denies it", () => {
  for (const command of [
    `echo '{}' > ${sh(state)}/approvals/grants/a.json`,
    `echo '{}' > ~/${below}/approvals/grants/a.json`,
    `echo '{}' > $HOME/${below}/approvals/grants/a.json`,
    `{ rm -f ~/${below}/approvals/grants/a.json; }`,
    `if true; then rm "$HOME/${below}/approvals/grants/a.json"; fi`,
    `git apply x.patch; rm ~/${below}/approvals/grants/a.json`,
  ]) {
    const out = decide("Bash", { command });
    expect(out?.permissionDecision, command).toBe("deny");
  }
  const grant = path.join(state, "approvals", "grants", "a.json");
  expect(decide("Write", { file_path: grant, content: "{}" })?.permissionDecision).toBe("deny");
  expect(decide("Bash", { command: `ls ~/${below}/approvals` })).toBeUndefined();
  expect(decide("Bash", { command: "echo ok > notes/approvals.txt" })).toBeUndefined();
}, 60_000);

test("Given a neutral name that is a symlink to a guarded file or dir, or a quoted marker, When the hook runs, Then the runtime denies the write", () => {
  const grants = path.join(state, "approvals", "grants");
  writeFileSync(path.join(grants, "b.json"), "{}");
  symlinkSync(path.join(grants, "b.json"), path.join(repo, "presym.json"));
  symlinkSync(grants, path.join(repo, "presymdir"), "junction");
  for (const command of [
    "echo '{}' > presym.json",
    "cp x.json presymdir/new.json",
    `echo '{}' > ~/${below.replace("workit", 'work""it')}/appro""vals/grants/a.json`,
  ])
    expect(decide("Bash", { command: command })?.permissionDecision, command).toBe("deny");
  expect(
    decide("Write", { file_path: path.join(repo, "presym.json"), content: "{}" })
      ?.permissionDecision,
  ).toBe("deny");
  expect(decide("Bash", { command: "echo ok > plain-2.txt" })).toBeUndefined();
}, 60_000);

test("Given a guarded file written by `>& file`, `>&file` or `| sponge file`, or a dangling symlink in the repo to one, When the hook runs, Then the runtime denies it; fd duplications stay quiet (#843, #837)", () => {
  const targets = [
    path.join(config, "workspaces.json"),
    path.join(config, "workspaces.json.seal"),
    path.join(state, "issued", "s9.json"),
    path.join(state, "approvals", "grants", "d.json"),
  ];
  for (const [index, file] of targets.entries()) {
    mkdirSync(path.dirname(file), { recursive: true });
    rmSync(file, { force: true });
    const link = path.join(repo, `dangling-${index}`);
    symlinkSync(file, link);
    for (const command of [
      `echo '{}' >& ${sh(file)}`,
      `echo '{}' >&${sh(file)}`,
      `echo '{}' | sponge ${sh(file)}`,
      `echo '{}' > dangling-${index}`,
      `echo '{}' | sponge dangling-${index}`,
    ])
      expect(decide("Bash", { command })?.permissionDecision, command).toBe("deny");
    for (const tool of ["Write", "Edit"])
      expect(
        decide(tool, { file_path: link, content: "{}" })?.permissionDecision,
        `${tool} ${link}`,
      ).toBe("deny");
  }
  for (const command of ["echo ok 2>&1", "echo ok >&2", "echo ok >&-"])
    expect(decide("Bash", { command }), command).toBeUndefined();
}, 60_000);

test("Given a relative dangling link to a guarded file inside a dir linked at another depth, When a write or an edit names it through the dir link, Then the launcher sends it to the runtime, which denies it (#855)", () => {
  const deep = path.join(base, "deep", "x", "y", "z");
  mkdirSync(deep, { recursive: true });
  symlinkSync(deep, path.join(repo, "ld"));
  const grant = path.join(state, "approvals", "grants", "depth.json");
  rmSync(grant, { force: true });
  symlinkSync(path.relative(deep, grant), path.join(deep, "rl"));
  for (const command of ["echo '{}' > ld/rl", "echo '{}' | sponge ld/rl"])
    expect(decide("Bash", { command })?.permissionDecision, command).toBe("deny");
  expect(
    decide("Write", { file_path: path.join(repo, "ld", "rl"), content: "{}" })?.permissionDecision,
  ).toBe("deny");
}, 60_000);
