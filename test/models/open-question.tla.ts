// One question of an agent, from asked to gone, by the real rules: every step
// below appends the rows that the hooks append and asks needs-rules.ts what they
// mean. There is no `await` and no second process: the order of the rows is the
// whole protocol, and the fault was a rule (#1510).
//
// Not modelled: merge and release facts, the question tool, what the person does
// themselves, an undo, and a note that did not arrive (`forgetNote`).
import {
  asksIn,
  leftOut,
  settledItems,
  settledRow,
  stillOut,
} from "../../packages/workit-core/src/needs-rules.ts";

// "nobody": a list that lacks the question closes it, as before #1510.
const HEARS = "the agent" as "the agent" | "nobody";

const AT = "2026-01-01T00:00:00.000Z";
const actor = { host: "claude_code", session: "s" };
const ASKED = {
  type: "needs.asked",
  at: AT,
  actor,
  item: "a1b2c3",
  text: "Which license?",
  via: "list",
  by: "list",
};
const SEEN = { type: "person.seen", at: AT, actor };
/** Enough for: asked, read, left out, and once more. */
const MOST = 5;

let rows: any[] = [];
/** The ids of what fell out, which the hook keeps beside the session. */
let owed: string[] = [];
let heard = false;
let answered = false;
let settled = false;

/** Code: `keep` `rowsFor` */
export const agentListsIt = () => {
  if (rows.length >= MOST || asksIn(rows, 0).open.length > 0) return;
  rows.push(ASKED);
  heard = false;
};

/** About anything, or the answer in free text: Workit cannot tell. Code: `track` */
export const personWrites = (answers: boolean) => {
  if (rows.length === 0 || rows.length >= MOST) return;
  rows.push(SEEN);
  if (answers) answered = true;
};

/** Code: `keep` `leftOut` `settledRow` */
export const agentListsOthers = () => {
  if (rows.length >= MOST) return;
  for (const ask of leftOut(rows, "s", new Set<string>())) {
    rows.push({ ...settledRow(ask, "left"), at: AT, actor });
    if (HEARS === "the agent") owed.push(ask.item);
  }
};

/** The note of the next message. Code: `openAsksNote` `stillOut` */
export const agentHears = () => {
  if (stillOut(asksIn(rows, 0), owed).length === 0) return;
  owed = [];
  heard = true;
};

/** Its `Settled:` line. Code: `settledItems` `settledRow` */
export const agentSettles = () => {
  if (rows.length >= MOST) return;
  for (const ask of settledItems(rows, "s", ["a1b2c3"])) {
    rows.push({ ...settledRow(ask, "said"), at: AT, actor });
    settled = true;
  }
};

/** Open, answered, settled in words that stay to be seen, or the agent heard that it is out. */
export const noQuestionLeavesInSilence = () =>
  rows.length === 0 ||
  answered ||
  settled ||
  heard ||
  asksIn(rows, 0).open.length > 0 ||
  stillOut(asksIn(rows, 0), owed).length > 0;
