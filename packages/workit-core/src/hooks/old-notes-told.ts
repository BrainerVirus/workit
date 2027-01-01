// That packed notes are deleted in a week has to reach the person, not only the
// model (core/old-notes-expire.ts). The cleanup leaves the line in a file of its
// own, and it stays there until it was on their screen: with a message they typed,
// where the host draws a hook's line; where it draws none the agent says it, and
// it counts once its answer has it (catch-up-say.ts). Only then the week begins.
import fs from "node:fs";
import path from "node:path";
import { writeWhole } from "../core/claim";
import { stateDir } from "../core/workit-paths.mjs";
import { drawsNothing, isSaid, writtenSince } from "./catch-up-say";
import { dropKept, inThread, keyOf, putKept, readKept } from "./catch-up-thread";
import { typedByPerson } from "./person-seen";
import type { HookInput } from "./protocol";

const at = (name: string, env = process.env): string => path.join(stateDir(env), "gc", name);
/** When it was left, and the line. */
const LINE = "old-notes-notice.txt";
/** When the person saw a notice, and which one. */
const TOLD = "told.stamp";

const textIn = (name: string, env = process.env): string => {
  try {
    return fs.readFileSync(at(name, env), "utf8");
  } catch {
    return "";
  }
};
const noteTold = (text: string): void => fs.writeFileSync(at(TOLD), text);

/** What waits for the person's screen; empty when nothing does. */
export const oldNotesLine = (env = process.env): string => {
  const left = textIn(LINE, env);
  return textIn(TOLD, env).endsWith(left) ? "" : left.slice(left.indexOf("\n") + 1);
};

/** Leave `line` for the person, for any that was there; whether it is there now. */
export const leaveOldNotesLine = (line: string, env = process.env): boolean => {
  try {
    fs.mkdirSync(path.dirname(at(LINE, env)), { recursive: true });
    if (oldNotesLine(env) !== line) writeWhole(at(LINE, env), `${Date.now()}\n${line}`);
  } catch {
    // A full disk: it is said the next time.
  }
  return oldNotesLine(env) === line;
};

/** When the person last saw such a line; null when never, while one waits, and for a time that is still to come. */
export const oldNotesToldAt = (env = process.env, now = Date.now()): number | null => {
  // The stamp of a clock that was ahead would count for the line that waits once that time has come.
  if (oldNotesLine(env)) return null;
  const told = Number.parseInt(textIn(TOLD, env), 10);
  return told > 0 && told <= now ? told : null;
};

/** `line` is on their screen; what takes that back. A newer one that came meanwhile still waits. */
export const toldOldNotes = (line: string): (() => void) => {
  const before = textIn(TOLD);
  if (oldNotesLine() === line) noteTold(`${Date.now()}\n${textIn(LINE)}`);
  return () => noteTold(before);
};

/** What waits for the person who typed `prompt`; empty for a program, a helper or another agent. */
export const oldNotesFor = (input: HookInput, prompt: string): string => {
  const line = oldNotesLine();
  return line && typedByPerson(input, prompt) ? line : "";
};

/**
 * Where nobody saw a hook's line on the screen yet, it waits for another window:
 * a thread of T3 Code, and Claude Code and Codex in an app or an editor (each
 * names itself in that variable). In both terminals it was seen (docs/specs/catch-up.md).
 */
const isUnseen = (host: HookInput["host"]): boolean =>
  inThread(host, process.env) ||
  host === "codex_desktop" ||
  (host === "claude_code" && (process.env.CLAUDE_CODE_ENTRYPOINT || "cli") !== "cli") ||
  (host === "codex_cli" && Boolean(process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE));

const ASK_AGAIN_MS = 24 * 60 * 60 * 1000;
type Asked = { line: string; since: number };
const keptAs = ({ host, session }: HookInput): string => `${keyOf(host, session.id)}.old`;

/** At the end of a run, and before the next one: what the agent said by now is told. Gives what it still owes. Never throws. */
export const settleOldNotes = (input: HookInput): Asked | null => {
  try {
    const asked = readKept(keptAs(input)) as Asked | null;
    if (
      !asked ||
      !isSaid(asked.line, writtenSince(input, asked.since, "PLANNER_RESPONSE").join("\n"))
    )
      return asked;
    dropKept(keptAs(input));
    toldOldNotes(asked.line);
  } catch {
    // It waits.
  }
  return null;
};

/** At a message that the person typed: the line for their screen, or what the agent has to hear. Never throws. */
export const showOldNotes = (
  input: HookInput,
  prompt: string,
): { shown?: string; note?: string } => {
  try {
    const since = drawsNothing(input) ? (settleOldNotes(input)?.since ?? 0) : null;
    const line = oldNotesFor(input, prompt);
    if (!line || isUnseen(input.host)) return {};
    if (since === null) {
      toldOldNotes(line);
      return { shown: line };
    }
    if (Date.now() - since < ASK_AGAIN_MS) return {};
    putKept(keptAs(input), { line, since: Date.now() } satisfies Asked);
    return {
      note: `Workit: the user's app shows them nothing of Workit, so put this into your answer word for word:\n${line}`,
    };
  } catch {
    return {};
  }
};
