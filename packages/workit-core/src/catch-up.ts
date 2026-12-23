// `workit catch-up` (docs/specs/catch-up.md): one state built from the ledger
// and from what runs now, for a session or for the repository. The person's
// text (catch-up-person.ts) and the agent's (catch-up-agent.ts) both render
// this one, so they cannot disagree on what is open, running or failed.
import fs from "node:fs";
import type { Merged } from "./catch-up-done";
import { runningNow, type RunningItem } from "./catch-up-running";
import { leadOf } from "./core/live-session";
import { passes, str, type LedgerResult, type StoredRow } from "./ledger";
import { recentWork } from "./ledger-queries";
import { asksIn, byFact, type OpenAsk } from "./needs-you";

const MINUTE = 60_000;
/** Shorter than this the person was not away. */
export const AWAY_MS = 30 * MINUTE;
/** One recorded step stands for work until the next, at most this long. */
const STEP_MS = 10 * MINUTE;
/** A helper without a step for this long is not shown as running. */
const QUIET_MS = 30 * MINUTE;
const DAY_MS = 24 * 60 * MINUTE;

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
  /** The check's or the review's name. */
  name: string;
  branch: string | null;
  pr: number | null;
  head: string | null;
  at: string;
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
    /** Oldest first. */
    merged: Merged[];
    released: { tag: string; at: string; isNew: boolean }[];
    commits: number;
  };
  running: RunningItem[];
  /** Newest first. */
  trouble: Trouble[];
  /** The newest step somebody wrote down that has not landed since. */
  next: Note | null;
  /** Open PRs, oldest first: what is next when nobody wrote a step down. */
  openPrs: { pr: number; branch: string | null; title: string | null }[];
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

/** How much of an absence the recorded steps cover. */
const workIn = (rows: readonly StoredRow[], from: number, to: number) => {
  let worked = 0;
  let last: number | null = null;
  let until = from;
  const spans = rows
    .filter((row) => row.type !== "person.seen")
    .map((row) => {
      const end = ms(row.at);
      return { start: end - (typeof row.durationMs === "number" ? row.durationMs : 0), end };
    })
    .filter(({ end }) => end > from && end <= to)
    .toSorted((a, b) => a.start - b.start);
  for (const { start, end } of spans) {
    const stop = Math.min(to, end + STEP_MS);
    if (stop > until) worked += stop - Math.max(start, until);
    until = Math.max(until, stop);
    last = Math.max(last ?? 0, end);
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

/** The newest result of each check, review and PR, where it is a failure. */
const failuresIn = (rows: readonly StoredRow[]): Omit<Trouble, "inHand">[] => {
  const last = new Map<string, Omit<Trouble, "inHand"> | null>();
  const voided = new Set(
    rows.flatMap((row) => (row.type === "verdict.voided" ? [str(row.target)] : [])),
  );
  const settle = (row: StoredRow, kind: Trouble["kind"], name: string, failed: boolean): void => {
    const key = [kind, name, kind === "ci" ? row.pr : row.branch].join("\0");
    last.delete(key);
    last.set(
      key,
      failed
        ? {
            kind,
            name,
            branch: row.branch,
            pr: row.pr ?? null,
            head: row.head,
            at: row.at,
            id: row.id,
          }
        : null,
    );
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
  return [...last.values()].flatMap((each) => (each ? [each] : [])).toReversed();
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
  checks: readonly RunningItem[],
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
    const busy = checks.some((each) => each.branch === branch);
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

/** The state from its rows (oldest first): no file, clock or process is asked here but whether a worktree is there. */
const build = (input: {
  rows: readonly StoredRow[];
  asks: { open: OpenAsk[]; expired: OpenAsk[] };
  processes: readonly RunningItem[];
  /** The rows start here, not at the ledger's start. */
  from: string | null;
  session: string | null;
  since: number | null;
  now: number;
}): CatchUp => {
  const { session, now, since } = input;
  const lead = session && leadOf(session);
  const own = (of: string | null): boolean => lead === null || (of !== null && leadOf(of) === lead);
  const rows = input.rows.filter((row) => own(row.actor.session));
  const seen = rows.flatMap((row) =>
    row.type === "person.seen" && ms(row.at) <= now ? [ms(row.at)] : [],
  );
  const absence = since === null ? lastAbsence(seen, now) : null;
  const here = since ?? absence?.from ?? null;
  const first = rows[0] ? ms(rows[0].at) : now;
  // A session from its start; a repository from the day the person was last here.
  const wanted = since ?? (session ? first : dayOf(here ?? now));
  const start = Math.max(wanted, input.from ? ms(input.from) : 0);
  const counted = (at: string): boolean => ms(at) >= start && ms(at) <= now;
  const isNew = (at: string): boolean => here !== null && ms(at) > here;

  // Whoever merged it: another session's merge ends this one's piece too.
  const ended = endings(input.rows);
  const over = (branch: string | null, at: string): boolean =>
    branch !== null && (ended.get(branch) ?? "") > at;
  const processes = input.processes.filter((each) => own(each.session));
  const running = [...piecesIn(rows, ended, processes, now), ...processes].toSorted((a, b) =>
    a.since.localeCompare(b.since),
  );
  const merged = mergesIn(rows);
  const known = new Set(merged.map(({ pr }) => pr));
  const closed = new Set(
    input.rows.flatMap((row) =>
      row.type === "pr.status" && row.state !== "open" ? [row.pr] : [mergedPr(row)],
    ),
  );
  const openPrs = new Map(
    rows.flatMap((row) =>
      row.type === "pr.created" && row.pr !== undefined && !closed.has(row.pr) && !known.has(row.pr)
        ? [[row.pr, { pr: row.pr, branch: row.branch, title: str(row.title) }] as const]
        : [],
    ),
  );
  const step = rows.findLast(
    (row) =>
      row.type === "handoff" &&
      row.nextGiven === true &&
      str(row.next) &&
      !over(row.branch, row.at),
  );
  const replaced = new Set(rows.flatMap((row) => str(row.supersedes) ?? []));
  const work = absence && workIn(rows, absence.from, absence.to);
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
    needsYou: input.asks.open.filter((ask) => session === null || ask.session === session),
    expired: input.asks.expired.filter((ask) => session === null || ask.session === session),
    done: {
      since: iso(start),
      merged: merged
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
    trouble: failuresIn(rows)
      .filter((each) => !over(each.branch, each.at))
      .map((each) => ({
        ...each,
        inHand: each.branch !== null && running.some((item) => item.branch === each.branch),
      })),
    next: step ? noteOf(step, step.next, step.note)[0] : null,
    openPrs: [...openPrs.values()],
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

export type CatchUpOptions = {
  /** Null: every session of the repository. */
  session: string | null;
  env: NodeJS.ProcessEnv;
  /** Count from here (epoch ms), and mark all of it as new. */
  since?: number | null;
  now?: number;
};

/** What the person or the agent has to know now. Reads at most a few thousand rows. */
export const readCatchUp = (cwd: string, options: CatchUpOptions): LedgerResult<CatchUp> => {
  const { session, env, since = null, now = Date.now() } = options;
  const seen: number[] = [];
  // A repository's view starts with the day the person was last here; one more
  // day finds the pieces that began before it. A session's goes to its start.
  const enough = (row: StoredRow): boolean => {
    if (since !== null) return ms(row.at) < since - DAY_MS;
    if (session !== null) return false;
    if (row.type === "person.seen" && ms(row.at) <= now) seen.unshift(ms(row.at));
    const here = seen.length ? (lastAbsence(seen, now)?.from ?? null) : null;
    if (here !== null) return ms(row.at) < dayOf(here) - DAY_MS;
    return seen.length > 0 && now - seen[0] > AWAY_MS * 2 && ms(row.at) < dayOf(now) - DAY_MS;
  };
  const read = recentWork(cwd, enough, byFact);
  if (!read.ok) return read;
  const { rows, asks, from } = read.value;
  return {
    ok: true,
    value: build({
      rows,
      asks: asksIn(asks),
      processes: runningNow(cwd, env),
      from,
      session,
      since,
      now,
    }),
  };
};
