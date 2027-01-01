// `workit gc`: bounded task state. Compacts long task event logs into a
// checkpoint plus their recent events (never losing the latest state),
// removes unreferenced candidate blobs and crashed writers' temp files, and
// prunes `workit check` log blobs and verdict capture blobs (LOG_RETENTION)
// and the per-user markers hooks read past their retention (core/markers.ts).
// It also removes the config backups of upgrade and uninstall that are over
// their limit (upgrade/backups.ts), and lists each one with the reason.
// A 2.x `.workit/recovery` directory left by migration is only reported unless
// `--prune-recovery --yes`. `--dry-run` is read-only; `--apply` names the default.
//
// `workit gc --worktrees [--apply]` (#653) instead lists what finished
// changes left on disk: merged clean worktrees in Workit's places, stale
// registrations, merged branches whose remote is gone. Dry run unless --apply,
// which moves the worktrees to the trash and deletes what has been in it for
// 14 days. `workit gc --trash` lists the trash (`--purge-now` deletes all of it
// that nobody changed, uses or keeps); `workit gc --restore <name>`
// puts a worktree back in its place, or a deleted branch on its tip.
//
// `workit gc --branches [--apply]` (#835) lists local branches whose work is
// on the trunk (a merged PR at the tip, every patch, a squash proof) and
// deletes them with --apply; see core/cleanup.ts sweepBranches.
//
// `workit gc --remote [--apply | --dry-run] [--include-others] [--remote-name <name>]`
// (#1198) lists remote branches whose PR is merged and whose remote tip still
// equals the merged PR's head, and deletes them with --apply under the normal
// `push` grant (never `release`), saving a 14-day local backup ref under
// `refs/workit/trash/` first. Closed-unmerged branches are listed separately
// and never deleted; default/protected branches, tags, open-PR bases/heads,
// forks and (by default) other authors' branches are never listed or deleted.
//
// `workit gc --procs [--apply]` (#328) lists registered background processes
// whose owner's host process is gone (core/procs.ts reapOrphans) and stops
// them with --apply. Processes Workit did not start are never touched.
//
// `workit gc --unstaged [--apply]` lists the unstaged changes a killed
// `workit git commit` left set aside under a git dir (git/unstaged-backups.ts)
// and, with --apply, puts back each file the working tree still holds at its
// staged content; a file edited since is never overwritten.
//
// `workit gc --store [--apply]` (#1057) lists (--apply drops) the clone's
// store.db blobs no ledger row names that are older than 30 days and the task
// rows whose task dir is gone; --apply then VACUUMs and reports bytes reclaimed.
//
// `workit gc --scratch [--apply]` lists scratch folders, the biggest first; with
// --apply the empty ones of ended sessions go, and those nobody used for 7 days
// are packed (core/old-notes.ts). `--end <name>`: a person says that the work of
// one is over, so it is packed now. `workit gc --packed` lists what is packed,
// `--find <word>` searches it, and `workit gc --restore <name>` brings one back.
//
// Every form refuses an argument it does not know (exit 2), so a caller built
// for an older or newer CLI never falls through to the task-store gc.
import os from "node:os";
import path from "node:path";
import { agentMarker } from "../upgrade/agent-marker";
import { progressFor } from "../progress";
import { LOG_RETENTION, pruneCaptures, pruneCheckLogs } from "@workit-dev/core/src/checks";
import { TaskStore } from "@workit-dev/core/src/core/task-store";
import { emit, fail, ok, type Io } from "../output";
import { workspaceRootFor } from "../task";
import { requireGrant } from "@workit-dev/core/src/autonomy";
import { pushTarget } from "@workit-dev/core/src/core/remotes";
import {
  directoryBytes,
  emptyTrash,
  purgeLines,
  restoreTrash,
  sweepBranches,
  sweepRemoteBranches,
  sweepWorktrees,
  trashEntries,
  trashedBranches,
  trashedLine,
  type BranchForge,
  type BranchPr,
  type BranchSweep,
  type RemoteBranchForge,
  type RemoteBranchSweep,
  type TrashEntry,
  type TrashRestore,
  type TrashedBranch,
  type WorktreeSweep,
} from "@workit-dev/core/src/core/cleanup";
import { apiJson } from "@workit-dev/core/src/forge/exec";
import { createRemoteBranchForge } from "@workit-dev/core/src/forge/remote-branches";
import {
  checkIdentity,
  resolveForge,
  type ResolvedForge,
} from "@workit-dev/core/src/forge/resolve";
import { failure, success, type ForgeResult } from "@workit-dev/core/src/forge/types";
import {
  currentBranch,
  deriveForge,
  parseRemoteUrl,
  pushRemoteName,
  pushUrl,
  remoteNames,
  type GitNetworkAuth,
} from "@workit-dev/core/src/git/rev";
import { actorFromEnv, storeRoot } from "@workit-dev/core/src/ledger";
import { pruneLedgerChecks, readLedger } from "@workit-dev/core/src/ledger-file";
import {
  gcStoreDb,
  referencedDigests,
  type StoreDbGcReport,
} from "@workit-dev/core/src/core/blob-store";
import { isNativeOpsEnabled, nativeGcStore } from "@workit-dev/core/src/core/native-ops";
import { announceResolution, forgeDeps, forgeFail, pushAuth } from "./forge-common";
import { KEEP_DAYS, KEEP_NEWEST, sweepConfigBackups, type BackupSweep } from "../upgrade/backups";
import { reapOrphans, type OrphanReport } from "@workit-dev/core/src/core/procs";
import { pruneMarkers, type MarkerPrune } from "@workit-dev/core/src/core/markers";
import { stateDir } from "@workit-dev/core/src/core/workit-paths.mjs";
import { sweepScratch, type ScratchSweep } from "@workit-dev/core/src/core/cleanup-scratch";
import {
  findOldNotes,
  listOldNotes,
  packOldNotes,
  restoreOldNotes,
  type Found,
  type PackReport,
} from "@workit-dev/core/src/core/old-notes";
import { expireOldNotes, keptUntil, mayExpire } from "@workit-dev/core/src/core/old-notes-expire";
import type { LeftOut, OldNote } from "@workit-dev/core/src/core/old-notes-store";
import { personLine } from "@workit-dev/core/src/core/person-command";
import { runAutoGc, type AutoGcReport } from "@workit-dev/core/src/core/cleanup-auto";
import { samePath } from "@workit-dev/core/src/fanout-worktree";
import { gcStateDir, writeAutoGcNotice } from "@workit-dev/core/src/hooks/auto-gc";
import { leaveOldNotesLine, oldNotesToldAt } from "@workit-dev/core/src/hooks/old-notes-told";
import { collectWords } from "@workit-dev/core/src/store/index-db/collect";
import {
  sweepUnstagedBackups,
  type UnstagedSweep,
} from "@workit-dev/core/src/git/unstaged-backups";

/** The usage line (the registry's gc entry carries the same text). */
const GC_USAGE =
  "workit gc [--dry-run | --apply] [--prune-recovery --yes] | --worktrees [--apply] | --trash [--purge-now] | --restore <name> | --branches [--apply] [--continue] | --remote [--apply | --dry-run] [--include-others] [--remote-name <name>] | --procs [--apply] | --unstaged [--apply] | --store [--apply] | --scratch [--apply | --dry-run | --end <name>] | --packed [--find <word> [--all]] | --auto [--force]";

/** Bound on reaching the forge for the merged-PR check. */
const FORGE_BUDGET_MS = 15_000;

/** PRs read per branch name, newest first; a name with more is kept. */
const PRS_PER_BRANCH = 50;

type PrNode = {
  number: number | string;
  state: string;
  base: string;
  headSha: string | null;
  /** GitHub: the head repository's owner. */
  owner?: { login: string } | null;
  /** GitLab: the source project's id. */
  project?: number | null;
};
type PrList = { pageInfo: { hasNextPage: boolean }; nodes: PrNode[] };
type PrLists = {
  data?: { repo: Record<string, PrList | undefined> | null };
  errors?: { message?: string }[];
};

/** One GraphQL query with a `b<i>` list per branch name, passed as `$h<i>`. */
const prListQuery = (kind: ResolvedForge["forge"]["kind"], count: number): string => {
  const heads = Array.from({ length: count }, (_, index) => index);
  const vars = heads.map((index) => `$h${index}: String!`).join(", ");
  const list = (index: number): string =>
    kind === "github"
      ? `b${index}: pullRequests(headRefName: $h${index}, first: ${PRS_PER_BRANCH}, orderBy: { field: CREATED_AT, direction: DESC }) { pageInfo { hasNextPage } nodes { number state base: baseRefName headSha: headRefOid owner: headRepositoryOwner { login } } }`
      : `b${index}: mergeRequests(sourceBranches: [$h${index}], first: ${PRS_PER_BRANCH}, sort: CREATED_DESC) { pageInfo { hasNextPage } nodes { number: iid state base: targetBranch headSha: diffHeadSha project: sourceProjectId } }`;
  const lists = heads.map(list).join(" ");
  return kind === "github"
    ? `query($owner: String!, $name: String!, ${vars}) { repo: repository(owner: $owner, name: $name) { ${lists} } }`
    : `query($path: ID!, ${vars}) { repo: project(fullPath: $path) { ${lists} } }`;
};

const prStateOf = (state: string): BranchPr["state"] => {
  const value = state.toLowerCase();
  return value === "merged" ? "merged" : value === "closed" ? "closed" : "open";
};

/** The PRs of every branch in `names`, in one call. */
const listBranchPrs = (
  resolved: ResolvedForge,
  names: readonly string[],
): ReturnType<BranchForge["listPrs"]> => {
  const { kind, apiHost, repo } = resolved.forge;
  const [owner, name] = repo.split("/");
  const what = `pull requests of ${names.length} branches`;
  const fields = [
    ...(kind === "github" ? [`owner=${owner}`, `name=${name}`] : [`path=${repo}`]),
    ...names.map((head, index) => `h${index}=${head}`),
  ];
  const answer = apiJson<PrLists>(
    resolved.runner,
    kind === "github" ? "gh" : "glab",
    apiHost,
    [
      "api",
      "graphql",
      "-f",
      `query=${prListQuery(kind, names.length)}`,
      ...fields.flatMap((field) => ["-f", field]),
    ],
    what,
    FORGE_BUDGET_MS,
    { graphql: true },
  );
  if (!answer.ok) return answer;
  const lists = answer.data.data?.repo;
  if (answer.data.errors?.length || !lists)
    return failure("failed", `${what}: ${answer.data.errors?.[0]?.message ?? "no answer"}`);
  const headOwner = resolved.headRepo.split("/")[0].toLowerCase();
  const ours = (node: PrNode): boolean =>
    kind === "github"
      ? node.owner?.login.toLowerCase() === headOwner
      : resolved.headProjectId !== null && node.project === resolved.headProjectId;
  const out = new Map<string, BranchPr[] | "truncated">();
  for (const [index, head] of names.entries()) {
    const list = lists[`b${index}`];
    if (!list) continue;
    out.set(
      head,
      list.pageInfo.hasNextPage
        ? "truncated"
        : list.nodes.map((node) => ({
            number: Number(node.number),
            state: prStateOf(node.state),
            base: node.base,
            headSha: node.headSha,
            ours: ours(node),
          })),
    );
  }
  return success(out);
};

type RemoteForgeConnection = {
  remote: string;
  forge: RemoteBranchForge;
  isForge: boolean;
  auth: GitNetworkAuth | null;
};

/** How `gc --branches` and `gc --remote` reach the forge; tests swap them for fakes. */
export const gcDeps = {
  forge: (io: Io): BranchForge | { skipped: string } => {
    const resolved = resolveForge(io.cwd, {
      env: io.env,
      runner: forgeDeps.runner,
      now: forgeDeps.now,
      deadline: forgeDeps.now() + FORGE_BUDGET_MS,
    });
    if (!resolved.ok) return { skipped: resolved.error };
    announceResolution(io, resolved.data);
    // Clear the resolve-phase deadline so per-batch PR lookups get their own
    // FORGE_BUDGET_MS instead of expiring if local git checks ran first (#1248).
    resolved.data.limits.deadline = null;
    return { listPrs: (names) => listBranchPrs(resolved.data, names) };
  },
  remoteForge: (io: Io, remoteName?: string): ForgeResult<RemoteForgeConnection> => {
    const names = remoteNames(io.cwd);
    if (remoteName !== undefined && !names.includes(remoteName))
      return failure("not_found", `remote "${remoteName}" is not configured`, "git remote -v");
    const remote =
      remoteName ??
      pushRemoteName(io.cwd, currentBranch(io.cwd)) ??
      (names.includes("origin") ? "origin" : null);
    if (!remote)
      return failure("not_found", "no remote is configured", "git remote add origin <url>");
    const resolved = resolveForge(io.cwd, {
      env: io.env,
      runner: forgeDeps.runner,
      now: forgeDeps.now,
      deadline: forgeDeps.now() + FORGE_BUDGET_MS,
    });
    if (!resolved.ok) return resolved;
    announceResolution(io, resolved.data);
    const identity = checkIdentity(resolved.data);
    if (!identity.ok) return identity;
    resolved.data.limits.deadline = null;
    const raw = pushUrl(io.cwd, remote);
    // Always bind forge queries to the repository that `remote` actually points to:
    // on a fork checkout, `origin` (`resolved.data.remote`) is `headRepo` (the fork)
    // while `upstream` (`resolved.data.baseRemote`) is `forge.repo` (the parent).
    // Checking `resolved.data.remote` first also handles forks with no `upstream` remote,
    // where `baseRemote` falls back to `resolved.data.remote`.
    let targetRepo: string;
    if (remote === resolved.data.remote) targetRepo = resolved.data.headRepo;
    else if (remote === resolved.data.baseRemote) targetRepo = resolved.data.forge.repo;
    else {
      const derived = raw
        ? deriveForge(raw, {
            hosts: {
              [resolved.data.forge.kind]: [resolved.data.forge.apiHost],
            },
          })
        : null;
      if (
        !derived ||
        derived.kind !== resolved.data.forge.kind ||
        derived.apiHost !== resolved.data.forge.apiHost
      )
        return failure(
          "blocked",
          `remote "${remote}" does not belong to forge ${resolved.data.forge.kind} (${resolved.data.forge.apiHost})`,
        );
      targetRepo = derived.repo;
    }
    const local = raw ? parseRemoteUrl(raw)?.protocol === "file" : false;
    const auth = local ? null : pushAuth(io, currentBranch(io.cwd) ?? "", remote);
    return success({
      remote,
      forge: createRemoteBranchForge(resolved.data, identity.data.login, targetRepo),
      isForge: true,
      auth,
    });
  },
};

type Form =
  | "worktrees"
  | "trash"
  | "restore"
  | "branches"
  | "remote"
  | "procs"
  | "unstaged"
  | "storeDb"
  | "scratch"
  | "packed"
  | "auto"
  | "store";

const ALLOWED: Record<Form, ReadonlySet<string>> = {
  unstaged: new Set(["--unstaged", "--apply", "--dry-run", "--json"]),
  storeDb: new Set(["--store", "--apply", "--dry-run", "--json"]),
  scratch: new Set(["--scratch", "--apply", "--dry-run", "--end", "--json"]),
  packed: new Set(["--packed", "--find", "--all", "--json"]),
  auto: new Set(["--auto", "--force", "--json"]),
  procs: new Set(["--procs", "--apply", "--dry-run", "--json"]),
  worktrees: new Set(["--worktrees", "--apply", "--dry-run", "--json"]),
  trash: new Set(["--trash", "--purge-now", "--json"]),
  restore: new Set(["--restore", "--json"]),
  branches: new Set(["--branches", "--apply", "--dry-run", "--continue", "--json"]),
  remote: new Set([
    "--remote",
    "--apply",
    "--dry-run",
    "--include-others",
    "--remote-name",
    "--json",
  ]),
  store: new Set(["--dry-run", "--apply", "--prune-recovery", "--yes", "--json"]),
};

const remoteLines = (data: RemoteBranchSweep): string[] => {
  const deleted = new Map(data.deleted.map((entry) => [entry.name, entry]));
  const failed = new Map(data.failed.map((entry) => [entry.name, entry]));
  const scope = data.includeOthers
    ? "all authors"
    : data.viewer
      ? `author @${data.viewer}`
      : "current author";
  return [
    `workit gc --remote${data.apply ? "" : " (dry run; --apply deletes)"} (${data.remote}, ${scope})`,
    ...(data.deletable.length ? [] : ["nothing to delete"]),
    ...data.deletable.map((entry) => {
      if (!data.apply)
        return `would delete ${data.remote}/${entry.name} (PR #${entry.pr}, ${entry.sha.slice(0, 12)})`;
      const done = deleted.get(entry.name);
      if (done)
        return `deleted ${data.remote}/${entry.name} (PR #${entry.pr}, ${entry.sha.slice(0, 12)}, backup ${done.backupRef})`;
      const err = failed.get(entry.name);
      return `not deleted ${data.remote}/${entry.name}: ${err?.reason ?? "failed"}`;
    }),
    ...(data.closedUnmerged.length
      ? [
          "closed (not merged) — never deleted:",
          ...data.closedUnmerged.map(
            (entry) =>
              `  ${data.remote}/${entry.name} (PR #${entry.pr}, ${entry.sha.slice(0, 12)})`,
          ),
        ]
      : []),
    ...data.notes,
    ...(data.recorded && "error" in data.recorded
      ? [`ledger: not recorded (${data.recorded.error})`]
      : []),
  ];
};

const branchLines = (data: BranchSweep): string[] => {
  const deleted = new Set(data.deleted);
  return [
    `workit gc --branches${data.apply ? "" : " (dry run; --apply deletes)"}`,
    ...(data.forgeSkipped ? [`merged-PR check skipped: ${data.forgeSkipped}`] : []),
    ...(data.deletable.length ? [] : ["nothing to delete"]),
    ...data.deletable.map(
      (entry) =>
        `${data.apply ? (deleted.has(entry.name) ? "deleted" : "not deleted") : "would delete"} branch ${entry.name}: ${entry.reason}`,
    ),
    ...data.kept.map((entry) => `kept branch ${entry.name}: ${entry.reason}`),
    ...data.notes,
    ...(data.recorded && "error" in data.recorded
      ? [`ledger: not recorded (${data.recorded.error})`]
      : []),
  ];
};

const procLines = (data: OrphanReport): string[] => [
  `workit gc --procs${data.apply ? "" : " (dry run; --apply stops)"}`,
  ...(data.orphans.length ? [] : ["no orphaned processes"]),
  ...data.orphans.map((entry) => {
    const stopped = data.stopped.find((item) => item.id === entry.id);
    const verb = !data.apply ? "would stop" : stopped ? "stopped" : "not stopped";
    return `${verb} ${entry.id}: ${entry.reason} -- ${entry.cmd}`;
  }),
  ...data.stopped.flatMap((entry) => entry.notes.map((note) => `${entry.id}: ${note}`)),
  ...data.failed.map((entry) => `not stopped ${entry.id}: ${entry.reason}`),
  ...data.unknown.map((entry) => `listed ${entry.id}: ${entry.reason} -- ${entry.cmd}`),
  ...data.skipped.map((entry) => `kept ${entry.id}: ${entry.reason} -- ${entry.cmd}`),
];

const minutes = (ms: number): string =>
  ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`;

const unstagedLines = (data: UnstagedSweep): string[] => [
  `workit gc --unstaged${data.apply ? "" : " (dry run; --apply restores)"}`,
  ...(data.backups.length ? [] : ["no unstaged changes set aside by a commit"]),
  ...data.backups.map(
    (entry) => `${entry.action} ${entry.dir} (${minutes(entry.ageMs)} old): ${entry.reason}`,
  ),
];

const megabytes = (bytes: number): string => (bytes / 1_048_576).toFixed(1);

const ageLabel = (ms: number): string =>
  ms < 60_000
    ? "<1 min"
    : ms < 3_600_000
      ? `${Math.round(ms / 60_000)} min`
      : ms < 48 * 3_600_000
        ? `${(ms / 3_600_000).toFixed(1)} h`
        : `${Math.round(ms / 86_400_000)} d`;

const scratchLines = (data: ScratchSweep): string[] => {
  const removed = new Set(data.removed);
  return [
    `workit gc --scratch${data.apply ? "" : " (dry run; --apply packs old notes and removes empty folders)"}`,
    ...(data.entries.length ? [] : ["no scratch folders found"]),
    ...data.entries.map((entry) => {
      const verb =
        entry.action === "pack"
          ? data.apply
            ? "due"
            : "would pack"
          : entry.action === "keep"
            ? "kept"
            : !data.apply
              ? "would remove"
              : removed.has(entry.path)
                ? "removed"
                : "not removed";
      const owner = entry.ownerSession ? `owner ${entry.ownerSession}` : "owner unknown";
      const use =
        entry.inUse === true ? "in use" : entry.inUse === false ? "not in use" : "use unknown";
      return `${verb} ${entry.path} (${megabytes(entry.bytes)} MB, ${ageLabel(entry.ageMs)} old, ${owner}, ${use}): ${entry.reason}`;
    }),
    ...data.notes,
  ];
};

const autoGcLines = (data: AutoGcReport): string[] => (data.summary ? [data.summary] : []);

const markerLine = (data: MarkerPrune): string => {
  const removed = Object.entries(data.dirs)
    .filter(([, count]) => count.removed > 0)
    .map(([dir, count]) => `${dir} ${count.removed}`);
  return `state markers: ${data.dryRun ? "would" : "did"} remove ${data.removed}${removed.length ? ` (${removed.join(", ")})` : ""}, kept ${data.kept}`;
};

/** Folders named under one reason before the rest are only counted. */
const LEFT_SHOWN = 3;

const backupLines = (data: BackupSweep): string[] => {
  const left = new Map<string, string[]>();
  for (const entry of data.left)
    left.set(entry.reason, [...(left.get(entry.reason) ?? []), entry.path]);
  return [
    `config backups: ${data.dryRun ? "would" : "did"} remove ${data.removed.length}, kept ${data.kept} (newest ${KEEP_NEWEST} of each file, and ≤${KEEP_DAYS} days)`,
    ...data.removed.map(
      (entry) => `  ${data.dryRun ? "would remove" : "removed"} ${entry.path}: ${entry.reason}`,
    ),
    ...[...left].map(([reason, paths]) => {
      const more = paths.length - LEFT_SHOWN;
      return `  left ${paths.slice(0, LEFT_SHOWN).join(", ")}${more > 0 ? ` and ${more} more (--json lists them)` : ""}: ${reason}`;
    }),
  ];
};

const sweepLines = (data: WorktreeSweep): string[] => {
  const trashed = new Map(data.trashed.map((entry) => [entry.from, entry]));
  const done = new Set(data.removed);
  const deleted = new Set(data.deletedBranches);
  return [
    `workit gc --worktrees${data.apply ? "" : " (dry run; --apply moves them to the trash)"}`,
    ...(data.removable.length || data.goneBranches.length || data.emptyLegacyDirs.length
      ? []
      : ["nothing to remove"]),
    ...data.removable.map((entry) => {
      const moved = trashed.get(entry.path);
      if (moved) return trashedLine(moved);
      const verb = !data.apply ? "would remove" : done.has(entry.path) ? "removed" : "not removed";
      return `${verb} ${entry.path}${entry.branch ? ` [${entry.branch}]` : ""}: ${entry.reason}, ${megabytes(entry.bytes)} MB`;
    }),
    ...data.goneBranches.map(
      (entry) =>
        `${data.apply && !deleted.has(entry.name) ? "not deleted" : data.apply ? "deleted" : "would delete"} branch ${entry.name}: remote gone, ${entry.reason}`,
    ),
    ...(data.purge ? purgeLines(data.purge) : []),
    ...data.removedScratch.map((dir) => `cleared worker scratch ${dir}`),
    ...data.removedDirs.map((dir) => `removed empty ${dir}`),
    ...data.kept.map(
      (entry) =>
        `kept ${entry.path || `branch ${entry.branch}`}${entry.path && entry.branch ? ` [${entry.branch}]` : ""}: ${entry.reason}`,
    ),
    ...data.notes,
    ...(data.recorded && "error" in data.recorded
      ? [`ledger: not recorded (${data.recorded.error})`]
      : []),
  ];
};

type Trash = { worktrees: (TrashEntry & { bytes: number })[]; branches: TrashedBranch[] };

const trashLines = (data: Trash): string[] => [
  "workit gc --trash (workit gc --restore <name> puts one back)",
  ...(data.worktrees.length || data.branches.length ? [] : ["the trash is empty"]),
  ...data.worktrees.map(
    (entry) =>
      `${entry.name}${entry.branch ? ` [${entry.branch}]` : ""}: trashed ${entry.at.slice(0, 10)}, ${megabytes(entry.bytes)} MB, kept until ${entry.until}, was ${entry.from}`,
  ),
  ...data.branches.map(
    (entry) =>
      `branch ${entry.name}: deleted ${entry.at} at ${entry.tip.slice(0, 12)}, kept until ${entry.until}`,
  ),
];

const purgeNowLines = (data: ReturnType<typeof emptyTrash>): string[] => [
  "workit gc --trash --purge-now",
  ...(data.purged.length || data.branches.length ? [] : ["nothing purged"]),
  ...purgeLines(data),
  ...data.dirs.map((dir) => `removed empty ${dir}`),
  ...(data.recorded && "error" in data.recorded
    ? [`ledger: not recorded (${data.recorded.error})`]
    : []),
];

const restoreLines = (data: TrashRestore): string[] => [
  data.path
    ? `restored ${data.path}${data.branch ? ` and ${data.branch}` : ""}; ignored build output and node_modules are not back: install and build again`
    : `restored branch ${data.branch}`,
  ...data.notes,
];

type StoreDbGc = { apply: boolean } & (StoreDbGcReport | { blobs: null });

const storeDbLines = (data: StoreDbGc): string[] => {
  const verb = data.apply ? "dropped" : "would drop";
  const title = `workit gc --store${data.apply ? "" : " (dry run; --apply drops)"}`;
  if (!("tasks" in data)) return [title, "store.db blobs: none stored yet"];
  return [
    title,
    `store.db blobs: ${verb} ${data.blobs.removed} unreferenced older than 30 days (${megabytes(data.blobs.removedBytes)} MB), kept ${data.blobs.kept}`,
    `store.db tasks: ${verb} ${data.tasks.removed} whose task dir is gone, kept ${data.tasks.kept}`,
    ...(data.apply
      ? [
          data.vacuumError
            ? `store.db not vacuumed: ${data.vacuumError}`
            : `store.db vacuumed: ${megabytes(data.reclaimedBytes)} MB reclaimed`,
        ]
      : []),
  ];
};

/** The words of sessions (docs/specs/session-words.md): what is new, slowly. Never the reason that the cleanup fails. */
const keepWords = async (io: Io, [cleaned, packing]: (string | null)[]): Promise<void> => {
  let words: string | null = null;
  try {
    words = await collectWords(io.env);
  } catch {
    // index.db cannot be opened: `workit sessions` says why.
  }
  // The sweep wrote its own line already.
  if (packing || words)
    writeAutoGcNotice([cleaned, packing, words].filter(Boolean).join(" "), io.env);
};

const lowestPriority = (): void => {
  try {
    os.setPriority(os.constants.priority.PRIORITY_LOW);
  } catch {
    // It runs all the same.
  }
};

/** Pack what the sweep found due; the line for the person, or null. Never the reason that the cleanup fails. */
const packDue = async (io: Io, cwd: string, toPack: readonly string[]): Promise<string | null> => {
  if (!toPack.length) return null;
  try {
    const report = await packOldNotes(cwd, {
      env: io.env,
      callerSession: actorFromEnv(io.env).session,
      automatic: true,
      only: toPack,
    });
    const kept = report.packed.filter((entry) => entry.name !== null);
    const leftOut = kept.flatMap((entry) => entry.leftOut);
    const sum = (key: "bytes" | "packed") =>
      megabytes(report.packed.reduce((total, entry) => total + entry[key], 0));
    return (
      [
        kept.length &&
          `Workit packed ${kept.length} old scratch folder(s): ${sum("bytes")} MB are ${sum("packed")} MB now${leftOut.length ? `; ${leftOut.length} folder(s) that a tool had made were left out (${megabytes(leftOut.reduce((total, one) => total + one.bytes, 0))} MB)` : ""} (workit gc --packed names all, workit gc --restore <name> brings one back).`,
        report.left.length &&
          `Workit could not pack ${report.left.map((entry) => `${entry.path}: ${entry.reason}`).join("; ")}.`,
      ]
        .filter(Boolean)
        .join(" ") || null
    );
  } catch {
    return null;
  }
};

/** Old notes that reached their end (core/old-notes-expire.ts). Never the reason that the cleanup fails. */
const expire = async (io: Io): Promise<void> => {
  try {
    await expireOldNotes({
      env: io.env,
      actor: actorFromEnv(io.env),
      toldAt: oldNotesToldAt(io.env),
      tell: (line) => leaveOldNotesLine(line, io.env),
    });
  } catch {
    // They stay, and the next cleanup looks again.
  }
};

const packLines = (report: PackReport): string[] => [
  ...report.packed.flatMap((entry) =>
    entry.name === null
      ? [`removed ${entry.path}: it was empty`]
      : [
          `packed ${entry.path} as ${entry.name}: ${megabytes(entry.bytes)} MB, ${megabytes(entry.packed)} MB now`,
          ...leftOutLines(entry.leftOut),
        ],
  ),
  ...report.left.map((entry) => `not packed ${entry.path}: ${entry.reason}`),
  ...(report.busy ? [`nothing packed: ${report.busy}`] : []),
  ...(report.packed.some((entry) => entry.name !== null)
    ? ["workit gc --packed lists what is packed, workit gc --restore <name> brings one back"]
    : []),
];

const scratch = async (io: Io, argv: readonly string[]): Promise<number> => {
  const session = actorFromEnv(io.env).session;
  const apply = argv.includes("--apply");
  const sweep = sweepScratch(io.cwd, { apply, env: io.env, callerSession: session });
  const packing =
    apply && sweep.toPack.length
      ? await packOldNotes(io.cwd, { env: io.env, callerSession: session, only: sweep.toPack })
      : null;
  return emit(io, ok({ ...sweep, packing }), (data) => [
    ...scratchLines(data),
    ...(data.packing ? packLines(data.packing) : []),
  ]);
};

/** `--scratch --end <name>`: only a person knows that work nobody has a record of is over. */
const endScratch = async (io: Io, name: string, argv: readonly string[]): Promise<number> => {
  const agent = agentMarker(io.env);
  const command = personLine(["workit", "gc", "--scratch", "--end", name]);
  if (agent)
    return emit(
      io,
      fail("blocked", `an agent cannot say that work is over (${agent} is set)`, {
        unblock: `ask the user to run, in their own terminal: ${command}`,
      }),
    );
  if (argv.includes("--apply") || argv.includes("--dry-run"))
    return emit(io, fail("invalid_input", "--end takes no --apply or --dry-run: it packs now"));
  const session = actorFromEnv(io.env).session;
  const all = sweepScratch(io.cwd, { apply: false, env: io.env, callerSession: session }).entries;
  const found = all.filter(
    ({ path: dir }) =>
      dir === path.resolve(io.cwd, name) ||
      dir.endsWith(`${path.sep}${name.split("/").join(path.sep)}`),
  );
  if (found.length !== 1)
    return emit(
      io,
      fail(
        "not_found",
        found.length
          ? `${found.length} scratch folders are called ${name}: ${found.map((entry) => entry.path).join(", ")}`
          : `no scratch folder is called ${name}`,
        { unblock: "workit gc --scratch" },
      ),
    );
  const report = await packOldNotes(io.cwd, {
    env: io.env,
    callerSession: session,
    only: [found[0].path],
    isEnded: true,
  });
  return report.packed.length
    ? emit(io, ok(report), packLines)
    : emit(io, fail("blocked", report.busy ?? report.left[0]?.reason ?? "nothing to pack"));
};

const isInTrash = (cwd: string, name: string): boolean =>
  [...trashEntries(cwd), ...trashedBranches(cwd)].some((entry) => entry.name === name);

/** Left-out folders named under one in a list; `--json` has all. */
const TOOLS_SHOWN = 5;
const leftOutLines = (all: readonly LeftOut[]): string[] => [
  ...all
    .slice(0, TOOLS_SHOWN)
    .map(
      (one) =>
        `  left out: ${one.path}${one.packages === undefined ? "" : ` (${one.packages} packages)`}, ${one.files} files, ${megabytes(one.bytes)} MB: a tool made it`,
    ),
  ...(all.length > TOOLS_SHOWN
    ? [`  left out: ${all.length - TOOLS_SHOWN} more folders (--json names them)`]
    : []),
];

const goneGitLines = ({ goneGit }: OldNote): string[] =>
  goneGit
    ? [
        `  git in ${goneGit.first[0].path} pointed to ${goneGit.first[0].target}, which was gone${goneGit.count > 1 ? `; ${goneGit.count - 1} more like it` : ""}`,
      ]
    : [];

/** `--restore` of a packed folder; null when none is called `name`. */
const restoreNote = async (io: Io, name: string): Promise<number | null> => {
  const back = await restoreOldNotes(name, { env: io.env });
  if (!back) return null;
  if ("error" in back)
    return emit(io, fail("blocked", back.error, { unblock: "workit gc --packed" }));
  return emit(io, ok(back), ({ path: dir, note }) => [
    note
      ? `restored ${dir} (packed ${note.packedAt.slice(0, 10)}); the packed file stays`
      : `restored ${dir}; it was not packed yet`,
    ...(note ? [...leftOutLines(note.leftOut), ...goneGitLines(note)] : []),
  ]);
};

const packedTotal = (note: OldNote): number => note.parts.reduce((total, part) => total + part, 0);

const noteLine = (note: OldNote): string =>
  `${note.name}: packed ${note.packedAt.slice(0, 10)}${note.pr === null ? "" : `, PR #${note.pr}`}, ${note.files} files, ${megabytes(note.bytes)} MB, ${megabytes(packedTotal(note))} MB packed${note.format === "gzip" ? " (gzip)" : ""}, ${mayExpire(note) ? `kept until ${keptUntil(note)}` : "kept: not known to be on the trunk"}${note.dropped ? `; its ${note.dropped.files} scripts and logs were deleted on ${note.dropped.at.slice(0, 10)}` : ""}`;

/** Notes named under one folder in the list; `--json` has all. */
const HEADS_SHOWN = 3;

const packedLines = ({ notes, strays, waiting }: ReturnType<typeof listOldNotes>): string[] => [
  "workit gc --packed (--find <word> searches; workit gc --restore <name> brings one back)",
  ...(notes.length || strays.length || waiting.length ? [] : ["nothing is packed"]),
  ...notes.flatMap((note) => [
    noteLine(note),
    ...note.notes
      .slice(0, HEADS_SHOWN)
      .map((head) => `  ${head.path}${head.lines[0] ? `: ${head.lines[0]}` : ""}`),
    ...leftOutLines(note.leftOut),
    ...goneGitLines(note),
  ]),
  ...waiting.map((one) => `${one.name}: waits to be packed, readable at ${one.path}`),
  ...strays.map((file) => `${file}: its index is missing; tar -xf opens it`),
];

const foundLines =
  (word: string) =>
  ({ looked, hits, broken }: Found): string[] => [
    `workit gc --packed --find ${word}: ${hits.length ? `${hits.length} folder(s)` : "nothing found"}${looked === "index" ? ", by names and first lines; --all searches every file" : ""}`,
    ...hits.flatMap(({ note, hits: lines }) => [
      noteLine(note),
      ...lines.map(
        (hit) =>
          `  ${hit.path ? `${hit.path}${hit.line === null ? "" : `:${hit.line}`}: ` : ""}${hit.text}`,
      ),
    ]),
    ...[...new Set(broken.map((entry) => entry.reason))].map(
      (reason) =>
        `cannot read ${broken
          .filter((entry) => entry.reason === reason)
          .map((entry) => entry.name)
          .join(", ")}: ${reason}`,
    ),
  ];

const packed = async (io: Io, word: string | null, isAll: boolean): Promise<number> => {
  if (word === null)
    return isAll
      ? emit(io, fail("invalid_input", "--all goes with --find <word>"))
      : emit(io, ok(listOldNotes(io.env)), packedLines);
  return emit(io, ok(await findOldNotes(word, { all: isAll, env: io.env })), foundLines(word));
};

/** `gc --store`: a ledger it cannot read drops nothing, since a blob may be named there. */
const storeDbGc = (io: Io, apply: boolean): number => {
  if (isNativeOpsEnabled(io.env)) {
    const native = nativeGcStore({ env: io.env, cwd: io.cwd, apply, repo: io.cwd });
    if (native.ok) {
      const payload: StoreDbGc = native.data.missing
        ? { apply, blobs: null }
        : {
            apply,
            blobs: native.data.blobs,
            tasks: native.data.tasks,
            reclaimedBytes: native.data.reclaimedBytes,
            ...(native.data.vacuumError ? { vacuumError: native.data.vacuumError } : {}),
          };
      return emit(io, ok<StoreDbGc>(payload), storeDbLines);
    }
  }
  const root = storeRoot(io.cwd);
  if (!root.ok) return emit(io, fail("unavailable", root.error));
  // Every row: any of them may name a blob.
  const ledger = readLedger(io.cwd);
  if (!ledger.ok) return emit(io, fail("unavailable", `cannot read the ledger: ${ledger.error}`));
  try {
    const report = gcStoreDb(root.value.root, referencedDigests(ledger.value.rows), {
      dryRun: !apply,
    });
    return emit(io, ok<StoreDbGc>({ apply, ...(report ?? { blobs: null }) }), storeDbLines);
  } catch (error) {
    return emit(io, fail("unavailable", (error as Error).message));
  }
};

export async function run(argv: string[], io: Io): Promise<number> {
  if (argv.includes("--worktrees") && argv.includes("--branches"))
    return emit(io, fail("invalid_input", `pass --worktrees or --branches, not both: ${GC_USAGE}`));
  // Any other second form is an unknown argument of the first.
  const form: Form = argv.includes("--worktrees")
    ? "worktrees"
    : argv.includes("--trash")
      ? "trash"
      : argv.includes("--restore")
        ? "restore"
        : argv.includes("--branches")
          ? "branches"
          : argv.includes("--remote")
            ? "remote"
            : argv.includes("--procs")
              ? "procs"
              : argv.includes("--unstaged")
                ? "unstaged"
                : argv.includes("--store")
                  ? "storeDb"
                  : argv.includes("--scratch")
                    ? "scratch"
                    : argv.includes("--packed")
                      ? "packed"
                      : argv.includes("--auto")
                        ? "auto"
                        : "store";
  const name = form === "restore" ? argv[argv.indexOf("--restore") + 1] : undefined;
  if (form === "restore" && (!name || name.startsWith("-")))
    return emit(io, fail("invalid_input", `--restore needs a name (workit gc --trash lists them)`));
  let remoteName: string | undefined;
  let remoteNameIndex = -1;
  if (form === "remote") {
    for (let index = 0; index < argv.length; index += 1) {
      const arg = argv[index];
      if (arg === "--remote-name") {
        if (remoteName !== undefined)
          return emit(io, fail("invalid_input", "--remote-name may only be passed once"));
        const value = argv[index + 1];
        if (!value || value.startsWith("-"))
          return emit(io, fail("invalid_input", "--remote-name requires a remote name"));
        remoteName = value;
        remoteNameIndex = index + 1;
        index += 1;
      } else if (arg.startsWith("--remote-name=")) {
        if (remoteName !== undefined)
          return emit(io, fail("invalid_input", "--remote-name may only be passed once"));
        const value = arg.slice("--remote-name=".length);
        if (!value || value.startsWith("-"))
          return emit(io, fail("invalid_input", "--remote-name requires a remote name"));
        remoteName = value;
      }
    }
  }
  /** The word after `flag`; null when it is missing. */
  const valueOf = (flag: string): string | null | undefined => {
    const at = argv.indexOf(flag);
    if (at < 0) return undefined;
    const value = argv[at + 1];
    return !value || value.startsWith("-") ? null : value;
  };
  const end = form === "scratch" ? valueOf("--end") : undefined;
  const word = form === "packed" ? valueOf("--find") : undefined;
  if (end === null)
    return emit(io, fail("invalid_input", "--end needs a name (workit gc --scratch lists them)"));
  if (word === null) return emit(io, fail("invalid_input", "--find needs a word"));
  const unknown = argv.find(
    (arg, at) =>
      !ALLOWED[form].has(arg) &&
      !(name && argv[at - 1] === "--restore") &&
      !(end && argv[at - 1] === "--end") &&
      !(word && argv[at - 1] === "--find") &&
      !(form === "remote" && (at === remoteNameIndex || arg.startsWith("--remote-name="))),
  );
  if (unknown) return emit(io, fail("invalid_input", `unknown argument ${unknown}: ${GC_USAGE}`));
  if (argv.includes("--apply") && argv.includes("--dry-run"))
    return emit(io, fail("invalid_input", "pass --apply or --dry-run, not both"));
  if (form === "trash" && argv.includes("--purge-now"))
    return emit(io, ok(emptyTrash(io.cwd, actorFromEnv(io.env), io.env)), purgeNowLines);
  if (form === "trash") {
    const worktrees = trashEntries(io.cwd).map((entry) => ({
      ...entry,
      bytes: directoryBytes(entry.path),
    }));
    return emit(io, ok({ worktrees, branches: trashedBranches(io.cwd) }), trashLines);
  }
  if (name) {
    const code = isInTrash(io.cwd, name) ? null : await restoreNote(io, name);
    if (code !== null) return code;
    const restored = restoreTrash(io.cwd, name);
    return "error" in restored
      ? emit(io, fail("blocked", restored.error, { unblock: "workit gc --trash" }))
      : emit(io, ok(restored), restoreLines);
  }
  if (form === "storeDb") return storeDbGc(io, argv.includes("--apply"));
  if (form === "scratch") return end ? endScratch(io, end, argv) : scratch(io, argv);
  if (form === "packed") return packed(io, word ?? null, argv.includes("--all"));
  if (form === "auto") {
    const envCwd = io.env.WORKIT_AUTO_GC_CWD?.trim();
    const targetCwd = envCwd && samePath(io.cwd, gcStateDir(io.env)) ? envCwd : io.cwd;
    const report = runAutoGc(targetCwd, {
      actor: actorFromEnv(io.env),
      env: io.env,
      force: argv.includes("--force"),
    });
    if (report.ran) {
      // Only the process that a hook started for this: it does nothing else after it.
      if (io.env.WORKIT_AUTO_GC_CWD) lowestPriority();
      await expire(io);
      await keepWords(io, [report.summary, await packDue(io, targetCwd, report.toPack)]);
    }
    return emit(io, ok(report), autoGcLines);
  }
  if (form === "unstaged")
    return emit(
      io,
      ok(sweepUnstagedBackups(io.cwd, { apply: argv.includes("--apply") })),
      unstagedLines,
    );
  if (form === "procs") {
    try {
      const report = await reapOrphans({
        env: io.env,
        actor: actorFromEnv(io.env),
        caller: null,
        apply: argv.includes("--apply"),
      });
      return emit(io, ok(report), procLines);
    } catch (error) {
      return emit(io, fail("unavailable", (error as Error).message));
    }
  }
  if (form === "remote") {
    const apply = argv.includes("--apply");
    const includeOthers = argv.includes("--include-others");
    const connected = gcDeps.remoteForge(io, remoteName);
    if (!connected.ok) return forgeFail(io, connected);
    if (apply) {
      // Deleting merged remote branches uses the normal `push` grant, never `release` (#1198).
      const grant = requireGrant(io.cwd, "push", {
        forge: connected.data.isForge,
        target: () => pushTarget(io.cwd, connected.data.remote),
      });
      if (!grant.allowed)
        return emit(
          io,
          fail("blocked", grant.error, {
            unblock: grant.unblock,
            data: { reason: grant.reason },
          }),
        );
    }
    const sweep = progressFor(io).runSync(
      "Sweeping remote branches",
      () =>
        sweepRemoteBranches(io.cwd, {
          apply,
          actor: actorFromEnv(io.env),
          forge: connected.data.forge,
          remote: connected.data.remote,
          includeOthers,
          auth: connected.data.auth,
        }),
      (result) => (result.ok ? "done" : "failed"),
    );
    if (!sweep.ok) return forgeFail(io, sweep);
    return emit(io, ok(sweep.data), remoteLines);
  }
  if (form === "branches") {
    const reached = gcDeps.forge(io);
    const forge = "skipped" in reached ? null : reached;
    const sweep = progressFor(io).runSync(
      "Sweeping branches",
      () =>
        sweepBranches(io.cwd, {
          apply: argv.includes("--apply"),
          continue: argv.includes("--continue"),
          actor: actorFromEnv(io.env),
          forge,
          ...("skipped" in reached ? { forgeSkipped: reached.skipped } : {}),
        }),
      () => "done",
    );
    return emit(io, ok(sweep), branchLines);
  }
  if (form === "worktrees") {
    const sweep = progressFor(io).runSync(
      "Sweeping worktrees",
      () =>
        sweepWorktrees(io.cwd, {
          apply: argv.includes("--apply"),
          actor: actorFromEnv(io.env),
          env: io.env,
        }),
      () => "done",
    );
    return emit(io, ok(sweep), sweepLines);
  }
  const dryRun = argv.includes("--dry-run");
  const pruneRecovery = argv.includes("--prune-recovery");
  if (pruneRecovery && !dryRun && !argv.includes("--yes"))
    return emit(
      io,
      fail("blocked", "--prune-recovery deletes the 2.x recovery copies; confirm with --yes", {
        unblock: "workit gc --prune-recovery --yes",
      }),
    );
  const store = new TaskStore(workspaceRootFor({ cwd: io.cwd }));
  const location = store.location();
  const markers = pruneMarkers(stateDir(io.env), {
    dryRun,
    storeDir: location.ok ? location.data.dir : undefined,
  });
  const logs = location.ok ? pruneCheckLogs(location.data.dir, { dryRun }) : null;
  const captures = location.ok ? pruneCaptures(location.data.dir, { dryRun }) : null;
  const ledgerPrune = pruneLedgerChecks(io.cwd, { dryRun });
  const ledgerChecks = ledgerPrune.ok ? ledgerPrune.value : null;
  const ledgerChecksError = ledgerPrune.ok ? undefined : ledgerPrune.error;
  const result = progressFor(io).runSync(
    "Collecting garbage",
    () => store.collectGarbage({ dryRun, pruneRecovery }),
    (r) => (r.ok ? "done" : "failed"),
  );
  if (!result.ok)
    return emit(
      io,
      fail(result.code === "busy" ? "busy" : "failed", `${result.code}: ${result.error}`, {
        data: { code: result.code, details: result.details, markers },
        ...(result.code === "busy" ? { unblock: "retry `workit gc`" } : {}),
      }),
    );
  const configBackups = sweepConfigBackups(stateDir(io.env), { dryRun });
  return emit(
    io,
    ok({
      ...result.data,
      logs,
      captures,
      ledgerChecks,
      ...(ledgerChecksError ? { ledgerChecksError } : {}),
      markers,
      configBackups,
    }),
    (data) => {
      const verb = data.dryRun ? "would" : "did";
      const { compacted, blobs, legacyRecovery } = data;
      return [
        `workit gc${data.dryRun ? " (dry run)" : ""}`,
        `task logs: ${verb} compact ${compacted.tasks.length} (${compacted.eventsFolded} events folded${data.dryRun ? "" : `, ${megabytes(compacted.bytesBefore)} → ${megabytes(compacted.bytesAfter)} MB`})${data.retried.length ? `; changed meanwhile, next run: ${data.retried.join(", ")}` : ""}${data.failed.length ? `; failed ${data.failed.join(", ")}` : ""}`,
        `candidate blobs: ${verb} remove ${blobs.removed} (${megabytes(blobs.removedBytes)} MB), kept ${blobs.kept}`,
        `temporary files: ${verb} remove ${data.temporary.removed}`,
        markerLine(data.markers),
        ...backupLines(data.configBackups),
        ...(legacyRecovery
          ? [
              legacyRecovery.removed
                ? `2.x recovery copies: removed ${legacyRecovery.path} (${legacyRecovery.files} files, ${megabytes(legacyRecovery.bytes)} MB)`
                : `2.x recovery copies: ${legacyRecovery.path} holds ${legacyRecovery.files} files (${megabytes(legacyRecovery.bytes)} MB) no longer used; delete with \`workit gc --prune-recovery --yes\``,
            ]
          : []),
        ...(data.logs
          ? [
              `check logs: ${verb} remove ${data.logs.removed} (${megabytes(data.logs.removedBytes)} MB), kept ${data.logs.kept} (newest ${LOG_RETENTION.maxCount}, ≤${LOG_RETENTION.maxAgeMs / 86_400_000} days)`,
            ]
          : []),
        ...(data.captures
          ? [
              `verdict captures: ${verb} remove ${data.captures.removed} (${megabytes(data.captures.removedBytes)} MB), kept ${data.captures.kept} (newest ${LOG_RETENTION.maxCount}, ≤${LOG_RETENTION.maxAgeMs / 86_400_000} days)`,
            ]
          : []),
        ...(data.ledgerChecks
          ? [
              `ledger checks: ${verb} prune ${data.ledgerChecks.pruned} merged >${data.ledgerChecks.retentionDays}d (${megabytes(data.ledgerChecks.bytesBefore)} → ${megabytes(data.ledgerChecks.bytesAfter)} MB), kept ${data.ledgerChecks.kept}`,
            ]
          : data.ledgerChecksError
            ? [`ledger checks: skipped (${data.ledgerChecksError})`]
            : []),
      ];
    },
  );
}
