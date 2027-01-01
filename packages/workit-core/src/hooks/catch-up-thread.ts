// The catch-up as a card in a thread of T3 Code (docs/specs/catch-up.md#the-card-in-t3-code). That app
// draws the page of a tool, so the hook leaves here what the card shows and asks the agent for one call
// of that tool. It counts as told only when the page fetched it (catch-up-thread-page.ts); until then it
// is owed, and the next message brings the notice as everywhere else.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CatchUp } from "../catch-up";
import { noPictures, type CatchUpCard } from "../catch-up-card";
import { configuredLocale, timeOf, wordsFor } from "../catch-up-words";
import { stateDir } from "../core/workit-paths.mjs";
import { RECOMMEND_MAX, TEXT_MAX, cut, type Listed } from "./needs-you";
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
  /** When the agent was asked for it (epoch ms). */
  askedAt?: number;
};

/**
 * An old card draws itself from its page, so this is only for the newest one of each session.
 * `workit gc` removes what nobody wrote for 14 days (core/markers.ts).
 */
const ID = /^([0-9a-f]{32})-[0-9a-f]{8}$/u;
const folder = (): string => path.join(stateDir(process.env), "thread-cards");
export const keyOf = (host: string, session: string): string =>
  createHash("sha256").update(`${host}\0${session}`).digest("hex").slice(0, 32);

export const isCardId = (id: string): boolean => ID.test(id);
/** One of the files there; null when it is not there or broken. */
export const readKept = (name: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(path.join(folder(), name), "utf8"));
  } catch {
    return null;
  }
};
const read = (key: string) => readKept(`${key}.json`) as ThreadCard | null;
/** The newest card of the session. */
export const cardFor = (host: string, session: string): ThreadCard | null =>
  session ? read(keyOf(host, session)) : null;
/** The card that a page names, while it is the newest of its session. */
export const cardById = (id: string): ThreadCard | null => {
  const key = ID.exec(id)?.[1];
  const card = key ? read(key) : null;
  return card?.id === id ? card : null;
};

export const dropKept = (name: string): void =>
  fs.rmSync(path.join(folder(), name), { force: true });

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
export const putKept = (name: string, value: unknown): void => {
  const dir = folder();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, `${name}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(temp, path.join(dir, name));
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
};

export const keepCard = (
  card: Omit<ThreadCard, "id" | "words"> & Partial<ThreadCard>,
): ThreadCard => {
  const key = keyOf(card.host, card.session);
  const kept = {
    ...card,
    card: withWhole(card, wholeOf(keyOf(card.host, card.session))),
    id: card.id ?? `${key}-${randomUUID().slice(0, 8)}`,
    words: card.words ?? wordsFor(configuredLocale()).card,
  };
  putKept(`${key}.json`, kept);
  return kept;
};

/** What the ledger cuts of a question, whole, by its item: two may begin with the same 300 letters. */
type Whole = Record<string, { text: string; recommend: string }>;
/** So many of them; a list has a few. */
const WHOLE_MOST = 40;
const wholeOf = (key: string): Whole => (readKept(`${key}.whole`) as Whole | null) ?? {};
/** The ledger and every other screen have the first 300 letters of a question; who answers it on the card reads all. */
export const keepWhole = ({ host, session }: HookInput, asks: readonly Listed[]): void => {
  if (!session.id || !inThread(host, process.env)) return;
  const long = asks.filter(
    ({ text, recommend = "" }) =>
      cut(text, TEXT_MAX) !== text || cut(recommend, RECOMMEND_MAX) !== recommend,
  );
  if (!long.length) return;
  const key = keyOf(host, session.id);
  const now = long.map(({ item, text, recommend = "" }) => [item, { text, recommend }]);
  try {
    const all = Object.entries({ ...wholeOf(key), ...Object.fromEntries(now) });
    putKept(`${key}.whole`, Object.fromEntries(all.slice(-WHOLE_MOST)));
  } catch {
    // The card shows what the ledger has.
  }
};
/** Also in what a comment quotes, so that the agent reads which one it was. */
const withWhole = (
  { card, items }: Pick<ThreadCard, "card" | "items">,
  whole: Whole,
): CatchUpCard => ({
  ...card,
  asks: card.asks.map((ask, at) => {
    const { text, recommend } = whole[items[at]] ?? { text: "", recommend: "" };
    const pairs = [
      [cut(text, TEXT_MAX), text],
      [cut(recommend, RECOMMEND_MAX), recommend],
    ].filter(([short, all]) => short !== all);
    /** One that has other words by now keeps those. */
    const filled = (words: string, change = (each: string) => each): string =>
      pairs.reduce((rest, [short, all]) => rest.replace(change(short), () => change(all)), words);
    return {
      text: filled(ask.text, noPictures),
      advice: filled(ask.advice, noPictures),
      quote: filled(ask.quote),
    };
  }),
});

/** The message has a comment on a question of the session's newest card. */
const isOnCard = (input: HookInput): boolean =>
  input.event.kind === "context.turn" &&
  commentsIn(input, input.event.prompt ?? "")?.comments.some(({ item }) => item) === true;

/** They answer the card that was asked for, so they had it before them, also when its page could not say so. */
export const answersCard = (input: HookInput, at: PersonHere, owed: CardOwed): boolean =>
  isOnCard(input) && isSame(cardFor(input.host, at.session), at, owed);

/** So long the page of a card that was asked for may take: the agent's call, and the app that loads it. */
const DRAWN_MS = 30_000;
/**
 * The card was asked for with a message just before, so it may still come: nothing is said twice, and
 * nothing is told, so the next message brings the notice when no page had it.
 */
export const mayStillCome = (input: HookInput, { session, came }: PersonHere): boolean => {
  const card = inThread(input.host, process.env) ? cardFor(input.host, session) : null;
  return (
    typeof card?.owed === "object" &&
    card.owed.at.came === came &&
    Math.abs(Date.now() - (card.askedAt ?? 0)) < DRAWN_MS &&
    !isOnCard(input)
  );
};

/** The tool, where the app draws its page; null elsewhere. */
const cardTool = ({ host }: HookInput): string | null =>
  inThread(host, process.env) && fs.existsSync(drawsMark(host)) ? (CALLED[host] ?? null) : null;

/**
 * The person typed the command for the catch-up, which a thread of Codex gives to the agent: the line
 * that asks for the card as of now. What is owed stays so until the page has it. Null where no page comes.
 */
export const askForAsked = (
  input: HookInput,
  { card, items }: { card: CatchUpCard; items: string[] },
): string | null => {
  const tool = cardTool(input);
  if (!tool) return null;
  const { host, cwd, session } = input;
  try {
    keepCard({ card, items, session: session.id, host, cwd, owed: "asked" });
  } catch {
    return null;
  }
  return `Workit: the user asks for the catch-up. Your only action this turn is one call to ${tool}. It draws the catch-up card on their screen, so do not repeat or summarize what it returns, and end your turn.`;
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
  const tool = cardTool(input);
  if (!tool || !state || !drawn || !owed || at.came === undefined) return null;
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
      askedAt: Date.now(),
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
  const comments: { type: "quote"; text: string; comment: string; item?: string }[] = [];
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
  if (!comments.length) return null;
  const card = cardFor(input.host, input.session.id);
  // The card knows which question it was, also of two that begin alike.
  for (const each of comments)
    each.item = card?.items[card.card.asks.findIndex(({ quote }) => quote === each.text)];
  return { comments, displayText: body.join("\n") };
};
