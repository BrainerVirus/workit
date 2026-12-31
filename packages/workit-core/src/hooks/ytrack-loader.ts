// Lazy loader and workspace gate for hooks/ytrack-guard.ts (#1255/#1366):
//   - On workspaces without YouTrack configured (no youtrack.json and no
//     workspace `youtrack` / `issues.provider: "youtrack"` config), the guard
//     does zero work and ytrack-guard is never loaded.
//   - `ytrack-guard` is loaded via a non-literal specifier so host hook
//     bundles (`dist/workit-hook.js`) do not bundle its ~39 KB source; each
//     host build emits `dist/ytrack-guard.js` beside `dist/workit-hook.js`.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { grantsDir } from "../autonomy";
import { compiledPart, isCompiled } from "../core/compiled";
import { resolveConfigDir } from "../core/config";
import { configDir as workitConfigDir } from "../core/workit-paths.mjs";
import { resolveWorkspaceFrom } from "../core/workspaces";
import type { HookDecision } from "./protocol";
import type { ShellDialect } from "./shell-words";
import { namesYtrack } from "./ytrack-word";

type YtrackGateFn = (
  cwd: string,
  command: string,
  dialect: ShellDialect,
  ask: boolean,
) => HookDecision | null;

const hasWorkspaceYouTrack = (cwd: string, dir: string): boolean => {
  try {
    const ws = resolveWorkspaceFrom(cwd, dir, undefined, true);
    if (!ws) return false;
    if (ws.youtrack !== undefined) return true;
    return (
      typeof ws.issues === "object" &&
      ws.issues !== null &&
      (ws.issues as { provider?: unknown }).provider === "youtrack"
    );
  } catch {
    return false;
  }
};

/**
 * Whether YouTrack is configured for `cwd` (read-only, fail-closed on a
 * workspace with YouTrack in either the active or account config dir).
 */
export const isYouTrackConfigured = (
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean => {
  try {
    const explicit = env.WORKIT_YOUTRACK_CONFIG?.trim();
    if (explicit && existsSync(explicit)) return true;
    const cfgDir =
      env === process.env
        ? resolveConfigDir()
        : env.WORKIT_CONFIG?.trim()
          ? path.dirname(path.resolve(env.WORKIT_CONFIG.trim()))
          : workitConfigDir(env);
    if (existsSync(path.join(cfgDir, "youtrack.json"))) return true;
    if (hasWorkspaceYouTrack(cwd, cfgDir)) return true;
    const accountDir = grantsDir();
    if (accountDir !== cfgDir) {
      if (existsSync(path.join(accountDir, "youtrack.json"))) return true;
      if (hasWorkspaceYouTrack(cwd, accountDir)) return true;
    }
    return false;
  } catch {
    return false;
  }
};

let cachedGate: YtrackGateFn | null = null;

/** The program without its guard refuses: nothing else would judge the call. */
const refuse: YtrackGateFn = () => ({
  kind: "deny",
  reason: "workit: the compiled program could not load its ytrack guard, so this call is refused.",
  unblock: "WORKIT_PROGRAM=0 runs Workit on Node; `workit doctor` says more",
});

/** In the compiled program the guard is a part of it, never a file beside it. */
const compiledGate = (): boolean => {
  if (!isCompiled()) return false;
  try {
    const part = compiledPart("ytrack-guard.js") as { ytrackGate?: YtrackGateFn };
    cachedGate = typeof part.ytrackGate === "function" ? part.ytrackGate : refuse;
  } catch {
    cachedGate = refuse;
  }
  return true;
};

/** Resolve the sibling ytrack-guard module (.js in dist/, .ts in source). */
const resolveGuardPath = (): string | null => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  for (const name of ["ytrack-guard.js", "ytrack-guard.ts"]) {
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
};

/**
 * Async preload for hook-process runners (`runAdapterHook`, `runClaudeHook`):
 * dynamically imports `ytrack-guard` only when `command` mentions ytrack AND
 * YouTrack is configured for `cwd`.
 */
export async function preloadYtrackGate(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (cachedGate || !raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const obj = raw as Record<string, unknown>;
  const event = obj.hook_event_name ?? obj.hookEventName;
  if (event !== "PreToolUse") return;
  const firstWorkspace = Array.isArray(obj.workspacePaths)
    ? obj.workspacePaths.find((item): item is string => typeof item === "string" && item.length > 0)
    : undefined;
  const cwd = typeof obj.cwd === "string" && obj.cwd ? obj.cwd : (firstWorkspace ?? "");
  if (!cwd) return;
  const toolInput =
    (obj.tool_input as Record<string, unknown> | undefined) ??
    ((obj.toolCall as Record<string, unknown> | undefined)?.args as
      | Record<string, unknown>
      | undefined);
  const rawCmd =
    toolInput?.command ?? toolInput?.CommandLine ?? toolInput?.commandLine ?? undefined;
  const command = Array.isArray(rawCmd)
    ? rawCmd.join(" ")
    : typeof rawCmd === "string"
      ? rawCmd
      : "";
  if (!command || !namesYtrack(command) || !isYouTrackConfigured(cwd, env)) return;
  if (compiledGate()) return;
  const target = resolveGuardPath();
  if (!target) return;
  try {
    const href = new URL(path.basename(target), import.meta.url).href;
    const mod = (await import(href)) as { ytrackGate?: YtrackGateFn };
    if (typeof mod.ytrackGate === "function") cachedGate = mod.ytrackGate;
  } catch {
    // Fail open if optional chunk is unavailable.
  }
}

/**
 * Run `ytrackGate` synchronously when YouTrack is configured for `cwd` and
 * `command` mentions `ytrack`. On non-YouTrack workspaces returns `null` with
 * zero overhead and without loading `ytrack-guard`.
 */
export const runYtrackGate = (
  cwd: string,
  command: string,
  dialect: ShellDialect,
  ask: boolean,
): HookDecision | null => {
  if (!namesYtrack(command) || !isYouTrackConfigured(cwd)) return null;
  if (!cachedGate && !compiledGate()) {
    const target = resolveGuardPath();
    if (!target) return null;
    try {
      const req = createRequire(import.meta.url);
      const mod = req(target) as { ytrackGate?: YtrackGateFn };
      if (typeof mod.ytrackGate === "function") cachedGate = mod.ytrackGate;
    } catch {
      return null;
    }
  }
  return cachedGate ? cachedGate(cwd, command, dialect, ask) : null;
};
