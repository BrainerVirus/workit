// `workit sessions list`: the most recently updated indexed sessions, narrowed
// by --host, --repo and --since.
import { filterSessions } from "@workit-dev/core/src/store/index-db/query";
import { emit, ok, type Io } from "../../output";
import { limited, listLines, withIndex, withWarnings, type SessionsArgs } from "./shared";

export const USAGE =
  "workit sessions list [--limit <n>] [--host <host>] [--repo <dir>] [--since YYYY-MM-DD]";

export const list = (args: SessionsArgs, io: Io): number =>
  withIndex(io, ({ sessions, sync, warnings }) =>
    emit(
      io,
      withWarnings(
        ok({ ...limited(filterSessions(sessions, args.filter), args.limit), sync }),
        warnings,
      ),
      (data) => listLines(data, "no host sessions found"),
    ),
  );
