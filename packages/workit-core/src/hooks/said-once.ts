// Which rule for **Needs you** a session knows (docs/specs/say-once.md). A
// session that starts now says an item once and Workit keeps it; one without
// the mark began under the rule before it, or where Workit keeps nothing: its
// lists repeat all that is open, and what they leave out counts as answered.
// The contract's text and the reader of the lists ask the same mark. It lies in
// the state dir and not in a repository's store: a session may change its
// directory to another repository, and it still knows one rule. Only in a folder
// where Workit keeps nothing the older one holds meanwhile, and the agent is told so.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stateDir } from "../core/workit-paths.mjs";
import { atLead, personSession } from "./person-seen";
import type { HookInput } from "./protocol";

const markOf = ({ host, session }: HookInput): string =>
  path.join(
    stateDir(process.env),
    "said-once",
    createHash("sha256").update(`${host}\0${session.id}`).digest("hex").slice(0, 32),
  );

/** `workit gc` goes by the age of the file: a session at work keeps its mark. */
const FRESH_MS = 86_400_000;

/** The session begins: it gets the rule of now, and keeps it. */
export function markSaidOnce(input: HookInput): void {
  try {
    if (!personSession(input)) return;
    const file = markOf(input);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
  } catch {
    // Without the mark the older rule holds, which loses nothing.
  }
}

/** What the mark says (`NOTHING`: the agent was told that nothing is kept where it is), or null without one. */
const readMark = (input: HookInput): string | null => {
  try {
    return atLead(input) ? fs.readFileSync(markOf(input), "utf8") : null;
  } catch {
    return null;
  }
};
const NOTHING = "nothing";

const refresh = (file: string): void => {
  try {
    const now = new Date();
    if (now.getTime() - fs.statSync(file).mtimeMs > FRESH_MS) fs.utimesSync(file, now, now);
  } catch {
    // A state dir that nobody can write: the mark still says the rule.
  }
};

/** Whether the session says an item only once: it has the mark, and Workit keeps what it says here. */
export const saidOnce = (input: HookInput): boolean => {
  if (readMark(input) === null || !personSession(input)) return false;
  refresh(markOf(input));
  return true;
};

/**
 * For a session that knows the rule of now and changed its directory: one line
 * when it comes to where Workit keeps nothing, so that no item stands only once
 * in the chat, and one when it is back.
 */
export const ruleHere = (input: HookInput): string | null => {
  const mark = readMark(input);
  const kept = personSession(input) !== null;
  if (mark === null || kept === (mark !== NOTHING)) return null;
  try {
    fs.writeFileSync(markOf(input), kept ? "" : NOTHING);
  } catch {
    // Then it is said again at the next message.
  }
  return kept
    ? "Workit keeps what waits for the user here again: list once more what you asked elsewhere and is still open, then only what is new."
    : "Workit keeps nothing in this folder: here end each answer with all that still waits for the user, also from before, under **Needs you**.";
};
