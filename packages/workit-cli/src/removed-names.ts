import { REMOVED_FAMILIES } from "@workit-dev/core/src/core/task-removed";

type Removed = { since: string; instead: string };

/**
 * Names this CLI had and has no more, a subcommand as `<verb> <name>`. Each answers with one line until the next
 * major version (docs/agents/release.md#when-a-version-is-major).
 */
export const REMOVED_NAMES: Readonly<Record<string, Removed>> = {
  machine: {
    since: "5.1",
    instead:
      "nothing replaces it; for a race or an order of steps, write a test that calls the real function",
  },
  requests: {
    since: "5.1",
    instead:
      "nothing replaces it; open requests it kept stay until you delete them, and `workit doctor` says where they are",
  },
  launch: {
    since: "5.1",
    instead: "`workit upgrade --hosts=<host>` upgrades it; then start the host itself",
  },
  breaks: {
    since: "5.1",
    instead:
      "your host's own setting says when a long session compacts (OpenCode `compaction.buffer`, Claude Code `autoCompactWindow`, Codex `model_auto_compact_token_limit`)",
  },
  "sessions ask": {
    since: "5.1",
    instead:
      "`workit sessions show <id>` finds the session; ask in it, or run your host headless yourself",
  },
  "sessions loop": {
    since: "5.1",
    instead: "nothing replaces it; ask the agent to run `workit check <name>` until it passes",
  },
  "sessions resume": {
    since: "5.1",
    instead:
      "resume it in its own host (`claude --resume <id>`, `codex resume <id>`, `opencode --session <id>`)",
  },
  // `workit_<family>` tools answer with these too (workit-mcp).
  ...Object.fromEntries(
    Object.entries(REMOVED_FAMILIES).map(([name, instead]) => [name, { since: "4.0", instead }]),
  ),
};

/** Files a repository may still hold for a removed name; `workit doctor` names them, nothing reads them. */
export const REMOVED_FILES: Readonly<Record<string, string>> = {
  ".workit/machines.json": "machine",
};

/** The one line for a removed name, or null. */
export const removedLine = (name: string): string | null => {
  if (!Object.hasOwn(REMOVED_NAMES, name)) return null;
  const { since, instead } = REMOVED_NAMES[name];
  return `workit ${name} is gone since ${since}: ${instead}`;
};
