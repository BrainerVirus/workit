// `workit sessions search <query>`: indexed sessions whose id, cwd, branch or
// model contains the query (case-insensitive), then what was said in any session
// with all of its words (docs/specs/session-words.md), both newest first and
// narrowed by --host, --repo and --since. Titles are not in index.db, so not searched.
import { filterSessions } from "@workit-dev/core/src/store/index-db/query";
import { findWords, type FoundWords } from "@workit-dev/core/src/store/index-db/words";
import { emit, fail, ok, type Io } from "../../output";
import { limited, listLines, timeOf, withIndex, withWarnings, type SessionsArgs } from "./shared";

export const USAGE =
  "workit sessions search <query> [--limit <n>] [--host <host>] [--repo <dir>] [--since YYYY-MM-DD]";

const AROUND = 120;

/** The text around the first word of `query` in it, on one line. */
const excerpt = (text: string, query: string): string => {
  const [first] = query.trim().toLowerCase().split(/\s+/u);
  const at = Math.max(0, text.toLowerCase().indexOf(first));
  const from = Math.max(0, at - AROUND);
  const to = at + first.length + AROUND;
  return `${from > 0 ? "…" : ""}${text.slice(from, to).replace(/\s+/gu, " ").trim()}${to < text.length ? "…" : ""}`;
};

const wordsLines = (words: FoundWords[], isMore: boolean): string[] => [
  ...words.map(
    ({ at, host, session, kind, cwd, text }) =>
      `${timeOf(at)}  ${host}  ${session}  ${kind}  ${cwd ?? "-"}\n  ${text}`,
  ),
  ...(isMore ? [`the newest ${words.length} texts (--limit 0 finds all)`] : []),
  ...(words.length ? ["workit sessions show <id> --words prints a whole session"] : []),
];

export const search = (args: SessionsArgs, io: Io): number => {
  const [query, ...extra] = args.words;
  if (!query?.trim() || extra.length)
    return emit(io, fail("invalid_input", `search takes one query: ${USAGE}`));
  return withIndex(io, ({ store, sessions, sync, warnings }) => {
    const filter = { ...args.filter, query };
    const matched = limited(filterSessions(sessions, filter), args.limit);
    const { found, isMore } = findWords(store, filter, args.limit);
    const words = found.map((each) => ({ ...each, text: excerpt(each.text, query) }));
    return emit(
      io,
      withWarnings(ok({ query, ...matched, words, isMore, sync }), warnings),
      (data) => [
        ...(data.sessions.length || !data.words.length ? listLines(data, "no sessions match") : []),
        ...wordsLines(data.words, data.isMore),
      ],
    );
  });
};
