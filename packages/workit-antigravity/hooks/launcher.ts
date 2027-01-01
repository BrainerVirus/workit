// Antigravity hook entry (dist/workit-hook.js, built with code splitting).
// Fast-paths no-op PreToolUse, PostToolUse, and follow-up PreInvocation calls
// before loading the Workit runtime chunk.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isCompiled, ownFile } from "@workit-dev/core/src/core/compiled";
import { dropTestVariables, programOn, takeAsked } from "@workit-dev/core/src/core/program-bin.mjs";

// An exit code other than 0 says "no answer": bin/start.sh then gives one, and the app must
// not get two. What fails after the answer changes nothing for the app.
process.once("exit", () => {
  if (process.stdout.bytesWritten > 0) process.exitCode = 0;
});

const pluginRoot = path.resolve(path.dirname(ownFile(import.meta.url)), "..");
dropTestVariables(pluginRoot);
const foundNode = process.env.WORKIT_HOOK_NODE_VERSION || process.versions.node;
const nodeFloor = (): { range: string; floor: number[] } | null => {
  try {
    const range = (
      JSON.parse(readFileSync(path.join(pluginRoot, "package.json"), "utf8")) as {
        engines?: { node?: string };
      }
    ).engines?.node;
    const min = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(range ?? ""));
    if (!min || !range) return null;
    const floor = [min[1], min[2] ?? 0, min[3] ?? 0].map(Number);
    const have = String(foundNode).replace(/^v/, "").split(".").map(Number);
    for (let i = 0; i < 3; i++) {
      const a = have[i] ?? 0;
      if (Number.isNaN(a)) return null;
      if (a !== floor[i]) return a < floor[i] ? { range, floor } : null;
    }
    return null;
  } catch {
    return null;
  }
};

const antigravityHost = (): "antigravity_cli" | "antigravity_t3" =>
  process.env.T3CODE_THREAD_ID?.trim() ? "antigravity_t3" : "antigravity_cli";

const tooOld = nodeFloor();
if (tooOld) {
  let code = 0;
  try {
    const { belowFloor } = await import("./fail-loud");
    code = await belowFloor(
      antigravityHost(),
      { ...tooOld, found: foundNode },
      ownFile(import.meta.url),
    );
  } catch (error) {
    process.stderr.write(
      `[workit] Antigravity hook unavailable: needs Node ${tooOld.range}, found ${foundNode} (${error instanceof Error ? error.message : String(error)})\n`,
    );
    process.stdout.write("{}\n");
  }
  process.exitCode = code;
} else {
  // What bin/start.sh has asked already, and when the call began.
  const asked = isCompiled() ? { native: false, program: false } : takeAsked();
  const { useOwnedWorkitCli } = await import("@workit-dev/core/src/core/cli-locate");
  try {
    useOwnedWorkitCli();
  } catch {
    // No home directory: the runtime below fails open.
  }
  const { mayRunUserOnly } = await import("@workit-dev/core/src/hooks/delivery-verbs");
  const { shellMayMatter } = await import("@workit-dev/core/src/hooks/prefilter");
  const { standingPending } = await import("@workit-dev/core/src/hooks/standing-signal");
  const { procNoticeFile } = await import("@workit-dev/core/src/hooks/server-gate");
  const { stampedIdle } = await import("@workit-dev/core/src/core/procs-stamp");
  const { recordHookRun } = await import("@workit-dev/core/src/hooks/hook-runs");
  const { hasYouTrackConfig } = await import("@workit-dev/core/src/hooks/write-reach");
  const { namesYtrack } = await import("@workit-dev/core/src/hooks/ytrack-word");
  const { dropPostToolStamps, mayRunWorkit } =
    await import("@workit-dev/core/src/hooks/stamp-hint");
  const { helperIsDue } = await import("@workit-dev/core/src/hooks/antigravity-helpers");
  const { readLauncherStdin } = await import("@workit-dev/core/src/hooks/launcher-stdin");

  // Bound stdin below the shortest host timeout (Stop: 20 s; deadline 16 s) so a stalled pipe fails open first.
  const rawPayload = await readLauncherStdin(process.stdin, {
    host: antigravityHost(),
    defaultMs: 16_000,
  });
  const payload = rawPayload ?? "";

  // The app names a helper's lead to its hooks in the payload only; the Rust binary and the
  // compiled program read it where a helper's shell has it.
  const isHelperTurn = ((): boolean => {
    try {
      const { conversationId, rootConversationId, hookEventName } = JSON.parse(payload) as Record<
        string,
        unknown
      >;
      if (typeof rootConversationId !== "string" || !rootConversationId.trim()) return false;
      process.env.ANTIGRAVITY_ROOT_CONVERSATION_ID = rootConversationId;
      if (typeof conversationId !== "string" || conversationId === rootConversationId) return false;
      return hookEventName === "Stop" || helperIsDue(rootConversationId, conversationId);
    } catch {
      return false;
    }
  })();

  const SHELL_TOOLS = new Set(["run_command", "bash", "shell"]);
  const WRITE_TOOLS = new Set(["editfile", "writefile", "edit", "write", "applypatch"]);
  const ALWAYS_RUNTIME_TOOLS = new Set([
    "ask_question",
    "invoke_subagent",
    "mcp_t3-code_delegate_task",
    "delegate_task",
  ]);

  const quietEvent = (): string | null => {
    try {
      const value = JSON.parse(payload) as {
        hookEventName?: unknown;
        conversationId?: unknown;
        cwd?: unknown;
        invocationNum?: unknown;
        toolCall?: { name?: unknown; args?: Record<string, unknown> };
      };
      const event = value.hookEventName;
      const cwd = typeof value.cwd === "string" ? value.cwd : "";
      const sessionId = typeof value.conversationId === "string" ? value.conversationId : "";
      const rootId = process.env.ANTIGRAVITY_ROOT_CONVERSATION_ID?.trim() || "";
      const agentId = rootId && sessionId && rootId !== sessionId ? sessionId : null;
      const t3Thread = process.env.T3CODE_THREAD_ID?.trim() || "";
      // T3 delegated child threads carry `thread:delegated-task:...`; keep the
      // launcher SQLite-free by always routing their PreInvocation/PreToolUse
      // checks through the runtime so implementer confinement cannot be bypassed.
      const isT3Subagent = t3Thread.startsWith("thread:delegated-task:");
      const leadId = agentId ? rootId : sessionId;

      // PreInvocation follow-up rounds (invocationNum > 0) only need the runtime
      // when standing orders changed or a background-process RSS notice is waiting.
      if (
        event === "PreInvocation" &&
        typeof value.invocationNum === "number" &&
        value.invocationNum > 0
      ) {
        if (isT3Subagent || isHelperTurn) return null;
        if (cwd && leadId && standingPending(cwd, leadId, agentId)) return null;
        if (leadId && existsSync(procNoticeFile(process.env, leadId))) return null;
        return event;
      }

      if (event !== "PreToolUse" && event !== "PostToolUse") return null;
      if (!cwd || typeof value.toolCall?.name !== "string") return null;

      if (event === "PreToolUse" && leadId && stampedIdle(process.env, leadId, agentId))
        return null;

      const tool = value.toolCall.name.toLowerCase();
      if (ALWAYS_RUNTIME_TOOLS.has(tool)) return null;
      if (event === "PreToolUse" && WRITE_TOOLS.has(tool.replace(/[_-]/g, ""))) return null;

      if (!SHELL_TOOLS.has(tool)) return event;
      const args = value.toolCall.args ?? {};
      const cmd = args.CommandLine ?? args.commandLine ?? args.command;
      const text = Array.isArray(cmd) ? cmd.join(" ") : String(cmd ?? "");
      if (!text.trim()) return null;
      if (event === "PostToolUse") return /\bcommit\b/.test(text) ? null : event;
      if (agentId !== null || isT3Subagent) return null;
      if (mayRunWorkit(text)) return null;

      return (namesYtrack(text) && hasYouTrackConfig()) ||
        mayRunUserOnly(text) ||
        shellMayMatter(text, cwd)
        ? null
        : event;
    } catch {
      return null;
    }
  };

  let nativeHandled = rawPayload === null;
  const hookFlag = process.env.WORKIT_NATIVE_HOOK?.trim() ?? "";
  if (nativeHandled) {
    process.stdout.write("{}\n");
  } else if (
    !isCompiled() &&
    !asked.native &&
    // The binary does not know a judge that is done, nor a helper that has not read its orders.
    !isHelperTurn &&
    !/^(?:0|false|off|no)$/iu.test(hookFlag || (process.env.WORKIT_NATIVE?.trim() ?? ""))
  ) {
    const { runNativeHookFastPath } = await import("@workit-dev/core/src/core/native-bin");
    const host = antigravityHost();
    const native = runNativeHookFastPath(host, payload, { hostLabel: host });
    if (native.handled) {
      process.stdout.write(native.stdout);
      nativeHandled = true;
    }
  }

  // Next the compiled program, where this system has one; else this Node goes on.
  if (!nativeHandled && !isCompiled() && !asked.program && programOn()) {
    const { programAnswers } = await import("@workit-dev/core/src/hooks/ask-program");
    nativeHandled = programAnswers(antigravityHost(), ownFile(import.meta.url), payload);
  }

  if (!nativeHandled) {
    dropPostToolStamps(process.env, payload);

    const quiet = quietEvent();
    if (quiet) {
      if (quiet === "PreToolUse") recordHookRun(antigravityHost(), quiet);
      process.stdout.write("{}\n");
    } else {
      try {
        const { runAntigravityHook } = await import("./workit-hook");
        await runAntigravityHook([payload]);
      } catch (error) {
        if (isCompiled()) {
          (await import("@workit-dev/core/src/hooks/ask-program")).leaveToLauncher(error);
        } else {
          const { answerRuntimeFailure } = await import("./fail-loud");
          answerRuntimeFailure(antigravityHost(), payload, error);
          process.exitCode = 0;
        }
      }
    }
  }
}
