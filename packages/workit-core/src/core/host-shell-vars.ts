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
  // T3 Code sets it for every agent it starts, whichever the provider.
  antigravity_t3: "T3CODE_THREAD_ID",
  cursor: "CURSOR_AGENT",
  pi: "PI_SESSION_ID",
} as const satisfies Record<HostId | "cursor" | "pi", string>;
