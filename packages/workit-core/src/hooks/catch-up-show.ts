// The catch-up for the person's screen (docs/specs/catch-up.md). By itself: once, in at most
// eight lines, at the first message they type after four hours without them on this machine or
// on a new day, or after an absence they announced, and only when something came meanwhile. On
// demand (`catchUpNow`): all of it. No model turn: the host puts the text on the screen, and the
// model gets one line that says what stands there. `catchUp: "off"` in config.json turns off the
// one that comes by itself. The prompt waits for that one, so it has a time limit after which it
// shows nothing: hooks fail open.
import fs from "node:fs";
import path from "node:path";
import { handToBand } from "../catch-up-band";
import { runningChecks, type RunningReader } from "../catch-up-checks";
import { bootedAt, readCatchUp, readReturn, type CatchUp } from "../catch-up";
import { briefLines, headLine, personLines, returnLine } from "../catch-up-person";
import { configuredLocale, timeOf, wordsFor } from "../catch-up-words";
import { catchUpMode } from "../core/config";
import {
  isReturn,
  noteShown,
  personSession,
  recordPersonSeen,
  type PersonHere,
} from "./person-seen";
import type { HookInput } from "./protocol";

/** From the first look at the ledger to the finished text. */
const LIMIT_MS = 300;

/** The command of a host that shows the catch-up when the person asks for it. */
export const CATCH_UP_COMMAND = "workit-catch-up";

export type Overview = {
  /** The person's text. */
  text: string;
  /** The same behind a first line that says what matters most, for a host that folds the rest. */
  folded: string;
  /** What the model is told. */
  note: string;
};

/** Files of absences that are over; Workit 4 and 5.0 also wrote `<epoch ms>-<session>`. */
const SHOWN = /^catch-up-\d+(?:-[\w-]+)?\.shown$/u;

/** One absence shows once in a repository, whichever session, plugin instance or host the person comes back to. */
const claimAbsence = (store: string, from: string): boolean => {
  const hooks = path.join(store, "hooks");
  const own = `catch-up-${Date.parse(from)}.shown`;
  try {
    fs.closeSync(fs.openSync(path.join(hooks, own), "wx"));
  } catch {
    return false;
  }
  for (const name of fs.readdirSync(hooks))
    if (SHOWN.test(name) && name !== own) fs.rmSync(path.join(hooks, name), { force: true });
  return true;
};

const MORE = "if they ask what happened: workit catch-up --agent.";

const overviewOf = (
  state: CatchUp,
  { from, to }: NonNullable<CatchUp["away"]>,
  host: HookInput["host"],
): Overview => {
  const words = wordsFor(configuredLocale());
  const brief = briefLines(state, words);
  const lines = [headLine(state, words), ...brief];
  const time = timeOf(Date.parse(to) - Date.parse(from), wordsFor("en"));
  // The server of OpenCode cannot tell which of its apps shows the message.
  const seen =
    host === "opencode"
      ? "one line on it is on their screen, the rest folded under it in OpenCode Desktop"
      : `a summary of ${lines.length} lines is on their screen`;
  return {
    text: lines.join("\n"),
    folded: [returnLine(state, words), ...brief].join("\n"),
    note: `Workit: the user was away ${time}; ${seen}; ${MORE}`,
  };
};

/**
 * What the person sees now that they are back with a message (`recordPersonSeen`); null when there
 * is nothing to show. `hostStart`: when the process that runs the agents started (epoch ms), where
 * it is this one.
 */
export function overviewOnReturn(
  input: HookInput,
  at: PersonHere | null,
  { hostStart, limitMs = LIMIT_MS }: { hostStart?: number; limitMs?: number } = {},
): Overview | null {
  try {
    if (!at || catchUpMode() === "off") return null;
    const until = Date.now() + limitMs;
    const { session, store, left } = at;
    const read = readReturn(input.cwd, {
      session,
      env: process.env,
      running: runningChecks,
      until,
      left: left === undefined ? undefined : Date.parse(left),
      stops: [bootedAt(), ...(hostStart === undefined ? [] : [hostStart])],
    });
    const state = read.ok ? read.value : null;
    if (!state?.away) return null;
    const { from, to } = state.away;
    // Without a stamp nobody knew how long they were gone: the ledger does.
    if (left === undefined && !isReturn(Date.parse(from), Date.parse(to))) return null;
    const overview = overviewOf(state, state.away, input.host);
    if (Date.now() > until || !claimAbsence(store, from)) return null;
    noteShown(at);
    if (input.host !== "claude_code" || !handToBand(session, state, overview.text)) return overview;
    // Said twice on one screen it is noise: beside the band one line stays in the conversation.
    return {
      ...overview,
      text: overview.folded.split("\n", 1)[0],
      note: `Workit: the user was away ${timeOf(Date.parse(to) - Date.parse(from), wordsFor("en"))}; one line on it is on their screen, the rest in the band above their prompt; ${MORE}`,
    };
  } catch {
    return null;
  }
}

/**
 * The person asks for the catch-up with a command of the host: the text of `workit catch-up` in
 * this session, behind one line for a host that folds the rest. They are here now and saw it, so
 * it does not come by itself for the same absence. Null when it cannot be read.
 */
export const catchUpNow = (
  input: HookInput,
  running: RunningReader,
): Omit<Overview, "folded"> | null => {
  const read = readCatchUp(input.cwd, { session: input.session.id, env: process.env, running });
  if (!read.ok) return null;
  const words = wordsFor(configuredLocale());
  const text = personLines(read.value, words).map((line) => line.label + line.text);
  recordPersonSeen(input, `/${CATCH_UP_COMMAND}`);
  const at = personSession(input);
  if (at) noteShown(at);
  return {
    text: [returnLine({ ...read.value, away: null }, words), "", ...text].join("\n"),
    note: `Workit: the user ran /${CATCH_UP_COMMAND}. One line of the catch-up is on their screen, the rest folded under it in OpenCode Desktop; nothing to do now; ${MORE}`,
  };
};
