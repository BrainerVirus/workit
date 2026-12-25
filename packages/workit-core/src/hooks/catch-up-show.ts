// The catch-up shows by itself (docs/specs/catch-up.md): once, at the first
// message the person types after 30 minutes in which the agent worked 20 or
// more, a PR merged, a release came out or a question was added. No model turn: the host puts the text on the screen, and the model gets
// one line. `catchUp: "off"` in config.json turns it off. The prompt waits for
// it, so it has a time limit after which it shows nothing: hooks fail open.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { handToBand } from "../catch-up-band";
import { runningChecks } from "../catch-up-checks";
import { bootedAt, readCatchUp, readReturn, shownStamp, type CatchUp } from "../catch-up";
import { needsText, personLines, returnLine } from "../catch-up-person";
import { configuredLocale, timeOf, wordsFor } from "../catch-up-words";
import { catchUpMode } from "../core/config";
import { noteShown, type PersonHere } from "./person-seen";
import type { HookInput } from "./protocol";

/** From the first look at the ledger to the finished text. */
const LIMIT_MS = 300;

export type Overview = {
  /** The person's text, as `workit catch-up` prints it. */
  text: string;
  /** The same behind a first line that says what matters most, for a host that folds the rest. */
  folded: string;
  /** What the model is told. */
  note: string;
  /** What the text was made of, for a host that draws it itself, in the words of `locale`. */
  state: CatchUp;
  locale: string;
};

/** Files of absences that are over; `<epoch ms>-<session>` is of a session that told its own questions after one. */
const SHOWN = /^catch-up-\d+(?:-[\w-]+)?\.shown$/u;

/** The first one that makes `name` shows it, whichever session, plugin instance or host the person comes back to. */
const claim = (store: string, name: string): boolean => {
  try {
    fs.closeSync(fs.openSync(path.join(store, "hooks", `catch-up-${name}.shown`), "wx"));
    return true;
  } catch {
    return false;
  }
};

/** One absence shows once in a repository. */
const claimAbsence = (store: string, from: string): boolean => {
  const own = String(Date.parse(from));
  if (!claim(store, own)) return false;
  const hooks = path.join(store, "hooks");
  for (const name of fs.readdirSync(hooks))
    if (SHOWN.test(name) && name !== `catch-up-${own}.shown`)
      fs.rmSync(path.join(hooks, name), { force: true });
  return true;
};

const idOf = (session: string): string =>
  createHash("sha256").update(session).digest("hex").slice(0, 16);

const overviewOf = (state: CatchUp, away: NonNullable<CatchUp["away"]>): Overview => {
  const locale = configuredLocale();
  const words = wordsFor(locale);
  const ms = Date.parse(away.to) - Date.parse(away.from);
  const text = personLines(state, words)
    .map((line) => line.label + line.text)
    .join("\n");
  const told = words.away(timeOf(ms, words));
  return {
    text,
    folded: `${returnLine(state, words)}\n${text.startsWith(told) ? text.slice(told.length).trimStart() : text}`,
    note: `Workit: the user was away ${timeOf(ms, wordsFor("en"))}. An overview of what happened is on their screen: do not repeat it.`,
    state,
    locale,
  };
};

/** What this session still asks, for a person who saw the catch-up in another window; a guess alone is nothing. */
const ownOf = (state: CatchUp): Overview | null => {
  if (!state.needsYou.some(({ via }) => via !== "text")) return null;
  const locale = configuredLocale();
  const words = wordsFor(locale);
  const text = needsText(state, words);
  return {
    text,
    folded: `${returnLine(state, words)}\n${text}`,
    note: "Workit: what this session still asks the user is on their screen: do not repeat it.",
    state,
    locale,
  };
};

/**
 * What the person sees now that they typed at `at` (`recordPersonSeen`): the catch-up
 * when they are back, else what this session asks when only another window showed one;
 * null when there is nothing to show. `hostStart`: when the process that runs
 * the agents started (epoch ms), where it is this one. `closing`: items that this message settles.
 */
export function overviewOnReturn(
  input: HookInput,
  at: PersonHere | null,
  {
    hostStart,
    limitMs = LIMIT_MS,
    closing = [],
  }: { hostStart?: number; limitMs?: number; closing?: readonly string[] } = {},
): Overview | null {
  try {
    if (!at || catchUpMode() === "off") return null;
    const until = Date.now() + limitMs;
    const { session, store } = at;
    const options = { session, env: process.env, running: runningChecks, until };
    const without = (state: CatchUp): CatchUp => ({
      ...state,
      needsYou: state.needsYou.filter(({ item }) => !closing.includes(item)),
    });
    const returned = (): Overview | null => {
      const read = readReturn(input.cwd, {
        ...options,
        left: at.left === undefined ? undefined : Date.parse(at.left),
        stops: [bootedAt(), ...(hostStart === undefined ? [] : [hostStart])],
      });
      if (!read.ok || !read.value?.away) return null;
      const overview = overviewOf(without(read.value), read.value.away);
      if (Date.now() > until || !claimAbsence(store, read.value.away.from)) return null;
      noteShown(input, at);
      return overview;
    };
    const unread = (): Overview | null => {
      const shown = Math.floor(fs.statSync(shownStamp(store)).mtimeMs);
      const read = readCatchUp(input.cwd, options);
      const overview = read.ok ? ownOf(without({ ...read.value, away: null })) : null;
      return overview && Date.now() <= until && claim(store, `${shown}-${idOf(session)}`)
        ? overview
        : null;
    };
    const overview = (at.isBack ? returned() : null) ?? (at.isUnread ? unread() : null);
    // Said twice on one screen it is noise: beside the band one line stays in the conversation.
    return overview &&
      input.host === "claude_code" &&
      handToBand(session, overview.state, overview.text)
      ? { ...overview, text: overview.folded.split("\n", 1)[0] }
      : overview;
  } catch {
    return null;
  }
}
