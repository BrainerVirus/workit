// `workit sessions time <id|prefix> [--log [--yes]]`: drafts the time a host
// session took, estimated from its activity (gaps over 5 minutes capped), on
// the issue it is linked to (or its branch names). Only `--log --yes` runs
// `ytrack work-item add`; the work item's id is kept in threads.db so the
// same session is never logged twice (docs/specs/threads.md#v2).
import { youTrackTarget } from "@workit-dev/core/src/core/youtrack";
import { youTrackBackend } from "@workit-dev/core/src/core/youtrack-backend";
import { activityStamps, estimateActivity, GAP_CAP_MS } from "@workit-dev/core/src/sessions/time";
import {
  loggedTime,
  recordLogged,
  sessionLink,
  type LinkSource,
  type TimeEntry,
} from "@workit-dev/core/src/store/threads/session-links";
import { emit, fail, ok, type Io } from "../../output";
import { branchIssue } from "./link";
import { findSession, withThreads, withWarnings, type SessionsArgs } from "./shared";

export const USAGE = "workit sessions time <id|prefix> [--log [--yes]]";

type Draft = {
  host: string;
  id: string;
  issue: string | null;
  issueSource: LinkSource | null;
  activeMs: number;
  wallMs: number;
  /** activeMs rounded up to whole minutes: what --log --yes logs. */
  minutes: number;
  gapCapMs: number;
  events: number;
  /** The local calendar day of the last event: the work item's date. */
  day: string;
  estimate: true;
};

type Logged = { remoteId: string | null; minutes: number; day: string; loggedMs: number };
type Timed = { draft: Draft; logged: Logged | null; spawned: boolean; note?: string };

const span = (ms: number): string => {
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  return `${minutes >= 60 ? `${Math.floor(minutes / 60)}h` : ""}${minutes % 60}m${seconds % 60 ? `${seconds % 60}s` : ""}`;
};

const loggedOf = (entry: TimeEntry): Logged => ({
  remoteId: entry.remoteId,
  minutes: entry.minutes,
  day: new Date(entry.dayMs).toISOString().slice(0, 10),
  loggedMs: entry.loggedMs,
});

const lines = ({ draft, logged, note }: Timed): string[] => [
  `session  ${draft.host} ${draft.id}`,
  `issue    ${draft.issue ? `${draft.issue} (${draft.issueSource === "branch" ? "from its branch" : "linked"})` : "none (workit sessions link <id> --issue <ISSUE>)"}`,
  `time     ${draft.minutes} min, an estimate: ${span(draft.activeMs)} active over ${draft.events} events (gaps over ${draft.gapCapMs / 60_000} min count as ${draft.gapCapMs / 60_000}), ${span(draft.wallMs)} first to last`,
  `day      ${draft.day}`,
  `logged   ${logged ? `work item ${logged.remoteId ?? "(id not returned)"}: ${logged.minutes} min on ${logged.day}` : "no"}`,
  ...(note ? [note] : []),
];

export const time = (args: SessionsArgs, io: Io): Promise<number> | number => {
  const [prefix, ...extra] = args.words;
  if (!prefix || extra.length)
    return emit(io, fail("invalid_input", `time takes one session id or prefix: ${USAGE}`));
  if (args.yes && !args.log)
    return emit(io, fail("invalid_input", `--yes confirms --log: ${USAGE}`));
  const found = findSession(io, prefix);
  if (typeof found === "number") return found;
  const { session, warnings } = found;
  const { host, id } = session;
  const stamps = host === "unknown" ? null : activityStamps(io.env, host, id);
  const activity = stamps && estimateActivity(stamps);
  if (host === "unknown" || !activity)
    return emit(
      io,
      fail(
        "unavailable",
        stamps === null
          ? `no event timeline for ${host} sessions yet (only Claude Code's transcripts have one): time cannot be estimated`
          : `session ${id} has no timed events: time cannot be estimated`,
      ),
    );
  return withThreads(io, async (store) => {
    const link = sessionLink(store, { host, session: id });
    const inferred = branchIssue(session);
    const issue = link?.issue ?? inferred;
    const last = new Date(activity.lastMs);
    const dayMs = Date.UTC(last.getFullYear(), last.getMonth(), last.getDate());
    const draft: Draft = {
      host,
      id,
      issue,
      issueSource: link?.source ?? (inferred ? "branch" : null),
      activeMs: activity.activeMs,
      wallMs: activity.wallMs,
      minutes: Math.ceil(activity.activeMs / 60_000),
      gapCapMs: GAP_CAP_MS,
      events: activity.events,
      day: new Date(dayMs).toISOString().slice(0, 10),
      estimate: true,
    };
    const earlier = issue === null ? null : loggedTime(store, { host, session: id, issue });
    const result = (timed: Timed) =>
      emit(io, withWarnings(ok(timed), warnings), (data) => lines(data));
    const logged = earlier && loggedOf(earlier);
    if (!args.log) return result({ draft, logged, spawned: false });
    if (!args.yes)
      return result({
        draft,
        logged,
        spawned: false,
        note: "not logged: check the draft, then add --yes to log it through ytrack work-item add",
      });
    if (issue === null)
      return emit(
        io,
        fail("invalid_input", `session ${id} has no issue to log time on`, {
          data: { draft },
          unblock: `workit sessions link ${id} --issue <ISSUE>`,
        }),
      );
    if (logged)
      return result({
        draft,
        logged,
        spawned: false,
        note: `already logged on ${issue}: not logged again`,
      });
    if (draft.minutes < 1)
      return emit(io, fail("invalid_input", `session ${id} has under a minute to log`));
    const added = await youTrackBackend(io.env, youTrackTarget(io.cwd)).addWorkItem(issue, {
      minutes: draft.minutes,
      text: `Agent session ${host} ${id} (time estimated from its activity)`,
      dateMs: dayMs,
    });
    if (!added.ok)
      return emit(
        io,
        fail("failed", `ytrack work-item add on ${issue} failed: ${added.error}`, {
          data: { draft, outcome: added.outcome },
          unblock:
            added.unblock ??
            (added.outcome === "unknown"
              ? `check \`ytrack work-item list ${issue}\` before retrying: it may have landed`
              : undefined),
        }),
      );
    const remote = added.data.workItemId;
    const entry: TimeEntry = {
      host,
      session: id,
      issue,
      minutes: draft.minutes,
      dayMs,
      remoteId: typeof remote === "string" || typeof remote === "number" ? String(remote) : null,
      loggedMs: Date.now(),
    };
    recordLogged(store, entry);
    return result({ draft, logged: loggedOf(entry), spawned: true });
  });
};
