// One question of an agent, from asked to gone, by the real rules: every step
// below appends the rows that the hooks append and asks needs-rules.ts what they
// mean. There is no `await` and no second process: the order of the rows is the
// whole protocol, and the fault was a rule (#1510).
//
// Not modelled: merge and release facts, the question tool, what the person does
// themselves, `--done`, an undo, and a note that did not arrive (`forgetNote`).
import {
  asksIn,
  leftOut,
  leftToSee,
  outKey,
  settledItems,
  settledRow,
  stillOut,
} from "../../packages/workit-core/src/needs-rules.ts";

// Ways in which a question was lost, each a constant that puts it back: A, a list
// that lacks it, also when nobody writes in that session again; B, six messages
// about other things; C, a `Settled:` line that nobody can look at; D, the file
// beside the ledger is gone before the agent heard.

// A. "nobody": what the list left out is in no view, whatever an agent will be told.
const SEES = "the person" as "the person" | "nobody";
// D. "what is owed": the file names what the agent has yet to hear. Now it names what it heard.
const FILE = "what it heard" as "what it heard" | "what is owed";
// B. "counted": its rows and those of the messages as the versions before wrote them, which needs-rules.ts still reads their way.
const MESSAGES = "ignored" as "ignored" | "counted";
// C. "nothing": the line leaves no trace that the person can see and undo.
const SETTLED = "stays to be seen" as "stays to be seen" | "nothing";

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
  once: MESSAGES === "counted",
};
const SEEN = { type: "person.seen", at: AT, actor, keeps: MESSAGES === "ignored" };
/** Trace B is the longest: asked, and six messages. A takes two rows, C three. */
const MOST = 7;

let rows: any[] = [];
/** The file beside the ledger: what fell out and the agent was told of, or with D what it is owed. */
let file: string[] = [];
let heard = false;

/** What the agent's next note would tell. Code: `openAsksNote` `stillOut` */
const owed = () => {
  const asks = asksIn(rows, 0);
  return FILE === "what is owed"
    ? leftToSee(asks).filter((ask) => file.includes(outKey(ask)))
    : stillOut(asks, file);
};

/** Code: `keep` `rowsFor` */
export const agentListsIt = () => {
  if (rows.length >= MOST || asksIn(rows, 0).open.length > 0) return;
  rows.push(ASKED);
  heard = false;
  // Each time that it falls out is another one; here all rows have one time.
  file = [];
};

/** About anything, or the answer in free text: Workit cannot tell, so no rule may lean on it. Code: `track` */
export const personWrites = () => {
  if (rows.length === 0 || rows.length >= MOST) return;
  rows.push(SEEN);
};

/** Also after a helper's report, with no message of the person in between. Code: `keep` `leftOut` `settledRow` */
export const agentListsOthers = () => {
  if (rows.length >= MOST) return;
  for (const ask of leftOut(rows, "s", new Set<string>())) {
    const row = { ...settledRow(ask, "left"), at: AT, actor };
    rows.push(SEES === "nobody" ? { ...row, keeps: false } : row);
    if (FILE === "what is owed")
      for (const out of leftToSee(asksIn(rows, 0))) file.push(outKey(out));
  }
};

/** The note of the next message. Code: `openAsksNote` `stillOut` */
export const agentHears = () => {
  if (owed().length === 0) return;
  file = FILE === "what is owed" ? [] : owed().map(outKey);
  heard = true;
};

/** Cleaned after 30 days, cut short, or never written. Code: `readShown` */
export const fileIsLost = () => {
  file = [];
};

/** Its `Settled:` line. Code: `settledItems` `settledRow` */
export const agentSettles = () => {
  if (rows.length >= MOST) return;
  for (const ask of settledItems(rows, "s", ["a1b2c3"]))
    rows.push({
      ...settledRow(ask, SETTLED === "nothing" ? "done" : "said"),
      at: AT,
      actor,
    });
};

/** Open, left out in sight, or called settled in sight. That an agent will be told is not enough: nobody may write there again. */
export const thePersonCanSeeIt = () =>
  rows.length === 0 ||
  asksIn(rows, 0).open.length > 0 ||
  leftToSee(asksIn(rows, 0)).length > 0 ||
  asksIn(rows, 0).settled.length > 0;

/** Of what fell out it heard, or its next note says it. */
export const theAgentHearsOfIt = () =>
  heard || leftToSee(asksIn(rows, 0)).length === 0 || owed().length > 0;
