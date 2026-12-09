// `workit sessions link <id|prefix> [--issue <ISSUE>]`: ties a host session
// to a YouTrack issue in threads.db (docs/specs/threads.md#v2). Without
// --issue the issue comes from the session's branch (feature/APP-123-x).
import { ISSUE_RE } from "@workit-dev/core/src/core/youtrack-tools";
import { deriveYouTrackIssueFromBranch } from "@workit-dev/core/src/forge/pr-body";
import type { SessionSummary } from "@workit-dev/core/src/store/index-db/sync";
import { linkSession, type LinkSource } from "@workit-dev/core/src/store/threads/session-links";
import { emit, fail, ok, type Io } from "../../output";
import { findSession, withThreads, withWarnings, type SessionsArgs } from "./shared";

export const USAGE = "workit sessions link <id|prefix> [--issue <ISSUE>]";

/** The YouTrack issue the session's branch names, or null. */
export const branchIssue = (session: SessionSummary): string | null =>
  (session.branch && deriveYouTrackIssueFromBranch(session.branch)) || null;

export const link = (args: SessionsArgs, io: Io): Promise<number> | number => {
  const [prefix, ...extra] = args.words;
  if (!prefix || extra.length)
    return emit(io, fail("invalid_input", `link takes one session id or prefix: ${USAGE}`));
  if (args.issue !== undefined && !ISSUE_RE.test(args.issue))
    return emit(
      io,
      fail("invalid_input", `--issue takes a YouTrack issue id like APP-123, got ${args.issue}`),
    );
  const found = findSession(io, prefix);
  if (typeof found === "number") return found;
  const { session, warnings } = found;
  const { host, id } = session;
  if (host === "unknown")
    return emit(io, fail("invalid_input", `session ${id} is from a host this Workit cannot name`));
  const issue = args.issue ?? branchIssue(session);
  if (issue === null)
    return emit(
      io,
      fail("invalid_input", `no issue in session ${id}'s branch (${session.branch ?? "none"})`, {
        unblock: `workit sessions link ${id} --issue <ISSUE>`,
      }),
    );
  const source: LinkSource = args.issue === undefined ? "branch" : "manual";
  return withThreads(io, (store) => {
    linkSession(store, { host, session: id, issue, source, linkedMs: Date.now() });
    return emit(
      io,
      withWarnings(ok({ session: { host, id }, issue, source }), warnings),
      (data) =>
        `linked ${data.session.host} ${data.session.id} to ${data.issue}` +
        (data.source === "branch" ? " (from its branch)" : ""),
    );
  });
};
