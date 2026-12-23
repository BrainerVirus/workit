// Keeps what waits for the person (docs/specs/catch-up.md) as ledger rows, from
// two places a hook sees: the end of each answer of a lead session, and the
// host's question tool. An answer without a **Needs you** list closes nothing,
// whatever it says. Every failure records nothing: hooks fail open.
import { createHash } from "node:crypto";
import { redactText } from "../forge/redact";
import { appendHookObserved } from "../ledger";
import { sessionAskRows } from "../ledger-queries";
import { openAsks, settledRow, type AskedVia, type OpenAsk } from "../needs-you";
import { isRecord } from "./hosts/fields";
import { readList, readSentences, type Ask, type AskList } from "./needs-reader";
import { forgetPersonSeen, personSession } from "./person-seen";
import type { HookInput } from "./protocol";

/** An answer with more asks than this is not a list for a person. */
const MOST = 20;
const TEXT_MAX = 300;
const RECOMMEND_MAX = 160;

const cut = (text: string, max: number): string => {
  const letters = Array.from(text);
  return letters.length > max ? `${letters.slice(0, max - 1).join("")}…` : text;
};

const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** How alike two asks are, 1 for the same words; 0 when a number differs ("merge #12", "merge #13"). */
const likeness = (a: string, b: string): number => {
  const [left, right] = [words(a), words(b)];
  if (left.join(" ") === right.join(" ")) return 1;
  const numbers = (all: string[]) =>
    [...new Set(all.filter((word) => /\d/.test(word)))].toSorted().join(" ");
  if (numbers(left) !== numbers(right)) return 0;
  const long = (all: string[]) => new Set(all.filter((word) => word.length > 2));
  const [one, two] = [long(left), long(right)];
  const shared = [...one].filter((word) => two.has(word)).length;
  return shared < 2 ? 0 : shared / (one.size + two.size - shared);
};

const SAME = 0.5;

const sameAsk = (open: readonly OpenAsk[], text: string): OpenAsk | undefined =>
  open
    .map((ask) => ({ ask, like: likeness(ask.text, text) }))
    .filter(({ like }) => like >= SAME)
    .toSorted((a, b) => b.like - a.like)[0]?.ask;

/** The same in every plugin instance and process that sees the event, so a second row is harmless. */
const itemOf = (session: string, text: string): string =>
  createHash("sha256")
    .update(`${session}\0${words(text).join(" ")}`)
    .digest("hex")
    .slice(0, 12);

type Row = { type: string } & Record<string, unknown>;

const readOpen = (input: HookInput, session: string): OpenAsk[] | null => {
  const rows = sessionAskRows(input.cwd, session);
  return rows.ok ? openAsks(rows.value) : null;
};

/** The rows that `list`, found in `via`, adds to what is open. */
const rowsFor = (session: string, open: OpenAsk[], list: AskList, via: AskedVia): Row[] => {
  const left = [...open];
  const asked = list.asks.slice(0, MOST).flatMap((ask): Row[] => {
    const known = sameAsk(left, ask.text);
    if (known) left.splice(left.indexOf(known), 1);
    // A sentence never replaces the words of a list or a question.
    const next = known && via === "text" ? known : { ...ask, via };
    const recommend = next.recommend ?? known?.recommend;
    if (
      known &&
      !known.personWrote &&
      known.text === next.text &&
      known.recommend === recommend &&
      known.via === next.via
    )
      return [];
    return [
      {
        type: "needs.asked",
        item: known?.item ?? itemOf(session, ask.text),
        text: next.text,
        ...(recommend ? { recommend } : {}),
        via: next.via,
      },
    ];
  });
  // Left out with no message of the person in between: it stays (in real lists 4 of 6 such items vanished).
  const gone = list.complete ? left.filter((ask) => ask.personWrote) : [];
  return [...asked, ...gone.map((ask) => settledRow(ask, "left_out"))];
};

const write = (input: HookInput, session: string, store: string, rows: readonly Row[]): void => {
  for (const row of rows)
    appendHookObserved(
      input.cwd,
      { ...row, actor: { host: input.host, session, agentId: null } },
      { store: { root: store, shared: true } },
    );
};

const short = ({ text, recommend }: Ask): Ask => ({
  text: cut(text, TEXT_MAX),
  ...(recommend ? { recommend: cut(recommend, RECOMMEND_MAX) } : {}),
});

const keep = (input: HookInput, list: AskList | null, via: AskedVia): void => {
  const at = list?.asks.length ? personSession(input) : null;
  if (!list || !at) return;
  const open = readOpen(input, at.session);
  if (!open) return;
  write(
    input,
    at.session,
    at.store,
    rowsFor(at.session, open, { ...list, asks: list.asks.map(short) }, via),
  );
  // An answer often comes within the minute in which a second message is not recorded.
  forgetPersonSeen(input, at);
};

/** The end of an answer: its list, else the sentences that ask (marked `?` where they are shown). */
export function recordAnswerAsks(input: HookInput, message: string | null): void {
  try {
    if (!message?.trim()) return;
    // Secrets go before the text is taken apart: a cut one would not be known as one.
    const text = redactText(message);
    const list = readList(text);
    if (list) keep(input, list, "list");
    else keep(input, { asks: readSentences(text), complete: false }, "text");
  } catch {
    // Fail open: the answer itself still says it.
  }
}

type Question = Ask & {
  /** As the host sent it: the key of its answer on Claude Code. */
  asked: string;
};

/** The questions of a host's question tool; the option the agent marks is its recommendation. */
const questionsOf = (input: unknown): Question[] => {
  const questions = isRecord(input) && Array.isArray(input.questions) ? input.questions : [];
  return questions.filter(isRecord).map((question): Question => {
    const asked = typeof question.question === "string" ? question.question : "";
    const marked = (Array.isArray(question.options) ? question.options : [])
      .filter(isRecord)
      .map((option) => String(option.label ?? ""))
      .find((label) => RECOMMENDED.test(label));
    const recommend = marked?.replace(RECOMMENDED, "").trim();
    return {
      asked,
      text: redactText(asked).replace(/\s+/g, " ").trim(),
      ...(recommend ? { recommend: redactText(recommend) } : {}),
    };
  });
};
const RECOMMENDED = /\s*\(recommended\)/i;

/** The question tool is about to ask: the question waits from now on. */
export function recordQuestions(input: HookInput, questions: unknown): void {
  try {
    const asks = questionsOf(questions).filter((question) => question.text);
    keep(input, { asks, complete: false }, "tool");
  } catch {
    // Fail open: the host still shows the question.
  }
}

/** The question tool returned: what it asked is answered. A dismissed question returns none and stays. */
export function recordAnswers(input: HookInput, questions: unknown, answers: unknown): void {
  try {
    // By question (Claude Code), or in the order of the questions (OpenCode).
    const answerTo = (question: Question, at: number): string => {
      const given = isRecord(answers)
        ? answers[question.asked]
        : Array.isArray(answers)
          ? answers[at]
          : null;
      return redactText([given].flat().filter(Boolean).join(", ")).trim();
    };
    const answered = questionsOf(questions)
      .map((question, at) => ({ text: short(question).text, answer: answerTo(question, at) }))
      .filter(({ text, answer }) => text && answer);
    const at = answered.length > 0 ? personSession(input) : null;
    const open = at && readOpen(input, at.session);
    if (!at || !open) return;
    const rows = answered.flatMap(({ text, answer }): Row[] => {
      const ask = sameAsk(open, text);
      return ask ? [{ ...settledRow(ask, "answered"), answer: cut(answer, TEXT_MAX) }] : [];
    });
    write(input, at.session, at.store, rows);
  } catch {
    // Fail open: the question stays until a list leaves it out.
  }
}
