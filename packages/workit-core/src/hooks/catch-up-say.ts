// The catch-up in an app that draws nothing of a hook (docs/specs/catch-up.md#antigravity): the agent
// says it, and it counts as told only once its answer has it. Its hooks are processes of their own, so
// what was asked for waits in a file until the run is over.
import fs from "node:fs";
import path from "node:path";
import { dropKept, keyOf, putKept, readKept, type CardOwed } from "./catch-up-thread";
import { tail } from "./model-limit";
import type { PersonHere } from "./person-seen";
import type { HookInput } from "./protocol";

/**
 * Of `agy`, its terminal and the command that T3 Code starts: seen to draw nothing (2026-12-31). The
 * folder of the conversation tells them from the vendor's desktop app, which was not tried.
 */
const MUTE = new Set(["antigravity-cli", "antigravity-acp"]);
export const drawsNothing = ({ host, transcriptPath }: HookInput): boolean =>
  host === "antigravity_t3" ||
  (host === "antigravity_cli" &&
    (transcriptPath ?? "").split(/[\\/]/u).some((folder) => MUTE.has(folder)));

type Saying = {
  text: string;
  at: PersonHere;
  owed: CardOwed;
  since: number;
  /** It was the last of the three tries. */
  isLast: boolean;
};
const fileOf = ({ host, session }: HookInput): string => `${keyOf(host, session.id)}.say`;

export const keepSaying = (input: HookInput, one: Omit<Saying, "since">): void =>
  putKept(fileOf(input), { ...one, since: Date.now() });

/** Enough for the answers of a long run. */
const ANSWER_BYTES = 4 * 1024 * 1024;
/** What the agent wrote since `since`; the times there have whole seconds. */
const answersSince = (transcript: string, since: number): string =>
  tail(transcript, fs.statSync(transcript).size, ANSWER_BYTES)
    .split("\n")
    .flatMap((line) => {
      try {
        const { type, created_at, content } = JSON.parse(line) as Record<string, unknown>;
        const isSince = Date.parse(String(created_at)) >= Math.floor(since / 1000) * 1000;
        return type === "PLANNER_RESPONSE" && isSince && typeof content === "string"
          ? [content]
          : [];
      } catch {
        // The first line of the tail may be cut.
        return [];
      }
    })
    .join("\n");

const bare = (text: string): string => text.toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, "");
/** Whether each line is there, however the agent set it. */
const isSaid = (text: string, spoken: string): boolean => {
  const all = bare(spoken);
  return text.split("\n").every((line) => all.includes(bare(line)));
};

/** What the agent was asked to say the last time, and did not (`takeSaid` goes first), once. */
export const takeUnsaid = (input: HookInput): Saying | null => {
  const one = readKept(fileOf(input)) as Saying | null;
  if (!one?.isLast) return null;
  dropKept(fileOf(input));
  return one;
};

/** What the agent was asked to say and has said by now, once. Never throws. */
export const takeSaid = (input: HookInput): Saying | null => {
  try {
    const one = readKept(fileOf(input)) as Saying | null;
    const { transcriptPath } = input;
    if (!one || !transcriptPath || !path.isAbsolute(transcriptPath)) return null;
    if (!isSaid(one.text, answersSince(transcriptPath, one.since))) return null;
    dropKept(fileOf(input));
    return one;
  } catch {
    return null;
  }
};
