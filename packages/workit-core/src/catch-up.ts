// `workit catch-up` (docs/specs/catch-up.md): one state built from the ledger
// and from what runs now, for a session or for the repository. The person's
// text (catch-up-person.ts) and the agent's (catch-up-agent.ts) both render
// this one, so they cannot disagree on what is open, running or failed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pieceName, readTitle, type Merged } from "./catch-up-done";
import type { RunningItem, RunningReader } from "./catch-up-checks";
import { failedHelpers, HELPER_NOTES, handsOn } from "./catch-up-helpers";
import { prFactsIn, type PrFact } from "./catch-up-links";
import { NOTE_MS, notesIn, type KeptNote } from "./catch-up-notes";
import { leadOf } from "./core/live-session";
import { redactDeep, redactProse, redactText } from "./forge/redact";
import { callGit, GIT_TIMEOUTS } from "./git/run";
import {
  STRONG_RESULTS,
  branchHold,
  effectiveOf,
  independenceReasons,
  ledgerPath,
  passes,
  str,
  supersedeAllowed,
  type LedgerResult,
  type StoredRow,
} from "./ledger";
import { recentWork, type RecentWork } from "./ledger-queries";
import { askKey, isVague } from "./hooks/needs-reader";
import { asksIn, byFact, leftToSee, type OpenAsk, worthALook } from "./needs-you";

const MINUTE = 60_000;
/** Shorter than this the person was not away. */
export const AWAY_MS = 30 * MINUTE;
/** Less work than this while the person was away, and no result or question, is nothing to catch up on. */
export const WORKED_MS = 20 * MINUTE;
/** The last recorded step stands for work this long. */
const STEP_MS = 10 * MINUTE;
/** Nothing recorded for this long: no work, and a helper is not shown as running. */
const QUIET_MS = 30 * MINUTE;
const HOUR_MS = 60 * MINUTE;
const DAY_MS = 24 * HOUR_MS;
/** A question so soon after the person's last message was probably read. */
const READ_MS = 10 * MINUTE;
/** As far back as it looks for a sign of the person. */
const UNSEEN_MS = 7 * DAY_MS;
/** In a session where they have not typed for so long, nothing waits for them any more. */
const TYPED_MS = 14 * DAY_MS;
const SHOWN_MS = 2000;
const TRUNK = /^(?:main|master|develop|trunk)$/u;

type Away = {
  from: string;
  to: string;
  /** How long the agent worked meanwhile. */
  workedMs: number;
  /** Its last step meanwhile; null when there was none. */
  lastStep: string | null;
  /** It was still at work when the person came back. */
  working: boolean;
};

export type Trouble = {
  kind: "check" | "review" | "ci" | "helper";
  /** What it is about, in words. */
  title: string;
  /** The check's or the review's name; the host's id of a helper. */
  name: string;
  /** Null for a helper without a worktree of its own. */
  branch: string | null;
  pr: number | null;
  /** Null for a helper. */
  head: string | null;
  /** Why a helper's run failed, as its host says it: short, secrets masked. */
  reason?: string;
  at: string;
  /** Its first failure since it last passed. */
  since: string;
  /** The ledger row. */
  id: string;
  /** Somebody is at work on the same branch. */
  inHand: boolean;
};

type OpenPiece = {
  branch: string;
  title: string;
  pr: number | null;
  /** What the forge last said of the PR's checks. */
  checks: string | null;
  worktree: string | null;
  /** Commits or pushes recorded on this branch in the window read. */
  commits: number;
};

/** The piece a session worked on last, by its newest step, and how it stands as far as the ledger says. */
export type Worked = {
  at: string;
  branch: string;
  title: string;
  pr: number | null;
  /** Of its PR; null without one. */
  state: PrFact["state"] | null;
  checks: string | null;
  /** The name of another repository. */
  repo?: string;
};

type Note = { id: string; at: string; branch: string | null; text: string; why: string | null };

export type CatchUp = {
  view: "session" | "repository";
  session: string | null;
  now: string;
  /** The person's last absence, when they are just back or not back yet. */
  away: Away | null;
  /** When the person last typed something here. */
  typedAt: string | null;
  needsYou: OpenAsk[];
  /** What the newest lists left out and nobody settled, of every session, the newest first: not counted under Needs you. */
  leftOut: OpenAsk[];
  /**
   * Seen from one session: the others of the repository in which something waits that the
   * person was not told since they are back, the newest first. `text`: its first question,
   * `count`: its questions that neither this session nor a newer one of these asks, `at`: when its newest was first asked.
   */
  elsewhere: { text: string; count: number; at: string }[];
  /** What an agent's `Settled:` line closed in this time, and earlier ones whose own words speak against it; counted. */
  settled: OpenAsk[];
  /** What the person does themselves: not counted, listed only when asked for. */
  theirs: OpenAsk[];
  done: {
    /** Where the count starts. */
    since: string;
    /** The ledger was not read as far back as wanted: there may be more before `since`. */
    cut: boolean;
    /** Oldest first. */
    merged: Merged[];
    released: { tag: string; at: string; head: string | null; isNew: boolean }[];
    commits: number;
  };
  /** Newest first. `title`: what the piece is about, in words; null on the trunk. */
  running: (RunningItem & { title: string | null })[];
  /** Newest first. */
  trouble: Trouble[];
  /** The newest step somebody wrote down that has not landed since. */
  next: Note | null;
  /** Its session did something newer after that step: no next step for an agent, only an old note. */
  movedOn: boolean;
  /** What was worked on last; null when no step has a branch. */
  worked: Worked | null;
  /** PRs whose recorded checks and independent review passed at the head they still have. */
  ready: { pr: number; branch: string; title: string }[];
  /** What is begun and has not landed, newest first: open PRs and worktrees. */
  open: OpenPiece[];
  /** The person's: a standing order with the id of a rule they confirmed, or marked `[user]`. */
  rules: Note[];
  /** Orders to the helpers that are still at work: of a lead, never a rule of the person. */
  orders: Note[];
  /** Decisions and rulings of pieces that have not landed, newest first. */
  decisions: Note[];
  /** What the agent chose while the person was away, newest first. */
  decided: (Note & { undo: string; isNew: boolean })[];
  /** What a compaction noted and nobody confirmed, newest first; of the last 30 days and of pieces that have not landed. */
  noted: (KeptNote & {
    isNew: boolean;
    /** A rule that a helper's session noted. In the words of an order it still counts: a lead passes the person's on. */
    ofHelpers: boolean;
  })[];
  /** What the ledger says of the PRs of that time, whichever session's; for links. */
  prs: PrFact[];
};

const ms = (at: string): number => Date.parse(at);
const iso = (at: number): string => new Date(at).toISOString();
/**
 * No secret gets out of the state, also none of an old row: the person's text,
 * the band, the notices, the recap and `--json` are all made from it. An
 * agent's sentences lose more than a title or a name, in which "token refresh"
 * is no secret: those, branches and addresses go through `redactDeep` at the end.
 */
const prose = (text: string | null): string | null => text && redactProse(text);

/** The rows that say that somebody worked on a branch. */
const WORKED: ReadonlySet<string> = new Set([
  "commit.recorded",
  "push.verified",
  "pr.created",
  "pr.status",
  "pr.merged",
  "delivery.verified",
  "verdict",
  "fanout.worktree.created",
]);
const isWork = (row: StoredRow): boolean => row.branch !== null && WORKED.has(row.type);

const byCli = (row: StoredRow): boolean => row.observer === "workit_cli";

/** The start of the local day of `at`. */
const dayOf = (at: number): number => new Date(at).setHours(0, 0, 0, 0);

/** The person's last absence: until now, or until a return of the last half hour. */
export const lastAbsence = (
  seen: readonly number[],
  now: number,
): { from: number; to: number } | null => {
  const marks = [...seen, now];
  for (let at = marks.length - 1; at > 0 && now - marks[at] <= AWAY_MS; at -= 1)
    if (marks[at] - marks[at - 1] >= AWAY_MS) return { from: marks[at - 1], to: marks[at] };
  return null;
};

type Span = { from: number; to: number };

/** `end`: now, or when the person came back. */
const absenceOf = (seen: readonly number[], end: number, left?: number): Span | null =>
  left === undefined
    ? lastAbsence(
        seen.filter((at) => at <= end),
        end,
      )
    : { from: left, to: end };

/**
 * How much of an absence was work: from step to step where no more than
 * QUIET_MS lie between, and while something ran (`busy`). A longer gap is none,
 * and none goes through one of `stops`, where all work ended.
 */
const workIn = (
  ends: readonly number[],
  { from, to }: Span,
  busy: readonly Span[],
  stops: readonly number[],
) => {
  const steps = ends.filter((each) => each > from && each <= to).toSorted((a, b) => a - b);
  const spans = [...busy];
  let near = false;
  steps.forEach((end, at) => {
    const before = steps[at - 1] ?? from;
    near = end - before <= QUIET_MS && !stops.some((stop) => stop > before && stop <= end);
    if (near) spans.push({ from: before, to: end });
  });
  const last = steps.at(-1) ?? null;
  // The last step stands for a little more, when it was not a lone one.
  if (last !== null && near)
    spans.push({ from: last, to: Math.min(last + STEP_MS, ...stops.filter((at) => at > last)) });
  let worked = 0;
  let until = from;
  for (const span of spans.toSorted((a, b) => a.from - b.from)) {
    const end = Math.min(to, span.to);
    worked += Math.max(0, end - Math.max(until, span.from));
    until = Math.max(until, end);
  }
  return { worked, last };
};

/** The PR a row says is merged. */
const mergedPr = (row: StoredRow): number | null =>
  byCli(row) &&
  row.pr !== undefined &&
  (row.type === "pr.merged" ||
    (row.type === "pr.status" && row.state === "merged") ||
    (row.type === "delivery.verified" && row.expect === "merged"))
    ? row.pr
    : null;

/**
 * What merged, and when. A row that only found a PR merged may come long after
 * the merge: it counts, and dates it, only when an earlier one of `all` the rows
 * that were read has the PR open.
 */
const mergesIn = (
  rows: readonly StoredRow[],
  all: readonly StoredRow[],
): Omit<Merged, "isNew">[] => {
  const opened = new Map<number, string>();
  for (const row of all)
    if (
      byCli(row) &&
      row.pr !== undefined &&
      !opened.has(row.pr) &&
      (row.type === "pr.created" || (row.type === "pr.status" && row.state === "open"))
    )
      opened.set(row.pr, row.at);
  const merges = new Map<number, Omit<Merged, "isNew">>();
  const subjects = new Map<string, string>();
  for (const row of rows) {
    if (row.type === "commit.recorded" && row.branch && str(row.subject))
      // The first commit names the piece; later ones answer reviews.
      if (!subjects.has(row.branch)) subjects.set(row.branch, String(row.subject));
    const pr = mergedPr(row);
    if (pr === null) continue;
    const known = merges.get(pr);
    const open = opened.get(pr);
    if (row.type !== "pr.merged" && !known && !(open !== undefined && open <= row.at)) continue;
    merges.set(pr, {
      pr,
      at: known?.at ?? row.at,
      title: known?.title ?? str(row.title),
      branch: known?.branch ?? row.branch,
      sha: known?.sha ?? str(row.mergeSha),
    });
  }
  return [...merges.values()].map((each) => ({
    ...each,
    title: each.title ?? (each.branch ? (subjects.get(each.branch) ?? null) : null),
  }));
};

/** When each branch last ended: merged, closed, or its worktree given back. */
const endings = (rows: readonly StoredRow[]): Map<string, string> => {
  const ended = new Map<string, string>();
  const prBranches = new Map<number, string>();
  for (const row of rows) {
    if (row.pr !== undefined && row.branch) prBranches.set(row.pr, row.branch);
    const branch = row.branch ?? (row.pr !== undefined ? (prBranches.get(row.pr) ?? null) : null);
    if (
      branch &&
      (mergedPr(row) !== null ||
        (row.type === "pr.status" && row.state === "closed") ||
        row.type === "fanout.worktree.released" ||
        row.type === "cleanup.removed")
    )
      ended.set(branch, row.at);
  }
  return ended;
};

type Failure = Omit<Trouble, "inHand" | "title"> & { branch: string; head: string };

/**
 * The newest result of each check, review and PR, where it is a failure that
 * `own` accepts; a pass counts whoever ran it. Once something failed at the end
 * of its branch (`atTip`), a result for another commit says nothing about it.
 * What a review ends is decided as the merge gate does it (`effectiveOf`): only
 * its own kind, and not by who failed it on that commit or wrote it.
 */
const failuresIn = (
  rows: readonly StoredRow[],
  voided: ReadonlySet<unknown>,
  own: (session: string | null) => boolean,
  atTip: (branch: string, head: string | null) => boolean,
): Failure[] => {
  type Found = Failure & { mine: boolean; nth: number };
  const last = new Map<string, Found>();
  const reviews = new Map<string, StoredRow[]>();
  const authors = new Map<string | null, Set<string>>();
  /** Who had written a commit of its branch when it was judged. */
  const reasons = new Map<StoredRow, ReturnType<typeof independenceReasons>>();
  const settle = (
    row: StoredRow,
    kind: Trouble["kind"],
    name: string,
    failed: boolean,
    nth: number,
  ): void => {
    if (!row.branch || !row.head) return;
    const { branch, head, at, id, pr = null } = row;
    const key = [kind, name, kind === "ci" ? pr : branch].join("\0");
    const before = last.get(key);
    if (kind !== "ci" && before && before.head !== head && atTip(branch, before.head)) return;
    if (!failed) return void last.delete(key);
    const mine = before?.mine || own(row.actor.session);
    last.set(key, { kind, name, branch, pr, head, at, since: before?.since ?? at, id, mine, nth });
  };
  rows.forEach((row, nth) => {
    // A name given for one run may never come again: only a configured check has a later pass.
    if (row.type === "check" && byCli(row) && row.configured === true && str(row.name)) {
      if (row.result !== "interrupted")
        settle(row, "check", String(row.name), row.result !== "passed", nth);
    } else if (row.type === "commit.recorded" && row.actor.session) {
      authors.set(row.branch, new Set(authors.get(row.branch)).add(row.actor.session));
    } else if (row.type === "verdict" && !voided.has(row.id) && row.head) {
      const name = str(row.kind) ?? "review";
      const key = [name, row.branch, row.head].join("\0");
      const list = (reviews.get(key) ?? []).filter(
        (each) => each.id !== row.supersedes || supersedeAllowed(row, each) !== null,
      );
      list.push(row);
      reviews.set(key, list);
      reasons.set(row, independenceReasons(row, authors.get(row.branch) ?? new Set()));
      // All of one commit: the same code, and as current as each other.
      const judged = effectiveOf(
        list,
        (each) => reasons.get(each) ?? [],
        () => true,
        () => true,
      );
      if (judged) settle(judged, "review", name, !passes(String(judged.result)), nth);
    } else if (row.type === "pr.status" && byCli(row) && row.pr !== undefined)
      settle(row, "ci", "ci", row.state === "open" && row.checks === "failing", nth);
  });
  return [...last.values()]
    .toSorted((a, b) => b.nth - a.nth)
    .flatMap(({ mine, nth: _nth, ...each }) => (mine ? [each] : []));
};

/** On the trunk a failure is over with the next commit, release or passing review. */
const trunkMovedOn = (rows: readonly StoredRow[], { branch, at }: Failure): boolean =>
  rows.some(
    (row) =>
      row.at > at &&
      (row.type === "released" ||
        (mergedPr(row) !== null && row.base === branch) ||
        (row.branch === branch &&
          (row.type === "commit.recorded" ||
            (row.type === "verdict" && passes(String(row.result)))))),
  );

/**
 * The open PRs that wait for nothing but the merge, as far as the ledger says:
 * the newest state is of the last day and green, and at the same head every
 * kind of review last passed, one of them by a session that wrote no commit.
 * What the merge itself asks of the forge is not known here.
 */
const readyIn = (
  rows: readonly StoredRow[],
  byBranch: ReadonlyMap<string, StoredRow[]>,
  voided: ReadonlySet<unknown>,
  now: number,
) => {
  const states = new Map<number, StoredRow>();
  for (const row of rows)
    if (row.pr !== undefined && (row.type === "pr.status" || mergedPr(row) !== null))
      states.set(row.pr, row);
  return [...states].flatMap(([pr, { type, state, checks, branch, head, at }]) => {
    if (type !== "pr.status" || state !== "open" || checks !== "passing" || !branch) return [];
    const own = byBranch.get(branch) ?? [];
    if (now - ms(at) > DAY_MS || branchHold(own, branch)) return [];
    const authors = new Set(
      own.flatMap((row) => (row.type === "commit.recorded" ? [row.actor.session] : [])),
    );
    const reviews = new Map(
      own
        .filter((row) => row.type === "verdict" && !voided.has(row.id))
        .map((row) => [row.kind, row]),
    );
    const newest = [...reviews.values()];
    const moved = own.some(
      (row) => (row.type === "commit.recorded" || row.type === "push.verified") && row.at > at,
    );
    return !moved &&
      newest.every((row) => passes(String(row.result))) &&
      newest.some(
        (row) =>
          row.head === head &&
          STRONG_RESULTS.has(String(row.result)) &&
          row.self !== true &&
          row.actor.session !== null &&
          !authors.has(row.actor.session),
      )
      ? [{ pr, branch, head }]
      : [];
  });
};

/** A helper in OpenCode writes as `<lead>:<its own session>`; other hosts have no chat of a helper to open. */
const helperOf = (session: string | null): string | null =>
  /^[^:]+:(ses_\w+)$/u.exec(session ?? "")?.[1] ?? null;

/** The helpers' pieces that are not over and had a step in the last half hour, or a helper or a check that is still busy. */
const piecesIn = (
  rows: readonly StoredRow[],
  ended: ReadonlyMap<string, string>,
  live: readonly RunningItem[],
  { now, stops, env }: Pick<Scope, "now" | "stops" | "env">,
): RunningItem[] => {
  const pieces = new Map<string, StoredRow>();
  for (const row of rows)
    if (row.branch && row.type === "fanout.worktree.created") pieces.set(row.branch, row);
  const booted = Math.max(0, ...stops);
  const alive = Math.max(now - QUIET_MS, booted);
  const atWork = handsOn(rows, env, { now, booted });
  return [...pieces].flatMap(([branch, row]): RunningItem[] => {
    const dir = str(row.path);
    if ((ended.get(branch) ?? "") > row.at || !dir || !fs.existsSync(dir)) return [];
    const busy = live.some((each) => each.branch === branch);
    const { last, helper: newest } = atWork(branch);
    if (!busy && last < alive) return [];
    const helper = helperOf(newest);
    return [
      {
        kind: "work",
        name: str(row.slice) ?? branch,
        branch,
        session: row.actor.session,
        ...(helper ? { helper } : {}),
        since: row.at,
        ref: dir,
        cwd: dir,
      },
    ];
  });
};

/** The open PRs, worktrees and recently committed branches of `rows`; `all`, also other sessions' rows, say how each PR stands. */
const openIn = (
  rows: readonly StoredRow[],
  all: readonly StoredRow[],
  over: (branch: string | null, at: string) => boolean,
  gitTips: () => Map<string, string>,
): Omit<OpenPiece, "title">[] => {
  const states = new Map<number, StoredRow>();
  /** The PRs that were closed or merged when last seen; such a row may name no branch. */
  const gone = new Set<number>();
  for (const row of all) {
    if (row.pr === undefined) continue;
    states.set(row.pr, row);
    if (mergedPr(row) !== null || (row.type === "pr.status" && row.state === "closed"))
      gone.add(row.pr);
    else if (row.type === "pr.created" || row.type === "pr.status") gone.delete(row.pr);
  }
  const open = new Map<string, Omit<OpenPiece, "title">>();
  const refExists = (branch: string): boolean => gitTips().has(branch);
  const hasAnyRefs = (): boolean => gitTips().size > 0;
  for (const row of rows) {
    const { branch, pr, at } = row;
    if (!branch || over(branch, at)) continue;
    const dir = row.type === "fanout.worktree.created" ? str(row.path) : null;
    const isOpen =
      pr !== undefined &&
      !gone.has(pr) &&
      (row.type === "pr.created" || (row.type === "pr.status" && row.state === "open"));
    const isWorktree = Boolean(dir && fs.existsSync(dir)) && (!hasAnyRefs() || refExists(branch));
    const isCommit =
      !TRUNK.test(branch) && (row.type === "commit.recorded" || row.type === "push.verified");
    const known = open.get(branch);
    if (!isOpen && !isWorktree && !(isCommit && (known !== undefined || refExists(branch))))
      continue;
    open.delete(branch);
    open.set(branch, {
      branch,
      pr: isOpen ? pr : (known?.pr ?? null),
      checks: isOpen ? str(states.get(pr)?.checks) : (known?.checks ?? null),
      worktree: dir && fs.existsSync(dir) ? dir : (known?.worktree ?? null),
      commits: (known?.commits ?? 0) + (isCommit ? 1 : 0),
    });
  }
  return [...open.values()].toReversed();
};

const noteOf = (row: StoredRow, text: unknown, why: unknown): Note[] => {
  const words = prose(str(text))?.trim();
  return words
    ? [{ id: row.id, at: row.at, branch: row.branch, text: words, why: prose(str(why)) }]
    : [];
};

/** The first six characters of each noted rule that the person confirmed. */
const confirmedIn = (notes: readonly StoredRow[]): ReadonlySet<string> => {
  const rules = new Set(notes.flatMap((row) => (row.kind === "rule" ? [str(row.item)] : [])));
  return new Set(
    notes.flatMap((row) =>
      row.type === "record.dropped" && row.how === "confirmed" && rules.has(str(row.item))
        ? [String(row.item).slice(0, 6)]
        : [],
    ),
  );
};

/**
 * What is left of the orders: not cleared, and of a fanout with a piece that is not
 * over. One that names a rule the person confirmed, or is marked `[user]`, is theirs
 * and outlives the fanout: better an order too many than a rule of theirs gone.
 */
const ordersIn = (
  rows: readonly StoredRow[],
  ended: ReadonlyMap<string, string>,
  confirmed: ReadonlySet<string>,
): Pick<CatchUp, "rules" | "orders"> => {
  const alive = new Set(
    rows.flatMap((row) =>
      row.type === "fanout.worktree.created" && (ended.get(row.branch ?? "") ?? "") <= row.at
        ? [str(row.fanout)]
        : [],
    ),
  );
  let active: StoredRow[] = [];
  for (const row of rows) {
    if (row.type === "standing") active.push(row);
    else if (row.type === "standing.cleared")
      active = active.filter(
        (order) =>
          order.fanout !== row.fanout || (str(row.target) !== null && order.id !== row.target),
      );
  }
  const isRule = ({ what }: StoredRow): boolean =>
    /\[user\]/i.test(str(what) ?? "") ||
    (str(what)?.match(/\b[0-9a-f]{6}\b/g) ?? []).some((id) => confirmed.has(id));
  // Two fanouts may have the same order.
  const once = (orders: readonly StoredRow[]): Note[] => [
    ...new Map(
      orders
        .flatMap((order) => noteOf(order, order.what, null))
        .toReversed()
        .map((note) => [note.text, note]),
    ).values(),
  ];
  return {
    rules: once(active.filter(isRule)),
    orders: once(active.filter((order) => !isRule(order) && alive.has(str(order.fanout)))),
  };
};

/** The commit each branch ends at, of one git call: the local one, else origin's. */
const branchTips = (cwd: string, until: number): Map<string, string> => {
  const format = "--format=%(objectname) %(refname)";
  const refs = callGit(cwd, ["for-each-ref", format, "refs/remotes/origin", "refs/heads"], {
    timeoutMs: Math.max(1, Math.min(GIT_TIMEOUTS.local, until - Date.now())),
    mayStop: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  // The view is shown at its time with what it has: a tip that is not known tells nothing.
  if (refs.stopped) return new Map();
  // refs/heads sorts first, and the last one set stays: so go from the end.
  return new Map(
    refs.stdout
      .split("\n")
      .toReversed()
      .flatMap((line) => {
        const [, sha, branch] = /^(\S+) refs\/(?:heads|remotes\/origin)\/(.+)$/u.exec(line) ?? [];
        return branch ? [[branch, sha] as const] : [];
      }),
  );
};

type Scope = {
  session: string | null;
  /** The session that shows it, also when that is the view of all: what others ask is told there. */
  here: string | null;
  /** Since when the person is back (epoch ms), so that a session they typed in told them what it asks. */
  back: number;
  since: number | null;
  /** The absence that ends now, where the person announced it. */
  left?: number;
  came?: number;
  now: number;
  /** When nobody waits for the answer any more (epoch ms). */
  until: number;
  /** When all work of the agents ended at once: the machine, or the host they run in, started again. */
  stops: readonly number[];
  isReturn?: boolean;
  env: NodeJS.ProcessEnv;
};

const build = (
  cwd: string,
  read: RecentWork,
  processes: readonly RunningItem[],
  {
    session,
    here: shower,
    back,
    since,
    left: announced,
    came,
    now,
    until,
    stops,
    isReturn,
    env,
  }: Scope,
): CatchUp => {
  const lead = session && leadOf(session);
  const known = new Map<string, boolean>();
  const own = (of: string | null): boolean => {
    if (lead === null) return true;
    if (of === null) return false;
    const mine = known.get(of) ?? leadOf(of) === lead;
    known.set(of, mine);
    return mine;
  };
  const rows = lead === null ? read.rows : read.rows.filter((row) => own(row.actor.session));
  // Here is here, whichever session of the repository the person typed in.
  const last = since === null ? absenceOf(read.seen, came ?? now, announced) : null;
  // A session that began after the return had no part in it.
  const isLater =
    last !== null &&
    session !== null &&
    announced === undefined &&
    !isReturn &&
    (read.begun.get(session) ?? now) > last.to;
  const absence = isLater ? null : last;
  const here = absence?.from ?? null;
  // From the day the person was last here.
  const wanted = since ?? dayOf(here ?? now);
  const start = Math.max(wanted, read.from ?? 0);
  const counted = (at: string): boolean => ms(at) >= start;
  const isNew = (at: string): boolean => here !== null && ms(at) > here;

  // An announced absence starts when they said so: a message in the middle of it is no return.
  const said = read.rows.findLast((row) => row.type === "away.set" || row.type === "away.ended");
  const left =
    said && (said.type === "away.set" || now - ms(said.at) <= AWAY_MS) ? str(said.since) : null;
  const sinceLeft = (at: string): boolean => left !== null && at >= left;

  // Whoever merged it: another session's merge ends this one's piece too.
  const ended = endings(read.rows);
  const over = (branch: string | null, at: string): boolean =>
    branch !== null && (ended.get(branch) ?? "") > at;
  const voided = new Set(
    read.rows.flatMap((row) => (row.type === "verdict.voided" ? [str(row.target)] : [])),
  );
  const byBranch = new Map<string, StoredRow[]>();
  for (const row of read.rows) {
    const of = row.branch === null ? null : byBranch.get(row.branch);
    if (of) of.push(row);
    else if (row.branch !== null) byBranch.set(row.branch, [row]);
  }
  let tips: Map<string, string> | null = null;
  const gitTips = (): Map<string, string> => (tips ??= branchTips(cwd, until));
  /** Whether `branch` still ends at `head`; one that git does not have is gone. */
  const tipOf = (branch: string): string | undefined => gitTips().get(branch);
  const atTip = (branch: string, head: string | null): boolean =>
    head !== null && tipOf(branch) === head;
  /** A piece in words; the branch's name is the last way. */
  const nameOf = (branch: string): string => {
    const of = byBranch.get(branch) ?? [];
    const named = redactText(str(of.findLast((row) => str(row.title))?.title) ?? "");
    if (named) return readTitle({ title: named, branch, pr: 0 }).text;
    return pieceName(branch) ?? branch;
  };

  const live = processes.filter((each) => own(each.session));
  const running = [...piecesIn(rows, ended, live, { now, stops, env }), ...live]
    .toSorted((a, b) => ms(b.since) - ms(a.since))
    .map((item) => ({
      ...item,
      ...(item.kind === "check" && helperOf(item.session)
        ? { helper: helperOf(item.session)! }
        : {}),
      title: item.branch && !TRUNK.test(item.branch) ? nameOf(item.branch) : null,
    }));
  const inHand = (branch: string): boolean => running.some((item) => item.branch === branch);
  /** Newest first; over with its branch, also when that is gone. */
  const helpers = failedHelpers(read.rows, now)
    .filter(({ actor }) => own(actor.session))
    .toReversed()
    .flatMap(({ id, at, branch, helper, title, reason }): Trouble[] =>
      branch !== null && (over(branch, at) || tipOf(branch) === undefined)
        ? []
        : [
            {
              kind: "helper",
              title: str(title) ?? (branch ? nameOf(branch) : "helper"),
              name: String(helper),
              branch,
              pr: null,
              head: null,
              reason: str(reason) ?? "",
              at,
              since: at,
              id,
              inHand: branch !== null && inHand(branch),
            },
          ],
    );
  const step = rows.findLast(
    (row) =>
      row.type === "handoff" &&
      row.nextGiven === true &&
      str(row.next) &&
      !over(row.branch, row.at),
  );
  const sameLead = (row: StoredRow): boolean =>
    row.actor.session !== null &&
    step !== undefined &&
    step.actor.session !== null &&
    leadOf(row.actor.session) === leadOf(step.actor.session);
  // A PR is news at once; a commit soon after the note may still belong to what was done before it.
  const movedOn =
    step !== undefined &&
    rows.some(
      (row) =>
        row.at > step.at &&
        isWork(row) &&
        sameLead(row) &&
        (row.type === "pr.created" ||
          mergedPr(row) !== null ||
          ms(row.at) - ms(step.at) > QUIET_MS),
    );
  const prs = prFactsIn(read.rows);
  const newest = rows.findLast(isWork);
  const workedOn = (row: StoredRow | undefined): Worked | null => {
    if (!row?.branch) return null;
    const { at, branch } = row;
    const fact = prs.findLast((each) => each.branch === branch);
    return {
      at,
      branch,
      title: nameOf(branch),
      pr: fact?.pr ?? null,
      state: fact?.state ?? null,
      checks: fact?.checks ?? null,
    };
  };
  const replaced = new Set(rows.flatMap((row) => str(row.supersedes) ?? []));
  const checks = read.checked.flatMap(({ from, to, session: of }) =>
    own(of) ? [{ from, to }] : [],
  );
  const ends = [
    ...rows.flatMap((row) =>
      row.type === "person.seen" || row.type === "check" || HELPER_NOTES.has(row.type)
        ? []
        : [ms(row.at)],
    ),
    ...checks.map(({ to }) => to),
  ];
  const busy = [
    ...checks,
    ...live.flatMap((each) => (each.kind === "check" ? [{ from: ms(each.since), to: now }] : [])),
  ];
  const work = absence && workIn(ends, absence, busy, stops);
  return redactDeep<CatchUp>({
    view: session ? "session" : "repository",
    session,
    now: iso(now),
    away: absence &&
      work && {
        from: iso(absence.from),
        to: iso(absence.to),
        workedMs: work.worked,
        lastStep: work.last === null ? null : iso(work.last),
        working:
          running.some((each) => ms(each.since) < absence.to && each.kind !== "process") ||
          (work.last !== null &&
            absence.to - work.last <= STEP_MS &&
            !stops.some((at) => at > work.last! && at <= absence.to)),
      },
    ...waitingAt(read, { session, here: shower, back, now, since: here ?? wanted }),
    done: {
      since: iso(start),
      cut: start > wanted,
      merged: mergesIn(rows, read.rows)
        .filter(({ at }) => counted(at))
        .map((each) => ({
          ...each,
          isNew: isNew(each.at),
        })),
      released: rows.flatMap((row) =>
        row.type === "released" && counted(row.at) && str(row.tag)
          ? [
              {
                tag: String(row.tag),
                at: row.at,
                head: str(row.head),
                isNew: isNew(row.at),
              },
            ]
          : [],
      ),
      commits: rows.filter((row) => row.type === "commit.recorded" && counted(row.at)).length,
    },
    typedAt: read.seen.length ? iso(Math.max(...read.seen)) : null,
    running,
    trouble: [
      ...helpers,
      ...failuresIn(read.rows, voided, own, atTip)
        .filter(
          (each) =>
            !over(each.branch, each.at) &&
            !(TRUNK.test(each.branch) && trunkMovedOn(read.rows, each)) &&
            // A check that fails inside a piece at work is the work.
            !(each.kind === "check" && inHand(each.branch) && now - ms(each.since) <= HOUR_MS) &&
            atTip(each.branch, each.head),
        )
        .map((each) => ({
          ...each,
          title: TRUNK.test(each.branch) ? each.branch : nameOf(each.branch),
          inHand: inHand(each.branch),
        })),
    ].toSorted((a, b) => ms(b.at) - ms(a.at)),
    next: step ? noteOf(step, step.next, step.note)[0] : null,
    movedOn,
    worked: workedOn(newest),
    ready: readyIn(read.rows, byBranch, voided, now)
      .filter(({ branch, head }) => !inHand(branch) && atTip(branch, head))
      .map(({ pr, branch }) => ({ pr, branch, title: nameOf(branch) })),
    open: openIn(rows, read.rows, over, gitTips).map((each) => ({
      ...each,
      title: nameOf(each.branch),
    })),
    ...ordersIn(rows, ended, confirmedIn(read.notes)),
    decided: rows
      .filter((row) => row.type === "decided" && (counted(row.at) || sinceLeft(row.at)))
      .toReversed()
      .flatMap((row) =>
        noteOf(row, row.what, row.why).map((note) => ({
          ...note,
          undo: str(row.undo) ?? "",
          isNew:
            here === null ? left === null || sinceLeft(row.at) : isNew(row.at) || sinceLeft(row.at),
        })),
      ),
    noted: notesIn(read.notes)
      .filter(
        ({ session: of, branch, at }) => own(of) && !over(branch, at) && now - ms(at) <= NOTE_MS,
      )
      .map((note) => ({
        ...note,
        text: redactProse(note.text),
        why: prose(note.why),
        isNew: here === null ? counted(note.at) : isNew(note.at),
        ofHelpers: note.kind === "rule" && note.session !== (lead ?? note.session),
      }))
      .toReversed(),
    decisions: rows
      .filter(
        (row) =>
          (row.type === "ruling" || row.type === "decision") &&
          !replaced.has(row.id) &&
          !over(row.branch, row.at),
      )
      .toReversed()
      .flatMap((row) => noteOf(row, row.what, row.why)),
    prs,
  });
};

/** What waits for the person, of `session` or of all. */
const waiting = (rows: readonly StoredRow[], session: string | null, since: number) => {
  const { open, left, settled, theirs } = asksIn(rows);
  const masked = (ask: OpenAsk): OpenAsk => ({
    ...ask,
    text: redactProse(ask.text),
    ...(ask.recommend ? { recommend: redactProse(ask.recommend) } : {}),
    ...(ask.piece ? { piece: redactProse(ask.piece) } : {}),
    ...(ask.settled ? { settled: redactProse(ask.settled) } : {}),
  });
  const own = (asks: OpenAsk[]) =>
    asks.filter((ask) => session === null || ask.session === session).map(masked);
  return {
    needsYou: own(open),
    // Of every session: the person may never go back to the one that asked.
    leftOut: leftToSee({ left }).toReversed().map(masked),
    theirs: own(theirs),
    settled: own(settled.filter((ask) => worthALook(ask, since))),
  };
};

/** The same for two sessions that ask the same and recommend the same choice; null for "merge it?", which says only at its place what it asks. */
const questionKey = ({ text, recommend = "" }: OpenAsk): string | null =>
  isVague(text) ? null : `${askKey(text)}\0${askKey(recommend)}`;

/**
 * What waits as `here` shows it. Another session that the person typed in lately tells
 * them its own questions at their next message there, so here they are a line, and only
 * until that message. Nothing of a helper, where nobody types.
 */
const waitingAt = (
  { asks, typed }: RecentWork,
  {
    session,
    here,
    back,
    now,
    since,
  }: Pick<Scope, "session" | "here" | "back" | "now"> & {
    since: number;
  },
): Pick<CatchUp, "needsYou" | "leftOut" | "settled" | "theirs" | "elsewhere"> => {
  const all = waiting(asks, session, since);
  if (here === null) return { ...all, elsewhere: [] };
  const others = new Map<string, OpenAsk[]>();
  for (const ask of asksIn(asks).open) {
    const of = ask.session;
    if (!of || of === here) continue;
    if (now - (typed.get(of) ?? 0) <= TYPED_MS) others.set(of, [...(others.get(of) ?? []), ask]);
  }
  const untoldIn = ([of, own]: [string, OpenAsk[]]) => {
    const last = typed.get(of) ?? 0;
    // The message is recorded a moment before the catch-up shows.
    const untold = last < back - SHOWN_MS ? own : own.filter(({ at }) => ms(at) > last);
    const at = untold
      .map((ask) => ask.at)
      .toSorted()
      .at(-1);
    return at === undefined ? [] : [{ untold, at }];
  };
  const needsYou = all.needsYou.filter((ask) => !others.has(ask.session ?? ""));
  // What this one asks too, or another of them, is one question.
  const told = new Set(needsYou.map(questionKey));
  const isTold = (ask: OpenAsk): boolean => {
    const key = questionKey(ask);
    return key !== null && told.has(key);
  };
  const elsewhere = [...others]
    .flatMap(untoldIn)
    .toSorted((a, b) => b.at.localeCompare(a.at))
    .flatMap(({ untold, at }) => {
      const own = untold.filter((ask) => !isTold(ask));
      for (const ask of untold) told.add(questionKey(ask));
      return own.length ? [{ text: redactProse(own[0].text), count: own.length, at }] : [];
    });
  return {
    ...all,
    needsYou,
    elsewhere,
  };
};

export type CatchUpOptions = {
  /** Null: every session of the repository. */
  session: string | null;
  /** The session that shows it, where `session` is null for the view of all; left out: a list of everything. */
  here?: string | null;
  env: NodeJS.ProcessEnv;
  /** What runs now: `runningNow`, or for a hook `runningChecks`, which waits for nothing. */
  running: RunningReader;
  /** Count from here (epoch ms) instead of the day the person was last here. */
  since?: number | null;
  now?: number;
  /** Another ledger file than the repository's own. */
  ledger?: string;
  /** The person said at this time (epoch ms) that they leave, and is back now, whatever they typed meanwhile. */
  left?: number;
  /** When they came back (epoch ms), where that was some messages ago. */
  came?: number;
  /** Give up at this time (epoch ms). */
  until?: number;
  /** The person is back with this very message. */
  isReturn?: boolean;
  /** When all work of the agents ended at once (epoch ms); the start of the machine when left out. */
  stops?: readonly number[];
};

/** No agent works through a restart of the machine. */
export const bootedAt = (): number => Date.now() - os.uptime() * 1000;

/** Empty, beside the ledger; its mtime is when a catch-up last showed in this repository. */
export const shownStamp = (store: string): string =>
  path.join(store, "hooks", "catch-up.last-shown");

type Read = { build: (session: string | null, here?: string | null) => CatchUp };

const readWork = (cwd: string, options: CatchUpOptions): LedgerResult<Read> => {
  const { env, since = null, now = Date.now(), until = Number.POSITIVE_INFINITY } = options;
  const { stops = [bootedAt()] } = options;
  const file = options.ledger ? { ok: true as const, value: options.ledger } : ledgerPath(cwd);
  if (!file.ok) return file;
  // One more day than what is counted finds the pieces that began before it.
  const wanted = (seen: readonly number[]): number => {
    if (since !== null) return since - DAY_MS;
    const absence = absenceOf(seen, options.came ?? now, options.left);
    if (absence) return dayOf(absence.from) - DAY_MS;
    const here = seen.length > 0 && now - seen[0] > 2 * AWAY_MS;
    return here ? dayOf(now) - DAY_MS : now - UNSEEN_MS;
  };
  const read = recentWork(file.value, now, wanted, byFact, until);
  if (!read.ok) return read;
  const running = options.running(cwd, env);
  const shown = fs.statSync(shownStamp(path.dirname(path.dirname(file.value))), {
    throwIfNoEntry: false,
  });
  // Who is back at this moment was told nothing yet.
  const back = options.isReturn ? now : (shown?.mtimeMs ?? now);
  return {
    ok: true,
    value: {
      build: (session, here = session) =>
        build(cwd, read.value, running, {
          session,
          here,
          back,
          since,
          now,
          until,
          stops,
          left: options.left,
          came: options.came,
          isReturn: options.isReturn,
          env,
        }),
    },
  };
};

/** What the person or the agent has to know now, from one pass over the ledger. */
export const readCatchUp = (cwd: string, options: CatchUpOptions): LedgerResult<CatchUp> => {
  const read = readWork(cwd, options);
  return read.ok ? { ok: true, value: read.value.build(options.session, options.here) } : read;
};

/**
 * Whether something the person has to know came while they were away; a question they probably read does
 * not count alone, nor does work when they were told a moment ago (`isShort`).
 */
const hasNews = (
  { view, away, decided, done, needsYou, leftOut, elsewhere }: CatchUp,
  isShort: boolean,
): boolean =>
  away !== null &&
  ((!isShort && away.workedMs >= WORKED_MS) ||
    [...decided, ...done.merged, ...done.released].some(({ isNew }) => isNew) ||
    leftOut.some(({ outAt }) => outAt !== undefined && ms(outAt) > ms(away.from)) ||
    [...needsYou, ...(view === "repository" ? elsewhere : [])]
      // One that they probably read is none.
      // One that came back for its day is as new as that.
      .some((ask) => {
        const at = "due" in ask && ask.due ? (ask.saidAt ?? ask.at) : ask.at;
        return ms(at) - ms(away.from) >= READ_MS;
      }));

/**
 * What to show the person who came back to `session`: `news` is null when they were not away, or
 * nothing they have to know came meanwhile (after an announced absence it is there all the same, unless a
 * look told them within half an hour before its end): the
 * session's own view, or the repository's when only others have news. `tells`: whether a view has more
 * to say than that they were away. `own`: that of the session, whatever there is.
 */
export const readReturn = (
  cwd: string,
  options: CatchUpOptions & { session: string },
  tells: (state: CatchUp) => boolean,
): LedgerResult<{ news: CatchUp | null; own: CatchUp }> => {
  const read = readWork(cwd, { ...options, isReturn: true });
  if (!read.ok) return read;
  const own = read.value.build(options.session, options.session);
  const { left, came = 0 } = options;
  const isShort = left !== undefined && came - left < AWAY_MS;
  for (const session of [options.session, null]) {
    const state = session === null ? read.value.build(null, options.session) : own;
    // A return some messages ago is over.
    if (!state.away || (options.came ?? ms(state.now)) - ms(state.away.to) > MINUTE) break;
    if (hasNews(state, isShort) && tells(state)) return { ok: true, value: { news: state, own } };
  }
  return { ok: true, value: { news: left === undefined || isShort ? null : own, own } };
};
