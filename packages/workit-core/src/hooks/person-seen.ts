// `person.seen` (docs/specs/catch-up.md): the prompt hook of each host records
// that the person typed something to a lead session, never what it was, at
// most once a minute per session, and always after something was asked of them
// (hooks/needs-you.ts) or an agent ended their absence. Every failure records nothing: hooks fail open.
import fs from "node:fs";
import path from "node:path";
import { AWAY_MS, shownStamp } from "../catch-up";
import { lastAgentEnd, typedWhileAway, type Away } from "../catch-up-away";
import { stateDir } from "../core/workit-paths.mjs";
import { appendHookObserved } from "../ledger";
import type { HookInput } from "./protocol";
import { sessionMarkerFile } from "./session-marker";
import { resolveStore } from "../store/paths";
import { ownWords, relayedMessage } from "./prompt-text";

const EVERY_MS = 60_000;
/** So long without the person on this machine, and the catch-up shows by itself. */
const RETURN_MS = 4 * 60 * 60_000;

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

const dayOf = (at: number): string => new Date(at).toDateString();
/** Whether the person who was here at `from` and types at `to` (epoch ms) was away for long, or over midnight. */
export const isReturn = (from: number, to: number): boolean => {
  const gone = Math.abs(to - from);
  return gone >= RETURN_MS || (gone >= AWAY_MS && dayOf(from) !== dayOf(to));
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
/** The person is back, or types here for the first time since they came back elsewhere. */
export type PersonHere = PersonSession & {
  /** Epoch ms of a return to another session of this machine: what this one still asks stood in no window. */
  returned?: number;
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

/** Its mtime is when the person last came back to this machine, whichever session they typed in. */
const backStamp = (): string => path.join(stateDir(process.env), "person.back");

/**
 * When the person came back, where this is their first message in the session since. A session
 * that never asked anything has nothing to tell. Never throws.
 */
const returnedElsewhere = (input: HookInput, at: PersonSession): number | null => {
  try {
    const back = writtenAt(backStamp());
    const stamp = typedStamp(input, at);
    const last = writtenAt(stamp);
    if (back === null || (last !== null && last >= back)) return null;
    touch(stamp);
    // Without that file, or with an empty one (`{}`), the session never asked anything (hooks/needs-you.ts).
    const asks = `${sessionMarkerFile(input, at.session, at.store)}.asks`;
    return (fs.statSync(asks, { throwIfNoEntry: false })?.size ?? 0) > 2 ? Math.floor(back) : null;
  } catch {
    return null;
  }
};

/** The catch-up shows here and now. */
export const noteShown = ({ store }: PersonSession): void => touch(shownStamp(store));

/**
 * The person types now, wherever on this machine; when they last did (epoch ms), null when nobody
 * knows. A stamp that cannot be written costs no row.
 */
const seenOnMachine = (): number | null => {
  try {
    const stamp = path.join(stateDir(process.env), "person.seen");
    const last = writtenAt(stamp);
    touch(stamp);
    return last;
  } catch {
    return null;
  }
};

const stampOf = (input: HookInput, { session, store }: PersonSession): string =>
  `${sessionMarkerFile(input, session, store)}.seen`;

/** The next message gets its row even within the minute: it may be the answer to what was just asked. */
export const forgetPersonSeen = (input: HookInput, at: PersonSession): void =>
  fs.rmSync(stampOf(input, at), { force: true });

/**
 * The session, when the person was in none of this machine for long before this message (`isReturn`),
 * had said that they leave, or nobody knows; or when it is their first one here since they came back
 * to another session: only then may there be something to show.
 */
export function recordPersonSeen(
  input: HookInput,
  prompt: string | null | undefined,
): PersonHere | null {
  let back: PersonHere | null = null;
  const ended = endedBy(input, prompt);
  try {
    if (!prompt || !atLead(input) || !typed(input.host, prompt)) return null;
    // One stamp for all sessions, also where Workit keeps nothing: to type in another one is to be here.
    const machine = seenOnMachine();
    const at = personSession(input);
    if (!at) {
      // They came back all the same, and the sessions that ask something have to know.
      if (ended || (machine !== null && isReturn(machine, Date.now()))) touch(backStamp());
      return null;
    }
    // A host with an older Workit writes only the one of the repository.
    const here = path.join(at.store, "hooks", "person.seen");
    const last = Math.max(machine ?? 0, writtenAt(here) ?? 0);
    touch(here);
    if (ended) back = { ...at, left: ended.since };
    else if (isReturn(last, Date.now())) back = at;
    if (back) touch(backStamp());
    const returned = returnedElsewhere(input, at);
    if (!back && returned !== null) back = { ...at, returned };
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
