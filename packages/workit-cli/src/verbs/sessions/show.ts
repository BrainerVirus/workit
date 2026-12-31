// `workit sessions show <id|prefix>`: one indexed session in full, with its
// title read from the host's own store at display time (never kept); with
// --words also all that was typed, answered, reported and decided in it.
import { sessionTitle } from "@workit-dev/core/src/store/index-db/query";
import type { SessionSummary } from "@workit-dev/core/src/store/index-db/sync";
import { wordsOf } from "@workit-dev/core/src/store/index-db/words";
import { emit, fail, ok, type Io } from "../../output";
import { findSession, timeOf, withIndex, withWarnings, type SessionsArgs } from "./shared";

export const USAGE = "workit sessions show <id|prefix> [--words]";

const count = (value: number | null): string => (value === null ? "-" : String(value));

const detail = (session: SessionSummary & { title: string | null }): string[] => {
  const { tokens } = session;
  const rows: [string, string][] = [
    ["host", session.host],
    ["id", session.id],
    ["title", session.title ?? "-"],
    ...(session.lead ? [["lead", session.lead] as [string, string]] : []),
    ["cwd", session.cwd ?? "-"],
    ["branch", session.branch ?? "-"],
    ["model", session.model ?? "-"],
    ["started", timeOf(session.startedMs)],
    ["updated", timeOf(session.updatedMs)],
    [
      "tokens",
      `${tokens.total} (input ${count(tokens.input)}, output ${count(tokens.output)}, ` +
        `reasoning ${count(tokens.reasoning)}, cache read ${count(tokens.cacheRead)}, ` +
        `cache write ${count(tokens.cacheWrite)})`,
    ],
  ];
  return rows.map(([label, value]) => `${label.padEnd(9)}${value}`);
};

export const show = (args: SessionsArgs, io: Io): number => {
  const [prefix, ...extra] = args.words;
  if (!prefix || extra.length)
    return emit(io, fail("invalid_input", `show takes one session id or prefix: ${USAGE}`));
  const found = findSession(io, prefix, args.isWords);
  if (typeof found === "number") return found;
  const { host, id } = found.session;
  const session = { ...found.session, title: sessionTitle(io.env, host, id) };
  if (args.isWords)
    return withIndex(io, ({ store, warnings }) =>
      emit(io, withWarnings(ok({ session, words: wordsOf(store, host, id) }), warnings), (data) => [
        ...detail(data.session),
        ...(data.words.length ? [] : ["", "no words of it are kept"]),
        ...data.words.flatMap(({ at, kind, text }) => ["", `${timeOf(at)}  ${kind}`, text]),
      ]),
    );
  return emit(io, withWarnings(ok({ session }), found.warnings), (data) => detail(data.session));
};
