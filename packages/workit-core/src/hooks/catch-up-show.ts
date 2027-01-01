// The catch-up for the person's screen (docs/specs/catch-up.md). By itself: once, in at most
// eight lines, at the first message they type after four hours without them on this machine or
// on a new day, or after an absence they announced, and only when something came meanwhile. On
// demand (`catchUpNow`): all of it. A session they type in later shows once what itself still
// asks, in whichever repository: no other window told that in full. A host may fold all but the first line,
// so that is the first question with its recommendation. No model turn: the host puts the text on the screen, and the
// model gets one line that says what stands there. `catchUp: "off"` in config.json turns off the
// one that comes by itself. The prompt waits for that one, so it has a time limit. Only what really
// goes on the screen counts as told; else the person's next message tries again (person-seen.ts).
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { handToBand } from "../catch-up-band";
import { runningChecks, type RunningReader } from "../catch-up-checks";
import { bootedAt, readCatchUp, readReturn, type CatchUp } from "../catch-up";
import { cardOf, ownCard, type CatchUpCard } from "../catch-up-card";
import { askedLines, briefLines, ownLines, returnLine, tellsMore } from "../catch-up-person";
import { configuredLocale, timeOf, wordsFor } from "../catch-up-words";
import { catchUpMode } from "../core/config";
import { drawsNothing, keepSaying, takeSaid, takeUnsaid } from "./catch-up-say";
import {
  answersCard,
  askForAsked,
  askForCard,
  inThread,
  mayStillCome,
  type CardOwed,
} from "./catch-up-thread";
import {
  giveUp,
  holdReturn,
  isReturn,
  isUntold,
  noteShown,
  personSession,
  recordPersonSeen,
  settleReturn,
  toldAt,
  tryToTell,
  typedByPerson,
  type PersonHere,
} from "./person-seen";
import type { HookInput } from "./protocol";

/** From the first look at the ledger to the finished text. */
const LIMIT_MS = 1_000;

/** The command of a host that shows the catch-up when the person asks for it. */
export const CATCH_UP_COMMAND = "wk-catch-up";

export type Overview = {
  /** The person's text. */
  text: string;
  /** What the model is told. */
  note: string;
  /** The same for a host that draws it above the message box, and what the model is told then. */
  card?: () => { card: CatchUpCard; note: string; items: string[] };
};
/** One that comes by itself, before it is on the screen. */
export type OwedOverview = Overview & {
  /** Null for the line that it could not be shown. */
  state: CatchUp | null;
  /**
   * Right before it goes on the screen: null when something else told it meanwhile, else what to
   * call when it did not arrive: after the last try that gives what the agent has to say instead.
   */
  take: () => (() => string | null) | null;
  /** It waited too long to be right: after the last try that gives the line that says so. */
  expire: () => OwedOverview | null;
  /** What a card in the thread needs to say that it was told. */
  owed?: CardOwed;
  /** It was the last try. */
  isLast?: boolean;
};

/** Files of absences that are over; `<epoch ms>-<session>` is of a session that told its own questions after one. */
const SHOWN = /^catch-up-\d+(?:-[\w-]+)?\.shown$/u;

const shownFile = (store: string, name: string): string =>
  path.join(store, "hooks", `catch-up-${name}.shown`);

/** The first one that makes `name` shows it, whichever session, plugin instance or host the person comes back to. */
const claim = (store: string, name: string): boolean => {
  try {
    fs.closeSync(fs.openSync(shownFile(store, name), "wx"));
    return true;
  } catch {
    return false;
  }
};

/** One absence shows once in a repository. */
const claimAbsence = (store: string, name: string): boolean => {
  const own = shownFile(store, name);
  if (!claim(store, name)) return false;
  for (const each of fs.readdirSync(path.dirname(own)))
    if (SHOWN.test(each) && each !== path.basename(own))
      fs.rmSync(path.join(path.dirname(own), each), { force: true });
  return true;
};

const MORE = "if they ask what happened: workit catch-up --agent.";

const IN_CARD = "in a card above their message box, where they can quote a question";

/** For an app that draws nothing of a plugin: the agent has to say `text`. `isAsked`: the person gave the command. */
export const toSay = (text: string, isAsked = false): string => {
  const [why, how, then] = isAsked
    ? [`ran /${CATCH_UP_COMMAND}`, "Answer with", "Nothing else is to do."]
    : ["is back", "Begin your answer with", "Then go on with their message."];
  return `Workit: the user ${why}, and their app shows them nothing of Workit. ${how} this code block, all of it, word for word. ${then}\n\`\`\`\n${text}\n\`\`\``;
};

/**
 * It goes on the screen now, unless something else told it meanwhile (null): what takes that back.
 * The page of a card says so from another process than the hook that asked for it.
 */
export const settleTold = (
  input: HookInput,
  at: PersonHere,
  { name, isWhole }: CardOwed,
): (() => void)[] | null => {
  if (!isUntold(input, at)) return null;
  if (!(isWhole ? claimAbsence : claim)(at.store, name)) return null;
  return [
    () => fs.rmSync(shownFile(at.store, name), { force: true }),
    settleReturn(input, at),
    ...(isWhole ? [noteShown(at)] : []),
  ];
};

/** The server of OpenCode cannot tell which of its apps shows the message. */
const foldedIn = (host: HookInput["host"]): string =>
  host === "opencode" ? ", folded to its first line in OpenCode Desktop" : "";

/** The item of each question of a card. */
const itemsOf = ({ needsYou }: CatchUp): string[] => needsYou.map(({ item }) => item);

const overviewOf = (state: CatchUp, host: HookInput["host"]): Overview => {
  const lines = briefLines(state, wordsFor(configuredLocale()));
  const first = state.needsYou.length ? ", the first question on top," : "";
  return {
    text: lines.join("\n"),
    card: () => ({
      card: cardOf(state, wordsFor(configuredLocale())),
      items: itemsOf(state),
      note: `Workit: the user was away ${awayFor(state)}; the catch-up is ${IN_CARD}; ${MORE}`,
    }),
    note: `Workit: the user was away ${awayFor(state)}; a summary of ${lines.length} ${lines.length === 1 ? "line" : "lines"}${first} is on their screen${foldedIn(host)}; ${MORE}`,
  };
};

const awayFor = ({ away }: CatchUp): string =>
  away ? timeOf(Date.parse(away.to) - Date.parse(away.from), wordsFor("en")) : "";

const idOf = (session: string): string =>
  createHash("sha256").update(session).digest("hex").slice(0, 16);

const COULD_NOT =
  "Workit: the user is back, and their catch-up could not be shown on their screen.";
const TEXT_COMMAND = "workit catch-up";
/** After the last try: one line on the screen; or, when that does not arrive either, the agent says it. */
const failedOverview = (host: HookInput["host"]): OwedOverview => {
  const command = host === "opencode" ? `/${CATCH_UP_COMMAND}` : TEXT_COMMAND;
  return {
    state: null,
    text: wordsFor(configuredLocale()).failedToShow(command),
    note: `Workit: the catch-up could not be shown, and a line on the user's screen says so; ${MORE}`,
    take: () => () => `${COULD_NOT} Tell them in one line: ${command} shows it.`,
    expire: () => null,
  };
};

/** Only what `session` still asks the person, or left out of its list. */
const ownOf = (state: CatchUp, { session }: PersonHere, host: HookInput["host"]) => {
  const leftOut = state.leftOut.filter((ask) => ask.session === session);
  const own = { ...state, leftOut, away: null };
  return {
    state: own,
    text: ownLines(own, wordsFor(configuredLocale())).join("\n"),
    card: () => ({
      card: ownCard(own, wordsFor(configuredLocale())),
      items: itemsOf(own),
      note: `Workit: what this session still asks the user is ${IN_CARD}; ${MORE}`,
    }),
    note: `Workit: what this session still asks the user is on their screen${foldedIn(host)}; ${MORE}`,
  };
};

type ShowOptions = {
  /** When the process that runs the agents started (epoch ms), where it is this one. */
  hostStart?: number;
  limitMs?: number;
};

/** What a return has to say, and the name under which it shows once; no text: nothing. Null when it cannot be read. */
const findOwed = (
  input: HookInput,
  at: PersonHere,
  until: number,
  hostStart: number | undefined,
  told: number,
): (Overview & { state: CatchUp; name: string; isReturn: boolean }) | null => {
  const { session, left, came, isLater } = at;
  const own = (state: CatchUp, since: number) => ({
    ...ownOf(state, at, input.host),
    name: `${since}-${idOf(session)}`,
    isReturn: false,
  });
  if (isLater) {
    const read = readCatchUp(input.cwd, { session, env: process.env, running: () => [], until });
    return read.ok ? own(read.value, came!) : null;
  }
  const words = wordsFor(configuredLocale());
  const read = readReturn(
    input.cwd,
    {
      session,
      env: process.env,
      running: runningChecks,
      until,
      came,
      left: left === undefined ? undefined : Date.parse(left),
      stops: [bootedAt(), ...(hostStart === undefined ? [] : [hostStart])],
    },
    (state) => tellsMore(state, words),
  );
  if (!read.ok) return null;
  const { news, own: mine } = read.value;
  const { away } = news ?? mine;
  // Without a stamp nobody knew how long they were gone: the ledger does.
  const wasAway = away !== null && isReturn(Date.parse(away.from), Date.parse(away.to));
  if (news?.away && (left !== undefined || wasAway)) {
    const name = String(Date.parse(news.away.from));
    return { ...overviewOf(news, input.host), state: news, name, isReturn: true };
  }
  // Without news what waited before still waits. Only a session that told its own since the look, and asks nothing newer, has nothing to say.
  // What an agent had to say is said once, not at each return: there it costs a part of their answer.
  const looked =
    left !== undefined
      ? Date.parse(left)
      : told && drawsNothing(input)
        ? told
        : Number.POSITIVE_INFINITY;
  const isTold =
    told >= looked && mine.needsYou.every((ask) => Date.parse(ask.saidAt ?? ask.at) < looked);
  const since = isTold ? null : (came ?? (wasAway ? Date.parse(away.from) : null));
  return since === null
    ? { text: "", note: "", state: mine, name: "", isReturn: false }
    : own(mine, since);
};

/**
 * What the person has to see now that they are back with a message (`recordPersonSeen`), or came back
 * to another session before it; null when there is nothing, or no time for it.
 */
export function overviewOwed(
  input: HookInput,
  at: PersonHere | null,
  { hostStart, limitMs = LIMIT_MS }: ShowOptions = {},
): OwedOverview | null {
  try {
    if (!at) return null;
    if (catchUpMode() === "off") {
      settleReturn(input, at);
      return null;
    }
    // Before a try marks the session as owing.
    const told = toldAt(input, at);
    const isLast = tryToTell(input, at);
    const failed = () => (isLast && giveUp(input, at) ? failedOverview(input.host) : null);
    const until = Date.now() + limitMs;
    const found = findOwed(input, at, until, hostStart, told);
    if (!found || Date.now() > until) return failed();
    const { name, isReturn: isWhole, ...overview } = found;
    if (!overview.text) {
      settleReturn(input, at);
      return null;
    }
    const take = () => {
      const undo = settleTold(input, at, { name, isWhole });
      if (!undo) return null;
      const shown = toldAt(input, at);
      return () => {
        // The command told it here since.
        if (toldAt(input, at) !== shown) return null;
        for (const each of undo) each();
        // What puts it on the screen fails, so that line would fail too.
        return failed()?.take()?.() ?? null;
      };
    };
    return { ...overview, take, expire: failed, owed: { name, isWhole }, isLast };
  } catch {
    return null;
  }
}

/** A run is over, or the next message came without the end of it: what the agent said of it is told. */
export const settleSaid = (input: HookInput): void => {
  const said = takeSaid(input);
  if (said) settleTold(input, said.at, said.owed);
};

/** The agent left it out three times: with the next message one line says so, as elsewhere. */
const askToSayLess = (input: HookInput): Overview | null => {
  if (input.event.kind !== "context.turn" || !typedByPerson(input, input.event.prompt)) return null;
  const one = takeUnsaid(input);
  // The tries of a session's own questions are over by now; those of a return say whether another told it.
  if (!one || !(one.at.isLater || isUntold(input, one.at)) || !giveUp(input, one.at)) return null;
  return { text: "", note: `${COULD_NOT} Tell them in one line: ${TEXT_COMMAND} shows it.` };
};

/** In an app that draws nothing of a hook the agent says it, and until it did, it is owed. */
const askToSay = (
  input: HookInput,
  at: PersonHere | null,
  options: ShowOptions,
): Overview | null => {
  settleSaid(input);
  if (!at) return askToSayLess(input);
  const overview = isUntold(input, at) ? overviewOwed(input, at, options) : null;
  if (!overview) return null;
  const { text, owed, take, isLast = false } = overview;
  if (owed) keepSaying(input, { text, at, owed, isLast });
  else if (!take()) return null;
  return { text: "", note: toSay(text) };
};

/** The same for a host whose hook puts it on the screen with its answer: it counts as told. */
export function overviewOnReturn(
  input: HookInput,
  at: PersonHere | null,
  options: ShowOptions = {},
): Overview | null {
  try {
    const asked = askedInThread(input);
    if (asked) return asked;
    if (drawsNothing(input)) return askToSay(input, at, options);
    // Before it counts as a try: there are only three.
    if (at && mayStillCome(input, at)) return null;
    const owed = overviewOwed(input, at, options);
    // In T3 Code the page of a card says later that it was told (catch-up-thread.ts).
    if (at && owed?.owed && answersCard(input, at, owed.owed)) {
      owed.take();
      return null;
    }
    const note = at && owed ? askForCard(input, at, owed) : null;
    if (note) return { text: "", note };
    if (!at || !owed?.take()) return null;
    const { state, text } = owed;
    if (!state || input.host !== "claude_code" || !handToBand(at.session, state, text))
      return { text, note: owed.note };
    if (!state.away)
      return {
        text: state.needsYou.length ? returnLine(state, wordsFor(configuredLocale())) : text,
        note: owed.note,
      };
    // Said twice on one screen it is noise: beside the band one line stays in the conversation.
    return {
      text: returnLine(state, wordsFor(configuredLocale())),
      note: `Workit: the user was away ${awayFor(state)}; one line on it is on their screen, the rest in the band above their prompt; ${MORE}`,
    };
  } catch {
    return null;
  }
}

/**
 * The person gave the command for the catch-up: they are here. Until it is shown (`settleAsked`) no
 * short one comes in its place; the result ends that. Never throws.
 */
export const noteAsked = (input: HookInput): (() => void) => {
  recordPersonSeen(input, `/${CATCH_UP_COMMAND}`, { isAnswer: false });
  return holdReturn();
};

/** Its text goes on the screen now, so it does not come by itself too. What takes that back, when it did not arrive. Never throws. */
export const settleAsked = (input: HookInput): (() => void) => {
  try {
    const at = personSession(input);
    if (!at) return () => {};
    const undo = [settleReturn(input, at), noteShown(at)];
    return () => {
      for (const each of undo) each();
    };
  } catch {
    // The text they asked for matters more.
    return () => {};
  }
};

/**
 * The person asks for the catch-up with a command of the host: what `workit catch-up` says in
 * this session, under the head of the short one (`noteAsked` goes first). Null when it cannot be read.
 */
export const catchUpNow = (input: HookInput, running: RunningReader): Overview | null => {
  const read = readCatchUp(input.cwd, { session: input.session.id, env: process.env, running });
  if (!read.ok) return null;
  return {
    text: askedLines(read.value, wordsFor(configuredLocale())).join("\n"),
    card: () => ({
      card: cardOf(read.value, wordsFor(configuredLocale())),
      items: itemsOf(read.value),
      note: `Workit: the user ran /${CATCH_UP_COMMAND}. The catch-up is ${IN_CARD}; nothing to do now; ${MORE}`,
    }),
    note: `Workit: the user ran /${CATCH_UP_COMMAND}. The catch-up is on their screen${foldedIn(input.host)}; nothing to do now; ${MORE}`,
  };
};

/** The text goes to the screen right away, in an app that has nothing else for it. Null when it cannot be read. */
const textNow = (input: HookInput): Overview | null => {
  const found = catchUpNow(input, runningChecks);
  if (found) settleAsked(input);
  return found;
};

/** The message is the command, typed in a thread of T3 Code. */
export const asksInThread = ({ event, host }: HookInput): boolean =>
  event.kind === "context.turn" &&
  !event.scheduled &&
  event.prompt?.trim() === `/${CATCH_UP_COMMAND}` &&
  inThread(host, process.env);

/**
 * What that gives. Codex has no command of a plugin there, so the words come as
 * a message; the mod of Claude Code asks for its command (src/catch-up.ts there). Null for any other
 * one, and for a catch-up that cannot be read: the agent has the words.
 */
export const askedInThread = (input: HookInput): Overview | null => {
  if (!asksInThread(input)) return null;
  const card = catchUpNow(input, runningChecks)?.card?.();
  const note = card ? askForAsked(input, card) : null;
  return note ? { text: "", note } : textNow(input);
};
