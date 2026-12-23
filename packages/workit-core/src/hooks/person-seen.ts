// `person.seen` (docs/specs/catch-up.md): the prompt hook of each host records
// that the person typed a message to a lead session, never what it said, at
// most once a minute per session. Every failure records nothing: hooks fail open.
import fs from "node:fs";
import path from "node:path";
import { appendHookObserved } from "../ledger";
import type { HookInput } from "./protocol";
import { sessionMarkerFile } from "./session-marker";
import { resolveStore } from "../store/paths";
import { promptLoads, relayedMessage, workitSkillOf } from "./skill-nudge";

const EVERY_MS = 60_000;

/**
 * What a host puts through its prompt hook that nobody typed as a message: a
 * slash command (`/compact`, never a path like `/tmp/x`), or a block the host
 * writes itself, whose tag has two words (`<task-notification>`,
 * `<local-command-stdout>`, `<bash-input>`, `<subagent_notification>`).
 */
const NOT_A_MESSAGE = /^\s*(?:\/[\w:-]+(?:\s|$)|<[a-z]+[-_][\w-]+[\s>])/;

/** OpenCode rewrites a `/wk-*` command into a sentence that loads its skill. */
const loadsSkill = (prompt: string): boolean => workitSkillOf(promptLoads(prompt) ?? "") !== null;

const typed = (prompt: string): boolean =>
  prompt.trim() !== "" &&
  !NOT_A_MESSAGE.test(prompt) &&
  !relayedMessage(prompt) &&
  !loadsSkill(prompt);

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
    if (!prompt || !session || agentId || !typed(prompt) || headless(input)) return;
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
