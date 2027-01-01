// What the server of the card in T3 Code asks (packages/workit-mcp/src/card): the card that the hook
// left for this session, and the page's word that it has it, which is what counts as told.
import { runningChecks } from "../catch-up-checks";
import { asksIn, leftToSee } from "../needs-you";
import { sessionAskRows } from "../ledger-queries";
import { catchUpNow, settleAsked, settleTold } from "./catch-up-show";
import { cardById, cardFor, keepCard, type ThreadCard } from "./catch-up-thread";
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

/** The page has the card `id` on the screen. Which of `items` are settled by now; null for an older card. */
export const cardFetched = (id: string): { card: ThreadCard; over: string[] } | null => {
  const found = cardById(id);
  if (!found) return null;
  const input = inputOf(found);
  const { owed, ...card } = found;
  // Each time that the thread is opened the page asks again: only the first time tells something.
  if (owed === "asked") settleAsked(input);
  else if (owed) settleTold(input, owed.at, owed);
  if (owed) keepCard(card);
  const read = sessionAskRows(found.cwd, found.session);
  if (!read.ok) return { card, over: [] };
  const { open, left } = asksIn(read.value);
  const waits = new Set([...open, ...leftToSee({ left })].map(({ item }) => item));
  const own = new Set(read.value.map((row) => row.item));
  return { card, over: found.items.filter((item) => own.has(item) && !waits.has(item)) };
};
