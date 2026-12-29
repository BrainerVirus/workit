// Antigravity hook entry (dist/workit-hook.js, built with code splitting).
// Fast-paths no-op PreToolUse, PostToolUse, and follow-up PreInvocation calls
// before loading the Workit runtime chunk.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const foundNode = process.env.WORKIT_HOOK_NODE_VERSION || process.versions.node;
const nodeFloor = (): { range: string; floor: number[] } | null => {
  try {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const range = (
      JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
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
      fileURLToPath(import.meta.url),
    );
  } catch (error) {
    process.stderr.write(
      `[workit] Antigravity hook unavailable: needs Node ${tooOld.range}, found ${foundNode} (${error instanceof Error ? error.message : String(error)})\n`,
    );
    process.stdout.write("{}\n");
  }
  process.exitCode = code;
} else {
  const { useOwnedWorkitCli } = await import("@workit-dev/core/src/core/cli-locate");
  try {
    useOwnedWorkitCli();
  } catch {
    // No home directory: the runtime below fails open.
  }
  const { maybeHeavy, stateDir } = await import("@workit-dev/core/src/core/heavy-words");
  const { configDir } = await import("@workit-dev/core/src/core/workit-paths.mjs");
  const { standingPending } = await import("@workit-dev/core/src/hooks/standing-signal");
  const { procNoticeFile } = await import("@workit-dev/core/src/hooks/server-gate");
  const { stampedIdle } = await import("@workit-dev/core/src/core/procs-stamp");
  const { recordHookRun } = await import("@workit-dev/core/src/hooks/hook-runs");
  const { hasTaskStore, hasYouTrackConfig, mayReach } =
    await import("@workit-dev/core/src/hooks/write-reach");
  const { dropPostToolStamps, mayRunWorkit } =
    await import("@workit-dev/core/src/hooks/stamp-hint");
  const { readLauncherStdin } = await import("@workit-dev/core/src/hooks/launcher-stdin");

  const YTRACK_WORD = /ytrack(?![\w/-]|\.(?!exe|cmd))/i;
  const namesYtrack = (text: string): boolean => {
    const bare = text.replace(/['"\\]/g, "");
    return YTRACK_WORD.test(bare) || YTRACK_WORD.test(bare.replace(/`/g, ""));
  };
  const USER_ONLY_WORD =
    /\b(?:release|grant|ledger|approve|setup|uninstall|install|workspace|feedback)\b/;
  const mayRunUserOnly = (text: string): boolean => {
    const joined = text.replace(/\\\r?\n/g, "");
    const bare = joined.replace(/['"\\]/g, "");
    return [bare, bare.replace(/`/g, "")].some(
      (all) => /\bworkit\b/.test(all) && (USER_ONLY_WORD.test(all) || /\$['"]/.test(joined)),
    );
  };

  // Bound stdin below the shortest host timeout (Stop: 20 s; deadline 16 s) so a stalled pipe fails open first.
  const rawPayload = await readLauncherStdin(process.stdin, {
    host: antigravityHost(),
    defaultMs: 16_000,
  });
  const payload = rawPayload ?? "";

  const SHELL_TOOLS = new Set(["run_command", "bash", "shell"]);
  const WRITE_TOOLS = new Set(["editfile", "writefile", "edit", "write", "applypatch"]);
  const ALWAYS_RUNTIME_TOOLS = new Set([
    "ask_question",
    "invoke_subagent",
    "mcp_t3-code_delegate_task",
    "delegate_task",
  ]);

  const guarded = (text: string): boolean => {
    const flat = (s: string) => s.replaceAll("\\", "/").toLowerCase();
    return [flat(text), text.replace(/['"\\]/g, "").toLowerCase()].some(
      (all) =>
        /issued|approvals|agent-stamps|workspaces\.json|\.config\/workit|state\/workit/.test(all) ||
        [stateDir, configDir].some((dir) => all.includes(flat(dir(process.env)))),
    );
  };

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
        if (isT3Subagent) return null;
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

      const writes =
        /\b(?:git|gh|glab)\b|>|\b(?:tee|sponge|touch|mkdir|rm|rmdir|mv|cp|truncate|install|ln|patch|dd|sed|perl|set-content|add-content|out-file|new-item|ni|remove-item|del|copy-item|move-item)\b/i.test(
          text.replace(
            /\d*>&(?:\d+|-)(?![^\s;&|()<>])|[\d&]*>>?\s*\/dev\/(?:null|stdout|stderr|tty)(?![^\s;&|()<>])/g,
            " ",
          ),
        );
      return /\b(?:git|gh|glab)\b/.test(text) ||
        guarded(text) ||
        (namesYtrack(text) && hasYouTrackConfig()) ||
        mayRunUserOnly(text) ||
        (writes && (process.platform === "win32" || hasTaskStore(cwd))) ||
        mayReach(text, cwd) ||
        maybeHeavy(text, cwd)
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
        const { answerRuntimeFailure } = await import("./fail-loud");
        answerRuntimeFailure(antigravityHost(), payload, error);
        process.exitCode = 0;
      }
    }
  }
}
