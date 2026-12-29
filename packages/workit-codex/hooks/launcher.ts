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
import { fileURLToPath } from "node:url";

/** A Node below this package's own engines minimum cannot load the bundle. The
 * launcher then re-runs itself on a Node that can (core/node-resolve.mjs, loaded
 * only then so a current Node never parses it: $WORKIT_NODE, the node `workit
 * setup` recorded, a version-manager scan), with stdin, stdout, stderr and the
 * exit code passed through; WORKIT_HOOK_REEXEC stops a second hop. With none
 * found it fails open (exit 0, one stderr line, a hook-runs failure row for
 * `workit doctor`); SessionStart, UserPromptSubmit and SubagentStart answer
 * with a systemMessage and additionalContext naming the cause and the fix,
 * every other event with `{}`. WORKIT_HOOK_NODE_VERSION stands in for
 * process.versions.node (tests); an unreadable minimum never blocks. */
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
    code = await belowFloor(
      codexHost(),
      { ...tooOld, found: foundNode },
      fileURLToPath(import.meta.url),
    );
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
const { useOwnedWorkitCli } = await import("@workit-dev/core/src/core/cli-locate");
try {
  useOwnedWorkitCli();
} catch {
  // No home directory: the runtime below says so, and the hook fails open.
}
const { maybeHeavy, stateDir } = await import("@workit-dev/core/src/core/heavy-words");
const { configDir } = await import("@workit-dev/core/src/core/workit-paths.mjs");
const { standingPending } = await import("@workit-dev/core/src/hooks/standing-signal");
const { procNoticeFile } = await import("@workit-dev/core/src/hooks/server-gate");
const { stampedIdle } = await import("@workit-dev/core/src/core/procs-stamp");
const { recordHookRun } = await import("@workit-dev/core/src/hooks/hook-runs");
const { hasTaskStore, hasYouTrackConfig, mayReach } =
  await import("@workit-dev/core/src/hooks/write-reach");
const { dropPostToolStamps, mayRunWorkit } = await import("@workit-dev/core/src/hooks/stamp-hint");
const { readLauncherStdin } = await import("@workit-dev/core/src/hooks/launcher-stdin");
/** `ytrack` where a command name can end, in any position: a copy of core hooks/ytrack-word.ts. */
const YTRACK_WORD = /ytrack(?![\w/-]|\.(?!exe|cmd))/i;
const namesYtrack = (text: string): boolean => {
  const bare = text.replace(/['"\\]/g, "");
  return YTRACK_WORD.test(bare) || YTRACK_WORD.test(bare.replace(/`/g, ""));
};
/** A user-only Workit call's words: a copy of core hooks/delivery-verbs.ts mayRunUserOnly. */
const USER_ONLY_WORD =
  /\b(?:release|grant|ledger|approve|setup|uninstall|install|workspace|feedback)\b/;
const mayRunUserOnly = (text: string): boolean => {
  const joined = text.replace(/\\\r?\n/g, "");
  const bare = joined.replace(/['"\\]/g, "");
  return [bare, bare.replace(/`/g, "")].some(
    (all) => /\bworkit\b/.test(all) && (USER_ONLY_WORD.test(all) || /\$['"]/.test(joined)),
  );
};

const rawPayload = await readLauncherStdin(process.stdin, {
  host: codexHost(),
  defaultMs: 16_000,
});
const payload = rawPayload ?? "";

const SHELL_TOOLS = new Set(["bash", "unified-exec"]);
/** Codex sends apply_patch; Edit and Write are its matcher aliases, kept in case a release sends them. */
const WRITE_TOOLS = new Set(["applypatch", "edit", "write"]);

/**
 * Text that may name a state registry, the config dir or its workspaces.json
 * (the guards in write-gate.ts judge it); `.config/workit` and `state/workit`
 * catch `~` and `$HOME` spellings of the default dirs.
 */
const guarded = (text: string): boolean => {
  const flat = (s: string) => s.replaceAll("\\", "/").toLowerCase();
  // As written, and with quotes and backslashes gone (`work""spaces.json`).
  return [flat(text), text.replace(/['"\\]/g, "").toLowerCase()].some(
    (all) =>
      /issued|approvals|agent-stamps|workspaces\.json|\.config\/workit|state\/workit/.test(all) ||
      [stateDir, configDir].some((dir) => all.includes(flat(dir(process.env)))),
  );
};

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
    // A writer verb or a file redirect (the Claude Code launcher's list); an fd
    // duplication (`2>&1`, `>&2`) or a device (`>/dev/null`) writes no file.
    const writes =
      /\b(?:git|gh|glab)\b|>|\b(?:tee|sponge|touch|mkdir|rm|rmdir|mv|cp|truncate|install|ln|patch|dd|sed|perl|set-content|add-content|out-file|new-item|ni|remove-item|del|copy-item|move-item)\b/i.test(
        text.replace(
          /\d*>&(?:\d+|-)(?![^\s;&|()<>])|[\d&]*>>?\s*\/dev\/(?:null|stdout|stderr|tty)(?![^\s;&|()<>])/g,
          " ",
        ),
      );
    return /\b(?:git|gh|glab)\b/.test(text) ||
      guarded(text) ||
      // Text that may run ytrack (only when YouTrack is configured).
      (namesYtrack(text) && hasYouTrackConfig()) ||
      mayRunUserOnly(text) ||
      (writes && (process.platform === "win32" || hasTaskStore(value.cwd))) ||
      mayReach(text, value.cwd) ||
      maybeHeavy(text, value.cwd)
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
} else if (!/^(?:0|false|off|no)$/iu.test(hookFlag || (process.env.WORKIT_NATIVE?.trim() ?? ""))) {
  const { runNativeHookFastPath } = await import("@workit-dev/core/src/core/native-bin");
  const host = codexHost();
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
    if (quiet === "PreToolUse") recordHookRun(codexHost(), quiet);
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: quiet } })}\n`);
  } else {
    try {
      const { runCodexHook } = await import("./workit-hook");
      await runCodexHook([payload]);
    } catch (error) {
      const { answerRuntimeFailure } = await import("./fail-loud");
      answerRuntimeFailure(codexHost(), payload, error);
      process.exitCode = 0;
    }
  }
}
