// How Claude Code starts the hooks of its plugin (docs/agents/compiled.md). hooks/hooks.json can
// name no system: as it is shipped it starts `node` with no shell, which is what Windows needs.
// On Linux and macOS Workit changes the installed copy to bin/start.sh, which needs no Node.
//
// Plain JavaScript without dependencies: the Claude Code launcher runs a copy, its
// bin/hook-start.mjs (test/workit-core/hook-start.test.ts holds them equal).
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Claude Code runs it in `sh`. Sourced, so that no second shell starts. */
export const START_COMMAND =
  'set claude-code; test -f "$CLAUDE_PLUGIN_ROOT/bin/start.sh" && . "$CLAUDE_PLUGIN_ROOT/bin/start.sh"';
const SCRIPT = "${CLAUDE_PLUGIN_ROOT}/bin/workit-hook.mjs";

/** Whether Claude Code made this folder (`<config>/plugins/cache/<marketplace>/workit/<version>`): never a checkout. */
const isInstalled = (/** @type {string} */ root) =>
  path.basename(path.resolve(root, "../../..")) === "cache";

/**
 * Has the hooks of the plugin installed at `root` start through bin/start.sh, from the next session
 * on. Whether it changed the file; where it cannot, the hooks go on starting with `node`.
 * @param {string} root
 */
export const startWithoutNode = (root, platform = process.platform) => {
  if (platform === "win32" || !isInstalled(root)) return false;
  if (!existsSync(path.join(root, "bin", "start.sh"))) return false;
  const file = path.join(root, "hooks", "hooks.json");
  const temp = `${file}.${process.pid}`;
  try {
    const config = JSON.parse(readFileSync(file, "utf8"));
    let changed = false;
    for (const group of Object.values(config.hooks).flat())
      for (const hook of group.hooks)
        if (hook.command === "node" && hook.args?.[0] === SCRIPT) {
          hook.command = START_COMMAND;
          delete hook.args;
          changed = true;
        }
    if (!changed) return false;
    // In one step: a session that starts now reads the old file or the new one.
    writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`);
    renameSync(temp, file);
    return true;
  } catch {
    rmSync(temp, { force: true });
    return false;
  }
};
