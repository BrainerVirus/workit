// How Antigravity starts Workit's MCP server (docs/agents/compiled.md). mcp_config.json can name no
// system: as it is shipped it starts `node`, which is what Windows needs. On Linux and macOS the
// installers change the installed copy to bin/launch-mcp, which needs no Node.
//
// Plain JavaScript without dependencies: bin/install-plugin.mjs of the plugin runs a copy, its
// bin/mcp-start.mjs (test/workit-core/mcp-start.test.ts holds them equal).
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Finds the plugin as the shipped entry does: $PLUGIN_ROOT, else the folder it was started in. */
export const SERVE = {
  command: "/bin/sh",
  args: ["-c", 'exec /bin/sh "${PLUGIN_ROOT:-.}/bin/launch-mcp"'],
};

/**
 * Has the MCP server of the Antigravity plugin that an installer just copied to `root` start through
 * bin/start.sh. A link there to another folder never gets here: the installers replace it.
 * @param {string} root
 */
export const serveWithoutNode = (root, platform = process.platform) => {
  if (platform === "win32") return;
  const file = path.join(root, "mcp_config.json");
  try {
    const config = JSON.parse(readFileSync(file, "utf8"));
    Object.assign(config.mcpServers.workit, SERVE);
    writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  } catch {
    // The server then starts with `node`.
  }
};
