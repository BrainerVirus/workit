// The Codex hook entry answers quietly, before the runtime loads, for shell
// commands that cannot matter. A shell write that names the default state
// dir's approvals registry, however it is spelled, must reach the runtime,
// whose write gate denies it (#818).
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { configDir, stateDir } from "@/packages/workit-core/src/core/workit-paths.mjs";

const LAUNCHER = path.resolve(import.meta.dir, "../../packages/workit-codex/hooks/launcher.ts");
const base = mkdtempSync(path.join(tmpdir(), "wk-codex-guard-launcher-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const home = path.join(base, "home");
const bin = path.join(base, "bin");
const root = path.join(base, "repo");
// Where Workit keeps them on this system, under the throwaway home.
const FOLDERS = {
  HOME: home,
  USERPROFILE: home,
  APPDATA: path.join(home, "AppData", "Roaming"),
  LOCALAPPDATA: path.join(home, "AppData", "Local"),
};
const state = stateDir(FOLDERS);
const config = configDir(FOLDERS);
/** A path as a POSIX shell is given it: forward slashes. */
const sh = (file: string) => file.replaceAll("\\", "/");
const below = sh(path.relative(home, state));
mkdirSync(bin, { recursive: true });
mkdirSync(path.join(state, "approvals", "grants"), { recursive: true });
spawnSync("git", ["init", "-q", "-b", "feature/x", root]);
writeFileSync(path.join(bin, "workit"), "#!/bin/sh\nexit 0\n");
chmodSync(path.join(bin, "workit"), 0o755);
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
  ...FOLDERS,
  CODEX_HOME: path.join(home, ".codex"),
};
for (const key of [
  "WORKIT_STATE_DIR",
  "XDG_STATE_HOME",
  "XDG_CONFIG_HOME",
  "WORKIT_CONFIG",
  "WORKIT_CONFIG_DIR",
])
  delete env[key];

const run = (command: string) => {
  const child = spawnSync(process.execPath, [LAUNCHER], {
    input: JSON.stringify({
      session_id: "session-1",
      cwd: root,
      model: "gpt-5",
      permission_mode: "default",
      transcript_path: null,
      hook_event_name: "PreToolUse",
      turn_id: "turn-1",
      tool_use_id: "tool-1",
      tool_name: "bash",
      tool_input: { command },
    }),
    encoding: "utf8",
    env,
  });
  expect(child.status, child.stderr).toBe(0);
  return (
    JSON.parse(child.stdout) as {
      hookSpecificOutput: { permissionDecision?: string; permissionDecisionReason?: string };
    }
  ).hookSpecificOutput;
};

test("Given a shell write that names the default approvals dir in any spelling, When the Codex hook runs, Then it is denied rather than answered quietly", () => {
  for (const command of [
    `echo '{}' > ${sh(state)}/approvals/grants/a.json`,
    `echo '{}' > ~/${below}/approvals/grants/a.json`,
    `echo '{}' > $HOME/${below}/approvals/grants/a.json`,
    `{ rm -f ~/${below}/approvals/grants/a.json; }`,
    `if true; then rm "$HOME/${below}/approvals/grants/a.json"; fi`,
    `git apply x.patch; rm ~/${below}/approvals/grants/a.json`,
  ])
    expect(run(command).permissionDecision, command).toBe("deny");
  expect(run(`ls ~/${below}/approvals`).permissionDecision).toBeUndefined();
  expect(run(`echo ok > ${sh(root)}/approvals.txt`).permissionDecision).toBeUndefined();
}, 60_000);

test("Given a neutral name that is a symlink to a guarded file or dir, or a quoted marker, When the hook runs, Then the runtime denies the write", () => {
  const grants = path.join(state, "approvals", "grants");
  writeFileSync(path.join(grants, "b.json"), "{}");
  symlinkSync(path.join(grants, "b.json"), path.join(root, "presym.json"));
  symlinkSync(grants, path.join(root, "presymdir"), "junction");
  for (const command of [
    "echo '{}' > presym.json",
    "cp x.json presymdir/new.json",
    `echo '{}' > ~/${below.replace("workit", 'work""it')}/appro""vals/grants/a.json`,
  ])
    expect(run(command).permissionDecision, command).toBe("deny");
  expect(run("echo ok > plain-2.txt").permissionDecision).toBeUndefined();
}, 60_000);

test("Given a guarded file written by `>& file`, `>&file` or `| sponge file`, or a dangling symlink in the repo to one, When the Codex hook runs, Then it is denied; fd duplications stay quiet (#843, #837)", () => {
  const targets = [
    path.join(config, "workspaces.json"),
    path.join(config, "workspaces.json.seal"),
    path.join(state, "issued", "s9.json"),
    path.join(state, "approvals", "grants", "d.json"),
  ];
  for (const [index, file] of targets.entries()) {
    mkdirSync(path.dirname(file), { recursive: true });
    rmSync(file, { force: true });
    symlinkSync(file, path.join(root, `dangling-${index}`));
    for (const command of [
      `echo '{}' >& ${sh(file)}`,
      `echo '{}' >&${sh(file)}`,
      `echo '{}' | sponge ${sh(file)}`,
      `echo '{}' > dangling-${index}`,
      `echo '{}' | sponge dangling-${index}`,
    ])
      expect(run(command).permissionDecision, command).toBe("deny");
  }
  for (const command of ["echo ok 2>&1", "echo ok >&2", "echo ok >&-"])
    expect(run(command).permissionDecision, command).toBeUndefined();
}, 60_000);
