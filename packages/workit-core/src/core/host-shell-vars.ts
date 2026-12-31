// The one list of agent shell markers: a new host is added here, and every
// caller that asks "is this an agent's shell?" reads it. Free of runtime imports, so
// setup and the hooks load it alone.
import type { HostId } from "../hooks/protocol";

/** Per host, the variable it sets in the shells its agent runs (Cursor and Pi: hosts Workit no longer installs on). */
export const HOST_SHELL_VARS = {
  claude_code: "CLAUDECODE",
  opencode: "OPENCODE_SESSION_ID",
  codex_cli: "CODEX_THREAD_ID",
  codex_desktop: "CODEX_THREAD_ID",
  antigravity_cli: "ANTIGRAVITY_CONVERSATION_ID",
  // T3 Code sets it for every agent it starts, whichever the provider. Its terminals count as
  // an agent's too: T3 Code runs project scripts there, which an agent can start.
  antigravity_t3: "T3CODE_THREAD_ID",
  cursor: "CURSOR_AGENT",
  pi: "PI_SESSION_ID",
} as const satisfies Record<HostId | "cursor" | "pi", string>;

/** Per host family, the one of them that holds the session's id, in the order they are read (Claude Code's holds none). */
export const HOST_SESSION_ID_VARS = {
  opencode: HOST_SHELL_VARS.opencode,
  codex: HOST_SHELL_VARS.codex_cli,
  antigravity: HOST_SHELL_VARS.antigravity_cli,
} as const;
