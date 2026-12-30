// `person.seen` (docs/specs/catch-up.md): the prompt hook of each host records
// that the person typed something to a lead session, never what it was, at
// most once a minute per session, and always after something was asked of them
// (hooks/needs-you.ts) or an agent ended their absence. Every failure records nothing: hooks fail open.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AWAY_MS, shownStamp } from "../catch-up";
import { lastAgentEnd, typedWhileAway, type Away } from "../catch-up-away";
import { stateDir } from "../core/workit-paths.mjs";
import { appendHookObserved } from "../ledger";
import type { HookInput } from "./protocol";
import { sessionMarkerFile } from "./session-marker";
import { resolveStore } from "../store/paths";
import { tail } from "./model-limit";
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

/** Enough for all that Codex writes between the start of a turn and its prompt hook. */
const TURN_BYTES = 256 * 1024;
/**
 * `codex exec`: its event is that of a typed prompt, but the transcript says who began this turn, also
 * where the person goes on with such a session. Without one (`--ephemeral`) nobody can tell.
 */
const byProgram = ({ host, transcriptPath }: HookInput): boolean => {
  if (host !== "codex_cli" || !transcriptPath) return false;
  try {
    for (const line of tail(transcriptPath, fs.statSync(transcriptPath).size, TURN_BYTES)
      .split("\n")
      .toReversed()) {
      if (!line.includes('"task_started"') || !line.startsWith("{")) continue;
      const { payload } = JSON.parse(line) as {
        payload?: { type?: string; turn_attribution?: { turn_trigger?: string } };
      };
      if (payload?.type === "task_started")
        return payload.turn_attribution?.turn_trigger === "exec";
    }
  } catch {
    // Not there, or in another form: a person, as before.
  }
  return false;
};

/**
 * Pasted text was sent by the person, so it counts; what the host wrote itself
 * is looked for outside of it. A slash command counts on OpenCode, whose automations never reach the prompt
 * hook. Claude Code sends `/loop 20m /review` through the same event as a typed
 * `/review`, with nothing that tells them apart; so does `opencode run` with its prompt.
 */
const typed = (input: HookInput, prompt: string): boolean => {
  const own = ownWords(prompt);
  return (
    prompt.trim() !== "" &&
    !HOST_BLOCK.test(own) &&
    !WORKIT_BRIEF.test(prompt) &&
    !WORKIT_LOOP_PROMPT.test(prompt) &&
    !relayedMessage(own) &&
    (input.host === "opencode" || !COMMAND.test(prompt)) &&
    !byProgram(input)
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
  /** When they came back to this machine (epoch ms); not there when nobody knows that they were away. */
  came?: number;
  /** They came back to another session: this one only has its own to tell. */
  isLater?: true;
  /** When the absence began that the person had announced. */
  left?: string;
};

/** A lead session that a person sits at. */
export const atLead = (input: HookInput): boolean =>
  Boolean(input.session.id) && !input.session.agentId && !headless(input);

/** The absence that this message ended, also in a folder where Workit keeps nothing. */
const endedBy = (input: HookInput, prompt: string | null | undefined): Away | null => {
  try {
    return prompt && atLead(input) && typed(input, prompt) ? typedWhileAway(process.env) : null;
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
): PersonSession | null => (prompt && typed(input, prompt) ? personSession(input) : null);

/**
 * What a return still owes the person. `person.back` in the state dir: its mtime is when they last
 * came back to this machine, whichever session they typed in, and it is empty once they were told, or
 * nothing was there to tell. A session's `.typed`: older than that one while the person was not told
 * what it asks. So what was too slow, or never arrived, is tried again at their next message.
 */
const backStamp = (): string => path.join(stateDir(process.env), "person.back");
const typedStamp = (input: HookInput, { session, store }: PersonSession): string =>
  `${sessionMarkerFile(input, session, store)}.typed`;
/** So often one is tried: a ledger that is always too slow must not hold every message. */
const TRIES = 3;

/** In one step, so nobody reads the new words with the old time. Never throws. */
const put = (stamp: string, words: string, at: number): void => {
  const temp = `${stamp}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(stamp), { recursive: true });
    fs.writeFileSync(temp, words);
    fs.utimesSync(temp, at / 1000, at / 1000);
    fs.renameSync(temp, stamp);
  } catch {
    fs.rmSync(temp, { force: true });
  }
};
const cameAt = (): number | null => {
  const back = writtenAt(backStamp());
  return back === null ? null : Math.round(back);
};

type Owed = { came: number; tries: number; left?: string };
/** The return that the person was not told of yet, however often that was tried. */
const owedReturn = (): Owed | null => {
  try {
    const words = fs.readFileSync(backStamp(), "utf8");
    const came = cameAt();
    if (!words || came === null) return null;
    const { tries, left } = JSON.parse(words) as Owed;
    return { came, tries, ...(left ? { left } : {}) };
  } catch {
    return null;
  }
};
const owe = ({ came, tries, left }: Owed): void =>
  put(backStamp(), JSON.stringify({ tries, left }), came);

/** How often it was tried to tell what this session asks since the person came back; null when it was told. */
const ownTries = (input: HookInput, at: PersonSession, came: number): number | null => {
  const stamp = typedStamp(input, at);
  const last = Math.round(writtenAt(stamp) ?? 0);
  if (last >= came) return null;
  return last === came - 1 ? Number(fs.readFileSync(stamp, "utf8")) : 0;
};
const oweOwn = (input: HookInput, at: PersonSession, came: number, tries: number): void =>
  put(typedStamp(input, at), String(tries), came - 1);

/** When the person came back elsewhere, and this session asks something that they were not told since. Never throws. */
const ownOwed = (input: HookInput, at: PersonSession): number | null => {
  try {
    const came = cameAt();
    const tries = came === null ? null : ownTries(input, at, came);
    if (tries === null) return null;
    // Without that file, or with an empty one (`{}`), the session never asked anything (hooks/needs-you.ts).
    const asks = `${sessionMarkerFile(input, at.session, at.store)}.asks`;
    if (tries < TRIES && (fs.statSync(asks, { throwIfNoEntry: false })?.size ?? 0) > 2) return came;
    put(typedStamp(input, at), "", Date.now());
    return null;
  } catch {
    return null;
  }
};

/** One more try begins. What was read may still be too late, or never arrive. */
export const tryToTell = (input: HookInput, at: PersonHere): void => {
  const { came, left, isLater } = at;
  if (came === undefined) return;
  const owed = isLater ? null : owedReturn();
  if (owed) owe({ came, left, tries: owed.tries + 1 });
  if (isLater) oweOwn(input, at, came, (ownTries(input, at, came) ?? 0) + 1);
};

/** Whether nothing told it since: another window, or the command. */
export const isUntold = (input: HookInput, at: PersonHere): boolean => {
  const { came, isLater } = at;
  if (came === undefined) return true;
  if (isLater) return ownTries(input, at, came) !== null;
  return cameAt() === came && fs.statSync(backStamp()).size > 0;
};

/** The person was told, or there was nothing to tell. What takes that back, when it did not arrive. */
export const settleReturn = (input: HookInput, at: PersonHere): (() => void) => {
  const { came = cameAt(), isLater } = at;
  const own = came === null ? null : ownTries(input, at, came);
  const owed = isLater ? null : owedReturn();
  if (owed) put(backStamp(), "", owed.came);
  put(typedStamp(input, at), "", Date.now());
  return () => {
    if (owed && cameAt() === owed.came) owe(owed);
    if (came !== null && own !== null) oweOwn(input, at, came, own);
  };
};

/** The catch-up shows here and now. What takes that back. */
export const noteShown = ({ store }: PersonSession): (() => void) => {
  const stamp = shownStamp(store);
  const last = writtenAt(stamp);
  touch(stamp);
  return () => (last === null ? fs.rmSync(stamp, { force: true }) : put(stamp, "", last));
};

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

/** `seen`: a message; `here`: only a sign of life, which leaves the row of the next message alone. */
const stampOf = (
  input: HookInput,
  { session, store }: PersonSession,
  kind: "seen" | "here" = "seen",
): string => `${sessionMarkerFile(input, session, store)}.${kind}`;

/** The next message gets its row even within the minute: it may be the answer to what was just asked. */
export const forgetPersonSeen = (input: HookInput, at: PersonSession): void =>
  fs.rmSync(stampOf(input, at), { force: true });

/**
 * The session, when there may be something to show: the person was in none of this machine for long
 * before this message (`isReturn`), had said that they leave, or nobody knows; they were not told yet
 * what their return owes them; or it is their first one here since they came back to another session.
 * `isAnswer: false`: a `!` line or the command for the catch-up. They are here, but said nothing.
 */
export function recordPersonSeen(
  input: HookInput,
  prompt: string | null | undefined,
  { isAnswer = true }: { isAnswer?: boolean } = {},
): PersonHere | null {
  let back: PersonHere | null = null;
  const ended = endedBy(input, prompt);
  try {
    if (!prompt || !atLead(input) || !typed(input, prompt)) return null;
    const now = Date.now();
    // One stamp for all sessions, also where Workit keeps nothing: to type in another one is to be here.
    const machine = seenOnMachine();
    const at = personSession(input);
    if (!at) {
      // They came back all the same, and the sessions that ask something have to know.
      if (ended || (machine !== null && isReturn(machine, now))) put(backStamp(), "", now);
      return null;
    }
    // A host with an older Workit writes only the one of the repository.
    const here = path.join(at.store, "hooks", "person.seen");
    const last = Math.max(machine ?? 0, writtenAt(here) ?? 0);
    touch(here);
    const isBack = ended !== null || isReturn(last, now);
    // Without any stamp nobody knows that they were away.
    if (isBack && (ended || last > 0)) owe({ came: now, tries: 0, left: ended?.since });
    const untold = owedReturn();
    const owed = untold && untold.tries < TRIES ? untold : null;
    const own = owed ? null : ownOwed(input, at);
    if (owed) back = { ...at, came: owed.came, ...(owed.left ? { left: owed.left } : {}) };
    else if (isBack) back = at;
    else if (own !== null) back = { ...at, came: own, isLater: true };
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
    const stamps = (isAnswer ? (["seen"] as const) : (["seen", "here"] as const)).map((kind) =>
      stampOf(input, at, kind),
    );
    // The first one after an agent ended away has its row at once: it may set it again.
    if (
      stamps.some(
        (stamp) =>
          (ageOf(stamp) ?? EVERY_MS) < EVERY_MS &&
          Math.floor(writtenAt(stamp) ?? 0) > lastAgentEnd(process.env),
      )
    )
      return back;
    // Their next message may be the answer, so a sign of life leaves room for its row.
    touch(stamps.at(-1)!);
    appendHookObserved(
      input.cwd,
      {
        type: "person.seen",
        // It hides no question, unlike one of an older version (needs-rules.ts).
        keeps: true,
        ...(isAnswer ? {} : { answers: false }),
        actor: { host: input.host, session: at.session, agentId: null },
      },
      { store: { root: at.store, shared: true } },
    );
  } catch {
    // Fail open: a lost row only makes an absence look longer.
  }
  return back;
}
