// A message that has cards of **Agree** (docs/specs/catch-up-panel.md) settles
// their questions itself, like `--done` in the person's terminal: it is their own
// decision, whatever the agent answers. The app tells the cards of a plugin apart
// from the text of the message (`metadata.comments`), so a typed or pasted text
// that looks like one closes nothing. Every failure closes nothing.
import { readAgreed } from "./catch-up-tabs";
import { plain } from "./catch-up-person";
import { redactProse } from "./forge/redact";
import { isRecord } from "./hooks/hosts/fields";
import { personSession } from "./hooks/person-seen";
import type { HookInput } from "./hooks/protocol";
import { appendHookObserved, type StoredRow } from "./ledger";
import { askRows } from "./ledger-queries";
import { asksIn, reopenedRow, settledRow, type OpenAsk } from "./needs-you";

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

/** Whether `shown` on a card is `text`, also where the panel had to cut it. */
const isShown = (shown: string, text = ""): boolean => {
  const whole = plain(redactProse(text), Number.POSITIVE_INFINITY);
  if (shown === whole) return true;
  const [start, ...parts] = shown.split("…").map((part) => part.trim());
  if (!parts.length || !start || !whole.startsWith(start)) return false;
  let at = start.length;
  return parts.every((part) => {
    const found = whole.indexOf(part, at);
    at = found + part.length;
    return found >= 0;
  });
};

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

/** Closes what the cards of the message `message` say yes to, as long as it is still asked in those words and with that advice. */
export function closeAgreed(input: HookInput, metadata: unknown, message: string): void {
  try {
    const cards = cardsIn(metadata).flatMap(
      ({ title, comment }) => readAgreed(title, comment) ?? [],
    );
    const at = cards.length ? personSession(input) : null;
    const rows = at && askRows(input.cwd);
    if (!at || !rows?.ok) return;
    const { open, expired } = asksIn(rows.value);
    const waiting = [...open, ...expired];
    const closed = new Set<string>();
    for (const { asks, advice } of cards) {
      const [first, ...others] = asks.map(({ id, words }): OpenAsk | undefined => {
        const [ask, other] = waiting.filter(({ item }) => item.startsWith(id));
        return other || !isShown(words, ask?.text) ? undefined : ask;
      });
      // Asked anew meanwhile, or with other advice: that is another question.
      if (!first || !isShown(advice, first.recommend)) continue;
      for (const ask of [first, ...others])
        if (ask && !closed.has(ask.item)) {
          closed.add(ask.item);
          write(input, at, { ...settledRow(ask, "done"), message });
        }
    }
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
