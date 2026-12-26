// A decision that the agent records for the user answers the open question that it
// is about (docs/specs/catch-up.md, "A recorded decision"): then nobody has to
// close that one too. Strict, as where a list tells an item anew, and only where
// the user wrote since it was asked. Every failure closes nothing.
import { redactProse } from "./forge/redact";
import { sameQuestion } from "./hooks/needs-likeness";
import { askOf } from "./hooks/needs-reader";
import { appendObserved } from "./ledger";
import { sessionAskRows } from "./ledger-queries";
import { asksIn, quoted, settledRow, type OpenAsk } from "./needs-you";

const ANSWER_MAX = 160;

/** The `open` items that one of `texts` says in nearly the same words, alone or as one of its questions. */
export const decidedAsks = <T extends Pick<OpenAsk, "text">>(
  texts: readonly (string | undefined)[],
  open: readonly T[],
): T[] => {
  const told = texts.flatMap((text) => {
    if (!text?.trim()) return [];
    const whole = askOf(text.replace(/^\s*\[user\]\s*/i, "")).text;
    return [whole, ...whole.split(/(?<=[?？])\s+/u).filter((part) => /[?？]$/u.test(part))];
  });
  return open.filter((ask) => told.some((text) => sameQuestion(ask.text, text)));
};

/** Settles what `texts` of a decision answer in `session`: what the user was asked, and what was decided. */
export function settleDecided(
  cwd: string,
  session: string | null | undefined,
  texts: readonly (string | undefined)[],
  choice?: string,
): void {
  try {
    const read = session ? sessionAskRows(cwd, session) : null;
    if (!session || !read?.ok) return;
    const open = asksIn(read.value).open.filter(
      (ask) => ask.session === session && ask.personWrote,
    );
    const words = redactProse(quoted(choice ?? "").trim());
    const letters = Array.from(words ? `decided: ${words}` : "decided");
    const answer =
      letters.length > ANSWER_MAX
        ? `${letters.slice(0, ANSWER_MAX - 1).join("")}…`
        : letters.join("");
    for (const ask of decidedAsks(texts, open))
      appendObserved(cwd, {
        ...settledRow(ask, "said"),
        answer,
        actor: { host: ask.host, session, agentId: null },
      });
  } catch {
    // The question stays, and the agent may still settle it.
  }
}
