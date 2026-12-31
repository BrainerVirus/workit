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
// Every form refuses an argument it does not know (exit 2), so a caller built
// for an older or newer CLI never falls through to the task-store gc.
import { progressFor } from "../progress";
import { LOG_RETENTION, pruneCaptures, pruneCheckLogs } from "@workit-dev/core/src/checks";
import { TaskStore } from "@workit-dev/core/src/core/task-store";
import { emit, fail, ok, type Io } from "../output";
import { workspaceRootFor } from "../task";
import { requireGrant } from "@workit-dev/core/src/autonomy";
import { pushTarget } from "@workit-dev/core/src/core/remotes";
import {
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
import { personLine } from "@workit-dev/core/src/core/person-command";
import { stateDir } from "@workit-dev/core/src/core/workit-paths.mjs";
import {
  directoryBytes,
  restoreScratch,
  trashedScratches,
  type ScratchEntryInTrash,
} from "@workit-dev/core/src/core/scratch-trash";
import { sweepScratch, type ScratchSweep } from "@workit-dev/core/src/core/cleanup-scratch";
import { runAutoGc, type AutoGcReport } from "@workit-dev/core/src/core/cleanup-auto";
import { samePath } from "@workit-dev/core/src/fanout-worktree";
import { gcStateDir } from "@workit-dev/core/src/hooks/auto-gc";
import {
  sweepUnstagedBackups,
  type UnstagedSweep,
} from "@workit-dev/core/src/git/unstaged-backups";

/** The usage line (the registry's gc entry carries the same text). */
const GC_USAGE =
  "workit gc [--dry-run | --apply] [--prune-recovery --yes] | --worktrees [--apply] | --trash [--purge-now] | --restore <name> | --branches [--apply] [--continue] | --remote [--apply | --dry-run] [--include-others] [--remote-name <name>] | --procs [--apply] | --unstaged [--apply] | --store [--apply] | --scratch [--apply | --dry-run] | --auto [--force]";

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
  | "auto"
  | "store";

const ALLOWED: Record<Form, ReadonlySet<string>> = {
  unstaged: new Set(["--unstaged", "--apply", "--dry-run", "--json"]),
  storeDb: new Set(["--store", "--apply", "--dry-run", "--json"]),
  scratch: new Set(["--scratch", "--apply", "--dry-run", "--json"]),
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
    `workit gc --scratch${data.apply ? "" : " (dry run; --apply moves ended-session folders to the trash)"}`,
    ...(data.entries.length ? [] : ["no scratch folders found"]),
    ...data.entries.map((entry) => {
      const verb =
        entry.action === "keep"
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
    ...data.trashed.map(
      (name) => `moved to the trash; undo: ${personLine(["workit", "gc", "--restore", name])}`,
    ),
    ...data.purged.map((name) => `purged ${name} from the trash`),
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
    ...data.trashedScratch.map(
      (name) =>
        `moved a scratch dir to the trash; undo: ${personLine(["workit", "gc", "--restore", name])}`,
    ),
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

type Trash = {
  worktrees: (TrashEntry & { bytes: number })[];
  branches: TrashedBranch[];
  scratches: (ScratchEntryInTrash & { bytes: number })[];
};

const trashLines = (data: Trash): string[] => [
  "workit gc --trash (workit gc --restore <name> puts one back)",
  ...(data.worktrees.length || data.branches.length || data.scratches.length
    ? []
    : ["the trash is empty"]),
  ...data.worktrees.map(
    (entry) =>
      `${entry.name}${entry.branch ? ` [${entry.branch}]` : ""}: trashed ${entry.at.slice(0, 10)}, ${megabytes(entry.bytes)} MB, kept until ${entry.until}, was ${entry.from}`,
  ),
  ...data.scratches.map(
    (entry) =>
      `${entry.name}: trashed ${entry.at.slice(0, 10)}, ${megabytes(entry.bytes)} MB, kept until ${entry.until}, was ${entry.from}`,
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

const restoreLines = (data: TrashRestore & { scratch?: string }): string[] => [
  data.scratch !== undefined
    ? `restored ${data.scratch}`
    : data.path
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
  const unknown = argv.find(
    (arg, at) =>
      !ALLOWED[form].has(arg) &&
      !(name && argv[at - 1] === "--restore") &&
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
    const scratches = trashedScratches(io.env).map((entry) => ({
      ...entry,
      bytes: directoryBytes(entry.path),
    }));
    return emit(io, ok({ worktrees, branches: trashedBranches(io.cwd), scratches }), trashLines);
  }
  if (name) {
    const scratch = restoreScratch(name, io.env);
    const restored =
      scratch === null
        ? restoreTrash(io.cwd, name)
        : "error" in scratch
          ? scratch
          : { path: null, branch: null, scratch: scratch.path, notes: [] };
    return "error" in restored
      ? emit(io, fail("blocked", restored.error, { unblock: "workit gc --trash" }))
      : emit(io, ok(restored), restoreLines);
  }
  if (form === "storeDb") return storeDbGc(io, argv.includes("--apply"));
  if (form === "scratch") {
    const report = sweepScratch(io.cwd, {
      apply: argv.includes("--apply"),
      env: io.env,
      callerSession: actorFromEnv(io.env).session,
    });
    return emit(io, ok(report), scratchLines);
  }
  if (form === "auto") {
    const envCwd = io.env.WORKIT_AUTO_GC_CWD?.trim();
    const targetCwd = envCwd && samePath(io.cwd, gcStateDir(io.env)) ? envCwd : io.cwd;
    const report = runAutoGc(targetCwd, {
      actor: actorFromEnv(io.env),
      env: io.env,
      force: argv.includes("--force"),
    });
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
