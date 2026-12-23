// `person.seen` (docs/specs/catch-up.md): the prompt hook of each host records
// that the person typed something to a lead session, never what it was, at
// most once a minute per session. Every failure records nothing: hooks fail open.
import fs from "node:fs";
import path from "node:path";
import { appendHookObserved } from "../ledger";
import type { HookInput } from "./protocol";
import { sessionMarkerFile } from "./session-marker";
import { resolveStore } from "../store/paths";
import { relayedMessage } from "./skill-nudge";

const EVERY_MS = 60_000;

/**
 * A block the host writes itself: its tag has two words (`<task-notification>`,
 * `<local-command-stdout>`, `<bash-input>`, `<subagent_notification>`).
 */
const HOST_BLOCK = /^\s*<[a-z]+[-_][\w-]+[\s>]/;
/** A slash command (`/review 12`), never a path (`/tmp/x`). */
const COMMAND = /^\s*\/[\w:-]+(?:\s|$)/;

/**
 * A slash command counts on OpenCode, whose automations never reach the prompt
 * hook. Claude Code sends `/loop 20m /review` through the same event as a typed
 * `/review`, and Codex an exec prompt, with nothing that tells them apart.
 */
const typed = (host: HookInput["host"], prompt: string): boolean =>
  prompt.trim() !== "" &&
  !HOST_BLOCK.test(prompt) &&
  !relayedMessage(prompt) &&
  (host === "opencode" || !COMMAND.test(prompt));

/** `claude -p` and the SDKs: a program sends the prompt. */
const headless = (input: HookInput): boolean =>
  input.host === "claude_code" && process.env.CLAUDE_CODE_ENTRYPOINT?.startsWith("sdk") === true;

/** The file's mtime is the session's last row. */
const recentlySeen = (stamp: string): boolean => {
  const last = fs.statSync(stamp, { throwIfNoEntry: false })?.mtimeMs;
  return last !== undefined && Math.abs(Date.now() - last) < EVERY_MS;
};

export function recordPersonSeen(input: HookInput, prompt: string | null | undefined): void {
  try {
    const { id: session, agentId } = input.session;
    if (!prompt || !session || agentId || !typed(input.host, prompt) || headless(input)) return;
    const store = resolveStore(input.cwd);
    // Only where Workit already keeps a store: a message never creates one.
    if (store instanceof Error || !store.shared || !fs.existsSync(store.dir)) return;
    const stamp = `${sessionMarkerFile(input, session, store.dir)}.seen`;
    if (recentlySeen(stamp)) return;
    fs.mkdirSync(path.dirname(stamp), { recursive: true });
    fs.writeFileSync(stamp, "");
    appendHookObserved(
      input.cwd,
      { type: "person.seen", actor: { host: input.host, session, agentId: null } },
      { store: { root: store.dir, shared: true } },
    );
  } catch {
    // Fail open: a lost row only makes an absence look longer.
  }
}
