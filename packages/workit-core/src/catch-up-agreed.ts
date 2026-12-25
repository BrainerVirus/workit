// A message that has cards of **Agree** (docs/specs/catch-up-panel.md) settles
// their questions itself once it reaches the agent, like `--done` in the person's terminal: it is their own
// decision, whatever the agent answers. The app tells the cards of a plugin apart
// from the text of the message (`metadata.comments`), so a typed or pasted text
// that looks like one closes nothing. Every failure closes nothing.
import { agreedIn } from "./catch-up-tabs";
import { redactProse } from "./forge/redact";
import { isRecord } from "./hooks/hosts/fields";
import { personSession } from "./hooks/person-seen";
import type { HookInput } from "./hooks/protocol";
import { appendHookObserved, type StoredRow } from "./ledger";
import { askRows } from "./ledger-queries";
import { asksIn, reopenedRow, settledRow, shortId, type OpenAsk } from "./needs-you";

/** The cards that this plugin put into a message. */
const cardsIn = (metadata: unknown): { title: string; comment: string }[] =>
  (isRecord(metadata) && Array.isArray(metadata.comments) ? metadata.comments : [])
    .filter(isRecord)
    .flatMap(({ type, origin, title, comment }) =>
      type === "note" &&
      origin === "workit" &&
      typeof title === "string" &&
      typeof comment === "string"
        ? [{ title, comment }]
        : [],
    );

const write = (
  input: HookInput,
  { session, store }: { session: string; store: string },
  row: { type: string } & Record<string, unknown>,
) =>
  appendHookObserved(
    input.cwd,
    { ...row, actor: { host: input.host, session, agentId: null } },
    { store: { root: store, shared: true } },
  );

/** What the cards in `metadata` of a message say yes to, as long as the panel would still say it so. */
const agreedNow = (input: HookInput, metadata: unknown): OpenAsk[] => {
  const cards = cardsIn(metadata);
  const rows = cards.length ? askRows(input.cwd) : null;
  if (!rows?.ok) return [];
  const { open, expired } = asksIn(rows.value);
  const found = cards.flatMap(({ title, comment }) => {
    const ids = new Set([...comment.matchAll(/\[([0-9a-f]{6})\]$/gmu)].map(([, id]) => id));
    const isNamed = (ask: OpenAsk): boolean => ids.has(shortId(ask));
    const waiting = [...open, ...expired.filter(isNamed)];
    const session = waiting.find(isNamed)?.session;
    const own = waiting.flatMap((ask) =>
      ask.session === session
        ? [
            {
              ...ask,
              // As the panel has them.
              text: redactProse(ask.text),
              ...(ask.recommend ? { recommend: redactProse(ask.recommend) } : {}),
            },
          ]
        : [],
    );
    return agreedIn(title, comment, own);
  });
  return [...new Map(found.map((ask) => [ask.item, ask])).values()];
};

/** The items that a message is about to settle: nothing tells the agent or the person of them any more. */
export const aboutToClose = (input: HookInput, metadata: unknown): string[] => {
  try {
    return personSession(input) ? agreedNow(input, metadata).map(({ item }) => item) : [];
  } catch {
    return [];
  }
};

/** The message `message` reached the agent: what its cards say yes to is settled. */
export function closeAgreed(input: HookInput, metadata: unknown, message: string): void {
  try {
    const at = cardsIn(metadata).length ? personSession(input) : null;
    if (!at) return;
    for (const ask of agreedNow(input, metadata))
      write(input, at, { ...settledRow(ask, "done"), message });
  } catch {
    // The agent still reads the card, and may settle it.
  }
}

/** The person took back the messages `ids`, or some that nobody can name: what their cards closed waits again. */
export function reopenAgreed(input: HookInput, ids: readonly string[]): void {
  try {
    const at = personSession(input);
    const read = at && askRows(input.cwd);
    if (!at || !read?.ok) return;
    const rows = read.value;
    const isUndone = ({ type, message, actor }: StoredRow): boolean =>
      type === "needs.settled" &&
      typeof message === "string" &&
      (ids.length ? ids.includes(message) : actor.session === at.session);
    const open = new Set(asksIn(rows).open.map(({ item }) => item));
    for (const [nth, row] of rows.entries()) {
      if (!isUndone(row) || open.has(String(row.item))) continue;
      const before = asksIn(rows.slice(0, nth));
      const ask = [...before.open, ...before.expired].find(({ item }) => item === row.item);
      // Something else settled it since.
      const isOver = rows.slice(nth + 1).some((each) => each.item === row.item && !isUndone(each));
      if (!ask || isOver) continue;
      open.add(ask.item);
      write(input, at, reopenedRow(ask));
    }
  } catch {
    // `workit catch-up --reopen <id>` still opens one.
  }
}
