// `workit sessions search <query>`: indexed sessions whose id, cwd, branch or
// model contains the query (case-insensitive), newest first, narrowed by
// --host, --repo and --since. Titles are not in index.db, so not searched.
import { filterSessions } from "@workit-dev/core/src/store/index-db/query";
import { emit, fail, ok, type Io } from "../../output";
import { limited, listLines, withIndex, withWarnings, type SessionsArgs } from "./shared";

export const USAGE =
  "workit sessions search <query> [--limit <n>] [--host <host>] [--repo <dir>] [--since YYYY-MM-DD]";

export const search = (args: SessionsArgs, io: Io): number => {
  const [query, ...extra] = args.words;
  if (!query || extra.length)
    return emit(io, fail("invalid_input", `search takes one query: ${USAGE}`));
  return withIndex(io, ({ sessions, sync, warnings }) => {
    const matched = filterSessions(sessions, { ...args.filter, query });
    return emit(
      io,
      withWarnings(ok({ query, ...limited(matched, args.limit), sync }), warnings),
      (data) => listLines(data, "no sessions match"),
    );
  });
};
