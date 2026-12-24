// `person.seen` (docs/specs/catch-up.md): the prompt hook of each host records
// that the person typed something to a lead session, never what it was, at
// most once a minute per session, and always after something was asked of them
// (hooks/needs-you.ts). Every failure records nothing: hooks fail open.
import fs from "node:fs";
import path from "node:path";
import { AWAY_MS } from "../catch-up";
import { typedWhileAway } from "../catch-up-away";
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
/**
 * The brief that `workit sessions ask` and `continue-in` start a host with. Its
 * own words are the mark: the environment of `opencode run` never reaches the
 * background service that runs the plugin, and `continue-in` goes on as the
 * person's own session.
 */
const WORKIT_BRIEF =
  /^(?:Answer a question about|Continue the work of) [\w-]+ session [^]{1,2000}?\nsource: [\w-]+ session /;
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
  !WORKIT_BRIEF.test(prompt) &&
  !relayedMessage(prompt) &&
  (host === "opencode" || !COMMAND.test(prompt));

/** `claude -p` and the SDKs: a program sends the prompt. */
const headless = (input: HookInput): boolean =>
  input.host === "claude_code" && process.env.CLAUDE_CODE_ENTRYPOINT?.startsWith("sdk") === true;

/** How long ago `stamp` was written; null when it never was. */
const ageOf = (stamp: string): number | null => {
  const last = fs.statSync(stamp, { throwIfNoEntry: false })?.mtimeMs;
  return last === undefined ? null : Math.abs(Date.now() - last);
};

const touch = (stamp: string): void => {
  fs.mkdirSync(path.dirname(stamp), { recursive: true });
  fs.writeFileSync(stamp, "");
};

/** A lead session a person sits at, and the store its rows go to. */
export type PersonSession = {
  session: string;
  store: string;
  /** This message ended an absence that the person had announced. */
  ended?: boolean;
};

/** Null for a subagent, a program's session, and where Workit keeps no store yet: a hook never creates one. */
export const personSession = (input: HookInput): PersonSession | null => {
  const { id: session, agentId } = input.session;
  if (!session || agentId || headless(input)) return null;
  const store = resolveStore(input.cwd);
  if (store instanceof Error || !store.shared || !fs.existsSync(store.dir)) return null;
  return { session, store: store.dir };
};

/** The session, when the person typed `prompt` in it. */
export const typedByPerson = (
  input: HookInput,
  prompt: string | null | undefined,
): PersonSession | null => (prompt && typed(input.host, prompt) ? personSession(input) : null);

const stampOf = (input: HookInput, { session, store }: PersonSession): string =>
  `${sessionMarkerFile(input, session, store)}.seen`;

/** The next message gets its row even within the minute: it may be the answer to what was just asked. */
export const forgetPersonSeen = (input: HookInput, at: PersonSession): void =>
  fs.rmSync(stampOf(input, at), { force: true });

/**
 * The session, when the person was silent for half an hour before this message,
 * or nobody knows: only then may the catch-up have something to show.
 */
export function recordPersonSeen(
  input: HookInput,
  prompt: string | null | undefined,
): PersonSession | null {
  let back: PersonSession | null = null;
  try {
    const at = typedByPerson(input, prompt);
    if (!at) return null;
    // One stamp for all sessions: to type in another one is to be here.
    const here = path.join(at.store, "hooks", "person.seen");
    const silent = ageOf(here);
    touch(here);
    const ended = typedWhileAway(process.env);
    if (ended || silent === null || silent >= AWAY_MS) back = ended ? { ...at, ended: true } : at;
    if (ended)
      appendHookObserved(
        input.cwd,
        {
          type: "away.ended",
          since: ended.since,
          actor: { host: input.host, session: at.session, agentId: null },
        },
        { store: { root: at.store, shared: true } },
      );
    const stamp = stampOf(input, at);
    if ((ageOf(stamp) ?? EVERY_MS) < EVERY_MS) return back;
    touch(stamp);
    appendHookObserved(
      input.cwd,
      { type: "person.seen", actor: { host: input.host, session: at.session, agentId: null } },
      { store: { root: at.store, shared: true } },
    );
  } catch {
    // Fail open: a lost row only makes an absence look longer.
  }
  return back;
}
