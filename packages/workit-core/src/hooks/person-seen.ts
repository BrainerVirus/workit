// `person.seen` (docs/specs/catch-up.md): the prompt hook of each host records
// that the person typed something to a lead session, never what it was, at
// most once a minute per session, and always after something was asked of them
// (hooks/needs-you.ts) or an agent ended their absence. Every failure records nothing: hooks fail open.
import fs from "node:fs";
import path from "node:path";
import { AWAY_MS, shownStamp } from "../catch-up";
import { lastAgentEnd, typedWhileAway, type Away } from "../catch-up-away";
import { appendHookObserved } from "../ledger";
import type { HookInput } from "./protocol";
import { sessionMarkerFile } from "./session-marker";
import { resolveStore } from "../store/paths";
import { ownWords, relayedMessage } from "./prompt-text";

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
/** The prompt `workit sessions loop` sends to a headless host round. */
const WORKIT_LOOP_PROMPT = /^Workit sessions loop [a-z0-9-]+ \(round \d+\/\d+\)\nworktree: /;
/** A slash command (`/review 12`), never a path (`/tmp/x`). */
const COMMAND = /^\s*\/[\w:-]+(?:\s|$)/;

/**
 * Pasted text was sent by the person, so it counts; what the host wrote itself
 * is looked for outside of it. A slash command counts on OpenCode, whose automations never reach the prompt
 * hook. Claude Code sends `/loop 20m /review` through the same event as a typed
 * `/review`, and Codex an exec prompt, with nothing that tells them apart.
 */
const typed = (host: HookInput["host"], prompt: string): boolean => {
  const own = ownWords(prompt);
  return (
    prompt.trim() !== "" &&
    !HOST_BLOCK.test(own) &&
    !WORKIT_BRIEF.test(prompt) &&
    !WORKIT_LOOP_PROMPT.test(prompt) &&
    !relayedMessage(own) &&
    (host === "opencode" || !COMMAND.test(prompt))
  );
};

/** `claude -p` and the SDKs: a program sends the prompt. */
const headless = (input: HookInput): boolean =>
  input.host === "claude_code" && process.env.CLAUDE_CODE_ENTRYPOINT?.startsWith("sdk") === true;

/** When `stamp` was written; null when it never was. */
const writtenAt = (stamp: string): number | null =>
  fs.statSync(stamp, { throwIfNoEntry: false })?.mtimeMs ?? null;
/** How long ago that was. */
const ageOf = (stamp: string): number | null => {
  const last = writtenAt(stamp);
  return last === null ? null : Math.abs(Date.now() - last);
};

const touch = (stamp: string): void => {
  fs.mkdirSync(path.dirname(stamp), { recursive: true });
  fs.writeFileSync(stamp, "");
};

/** A lead session a person sits at, and the store its rows go to. */
export type PersonSession = {
  session: string;
  store: string;
};
export type PersonHere = PersonSession & {
  /** False: they were not away, and only `isUnread` is why they may have something to see. */
  isBack: boolean;
  /**
   * The catch-up showed somewhere since they last typed here, and this session once
   * asked something: what it still asks stood in no window.
   */
  isUnread: boolean;
  /** When the absence began that the person had announced and this message ended. */
  left?: string;
};

/** A lead session that a person sits at. */
export const atLead = (input: HookInput): boolean =>
  Boolean(input.session.id) && !input.session.agentId && !headless(input);

/** The absence that this message ended, also in a folder where Workit keeps nothing. */
const endedBy = (input: HookInput, prompt: string | null | undefined): Away | null => {
  try {
    return prompt && atLead(input) && typed(input.host, prompt)
      ? typedWhileAway(process.env)
      : null;
  } catch {
    // It cannot be ended: `workit away --end` says why.
    return null;
  }
};

/** Null for a subagent, a program's session, and where Workit keeps no store yet: a hook never creates one. */
export const personSession = (input: HookInput): PersonSession | null => {
  if (!atLead(input)) return null;
  const store = resolveStore(input.cwd);
  if (store instanceof Error || !store.shared || !fs.existsSync(store.dir)) return null;
  return { session: input.session.id, store: store.dir };
};

/** The session, when the person typed `prompt` in it. */
export const typedByPerson = (
  input: HookInput,
  prompt: string | null | undefined,
): PersonSession | null => (prompt && typed(input.host, prompt) ? personSession(input) : null);

const typedStamp = (input: HookInput, { session, store }: PersonSession): string =>
  `${sessionMarkerFile(input, session, store)}.typed`;

/** The catch-up shows here and now: to this session's person it is told. */
export const noteShown = (input: HookInput, at: PersonSession): void => {
  touch(shownStamp(at.store));
  touch(typedStamp(input, at));
};

/** Whether a catch-up showed since the person last typed in this session, which counts from now on. */
const isFirstSinceShown = (input: HookInput, at: PersonSession): boolean => {
  const shown = writtenAt(shownStamp(at.store));
  if (shown === null) return false;
  const stamp = typedStamp(input, at);
  const last = writtenAt(stamp);
  if (last !== null && last >= shown) return false;
  touch(stamp);
  // Without that file, or with an empty one (`{}`), the session never asked anything (hooks/needs-you.ts).
  const asks = `${sessionMarkerFile(input, at.session, at.store)}.asks`;
  return (fs.statSync(asks, { throwIfNoEntry: false })?.size ?? 0) > 2;
};

const stampOf = (input: HookInput, { session, store }: PersonSession): string =>
  `${sessionMarkerFile(input, session, store)}.seen`;

/** The next message gets its row even within the minute: it may be the answer to what was just asked. */
export const forgetPersonSeen = (input: HookInput, at: PersonSession): void =>
  fs.rmSync(stampOf(input, at), { force: true });

/**
 * The session, when the person was silent for half an hour before this message,
 * or nobody knows, or the catch-up showed in another window: only then may there be something to show.
 */
export function recordPersonSeen(
  input: HookInput,
  prompt: string | null | undefined,
): PersonHere | null {
  let back: PersonHere | null = null;
  const ended = endedBy(input, prompt);
  try {
    const at = typedByPerson(input, prompt);
    if (!at) return null;
    // One stamp for all sessions: to type in another one is to be here.
    const here = path.join(at.store, "hooks", "person.seen");
    const silent = ageOf(here);
    touch(here);
    const isBack = ended !== null || silent === null || silent >= AWAY_MS;
    const isUnread = isFirstSinceShown(input, at);
    if (isBack || isUnread)
      back = { ...at, isBack, isUnread, ...(ended ? { left: ended.since } : {}) };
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
    // The first one after an agent ended away has its row at once: it may set it again.
    if (
      (ageOf(stamp) ?? EVERY_MS) < EVERY_MS &&
      Math.floor(writtenAt(stamp) ?? 0) > lastAgentEnd(process.env)
    )
      return back;
    touch(stamp);
    appendHookObserved(
      input.cwd,
      {
        type: "person.seen",
        // It hides no question, unlike one of an older version (needs-rules.ts).
        keeps: true,
        actor: { host: input.host, session: at.session, agentId: null },
      },
      { store: { root: at.store, shared: true } },
    );
  } catch {
    // Fail open: a lost row only makes an absence look longer.
  }
  return back;
}
