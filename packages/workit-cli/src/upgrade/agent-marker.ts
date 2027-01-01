// The agent-shell marker the user-only verbs check (grant raises, workspace
// seal, the setup wizard's reseal). It imports only the shared list of host
// variables, so a light module such as admin/setup.ts reads it without the
// grant verb's import graph.
import { HOST_SHELL_VARS } from "@workit-dev/core/src/core/host-shell-vars";

/**
 * Best effort: every host's own variable, and the general names agents export.
 * OPENCODE stays before the host variables: pr, ledger and release compare that name.
 * WORKIT_SESSION_ID is left out: a person's own terminal may carry it.
 */
const AGENT_ENV = [
  HOST_SHELL_VARS.claude_code,
  "OPENCODE",
  ...Object.values(HOST_SHELL_VARS),
  "PI_CODING_AGENT",
  "AI_AGENT",
  "AGENT",
];

export const agentMarker = (env: NodeJS.ProcessEnv): string | undefined =>
  AGENT_ENV.find((name) => env[name]) ??
  Object.keys(env).find((name) => name.startsWith("CODEX_") && env[name]);

const HOST_NAMES: Record<string, string> = {
  [HOST_SHELL_VARS.claude_code]: "Claude Code",
  OPENCODE: "OpenCode",
  [HOST_SHELL_VARS.opencode]: "OpenCode",
  [HOST_SHELL_VARS.antigravity_cli]: "Antigravity",
  [HOST_SHELL_VARS.antigravity_t3]: "An agent in T3 Code",
  [HOST_SHELL_VARS.cursor]: "Cursor",
  [HOST_SHELL_VARS.pi]: "Pi",
};

/** The name a person knows the agent of `marker` by. */
export const agentName = (marker: string): string =>
  HOST_NAMES[marker] ?? (marker.startsWith("CODEX_") ? "Codex" : "An agent");
