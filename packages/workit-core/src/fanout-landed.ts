// Has a fanout slice landed? Shared by `fanout status` and `fanout check`, so
// a landed slice is done for both and its dependents stop waiting.
//
// With the forge, the slice branch's PR reads merged. A squash merge never
// makes the branch an ancestor of the trunk, so this is the only reliable
// signal; it holds while the branch has nothing newer than the merged head.
// Without the forge (offline, no gh/glab, no PR yet), git decides:
// - on_trunk: the branch tip is on the trunk and its reflog proves commits of
//   its own (a commit, cherry-pick or rebase made on it, inside start..head);
//   a branch only fast-forwarded to a newer trunk or parent has none;
// - squash_patch: the branch's change has the same patch-id as one trunk
//   commit (a squash merge that applied without the trunk touching the same
//   lines). Anything else reads as not landed.
// A merged PR whose branch is gone counts only when the ledger links that
// branch to this slice: a worktree row made under the slice's current hash,
// or a row recorded on its merged head since that hash was planned. A reused
// branch name from older work, an older plan of the same name, or an earlier
// definition of this slice never links; editing a sibling changes nothing.
// A landing whose changed paths read on the trunk exactly as before it (a
// revert) is not landed; the note says so.
// A merged PR whose trunk ref lacks the merge (a remote-tracking ref not
// fetched since) is not read as a revert at once: the trunk is fetched once
// per run and the check repeats; a failed fetch leaves it landed, with a note.
// The forge is asked through a breaker: after the first unavailable answer
// (gh/glab missing, not logged in, timed out) it is not asked again in the
// same run, and git decides the rest.
import { fetchRefs, hasCommit, mergeBase, patchId } from "./git/rev";
import type { ResolvedForge } from "./forge/resolve";
import type { ForgeResult, PrRef } from "./forge/types";
import { gitRun, type Slice } from "./fanout";
import { askGit } from "./git/run";

export type LandedHow = "pr_merged" | "on_trunk" | "squash_patch";

export type SliceLanding = {
  landed: boolean;
  how: LandedHow | null;
  /** The slice's PR when the forge was asked and has one (open, closed or merged). */
  pr: PrRef | null;
  /** The merged head: a stacked child's diff base once the branch is gone. */
  landedHead: string | null;
  /** Why the forge could not answer for this slice; null when it did or was not asked. */
  forgeError: string | null;
  note: string | null;
};

export type LandingContext = {
  cwd: string;
  /** The trunk ref (e.g. refs/remotes/origin/main). */
  trunk: string;
  forge: ResolvedForge | null;
  /** Fetch the trunk's remote-tracking ref; an error text when it failed, else null. Set on first need, once per run. */
  refreshTrunk?: () => string | null;
  /** Trunk patch-ids per fork point, filled lazily. */
  cache?: Map<string, Set<string>>;
};

export type ForgeBreaker = {
  /** The forge whose calls stop after the first unavailable answer; null when there is none. */
  forge: ResolvedForge | null;
  /** Why it went down during this run, else null. */
  down: () => string | null;
};

/**
 * Wrap the forge so a missing, logged-out or hanging gh/glab costs one call
 * per run, not one timeout per slice: after the first `unavailable` answer
 * every later call fails at once with the same error.
 */
export function forgeBreaker(resolved: ResolvedForge | null): ForgeBreaker {
  if (!resolved) return { forge: null, down: () => null };
  let tripped: string | null = null;
  const guard =
    <A extends unknown[], T>(call: (...args: A) => ForgeResult<T>) =>
    (...args: A): ForgeResult<T> => {
      if (tripped) return { ok: false, code: "unavailable", error: tripped };
      const result = call(...args);
      if (!result.ok && result.code === "unavailable") tripped = result.error;
      return result;
    };
  const inner = resolved.forge;
  const forge = Object.create(inner) as typeof inner;
  forge.findPr = guard(inner.findPr.bind(inner));
  forge.prStatus = guard(inner.prStatus.bind(inner));
  return { forge: { ...resolved, forge }, down: () => tripped };
}

/**
 * A once-only refresh of a remote-tracking trunk ref (`git fetch <remote>
 * <trunk>`, quiet, that one ref); undefined when the trunk is not one.
 */
export function trunkRefresher(cwd: string, trunk: string): (() => string | null) | undefined {
  const match = /^refs\/remotes\/([^/]+)\/(.+)$/u.exec(trunk);
  if (!match) return undefined;
  const [, remote, name] = match;
  let result: string | null | undefined;
  return () => {
    if (result !== undefined) return result;
    const fetched = fetchRefs(cwd, remote, [`+refs/heads/${name}:${trunk}`]);
    result = fetched.ok
      ? null
      : `${remote}/${name} could not be refreshed, so a revert check may be stale: run git fetch ${remote} ${name}`;
    return result;
  };
}

const isAncestor = (cwd: string, a: string, b: string): boolean =>
  gitRun(cwd, ["merge-base", "--is-ancestor", a, b]).ok;

/** One entry of a branch's reflog: the commit it moved to, when (epoch ms) and how. */
export type Moved = { sha: string; at: number; subject: string };

const reflogsOf = (cwd: string, which: string): Map<string, Moved[]> | null => {
  const log = gitRun(cwd, ["log", "-g", "--date=unix", "--format=%H%x00%gD%x00%gs", which, "--"]);
  if (!log.ok) return null;
  const out = new Map<string, Moved[]>();
  for (const line of log.stdout.split("\n")) {
    const [sha, where = "", subject = ""] = line.split("\0");
    // `--branches` leaves out where the name begins.
    const [, branch, at] = /^(?:refs\/heads\/)?(.+)@\{(\d+)\}$/u.exec(where) ?? [];
    if (!branch) continue;
    const entry = { sha, at: Number(at) * 1000, subject };
    out.set(branch, [...(out.get(branch) ?? []), entry]);
  }
  return out;
};

/** How a local branch moved, newest first; none without a reflog. */
const movesOf = (cwd: string, branch: string): Moved[] =>
  !branch || branch.startsWith("-")
    ? []
    : (reflogsOf(cwd, `refs/heads/${branch}`)?.get(branch) ?? []);

/** movesOf for every branch, in one git call; where one broken reflog refuses that, each by itself. */
export const allMoves = (cwd: string): ((branch: string) => Moved[]) => {
  const all = reflogsOf(cwd, "--branches");
  return (branch) => (all ? (all.get(branch) ?? []) : movesOf(cwd, branch));
};

/** Where a local branch began (its oldest reflog entry), or null. */
export const branchCreatedAt = (cwd: string, branch: string): string | null =>
  movesOf(cwd, branch).at(-1)?.sha ?? null;

/**
 * Does the branch's reflog show a commit made on it inside `start..head`?
 * A commit, cherry-pick, revert, applied mail or rebased pick counts; a fast-forward, reset or
 * branch creation does not, and neither does a rebase that only moved it.
 */
export function hasOwnCommits(
  cwd: string,
  branch: string,
  start: string | null,
  head: string,
): boolean {
  return hasCommitIn(cwd, movesOf(cwd, branch), start, head);
}

/** hasOwnCommits, from the branch's reflog. */
export function hasCommitIn(
  cwd: string,
  moves: readonly Moved[],
  start: string | null,
  head: string,
): boolean {
  for (const { sha, subject } of moves) {
    const made =
      /^(?:commit(?: \((?:initial|amend|cherry-pick)\))?|cherry-pick|revert|am|rebase(?: -i)? \(pick\)):/u.test(
        subject,
      );
    const onto = /^rebase(?: -i)? \(finish\): \S+ onto ([0-9a-f]+)/u.exec(subject)?.[1];
    if (!made && !(onto && !sha.startsWith(onto) && !onto.startsWith(sha))) continue;
    if (sha !== head && !isAncestor(cwd, sha, head)) continue;
    if (start && (sha === start || isAncestor(cwd, sha, start))) continue;
    return true;
  }
  return false;
}

/**
 * The landing was undone: every path the change touched reads on the trunk
 * exactly as before it (`git revert`, or a manual undo).
 */
function reverted(cwd: string, trunk: string, landedHead: string, start: string | null): boolean {
  const fork = mergeBase(cwd, landedHead, trunk);
  if (fork && fork !== landedHead) return unchangedSince(cwd, fork, landedHead, trunk);
  // On the trunk already (merge or fast-forward): compare with where it began.
  const before =
    start && start !== landedHead && isAncestor(cwd, start, landedHead)
      ? start
      : gitRun(cwd, ["rev-parse", "--verify", "-q", `${landedHead}^1`]).stdout.trim();
  return before ? unchangedSince(cwd, before, landedHead, trunk) : false;
}

function unchangedSince(cwd: string, before: string, after: string, trunk: string): boolean {
  const paths = gitRun(cwd, ["diff", "--name-only", "--no-renames", "-z", before, after]);
  const files = paths.ok ? paths.stdout.split("\0").filter(Boolean) : [];
  if (files.length === 0) return false;
  return gitRun(cwd, ["diff", "--quiet", before, trunk, "--", ...files]).ok;
}

const TRUNK_SCAN = 500;

/** Stable patch-ids of the trunk's own commits since `fork` (same pinned diff options as patchId). */
function trunkPatchIds(ctx: LandingContext, fork: string): Set<string> {
  const cache = (ctx.cache ??= new Map());
  const known = cache.get(fork);
  if (known) return known;
  const ids = new Set<string>();
  const log = gitRun(ctx.cwd, [
    "log",
    "--no-merges",
    `--max-count=${TRUNK_SCAN}`,
    "-p",
    "--format=commit %H",
    "-U3",
    "--diff-algorithm=myers",
    "--indent-heuristic",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--full-index",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    `${fork}..${ctx.trunk}`,
    "--",
  ]);
  if (log.ok && log.stdout.trim()) {
    const run = askGit(ctx.cwd, ["patch-id", "--stable"], { input: log.stdout });
    for (const line of run.stdout.split("\n")) {
      const id = line.trim().split(/\s+/u)[0];
      if (id) ids.add(id);
    }
  }
  cache.set(fork, ids);
  return ids;
}

/**
 * Does `row` belong to the slice's current run? A worktree row made under its
 * hash does; any other row only when recorded since that hash was planned.
 */
export function inSliceRun(
  row: Record<string, unknown>,
  slice: Pick<Slice, "hash" | "hashSince">,
): boolean {
  if (row.type === "fanout.worktree.created" && typeof row.sliceHash === "string" && slice.hash)
    return row.sliceHash === slice.hash;
  const since = Date.parse(slice.hashSince);
  return Number.isNaN(since) || Date.parse(String(row.at)) >= since;
}

/** The ledger links `branch` to this slice: a worktree row, or a row recorded on `head`. */
function linked(
  rows: readonly Record<string, unknown>[],
  input: Pick<LandingInput, "fanout" | "since" | "sliceHash">,
  slice: Pick<Slice, "id" | "branch">,
  head: string | null,
): boolean {
  // Only rows from this run of the slice: a plan of the same name made
  // earlier, or this slice re-planned with another definition, lends nothing.
  const since = input.since ? Date.parse(input.since) : Number.NaN;
  const recent = (row: Record<string, unknown>) =>
    Number.isNaN(since) || Date.parse(String(row.at)) >= since;
  return rows.some((row) => {
    if (
      row.type === "fanout.worktree.created" &&
      row.fanout === input.fanout &&
      row.slice === slice.id
    )
      // A row from before slice hashes falls back to its time.
      return typeof row.sliceHash === "string" && input.sliceHash
        ? row.sliceHash === input.sliceHash
        : recent(row);
    return recent(row) && head !== null && row.branch === slice.branch && row.head === head;
  });
}

export type LandingInput = {
  /** The branch tip; null when the branch is gone. */
  head: string | null;
  /** The commit it began at when known (reflog or the worktree ledger row). */
  createdFrom: string | null;
  /** Its dependency branch's tip (or merged head) for a stacked slice. */
  parentHead: string | null;
  fanout: string;
  /** When this slice definition was first planned (Slice.hashSince): older rows do not link. */
  since: string | null;
  /** The slice's definition hash: worktree rows link only under the same one. */
  sliceHash: string | null;
  rows: readonly Record<string, unknown>[];
};

/** Has `slice` landed on the trunk? */
export function detectLanding(
  ctx: LandingContext,
  slice: Pick<Slice, "id" | "branch">,
  input: LandingInput,
): SliceLanding {
  const out: SliceLanding = {
    landed: false,
    how: null,
    pr: null,
    landedHead: null,
    forgeError: null,
    note: null,
  };
  const landed = (how: LandedHow, landedHead: string): SliceLanding => {
    if (
      !hasCommit(ctx.cwd, landedHead) ||
      !reverted(ctx.cwd, ctx.trunk, landedHead, input.createdFrom)
    )
      return { ...out, landed: true, how, landedHead };
    if (how === "pr_merged" && ctx.forge) {
      // The forge says merged; a stale remote-tracking trunk may just not show it yet.
      ctx.refreshTrunk ??= trunkRefresher(ctx.cwd, ctx.trunk) ?? (() => null);
      const failed = ctx.refreshTrunk();
      if (failed) return { ...out, landed: true, how, landedHead, note: failed };
      if (!reverted(ctx.cwd, ctx.trunk, landedHead, input.createdFrom))
        return { ...out, landed: true, how, landedHead };
    }
    return {
      ...out,
      note: `landed (${how}${out.pr ? ` #${out.pr.number}` : ""}), then reverted on the trunk: its paths read as before it`,
    };
  };
  const { head } = input;
  if (ctx.forge) {
    const found = ctx.forge.forge.findPr(slice.branch, {
      owner: ctx.forge.headRepo.split("/")[0] ?? null,
      projectId: ctx.forge.headProjectId,
      sha: head,
    });
    if (!found.ok) out.forgeError = found.error;
    else if (found.data) {
      out.pr = found.data;
      if (found.data.state === "merged") {
        const merged = found.data.headSha;
        const label = `#${found.data.number}`;
        if (!head) {
          if (!linked(input.rows, input, slice, merged)) {
            out.pr = null;
            out.note = `${slice.branch} is gone; merged ${label} is not linked to this slice in the ledger (an older branch of the same name?)`;
            return out;
          }
          return merged ? landed("pr_merged", merged) : { ...out, landed: true, how: "pr_merged" };
        }
        if (!merged || head === merged || isAncestor(ctx.cwd, head, merged))
          return landed("pr_merged", merged ?? head);
        out.note = isAncestor(ctx.cwd, merged, head)
          ? `${label} merged at ${merged.slice(0, 12)}; ${slice.branch} is ahead of it with newer commits`
          : `${label} merged at ${merged.slice(0, 12)}; ${slice.branch} has diverged from it (rewritten after the merge)`;
        return out;
      }
    }
  }
  if (!head) return out;
  const fork = mergeBase(ctx.cwd, head, ctx.trunk);
  if (fork === head) {
    // On the trunk: landed only when commits were made on the branch itself.
    return hasOwnCommits(ctx.cwd, slice.branch, input.createdFrom, head)
      ? landed("on_trunk", head)
      : out;
  }
  if (!fork) return out;
  const trunkIds = trunkPatchIds(ctx, fork);
  if (trunkIds.size === 0) return out;
  const froms = [fork];
  if (input.parentHead && input.parentHead !== head && isAncestor(ctx.cwd, input.parentHead, head))
    froms.push(input.parentHead);
  for (const from of froms) {
    const id = patchId(ctx.cwd, from, head);
    if (id && trunkIds.has(id)) return landed("squash_patch", head);
  }
  return out;
}

/** The commit a slice branch began at: its reflog, else `fanout worktree create`'s ledger row. */
export function sliceStart(
  cwd: string,
  rows: readonly Record<string, unknown>[],
  fanout: string,
  slice: Pick<Slice, "id" | "branch" | "hash" | "hashSince">,
): string | null {
  const reflog = branchCreatedAt(cwd, slice.branch);
  if (reflog) return reflog;
  const row = rows.findLast(
    (candidate) =>
      candidate.type === "fanout.worktree.created" &&
      candidate.fanout === fanout &&
      candidate.slice === slice.id &&
      typeof candidate.baseSha === "string" &&
      inSliceRun(candidate, slice),
  );
  return (row?.baseSha as string | undefined) ?? null;
}
