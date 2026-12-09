// `workit sessions time <id|prefix>`: drafts the time a host session took,
// estimated from its activity (gaps over 5 minutes capped), on the issue it
// is linked to (or its branch names), with the one command that logs it.
// `--log --issue <ISSUE> --minutes <n> --date YYYY-MM-DD` runs `ytrack
// work-item add` behind the same gate as every `workit youtrack` write: the
// host asks the person on the call (Claude Code, Pi), else a terminal
// `workit approve`, or WORKIT_YT_WRITE=1 where `youtrack.writes` is auto.
// The work item's id is kept in threads.db so the same session is never
// logged twice (docs/specs/threads.md#v2).
import { sessionsTimeAsk } from "@workit-dev/core/src/approvals/youtrack-ask";
import { youTrackTarget } from "@workit-dev/core/src/core/youtrack";
import { youTrackBackend, youTrackWriteGate } from "@workit-dev/core/src/core/youtrack-backend";
import {
  youTrackApprovalFields,
  youTrackWritesMode,
} from "@workit-dev/core/src/core/youtrack-writes";
import { ISSUE_RE } from "@workit-dev/core/src/core/youtrack-tools";
import { activityStamps, estimateActivity, GAP_CAP_MS } from "@workit-dev/core/src/sessions/time";
import {
  loggedTime,
  recordLogged,
  sessionLink,
  type LinkSource,
  type TimeEntry,
} from "@workit-dev/core/src/store/threads/session-links";
import { emit, fail, ok, type Io } from "../../output";
import { askFirst } from "../youtrack";
import { branchIssue } from "./link";
import { findSession, withThreads, withWarnings, type SessionsArgs } from "./shared";

export const USAGE =
  "workit sessions time <id|prefix> [--log --issue <ISSUE> --minutes <n> --date YYYY-MM-DD]";

type Draft = {
  host: string;
  id: string;
  issue: string | null;
  issueSource: LinkSource | null;
  activeMs: number;
  wallMs: number;
  /** activeMs rounded up to whole minutes. */
  minutes: number;
  gapCapMs: number;
  events: number;
  /** The local calendar day of the last event: the work item's date. */
  day: string;
  estimate: true;
  /** The call that logs this draft, once the person approves it; null without an issue or a minute. */
  log: string | null;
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
  `logged   ${logged ? `work item ${logged.remoteId ?? "(id not returned)"}: ${logged.minutes} min on ${logged.day}` : draft.log ? `no; to log it: ${draft.log}` : "no"}`,
  ...(note ? [note] : []),
];

/** UTC midnight of a `YYYY-MM-DD` day, or null. */
const dayMsOf = (day: string): number | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(day);
  if (!match) return null;
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return new Date(ms).toISOString().slice(0, 10) === day ? ms : null;
};

export const time = (args: SessionsArgs, io: Io): Promise<number> | number => {
  const [prefix, ...extra] = args.words;
  if (!prefix || extra.length)
    return emit(io, fail("invalid_input", `time takes one session id or prefix: ${USAGE}`));
  if (!args.log && (args.minutes !== undefined || args.date !== undefined))
    return emit(io, fail("invalid_input", `--minutes and --date go with --log: ${USAGE}`));
  if (args.issue !== undefined && !ISSUE_RE.test(args.issue))
    return emit(
      io,
      fail("invalid_input", `--issue takes a YouTrack issue id like APP-123, got ${args.issue}`),
    );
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
    const issue = args.issue ?? link?.issue ?? inferred;
    const last = new Date(activity.lastMs);
    const dayMs = Date.UTC(last.getFullYear(), last.getMonth(), last.getDate());
    const minutes = Math.ceil(activity.activeMs / 60_000);
    const day = new Date(dayMs).toISOString().slice(0, 10);
    const draft: Draft = {
      host,
      id,
      issue,
      issueSource:
        args.issue === undefined ? (link?.source ?? (inferred ? "branch" : null)) : "manual",
      activeMs: activity.activeMs,
      wallMs: activity.wallMs,
      minutes,
      gapCapMs: GAP_CAP_MS,
      events: activity.events,
      day,
      estimate: true,
      log:
        issue && minutes >= 1
          ? `workit sessions time ${id} --log --issue ${issue} --minutes ${minutes} --date ${day}`
          : null,
    };
    const result = (timed: Timed) =>
      emit(io, withWarnings(ok(timed), warnings), (data) => lines(data));
    const earlier = issue === null ? null : loggedTime(store, { host, session: id, issue });
    const logged = earlier && loggedOf(earlier);
    if (!args.log) return result({ draft, logged, spawned: false });
    const toLog = args.minutes && /^[1-9]\d*$/u.test(args.minutes) ? Number(args.minutes) : null;
    const toLogDay = args.date ? dayMsOf(args.date) : null;
    if (args.issue === undefined || toLog === null || toLogDay === null)
      return emit(
        io,
        fail(
          "invalid_input",
          "--log takes the values the person approves: --issue <ISSUE> --minutes <n> --date YYYY-MM-DD; nothing was logged",
          {
            data: { draft, posted: false },
            unblock:
              draft.log ?? `workit sessions link ${id} --issue <ISSUE>, then the draft again`,
          },
        ),
      );
    const already = loggedTime(store, { host, session: id, issue: args.issue });
    if (already)
      return result({
        draft,
        logged: loggedOf(already),
        spawned: false,
        note: `already logged on ${args.issue}: not logged again`,
      });
    const target = youTrackTarget(io.cwd);
    const action = `workit sessions time ${id} --log`;
    if (youTrackWritesMode(io.cwd, target) === "auto") {
      const gate = youTrackWriteGate(io.env, action);
      if (gate) return emit(io, fail(gate.code, gate.error, { unblock: gate.unblock }));
    } else {
      const asked = askFirst(
        io,
        youTrackApprovalFields({
          action,
          on: { issue: args.issue },
          effect: `logs ${toLog} minutes on ${args.issue} on ${args.date}`,
          subject: { minutes: toLog, date: args.date, session: `${host} ${id}` },
        }),
        "sessions time",
        { draft, posted: false },
        () => sessionsTimeAsk(args.raw),
      );
      if (asked !== null) return asked;
    }
    const added = await youTrackBackend(io.env, target).addWorkItem(args.issue, {
      minutes: toLog,
      text: `Agent session ${host} ${id} (time estimated from its activity)`,
      dateMs: toLogDay,
    });
    if (!added.ok)
      return emit(
        io,
        fail("failed", `ytrack work-item add on ${args.issue} failed: ${added.error}`, {
          data: { draft, outcome: added.outcome },
          unblock:
            added.unblock ??
            (added.outcome === "unknown"
              ? `check \`ytrack work-item list ${args.issue}\` before retrying: it may have landed`
              : undefined),
        }),
      );
    const remote = added.data.workItemId;
    const entry: TimeEntry = {
      host,
      session: id,
      issue: args.issue,
      minutes: toLog,
      dayMs: toLogDay,
      remoteId: typeof remote === "string" || typeof remote === "number" ? String(remote) : null,
      loggedMs: Date.now(),
    };
    recordLogged(store, entry);
    return result({ draft, logged: loggedOf(entry), spawned: true });
  });
};
