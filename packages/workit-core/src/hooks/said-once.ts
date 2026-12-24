// Which rule for **Needs you** a session knows (docs/specs/say-once.md). A
// session that starts now says an item once and Workit keeps it; one without
// the mark began under the rule before it, or where Workit keeps nothing: its
// lists repeat all that is open, and what they leave out counts as answered. The
// contract's text and the reader of the lists ask the same mark, so they agree.
import fs from "node:fs";
import path from "node:path";
import { personSession, type PersonSession } from "./person-seen";
import type { HookInput } from "./protocol";
import { sessionMarkerFile } from "./session-marker";

const markOf = (input: HookInput, { session, store }: PersonSession): string =>
  `${sessionMarkerFile(input, session, store)}.once`;

/** The session begins: it gets the rule of now, and keeps it. */
export function markSaidOnce(input: HookInput): void {
  try {
    const at = personSession(input);
    if (!at) return;
    const file = markOf(input, at);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
  } catch {
    // Without the mark the older rule holds, which loses nothing.
  }
}

/** Whether the session says an item only once. */
export const saidOnce = (input: HookInput): boolean => {
  try {
    const at = personSession(input);
    return at !== null && fs.existsSync(markOf(input, at));
  } catch {
    return false;
  }
};
