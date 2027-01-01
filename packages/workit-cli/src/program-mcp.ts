// The MCP servers of the Codex and Antigravity plugins inside the compiled program (program.ts).
// Their own entry, scripts/launch-mcp.ts, runs only where it is the script that was started.
import path from "node:path";
// No React hook: its rules go by the name.
import { useOwnedWorkitCli as putOwnCliOnPath } from "@workit-dev/core/src/core/cli-locate";
import { ownFile } from "@workit-dev/core/src/core/compiled";
import { runStdioServer } from "../../workit-mcp/src/server";
import { detectAntigravitySurface } from "../../workit-antigravity/hooks/workit-hook";
import { antigravityContextProvider } from "../../workit-antigravity/scripts/launch-mcp";
import { detectCodexSurface } from "../../workit-codex/hooks/workit-hook";
import { codexHomeFor, installCodexAgents } from "../../workit-codex/scripts/agents";
import { codexContextProvider, syncCodexAgents } from "../../workit-codex/scripts/launch-mcp";

const pluginRoot = (): string => path.resolve(path.dirname(ownFile(import.meta.url)), "..");

export const codexServer = async (): Promise<void> => {
  const root = pluginRoot();
  if (process.argv.includes("--install-agents")) {
    const results = installCodexAgents(root, codexHomeFor(root, process.env));
    for (const r of results) process.stdout.write(`${r.action} ${r.file}\n`);
    if (results.length === 0) process.stdout.write(`no agents bundled in ${root}\n`);
    return;
  }
  putOwnCliOnPath();
  syncCodexAgents(root);
  await runStdioServer(detectCodexSurface(process.env), codexContextProvider());
};

export const antigravityServer = async (): Promise<void> => {
  // Else the provider looks for the plugin beside its own code, which is inside the program.
  process.env.PLUGIN_ROOT ||= pluginRoot();
  putOwnCliOnPath();
  await runStdioServer(detectAntigravitySurface(process.env), antigravityContextProvider());
};
