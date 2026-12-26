import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TaskStore, type OperationContext } from "@workit-dev/core/src/core";
import { useOwnedWorkitCli } from "@workit-dev/core/src/core/cli-locate";
import { McpCapabilityUnavailableError, runStdioServer } from "@workit-dev/mcp/src/server";
import {
  antigravityCapabilities,
  detectAntigravitySurface,
  type AntigravityHost,
} from "../hooks/workit-hook";

/** The plugin root: dist/launch-mcp.js (or scripts/launch-mcp.ts) is one level down. */
const defaultPluginRoot = (env: NodeJS.ProcessEnv = process.env): string => {
  const explicit = env.PLUGIN_ROOT?.trim();
  if (explicit && path.isAbsolute(explicit)) return explicit;
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
};

export const resolveAntigravityWorkspaceRoot = (
  cwd: string,
  env: NodeJS.ProcessEnv,
  pluginRoot: string = defaultPluginRoot(env),
): string | null => {
  const explicit = env.WORKIT_WORKSPACE_ROOT?.trim();
  const isPluginDir = (candidate: string): boolean => {
    try {
      return realpathSync(candidate) === realpathSync(pluginRoot);
    } catch {
      return path.resolve(candidate) === path.resolve(pluginRoot);
    }
  };
  const candidates = [explicit, cwd, env.PWD?.trim()].filter((v): v is string => Boolean(v));
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate) || !existsSync(candidate)) continue;
    try {
      if (!statSync(candidate).isDirectory()) continue;
      const canonical = realpathSync(candidate);
      if (isPluginDir(canonical)) {
        if (candidate !== explicit) continue;
        const workspace = new TaskStore(canonical).readWorkspace();
        if (!workspace.ok || !workspace.data || workspace.data.root !== canonical) continue;
        return canonical;
      }
      const workspace = new TaskStore(canonical).readWorkspace();
      if (!workspace.ok) continue;
      if (workspace.data && workspace.data.root !== canonical) continue;
      return canonical;
    } catch {
      continue;
    }
  }
  return null;
};

export const antigravityContextProvider = (
  host: AntigravityHost = detectAntigravitySurface(process.env),
  root?: string,
): { current: () => Promise<OperationContext> } => ({
  current: async () => {
    const workspaceRoot =
      root === undefined
        ? resolveAntigravityWorkspaceRoot(process.cwd(), process.env)
        : resolveAntigravityWorkspaceRoot(process.cwd(), {
            ...process.env,
            WORKIT_WORKSPACE_ROOT: root,
          });
    if (!workspaceRoot) throw new McpCapabilityUnavailableError("workspace");
    return {
      root: workspaceRoot,
      caller: { host, actor: process.env.ANTIGRAVITY_CONVERSATION_ID?.trim() ?? "" },
      callerAttested: false,
      capabilities: antigravityCapabilities(host),
      constraints: [],
      now: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    };
  },
});

if (import.meta.main) {
  useOwnedWorkitCli();
  await runStdioServer(detectAntigravitySurface(process.env), antigravityContextProvider());
}
