// How the hooks of the plugin copies that Claude Code has on record start: on Linux and macOS
// without Node (core/hook-start.mjs). Claude Code can put a new copy there by itself, and as shipped
// that one starts `node`; so each start of `workit` and of the compiled program looks.
// It loads little on purpose, so not ./guarded-fs: it runs in every one of them
// (docs/agents/compiled.md has the time).
import { readFileSync } from "node:fs";
import path from "node:path";
import { testRunWriteRefusal } from "@workit-dev/core/src/core/account-home";
import { startWithoutNode } from "@workit-dev/core/src/core/hook-start.mjs";

/** Claude Code's config dir, as Claude Code itself finds it. */
export const claudeConfigDir = (home: string, env: NodeJS.ProcessEnv = process.env): string =>
  env.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude");

/** Scopes of an install that are the person's; a managed one is not ours to change. */
export const CLAUDE_SCOPES = new Set<string>(["user", "project", "local"]);

/** Whether the plugin at `root` is Workit's own, whatever marketplace it came from. */
export const isCanonicalClaudePlugin = (root: string): boolean => {
  try {
    const manifest = JSON.parse(
      readFileSync(path.join(root, ".claude-plugin", "plugin.json"), "utf8"),
    ) as { name?: string; repository?: string | { url?: string } };
    const repository =
      typeof manifest.repository === "string" ? manifest.repository : manifest.repository?.url;
    return (
      manifest.name === "workit" &&
      repository?.replace(/\.git$/, "").toLowerCase() === "https://github.com/brainervirus/workit"
    );
  } catch {
    return false;
  }
};

type Entry = { installPath?: unknown; scope?: unknown };

/** Of every project, not only of this folder's. Never throws: where it cannot, they start with `node`. */
export const startClaudeHooksWithoutNode = (
  home: string,
  env: NodeJS.ProcessEnv,
  platform = process.platform,
): void => {
  if (platform === "win32") return;
  try {
    const registry = path.join(claudeConfigDir(home, env), "plugins", "installed_plugins.json");
    const plugins: Record<string, Entry[]> = JSON.parse(readFileSync(registry, "utf8")).plugins;
    for (const [id, entries] of Object.entries(plugins)) {
      if (!id.startsWith("workit@") || !Array.isArray(entries)) continue;
      for (const { installPath: root, scope = "user" } of entries)
        if (
          typeof root === "string" &&
          CLAUDE_SCOPES.has(String(scope)) &&
          isCanonicalClaudePlugin(root) &&
          !testRunWriteRefusal(root)
        )
          startWithoutNode(root, platform);
    }
  } catch {
    // No Claude Code here, or a registry that `workit doctor` tells of.
  }
};
