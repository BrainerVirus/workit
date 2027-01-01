// Codex hook entry (dist/workit-hook.js, built with code splitting). Codex
// runs it for every tool call and, after every shell call, PostToolUse. Most
// of those calls cannot matter to Workit, so they answer before the Workit
// runtime (a ~1 MB module graph) loads:
//   - PostToolUse: only a raw `git commit` is recorded; a finished `workit`
//     call's unclaimed agent stamps are dropped here (core hooks/stamp-hint.ts);
//   - PreToolUse: only a plain `workit` call (its agent stamp, filed under the
//     calling thread, #994; the pre-check is in core hooks/stamp-hint.ts),
//     a file edit (apply_patch, for the before-write gate),
//     a shell command that names git, gh, glab, a state registry or the
//     config file, writes with a task store (a writer verb or a file redirect, for the
//     before-write gate), may reach a guarded path (core hooks/write-reach.ts,
//     for the registry guard), may run ytrack or a user-only Workit call, or
//     may be heavy (the heavy-command gate's cheap pre-check) can be denied or
//     nudged;
//   - unless a standing-order revision this agent has not seen is pending,
//     or the agent is a workit implementer, verifier or reviewer (confinement).
// The global `process`: under bun, `import process from "node:process"` reads
// an empty stdin when the launcher runs from source (bun 1.3.14).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isCompiled, ownFile } from "@workit-dev/core/src/core/compiled";
import { dropTestVariables, programOn, takeAsked } from "@workit-dev/core/src/core/program-bin.mjs";

/** A Node below this package's own engines minimum cannot load the bundle. The
 * launcher then re-runs itself on a Node that can (core/node-resolve.mjs, loaded
 * only then so a current Node never parses it: $WORKIT_NODE, the node `workit
 * setup` recorded, a version-manager scan), with stdin, stdout, stderr and the
 * exit code passed through; `--again` stops a second hop. With none
 * found it fails open (exit 0, one stderr line, a hook-runs failure row for
 * `workit doctor`); SessionStart, UserPromptSubmit and SubagentStart answer
 * with a systemMessage and additionalContext naming the cause and the fix,
 * every other event with `{}`. WORKIT_HOOK_NODE_VERSION stands in for
 * process.versions.node (tests); an unreadable minimum never blocks. */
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

const codexHost = (): "codex_cli" | "codex_desktop" =>
  process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE === "Codex Desktop" ||
  process.env.CODEX_ELECTRON_RESOURCES_PATH
    ? "codex_desktop"
    : "codex_cli";

const tooOld = nodeFloor();
if (tooOld) {
  let code = 0;
  try {
    const { belowFloor } = await import("./fail-loud");
    code = await belowFloor(codexHost(), { ...tooOld, found: foundNode }, ownFile(import.meta.url));
  } catch (error) {
    // No home directory either: one line, and the hook fails open.
    process.stderr.write(
      `[workit] Codex hook unavailable: needs Node ${tooOld.range}, found ${foundNode} (${error instanceof Error ? error.message : String(error)})\n`,
    );
    process.stdout.write("{}\n");
  }
  process.exit(code);
}

// Loaded after the floor check: a static import would evaluate the runtime first.
// The owned CLI first on this process's PATH, before anything probes for
// `workit` (core/cli-locate: owned launcher, else owned current, else PATH).
// What bin/start.sh has asked already, and when the call began.
const asked = isCompiled() ? { native: false, program: false } : takeAsked();
const { useOwnedWorkitCli } = await import("@workit-dev/core/src/core/cli-locate");
try {
  useOwnedWorkitCli();
} catch {
  // No home directory: the runtime below says so, and the hook fails open.
}
const { mayRunUserOnly } = await import("@workit-dev/core/src/hooks/delivery-verbs");
const { shellMayMatter } = await import("@workit-dev/core/src/hooks/prefilter");
const { standingPending } = await import("@workit-dev/core/src/hooks/standing-signal");
const { procNoticeFile } = await import("@workit-dev/core/src/hooks/server-gate");
const { stampedIdle } = await import("@workit-dev/core/src/core/procs-stamp");
const { recordHookRun } = await import("@workit-dev/core/src/hooks/hook-runs");
const { hasYouTrackConfig } = await import("@workit-dev/core/src/hooks/write-reach");
const { namesYtrack } = await import("@workit-dev/core/src/hooks/ytrack-word");
const { dropPostToolStamps, mayRunWorkit } = await import("@workit-dev/core/src/hooks/stamp-hint");
const { readLauncherStdin } = await import("@workit-dev/core/src/hooks/launcher-stdin");

const rawPayload = await readLauncherStdin(process.stdin, {
  host: codexHost(),
  defaultMs: 16_000,
});
const payload = rawPayload ?? "";

const SHELL_TOOLS = new Set(["bash", "unified-exec"]);
/** Codex sends apply_patch; Edit and Write are its matcher aliases, kept in case a release sends them. */
const WRITE_TOOLS = new Set(["applypatch", "edit", "write"]);

/** The event name when the answer is "no decision" without the runtime, else null. */
const quietEvent = (): string | null => {
  try {
    const value = JSON.parse(payload) as {
      hook_event_name?: unknown;
      session_id?: unknown;
      agent_id?: unknown;
      agent_type?: unknown;
      cwd?: unknown;
      tool_name?: unknown;
      tool_input?: { command?: unknown };
    };
    const event = value.hook_event_name;
    if (event !== "PreToolUse" && event !== "PostToolUse") return null;
    if (typeof value.cwd !== "string" || typeof value.tool_name !== "string") return null;
    if (
      event === "PreToolUse" &&
      typeof value.session_id === "string" &&
      standingPending(
        value.cwd,
        value.session_id,
        typeof value.agent_id === "string" && value.agent_id.trim() ? value.agent_id : null,
      )
    )
      return null;
    // A background process's RSS notice rides the session's next tool call.
    if (
      event === "PreToolUse" &&
      typeof value.session_id === "string" &&
      value.session_id &&
      existsSync(procNoticeFile(process.env, value.session_id))
    )
      return null;
    // A run nobody announced: the runtime stamps it, for the idle rule of its servers.
    if (
      event === "PreToolUse" &&
      typeof value.session_id === "string" &&
      stampedIdle(
        process.env,
        value.session_id,
        typeof value.agent_id === "string" ? value.agent_id : null,
      )
    )
      return null;
    const tool = value.tool_name.toLowerCase();
    if (event === "PreToolUse" && WRITE_TOOLS.has(tool.replace(/[_-]/g, ""))) return null;
    // An implementer's shell writes are confined to its Workit worktree, a
    // verifier's or reviewer's to its scratch dir (hooks/worktree-confine.ts).
    if (
      event === "PreToolUse" &&
      /^workit-(?:implementer|verifier|reviewer)$/.test(String(value.agent_type ?? ""))
    )
      return null;
    const shell = SHELL_TOOLS.has(tool);
    const command = value.tool_input?.command;
    const text = Array.isArray(command) ? command.join(" ") : String(command ?? "");
    if (!shell) return event;
    if (!text.trim()) return null;
    if (event === "PostToolUse") return /\bcommit\b/.test(text) ? null : event;
    // Every plain `workit` call, the lead's too: each thread is its own session,
    // so its stamp never makes another thread's call ambiguous (#994).
    if (mayRunWorkit(text)) return null;
    // Text that may run ytrack counts only when YouTrack is configured.
    return (namesYtrack(text) && hasYouTrackConfig()) ||
      mayRunUserOnly(text) ||
      shellMayMatter(text, value.cwd)
      ? null
      : event;
  } catch {
    return null;
  }
};

// PostToolUse: a finished `workit` call's unclaimed stamps go (#994).
let nativeHandled = rawPayload === null;
const hookFlag = process.env.WORKIT_NATIVE_HOOK?.trim() ?? "";
if (nativeHandled) {
  process.stdout.write("{}\n");
} else if (
  !isCompiled() &&
  !asked.native &&
  !/^(?:0|false|off|no)$/iu.test(hookFlag || (process.env.WORKIT_NATIVE?.trim() ?? ""))
) {
  const { runNativeHookFastPath } = await import("@workit-dev/core/src/core/native-bin");
  const host = codexHost();
  const native = runNativeHookFastPath(host, payload, { hostLabel: host });
  if (native.handled) {
    process.stdout.write(native.stdout);
    nativeHandled = true;
  }
}

// Next the compiled program, where this system has one; else this Node goes on.
if (!nativeHandled && !isCompiled() && !asked.program && programOn()) {
  const { programAnswers } = await import("@workit-dev/core/src/hooks/ask-program");
  nativeHandled = programAnswers(codexHost(), ownFile(import.meta.url), payload);
}

if (!nativeHandled) {
  dropPostToolStamps(process.env, payload);

  const quiet = quietEvent();
  if (quiet) {
    if (quiet === "PreToolUse") recordHookRun(codexHost(), quiet);
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: quiet } })}\n`);
  } else {
    try {
      const { runCodexHook } = await import("./workit-hook");
      await runCodexHook([payload]);
    } catch (error) {
      if (isCompiled()) {
        (await import("@workit-dev/core/src/hooks/ask-program")).leaveToLauncher(error);
      } else {
        const { answerRuntimeFailure } = await import("./fail-loud");
        answerRuntimeFailure(codexHost(), payload, error);
        process.exitCode = 0;
      }
    }
  }
}
