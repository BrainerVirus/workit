// How Claude Code starts the hooks of its plugin (docs/agents/compiled.md). hooks/hooks.json can
// name no system: as it is shipped it starts `node` with no shell, which is what Windows needs.
// On Linux and macOS Workit changes the installed copy to bin/start.sh, which needs no Node.
//
// Plain JavaScript without dependencies: the Claude Code launcher runs a copy, its
// bin/hook-start.mjs (test/workit-core/hook-start.test.ts holds them equal).
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * What starts bin/start.sh, here and in Codex's hooks file (a test holds them equal). A file that is
 * gone in the middle of a session is an error the person sees, as it was for `node`.
 */
export const START = {
  command: "/usr/bin/env",
  args: [
    ..."-u SHELLOPTS -u BASHOPTS -u OPTIND -u POSIXLY_CORRECT /bin/sh -c".split(" "),
    'unset -f echo test; if test -f "$0"; then . "$0"; fi; echo "[workit] the hooks are off in this session: $0 is gone; start a new session" >&2; exit 1',
    "${CLAUDE_PLUGIN_ROOT}/bin/start.sh",
    "claude-code",
  ],
};
const SCRIPT = "${CLAUDE_PLUGIN_ROOT}/bin/workit-hook.mjs";

/**
 * The hooks file that Claude Code itself put at `root`, `<config>/plugins/cache/<marketplace>/
 * workit/<version>`; null for one in a checkout, or one that a link there leads to.
 * @param {string} root
 */
const installedHooks = (root) => {
  const real = realpathSync(root);
  const cache = path.resolve(real, "../../..");
  if (path.basename(cache) !== "cache" || path.basename(path.dirname(cache)) !== "plugins")
    return null;
  const file = path.join(real, "hooks", "hooks.json");
  if (realpathSync(file) !== file) return null;
  for (let dir = real; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, ".git"))) return null;
    if (dir === path.dirname(dir)) return file;
  }
};

/**
 * Has the hooks of the plugin installed at `root` start through bin/start.sh, from the next session
 * on. Whether it changed the file; where it cannot, the hooks go on starting with `node`.
 * @param {string} root
 */
export const startWithoutNode = (root, platform = process.platform) => {
  if (platform === "win32") return false;
  const needed = [path.join(root, "bin", "start.sh"), START.command, "/bin/sh"];
  if (!needed.every((one) => existsSync(one))) return false;
  let temp = "";
  try {
    const file = installedHooks(root);
    if (!file) return false;
    const config = JSON.parse(readFileSync(file, "utf8"));
    let changed = false;
    for (const group of Object.values(config.hooks).flat())
      for (const hook of group.hooks)
        if (hook.command === "node" && hook.args?.[0] === SCRIPT) {
          Object.assign(hook, START);
          changed = true;
        }
    if (!changed) return false;
    // In one step: a session that starts now reads the old file or the new one.
    temp = `${file}.${process.pid}`;
    writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`);
    renameSync(temp, file);
    return true;
  } catch {
    if (temp) rmSync(temp, { force: true });
    return false;
  }
};
