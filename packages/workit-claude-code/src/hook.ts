// Claude Code hook entry. Every hook in hooks/hooks.json runs one process
// (bin/workit-hook.mjs): stdin (native payload) → core/hooks claude-code
// adapter → stdout.
// The plugin adds only what is Claude-specific and process-scoped:
// SessionStart exports WORKIT_HOST/WORKIT_SESSION_ID through $CLAUDE_ENV_FILE,
// so `workit` calls on the Bash tool know their host. The core resends
// per-turn task context only when it changed (descriptor turnResend on-change).
import { appendFileSync } from "node:fs";
import type { catchUpStep } from "./catch-up";
import type { requestsStep } from "./requests";
import { stalePluginNotice } from "./stale-plugin";
import {
  claudeCodeAdapter,
  compactionRequest,
  hookOutput,
  type HostAdapter,
} from "@workit-dev/core/hooks";
import {
  dispatchWithin,
  hookBudget,
  PROCESS_START,
  readWithin,
  skippedHook,
  type HookDeadline,
} from "@workit-dev/core/src/hooks/deadline";
import { recordHookRun } from "@workit-dev/core/src/hooks/hook-runs";
import { preloadYtrackGate } from "@workit-dev/core/src/hooks/ytrack-loader";

/** What only this plugin's own mod asks: each in a file of its own (scripts/build.ts), so no hook of the host loads it. */
type ModStep = typeof catchUpStep | typeof requestsStep;
const MOD_STEPS = new Map([
  ["WorkitCatchUp", { file: "catch-up.js", step: "catchUpStep" }],
  ["WorkitRequests", { file: "requests.js", step: "requestsStep" }],
]);
/** Undefined for an event of the host. */
const modAnswer = async (payload: Payload): Promise<unknown> => {
  if (payload.hook_event_name === "WorkitCompact")
    return {
      text: compactionRequest({
        host: "claude_code",
        cwd: text(payload.cwd) ?? "",
        session: {
          id: text(payload.session_id) ?? "",
          agentId: null,
          agentType: null,
          parentId: null,
        },
        permissionMode: null,
        transcriptPath: null,
        event: { kind: "compact.pre", trigger: "auto" },
      }),
    };
  const asked = MOD_STEPS.get(String(payload.hook_event_name));
  if (!asked) return undefined;
  // Not a literal: the bundler would put it into this file.
  const file = new URL(asked.file, import.meta.url).href;
  const loaded = (await import(file)) as Record<string, ModStep>;
  return loaded[asked.step](payload);
};

type Sink = { write(chunk: string): unknown };

/** Session-start addendum: how the shared contract's names map onto this plugin. */
export const CLAUDE_ADDENDUM =
  "Claude Code: the workit-<name> skills are this plugin's /workit:<name> skills " +
  "(workit-shape is /workit:shape). Run workit verbs with the `workit` CLI on the Bash " +
  "tool (`workit --help`); run `workit ci wait` in the background. Agents: `implementer` " +
  "builds one brief in an isolated worktree and never records a verdict; `verifier` and " +
  "`reviewer` are read-only non-authors that record `workit ledger verdict` with the " +
  "`--session` the SubagentStart hook names for them (subagents share this session's WORKIT_SESSION_ID).";

const adapter: HostAdapter = {
  ...claudeCodeAdapter,
  addendum: () => CLAUDE_ADDENDUM,
};
type Payload = Record<string, unknown>;

const isRecord = (value: unknown): value is Payload =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** SessionStart side effect: best effort, never changes the hook decision. */
const exportSessionEnv = (env: NodeJS.ProcessEnv, sessionId: string): void => {
  const file = text(env.CLAUDE_ENV_FILE);
  if (!file) return;
  try {
    appendFileSync(
      file,
      `export WORKIT_HOST=claude_code\nexport WORKIT_SESSION_ID=${shellQuote(sessionId)}\n`,
    );
  } catch {
    // An unwritable env file only loses the convenience export.
  }
};

/** Adds one line to a hook result's additionalContext (creating it for an empty result). */
const withContext = (json: unknown, payload: Payload, line: string): unknown => {
  const base = isRecord(json) ? json : {};
  const out = isRecord(base.hookSpecificOutput) ? base.hookSpecificOutput : {};
  const prior = text(out.additionalContext);
  return {
    ...base,
    hookSpecificOutput: {
      hookEventName: payload.hook_event_name,
      ...out,
      additionalContext: prior ? `${prior}\n${line}` : line,
    },
  };
};

/** Runs one Claude Code hook invocation and returns the process exit code.
 * Past the hook deadline, counted from the process start (every caller is a
 * hook process), Claude gets a minimal result naming the skip. */
export async function runClaudeHook(
  stdin: AsyncIterable<unknown> | Iterable<unknown>,
  stdout: Sink,
  stderr: Sink = process.stderr,
  env: NodeJS.ProcessEnv = process.env,
  deadline: HookDeadline = {},
): Promise<number> {
  const budget = hookBudget(
    env,
    { startedAt: PROCESS_START, ...deadline },
    adapter.descriptor.host,
  );
  const input = await readWithin(stdin, budget);
  let raw: unknown;
  try {
    raw = input === null ? undefined : JSON.parse(input || "{}");
  } catch {
    raw = undefined;
  }
  const answer = isRecord(raw) ? await modAnswer(raw) : undefined;
  if (answer !== undefined) {
    stdout.write(`${JSON.stringify(answer)}\n`);
    return 0;
  }
  // doctor's hook_runs; the launcher's fast path answers before this runs and is not counted.
  recordHookRun(
    adapter.descriptor.host,
    isRecord(raw) ? text(raw.hook_event_name) || null : null,
    env,
  );
  await preloadYtrackGate(raw, env);
  const result =
    input === null
      ? skippedHook(adapter, undefined, env, budget, "input")
      : await dispatchWithin(adapter, raw, env, budget, deadline.dispatch);
  if (result.skipped) stderr.write(`[workit] ${result.error}\n`);
  else if (raw === undefined || result.error)
    stderr.write(
      `[workit] hook input rejected: ${raw === undefined ? "invalid JSON hook input" : result.error}\n`,
    );
  const payload = isRecord(raw) ? raw : {};
  const sessionId = text(payload.session_id);
  if (sessionId && (result.skipped || !result.error) && payload.hook_event_name === "SessionStart")
    exportSessionEnv(env, sessionId);
  const notice = result.skipped ? null : stalePluginNotice(payload, env);
  stdout.write(
    notice ? `${JSON.stringify(withContext(result.json, payload, notice))}\n` : hookOutput(result),
  );
  return result.exitCode;
}
