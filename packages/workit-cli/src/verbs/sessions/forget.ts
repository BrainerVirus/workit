// `workit sessions forget`: deletes the kept words of one session with its helpers, of a repository or
// of all (docs/specs/session-words.md). Without --apply it only counts, as `workit gc` does.
import { forgetWords, type Forget } from "@workit-dev/core/src/store/index-db/words";
import { emit, fail, ok, type Io } from "../../output";
import { findSession, withIndex, withWarnings, type SessionsArgs } from "./shared";

export const USAGE = "workit sessions forget <id|prefix> | --repo <dir> | --all [--apply]";

const meant = (args: SessionsArgs, io: Io): Forget | number => {
  const { repo } = args.filter;
  if (args.isAll) return "all";
  if (repo !== undefined) return { repo };
  const found = findSession(io, args.words[0], true);
  return typeof found === "number"
    ? found
    : { host: found.session.host, session: found.session.id };
};

export const forget = (args: SessionsArgs, io: Io): number => {
  const named = args.words.length + Number(args.filter.repo !== undefined) + Number(args.isAll);
  if (named !== 1)
    return emit(io, fail("invalid_input", `forget takes one session, --repo or --all: ${USAGE}`));
  const what = meant(args, io);
  if (typeof what === "number") return what;
  return withIndex(io, ({ store, warnings }) => {
    const { sessions, isErased } = forgetWords(store, what, args.isApplied);
    const data = { sessions, isDeleted: args.isApplied, isErased };
    return emit(io, withWarnings(ok(data), warnings), () => [
      args.isApplied
        ? `deleted the words of ${sessions} session(s); what is said from now on is kept again, unless sessionWords in config.json says otherwise`
        : `would delete the words of ${sessions} session(s); --apply deletes them for good`,
      ...(args.isApplied && !isErased
        ? [
            "another process still reads index.db, so traces are left in the file: Workit's next cleanup in the background, or this command again, overwrites them",
          ]
        : []),
    ]);
  });
};
