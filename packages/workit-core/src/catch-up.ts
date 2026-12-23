// `workit catch-up` (docs/specs/catch-up.md): one state built from the ledger
// and from what runs now, for a session or for the repository. The person's
// text (catch-up-person.ts) and the agent's (catch-up-agent.ts) both render
// this one, so they cannot disagree on what is open, running or failed.
import fs from "node:fs";
import { pieceName, readTitle, type Merged } from "./catch-up-done";
import { runningNow, type RunningItem } from "./catch-up-running";
import { leadOf } from "./core/live-session";
import { gitRun, readFanout } from "./fanout";
import {
  STRONG_RESULTS,
  branchHold,
  ledgerPath,
  passes,
  str,
  type LedgerResult,
  type StoredRow,
} from "./ledger";
import { recentWork, type RecentWork } from "./ledger-queries";
import { asksIn, byFact, type OpenAsk } from "./needs-you";

const MINUTE = 60_000;
/** Shorter than this the person was not away. */
export const AWAY_MS = 30 * MINUTE;
/** One recorded step stands for work until the next, at most this long. */
const STEP_MS = 10 * MINUTE;
/** A helper without a step for this long is not shown as running. */
const QUIET_MS = 30 * MINUTE;
const HOUR_MS = 60 * MINUTE;
const DAY_MS = 24 * HOUR_MS;
/** As far back as it looks for a sign of the person. */
const UNSEEN_MS = 7 * DAY_MS;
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
  kind: "check" | "review" | "ci";
  /** What it is about, in words. */
  title: string;
  /** The check's or the review's name. */
  name: string;
  branch: string;
  pr: number | null;
  head: string;
  at: string;
  /** Its first failure since it last passed. */
  since: string;
  /** The ledger row. */
  id: string;
  /** Somebody is at work on the same branch. */
  inHand: boolean;
};

type Note = { id: string; at: string; branch: string | null; text: string; why: string | null };

export type CatchUp = {
  view: "session" | "repository";
  session: string | null;
  now: string;
  /** The person's last absence, when they are just back or not back yet. */
  away: Away | null;
  needsYou: OpenAsk[];
  /** Guesses no answer repeated; counted, listed only when asked for. */
  expired: OpenAsk[];
  done: {
    /** Where the count starts. */
    since: string;
    /** The ledger was not read as far back as wanted: there may be more before `since`. */
    cut: boolean;
    /** Oldest first. */
    merged: Merged[];
    released: { tag: string; at: string; isNew: boolean }[];
    commits: number;
  };
  /** `title`: what the piece is about, in words; null on the trunk. */
  running: (RunningItem & { title: string | null })[];
  /** Newest first. */
  trouble: Trouble[];
  /** The newest step somebody wrote down that has not landed since. */
  next: Note | null;
  /** PRs whose recorded checks and independent review passed at the head they still have. */
  ready: { pr: number; branch: string; title: string }[];
  /** Orders to the helpers that are still at work. */
  rules: Note[];
  /** Decisions and rulings of pieces that have not landed, newest first. */
  decisions: Note[];
};

const ms = (at: string): number => Date.parse(at);
const iso = (at: number): string => new Date(at).toISOString();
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

/** How much of an absence the steps that ended at `ends` cover. */
const workIn = (ends: readonly number[], from: number, to: number) => {
  let worked = 0;
  let last: number | null = null;
  let until = from;
  for (const end of ends.filter((each) => each > from && each <= to).toSorted((a, b) => a - b)) {
    const stop = Math.min(to, end + STEP_MS);
    worked += stop - Math.max(end, until);
    until = stop;
    last = end;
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

const mergesIn = (rows: readonly StoredRow[]): Omit<Merged, "isNew">[] => {
  const merges = new Map<number, Omit<Merged, "isNew">>();
  const subjects = new Map<string, string>();
  for (const row of rows) {
    if (row.type === "commit.recorded" && row.branch && str(row.subject))
      // The first commit names the piece; later ones answer reviews.
      if (!subjects.has(row.branch)) subjects.set(row.branch, String(row.subject));
    const pr = mergedPr(row);
    if (pr === null) continue;
    const known = merges.get(pr);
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
  for (const row of rows)
    if (
      row.branch &&
      (mergedPr(row) !== null ||
        (row.type === "pr.status" && row.state === "closed") ||
        row.type === "fanout.worktree.released" ||
        row.type === "cleanup.removed")
    )
      ended.set(row.branch, row.at);
  return ended;
};

type Failure = Omit<Trouble, "inHand" | "title">;

/** The newest result of each check, review and PR, where it is a failure. */
const failuresIn = (rows: readonly StoredRow[], voided: ReadonlySet<unknown>): Failure[] => {
  const last = new Map<string, Failure | null>();
  const settle = (row: StoredRow, kind: Trouble["kind"], name: string, failed: boolean): void => {
    if (!row.branch || !row.head) return;
    const { branch, head, at, id, pr = null } = row;
    const key = [kind, name, kind === "ci" ? pr : branch].join("\0");
    const since = last.get(key)?.since ?? at;
    last.delete(key);
    last.set(key, failed ? { kind, name, branch, pr, head, at, since, id } : null);
  };
  for (const row of rows) {
    // A name given for one run may never come again: only a configured check has a later pass.
    if (row.type === "check" && byCli(row) && row.configured === true && str(row.name)) {
      if (row.result !== "interrupted")
        settle(row, "check", String(row.name), row.result !== "passed");
    } else if (row.type === "verdict" && !voided.has(row.id))
      settle(row, "review", str(row.kind) ?? "review", !passes(String(row.result)));
    else if (row.type === "pr.status" && byCli(row) && row.pr !== undefined)
      settle(row, "ci", "ci", row.state === "open" && row.checks === "failing");
  }
  return [...last.values()].flatMap((each) => each ?? []).toReversed();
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

/** The middle of how long earlier pieces took from their worktree to their merge; null with fewer than three. */
const usualPiece = (rows: readonly StoredRow[]): number | null => {
  const started = new Map<string, number>();
  const took: number[] = [];
  for (const row of rows) {
    if (!row.branch) continue;
    if (row.type === "fanout.worktree.created") started.set(row.branch, ms(row.at));
    const from = started.get(row.branch);
    if (from === undefined || mergedPr(row) === null) continue;
    took.push(ms(row.at) - from);
    started.delete(row.branch);
  }
  return took.length < 3 ? null : took.toSorted((a, b) => a - b)[took.length >> 1];
};

/** The helpers' pieces that are not over and had a step, or a check that runs, lately. */
const piecesIn = (
  rows: readonly StoredRow[],
  ended: ReadonlyMap<string, string>,
  live: readonly RunningItem[],
  now: number,
): RunningItem[] => {
  const lastStep = new Map<string, number>();
  const pieces = new Map<string, StoredRow>();
  for (const row of rows) {
    if (!row.branch) continue;
    lastStep.set(row.branch, ms(row.at));
    if (row.type === "fanout.worktree.created") pieces.set(row.branch, row);
  }
  const usualMs = usualPiece(rows);
  return [...pieces].flatMap(([branch, row]): RunningItem[] => {
    const dir = str(row.path);
    if ((ended.get(branch) ?? "") > row.at || !dir || !fs.existsSync(dir)) return [];
    const busy = live.some((each) => each.branch === branch);
    if (!busy && now - (lastStep.get(branch) ?? 0) > QUIET_MS) return [];
    return [
      {
        kind: "work",
        name: str(row.slice) ?? branch,
        branch,
        session: row.actor.session,
        since: row.at,
        usualMs,
        ref: dir,
        cwd: dir,
      },
    ];
  });
};

const noteOf = (row: StoredRow, text: unknown, why: unknown): Note[] => {
  const words = str(text)?.trim();
  return words ? [{ id: row.id, at: row.at, branch: row.branch, text: words, why: str(why) }] : [];
};

/** What is left of the orders: not cleared, and of a fanout with a piece that is not over. */
const rulesIn = (rows: readonly StoredRow[], ended: ReadonlyMap<string, string>): Note[] => {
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
  // Two fanouts may have the same order.
  const texts = new Map(
    active
      .filter((order) => alive.has(str(order.fanout)))
      .flatMap((order) => noteOf(order, order.what, null))
      .map((note) => [note.text, note]),
  );
  return [...texts.values()].toReversed();
};

/** The commit each branch ends at, of one git call: the local one, else origin's. */
const branchTips = (cwd: string): Map<string, string> => {
  const format = "--format=%(objectname) %(refname)";
  const refs = gitRun(cwd, ["for-each-ref", format, "refs/remotes/origin", "refs/heads"]);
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

/** The first sentence of a slice's goal. */
const goalOf = (cwd: string, fanout: unknown, branch: string): string | null => {
  const plan = str(fanout) ? readFanout(cwd, String(fanout)) : null;
  const goal = plan?.ok && plan.data?.slices.find((slice) => slice.branch === branch)?.goal;
  return (
    (goal &&
      goal
        .split(/(?<=[.!?])\s/u)[0]
        .trim()
        .replace(/\.$/u, "")) ||
    null
  );
};

const build = (
  cwd: string,
  read: RecentWork,
  processes: readonly RunningItem[],
  { session, since, now }: { session: string | null; since: number | null; now: number },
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
  const absence = since === null ? lastAbsence(read.seen, now) : null;
  const here = absence?.from ?? null;
  // From the day the person was last here.
  const wanted = since ?? dayOf(here ?? now);
  const start = Math.max(wanted, read.from ?? 0);
  const counted = (at: string): boolean => ms(at) >= start;
  const isNew = (at: string): boolean => here !== null && ms(at) > here;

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
  /** Whether `branch` still ends at `head`; one that git does not have is gone. */
  const atTip = (branch: string, head: string | null): boolean => {
    tips ??= branchTips(cwd);
    return head !== null && tips.get(branch) === head;
  };
  /** A piece in words; the branch's name is the last way. */
  const nameOf = (branch: string): string => {
    const of = byBranch.get(branch) ?? [];
    const title = str(of.findLast((row) => str(row.title))?.title);
    if (title) return readTitle({ title, branch, pr: 0 }).text;
    const made = of.findLast((row) => row.type === "fanout.worktree.created");
    return goalOf(cwd, made?.fanout, branch) ?? pieceName(branch) ?? branch;
  };

  const live = processes.filter((each) => own(each.session));
  const running = [...piecesIn(rows, ended, live, now), ...live]
    .toSorted((a, b) => ms(a.since) - ms(b.since))
    .map((item) => ({
      ...item,
      title: item.branch && !TRUNK.test(item.branch) ? nameOf(item.branch) : null,
    }));
  const inHand = (branch: string): boolean => running.some((item) => item.branch === branch);
  const step = rows.findLast(
    (row) =>
      row.type === "handoff" &&
      row.nextGiven === true &&
      str(row.next) &&
      !over(row.branch, row.at),
  );
  const replaced = new Set(rows.flatMap((row) => str(row.supersedes) ?? []));
  const ends = [
    ...rows.flatMap((row) =>
      row.type === "person.seen" || row.type === "check" ? [] : [ms(row.at)],
    ),
    ...read.checkedAt,
  ];
  const work = absence && workIn(ends, absence.from, absence.to);
  return {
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
          (work.last !== null && absence.to - work.last <= STEP_MS),
      },
    ...waiting(read.asks, session),
    done: {
      since: iso(start),
      cut: start > wanted,
      merged: mergesIn(rows)
        .filter(({ at }) => counted(at))
        .map((each) => ({ ...each, isNew: isNew(each.at) })),
      released: rows.flatMap((row) =>
        row.type === "released" && counted(row.at) && str(row.tag)
          ? [{ tag: String(row.tag), at: row.at, isNew: isNew(row.at) }]
          : [],
      ),
      commits: rows.filter((row) => row.type === "commit.recorded" && counted(row.at)).length,
    },
    running,
    trouble: failuresIn(rows, voided)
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
    next: step ? noteOf(step, step.next, step.note)[0] : null,
    ready: readyIn(read.rows, byBranch, voided, now)
      .filter(({ branch, head }) => !inHand(branch) && atTip(branch, head))
      .map(({ pr, branch }) => ({ pr, branch, title: nameOf(branch) })),
    rules: rulesIn(rows, ended),
    decisions: rows
      .filter(
        (row) =>
          (row.type === "ruling" || row.type === "decision") &&
          !replaced.has(row.id) &&
          !over(row.branch, row.at),
      )
      .toReversed()
      .flatMap((row) => noteOf(row, row.what, row.why)),
  };
};

/** What waits for the person, of `session` or of all. */
const waiting = (rows: readonly StoredRow[], session: string | null) => {
  const { open, expired } = asksIn(rows);
  const own = (asks: OpenAsk[]) =>
    session === null ? asks : asks.filter((ask) => ask.session === session);
  return { needsYou: own(open), expired: own(expired) };
};

export type CatchUpOptions = {
  /** Null: every session of the repository. */
  session: string | null;
  env: NodeJS.ProcessEnv;
  /** Count from here (epoch ms) instead of the day the person was last here. */
  since?: number | null;
  now?: number;
  /** Another ledger file than the repository's own. */
  ledger?: string;
};

/** What the person or the agent has to know now, from one pass over the ledger. */
export const readCatchUp = (cwd: string, options: CatchUpOptions): LedgerResult<CatchUp> => {
  const { session, env, since = null, now = Date.now() } = options;
  const file = options.ledger ? { ok: true as const, value: options.ledger } : ledgerPath(cwd);
  if (!file.ok) return file;
  // One more day than what is counted finds the pieces that began before it.
  const wanted = (seen: readonly number[]): number => {
    if (since !== null) return since - DAY_MS;
    const absence = lastAbsence(seen, now);
    if (absence) return dayOf(absence.from) - DAY_MS;
    const here = seen.length > 0 && now - seen[0] > 2 * AWAY_MS;
    return here ? dayOf(now) - DAY_MS : now - UNSEEN_MS;
  };
  const read = recentWork(file.value, now, wanted, byFact);
  if (!read.ok) return read;
  return {
    ok: true,
    value: build(cwd, read.value, runningNow(cwd, env), { session, since, now }),
  };
};
