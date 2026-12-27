// Legacy shell-completion cleanup for `workit uninstall` and XDG path lookup.
// `workit completion` was removed (#1255); only removal of previously written
// Workit-owned completion files remains.
import fs from "node:fs";
import path from "node:path";
import { rmSync } from "../admin/guarded-fs";
import { workitDir } from "@workit-dev/core/src/core/workit-paths.mjs";

type Env = NodeJS.ProcessEnv;
type CompletionShell = "zsh" | "bash" | "fish" | "powershell";

const COMPLETION_MARKER = "# workit-owned-completion";

/**
 * The per-user XDG base for `kind` (the parent of Workit's own dir there),
 * from the one resolver: Workit's own overrides are not the shell's.
 */
export const xdgBase = (kind: "data" | "config", env: Env, platform: NodeJS.Platform): string =>
  path.dirname(
    workitDir(kind, { ...env, WORKIT_CONFIG: undefined, WORKIT_CONFIG_DIR: undefined }, platform),
  );

/** Where an earlier Workit wrote a per-user completion file; null for PowerShell. */
export function completionFile(
  shell: CompletionShell,
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (shell === "zsh")
    return path.join(xdgBase("data", env, platform), "zsh", "site-functions", "_workit");
  if (shell === "bash")
    return path.join(xdgBase("data", env, platform), "bash-completion", "completions", "workit");
  if (shell === "fish")
    return path.join(xdgBase("config", env, platform), "fish", "completions", "workit.fish");
  return null;
}

const owned = (file: string): boolean => {
  try {
    return fs.readFileSync(file, "utf8").includes(COMPLETION_MARKER);
  } catch {
    return false;
  }
};

/** Previously installed completion files carrying Workit's marker, for uninstall. */
export function ownedCompletionFiles(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const files: string[] = [];
  for (const shell of ["zsh", "bash", "fish"] as const) {
    const file = completionFile(shell, env, platform);
    if (file && owned(file)) files.push(file);
  }
  return files;
}

/**
 * Remove `file` only: one of Workit's completion places, still carrying
 * Workit's marker. False when it is not one, or it could not be removed.
 */
export function removeCompletion(
  file: string,
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const places = (["zsh", "bash", "fish"] as const).map((shell) =>
    completionFile(shell, env, platform),
  );
  if (!places.includes(file) || !owned(file)) return false;
  try {
    rmSync(file);
    return true;
  } catch {
    return false;
  }
}
