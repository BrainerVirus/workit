import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  firstTime,
  heavyGate,
  isAllowedWorkitCommand,
  liveOwner,
  rawGitPre,
  shellGate,
  shellPolicy,
  writeGate,
  type HookInput,
} from "@workit-dev/core/hooks";
import { namesTicket, TICKET_DENY } from "@workit-dev/core/src/approvals/store";
import { withLookups } from "@workit-dev/core/src/core/lookups";
import { recordNativeFallback } from "@workit-dev/core/src/core/native-bin";
import {
  getOptInWkWasm,
  isNativeWasmEnabled,
  type WasmJudgeResult,
  type WkWasm,
} from "@workit-dev/core/src/core/wk-wasm-optin";
import { asksInWindow, userOnlyWorkitCall } from "@workit-dev/core/src/hooks/delivery-verbs";
import { ytrackGate } from "@workit-dev/core/src/hooks/ytrack-guard";
import { isYouTrackConfigured } from "@workit-dev/core/src/hooks/ytrack-loader";
import { namesYtrack } from "@workit-dev/core/src/hooks/ytrack-word";
import { ytrackAsk } from "@workit-dev/core/src/hooks/ytrack-ask-text";
import { withinCall } from "@workit-dev/core/src/git/facts";
import { whenAnswered, withGitBudget } from "@workit-dev/core/src/git/run";
import { PLUGIN_GIT_MS, stoppedDenial } from "@workit-dev/core/src/hooks/git-stopped";
import { spoolDenial } from "@workit-dev/core/src/hooks/deny-spool";
import { pendingApproval, type ApprovalAsks } from "./approvals";
import { keepNote } from "./shell";

export type PermissionEvaluationEvent = {
  sessionID?: string;
  action: string;
  resources: ReadonlyArray<string>;
  effect: string;
  message?: string;
};

const WRITE_ACTIONS = new Set(["edit", "write", "patch"]);

/** OpenCode's file-writing tools; `permission.evaluate` sees their paths only, not their text. */
const WRITE_TOOLS = new Set(["write", "edit", "multiedit", "patch", "apply_patch"]);

/**
 * The write gate's content check (#864, handle.ts `write.pre` text) on a write
 * tool's args, from `execute.before`: only a host's own prompt puts an approval
 * ticket on a call, so a file an agent writes naming one is refused (throws).
 */
export const checkWriteArgs = (tool: string, input: unknown): void => {
  if (WRITE_TOOLS.has(tool) && namesTicket(JSON.stringify(input ?? {}))) {
    spoolDenial("opencode", TICKET_DENY);
    throw new Error(TICKET_DENY);
  }
};

/**
 * Branch policy on direct literal branch-creation commands, raw git/forge
 * gate bypasses (`gh pr merge`, a push onto a protected branch), and the
 * before-write gate (S17) on edits and recognizable shell writes. Every
 * other permission keeps the host's own decision.
 */
export const evaluateShellPermission = (
  root: string,
  event: PermissionEvaluationEvent,
  workdirs: ReadonlyMap<string, string> = new Map(),
  asks: ApprovalAsks = new Map(),
): void => {
  const { stop } = withLookups(() =>
    withinCall(() =>
      withGitBudget(PLUGIN_GIT_MS, () =>
        whenAnswered(() => judgePermission(root, event, workdirs, asks)),
      ),
    ),
  );
  if (!stop || event.effect === "deny") return;
  // L: the event has no place for a line beside an allowed call, so only the deny is said.
  const reason = event.resources
    .filter((resource) => typeof resource === "string")
    .map((resource) =>
      stoppedDenial(
        {
          event: WRITE_ACTIONS.has(event.action)
            ? { kind: "write.pre", tool: event.action, paths: [resource], toolUseId: null }
            : { kind: "shell.pre", command: resource, toolUseId: null },
          session: { id: event.sessionID ?? "", agentId: null, agentType: null, parentId: null },
        },
        stop,
      ),
    )
    .find((found) => found !== null);
  if (!reason || !(WRITE_ACTIONS.has(event.action) || event.action === "shell")) return;
  event.effect = "deny";
  event.message = reason;
  spoolDenial("opencode", reason);
};

let cachedWasmRoots: { pluginRoots: string[]; checkoutRoot: string | null } | null = null;

const detectOpencodeWasmRoots = (): { pluginRoots: string[]; checkoutRoot: string | null } => {
  if (cachedWasmRoots) return cachedWasmRoots;
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const pluginRoots = [...new Set([path.resolve(dir, ".."), path.resolve(dir, "../..")])];
    let checkoutRoot: string | null = null;
    let cursor = dir;
    for (let depth = 0; depth < 5; depth += 1) {
      if (existsSync(path.join(cursor, "Cargo.toml"))) {
        checkoutRoot = cursor;
        break;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    cachedWasmRoots = { pluginRoots, checkoutRoot };
    return cachedWasmRoots;
  } catch {
    cachedWasmRoots = { pluginRoots: [], checkoutRoot: null };
    return cachedWasmRoots;
  }
};

const runWasmJudge = (wasm: WkWasm | null, resource: string): WasmJudgeResult | null => {
  if (!wasm) return null;
  try {
    const judged = wasm.judge(resource, { dialect: "posix" });
    if (judged.error) {
      recordNativeFallback("opencode_wasm", `wk_judge error: ${judged.error}`);
      return null;
    }
    return judged;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    recordNativeFallback("opencode_wasm", `wk_judge threw: ${msg}`);
    return null;
  }
};

/** Keeps a note for the call's result the first time its session hears it. */
const noteOnce = (input: HookInput, note: string): void => {
  const text = firstTime(input, note);
  if (text) keepNote(input.session.id, { kind: "context", text });
};

const judgePermission = (
  root: string,
  event: PermissionEvaluationEvent,
  workdirs: ReadonlyMap<string, string>,
  asks: ApprovalAsks,
): void => {
  if (event.effect === "deny") return;
  // Each deny also leaves its numeric line in the hook-denial spool (docs/specs/events-db.md).
  const deny = (reason: string) => {
    event.effect = "deny";
    event.message = reason;
    spoolDenial("opencode", reason);
  };
  const resources = event.resources.filter(
    (resource): resource is string => typeof resource === "string",
  );
  // OpenCode runs every session (and its subagents) in this server process.
  const owner = liveOwner(
    { host: "opencode", session: { id: event.sessionID ?? "", parentId: null } },
    "in-process-plugin",
  );
  if (WRITE_ACTIONS.has(event.action)) {
    const decision = writeGate(root, resources, owner);
    if (decision.kind === "deny") deny(decision.reason);
    keepNote(event.sessionID, decision);
    return;
  }
  if (event.action !== "shell") return;
  const wasm = isNativeWasmEnabled() ? getOptInWkWasm(detectOpencodeWasmRoots()) : null;
  const wasmJudgments: Array<WasmJudgeResult | null> = [];
  let ytrackAskText: string | null = null;
  for (const resource of resources) {
    const judged = runWasmJudge(wasm, resource);
    wasmJudgments.push(judged);
    // The shell tool's workdir, noted by execute.before for this session; its
    // shell is bash (POSIX), like the other hosts' Bash tools.
    const cwd = (event.sessionID && workdirs.get(event.sessionID)) || root;
    // Only a host's own prompt puts an approval ticket on a call (#864).
    if (namesTicket(resource)) return deny(TICKET_DENY);
    const input: HookInput = {
      host: "opencode",
      cwd,
      session: { id: event.sessionID ?? "", agentId: null, agentType: null, parentId: null },
      permissionMode: null,
      transcriptPath: null,
      event: { kind: "shell.pre", command: resource, toolUseId: null },
    };
    const decision = shellPolicy(cwd, resource, "posix");
    if (decision.kind === "context") noteOnce(input, decision.text);
    // A raw ytrack write asks the user first (#780), only on YouTrack-configured workspaces.
    const touchesYtrack = judged ? judged.namesYtrack === true : namesYtrack(resource);
    const ytrack =
      touchesYtrack && isYouTrackConfigured(cwd) ? ytrackGate(cwd, resource, "posix", true) : null;
    if (ytrack?.kind === "deny") return deny(ytrack.reason);
    if (ytrack?.kind === "ask") {
      const ask = ytrackAsk(cwd, resource, ytrack.reason);
      if (ask.kind === "deny") return deny(ask.reason);
      ytrackAskText ??= ask.text;
    }
    // The nudge rides the tool result (shell.ts): only the deny is read here.
    const raw = rawGitPre(input, resource, { nudge: false });
    if (raw.kind === "deny") return deny(raw.reason);
    const gated = shellGate(cwd, resource, owner);
    if (gated.kind === "deny") return deny(gated.reason);
    keepNote(event.sessionID, gated);
    // A chain with heavy parts the host would allow outright runs with a note,
    // one with a dev server is refused. An ask or deny stands (#325).
    if (event.effect === "allow") {
      const plan = heavyGate(cwd, resource, { host: "opencode" });
      if (plan.kind === "split" && plan.server) return deny(plan.reason);
      if (plan.kind === "split") noteOnce(input, plan.reason);
    }
  }
  // An ask on the action itself (#864, #1130): the call's full text in
  // OpenCode's own prompt, whatever the user's rules say; a yes runs this one
  // call with its ticket (approvals.ts), a no runs nothing.
  const asked =
    resources.length === 1 ? pendingApproval(asks, event.sessionID, resources[0]) : null;
  if (asked) {
    event.effect = "ask";
    event.message = asked.text;
    return;
  }
  if (ytrackAskText !== null) {
    event.effect = "ask";
    event.message = ytrackAskText;
    return;
  }
  // Only the user runs these (#615): an allow from the user's config becomes
  // an ask, so the user decides each one (a deny returned above already).
  const userOnly = resources
    .map((resource, index) => {
      // It asks the person in a window itself: no second question here.
      if (asksInWindow(resource)) return null;
      const judged = wasmJudgments[index];
      if (!judged) return userOnlyWorkitCall(resource, "posix");
      return judged.userOnly?.length ? judged.userOnly : null;
    })
    .find(Boolean);
  if (userOnly) {
    event.effect = "ask";
    event.message = `Only the user runs \`workit ${userOnly.join(" ")}\`: the user decides this call.`;
    return;
  }
  // Issue #297: an ask for Workit's enumerated delivery verbs only becomes an
  // allow; their own grants and verdict gates decide. Never check, lock or
  // grant, never a bypass flag; a config deny returned above already.
  if (
    event.effect === "ask" &&
    resources.length > 0 &&
    resources.length === event.resources.length &&
    resources.every((resource, index) => {
      const judged = wasmJudgments[index];
      return judged ? judged.allowedWorkit === true : isAllowedWorkitCommand(resource);
    })
  )
    event.effect = "allow";
};
