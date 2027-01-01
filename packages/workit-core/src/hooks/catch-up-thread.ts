// The catch-up as a card in a thread of T3 Code (docs/specs/catch-up.md#the-card-in-t3-code). That app
// draws the page of a tool, so the hook leaves here what the card shows and asks the agent for one call
// of that tool. It counts as told only when the page fetched it (catch-up-thread-page.ts); until then it
// is owed, and the next message brings the notice as everywhere else.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CatchUp } from "../catch-up";
import type { CatchUpCard } from "../catch-up-card";
import { configuredLocale, timeOf, wordsFor } from "../catch-up-words";
import { stateDir } from "../core/workit-paths.mjs";
import type { PersonHere } from "./person-seen";
import type { HookInput } from "./protocol";

/** The tool that draws the card, in the server of each plugin (packages/workit-mcp/src/card). */
export const CARD_TOOL = "workit_card";
/** Its name for the agent, where the plugin's server is called `workit`. */
const CALLED: Partial<Record<HookInput["host"], string>> = {
  claude_code: `mcp__plugin_workit_workit__${CARD_TOOL}`,
  codex_cli: `mcp__workit__${CARD_TOOL}`,
};

/** A thread of T3 Code in Claude Code or Codex: each has its own mark. */
export const inThread = (host: HookInput["host"], env: NodeJS.ProcessEnv): boolean =>
  host === "claude_code"
    ? env.CLAUDE_CODE_ENTRYPOINT === "t3-code"
    : host === "codex_cli" && env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE === "T3 Code";
/** The name under which it shows once, and whether it is the whole absence. */
export type CardOwed = { name: string; isWhole: boolean };
type CatchUpWords = ReturnType<typeof wordsFor>["card"];
export type ThreadCard = {
  id: string;
  card: CatchUpCard;
  /** What the page says itself, in the person's language. */
  words: CatchUpWords;
  /** The item of each question of the card, in its order. */
  items: string[];
  session: string;
  host: HookInput["host"];
  cwd: string;
  /** What to settle when the page has it, or that the person asked for it; not there once it was told. */
  owed?: (CardOwed & { at: PersonHere }) | "asked";
};

/** An old card draws itself from its page, so this is only for the newest one of each session. */
const KEEP_MS = 14 * 86_400_000;
const ID = /^([0-9a-f]{32})-[0-9a-f]{8}$/u;
const folder = (): string => path.join(stateDir(process.env), "thread-cards");
const keyOf = (host: string, session: string): string =>
  createHash("sha256").update(`${host}\0${session}`).digest("hex").slice(0, 32);

const read = (key: string): ThreadCard | null => {
  try {
    return JSON.parse(fs.readFileSync(path.join(folder(), `${key}.json`), "utf8")) as ThreadCard;
  } catch {
    return null;
  }
};
/** The newest card of the session. */
export const cardFor = (host: string, session: string): ThreadCard | null =>
  session ? read(keyOf(host, session)) : null;
/** The card that a page names, while it is the newest of its session. */
export const cardById = (id: string): ThreadCard | null => {
  const key = ID.exec(id)?.[1];
  const card = key ? read(key) : null;
  return card?.id === id ? card : null;
};

/**
 * Both hosts tell only the server of the tool whether the app draws pages, and not the hook (tried in
 * the app on 2026-12-31). So the server leaves this mark each time that it offers the tool.
 */
const drawsMark = (host: HookInput["host"]): string => path.join(folder(), `${host}.draws`);
export const noteDraws = (host: HookInput["host"]): void => {
  try {
    fs.mkdirSync(folder(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(drawsMark(host), "", { mode: 0o600 });
  } catch {
    // The notice comes, as in an app that draws nothing.
  }
};

/** In one step, only for the person: it has the words of their questions. */
export const keepCard = (
  card: Omit<ThreadCard, "id" | "words"> & Partial<ThreadCard>,
): ThreadCard => {
  const key = keyOf(card.host, card.session);
  const kept = {
    ...card,
    id: card.id ?? `${key}-${randomUUID().slice(0, 8)}`,
    words: card.words ?? wordsFor(configuredLocale()).card,
  };
  const dir = folder();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const each of fs.readdirSync(dir)) {
    const file = path.join(dir, each);
    const age = Date.now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
    if (age > KEEP_MS) fs.rmSync(file, { force: true });
  }
  const temp = path.join(dir, `${key}.${randomUUID()}.tmp`);
  fs.writeFileSync(temp, JSON.stringify(kept), { mode: 0o600 });
  fs.renameSync(temp, path.join(dir, `${key}.json`));
  return kept;
};

/** What was asked for is the same absence, and the person came back to it at the same moment. */
const isSame = (card: ThreadCard | null, at: PersonHere, owed: CardOwed): boolean =>
  typeof card?.owed === "object" && card.owed.name === owed.name && card.owed.at.came === at.came;

/**
 * The line that asks the agent for the card, once for each thing that is owed; null where the notice
 * comes: another app, one that draws no pages, no moment from which it is owed, or a card that no page
 * fetched. The words are
 * those with which a small model called the tool first on 12 of 12 messages: change them only with a
 * new measurement.
 */
export const askForCard = (
  input: HookInput,
  at: PersonHere,
  overview: {
    state: CatchUp | null;
    card?: () => { card: CatchUpCard; items: string[] };
    owed?: CardOwed;
  },
): string | null => {
  const { state, card: drawn, owed } = overview;
  const tool = CALLED[input.host];
  if (!tool || !inThread(input.host, process.env) || !fs.existsSync(drawsMark(input.host)))
    return null;
  if (!state || !drawn || !owed || at.came === undefined) return null;
  try {
    if (isSame(cardFor(input.host, at.session), at, owed)) return null;
    const { card, items } = drawn();
    keepCard({
      card,
      items,
      session: at.session,
      host: input.host,
      cwd: input.cwd,
      owed: { ...owed, at },
    });
  } catch {
    return null;
  }
  const { away } = state;
  const gone = away
    ? ` after ${timeOf(Date.parse(away.to) - Date.parse(away.from), wordsFor("en"))}`
    : "";
  return `Workit: the user is back${gone} and has not seen what happened. Your first action this turn, before any other tool call or text, is one call to ${tool}. It draws the catch-up card on their screen, so do not repeat or summarize what it returns. Then do what their message asks, as usual. Call it only this once in the session.`;
};

/**
 * The comments that the card sent: lines of a quote with the question, an empty line, the words. The
 * same form as of OpenCode Desktop, and returned as that app's metadata, so the same code reads both
 * (needs-you.ts). Null elsewhere, and for a message without a quote.
 */
export const commentsIn = (input: HookInput, prompt: string) => {
  if (!inThread(input.host, process.env)) return null;
  const comments: { type: "quote"; text: string; comment: string }[] = [];
  const body: string[] = [];
  let isQuote = false;
  for (const line of prompt.split("\n")) {
    const last = comments.at(-1);
    const quote = /^> ?(.*)$/u.exec(line)?.[1];
    if (quote === undefined) {
      if (last) last.comment += `${line}\n`;
      else body.push(line);
    } else if (last && isQuote) last.text += `\n${quote}`;
    else comments.push({ type: "quote", text: quote, comment: "" });
    isQuote = quote !== undefined;
  }
  return comments.length ? { comments, displayText: body.join("\n") } : null;
};
