// OpenCode's own permission prompt as Workit's host ask (#864 parity with
// Claude Code). The flow mirrors Claude Code's PreToolUse ask:
//   - `execute.before` (it runs before OpenCode evaluates the shell call's
//     permission) sees a plain call asked on the action itself (`workit
//     youtrack note|…`, `workit sessions time … --log`, `workit release notes
//     approve <v>`, `workit pr merge … --unreported-ok`, and on OpenCode only
//     `workit ledger void <id> --reason <why>`, #1130, and a `workit pr merge`
//     the workspace does not grant, for that one merge, #1149), records the ask in the
//     store and keeps its ticket in this process; for a plain `workit approve
//     <id>…` it writes the `asked` row for that tool call;
//   - `permission.evaluate` on that very shell call answers `ask` with the
//     full text, whatever the user's rules say, so the user decides each call
//     in OpenCode's prompt (TUI and desktop app alike);
//   - only a call the user let run reaches `shell.create.before`, which puts
//     the ticket in that one shell's env (never in the command text, which the
//     ticket deny reads); a rejected call never creates its shell, so its
//     ticket is dropped when the tool call ends;
//   - after a `workit approve <id>…` call that ran and exited 0, one grant per
//     id is recorded, as Claude Code's PostToolUse does.
// The verb then consumes the ticket once, from the asking session only.
import path from "node:path";
import { approveCallIn } from "@workit-dev/core/src/approvals/call";
import { inlineAskFor, inlineCallCwd, inlineCallIn } from "@workit-dev/core/src/approvals/inline";
import {
  INLINE_TICKET_ENV,
  liveApprovalRequest,
  recordApprovalAsked,
  recordApprovalGrant,
  recordInlineAsk,
  renderApprovalRequest,
} from "@workit-dev/core/src/approvals/store";
import { ledgerVoidCallIn, verdictVoidAsk } from "@workit-dev/core/src/approvals/void-ask";
import {
  mergeCallIn,
  mergeGrantAsk,
  mergeNeedsGrant,
} from "@workit-dev/core/src/approvals/merge-grant-ask";
import { requireGrant } from "@workit-dev/core/src/autonomy";

/** One shell call OpenCode is about to ask the user about. */
type PendingAsk = {
  callID: string;
  /** The prompt's text: the full text the call posts, or the requests it approves. */
  text: string;
  /** The inline ask's ticket, for the shell's env; null for a `workit approve` call. */
  ticket: string | null;
  /** The request ids a `workit approve` call grants once it ran. */
  ids: readonly string[];
};

/** Pending asks by session and command; small, and cleared when each call ends. */
export type ApprovalAsks = Map<string, PendingAsk>;

const LIMIT = 256;

const keyOf = (sessionID: string, command: string): string => `${sessionID}\u0000${command.trim()}`;

const shellOf = (input: unknown): { command: string; workdir: string | null } | null => {
  if (input === null || typeof input !== "object") return null;
  const { command, workdir } = input as { command?: unknown; workdir?: unknown };
  return typeof command === "string" && command.trim()
    ? { command, workdir: typeof workdir === "string" && workdir.trim() ? workdir : null }
    : null;
};

const remember = (asks: ApprovalAsks, key: string, ask: PendingAsk): void => {
  asks.set(key, ask);
  if (asks.size > LIMIT) asks.delete(asks.keys().next().value!);
};

/**
 * `execute.before` of a shell call: note an ask on a plain call Workit asks
 * about, so the permission hook can ask on it. Never throws: a store failure
 * leaves the call unasked and the verb refuses it as before.
 */
export const prepareShellApproval = (
  root: string,
  event: { sessionID: string; id: string; input: unknown },
  asks: ApprovalAsks,
): void => {
  try {
    const shell = shellOf(event.input);
    if (!shell) return;
    const sessionID = String(event.sessionID);
    const callID = String(event.id);
    const key = keyOf(sessionID, shell.command);
    const cwd = shell.workdir ? path.resolve(root, shell.workdir) : root;
    const inline = inlineCallIn(shell.command);
    const voided = inline ? null : ledgerVoidCallIn(shell.command);
    const merged = inline || voided ? null : mergeCallIn(shell.command);
    const mergeCwd = merged?.cwd ? path.resolve(cwd, merged.cwd) : cwd;
    // A merge the workspace grants needs no ask: its own gates decide.
    const ungranted = merged && mergeNeedsGrant(mergeCwd) ? merged : null;
    if (inline?.plain || voided || ungranted) {
      const ask = voided
        ? verdictVoidAsk(voided.id, voided.reason, voided.cwd ? path.resolve(cwd, voided.cwd) : cwd)
        : ungranted
          ? mergeGrantAsk(ungranted.words, mergeCwd, requireGrant(mergeCwd, "merge").workspace)
          : inline?.plain
            ? inlineAskFor(inline.words, inlineCallCwd(inline, cwd))
            : null;
      if (!ask) return;
      const { ticket } = recordInlineAsk({
        kind: ask.kind,
        argvHash: ask.argvHash,
        contentHash: ask.contentHash,
        host: "opencode",
        // The shell's OPENCODE_SESSION_ID: what the verb reads (inlineAskSession).
        session: sessionID,
        agent: null,
        toolUseId: callID,
      });
      return remember(asks, key, { callID, text: ask.text, ticket, ids: [] });
    }
    const approve = approveCallIn(shell.command);
    if (!approve?.plain) return;
    const found = approve.ids.map((id) => liveApprovalRequest(id));
    if (!found.some((one) => one.ok)) return;
    recordApprovalAsked({
      toolUseId: callID,
      session: sessionID,
      host: "opencode",
      ids: approve.ids,
    });
    remember(asks, key, {
      callID,
      text: [
        "Workit asks you to approve:",
        ...found.map((one) => (one.ok ? renderApprovalRequest(one.request) : one.reason)),
        "Yes records your approval of exactly this (one use, 15 minutes); No records nothing.",
      ].join("\n"),
      ticket: null,
      ids: approve.ids,
    });
  } catch {
    // Fail open: the verb refuses an unasked call itself.
  }
};

/** The ask noted for this session's shell command, if any (the permission hook's view). */
export const pendingApproval = (
  asks: ApprovalAsks,
  sessionID: string | undefined,
  command: string,
): { text: string } | null => (sessionID ? (asks.get(keyOf(sessionID, command)) ?? null) : null);

/**
 * `shell.create.before` of the call the user let run: its ticket goes into
 * that one shell's env, once. `sessionID` is the call's session as the shell
 * correlation resolved it; null (unknown) passes no ticket.
 */
export const applyApprovalTicket = (
  asks: ApprovalAsks,
  sessionID: string | null,
  event: { command: string; env: Record<string, string | undefined> },
): void => {
  if (!sessionID) return;
  const key = keyOf(sessionID, event.command);
  const ask = asks.get(key);
  if (!ask?.ticket) return;
  event.env[INLINE_TICKET_ENV] = ask.ticket;
  asks.set(key, { ...ask, ticket: null });
};

const exitCodeOf = (result: unknown): number | null => {
  const metadata =
    result && typeof result === "object" ? (result as { metadata?: unknown }).metadata : null;
  if (!metadata || typeof metadata !== "object") return null;
  const { exit, exitCode } = metadata as { exit?: unknown; exitCode?: unknown };
  return typeof exit === "number" ? exit : typeof exitCode === "number" ? exitCode : null;
};

/**
 * `execute.after` of a shell call: forget its ask (a rejected call's ticket
 * dies here), and for a `workit approve <id>…` call that ran (the user said
 * yes) and exited 0, record one grant per id. Never throws.
 */
export const settleShellApproval = (
  asks: ApprovalAsks,
  event: { sessionID: string; id: string; input: unknown; status: string; result?: unknown },
): void => {
  try {
    const shell = shellOf(event.input);
    if (!shell) return;
    const sessionID = String(event.sessionID);
    const key = keyOf(sessionID, shell.command);
    const ask = asks.get(key);
    if (!ask || ask.callID !== String(event.id)) return;
    asks.delete(key);
    const code = exitCodeOf(event.result);
    if (event.status !== "completed" || (code !== null && code !== 0)) return;
    for (const id of ask.ids)
      recordApprovalGrant({
        id,
        host: "opencode",
        session: sessionID,
        toolUseId: ask.callID,
        via: "host",
      });
  } catch {
    // The store failing never blocks a call: the request stays unapproved.
  }
};
