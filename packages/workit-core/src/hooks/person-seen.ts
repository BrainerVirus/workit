// `person.seen` (docs/specs/catch-up.md): the prompt hook of each host records
// that the person typed something to a lead session, never what it was, at
// most once a minute per session, and always after something was asked of them
// (hooks/needs-you.ts) or an agent ended their absence. Every failure records nothing: hooks fail open.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AWAY_MS, shownStamp } from "../catch-up";
import { lastAgentEnd, readAway, typedWhileAway, type Away } from "../catch-up-away";
import { hostCommand } from "../core/live-session";
import { pidAlive } from "../core/proc-tree";
import { stateDir } from "../core/workit-paths.mjs";
import { appendHookObserved } from "../ledger";
import type { HookInput } from "./protocol";
import { sessionMarkerFile } from "./session-marker";
import { resolveStore } from "../store/paths";
import { writtenSince } from "./catch-up-say";
import { tail } from "./model-limit";
import { HOST_TAG, ownWords, relayedMessage, withoutT3Guidance, workitPrompt } from "./prompt-text";

const EVERY_MS = 60_000;
/** So long without the person on this machine, and the catch-up shows by itself. */
const RETURN_MS = 4 * 60 * 60_000;

const HOST_BLOCK = new RegExp(String.raw`^\s*<${HOST_TAG}[\s>]`);
/** A slash command (`/review 12`), never a path (`/tmp/x`). */
const COMMAND = /^\s*\/[\w:-]+(?:\s|$)/;

/** `-p`, `--print` or `--prompt` among its options, each with one value at most: what comes after is the prompt. */
const AGY_PRINT =
  /^\S*agy(?:\s+(?!--?(?:i|prompt-interactive)\b)--?[\w-]+(?:[=\s][^-\s]\S*)?)*?\s+--?(?:p|print|prompt)(?=[=\s]|$)/u;
/** Enough for all that Codex writes between the start of a turn and its prompt hook. */
const TURN_BYTES = 256 * 1024;
/**
 * `codex exec`: its event is that of a typed prompt, but the transcript says who began this turn, also
 * where the person goes on with such a session. Without one (`--ephemeral`) nobody can tell.
 * `agy -p`: only its own command line says it.
 */
const byProgram = ({ host, transcriptPath }: HookInput): boolean => {
  if (host === "antigravity_cli") return AGY_PRINT.test(hostCommand());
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
    !workitPrompt(prompt) &&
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
  // By the clock that reads it.
  const now = Date.now() / 1000;
  fs.utimesSync(stamp, now, now);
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
  /** When the absence began that the person had announced, or that a second one made longer before they were told. */
  left?: string;
};

/** A lead session that a person sits at. */
export const atLead = (input: HookInput): boolean =>
  Boolean(input.session.id) && !input.session.agentId && !headless(input);

/** The absence that this message ended, also in a folder where Workit keeps nothing. */
const endedBy = (input: HookInput, isTyped: boolean): Away | null => {
  try {
    return isTyped && atLead(input) ? typedWhileAway(process.env) : null;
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

type Owed = {
  came: number;
  tries: number;
  /** When they were last here before it. */
  from?: string;
  left?: string;
  /** `<pid>:<start>` of the process in which a command for the catch-up waits: nobody else tells it meanwhile. */
  held?: string;
  /** They were told that it could not be shown: one line for the whole absence. */
  isGivenUp?: boolean;
};
/** What stands in `person.back`; null when the person was told, or nobody was away. */
const owedReturn = (): Owed | null => {
  try {
    const words = fs.readFileSync(backStamp(), "utf8");
    const came = cameAt();
    return words && came !== null ? { ...(JSON.parse(words) as Owed), came } : null;
  } catch {
    return null;
  }
};
const owe = ({ came, ...owed }: Owed): void => put(backStamp(), JSON.stringify(owed), came);

const SELF = `${process.pid}:${Math.round(performance.timeOrigin)}`;
/** One whose process is gone holds nothing any more, also when another has its pid now. */
const isHeld = ({ held }: Owed): boolean => {
  if (!held || held === SELF) return held === SELF;
  const pid = Number(held.split(":")[0]);
  return pid !== process.pid && pidAlive(pid);
};
const isOpen = (owed: Owed): boolean => !owed.isGivenUp && !isHeld(owed);

/**
 * They are back, last here at `last` (epoch ms). A return that is still owed goes on, with its tries: a
 * short break over midnight changes nothing in it, a long or an announced absence makes it last until now.
 * Whether one was still owed.
 */
const noteReturn = (now: number, last: number, left: string | undefined, hasStore: boolean) => {
  const owed = owedReturn();
  if (!owed || owed.tries >= TRIES) {
    // Where Workit keeps nothing there is nothing to tell, but the sessions that ask something have to know.
    // A clock that went back puts `last` after now.
    if (hasStore)
      owe({ came: now, tries: 0, from: new Date(Math.min(last, now)).toISOString(), left });
    else put(backStamp(), "", now);
    return false;
  }
  const from = owed.left ?? owed.from;
  // Another window that read the old stamps may have noted this very absence: then `last` is before it.
  const isSecond = now - last >= RETURN_MS && Math.round(last) >= owed.came;
  if (from && (left || isSecond)) owe({ ...owed, came: now, left: from });
  return true;
};

/**
 * Since when an announced absence has to be told, at the message that ends it or at a look, which ends
 * it for the catch-up alone: since a look that told them, else since they said so. Undefined for a look
 * within half an hour of that.
 */
const leftAt = (away: Away | null, now: number, isLook: boolean): string | undefined => {
  if (!away) return undefined;
  const told = owedReturn() === null ? (cameAt() ?? 0) : 0;
  const since = Math.max(Date.parse(away.since), told);
  return isLook && now - since < AWAY_MS ? undefined : new Date(since).toISOString();
};

/** While a command for the catch-up waits here: no short one comes in its place. What ends that. */
export const holdReturn = (): (() => void) => {
  const owed = owedReturn();
  if (owed) owe({ ...owed, held: SELF });
  return () => {
    const now = owedReturn();
    if (now?.held === SELF) owe({ ...now, held: undefined });
  };
};

/**
 * How often this session tried to tell something since the person came back, the return or its own
 * questions; null when it told them.
 */
const triesOf = (input: HookInput, at: PersonSession, came: number): number | null => {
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
    const tries = came === null ? null : triesOf(input, at, came);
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

/** When this session last told its own questions, or had none (epoch ms); 0 while it owes them. */
export const toldAt = (input: HookInput, at: PersonSession): number => {
  try {
    const stamp = typedStamp(input, at);
    return fs.readFileSync(stamp, "utf8") === "" ? Math.round(writtenAt(stamp) ?? 0) : 0;
  } catch {
    return 0;
  }
};

/** One more try begins: what was read may still be too late, or never arrive. Whether it is the last. */
export const tryToTell = (input: HookInput, at: PersonHere): boolean => {
  const { came, isLater } = at;
  if (came === undefined) return false;
  const owed = isLater ? null : owedReturn();
  if (owed) owe({ ...owed, tries: owed.tries + 1 });
  const own = triesOf(input, at, came);
  if (own !== null) oweOwn(input, at, came, own + 1);
  return Math.max(owed?.tries ?? 0, own ?? 0) + 1 >= TRIES;
};

/** Whether nothing told it since: another window, or the command. */
export const isUntold = (input: HookInput, at: PersonHere): boolean => {
  const { came, isLater } = at;
  if (came === undefined) return true;
  if (isLater) return triesOf(input, at, came) !== null;
  const owed = owedReturn();
  return owed !== null && owed.came === came && isOpen(owed);
};

/** The person was told, or there was nothing to tell. What takes that back, when it did not arrive. */
export const settleReturn = (input: HookInput, at: PersonHere): (() => void) => {
  const { came = cameAt(), isLater } = at;
  const own = came === null ? null : triesOf(input, at, came);
  const owed = isLater ? null : owedReturn();
  if (owed && !owed.isGivenUp) put(backStamp(), "", owed.came);
  put(typedStamp(input, at), "", Date.now());
  return () => {
    if (owed && cameAt() === owed.came) owe(owed);
    if (came !== null && own !== null) oweOwn(input, at, came, own);
  };
};

/** The last try failed too, so it ends here. Whether the person has to hear of it: once per absence. */
export const giveUp = (input: HookInput, at: PersonHere): boolean => {
  const { came } = at;
  const isKnown = owedReturn()?.isGivenUp === true;
  put(typedStamp(input, at), "", Date.now());
  if (came === undefined || isKnown || cameAt() !== came) return false;
  owe({ came, tries: TRIES, isGivenUp: true });
  return true;
};

/** The catch-up shows here and now. What takes that back. */
export const noteShown = ({ store }: PersonSession): (() => void) => {
  const stamp = shownStamp(store);
  const last = writtenAt(stamp);
  touch(stamp);
  return () => (last === null ? fs.rmSync(stamp, { force: true }) : put(stamp, "", last));
};

/** When the person last typed, by one of the two stamps; 0 when it does not say. */
const seenAt = (stamp: string): number => {
  try {
    return writtenAt(stamp) ?? 0;
  } catch {
    return 0;
  }
};
/** They type now. A stamp that cannot be written costs no row. */
const sign = (stamp: string): void => {
  try {
    touch(stamp);
  } catch {
    // An absence that looks longer.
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
 * `isLook`: they only came to the window. It ends no announced absence, and when they were not away it
 * counts for nothing.
 */
export function recordPersonSeen(
  input: HookInput,
  prompt: string | null | undefined,
  { isAnswer = true, isLook = false }: { isAnswer?: boolean; isLook?: boolean } = {},
): PersonHere | null {
  let back: PersonHere | null = null;
  // What is no answer was seen to be the person's: no command tells that by itself.
  const isTyped = Boolean(prompt && (typed(input, prompt) || (!isAnswer && COMMAND.test(prompt))));
  const ended = isLook ? null : endedBy(input, isTyped);
  try {
    if (!isTyped || !atLead(input)) return null;
    const now = Date.now();
    const at = personSession(input);
    // One stamp for all sessions, also where Workit keeps nothing: to type in another one is to be
    // here. A host with an older Workit writes only the one of the repository.
    const stamps = [
      path.join(stateDir(process.env), "person.seen"),
      ...(at ? [path.join(at.store, "hooks", "person.seen")] : []),
    ];
    // All are read before one is written: of two windows at once, one finds them old.
    const last = Math.max(...stamps.map(seenAt));
    // Nothing to tell here, or nobody knows how long they were gone: their first message says it.
    if (isLook && (!at || last === 0)) return null;
    const left = leftAt(isLook ? readAway() : ended, now, isLook);
    const isBack = left !== undefined || isReturn(last, now);
    if (isBack || !isLook) stamps.forEach(sign);
    // Without any stamp nobody knows that they were away.
    const goesOn = isBack && (left || last > 0) && noteReturn(now, last, left, at !== null);
    if (!at) return null;
    const untold = owedReturn();
    const isOwed =
      untold !== null &&
      isOpen(untold) &&
      Math.max(untold.tries, triesOf(input, at, untold.came) ?? 0) < TRIES;
    const owed = isOwed ? untold : null;
    const own = owed ? null : ownOwed(input, at);
    if (owed) back = { ...at, came: owed.came, ...(owed.left ? { left: owed.left } : {}) };
    else if (isBack && !goesOn) back = at;
    else if (own !== null) back = { ...at, came: own, isLater: true };
    if (isLook && !isBack) return back;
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
    const signs = (isAnswer ? (["seen"] as const) : (["seen", "here"] as const)).map((kind) =>
      stampOf(input, at, kind),
    );
    // The first one after an agent ended away has its row at once: it may set it again.
    if (
      signs.some(
        (stamp) =>
          (ageOf(stamp) ?? EVERY_MS) < EVERY_MS &&
          Math.floor(writtenAt(stamp) ?? 0) > lastAgentEnd(process.env),
      )
    )
      return back;
    // Their next message may be the answer, so a sign of life leaves room for its row.
    touch(signs.at(-1)!);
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

/**
 * A message typed while `agy` works reaches the model without a hook of its own; only the transcript
 * has it. The next hook that runs ends an announced absence by it, as its own hook would have.
 */
export const noteTypedMeanwhile = (input: HookInput): void => {
  try {
    const away = input.host.startsWith("antigravity") && !input.session.agentId && readAway();
    if (!away) return;
    const since = Date.parse(away.since) + AWAY_MS;
    for (const text of writtenSince(input, since, "USER_INPUT")) {
      const own = /^<USER_REQUEST>\n([^]*)\n<\/USER_REQUEST>/u.exec(text)?.[1];
      const said = own && withoutT3Guidance(own);
      // In a form that nobody knows it may be another's: their next message ends it.
      if (!said || /^<(?:user_request|t3_code_instructions)>\n/u.test(said)) continue;
      if (readAway()) recordPersonSeen(input, said);
    }
  } catch {
    // Their next message ends it.
  }
};
