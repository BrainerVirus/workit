import { spawnSync } from "node:child_process";
import { existsSync, readlinkSync, realpathSync, statSync } from "node:fs";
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

/**
 * Antigravity spawns plugin MCP servers with `cwd` set to the plugin directory,
 * while its own host process (`agy` / `agy acp`, our `ppid`) runs with `cwd`
 * set to the user's workspace or worktree. Read that parent `cwd` read-only
 * when `cwd` is the plugin root so every simultaneous T3 thread resolves its
 * own workspace cleanly. On Windows, parent-cwd inspection is unavailable and
 * callers can set `WORKIT_WORKSPACE_ROOT` if `cwd` is the plugin directory.
 */
const parentProcessCwd = (ppid: number): string | null => {
  if (!Number.isInteger(ppid) || ppid <= 1) return null;
  try {
    if (process.platform === "linux") {
      const target = readlinkSync(`/proc/${ppid}/cwd`);
      return path.isAbsolute(target) ? target : null;
    }
    if (process.platform === "darwin") {
      const res = spawnSync("lsof", ["-a", "-p", String(ppid), "-d", "cwd", "-Fn"], {
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (res.status !== 0) return null;
      const line = res.stdout.split("\n").find((entry) => entry.startsWith("n/"));
      return line ? line.slice(1).trim() : null;
    }
  } catch {
    return null;
  }
  return null;
};

const isWithinRoot = (root: string, candidate: string): boolean => {
  try {
    const rel = path.relative(realpathSync(root), realpathSync(candidate));
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  } catch {
    const rel = path.relative(path.resolve(root), path.resolve(candidate));
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  }
};

export const resolveAntigravityWorkspaceRoot = (
  cwd: string,
  env: NodeJS.ProcessEnv,
  pluginRoot: string = defaultPluginRoot(env),
  parentCwd: () => string | null = () => parentProcessCwd(process.ppid),
): string | null => {
  const explicit = env.WORKIT_WORKSPACE_ROOT?.trim();
  const isPluginDir = (candidate: string): boolean => {
    try {
      return realpathSync(candidate) === realpathSync(pluginRoot);
    } catch {
      return path.resolve(candidate) === path.resolve(pluginRoot);
    }
  };
  const candidates: string[] = [explicit, cwd, env.PWD?.trim()].filter((v): v is string =>
    Boolean(v),
  );
  if (!explicit && isPluginDir(cwd)) {
    const fromParent = parentCwd();
    if (fromParent) candidates.push(fromParent);
  }
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate) || !existsSync(candidate)) continue;
    try {
      if (!statSync(candidate).isDirectory()) continue;
      const canonical = realpathSync(candidate);
      if (isPluginDir(canonical)) {
        if (candidate !== explicit) continue;
        const workspace = new TaskStore(canonical).readWorkspace();
        if (!workspace.ok || !workspace.data || !isWithinRoot(workspace.data.root, canonical))
          continue;
        return realpathSync(workspace.data.root);
      }
      const store = new TaskStore(canonical);
      const workspace = store.readWorkspace();
      if (!workspace.ok) continue;
      if (workspace.data) {
        if (!isWithinRoot(workspace.data.root, canonical)) continue;
        return realpathSync(workspace.data.root);
      }
      return store.root;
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
