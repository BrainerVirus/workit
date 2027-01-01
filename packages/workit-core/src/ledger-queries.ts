// What Workit asks of its ledger, one function per question. A caller names
// what it wants and gets those rows; where they are kept and how they are found
// stays in ledger-file.ts, so a store with an index can answer the same
// questions later. No query returns the whole ledger.
//
// A query that answers with ReadRows numbers them (`seq`) and marks superseded
// ones. One that answers with StoredRows reads the newest lines first and knows
// neither, which is why it is cheap: use it where the row itself is the answer.
import fs from "node:fs";
import { remoteKey } from "./core/remotes";
import { redactRemote } from "./git/rev";
import {
  newestRows,
  readLedgerTail,
  selectRows,
  tailListAt,
  type LedgerIndex,
  type Place,
  type TailListResult,
  type Want,
} from "./ledger-file";
import {
  HOLD_DECIDERS,
  PR_ROW_TYPES,
  branchHold,
  err,
  ledgerPath,
  type LedgerRead,
  type LedgerResult,
  type ReadRow,
  type StoredRow,
  type UnverifiedRow,
} from "./ledger";

const select = (
  cwd: string,
  choose: (index: LedgerIndex) => Iterable<number>,
  integrity = false,
): LedgerResult<LedgerRead> => {
  const file = ledgerPath(cwd);
  return file.ok ? selectRows(cwd, file.value, integrity, choose) : file;
};

const rowsOf = (read: LedgerResult<LedgerRead>): LedgerResult<ReadRow[]> =>
  read.ok ? { ok: true, value: read.value.rows } : read;

/** The numbers of the rows whose place passes `test`. */
const where =
  (test: (place: Place) => boolean) =>
  ({ places }: LedgerIndex): number[] =>
    places.flatMap((place, at) => (test(place) ? [at + 1] : []));

const ofTypes = (...types: string[]) => where((place) => types.includes(place.type));

/** The rows matching `want` that `test` accepts, newest first, at most `limit`. */
const scan = (
  cwd: string,
  want: Want,
  test: (row: StoredRow) => boolean,
  limit?: number,
): LedgerResult<StoredRow[]> => {
  const file = ledgerPath(cwd);
  return file.ok ? newestRows(file.value, want, test, limit) : file;
};

const newest = (
  cwd: string,
  want: Want,
  test: (row: StoredRow) => boolean,
): LedgerResult<StoredRow | null> => {
  const read = scan(cwd, want, test, 1);
  return read.ok ? { ok: true, value: read.value[0] ?? null } : read;
};

/** Every matching row, oldest first. */
const every = (cwd: string, want: Want): LedgerResult<StoredRow[]> => {
  const read = scan(cwd, want, () => true);
  return read.ok ? { ok: true, value: read.value.toReversed() } : read;
};

const byCli = (row: StoredRow): boolean => row.observer === "workit_cli";

// ---------------------------------------------------------------------------
// verdicts

/** What `checkVerdicts` reads of any branch: verdicts and voids, who authored, and restacks. */
const JUDGING: ReadonlySet<string> = new Set([
  "verdict",
  "verdict.voided",
  "commit.recorded",
  "task.opened",
  "stack.restacked",
]);

/**
 * Where an imported verdict (#311) ranks depends on the newest row of any type
 * recorded at or before it, so that row (and any of the same instant) comes too.
 */
const anchors = ({ places }: LedgerIndex, imported: readonly number[]): number[] =>
  imported.flatMap((seq) => {
    const at = Math.min(places[seq - 1].at, Date.now());
    const found: number[] = [];
    for (let other = seq - 1; other > 0; other -= 1) {
      const place = places[other - 1];
      if (place.mirrored || !(place.at <= at)) continue;
      found.push(other);
      if (place.at < at) break;
    }
    return found;
  });

const ascending = (numbers: Iterable<number>): number[] =>
  [...new Set(numbers)].toSorted((a, b) => a - b);

const judging = (index: LedgerIndex): number[] => {
  const chosen = where(
    (place) => JUDGING.has(place.type) || place.chain.integrity === "unverified",
  )(index);
  const imported = chosen.filter((seq) => index.places[seq - 1].mirrored);
  return ascending([...chosen, ...anchors(index, imported)]);
};

/**
 * The rows `checkVerdicts` and the gates judge with, their place in the hash
 * chain included. Of every branch: a rename moves a branch's rows to its new
 * name, and only git knows it.
 */
export const verdictRows = (cwd: string): LedgerResult<ReadRow[]> =>
  rowsOf(select(cwd, judging, true));

/** verdictRows of another repository's ledger file. */
export const verdictRowsAt = (repo: string, file: string): LedgerResult<ReadRow[]> =>
  rowsOf(selectRows(repo, file, true, judging));

/** The verdicts with `ids` that came from the verdict mirror, with the rows their rank is read against. */
export const importedRows = (
  cwd: string,
  file: string,
  ids: ReadonlySet<string>,
): LedgerResult<ReadRow[]> =>
  rowsOf(
    selectRows(cwd, file, true, (index) => {
      const imported = [...ids].flatMap((id) => index.ids.get(id) ?? []);
      return ascending([...imported, ...anchors(index, imported)]);
    }),
  );

/** The rows outside the hash chain, and why; none when the ledger cannot be read. */
export const unverifiedRows = (cwd: string): UnverifiedRow[] => {
  const read = select(cwd, () => [], true);
  return read.ok ? (read.value.integrity?.unverified ?? []) : [];
};

/** The rows of `types` in a per-user store: a verdict mirror, or the set verdicts. */
export const storeRows = (
  cwd: string,
  file: string,
  types: readonly string[],
): LedgerResult<ReadRow[]> => rowsOf(selectRows(cwd, file, true, ofTypes(...types)));

/** The verdicts the user voided. */
export const voidRows = (cwd: string): LedgerResult<ReadRow[]> =>
  rowsOf(select(cwd, ofTypes("verdict.voided")));

/** Rows needed to compute branch review rounds, escalations and decider resets (#1261). */
const REVIEW_HISTORY_TYPES: ReadonlySet<string> = new Set([
  "verdict",
  "verdict.voided",
  "decision",
  "ruling",
  "pr.merged",
]);

/** Chained history rows for review round counting and recheck planning (#1261). */
export const reviewHistoryRows = (cwd: string): LedgerResult<ReadRow[]> =>
  rowsOf(
    select(
      cwd,
      where(
        (place) => REVIEW_HISTORY_TYPES.has(place.type) || place.chain.integrity === "unverified",
      ),
      true,
    ),
  );

// ---------------------------------------------------------------------------
// one row

/** The row a `--supersedes` value names: an id, or the row number `ledger list` prints (`#12` or `12`). */
export const rowNamed = (cwd: string, value: string): LedgerResult<ReadRow | null> => {
  const read = select(cwd, ({ ids, places }) => {
    const seq = ids.get(value) ?? Number(/^#?(\d+)$/.exec(value.trim())?.[1] ?? 0);
    return places[seq - 1] ? [seq] : [];
  });
  return read.ok ? { ok: true, value: read.value.rows[0] ?? null } : read;
};

/** Whether any row is on `branch` (at `head`, when given). */
export const branchRecorded = (
  cwd: string,
  branch: string,
  head?: string,
): LedgerResult<boolean> => {
  const file = ledgerPath(cwd);
  if (!file.ok) return file;
  const read = readLedgerTail(file.value, {
    branch,
    ...(head === undefined ? {} : { heads: [head] }),
    limit: 1,
  });
  return read.ok ? { ok: true, value: read.value.length > 0 } : read;
};

// ---------------------------------------------------------------------------
// checks

/** The `workit check` runs on any of `heads`. */
export const checksAt = (cwd: string, heads: readonly string[]): LedgerResult<StoredRow[]> =>
  every(cwd, { types: ["check"], heads });

/**
 * The CLI `workit check` runs on `branch` since the newest `pr.merged` row on
 * that branch (so a reused branch name starts fresh), oldest first.
 */
export const checksOnBranch = (cwd: string, branch: string): LedgerResult<StoredRow[]> => {
  const read = scan(cwd, { types: ["check", "pr.merged"], branch }, byCli);
  if (!read.ok) return read;
  const recent: StoredRow[] = [];
  for (const row of read.value) {
    if (row.type === "pr.merged") break;
    recent.push(row);
  }
  return { ok: true, value: recent.toReversed() };
};

/** The check runs a verdict on `branch` is held to: the branch's, and the ones it cites by id. */
export const checksForVerdict = (
  cwd: string,
  branch: string,
  cited: readonly string[],
): LedgerResult<ReadRow[]> =>
  rowsOf(
    select(cwd, (index) => {
      const refs = new Set([
        ...cited.flatMap((id) => index.ids.get(id) ?? []),
        ...index.repeats.flatMap(({ id, seq }) => (cited.includes(id) ? [seq] : [])),
      ]);
      return index.places.flatMap((place, at) =>
        place.type === "check" && (place.branch === branch || refs.has(at + 1)) ? [at + 1] : [],
      );
    }),
  );

/** The newest finished CLI run of check `name` on the exact tree `tree` that `same` accepts. */
export const newestCheckOnTree = (
  cwd: string,
  name: string,
  tree: string,
  same: (row: StoredRow) => boolean,
): LedgerResult<StoredRow | null> =>
  newest(
    cwd,
    { types: ["check"], text: tree },
    (row) =>
      row.tree === tree &&
      row.name === name &&
      row.result !== "interrupted" &&
      byCli(row) &&
      same(row),
  );

// ---------------------------------------------------------------------------
// decisions, orders and holds

/** The recorded decisions, and how many damaged lines the ledger has (one may have been a decision). */
export const decisionRows = (cwd: string): LedgerResult<LedgerRead> =>
  select(cwd, ofTypes("decision"));

/** Standing orders and their clears, of every fanout. */
export const standingRows = (cwd: string): LedgerResult<ReadRow[]> =>
  rowsOf(select(cwd, ofTypes("standing", "standing.cleared")));

/** `branchHold` read from the end: the newest row that can start or end a hold decides alone. */
export const liveHold = (cwd: string, branch: string): LedgerResult<StoredRow | null> => {
  const last = newest(cwd, { types: [...HOLD_DECIDERS], branch }, byCli);
  return last.ok ? { ok: true, value: last.value && branchHold([last.value], branch) } : last;
};

/** The worktree a `worktree.bound` row last bound this subagent to. */
export const boundWorktree = (cwd: string, session: string, agentId: string): string | null => {
  const last = newest(
    cwd,
    { types: ["worktree.bound"], text: agentId },
    (row) =>
      row.actor.session === session &&
      row.actor.agentId === agentId &&
      typeof row.worktree === "string",
  );
  return last.ok ? ((last.value?.worktree as string | undefined) ?? null) : null;
};

/** The skills `session` loaded. */
export const loadedSkills = (cwd: string, session: string): Set<string> => {
  const read = scan(cwd, { types: ["skill.loaded"], text: session }, () => true);
  return new Set(
    (read.ok ? read.value : []).flatMap((row) =>
      row.actor.session === session && typeof row.skill === "string" ? [row.skill] : [],
    ),
  );
};

// ---------------------------------------------------------------------------
// commits, pushes, PRs, issues and releases

/** The newest `commit.recorded` row that names commit `sha`. */
export const commitRow = (cwd: string, sha: string): LedgerResult<StoredRow | null> =>
  newest(
    cwd,
    { types: ["commit.recorded"], text: sha },
    (row) => row.sha === sha || row.head === sha,
  );

/** The head of the newest push of `branch` that moved the remote ref. */
export const lastPushedHead = (cwd: string, branch: string): string | null => {
  const read = newest(
    cwd,
    { types: ["push.verified"], branch },
    (row) => row.pushed === true && byCli(row) && Boolean(row.head),
  );
  return read.ok ? (read.value?.head ?? null) : null;
};

/** The newest `pr.status` the CLI recorded for a PR. */
export const lastPrStatus = (
  cwd: string,
  pr: { number: number; repo: string },
): LedgerResult<StoredRow | null> =>
  newest(
    cwd,
    { types: ["pr.status"], text: pr.repo },
    (row) => byCli(row) && row.pr === pr.number && row.repo === pr.repo,
  );

/** The CLI's `pr.status` rows for a head that verify in the hash chain, oldest first. */
export const prStatusesAt = (cwd: string, head: string): LedgerResult<ReadRow[]> => {
  const read = rowsOf(
    select(
      cwd,
      where((place) => place.type === "pr.status" && place.head === head && chained(place)),
      true,
    ),
  );
  return read.ok ? { ok: true, value: read.value.filter(byCli) } : read;
};

const chained = (place: Place): boolean => place.chain.integrity !== "unverified";

/** The CLI's merge rows (`pr.merged`, and the intent before it) that verify in the hash chain, oldest first. */
export const mergeRows = (cwd: string): LedgerResult<ReadRow[]> => {
  const read = rowsOf(
    select(
      cwd,
      where(
        (place) =>
          (place.type === "pr.merged" || place.type === "pr.merge.intent") && chained(place),
      ),
      true,
    ),
  );
  return read.ok ? { ok: true, value: read.value.filter(byCli) } : read;
};

/** The CLI's recorded risks, and the merges that end them, of every branch, that verify in the hash chain, oldest first. */
export const riskRows = (cwd: string): LedgerResult<ReadRow[]> => {
  const read = rowsOf(
    select(
      cwd,
      where(
        (place) => (place.type === "policy.judged" || place.type === "pr.merged") && chained(place),
      ),
      true,
    ),
  );
  return read.ok ? { ok: true, value: read.value.filter(byCli) } : read;
};

/** The CLI's newest `pr.merged` row for a PR. */
export const lastMergeOf = (cwd: string, pr: number): StoredRow | null => {
  const read = newest(cwd, { types: ["pr.merged"] }, (row) => row.pr === pr && byCli(row));
  return read.ok ? read.value : null;
};

/** CLI-observed rows that record a merged PR, oldest first; empty when the ledger cannot be read. */
export const mergedPrHistory = (cwd: string): StoredRow[] => {
  const read = every(cwd, {
    types: ["pr.merged", "pr.merge.verified", "pr.status", "delivery.verified"],
  });
  if (!read.ok) return [];
  return read.value.filter(
    (row) =>
      byCli(row) &&
      typeof row.pr === "number" &&
      (row.type === "pr.merged" ||
        row.type === "pr.merge.verified" ||
        (row.type === "pr.status" && row.state === "merged") ||
        (row.type === "delivery.verified" && row.expect === "merged")),
  );
};

/** Verdict rows matching `ids`, indexed by id; empty when the ledger cannot be read. */
export const verdictRowsByIds = (cwd: string, ids: ReadonlySet<string>): Map<string, StoredRow> => {
  const out = new Map<string, StoredRow>();
  if (!ids.size) return out;
  const read = every(cwd, { types: ["verdict"] });
  if (!read.ok) return out;
  for (const row of read.value) if (ids.has(row.id)) out.set(row.id, row);
  return out;
};

/** Merges and verified deliveries on any of `branches`, oldest first. */
export const deliveryRows = (cwd: string, branches: ReadonlySet<string>): LedgerResult<ReadRow[]> =>
  rowsOf(
    select(
      cwd,
      where(
        ({ type, branch }) =>
          (type === "pr.merged" || type === "delivery.verified") &&
          branch !== null &&
          branches.has(branch),
      ),
    ),
  );

/** The `pr.gate` rows on a branch's head. */
export const gateRows = (cwd: string, branch: string, head: string | null): ReadRow[] => {
  const read = select(
    cwd,
    where((place) => place.type === "pr.gate" && place.branch === branch && place.head === head),
    true,
  );
  return read.ok ? read.value.rows : [];
};

/** The branch the CLI's PR rows name for a PR; null when none does. */
export const branchOfPr = (cwd: string, pr: number): string | null => {
  const read = newest(
    cwd,
    { types: [...PR_ROW_TYPES] },
    (row) => row.pr === pr && Boolean(row.branch) && byCli(row),
  );
  return read.ok ? (read.value?.branch ?? null) : null;
};

/** The `pr.linked` rows, oldest first. */
export const linkRows = (cwd: string): LedgerResult<StoredRow[]> =>
  every(cwd, { types: ["pr.linked"] });

/** The newest `issue.commented` row for a comment body that `same` accepts. */
export const commentedBefore = (
  cwd: string,
  bodyHash: string,
  same: (row: StoredRow) => boolean,
): StoredRow | null => {
  const read = newest(
    cwd,
    { types: ["issue.commented"], text: bodyHash },
    (row) => row.bodyHash === bodyHash && same(row),
  );
  return read.ok ? read.value : null;
};

/** This repository's `release.*` rows, oldest first; none when the ledger cannot be read. */
export const releaseRows = (cwd: string): StoredRow[] => {
  const file = ledgerPath(cwd);
  if (!file.ok) return [];
  const read = readLedgerTail(file.value, { typePrefix: "release." });
  return read.ok ? read.value : [];
};

/** The newest `released` row of a release tag: the one that counts after a retag. */
export const lastReleased = (cwd: string, tag: string): LedgerResult<StoredRow | null> =>
  newest(cwd, { types: ["released"] }, (row) => row.tag === tag);

/** Whether two URLs name one repository: by their keys, else (one cannot be read) by their redacted text. */
const sameRemote = (a: string, b: string): boolean => {
  const [left, right] = [remoteKey(a), remoteKey(b)];
  return left && right ? left === right : redactRemote(a) === redactRemote(b);
};

/** `commit`: null when a retag may have moved it, to `movedTo`, and no row says it did so here. */
export type PublishedTag = { commit: string } | { commit: null; movedTo: string | null };

/**
 * What this checkout knows of a release tag it pushed or retagged on the
 * remote at `url`; null when it never did (or `url` is null). It answers after
 * the tag is gone here and there. Rows of another remote say nothing about
 * this one, nor does a push that names no URL. A newer retag that names none,
 * or that never got its `release.retagged` row, leaves the commit unknown; one
 * that failed before it moved anything (`release.retag_failed`) does not count.
 */
export const publishedTag = (cwd: string, tag: string, url: string | null): PublishedTag | null => {
  if (url === null) return null;
  const ref = `refs/tags/${tag}`;
  let unsure: { movedTo: string | null } | null = null;
  // The start of a retag whose end was read just before (newest first).
  let ended = false;
  const known = (commit: string): PublishedTag =>
    unsure ? { commit: null, ...unsure } : { commit };
  for (const row of releaseRows(cwd).toReversed()) {
    const here = typeof row.url === "string" ? sameRemote(row.url, url) : null;
    const retag = row.tag === tag && row.type;
    if (retag === "release.retagged") {
      ended = true;
      const to = typeof row.to === "string" ? row.to : null;
      if (here && to) return known(to);
      if (here !== false) unsure ??= { movedTo: to };
    } else if (retag === "release.retag_failed") {
      ended = true;
    } else if (retag === "release.retag_started") {
      if (!ended && here !== false)
        unsure ??= { movedTo: typeof row.head === "string" ? row.head : null };
      ended = false;
    } else if (here && row.type === "release.pushed" && Array.isArray(row.refs)) {
      const pushed = row.refs.find((entry: { ref?: unknown } | null) => entry?.ref === ref);
      if (typeof pushed?.sha === "string") return known(pushed.sha);
    }
  }
  return null;
};

// ---------------------------------------------------------------------------
// what waits for the person

const ASK_TYPES = ["needs.asked", "needs.settled", "person.seen"] as const;
/** The rows that may say that what an ask names was merged or released. */
const FACT_TYPES = ["pr.merged", "pr.status", "delivery.verified", "released"] as const;

/** What was asked of the person in `session`, what settled it and when they wrote, oldest first. */
export const sessionAskRows = (cwd: string, session: string): LedgerResult<StoredRow[]> => {
  const read = scan(
    cwd,
    { types: ASK_TYPES, text: session },
    (row) => row.actor.session === session || row.session === session,
  );
  return read.ok ? { ok: true, value: read.value.toReversed() } : read;
};

/** Only versions up to 5.0.1 wrote these: what the person asked for, by ids alone. */
const REQUEST_TYPES = [
  "request.message",
  "request.asked",
  "request.changed",
  "request.dropped",
  "request.read",
  "request.undone",
] as const;

/** What says that a piece was begun, reviewed or landed. */
const PIECE_TYPES = [
  "commit.recorded",
  "fanout.worktree.created",
  "pr.created",
  "pr.merged",
  "pr.status",
  "delivery.verified",
  "verdict",
] as const;

/** The rows of `branches` that say how far each is, oldest first. */
export const pieceRows = (
  cwd: string,
  branches: ReadonlySet<string>,
): LedgerResult<StoredRow[]> => {
  if (!branches.size) return { ok: true, value: [] };
  const read = scan(
    cwd,
    { types: PIECE_TYPES },
    (row) => row.branch !== null && branches.has(row.branch),
  );
  return read.ok ? { ok: true, value: read.value.toReversed() } : read;
};

/** How many commits `session` and its helpers made, and pieces they began. */
export const stepCount = (cwd: string, session: string): LedgerResult<number> => {
  const read = scan(
    cwd,
    { types: ["commit.recorded", "fanout.worktree.created"], text: session },
    ({ actor }) => actor.session === session || actor.session?.startsWith(`${session}:`) === true,
  );
  return read.ok ? { ok: true, value: read.value.length } : read;
};

/** The newest next step that `session` recorded, unless its branch landed since. */
export const lastStep = (cwd: string, session: string): LedgerResult<StoredRow | null> => {
  const step = newest(
    cwd,
    { types: ["handoff"], text: session },
    (row) => row.actor.session === session && row.nextGiven === true && Boolean(row.next),
  );
  if (!step.ok || !step.value?.branch) return step;
  const { branch, at } = step.value;
  const landed = newest(
    cwd,
    { types: ["pr.merged"] },
    (row) => row.branch === branch && row.at > at,
  );
  return landed.ok && landed.value ? { ok: true, value: null } : step;
};

/** When the person last wrote a message in `session` (one a minute has a row); a `!` line says nothing. */
export const lastTyped = (cwd: string, session: string): LedgerResult<StoredRow | null> =>
  newest(
    cwd,
    { types: ["person.seen"], text: session },
    (row) => row.actor.session === session && row.answers !== false,
  );

/** Whether `branch` was pushed from here, whatever the remote has now. */
export const pushedRow = (cwd: string, branch: string): LedgerResult<StoredRow | null> =>
  newest(cwd, { types: ["push.verified", "pr.created"] }, (row) => row.branch === branch);

/** What a compaction or `--done` recorded of the decisions, lessons, rules and wishes. */
const NOTE_TYPES = ["record.kept", "record.dropped"] as const;

/** What was kept and dropped in `session`, or with null in every one, oldest first. */
export const noteRows = (cwd: string, session: string | null): LedgerResult<StoredRow[]> => {
  if (session === null) return every(cwd, { types: NOTE_TYPES });
  const read = scan(
    cwd,
    { types: NOTE_TYPES, text: session },
    (row) => row.actor.session === session || row.session === session,
  );
  return read.ok ? { ok: true, value: read.value.toReversed() } : read;
};

/** The same of every session, with the merges and releases that settle an ask by themselves. */
export const askRows = (cwd: string): LedgerResult<StoredRow[]> =>
  every(cwd, { types: [...ASK_TYPES, ...FACT_TYPES] });

/** What a session or a repository did; check runs are read apart. */
const WORK_TYPES: ReadonlySet<string> = new Set([
  ...ASK_TYPES,
  ...FACT_TYPES,
  ...NOTE_TYPES,
  "commit.recorded",
  "push.verified",
  "pr.created",
  "verdict",
  "verdict.voided",
  "branch.hold",
  "branch.hold.cleared",
  "ruling",
  "decision",
  "handoff",
  "standing",
  "standing.cleared",
  "fanout.worktree.created",
  "fanout.worktree.released",
  "cleanup.removed",
  "decided",
  "away.set",
  "away.ended",
  "helper.failed",
  "helper.taken_up",
  "helper.started",
  "helper.stopped",
]);
const ASKED: ReadonlySet<string> = new Set([...ASK_TYPES, ...FACT_TYPES]);
const NOTED: ReadonlySet<string> = new Set(NOTE_TYPES);

const DAY_MS = 24 * 60 * 60_000;
/** No catch-up reads further back than this, however large the ledger. */
const MAX_WORK_BYTES = 64 * 1024 * 1024;
/** An older failed check says nothing about now. */
const CHECK_DAYS_MS = 2 * DAY_MS;
/** Rows older than the wanted time end the read only this many in a row: one may have a wrong clock. */
const WRONG_CLOCKS = 20;
const CLOCK_SLACK_MS = 60_000;

export type RecentWork = {
  /** Every step of the work since the wanted time, oldest first, with wrong clocks put right. */
  rows: StoredRow[];
  /** Input of `asksIn`, of any age. */
  asks: StoredRow[];
  /** Input of `notesIn`, of any age. */
  notes: StoredRow[];
  /** When a check ran (epoch ms), and whose it was; most are in no row above. */
  checked: { from: number; to: number; session: string | null }[];
  /** When the person typed something (epoch ms, oldest first), of any age and session. */
  seen: number[];
  /** When the person last typed in each session (epoch ms), of any age. */
  typed: Map<string, number>;
  /** The first sign of each session that was read (epoch ms). */
  begun: Map<string, number>;
  /** When the rows start, where that is later than the wanted time. */
  from: number | null;
};

type LinePlace = { start: number; end: number };

/** Where each line of `block` with `part` in it starts and ends, first to last. */
const linesWith = (block: Buffer, part: string): LinePlace[] => {
  const found: LinePlace[] = [];
  for (let hit = block.indexOf(part); hit >= 0;) {
    const next = block.indexOf(0x0a, hit);
    const end = next < 0 ? block.length : next;
    found.push({ start: block.lastIndexOf(0x0a, hit) + 1, end });
    hit = next < 0 ? -1 : block.indexOf(part, end);
  }
  return found;
};

/** Nobody waits for the answer any more. */
const tooLate = (until: number): void => {
  if (Date.now() > until) throw new Error("it took too long");
};

/** A line as a row; null for a damaged one, and for one without an actor, as only very old rows are. */
const rowIn = (line: string): StoredRow | null => {
  try {
    const row = JSON.parse(line) as StoredRow;
    return typeof row.id === "string" && typeof row.at === "string" && row.actor ? row : null;
  } catch {
    return null;
  }
};

const TYPE = '"type":"';
const TYPE_BUF = Buffer.from(TYPE);
const MERGED_BUF = Buffer.from('"merged"');

/**
 * The steps of the work, from the end of the file back to the time `wanted`
 * names; `begin` is where in the file they start. It is asked again after each
 * `person.seen`, with all seen so far, oldest first. Only the rows it needs are
 * parsed: a line's type is looked at first. The order in the file counts, not a
 * clock alone: a row that is much older than those before it gets their time.
 */
const stepsBack = (
  fd: number,
  size: number,
  now: number,
  wanted: (seen: readonly number[]) => number,
  until: number,
) => {
  const BLOCK = 1024 * 1024;
  const rows: StoredRow[] = [];
  const times: number[] = [];
  const starts: number[] = [];
  const checked: RecentWork["checked"] = [];
  const seen: number[] = [];
  let floor = wanted(seen);
  let older = 0;

  /** How many rows in a row are older than wanted, this one included. */
  const add = (row: StoredRow, start: number): number => {
    const last = times.length - 1;
    let at = Math.min(Date.parse(row.at), now);
    let wrong = last;
    while (wrong >= 0 && times[wrong] < at - CLOCK_SLACK_MS && last - wrong < WRONG_CLOCKS)
      wrong -= 1;
    // Many newer rows disagree with this one: its own clock is the wrong one.
    if (last - wrong >= WRONG_CLOCKS) at = times[last];
    else for (let each = wrong + 1; each <= last; each += 1) times[each] = at;
    rows.push(row);
    times.push(at);
    starts.push(start);
    return at < floor ? older + 1 : 0;
  };

  const buffer = Buffer.allocUnsafe(BLOCK);
  let to = size;
  const lowest = Math.max(0, size - MAX_WORK_BYTES);
  while (to > lowest && older < WRONG_CLOCKS) {
    tooLate(until);
    const at = Math.max(0, to - BLOCK);
    const block = buffer.subarray(0, fs.readSync(fd, buffer, 0, to - at, at));
    // The first line may have started before the block: it is read with the one before.
    const from = at > 0 ? block.indexOf(0x0a) + 1 : 0;
    if (at > 0 && from === 0) break;
    for (const { start, end } of linesWith(block.subarray(from), TYPE).toReversed()) {
      if (older >= WRONG_CLOCKS) break;
      const line = block.subarray(from + start, from + end);
      const named = line.indexOf(TYPE) + TYPE.length;
      const type = line.toString("latin1", named, line.indexOf(0x22, named));
      if (type === "check") {
        const head = line.toString("latin1", 0, 400);
        const ended = Date.parse(/"at":"([^"]+)"/u.exec(head)?.[1] ?? "");
        if (!(ended >= floor) || ended > now) continue;
        const took = line.indexOf('"durationMs":');
        const ran =
          took < 0 ? 0 : Number.parseInt(line.toString("latin1", took + 13, took + 25), 10);
        checked.push({
          from: ended - (ran > 0 ? ran : 0),
          to: ended,
          session: /"session":"([^"]+)"/u.exec(head)?.[1] ?? null,
        });
        if (now - ended > CHECK_DAYS_MS || !line.includes('"configured":true')) continue;
      } else if (!WORK_TYPES.has(type)) continue;
      const row = rowIn(line.toString("utf8"));
      if (row?.type !== type) continue;
      if (type === "person.seen") {
        const time = Date.parse(row.at);
        // Only what the newer ones allow: a wrong clock is no absence.
        if (time <= (seen[0] ?? now)) seen.unshift(time);
        floor = wanted(seen);
      }
      older = add(row, at + from + start);
    }
    to = at + from;
  }
  const kept = rows.length - older;
  return {
    rows: rows
      .slice(0, kept)
      .map((row, at) =>
        Date.parse(row.at) === times[at] ? row : { ...row, at: new Date(times[at]).toISOString() },
      )
      .toReversed(),
    checked,
    seen,
    floor,
    /** Where the kept ones start in the file; the rest of it is not a step. */
    begin: to > 0 || older > 0 ? (starts[kept - 1] ?? size) : 0,
    /** The oldest time that was reached. */
    reached: times[kept - 1] ?? now,
    whole: older >= WRONG_CLOCKS || to === 0,
  };
};

/**
 * What the part of the file before `end` still says about now, oldest first:
 * the questions and to-dos, from the first that a merge or a release may settle
 * on also these, what was kept for the record, and, when `person` asks for it, when the person was here. Only
 * those rows are parsed. A guess from an answer's text that old is left out.
 */
const olderRows = (
  fd: number,
  end: number,
  byFact: (ask: StoredRow) => boolean,
  person: boolean,
  until: number,
  typed: Map<string, number>,
): StoredRow[] => {
  const BLOCK = 1024 * 1024;
  const rows: StoredRow[] = [];
  let buffer = Buffer.allocUnsafe(BLOCK);
  let facts = false;
  for (let at = Math.max(0, end - MAX_WORK_BYTES); at < end;) {
    tooLate(until);
    const size = Math.min(buffer.length, end - at);
    const read = buffer.subarray(0, fs.readSync(fd, buffer, 0, size, at));
    const last = read.lastIndexOf(0x0a) + 1;
    if (!last) {
      // The end, or a line longer than the block.
      if (at + read.length >= end || !read.length) break;
      buffer = Buffer.allocUnsafe(buffer.length * 2);
      continue;
    }
    const block = read.subarray(0, last);
    // Single pass over the block: check the first byte after `"type":"` so
    // `check` / `commit.recorded` / `verdict` / etc. skip with one byte read.
    for (let hit = block.indexOf(TYPE_BUF); hit >= 0;) {
      const next = block.indexOf(0x0a, hit);
      const stop = next < 0 ? block.length : next;
      const named = hit + TYPE_BUF.length;
      const first = block[named];
      // Only 'n' (needs.*), 'r' (record.*, released), 'p' (person.seen, pr.*), 'd' (delivery.verified).
      if (first === 0x6e || first === 0x72 || first === 0x70 || first === 0x64) {
        const endQuote = block.indexOf(0x22, named);
        if (endQuote > named && endQuote < stop) {
          const type = block.toString("latin1", named, endQuote);
          const start = block.lastIndexOf(0x0a, hit) + 1;
          if (type === "person.seen") {
            if (person) {
              const row = rowIn(block.toString("utf8", start, stop));
              if (row && row.type === "person.seen" && row.via !== "text") {
                rows.push(row);
                const time = Date.parse(row.at);
                const session = row.actor.session;
                if (session && time > (typed.get(session) ?? 0)) typed.set(session, time);
              }
            } else {
              const head = block.toString("latin1", start, Math.min(stop, start + 400));
              const time = Date.parse(/"at":"([^"]+)"/u.exec(head)?.[1] ?? "");
              const session = /"session":"([^"]+)"/u.exec(head)?.[1];
              if (session && time > (typed.get(session) ?? 0)) typed.set(session, time);
            }
          } else if (
            type === "needs.asked" ||
            type === "needs.settled" ||
            type === "record.kept" ||
            type === "record.dropped"
          ) {
            const row = rowIn(block.toString("utf8", start, stop));
            if (row && (ASKED.has(row.type) || NOTED.has(row.type)) && row.via !== "text") {
              rows.push(row);
              if (!facts && row.type === "needs.asked" && byFact(row)) facts = true;
            }
          } else if (
            facts &&
            (type === "pr.merged" ||
              type === "released" ||
              ((type === "pr.status" || type === "delivery.verified") &&
                block.subarray(start, stop).includes(MERGED_BUF)))
          ) {
            const row = rowIn(block.toString("utf8", start, stop));
            if (row && ASKED.has(row.type) && row.via !== "text") rows.push(row);
          }
        }
      }
      hit = next < 0 ? -1 : block.indexOf(TYPE_BUF, stop);
    }
    at += last;
  }
  return rows;
};

/**
 * What the catch-up is built from, each part of the ledger `file` read once:
 * the steps back to the time `wanted` names (see `stepsBack`), and of what is
 * before them only the questions that may still be open. Past `until` (epoch
 * ms) it gives up.
 */
export const recentWork = (
  file: string,
  now: number,
  wanted: (seen: readonly number[]) => number,
  byFact: (ask: StoredRow) => boolean,
  until = Number.POSITIVE_INFINITY,
): LedgerResult<RecentWork> => {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return {
        ok: true,
        value: {
          rows: [],
          asks: [],
          notes: [],
          checked: [],
          seen: [],
          typed: new Map(),
          begun: new Map(),
          from: null,
        },
      };
    return err("unavailable", `cannot read ${file}: ${(error as Error).message}`);
  }
  try {
    const steps = stepsBack(fd, fs.fstatSync(fd).size, now, wanted, until);
    const { rows, checked, begin, floor, reached } = steps;
    // The wanted time is a guess until the person's last absence is known.
    const typed = new Map<string, number>();
    const old = olderRows(fd, begin, byFact, wanted([]) === floor, until, typed);
    const begun = new Map(typed);
    for (const { type, actor, at } of rows) {
      if (!actor.session) continue;
      if (!begun.has(actor.session)) begun.set(actor.session, Date.parse(at));
      if (type === "person.seen") typed.set(actor.session, Date.parse(at));
    }
    const past = old.flatMap((row) => (row.type === "person.seen" ? [Date.parse(row.at)] : []));
    const seen = [...past, ...steps.seen];
    const late = !steps.whole || wanted(seen) < floor;
    return {
      ok: true,
      value: {
        rows,
        asks: [...old, ...rows].filter((row) => ASKED.has(row.type)),
        notes: [...old, ...rows].filter((row) => NOTED.has(row.type)),
        checked,
        seen,
        typed,
        begun,
        from: late ? reached : null,
      },
    };
  } catch (error) {
    return err("unavailable", `cannot read ${file}: ${(error as Error).message}`);
  } finally {
    fs.closeSync(fd);
  }
};

// ---------------------------------------------------------------------------
// a branch, a fanout, the newest rows

const NO_STEP: ReadonlySet<string> = new Set([...ASK_TYPES, ...REQUEST_TYPES]);
/** For the catch-up, no step of the work: what the person typed and asked, and what waits for them. */
const isStep = (place: Place): boolean => !NO_STEP.has(place.type);

/** Everything recorded on `branch` that verifies in the hash chain, oldest first. */
export const branchRows = (cwd: string, branch: string): LedgerResult<ReadRow[]> =>
  rowsOf(
    select(
      cwd,
      where((place) => place.branch === branch && chained(place)),
      true,
    ),
  );

/** Everything recorded for a fanout or on one of its branches: where its slices stand and when each last moved. */
export const fanoutRows = (
  cwd: string,
  plan: { name: string; slices: readonly { branch: string }[] },
): LedgerResult<ReadRow[]> => {
  const branches = new Set(plan.slices.map((slice) => slice.branch));
  return rowsOf(
    select(
      cwd,
      where(
        ({ fanout, branch }) => fanout === plan.name || (branch !== null && branches.has(branch)),
      ),
    ),
  );
};

/** The worktrees `fanout worktree create` made or began, of every fanout, oldest first. */
export const createdWorktrees = (cwd: string): LedgerResult<StoredRow[]> =>
  every(cwd, { types: ["fanout.worktree.created", "fanout.worktree.creating"] });

/** What tells whether somebody still needs a worktree: helpers that began and were stopped, slices made and released, pull requests. */
export const placeRows = (cwd: string): LedgerResult<StoredRow[]> =>
  every(cwd, {
    types: [
      "helper.started",
      "helper.taken_up",
      "helper.stopped",
      "helper.failed",
      "fanout.worktree.created",
      "fanout.worktree.released",
      "pr.created",
      "pr.merged",
      "pr.merge.verified",
    ],
  });

/** What `ledger list` shows: the newest `last` rows that match, oldest first; `person.seen` only by its type. */
export const listedRows = (
  cwd: string,
  filter: { branch?: string; pr?: number; type?: string; last: number },
): LedgerResult<LedgerRead> =>
  select(cwd, (index) =>
    where(
      (place) =>
        (filter.branch === undefined || place.branch === filter.branch) &&
        (filter.pr === undefined || place.pr === filter.pr) &&
        (filter.type === undefined ? isStep(place) : place.type === filter.type),
    )(index).slice(-filter.last),
  );

/**
 * Tail-reading version of `listedRows` for `workit ledger list`: reads backwards
 * from EOF in chunks so `--last N` on a large ledger stops as soon as `N`
 * matching rows are found, collecting voids and supersede links in the same pass.
 */
export const tailListedRows = (
  cwd: string,
  filter: { branch?: string; pr?: number; type?: string; last: number },
): LedgerResult<TailListResult> => {
  const file = ledgerPath(cwd);
  return file.ok ? tailListAt(cwd, file.value, filter, (type) => !NO_STEP.has(type)) : file;
};

/**
 * What a handoff brief reads: every row on `branch`, the newest `last` rows of
 * any, and what merged since on a branch one of those hands off. The newest
 * rows are the last of the answer.
 */
export const handoffRows = (
  cwd: string,
  branch: string | null,
  last: number,
): LedgerResult<LedgerRead> =>
  select(cwd, (index) => {
    const { places } = index;
    const recent = new Set(where(isStep)(index).slice(-last));
    const handed = new Set(
      places.flatMap((place, at) =>
        place.type === "handoff" && recent.has(at + 1) ? [place.branch] : [],
      ),
    );
    return places.flatMap((place, at) =>
      recent.has(at + 1) ||
      (place.branch !== null &&
        (place.branch === branch ||
          ((place.type === "pr.merged" || place.type === "pr.status") && handed.has(place.branch))))
        ? [at + 1]
        : [],
    );
  });
