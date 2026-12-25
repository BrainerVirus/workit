// The catch-up shows by itself (docs/specs/catch-up.md): once, at the first
// message the person types after 30 minutes in which the agent worked 20 or
// more, a PR merged, a release came out or a question was added. No model turn: the host puts the text on the screen, and the model gets
// one line. `catchUp: "off"` in config.json turns it off. The prompt waits for
// it, so it has a time limit after which it shows nothing: hooks fail open.
import fs from "node:fs";
import path from "node:path";
import { handToBand } from "../catch-up-band";
import { runningChecks } from "../catch-up-checks";
import { bootedAt, readReturn, type CatchUp } from "../catch-up";
import { personLines, returnLine } from "../catch-up-person";
import { configuredLocale, timeOf, wordsFor } from "../catch-up-words";
import { catchUpMode } from "../core/config";
import type { PersonSession } from "./person-seen";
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

/**
 * One absence shows once in a repository, whichever session, plugin instance
 * or host the person comes back to: the first one makes its file.
 */
const claim = (store: string, from: string): boolean => {
  const hooks = path.join(store, "hooks");
  const own = `catch-up-${Date.parse(from)}.shown`;
  try {
    fs.closeSync(fs.openSync(path.join(hooks, own), "wx"));
  } catch {
    return false;
  }
  for (const name of fs.readdirSync(hooks))
    if (/^catch-up-\d+\.shown$/u.test(name) && name !== own)
      fs.rmSync(path.join(hooks, name), { force: true });
  return true;
};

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

/**
 * What the person sees now that they are back at `at` (`recordPersonSeen`);
 * null when there is nothing to show. `hostStart`: when the process that runs
 * the agents started (epoch ms), where it is this one.
 */
export function overviewOnReturn(
  input: HookInput,
  at: PersonSession | null,
  { hostStart, limitMs = LIMIT_MS }: { hostStart?: number; limitMs?: number } = {},
): Overview | null {
  try {
    if (!at || catchUpMode() === "off") return null;
    const until = Date.now() + limitMs;
    const read = readReturn(input.cwd, {
      session: at.session,
      env: process.env,
      running: runningChecks,
      until,
      left: at.left === undefined ? undefined : Date.parse(at.left),
      stops: [bootedAt(), ...(hostStart === undefined ? [] : [hostStart])],
    });
    if (!read.ok || !read.value?.away) return null;
    const overview = overviewOf(read.value, read.value.away);
    if (Date.now() > until || !claim(at.store, read.value.away.from)) return null;
    // Said twice on one screen it is noise: beside the band one line stays in the conversation.
    return input.host === "claude_code" && handToBand(at.session, read.value, overview.text)
      ? { ...overview, text: overview.folded.split("\n", 1)[0] }
      : overview;
  } catch {
    return null;
  }
}
