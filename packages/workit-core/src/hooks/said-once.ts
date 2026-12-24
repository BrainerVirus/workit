// Which rule for **Needs you** a session knows (docs/specs/say-once.md). A
// session that starts now says an item once and Workit keeps it; one without
// the mark began under the rule before it, or where Workit keeps nothing: its
// lists repeat all that is open, and what they leave out counts as answered.
// The contract's text and the reader of the lists ask the same mark. It lies in
// the state dir and not in a repository's store: a session may change its
// directory to another repository, and it still knows one rule.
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

/** Whether the session says an item only once. */
export const saidOnce = (input: HookInput): boolean => {
  try {
    if (!atLead(input)) return false;
    const file = markOf(input);
    const mark = fs.statSync(file, { throwIfNoEntry: false });
    if (!mark) return false;
    const now = new Date();
    if (now.getTime() - mark.mtimeMs > FRESH_MS) fs.utimesSync(file, now, now);
    return true;
  } catch {
    return false;
  }
};
