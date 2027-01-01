// What the server of the card in T3 Code asks (packages/workit-mcp/src/card): the card that the hook
// left for this session, and the page's word that it has it, which is what counts as told.
import { runningChecks } from "../catch-up-checks";
import { asksIn, leftToSee } from "../needs-you";
import { sessionAskRows } from "../ledger-queries";
import { catchUpNow, settleAsked, settleTold } from "./catch-up-show";
import {
  cardById,
  cardFor,
  isCardId,
  keepCard,
  putKept,
  readKept,
  type ThreadCard,
} from "./catch-up-thread";
import type { HookInput } from "./protocol";

const inputOf = ({
  host,
  session,
  cwd,
}: Pick<ThreadCard, "host" | "session" | "cwd">): HookInput => ({
  host,
  cwd,
  session: { id: session, agentId: null, agentType: null, parentId: null },
  permissionMode: null,
  transcriptPath: null,
  event: { kind: "context.turn" },
});

/**
 * The card that the tool shows: the one that the hook asked for. Without one the person wants to see it
 * again, so it is read as of now. Null when there is nothing to read.
 */
export const cardToShow = (
  host: ThreadCard["host"],
  session: string,
  cwd: string | null,
): ThreadCard | null => {
  const last = cardFor(host, session);
  if (last?.owed && last.owed !== "asked") return last;
  const at = cwd ?? last?.cwd;
  if (!at || !session) return last;
  const input = inputOf({ host, session, cwd: at });
  const now = catchUpNow(input, runningChecks);
  if (!now?.card) return last;
  const { card, items } = now.card();
  return keepCard({ card, items, session, host, cwd: at, owed: "asked" });
};

/** What the person wrote on a question of a card, by its item: sent, or not yet. */
export type Said = Record<string, { draft: string } | { sent: string }>;
/** One file for each card, also for one that is not the newest any more. */
const saidOf = (id: string) => `${id}.said`;
const readSaid = (id: string) =>
  isCardId(id) ? (readKept(saidOf(id)) as { items: string[]; said: Said } | null) : null;
/** So much of one comment; the box of the page takes no more either. */
const SAID_MAX = 10_000;

/**
 * The page gives what stands in its boxes, since the app keeps nothing for it and loads it anew each
 * time that the thread is opened. Only on the questions of a card that a page had. It answers nothing:
 * nothing reads it but that page. Whether it was kept.
 */
export const keepSaid = (id: string, given: unknown): boolean => {
  const kept = readSaid(id);
  if (!kept || typeof given !== "object" || given === null) return false;
  const words = given as Record<string, { draft?: unknown; sent?: unknown } | null>;
  for (const item of kept.items) {
    const { draft, sent } = words[item] ?? {};
    const old = kept.said[item];
    if (typeof sent === "string") kept.said[item] = { sent: sent.slice(0, SAID_MAX) };
    // A draft of another window takes nothing back that was sent.
    else if (typeof draft === "string" && !(old && "sent" in old)) {
      if (draft) kept.said[item] = { draft: draft.slice(0, SAID_MAX) };
      else delete kept.said[item];
    }
  }
  putKept(saidOf(id), kept);
  return true;
};

type Fetched = { card?: ThreadCard; over?: string[]; said: Said };
/** The page has the card `id` on the screen. Which of `items` are settled by now; only what they wrote for an older card. */
export const cardFetched = (id: string): Fetched => {
  const kept = readSaid(id);
  const said = kept?.said ?? {};
  const found = cardById(id);
  if (!found) return { said };
  if (!kept) putKept(saidOf(id), { items: found.items, said });
  const input = inputOf(found);
  const { owed, ...card } = found;
  // Each time that the thread is opened the page asks again: only the first time tells something.
  if (owed === "asked") settleAsked(input);
  else if (owed) settleTold(input, owed.at, owed);
  if (owed) keepCard(card);
  const read = sessionAskRows(found.cwd, found.session);
  if (!read.ok) return { card, said };
  const { open, left } = asksIn(read.value);
  const waits = new Set([...open, ...leftToSee({ left })].map(({ item }) => item));
  const own = new Set(read.value.map((row) => row.item));
  return { card, said, over: found.items.filter((item) => own.has(item) && !waits.has(item)) };
};
