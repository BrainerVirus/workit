// What Workit asks of its ledger, one function per question. A caller names
// what it wants and gets those rows; where they are kept and how they are found
// stays in ledger-file.ts, so a store with an index can answer the same
// questions later. No query returns the whole ledger.
//
// A query that answers with ReadRows numbers them (`seq`) and marks superseded
// ones. One that answers with StoredRows reads the newest lines first and knows
// neither, which is why it is cheap: use it where the row itself is the answer.
import { newestRows, selectRows, type LedgerIndex, type Place, type Want } from "./ledger-file";
import {
  HOLD_DECIDERS,
  PR_ROW_TYPES,
  branchHold,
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
  let recorded = false;
  const read = select(cwd, ({ places }) => {
    recorded = places.some(
      (place) => place.branch === branch && (head === undefined || place.head === head),
    );
    return [];
  });
  return read.ok ? { ok: true, value: recorded } : read;
};

// ---------------------------------------------------------------------------
// checks

/** The `workit check` runs on any of `heads`. */
export const checksAt = (cwd: string, heads: readonly string[]): LedgerResult<StoredRow[]> =>
  every(cwd, { types: ["check"], heads });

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
  const read = select(
    cwd,
    where((place) => place.type.startsWith("release.")),
  );
  return read.ok ? read.value.rows : [];
};

/** The newest `released` row of a release tag: the one that counts after a retag. */
export const lastReleased = (cwd: string, tag: string): LedgerResult<StoredRow | null> =>
  newest(cwd, { types: ["released"] }, (row) => row.tag === tag);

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

/** How many rows `ledger list` leaves out unless it is asked for their type. */
export const hiddenRowCount = (cwd: string): number => {
  let count = 0;
  select(cwd, ({ places }) => {
    count = places.filter((place) => !isStep(place)).length;
    return [];
  });
  return count;
};

/** The same of every session, with the merges and releases that settle an ask by themselves. */
export const askRows = (cwd: string): LedgerResult<StoredRow[]> =>
  every(cwd, { types: [...ASK_TYPES, ...FACT_TYPES] });

// ---------------------------------------------------------------------------
// a branch, a fanout, the newest rows

/** For the catch-up, no step of the work: when the person typed something, and what waits for them. */
const isStep = (place: Place): boolean => !(ASK_TYPES as readonly string[]).includes(place.type);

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
