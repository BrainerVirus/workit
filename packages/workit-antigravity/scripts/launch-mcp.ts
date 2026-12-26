import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { TaskStore, type OperationContext } from "@workit-dev/core/src/core";
import { useOwnedWorkitCli } from "@workit-dev/core/src/core/cli-locate";
import { McpCapabilityUnavailableError, runStdioServer } from "@workit-dev/mcp/src/server";
import {
  antigravityCapabilities,
  detectAntigravitySurface,
  type AntigravityHost,
} from "../hooks/workit-hook";

export const resolveAntigravityWorkspaceRoot = (
  pluginRoot: string,
  env: NodeJS.ProcessEnv,
): string | null => {
  const explicit = env.WORKIT_WORKSPACE_ROOT;
  const inherited = env.PWD;
  const candidate =
    explicit ??
    (inherited && path.resolve(inherited) !== path.resolve(pluginRoot) ? inherited : undefined);
  if (!candidate || !path.isAbsolute(candidate) || !existsSync(candidate)) return null;
  try {
    if (!statSync(candidate).isDirectory()) return null;
    const canonical = realpathSync(candidate);
    if (canonical === realpathSync(pluginRoot)) {
      if (!explicit) return null;
      const workspace = new TaskStore(canonical).readWorkspace();
      if (!workspace.ok || !workspace.data || workspace.data.root !== canonical) return null;
      return canonical;
    }
    const workspace = new TaskStore(canonical).readWorkspace();
    if (!workspace.ok) return null;
    if (workspace.data && workspace.data.root !== canonical) return null;
    return canonical;
  } catch {
    return null;
  }
};

export const antigravityContextProvider = (
  host: AntigravityHost = detectAntigravitySurface(process.env),
  root?: string,
): { current: () => Promise<OperationContext> } => ({
  current: async () => {
    const workspaceRoot =
      root === undefined
        ? resolveAntigravityWorkspaceRoot(process.cwd(), process.env)
        : resolveAntigravityWorkspaceRoot(process.cwd(), { WORKIT_WORKSPACE_ROOT: root });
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
