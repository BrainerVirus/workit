// Safe automatic background cleanup (`workit gc --auto`, #1248).
//
// Enforces a 10-minute rate limit under `<state>/gc/auto.stamp` (atomic `wx`
// claim lock, bypassable with `force: true` for deterministic tests or explicit
// operator runs). Runs only strictly safe, reversible/expired cleanups:
// - merged clean worktrees -> 14-day trash + expired trash purge + merged gone branches
// - expired hook/state markers
// - >30d merged ledger check rows
// - ended-session owned scratch folders (never unknown-owner, active, in-use, or KEEP)
//
// Writes a single concise pending-notice line to `<state>/gc/pending-notice.json`
// ONLY when something was cleaned up or needs the user's attention; completely
// silent when 0 actions occurred.
import fs from "node:fs";
import path from "node:path";
import {
  AUTO_GC_INTERVAL_MS,
  autoGcStamp,
  claimStampLock,
  isFreshStamp,
  writeAutoGcNotice,
  writeStamp,
} from "../hooks/auto-gc";
import { gitDirs } from "../git/facts";
import { type LedgerActor } from "../ledger";
import { pruneLedgerChecks } from "../ledger-file";
import { resolveStore } from "../store/paths";
import { sweepWorktrees } from "./cleanup";
import { SCRATCH_ATTENTION_BYTES, sweepScratch } from "./cleanup-scratch";
import { pruneMarkers } from "./markers";
import { personLine, personStepsIn } from "./person-command";
import { stateDir, worktreesDir } from "./workit-paths.mjs";
import { workspaceCleanup } from "./workspaces";

const MAX_REPOS = 10;
/** Commands the notice spells out; the rest are in `workit gc --trash`. */
const UNDO_SHOWN = 3;

export type AutoGcCounts = {
  reposChecked: number;
  worktreesTrashed: number;
  trashPurged: number;
  goneBranchesDeleted: number;
  markersRemoved: number;
  ledgerChecksPruned: number;
  scratchRemoved: number;
  scratchReclaimedBytes: number;
  /** Scratch dirs with something in them, which the trash has now. */
  scratchTrashed: number;
  unknownScratchCount: number;
  unknownScratchBytes: number;
  attentionNotes: string[];
  /** For each trashed worktree (with its scratch dir) and scratch dir, the command that brings it back. */
  undo: string[];
};

export type AutoGcReport = {
  ran: boolean;
  skipped: "rate_limited" | "busy" | null;
  /** Concise one-line summary when something happened or needs attention; null when silent. */
  summary: string | null;
  counts: AutoGcCounts;
};

export type AutoGcOptions = {
  actor: LedgerActor;
  env?: NodeJS.ProcessEnv;
  force?: boolean;
  now?: number;
  intervalMs?: number;
};

const emptyCounts = (): AutoGcCounts => ({
  reposChecked: 0,
  worktreesTrashed: 0,
  trashPurged: 0,
  goneBranchesDeleted: 0,
  markersRemoved: 0,
  ledgerChecksPruned: 0,
  scratchRemoved: 0,
  scratchReclaimedBytes: 0,
  scratchTrashed: 0,
  unknownScratchCount: 0,
  unknownScratchBytes: 0,
  attentionNotes: [],
  undo: [],
});

const canonical = (dir: string): string => {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
};

/** Resolve the main repository checkout from a linked worktree's `.git` file, or null. */
const mainRepoOfWorktree = (worktree: string): string | null => {
  try {
    const dotGit = path.join(worktree, ".git");
    if (!fs.lstatSync(dotGit).isFile()) return null;
    const match = /^gitdir:\s*(.+)$/mu.exec(fs.readFileSync(dotGit, "utf8"));
    if (!match) return null;
    const admin = path.resolve(worktree, match[1].trim());
    // `<main>/.git/worktrees/<name>` -> `<main>`
    if (path.basename(path.dirname(admin)) !== "worktrees") return null;
    const commonGit = path.dirname(path.dirname(admin));
    if (path.basename(commonGit) !== ".git") return null;
    const main = path.dirname(commonGit);
    return fs.existsSync(main) ? main : null;
  } catch {
    return null;
  }
};

/** Discover `cwd`'s repo plus any repos with managed worktrees under `<state>/worktrees/`. */
const discoverRepos = (cwd: string, env: NodeJS.ProcessEnv): string[] => {
  const seen = new Set<string>();
  const repos: string[] = [];
  const add = (dir: string) => {
    if (repos.length >= MAX_REPOS) return;
    const dirs = gitDirs(dir);
    if (!dirs?.top) return;
    // Deduplicate by git commonDir so adding `cwd` (when inside a linked worktree)
    // prevents also sweeping from the main checkout, which would otherwise fail
    // the `inside(cwd, entry.path)` guard for the active linked worktree (#1248).
    const key = canonical(dirs.commonDir || dirs.top);
    if (seen.has(key)) return;
    seen.add(key);
    repos.push(dirs.top);
  };
  if (cwd) add(cwd);
  const wtRoot = worktreesDir(env);
  try {
    for (const repoDir of fs.readdirSync(wtRoot, { withFileTypes: true })) {
      if (repos.length >= MAX_REPOS) break;
      if (!repoDir.isDirectory() || repoDir.isSymbolicLink() || repoDir.name === ".trash") continue;
      const fullRepo = path.join(wtRoot, repoDir.name);
      try {
        for (const slice of fs.readdirSync(fullRepo, { withFileTypes: true })) {
          if (slice.name === ".trash" || !slice.isDirectory() || slice.isSymbolicLink()) continue;
          const main = mainRepoOfWorktree(path.join(fullRepo, slice.name));
          if (main) {
            add(main);
            break;
          }
        }
      } catch {
        // Unreadable repo dir skipped.
      }
    }
  } catch {
    // No managed worktrees root yet.
  }
  return repos;
};

const formatSize = (bytes: number): string =>
  bytes >= 1024 * 1024 * 1024
    ? `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

const plural = (n: number, singular: string, pluralForm = `${singular}s`): string =>
  `${n} ${n === 1 ? singular : pluralForm}`;

/** Build a single concise summary line, or null when nothing happened and nothing needs attention. */
const formatAutoGcSummary = (counts: AutoGcCounts): string | null => {
  const cleaned: string[] = [];
  if (counts.worktreesTrashed > 0)
    cleaned.push(`trashed ${plural(counts.worktreesTrashed, "merged worktree")}`);
  if (counts.scratchTrashed > 0)
    cleaned.push(
      `trashed ${plural(counts.scratchTrashed, "scratch dir")} (${formatSize(counts.scratchReclaimedBytes)})`,
    );
  if (counts.undo.length > 0)
    cleaned.push(
      `${cleaned.pop()} (undo: ${counts.undo.slice(0, UNDO_SHOWN).join(" | ")}${counts.undo.length > UNDO_SHOWN ? ` | and ${counts.undo.length - UNDO_SHOWN} more: workit gc --trash` : ""})`,
    );
  if (counts.trashPurged > 0)
    cleaned.push(
      `purged ${plural(counts.trashPurged, "expired trash entry", "expired trash entries")}`,
    );
  if (counts.goneBranchesDeleted > 0)
    cleaned.push(
      `deleted ${plural(counts.goneBranchesDeleted, "merged branch", "merged branches")}`,
    );
  if (counts.scratchRemoved > 0)
    cleaned.push(`cleared ${plural(counts.scratchRemoved, "empty scratch dir")}`);
  if (counts.markersRemoved > 0)
    cleaned.push(`pruned ${plural(counts.markersRemoved, "expired marker")}`);
  if (counts.ledgerChecksPruned > 0)
    cleaned.push(`pruned ${plural(counts.ledgerChecksPruned, "old ledger check")}`);

  const attention: string[] = [...counts.attentionNotes];
  if (counts.unknownScratchCount > 0 && counts.unknownScratchBytes >= SCRATCH_ATTENTION_BYTES) {
    attention.push(
      `${plural(counts.unknownScratchCount, "unknown-owner scratch dir")} (${formatSize(counts.unknownScratchBytes)}) need review (\`workit gc --scratch\`)`,
    );
  }
  if (cleaned.length === 0 && attention.length === 0) return null;
  const parts = [cleaned.join(", "), attention.join("; ")].filter(Boolean);
  return `Workit auto-cleanup: ${parts.join("; ")}.`;
};

/**
 * Run the rate-limited automatic cleanup sweep. Writes a pending notice file
 * only when something was cleaned up or needs the user's attention.
 */
export function runAutoGc(cwd: string, options: AutoGcOptions): AutoGcReport {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now();
  const intervalMs = options.intervalMs ?? AUTO_GC_INTERVAL_MS;
  const stamp = autoGcStamp(env);
  const lock = `${stamp}.claim`;
  const counts = emptyCounts();

  if (!options.force && isFreshStamp(stamp, now, intervalMs))
    return { ran: false, skipped: "rate_limited", summary: null, counts };

  try {
    fs.mkdirSync(path.dirname(stamp), { recursive: true });
  } catch {
    return { ran: false, skipped: "busy", summary: null, counts };
  }
  if (!claimStampLock(lock, now, intervalMs))
    return { ran: false, skipped: "busy", summary: null, counts };

  try {
    if (!options.force && isFreshStamp(stamp, now, intervalMs))
      return { ran: false, skipped: "rate_limited", summary: null, counts };

    const repos = discoverRepos(cwd, env);
    for (const repo of repos) {
      counts.reposChecked += 1;
      if (workspaceCleanup(repo).mode === "keep") continue;
      try {
        const wt = sweepWorktrees(repo, {
          apply: true,
          automatic: true,
          actor: options.actor,
          env,
        });
        counts.undo.push(
          ...[...wt.trashed.map(({ name }) => name), ...wt.trashedScratch].map((name) =>
            personStepsIn(repo, [["workit", "gc", "--restore", name]]),
          ),
        );
        counts.scratchTrashed += wt.trashedScratch.length;
        counts.worktreesTrashed += wt.trashed.length;
        counts.goneBranchesDeleted += wt.deletedBranches.length;
        counts.trashPurged += (wt.purge?.purged.length ?? 0) + (wt.purge?.branches.length ?? 0);
        for (const note of wt.notes) {
          if (/trash.*over.*size limit|cannot read the ledger/iu.test(note))
            counts.attentionNotes.push(note);
        }
      } catch {
        // Fail open per repository.
      }
      try {
        const pruned = pruneLedgerChecks(repo, { dryRun: false });
        if (pruned.ok) counts.ledgerChecksPruned += pruned.value.pruned;
      } catch {
        // Fail open per repository.
      }
    }

    try {
      const store = cwd ? resolveStore(cwd) : null;
      const storeDir = store && !(store instanceof Error) ? store.dir : undefined;
      const markers = pruneMarkers(stateDir(env), { dryRun: false, now, storeDir });
      counts.markersRemoved += markers.removed;
    } catch {
      // Fail open on marker prune.
    }

    try {
      const skipCheckout = cwd ? workspaceCleanup(cwd).mode === "keep" : true;
      const scratch = sweepScratch(cwd, {
        apply: true,
        env,
        callerSession: options.actor.session,
        now,
        skipCheckout,
      });
      counts.scratchRemoved += scratch.removed.length - scratch.trashed.length;
      counts.scratchReclaimedBytes += scratch.reclaimedBytes;
      counts.scratchTrashed += scratch.trashed.length;
      counts.undo.push(
        ...scratch.trashed.map((name) => personLine(["workit", "gc", "--restore", name])),
      );
      counts.trashPurged += scratch.purged.length;
      for (const entry of scratch.entries) {
        if (entry.ownerState === "unknown") {
          counts.unknownScratchCount += 1;
          counts.unknownScratchBytes += entry.bytes;
        }
      }
    } catch {
      // Fail open on scratch sweep.
    }

    writeStamp(stamp, now);
    const summary = formatAutoGcSummary(counts);
    if (summary) writeAutoGcNotice(summary, env, now);
    return { ran: true, skipped: null, summary, counts };
  } finally {
    try {
      fs.rmSync(lock, { force: true });
    } catch {
      // Abandoned lock expires after intervalMs.
    }
  }
}
