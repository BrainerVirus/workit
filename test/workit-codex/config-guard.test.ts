// The Codex hook entry answers quietly, before the runtime loads, for shell
// commands that cannot matter. A shell write to the config dir's
// workspaces.json or its seal (#819) must reach the runtime, whose write gate
// denies it.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { configDir } from "@/packages/workit-core/src/core/workit-paths.mjs";

const LAUNCHER = path.resolve(import.meta.dir, "../../packages/workit-codex/hooks/launcher.ts");
const base = mkdtempSync(path.join(tmpdir(), "wk-codex-config-guard-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const home = path.join(base, "home");
const bin = path.join(base, "bin");
const root = path.join(base, "repo");
mkdirSync(bin, { recursive: true });
// Where Workit keeps it on this system, under the throwaway home.
const FOLDERS = {
  HOME: home,
  USERPROFILE: home,
  APPDATA: path.join(home, "AppData", "Roaming"),
  LOCALAPPDATA: path.join(home, "AppData", "Local"),
};
const config = configDir(FOLDERS);
mkdirSync(config, { recursive: true });
/** A path as a POSIX shell is given it: forward slashes. */
const sh = (file: string) => file.replaceAll("\\", "/");
spawnSync("git", ["init", "-q", "-b", "feature/x", root]);
writeFileSync(path.join(bin, "workit"), "#!/bin/sh\nexit 0\n");
chmodSync(path.join(bin, "workit"), 0o755);
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
  ...FOLDERS,
  CODEX_HOME: path.join(home, ".codex"),
  WORKIT_STATE_DIR: path.join(home, "state"),
};
for (const key of ["XDG_CONFIG_HOME", "WORKIT_CONFIG", "WORKIT_CONFIG_DIR"]) delete env[key];

const run = (command: string, extra: NodeJS.ProcessEnv = {}) => {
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
    env: { ...env, ...extra },
  });
  expect(child.status, child.stderr).toBe(0);
  return (
    JSON.parse(child.stdout) as {
      hookSpecificOutput: { permissionDecision?: string; permissionDecisionReason?: string };
    }
  ).hookSpecificOutput;
};

test("Given a shell write to the config file, When the Codex hook runs, Then it is denied rather than answered quietly", () => {
  const dir = sh(config);
  const below = sh(path.relative(home, config));
  for (const command of [
    `echo '{}' > ${dir}/workspaces.json`,
    `sed -i s/false/true/ ~/${below}/workspaces.json`,
    `echo '{}' > ${dir}/workspaces.json.seal`,
    `mv /tmp/forged ~/${below}/workspaces.json.seal`,
    `cp /tmp/x.json ${dir}/`,
  ]) {
    const out = run(command);
    expect(out.permissionDecision, command).toBe("deny");
    expect(out.permissionDecisionReason).toContain("workit grant set <ws>");
  }
  const wc = path.join(base, "wc");
  expect(run(`cp /tmp/x.json ${sh(wc)}/`, { WORKIT_CONFIG: wc }).permissionDecision).toBe("deny");
  expect(run(`cat ${dir}/workspaces.json`).permissionDecision).toBeUndefined();
  expect(run(`echo ok > ${sh(root)}/a.txt`).permissionDecision).toBeUndefined();
}, 60_000);
