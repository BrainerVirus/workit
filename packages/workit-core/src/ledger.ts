// The run ledger (design §2.1 S13, §2.2; D13, D14, D17, D18): an append-only,
// repo-wide JSONL file of decisions, rulings, verdicts and handoff notes.
//
// - Location (D13): `$(git rev-parse --git-common-dir)/workit/ledger/ledger.jsonl`
//   in a git repo, so every worktree shares one ledger and it survives worktree
//   removal and `git clean`. `<cwd>/.workit/ledger/` is used only when git
//   says the directory is not a repository; any other git failure is
//   `unavailable`, never a silent split into a second ledger.
// - Concurrency: one row (at most MAX_LINE_BYTES, plus its fence newline) is
//   one `write(2)` on an O_APPEND descriptor. POSIX promises atomicity only
//   for pipes (PIPE_BUF), not regular files; what we rely on is that local
//   filesystems (ext4, xfs, btrfs, apfs, NTFS via FILE_APPEND_DATA) position
//   every O_APPEND write at the end under the inode lock, so small single
//   writes never interleave. That does not hold on network filesystems (NFS,
//   SMB, FUSE), so when statfs reports one the append runs under an advisory
//   lock directory instead. A short write is reported as `unavailable`. Every row is written as
//   `\n<row>\n` in that one write, so a row always starts on a fresh line:
//   a torn tail a killed writer leaves, even one that lands after this
//   writer read the tail, stays on its own line and is skipped, and never
//   swallows an acknowledged row. The cost is a blank line between rows,
//   which the reader skips; ledgers written before the fence read the same.
// - Reader tolerance (D17): unknown keys are kept and ignored, unparsable
//   lines and rows without the required keys are skipped and counted, and the
//   file is never rewritten. `seq` is the row's position among valid rows (a
//   lock-free appender cannot allocate one); a row supersedes an older one by
//   its `id`, and only a row of the same type, session and branch (and verdict
//   kind) may.
// - Trust (D18): the threat model is honest mistakes and accidental
//   self-certification, not adversarial agents. `ledger verdict` rows are
//   `observer:"agent_asserted"`; `observer:"workit_cli"` is reserved for rows
//   written by observing verbs through `appendObserved`. `actor.attested` is
//   never trusted. A verdict is `current` when it still applies to the code and
//   `accepted` only when it is current, passing, independent (not self, a
//   known session, not an author) and no current independent verdict fails.
//   Merge gates read only `accepted`.
// - Verdict keying (§2.2): a verdict stores the HEAD SHA it judged plus
//   `base`, the stable patch-id of `base...head` and an exact diff hash. It is
//   `fresh` (same head; verdicts on a dirty worktree are refused, so the head
//   is the judged tree), `carried` (new head, same patch-id AND same exact
//   diff AND, for a pass, byte-identical own files the base left alone, or
//   a head that is exactly the judged head cleanly rebased (cleanRebase): a
//   rebase that only moved the base; or a trusted verdict whose
//   follow-up change is lane none, or test-only for a unit verdict, see
//   core/policy/carry.ts) or `stale`.
// - Integrity (D18): every row the CLI appends carries `prevHash` (sha256 of
//   the previous line) and `rowHash` (sha256 over `prevHash` and the row), a
//   running chain. A row without it after the chain began, or whose hashes do
//   not match, is reported as unverified (`workit ledger verify-integrity`, a
//   warning in `ledger check`). Appends are never refused, but verdict gates
//   (`checkVerdicts`) never accept an unverified or pre-chain verdict, nor a
//   `--session` verdict whose id no SubagentStart hook issued, and ignore
//   an unverified row's `supersedes`. The chain is keyless: it stops a row
//   appended or edited by hand, not a forger who recomputes the hashes.
//   The file is created 0600 (POSIX).
// - Branch renames: rows keyed to a branch's earlier names (from its reflog)
//   count for it, up to the rename.
//
// Plain TS over the git binary, plus the configured trunk (vcsConfig) for the
// default base; no task store.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NO_VERDICT, ownMatch, type OwnFacts } from "./accepted-at";
import { resolveStateDir } from "./core/logger";
import { hostAwareLockTimeout } from "./core/store-lock";
import { verdictDrift, type CarryRule, type Drift } from "./core/policy/carry";
import { isCheckName } from "./check-config";
// Not ./checks: it reaches SQLite, which no hook loads (this module is on the hooks' path).
import { CAPTURE_MAX_BYTES, storeCapture, type StoredCapture } from "./core/blob-file";
import { defaultBase } from "./git/default-base";
import { gitDirs, originUrl, withinCall } from "./git/facts";
import { readBranchCommit } from "./git/refs-read";
import {
  GIT_TIMEOUTS,
  currentBranch,
  headSha,
  parseRemoteUrl,
  PINNED_DIFF,
  patchId,
  patchIdOfDiff,
  sameOwnChange,
  trackedChangedPaths,
  worktreeTree,
} from "./git/rev";
import { hostSessionFromEnv, issuedBinding, STAMPING_HOSTS } from "./host-session";
import { bumpStandingRev } from "./hooks/standing-signal";
import { resolveStore } from "./store/paths";
import { putBlob } from "./store/clone-db/blobs";
import { withStoreDb } from "./store/clone-db/tasks";

export const LEDGER_VERSION = 1;
/** The largest row (including its newline) that one append may carry. */
export const MAX_LINE_BYTES = 4096;

export const VERDICT_RESULTS = [
  "verified",
  "tests-verified",
  "type-check-only",
  "blocked",
  "failed",
] as const;
export type VerdictResult = (typeof VERDICT_RESULTS)[number];
const PASSING: ReadonlySet<string> = new Set(["verified", "tests-verified", "type-check-only"]);
const FAILING: ReadonlySet<string> = new Set(["failed", "blocked"]);
/** Results that prove a behavior change; `type-check-only` never does (S17). */
export const STRONG_RESULTS: ReadonlySet<string> = new Set(["verified", "tests-verified"]);

/**
 * How the branch's current code was reviewed: `verified` only with an
 * accepted independent verdict; `self-reviewed` when the only current strong
 * verdict is the author's own (`--self`), never shown as verified.
 */
export type ReviewLabel = "verified" | "self-reviewed" | "unreviewed";
export const VERDICT_KINDS = ["unit", "live", "perf", "review"] as const;
export type VerdictKind = (typeof VERDICT_KINDS)[number];
export const VERDICT_SURFACES = ["ui", "cli", "api"] as const;
export type VerdictSurface = (typeof VERDICT_SURFACES)[number];
export type Observer = "agent_asserted" | "workit_cli";

/** Row types written by the CLI's own PR verbs (S10/S11); the only PR→branch source. */
export const PR_ROW_TYPES: ReadonlySet<string> = new Set([
  "pr.created",
  "pr.status",
  "pr.merged",
  "pr.linked",
]);

/** Row types `workit git hold` writes: the user's "not yet" for a branch, and its end. */
export const HOLD_ROW_TYPES: ReadonlySet<string> = new Set(["branch.hold", "branch.hold.cleared"]);

/**
 * The branch's live hold (`workit git hold`): the newest `branch.hold` the CLI
 * wrote for it, unless a later `branch.hold.cleared` or a push that moved the
 * branch (`push.verified`) ended it. A hold grants nothing and never changes
 * the endpoint; the Stop hook only stops asking to push or open a PR.
 */
export function branchHold(rows: readonly ReadRow[], branch: string): ReadRow | null {
  let hold: ReadRow | null = null;
  for (const row of rows) {
    if (row.branch !== branch || row.observer !== "workit_cli") continue;
    if (row.type === "branch.hold") hold = row;
    else if (row.type === "branch.hold.cleared" || row.type === "push.verified") hold = null;
  }
  return hold;
}

/** Who wrote a row. Unverified: the environment says so (D18). */
export type LedgerActor = {
  host: string;
  session: string | null;
  agentId: string | null;
};

/** The code state a row was recorded against (§2.2). */
export type CodeKey = {
  branch: string | null;
  head: string | null;
  /** The base ref the patch-id was computed against (e.g. `origin/main`). */
  base: string | null;
  baseSha: string | null;
  patchId: string | null;
  /** sha256 of the exact `base...head` diff (whitespace-sensitive), minus line positions. */
  diffHash: string | null;
  /** Worktree tree key, only when recorded on the checked-out branch. */
  tree: string | null;
  dirty: boolean | null;
};

type RowCommon = CodeKey & {
  v: number;
  id: string;
  at: string;
  type: string;
  actor: LedgerActor;
  pr?: number;
  /** The `id` of an older row of the same type, session and branch (and kind) that this one replaces. */
  supersedes?: string;
};

export type DecisionRow = RowCommon & {
  type: "decision";
  what: string;
  why: string;
  refs: string[];
  /** A tie-breaker agent's call (`--by decider`): never the user's answer, never a verdict. */
  by?: "decider";
  /** Each decider's view when the call was recorded after weighing more than one. */
  views?: string[];
  /** What the user said to keep when work finishes (`branch:`, `worktree:`, `proc:`): cleanup leaves it. */
  keep?: string[];
};

export const KEEP_KINDS = ["branch", "worktree", "proc"] as const;
export type KeepKind = (typeof KEEP_KINDS)[number];
export type KeepTarget = { kind: KeepKind; target: string };

/**
 * A `--keep` value: `branch:<name>`, `worktree:<path>` or `proc:<id>`; null
 * when the kind is unknown or the target empty. A worktree path is resolved
 * against `cwd`.
 */
export function parseKeepTarget(value: string, cwd: string): KeepTarget | null {
  const colon = value.indexOf(":");
  if (colon < 0) return null;
  const kind = value.slice(0, colon) as KeepKind;
  const target = value.slice(colon + 1).trim();
  if (!KEEP_KINDS.includes(kind) || !target || target.startsWith("-")) return null;
  return { kind, target: kind === "worktree" ? path.resolve(cwd, target) : target };
}

export type RulingRow = RowCommon & {
  type: "ruling";
  what: string;
  why: string;
  costIfWrong: string;
  refs: string[];
};
export type SelfReason = "flag" | "no_session";
/**
 * Where a verdict's session came from: the environment (the host's hook),
 * `--session` (named by the caller, shown in `ledger check` so a human can
 * spot a claimed verifier id) or `--as` (minted from the environment's).
 */
export type SessionSource = "env" | "flag" | "as";
export type VerdictRow = RowCommon & {
  type: "verdict";
  kind: VerdictKind;
  result: VerdictResult;
  how: string;
  surface: VerdictSurface | null;
  observer: Observer;
  /** Not an independent verdict: `--self`, or no session to tell it from the author. */
  self: boolean;
  selfReason: SelfReason | null;
  sessionSource: SessionSource;
  /** The issued session's own subagent presented the token its hook bound the id to. */
  sessionBound?: boolean;
  evidenceRefs: string[];
  /**
   * The configured checks' evidence on the head when an independent verified verdict was recorded (#509);
   * `base` is the merge base a `pre-existing` red check also failed on (#771); `rowId` and
   * `logDigest` name the local check run it relied on (none for CI).
   */
  checkEvidence?: CheckEvidenceItem[];
  /** Files the verifier stored with the verdict (`--capture`), content addressed under blobs/captures. */
  captures?: StoredCapture[];
  /** Untracked files in the judged worktree when the verdict was recorded (they do not block it). */
  untracked?: string[];
  untrackedCount?: number;
};
export type CheckEvidenceItem = {
  name: string;
  status: string;
  via: string | null;
  base?: string;
  rowId?: string;
  logDigest?: string | null;
};
export type HandoffRow = RowCommon & {
  type: "handoff";
  note: string | null;
  next: string;
  /** Was `next` given with --next (true) or computed (false)? Absent on older rows. */
  nextGiven?: boolean;
};
/**
 * A lead's standing order for every worker of a fanout ("no new dependencies").
 * `stop` marks the stop line: running workers stop and report.
 */
export type StandingRow = RowCommon & {
  type: "standing";
  fanout: string;
  what: string;
  stop?: true;
};
/** Ends one standing order (`target`), or every one recorded before it (null). */
export type StandingClearedRow = RowCommon & {
  type: "standing.cleared";
  fanout: string;
  target: string | null;
};

export type LedgerRow =
  | DecisionRow
  | RulingRow
  | VerdictRow
  | HandoffRow
  | StandingRow
  | StandingClearedRow;
/**
 * A row's place in the hash chain: `verified` (the CLI wrote it and it is
 * unchanged), `unverified` (see UnverifiedReason) or `legacy` (written before
 * the ledger had a chain).
 */
export type RowIntegrity = "verified" | "unverified" | "legacy";
/**
 * unsigned: no chain fields (hand-appended) · hash_mismatch: edited ·
 * broken_link: a row before it was edited or removed · duplicate_id: a copy
 * of an earlier row (a replayed line).
 */
export type UnverifiedReason = "unsigned" | "hash_mismatch" | "broken_link" | "duplicate_id";
/** A row as read back: any known or future type, plus its position. */
export type ReadRow = RowCommon &
  Record<string, unknown> & {
    seq: number;
    superseded: boolean;
    /** The row names a `supersedes` target the reader refused (D18 supersede rules). */
    supersedeIgnored: boolean;
    /** Set only when read with `{ integrity: true }`. */
    integrity?: RowIntegrity;
    /** Why an `unverified` row is unverified. */
    integrityReason?: UnverifiedReason;
  };

export type LedgerError = {
  ok: false;
  code: "invalid_input" | "blocked" | "busy" | "unavailable" | "not_found";
  error: string;
  unblock?: string;
};
export type LedgerResult<T> = { ok: true; value: T } | LedgerError;

const err = (code: LedgerError["code"], error: string, unblock?: string): LedgerError => ({
  ok: false,
  code,
  error,
  ...(unblock ? { unblock } : {}),
});

// ---------------------------------------------------------------------------
// git plumbing (bounded, never prompts, C locale so messages are matchable)

type GitRun = { ok: boolean; stdout: string; stderr: string };

const gitRun = (cwd: string, args: string[], timeoutMs: number = GIT_TIMEOUTS.local): GitRun => {
  const run = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      LC_ALL: "C",
      LANGUAGE: "C",
    },
  });
  return {
    ok: run.status === 0,
    stdout: run.stdout ?? "",
    stderr: run.error ? String(run.error.message) : (run.stderr ?? ""),
  };
};

const git = (cwd: string, args: string[]): string | null => {
  const run = gitRun(cwd, args);
  const value = run.ok ? run.stdout.trim() : "";
  return value ? value : null;
};

const safeRef = (value: string): boolean => value.length > 0 && !value.startsWith("-");

/** The commit a ref resolves to, or null. A local branch is read from the git files when they are plain. */
export function resolveCommit(cwd: string, ref: string): string | null {
  if (!safeRef(ref)) return null;
  const branch = /^refs\/heads\/(.+)$/u.exec(ref)?.[1];
  return (
    (branch ? readBranchCommit(cwd, branch) : null) ??
    git(cwd, ["rev-parse", "--verify", "-q", `${ref}^{commit}`])
  );
}

/** A local branch's tip, falling back to its remote-tracking ref on origin. */
export function branchHead(cwd: string, branch: string): string | null {
  if (!safeRef(branch)) return null;
  return (
    resolveCommit(cwd, `refs/heads/${branch}`) ??
    resolveCommit(cwd, `refs/remotes/origin/${branch}`)
  );
}

// The default base lives in git/default-base.ts (shared with the review lane).
export { defaultBase };

/**
 * sha256 of the exact `base...head` diff with the pinned options rev.ts uses
 * for patch-ids, plus `--binary`. Unlike `git patch-id --stable` it keeps
 * whitespace, so a re-indent (meaningful in Python, YAML, Makefiles) changes
 * it. Hunk headers lose their line numbers and `index` lines are dropped, so a
 * base change elsewhere in the same file does not. Deterministic across git
 * versions (no `patch-id --verbatim` dependency).
 */
export function diffHash(cwd: string, base: string, head: string): string | null {
  const diff = binaryRangeDiff(cwd, base, head);
  return diff ? hashOfDiff(diff) : null;
}

/** The pinned `base...head` diff with `--binary`, or null when it fails or is empty. */
export const binaryRangeDiff = (cwd: string, base: string, head: string): string | null => {
  if (!safeRef(base) || !safeRef(head)) return null;
  const diff = gitRun(
    cwd,
    ["diff", ...PINNED_DIFF, "--binary", `${base}...${head}`, "--"],
    GIT_TIMEOUTS.worktree,
  );
  return diff.ok && diff.stdout ? diff.stdout : null;
};

export const hashOfDiff = (diff: string): string => {
  const hash = createHash("sha256");
  for (const line of diff.split("\n")) {
    if (line.startsWith("index ")) continue;
    hash.update(line.startsWith("@@ ") ? "@@" : line);
    hash.update("\n");
  }
  return `sha256:${hash.digest("hex")}`;
};

/**
 * patchId and diffHash of one range from a single `git diff` (#284 N6): with
 * `--full-index` already pinned, `--binary` changes only binary files'
 * sections, so a diff without a `GIT binary patch` section is byte for byte
 * the one patchId reads. A range touching a binary file still asks patchId's
 * own diff: git 2.43's patch-id skips binary sections (range-keys.test.ts
 * shows equal ids), but that is not a documented guarantee, and a patch-id
 * must never change (verdicts carry on it).
 */
export function rangeKeys(
  cwd: string,
  base: string,
  head: string,
): { patchId: string | null; diffHash: string | null } {
  const diff = binaryRangeDiff(cwd, base, head);
  if (!diff) return { patchId: patchId(cwd, base, head), diffHash: null };
  return {
    patchId: /^GIT binary patch$/mu.test(diff)
      ? patchId(cwd, base, head)
      : patchIdOfDiff(cwd, diff),
    diffHash: hashOfDiff(diff),
  };
}

/**
 * Whether `to` (on `toBase`) is exactly the judged `from` (on `fromBase`)
 * rebased cleanly onto the moved base: a 3-way merge of `from` onto
 * `merge-base(toBase, to)` with `merge-base(fromBase, from)` as the ancestor
 * has no conflict and yields `to`'s tree. Hunks are anchored to the
 * ancestor, so an edit moved elsewhere in a file, a conflict resolved by
 * hand, or any other change in the branch's files makes the trees differ.
 * False when git cannot tell (no `merge-tree --merge-base`, before 2.40).
 */
function cleanRebase(
  cwd: string,
  range: { from: string; to: string; fromBase: string; toBase: string },
): boolean {
  if (!Object.values(range).every(safeRef)) return false;
  const fromFork = git(cwd, ["merge-base", range.fromBase, range.from]);
  const toFork = git(cwd, ["merge-base", range.toBase, range.to]);
  if (!fromFork || !toFork || fromFork === toFork) return false;
  const merged = gitRun(
    cwd,
    ["merge-tree", "--write-tree", "--no-messages", `--merge-base=${fromFork}`, toFork, range.from],
    GIT_TIMEOUTS.worktree,
  );
  const tree = merged.ok ? merged.stdout.split("\n")[0]?.trim() : null;
  return Boolean(tree) && tree === git(cwd, ["rev-parse", "--verify", "-q", `${range.to}^{tree}`]);
}

// ---------------------------------------------------------------------------
// store root (D13)

export type StoreRoot = { root: string; shared: boolean };

/**
 * Where workit state lives for `cwd`: `<git common dir>/workit` (shared by all
 * worktrees of the repo), or `<cwd>/.workit` only when git reports that `cwd`
 * is not inside a repository (or git is not installed). A broken repository
 * or a refused (dubious-ownership) repository is `unavailable`. The task
 * store resolves the same way (store/paths.ts).
 */
export function storeRoot(cwd: string): LedgerResult<StoreRoot> {
  const location = resolveStore(path.resolve(cwd));
  if (location instanceof Error)
    return err(
      "unavailable",
      location.message.replace(/; fix the repository.*$/u, ""),
      / does not exist /u.test(location.message)
        ? "run workit from a directory that exists"
        : "fix the repository (git status should work here) or run from a non-git directory",
    );
  return { ok: true, value: { root: location.dir, shared: location.shared } };
}

export function ledgerPath(cwd: string): LedgerResult<string> {
  const root = storeRoot(cwd);
  return root.ok ? { ok: true, value: path.join(root.value.root, "ledger", "ledger.jsonl") } : root;
}

// ---------------------------------------------------------------------------
// append

/** The acting identity from the environment (host-session.ts: WORKIT_SESSION_ID, else the host's own shell session id). */
export function actorFromEnv(env: NodeJS.ProcessEnv): LedgerActor {
  const value = (key: string): string | null => {
    const raw = env[key]?.trim();
    return raw ? raw : null;
  };
  const acting = hostSessionFromEnv(env);
  return {
    host: acting.host ?? "cli",
    session: acting.session,
    agentId: value("WORKIT_AGENT_ID"),
  };
}

const newId = (): string => `${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;

// statfs magic numbers of network/userspace filesystems (linux/magic.h).
const NETWORK_FS_TYPES: ReadonlySet<number> = new Set([
  0x6969, // NFS
  0x517b, // SMB
  0xfe534d42, // SMB2
  0xff534d42, // CIFS
  0x65735546, // FUSE (sshfs, rclone, …)
  0x5346414f, // AFS
  0x00c36400, // Ceph
  0x01021997, // 9P
  0x47504653, // GPFS
  0x0bd00bd0, // Lustre
]);

/** True when `type` (statfs f_type on Linux) names a network or FUSE filesystem. */
export const isNetworkFsType = (type: number): boolean => NETWORK_FS_TYPES.has(type >>> 0);

const onNetworkFs = (dir: string): boolean => {
  if (process.platform !== "linux") return false;
  try {
    return isNetworkFsType(fs.statfsSync(dir).type);
  } catch {
    return false;
  }
};

const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

const LOCK_OWNER = "owner";

const lockToken = (lock: string): string | null => {
  try {
    return fs.readFileSync(path.join(lock, LOCK_OWNER), "utf8");
  } catch {
    return null;
  }
};

/** Last sign of life: the owner file's mtime, else the directory's. */
const lockAgeMs = (lock: string): number | null => {
  for (const target of [path.join(lock, LOCK_OWNER), lock]) {
    try {
      return Date.now() - fs.statSync(target).mtimeMs;
    } catch {
      // try the next
    }
  }
  return null;
};

/**
 * Advisory lock directory for network filesystems (`mkdir` and `rename` are
 * atomic on NFS too). The holder writes a random ownership token into it and
 * releases only a lock that still carries its own token. A lock idle for
 * LOCK_STALE_MS is taken over by `reap`, which renames it aside, checks that
 * the renamed lock still holds the token the taker judged stale, and puts it
 * back otherwise. So of two takers racing for one stale lock, at most one
 * removes it, and neither removes a lock the other has since acquired.
 */
export const ledgerLock = {
  /** mkdir + token; null when the lock is held. */
  acquire(lock: string): string | null {
    try {
      fs.mkdirSync(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
      throw error;
    }
    const token = `${process.pid}-${randomBytes(8).toString("hex")}`;
    fs.writeFileSync(path.join(lock, LOCK_OWNER), token);
    return token;
  },
  /** Remove the lock only if it still carries `token`. */
  release(lock: string, token: string): boolean {
    if (lockToken(lock) !== token) return false;
    const tomb = `${lock}.release-${randomBytes(6).toString("hex")}`;
    try {
      fs.renameSync(lock, tomb);
    } catch {
      return false;
    }
    if (lockToken(tomb) !== token) {
      // Lost a race with a reaper and a new holder: give the lock back.
      try {
        fs.renameSync(tomb, lock);
      } catch {
        // A third holder exists; the renamed lock is not ours to keep.
      }
      return false;
    }
    fs.rmSync(tomb, { recursive: true, force: true });
    return true;
  },
  /** The lock's current token (null when absent or not yet written). */
  token: lockToken,
  /** Take over a lock judged stale while it carried `observed`. */
  reap(lock: string, observed: string | null): boolean {
    const tomb = `${lock}.reap-${randomBytes(6).toString("hex")}`;
    try {
      fs.renameSync(lock, tomb);
    } catch {
      return false; // another taker got there first, or the holder released
    }
    if (lockToken(tomb) === observed) {
      fs.rmSync(tomb, { recursive: true, force: true });
      return true;
    }
    try {
      fs.renameSync(tomb, lock);
    } catch {
      // Someone acquired a fresh lock meanwhile; leave theirs alone.
      fs.rmSync(tomb, { recursive: true, force: true });
    }
    return false;
  },
};

/**
 * Run `fn` holding the ledger's advisory lock; null when it stays held for
 * `waitMs`. The wait blocks the thread, so in-process hosts (OpenCode,
 * MCP) wait at most 250 ms by default; the CLI keeps LOCK_WAIT_MS.
 */
export function withLedgerLock<T>(
  file: string,
  fn: () => T,
  waitMs: number = hostAwareLockTimeout(LOCK_WAIT_MS),
): T | null {
  const lock = `${file}.lock`;
  const deadline = Date.now() + waitMs;
  let token: string | null = null;
  for (;;) {
    token = ledgerLock.acquire(lock);
    if (token) break;
    const observed = lockToken(lock);
    const age = lockAgeMs(lock);
    if (age !== null && age > LOCK_STALE_MS && ledgerLock.reap(lock, observed)) continue;
    if (Date.now() >= deadline) return null;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  try {
    return fn();
  } finally {
    ledgerLock.release(lock, token);
  }
}

/** `heldLock`: the caller holds the file's lock (withLedgerLock), so never take it again. */
export type AppendOptions = {
  now?: Date;
  forceLock?: boolean;
  heldLock?: boolean;
  /** A store root resolved earlier (`storeRoot`), used instead of resolving `cwd` again (#835). */
  store?: StoreRoot;
};

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
/** The chain hash of a row: over the previous line's hash and the row without `rowHash`. */
const chainHash = (prevHash: string | null, body: string): string =>
  sha256(`${prevHash ?? ""}\n${body}`);
/** Enough tail to hold the previous row (rows are at most MAX_LINE_BYTES). */
const TAIL_BYTES = 64 * 1024;

/**
 * The last complete (newline-terminated) non-empty line before `size`, read
 * from the tail. An unterminated tail is a torn row or another appender's
 * write still in flight, so it is not chained onto. A line longer than the
 * window (a hand-written one) is read whole by widening the window, so the
 * link stays exact.
 */
const lastLine = (fd: number, size: number): string | null => {
  for (let span = Math.min(size, TAIL_BYTES); span > 0; span = Math.min(size, span * 2)) {
    const buffer = Buffer.alloc(span);
    fs.readSync(fd, buffer, 0, span, size - span);
    const end = buffer.lastIndexOf(0x0a);
    if (end < 0) {
      if (span === size) return null;
      continue;
    }
    // Skip blank lines (a fence) back to the last non-empty complete line.
    let stop = end;
    let text = "";
    while (stop >= 0) {
      const start = buffer.lastIndexOf(0x0a, stop - 1);
      text = buffer.toString("utf8", start + 1, stop).trim();
      if (text) {
        // Its start must be inside the window (or be the file's start).
        if (start >= 0 || span === size) return text;
        break;
      }
      if (start < 0) {
        if (span === size) return null;
        break;
      }
      stop = start;
    }
    if (span === size) return text || null;
  }
  return null;
};

/** A ledger created before 0600 loses its group/other bits on the next append. */
const tighten = (fd: number): void => {
  try {
    if ((fs.fstatSync(fd).mode & 0o077) !== 0) fs.fchmodSync(fd, 0o600);
  } catch {
    // Not the owner (a shared store): the append still goes through.
  }
};

/** The line to write, given the file's current last line (null: empty file). */
export type LineBuilder = (previous: string | null) => LedgerResult<string>;

export function appendLine(
  file: string,
  build: LineBuilder,
  options: AppendOptions,
): LedgerResult<void> {
  const write = (): LedgerResult<void> => {
    // a+ = O_APPEND|O_RDWR: every write lands at the end, and we can still
    // peek at the tail to chain onto the last row.
    // 0600: rows name sessions, branches and verdict notes (audit N14).
    const fd = fs.openSync(file, "a+", 0o600);
    try {
      if (process.platform !== "win32") tighten(fd);
      const line = build(lastLine(fd, fs.fstatSync(fd).size));
      if (!line.ok) return line;
      // The leading newline is unconditional and part of the same write: a
      // torn fragment can land after any tail check, so only a fence written
      // with the row keeps the row from starting mid-line (#495).
      const bytes = Buffer.from(`\n${line.value}`);
      const written = fs.writeSync(fd, bytes);
      if (written !== bytes.length)
        return err(
          "unavailable",
          `short write to ${file}: ${written} of ${bytes.length} bytes; the row is torn and will be skipped`,
        );
      return { ok: true, value: undefined };
    } finally {
      fs.closeSync(fd);
    }
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (options.heldLock || (!options.forceLock && !onNetworkFs(path.dirname(file))))
      return write();
    const locked = withLedgerLock(file, write);
    return (
      locked ??
      err(
        "busy",
        `ledger lock ${file}.lock is held`,
        "retry; remove the .lock directory if no workit process is running",
      )
    );
  } catch (error) {
    return err("unavailable", `cannot append to ${file}: ${(error as Error).message}`);
  }
}

export type NewRow<T extends LedgerRow> = Omit<T, "v" | "id" | "at">;

/**
 * Serialize a row chained onto `previous` (the file's last complete line).
 * Concurrent lock-free appenders may chain onto the same or an older line;
 * the reader accepts a link to any earlier line.
 */
export const sealed = (row: object, id: string, at: string, previous: string | null) => {
  const { prevHash: _prev, rowHash: _row, ...fields } = row as Record<string, unknown>;
  const prevHash = previous === null ? null : sha256(previous);
  const body = { v: LEDGER_VERSION, id, at, ...fields, prevHash };
  const full = { ...body, rowHash: chainHash(prevHash, JSON.stringify(body)) };
  return { full, line: `${JSON.stringify(full)}\n` };
};

function appendRaw<T>(cwd: string, row: object, options: AppendOptions): LedgerResult<T> {
  const file: LedgerResult<string> = options.store
    ? { ok: true, value: path.join(options.store.root, "ledger", "ledger.jsonl") }
    : ledgerPath(cwd);
  if (!file.ok) return file;
  const id = newId();
  const at = (options.now ?? new Date()).toISOString();
  let full: unknown = null;
  const written = appendLine(
    file.value,
    (previous) => {
      const next = sealed(row, id, at, previous);
      const bytes = Buffer.byteLength(next.line);
      if (bytes > MAX_LINE_BYTES)
        return err(
          "invalid_input",
          `ledger row is ${bytes} bytes; the limit is ${MAX_LINE_BYTES}. Shorten the text and pass details by --ref <path|url>`,
        );
      full = next.full;
      return { ok: true, value: next.line };
    },
    options,
  );
  return written.ok ? { ok: true, value: full as T } : written;
}

/** Append one agent-level row (decision, ruling, verdict, handoff). */
export function appendRow<T extends LedgerRow>(
  cwd: string,
  row: NewRow<T>,
  options: AppendOptions = {},
): LedgerResult<T> {
  if ((row as { observer?: unknown }).observer === "workit_cli")
    return err("invalid_input", 'observer "workit_cli" is reserved for appendObserved');
  return appendRaw<T>(cwd, row, options);
}

/** The bytes `appendObserved` would write for `row` (its chain fields included). */
export function observedRowBytes(row: Record<string, unknown>): number {
  const sample = sealed({ ...row, observer: "workit_cli" }, newId(), new Date().toISOString(), "");
  return Buffer.byteLength(sample.line);
}

/**
 * Internal API for observing verbs only (S9b `check`, S10 `ci`, S11 `pr`/`git
 * commit`): append a row the CLI itself observed, stamped
 * `observer:"workit_cli"`. Never reachable from `workit ledger`.
 */
export function appendObserved(
  cwd: string,
  row: Record<string, unknown> & { type: string; actor: LedgerActor },
  options: AppendOptions = {},
): LedgerResult<Record<string, unknown>> {
  return appendRaw(cwd, { ...row, observer: "workit_cli" }, options);
}

/**
 * A row a host hook observed (a raw shell `git commit`), stamped
 * `observer:"host_hook"`: weaker than the CLI's own observation, but enough
 * to name the session that authored a commit (D18 honest-agent model).
 */
export function appendHookObserved(
  cwd: string,
  row: Record<string, unknown> & { type: string; actor: LedgerActor },
): LedgerResult<Record<string, unknown>> {
  return appendRaw(cwd, { ...row, observer: "host_hook" }, {});
}

// ---------------------------------------------------------------------------
// read (D17: tolerant)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

const normalizeActor = (value: unknown): LedgerActor => {
  const actor = isRecord(value) ? value : {};
  return {
    host: str(actor.host) ?? "unknown",
    session: str(actor.session),
    agentId: str(actor.agentId),
  };
};

type SupersedeRow = Pick<ReadRow, "type" | "actor"> & {
  self?: unknown;
  branch?: unknown;
  kind?: unknown;
  at?: unknown;
};

/**
 * May `by` supersede `target`? Same type, same known session, same branch
 * (`onBranch`: the target belongs to `by`'s branch, which follows renames),
 * for a verdict the same kind, later in the file, and a self verdict never
 * replaces an independent one.
 */
export function supersedeAllowed(
  by: SupersedeRow,
  target: SupersedeRow,
  onBranch: (target: SupersedeRow) => boolean = (row) =>
    (by.branch ?? null) === (row.branch ?? null),
): string | null {
  if (by.type !== target.type) return `a ${by.type} row cannot supersede a ${target.type} row`;
  if (!by.actor.session || by.actor.session !== target.actor.session)
    return "only the session that wrote a row can supersede it";
  if (!onBranch(target))
    return `the row is on another branch (${String(target.branch ?? "none")}); a row supersedes only one on its own branch`;
  if (by.type === "verdict" && (by.kind ?? "review") !== (target.kind ?? "review"))
    return `a ${String(by.kind ?? "review")} verdict cannot supersede a ${String(target.kind ?? "review")} verdict; record it with --kind ${String(target.kind ?? "review")}`;
  if (by.type === "verdict" && by.self === true && target.self !== true)
    return "a self verdict cannot replace an independent verdict";
  return null;
}

export type UnverifiedRow = {
  seq: number;
  id: string;
  type: string;
  branch: string | null;
  reason: UnverifiedReason;
};
/** The hash chain over the file: rows the CLI wrote, rows from before the chain, and the rest. */
export type LedgerIntegrity = {
  chained: number;
  legacy: number;
  unverified: UnverifiedRow[];
};
export type LedgerRead = {
  path: string;
  rows: ReadRow[];
  skipped: number;
  /** Only when read with `{ integrity: true }` (hashing every line has a cost). */
  integrity: LedgerIntegrity | null;
};

/**
 * Every valid row in append order. A missing file is empty. `integrity`
 * verifies the hash chain too (`ledger check`, `verify-integrity`); other
 * readers, such as the write gate, skip that cost.
 */
export function readLedger(
  cwd: string,
  options: { integrity?: boolean } = {},
): LedgerResult<LedgerRead> {
  const file = ledgerPath(cwd);
  return file.ok ? readLedgerAt(cwd, file.value, options) : file;
}

/** readLedger of the ledger file at `file` (branch renames read in `cwd`). */
export function readLedgerAt(
  cwd: string,
  file: string,
  options: { integrity?: boolean },
): LedgerResult<LedgerRead> {
  let text = "";
  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(file);
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return {
        ok: true,
        value: {
          path: file,
          rows: [],
          skipped: 0,
          integrity: options.integrity ? { chained: 0, legacy: 0, unverified: [] } : null,
        },
      };
    return err("unavailable", `cannot read ${file}: ${(error as Error).message}`);
  }
  const rows: ReadRow[] = [];
  let skipped = 0;
  const integrity: LedgerIntegrity = { chained: 0, legacy: 0, unverified: [] };
  // Hashes of every earlier line; null stands for the start of the file.
  // Lock-free appenders racing on one file chain onto whatever line they saw
  // last, which can be dozens of lines back, so any earlier line is a valid
  // link. An edited row fails its own hash and breaks every link to it.
  const earlier = new Set<string | null>([null]);
  let chainStarted = false;
  const ids = new Set<string>();
  for (const raw of text.split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    // Checked after this line is added: a row cannot name its own line.
    const linked = (prevHash: string | null): boolean => earlier.has(prevHash);
    if (options.integrity) earlier.add(sha256(trimmed));
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      skipped += 1;
      continue;
    }
    if (!isRecord(parsed) || !str(parsed.id) || !str(parsed.type) || !str(parsed.at)) {
      skipped += 1;
      continue;
    }
    let rowIntegrity: RowIntegrity | undefined = options.integrity ? "verified" : undefined;
    let reason: UnverifiedReason | null = null;
    if (!options.integrity) {
      // not verified on this read
    } else if (typeof parsed.rowHash === "string") {
      chainStarted = true;
      const { rowHash, ...body } = parsed;
      const prevHash = str(parsed.prevHash);
      if (chainHash(prevHash, JSON.stringify(body)) !== rowHash) reason = "hash_mismatch";
      else if (!linked(prevHash)) reason = "broken_link";
    } else if (chainStarted) reason = "unsigned";
    else rowIntegrity = "legacy";
    // A replayed copy of an earlier line hashes and links like the original.
    if (options.integrity && !reason && ids.has(parsed.id as string)) reason = "duplicate_id";
    if (options.integrity) ids.add(parsed.id as string);
    if (reason) rowIntegrity = "unverified";
    const pr = typeof parsed.pr === "number" && Number.isInteger(parsed.pr) ? parsed.pr : undefined;
    const row: ReadRow = {
      ...parsed,
      v: typeof parsed.v === "number" ? parsed.v : LEDGER_VERSION,
      id: parsed.id as string,
      at: parsed.at as string,
      type: parsed.type as string,
      actor: normalizeActor(parsed.actor),
      branch: str(parsed.branch),
      head: str(parsed.head),
      base: str(parsed.base),
      baseSha: str(parsed.baseSha),
      patchId: str(parsed.patchId),
      diffHash: str(parsed.diffHash),
      tree: str(parsed.tree),
      dirty: typeof parsed.dirty === "boolean" ? parsed.dirty : null,
      ...(pr === undefined ? {} : { pr }),
      ...(str(parsed.supersedes) ? { supersedes: parsed.supersedes as string } : {}),
      seq: rows.length + 1,
      superseded: false,
      supersedeIgnored: false,
      ...(rowIntegrity ? { integrity: rowIntegrity } : {}),
      ...(reason ? { integrityReason: reason } : {}),
    };
    rows.push(row);
    if (!options.integrity) continue;
    if (rowIntegrity === "verified") integrity.chained += 1;
    else if (rowIntegrity === "legacy") integrity.legacy += 1;
    else if (reason)
      integrity.unverified.push({
        seq: row.seq,
        id: row.id,
        type: row.type,
        branch: row.branch,
        reason,
      });
  }
  // Only a well-formed supersede link counts; anything else is ignored. A
  // link across branch names is checked against the renames (reflog read
  // only for such links, once per branch). An unverified row's link never
  // counts: a hand-appended row cannot retire another one (N13).
  const scopes = new Map<string, BranchScope>();
  const scopeOf = (branch: string): BranchScope => {
    let scope = scopes.get(branch);
    if (!scope) scopes.set(branch, (scope = branchScope(cwd, branch)));
    return scope;
  };
  const byId = new Map<string, ReadRow>();
  for (const row of rows) {
    const target = row.supersedes ? byId.get(row.supersedes) : undefined;
    if (
      target &&
      row.integrity !== "unverified" &&
      supersedeAllowed(row, target, renameAwareBranch(scopeOf, row.branch)) === null
    )
      target.superseded = true;
    else if (row.supersedes) row.supersedeIgnored = true;
    if (!byId.has(row.id)) byId.set(row.id, row);
  }
  // A read that saw exactly the stat'ed file remembers its chain breaks.
  if (options.integrity && stat && Buffer.byteLength(text) === stat.size)
    tamperCache.set(file, {
      size: stat.size,
      stamp: fileStamp(stat),
      breaks: integrity.unverified.filter((row) => TAMPER_REASONS.has(row.reason)),
    });
  return {
    ok: true,
    value: {
      path: file,
      rows,
      skipped,
      integrity: options.integrity ? integrity : null,
    },
  };
}

/** Chain breaks honest appends never produce: a row edited, removed or moved. */
const TAMPER_REASONS: ReadonlySet<UnverifiedReason> = new Set(["hash_mismatch", "broken_link"]);
const tamperCache = new Map<string, { size: number; stamp: string; breaks: UnverifiedRow[] }>();
/** Inode, mtime and ctime: `touch -r` can restore an mtime, never a ctime. */
const fileStamp = (stat: fs.Stats): string => `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}`;

/**
 * Rows anywhere in the ledger whose chain shows an edit, a removal or a move
 * (`hash_mismatch`, `broken_link`). Cached per file size and mtime; empty
 * when the ledger cannot be read.
 */
export function ledgerTampering(cwd: string): UnverifiedRow[] {
  const file = ledgerPath(cwd);
  if (!file.ok) return [];
  try {
    const stat = fs.statSync(file.value);
    const cached = tamperCache.get(file.value);
    if (cached && cached.size === stat.size && cached.stamp === fileStamp(stat))
      return cached.breaks;
  } catch {
    return [];
  }
  const read = readLedger(cwd, { integrity: true });
  return read.ok
    ? (read.value.integrity?.unverified ?? []).filter((row) => TAMPER_REASONS.has(row.reason))
    : [];
}

/** How to repair a tampered ledger: see what broke, then start a new one and re-record. */
export function tamperedUnblock(cwd: string): string {
  const file = ledgerPath(cwd);
  const where = file.ok ? file.value : "the ledger file";
  return `workit ledger verify-integrity  # lists the edited or missing rows; if the edit is understood, move ${where} aside (mv ${where} ${where}.tampered-<date>) and record the verdicts again`;
}

const tamperedWarning = (cwd: string, breaks: readonly UnverifiedRow[]): string =>
  `the ledger was edited, or a row was removed or moved (${breaks
    .slice(0, 3)
    .map((row) => `${row.reason} at row ${row.seq}`)
    .join(
      ", ",
    )}${breaks.length > 3 ? ", …" : ""}): no verdict is accepted until it is repaired. ${tamperedUnblock(cwd)}`;

export type RowFilter = {
  branch?: string;
  pr?: number;
  type?: string;
  last?: number;
};

export function filterRows(rows: readonly ReadRow[], filter: RowFilter): ReadRow[] {
  const matched = rows.filter(
    (row) =>
      (filter.branch === undefined || row.branch === filter.branch) &&
      (filter.pr === undefined || row.pr === filter.pr) &&
      (filter.type === undefined || row.type === filter.type),
  );
  return filter.last === undefined
    ? matched
    : matched.slice(Math.max(0, matched.length - filter.last));
}

// ---------------------------------------------------------------------------
// PR → branch (never from arbitrary rows)

export type PrBranch =
  | { ok: true; branch: string; source: "pr_row" | "forge_ref" }
  | { ok: false; reason: "unknown" | "ambiguous"; candidates: string[] };

/**
 * The branch a PR/MR number belongs to, from (1) rows the CLI's own PR verbs
 * observed (`PR_ROW_TYPES` with `observer:"workit_cli"`), else (2) a fetched
 * forge ref (`refs/pull/<n>/head`, `refs/merge-requests/<n>/head`, or the same
 * under `refs/remotes/<remote>/`) whose commit is the tip of exactly one local
 * branch. Forge refs that disagree, or a tip shared by several branches, are
 * `ambiguous`; nothing at all is `unknown`.
 */
export function branchForPr(cwd: string, rows: readonly ReadRow[], pr: number): PrBranch {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row.pr === pr && row.branch && PR_ROW_TYPES.has(row.type) && row.observer === "workit_cli")
      return { ok: true, branch: row.branch, source: "pr_row" };
  }
  const tips = git(cwd, [
    "for-each-ref",
    "--format=%(objectname)",
    `refs/pull/${pr}/head`,
    `refs/merge-requests/${pr}/head`,
    `refs/remotes/*/pull/${pr}/head`,
    `refs/remotes/*/merge-requests/${pr}/head`,
  ]);
  const shas = [...new Set((tips ?? "").split("\n").filter(Boolean))];
  if (shas.length === 0) return { ok: false, reason: "unknown", candidates: [] };
  if (shas.length > 1) return { ok: false, reason: "ambiguous", candidates: shas };
  const branches = (
    git(cwd, ["for-each-ref", "--format=%(refname:short)", "--points-at", shas[0], "refs/heads"]) ??
    ""
  )
    .split("\n")
    .filter(Boolean);
  if (branches.length === 1) return { ok: true, branch: branches[0], source: "forge_ref" };
  return branches.length === 0
    ? { ok: false, reason: "unknown", candidates: [] }
    : { ok: false, reason: "ambiguous", candidates: branches };
}

// ---------------------------------------------------------------------------
// code keys and verdict validity (§2.2)

/**
 * The code state of `branch` (default: the checked-out branch) against
 * `base` (default: defaultBase). The worktree tree is included only for the
 * checked-out branch.
 */
export function codeKey(
  cwd: string,
  options: {
    branch?: string | null;
    base?: string | null;
    /** A commit of the branch to key instead of its tip. */
    head?: string;
  } = {},
): CodeKey {
  const checkedOut = currentBranch(cwd);
  const branch = options.branch ?? checkedOut;
  const tip = branch ? branchHead(cwd, branch) : headSha(cwd);
  const head = options.head ?? tip;
  const base = options.base ?? defaultBase(cwd);
  const baseSha = base ? resolveCommit(cwd, base) : null;
  const onTree = branch !== null && branch === checkedOut && head === tip;
  const tree = onTree ? worktreeTree(cwd) : null;
  return {
    branch,
    head,
    base,
    baseSha,
    ...(base && head ? rangeKeys(cwd, base, head) : { patchId: null, diffHash: null }),
    tree: tree?.key ?? null,
    dirty: tree ? tree.dirty : null,
  };
}

export type VerdictBasis = "fresh" | "carried" | "stale" | "none";

type Keyed = {
  head: string | null;
  patchId: string | null;
  diffHash: string | null;
};

/** fresh: same head · carried: same non-null patch-id AND exact diff · stale: otherwise. */
export function verdictBasis(verdict: Keyed, current: Keyed): Exclude<VerdictBasis, "none"> {
  if (verdict.head && verdict.head === current.head) return "fresh";
  if (
    verdict.patchId &&
    verdict.patchId === current.patchId &&
    verdict.diffHash &&
    verdict.diffHash === current.diffHash
  )
    return "carried";
  return "stale";
}

export type RejectReason =
  | "stale"
  | "not_passing"
  | "self"
  | "no_session"
  | "author_session"
  | "failing_verdict"
  /** The only passing current verdict is `type-check-only`, which proves no behavior. */
  | "type_check_only"
  | "no_verdict"
  /** The verdict row is outside the CLI's hash chain: appended by hand, or pre-chain. */
  | "unsigned"
  /** The verdict row was edited after the CLI wrote it. */
  | "hash_mismatch"
  /** A row before the verdict was edited or removed. */
  | "broken_link"
  /** The verdict row repeats an earlier row's id (a replayed line). */
  | "duplicate_id"
  /** A `--session` verdict whose id no SubagentStart hook issued, recorded on a host. */
  | "unissued_session"
  /** An issued id recorded without the token its hook bound it to (another session reusing it). */
  | "unbound_session"
  /** A row somewhere in the ledger was edited, removed or moved: no verdict is accepted until it is repaired. */
  | "ledger_tampered";

export type VerdictEntry = {
  kind: string;
  basis: Exclude<VerdictBasis, "none">;
  /** The verdict still applies to the code (fresh or carried). */
  current: boolean;
  /** Independent: not self, a known session, not an author of the branch. */
  independent: boolean;
  /** current AND passing AND independent. */
  accepted: boolean;
  reasons: RejectReason[];
  /** Why a verdict on an older head still applies after a follow-up change (core/policy/carry.ts). */
  carry: CarryNote | null;
  verdict: ReadRow;
};

/** A verdict carried over a follow-up change: by which rule, from which judged head, over which files. */
export type CarryNote = { rule: CarryRule; since: string; files: string[] };

/** A stale verdict whose follow-up change is small and off risk paths: re-verify only these files. */
export type Reverify = { scope: "focused"; since: string; files: string[] };

/** `carried (lane none since <head>)`: how a carried verdict reads in `ledger check` and `pr status`. */
export const carryLabel = (carry: CarryNote): string =>
  carry.rule === "rebase"
    ? "carried (rebase: patch unchanged)"
    : `carried (${carry.rule === "lane-none" ? "lane none" : "tests only"} since ${carry.since.slice(0, 12)})`;

export type VerdictCheck = {
  branch: string;
  head: string | null;
  base: string | null;
  patchId: string | null;
  /** Newest current verdict (else newest verdict): does it still apply? */
  current: { basis: VerdictBasis; verdict: ReadRow | null };
  /** The carry of the accepted verdict (else of the newest current one), when a follow-up change carried it. */
  carry: CarryNote | null;
  /** No verdict applies, but the newest passing one is stale only by a small change: re-verify that. */
  reverify: Reverify | null;
  /**
   * What merge gates read: an accepted strong (`verified`/`tests-verified`)
   * verdict and no current independent failure. `type-check-only` never counts.
   */
  accepted: {
    accepted: boolean;
    verdict: ReadRow | null;
    reasons: RejectReason[];
  };
  review: ReviewLabel;
  /** The newest current, strong, self verdict when `review` is self-reviewed. */
  selfVerdict: ReadRow | null;
  verdicts: VerdictEntry[];
  authors: string[];
  /**
   * Things a human should read before trusting the result; none of them
   * blocks (D18): unverified ledger rows on the branch, and an author's own
   * failure newer than the accepted pass.
   */
  warnings: string[];
};

const isLiveVerdict = (row: ReadRow, retired: ReadonlySet<string>): boolean =>
  row.type === "verdict" && typeof row.result === "string" && !retired.has(row.id);

const VOID_TYPE = "verdict.voided";

export type VerdictVoid = {
  id: string;
  at: string;
  reason: string;
  by: string | null;
};

/** A `ledger void` row: the verdict it voids (`target`) and why. */
export type VerdictVoidRow = RowCommon & {
  type: "verdict.voided";
  observer: "workit_cli";
  target: string;
  targetResult: string | null;
  targetKind: string;
  reason: string;
};

/**
 * The verdicts the user voided (`workit ledger void`, #759), by verdict id.
 * Only a row `ledger void` wrote counts; with `chained`, only one that
 * verifies in the hash chain (a gate's reading), so a hand-appended void
 * retires nothing.
 */
export function verdictVoids(
  rows: readonly ReadRow[],
  options: { chained?: boolean } = {},
): Map<string, VerdictVoid> {
  const voids = new Map<string, VerdictVoid>();
  for (const row of rows)
    if (
      row.type === VOID_TYPE &&
      row.observer === "workit_cli" &&
      typeof row.target === "string" &&
      (options.chained ? row.integrity === "verified" : row.integrity !== "unverified") &&
      !voids.has(row.target)
    )
      voids.set(row.target, {
        id: row.id,
        at: row.at,
        reason: str(row.reason) ?? "",
        by: row.actor.session,
      });
  return voids;
}

/**
 * The command a user runs to void verdict `id`, from `cwd` when given (never
 * an agent: the CLI refuses an agent shell).
 */
export const voidCommand = (id: string, cwd?: string): string =>
  `workit${cwd ? ` --cwd ${cwd}` : ""} ledger void ${id} --reason "<why it is wrong on its face>"`;

/** The unblock of a merge or land refused over a failed verdict: fix and re-verify, or void a stray one. */
export const failedVerdictUnblock = (id: string | null): string =>
  `fix the change and have a non-author verify the new head, or the failing verdict's own session re-records with --supersedes; if it is wrong on its face (filed for another repo or branch), the user voids it in their own terminal: ${voidCommand(id ?? "<verdict id>")}`;

/** Sessions recorded in `Workit-Session:` trailers of `base...head` commits. */
function trailerSessions(cwd: string, base: string | null, head: string | null): string[] {
  if (!base || !head || !safeRef(base) || !safeRef(head)) return [];
  const out = git(cwd, [
    "log",
    "--format=%(trailers:key=Workit-Session,valueonly,separator=%x00)",
    `${base}..${head}`,
  ]);
  return (out ?? "")
    .split(/[\0\n]/u)
    .map((value) => value.trim())
    .filter(Boolean);
}

/** Does a row belong to a branch? Its own name, or an earlier name up to the rename. */
export type BranchScope = (row: Pick<ReadRow, "branch" | "at">) => boolean;

const RENAMED = /^branch: renamed refs\/heads\/(.+) to refs\/heads\/(.+)$/iu;

/**
 * The rows of `branch`, following `git branch -m` through the branch's
 * reflog (git moves the reflog with the branch): a row keyed to an earlier
 * name counts until that rename, so a name reused later does not leak in.
 */
export function branchScope(cwd: string, branch: string): BranchScope {
  const renamedAt = new Map<string, number>();
  // The branch's oldest reflog entry (its creation): rows of an older,
  // deleted branch that once had one of its earlier names predate it.
  let since = Number.NEGATIVE_INFINITY;
  if (safeRef(branch)) {
    const log = git(cwd, [
      "log",
      "-g",
      "--date=unix",
      "--format=%gd%x09%gs",
      `refs/heads/${branch}`,
      "--",
    ]);
    for (const line of (log ?? "").split("\n")) {
      const [selector = "", subject = ""] = line.split("\t");
      const seconds = Number(/@\{(\d+)\}$/u.exec(selector)?.[1]);
      if (!Number.isFinite(seconds)) continue;
      // Newest first: the last entry read is the oldest.
      since = seconds * 1000;
      const match = RENAMED.exec(subject);
      if (!match || match[1] === branch) continue;
      // Reflog times are whole seconds: the rename's second still counts.
      const until = (seconds + 1) * 1000;
      renamedAt.set(match[1], Math.max(renamedAt.get(match[1]) ?? 0, until));
    }
  }
  return (row) => {
    if (row.branch === branch) return true;
    const until = row.branch === null ? undefined : renamedAt.get(row.branch);
    if (until === undefined) return false;
    const at = Date.parse(row.at);
    return at >= since && at <= until;
  };
}

/** `supersedeAllowed`'s branch test for rows on `branch`, following its renames. */
const renameAwareBranch = (scopeOf: (branch: string) => BranchScope, branch: unknown) => {
  return (target: SupersedeRow): boolean => {
    const own = typeof branch === "string" ? branch : null;
    const theirs = typeof target.branch === "string" ? target.branch : null;
    if (own === theirs) return true;
    if (own === null || theirs === null || typeof target.at !== "string") return false;
    return scopeOf(own)({ branch: theirs, at: target.at });
  };
};

/**
 * Sessions that authored `branch`: the union of `commit.recorded` /
 * `task.opened` ledger rows (under its current or an earlier name) and
 * `Workit-Session:` commit trailers on `base..head`. Git author name/email is
 * not used: every agent on a machine shares it, so it cannot tell sessions
 * apart.
 */
export function authorSessions(
  cwd: string,
  rows: readonly ReadRow[],
  branch: string,
  range: { base: string | null; head: string | null } = {
    base: null,
    head: null,
  },
  scope: BranchScope = branchScope(cwd, branch),
): Set<string> {
  const sessions = new Set<string>();
  for (const row of rows) {
    if (!scope(row) || (row.type !== "commit.recorded" && row.type !== "task.opened")) continue;
    const session = str(row.session) ?? row.actor.session;
    if (session) sessions.add(session);
  }
  for (const session of trailerSessions(cwd, range.base, range.head)) sessions.add(session);
  return sessions;
}

/**
 * #312: the way back when an issued id lost its token (a verifier resumed
 * after its lead crashed, or one whose context was compacted). A token is
 * issued once, so nothing rebinds the id: re-issuing one would let anyone
 * re-fire the hook and supersede that reviewer's failure.
 */
export const unboundRecovery = (session: string | null, branch: string | null): string =>
  `a token is issued once, so no command rebinds ${session ?? "an issued id"}. If the verifier's SubagentStart context still shows the token, it reruns the same command with --token=<that token> (or WORKIT_SESSION_TOKEN). Otherwise (a verifier resumed after its lead crashed, or whose context was compacted) the lead spawns a fresh verifier for ${branch ?? "the branch"}: its SubagentStart context prints the whole workit ledger verdict command with a new --session and --token; it re-checks the head (pr status shows a focused reverify when that is enough) and records the verdict there`;

/** Where each host's verifier session comes from, for refusal hints. */
const HOST_DERIVED_SESSIONS =
  "Claude Code and Codex: `--session <lead>:<agent id>` from the SubagentStart hook; OpenCode child sessions: WORKIT_SESSION_ID=<lead>:<child> already set in their shell";

/** Whether `derived` is a host-derived `<lead>:<bare>` id for the bare host session `bare`. */
const derivesFrom = (derived: string, bare: string): boolean =>
  !bare.includes(":") && derived.endsWith(`:${bare}`);

/**
 * Whether `session` is one of the authors: the same id, or one is a bare host
 * session and the other its derived `<lead>:<session>` form (an OpenCode
 * child that committed as `<lead>:<child>` and judges as `<child>` is still
 * the author). Two derived ids never match on a shared last segment.
 */
export const authoredBy = (authors: Set<string>, session: string): boolean => {
  if (authors.has(session)) return true;
  for (const author of authors)
    if (derivesFrom(author, session) || derivesFrom(session, author)) return true;
  return false;
};

/** Reasons a gate cannot trust a verdict row at all, whoever it names. */
const TRUST_REASONS: ReadonlySet<RejectReason> = new Set([
  "unsigned",
  "hash_mismatch",
  "broken_link",
  "duplicate_id",
  "unissued_session",
  "unbound_session",
]);

/**
 * Hosts whose shell itself names the session (OpenCode, Codex; Pi, a retired
 * host, for rows it recorded), and no host at all (`cli`: CI or a terminal,
 * where any id is a declaration): an environment session from them was checked
 * against that shell when recorded.
 */
const SHELL_VOUCHED_HOSTS: ReadonlySet<string> = new Set([
  "cli",
  "opencode",
  "pi",
  "codex_cli",
  "codex_desktop",
]);

/**
 * A verdict acting as a session nothing vouches for (`ledger verdict` refuses
 * these when recording; rows by an older CLI or by hand are caught here):
 *   - `unissued_session`: a `--session` id on a host, or a `<lead>:<x>`
 *     environment id on a host that does not name it in its shell (Claude
 *     Code, any declared WORKIT_HOST), that no SubagentStart hook issued;
 *   - `unbound_session`: any id the hook bound to a token, recorded without
 *     it from any host, `cli` included (another session reusing an id it
 *     read in the ledger, with or without its host variables).
 */
function sessionTrust(cwd: string, row: ReadRow): RejectReason | null {
  const session = row.actor.session;
  if (!session || row.self === true) return null;
  // The registry decides, not the recorded host (#975): an id a hook bound to
  // a token counts only from a row that presented it, `cli` rows included.
  const binding = session.includes(":") ? issuedBinding(cwd, session) : null;
  if (binding === "token" && row.sessionBound !== true) return "unbound_session";
  const source = typeof row.sessionSource === "string" ? row.sessionSource : "env";
  const host = row.actor.host;
  const issuedOnly =
    source === "flag"
      ? host !== "cli"
      : source === "env" && session.includes(":") && !SHELL_VOUCHED_HOSTS.has(host);
  return issuedOnly && binding === null ? "unissued_session" : null;
}

/**
 * Why a gate cannot trust `row` (D18, audit N1): outside the hash chain, or
 * acting as a session nothing vouches for. Rows read without integrity are unsigned.
 */
export function trustReasons(cwd: string, row: ReadRow): RejectReason[] {
  if (row.integrity === "unverified") return [row.integrityReason ?? "unsigned"];
  if (row.integrity !== "verified") return ["unsigned"];
  const session = sessionTrust(cwd, row);
  return session ? [session] : [];
}

/**
 * `rows` with their place in the hash chain. Rows read without integrity are
 * re-read with it (and with integrity-aware supersede links): every caller of
 * `checkVerdicts` is a gate. A row the re-read cannot match stays unsigned.
 */
function withIntegrity(cwd: string, rows: readonly ReadRow[]): readonly ReadRow[] {
  if (rows.every((row) => row.integrity !== undefined)) return rows;
  const read = readLedger(cwd, { integrity: true });
  const bySeq = new Map(read.ok ? read.value.rows.map((row) => [row.seq, row]) : []);
  return rows.map((row) => {
    if (row.integrity !== undefined) return row;
    const fresh = bySeq.get(row.seq);
    return fresh && fresh.id === row.id && fresh.at === row.at ? fresh : row;
  });
}

const untrusted = (reasons: readonly RejectReason[]): boolean =>
  reasons.some((reason) => TRUST_REASONS.has(reason));

const independenceReasons = (row: ReadRow, authors: Set<string>): RejectReason[] => {
  const reasons: RejectReason[] = [];
  if (!row.actor.session) reasons.push("no_session");
  else if (authoredBy(authors, row.actor.session)) reasons.push("author_session");
  if (row.self === true && !reasons.includes("no_session")) reasons.push("self");
  return reasons;
};

/**
 * The effective verdict of one kind, walking rows in order: a self verdict
 * never displaces a current independent one (a stale one it does, so the
 * author's pass on new code is not hidden behind it), and an independent failed/blocked
 * verdict sticks, for the code it judged, until an independent verdict from a
 * different session (or its own session's supersede) replaces it. A verdict
 * from the same session on different code (`sameCode` false: a real change,
 * not a carry or restack of the failed code) is a re-review of the fix and
 * replaces it.
 */
function effectiveOf(
  rows: readonly ReadRow[],
  reasonsOf: (row: ReadRow) => RejectReason[],
  sameCode: (failed: ReadRow, row: ReadRow) => boolean,
  isCurrent: (row: ReadRow) => boolean,
): ReadRow | null {
  let effective: ReadRow | null = null;
  for (const row of rows) {
    if (!effective) {
      effective = row;
      continue;
    }
    // A row the gate cannot trust never displaces one it can.
    if (untrusted(reasonsOf(row)) && !untrusted(reasonsOf(effective))) continue;
    const rowIndependent = reasonsOf(row).length === 0;
    const effIndependent = reasonsOf(effective).length === 0;
    if (effIndependent && !rowIndependent && isCurrent(effective)) continue;
    if (
      effIndependent &&
      effective.result === "failed" &&
      row.actor.session === effective.actor.session &&
      sameCode(effective, row)
    )
      continue;
    effective = row;
  }
  return effective;
}

/**
 * Stacked branches (S12): a verdict keyed against the trunk cannot carry
 * through a restack after its parent was squash-merged, because the
 * trunk-relative diff loses the parent's change. `workit stack sync` observes
 * each restack itself and records `stack.restacked` with `patchEqual` when
 * the change relative to the parent is identical (same patch-id AND same
 * exact diff hash, D18). A verdict carries when such observed rows link its
 * head to the current head. With `exactIn` (the checkout), each link is
 * re-read with exact blobs (sameOwnChange, #334), so a row recorded before
 * that check carries a pass only when the branch's own files are identical
 * across the restack or the head is the judged head cleanly rebased (#468). Null keeps every observed link: a failure keeps
 * applying through them (failing closed the other way).
 */
const restackExact = new WeakMap<ReadRow, boolean>();
function restackCarries(
  exactIn: string | null,
  rows: readonly ReadRow[],
  branch: string,
  from: string | null,
  to: string | null,
): boolean {
  if (!from || !to) return false;
  const exact = (row: ReadRow, fromHead: string, head: string): boolean => {
    if (exactIn === null) return true;
    const cwd = exactIn;
    let known = restackExact.get(row);
    if (known === undefined) {
      // Identical own blobs, or the head is exactly the judged head cleanly
      // rebased onto the moved base (#468): a base edit elsewhere in a shared file.
      const range =
        typeof row.fromBase === "string" && typeof row.toBase === "string"
          ? {
              from: fromHead,
              to: head,
              fromBase: row.fromBase,
              toBase: row.toBase,
            }
          : null;
      known = range !== null && (sameOwnChange(cwd, range) || cleanRebase(cwd, range));
      restackExact.set(row, known);
    }
    return known;
  };
  const edges = new Map<string, string[]>();
  for (const row of rows)
    if (
      row.type === "stack.restacked" &&
      row.observer === "workit_cli" &&
      row.integrity === "verified" &&
      row.branch === branch &&
      row.patchEqual === true &&
      typeof row.fromHead === "string" &&
      row.head &&
      exact(row, row.fromHead, row.head)
    )
      edges.set(row.fromHead, [...(edges.get(row.fromHead) ?? []), row.head]);
  const seen = new Set<string>([from]);
  const queue = [from];
  while (queue.length) {
    const next = queue.shift() as string;
    if (next === to) return true;
    for (const target of edges.get(next) ?? [])
      if (!seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
  }
  return false;
}

/** A row a gate imported from the verdict mirror (#311): it names the ledger it came from. */
const isMirrored = (row: ReadRow): boolean => typeof row.mirroredFrom === "string";

/**
 * Where each imported row sits among the local rows: just after the last
 * local row (in ledger order) recorded at or before it, so an older pass
 * from a clone never outranks a newer local verdict. Local rows rank by seq.
 * Its `at` counts for no later than its import (its own place in this
 * ledger) or `now`, so a future-dated row never outranks local rows written
 * after it arrived. On an equal `at`, a failure ranks after a pass.
 */
function mirrorRanks(rows: readonly ReadRow[], now: number = Date.now()): Map<ReadRow, number> {
  const ranks = new Map<ReadRow, number>();
  const local = rows.filter((row) => !isMirrored(row));
  const failing = (row: ReadRow) => FAILING.has(String(row.result));
  for (const row of rows) {
    if (!isMirrored(row)) continue;
    const at = Math.min(Date.parse(row.at), now);
    let after = 0;
    for (const other of local) {
      if (other.seq > row.seq) continue;
      const otherAt = Date.parse(other.at);
      const before = otherAt < at || (otherAt === at && (failing(row) || !failing(other)));
      if (before) after = Math.max(after, other.seq);
    }
    // Between that row and the next; ties among imports keep their own order.
    ranks.set(row, after + 0.5 + Math.min(row.seq, 1e9) / 1e10);
  }
  return ranks;
}

/** Current and accepted verdicts for `branch`, after carry-over (D18). */
export function checkVerdicts(
  cwd: string,
  branch: string,
  ledgerRows: readonly ReadRow[],
): VerdictCheck {
  return verdictsAt(cwd, branch, ledgerRows).check;
}

/** `checkVerdicts`, and the facts `acceptedAt` reads of its accepted (or failing) verdict. */
export const verdictsAt = (cwd: string, branch: string, rows: readonly ReadRow[]): Verdicts =>
  withinCall(() => checkVerdictsOnce(cwd, branch, rows));

type Verdicts = { check: VerdictCheck; own: OwnFacts & { trusted: boolean } };
function checkVerdictsOnce(cwd: string, branch: string, ledgerRows: readonly ReadRow[]): Verdicts {
  // Verdicts recorded in another clone of the same remote (#311).
  const imported = importMirroredVerdicts(cwd, branch);
  const rows = withIntegrity(cwd, imported.length ? [...ledgerRows, ...imported] : ledgerRows);
  const head = branchHead(cwd, branch);
  const fallbackBase = defaultBase(cwd);
  const scope = branchScope(cwd, branch);
  const keyCache = new Map<string, { patchId: string | null; diffHash: string | null }>();
  const keysAt = (base: string | null, at: string | null) => {
    if (!base || !at) return { patchId: null, diffHash: null };
    const cacheKey = `${base}\0${at}`;
    let key = keyCache.get(cacheKey);
    if (!key) {
      key = rangeKeys(cwd, base, at);
      keyCache.set(cacheKey, key);
    }
    return key;
  };
  const keyFor = (base: string | null) => keysAt(base, head);
  // The branch's own change since a trusted verdict's head, read once per
  // row (#334). A row the gates cannot trust never carries.
  const driftCache = new Map<ReadRow, Drift | null>();
  const driftOf = (row: ReadRow): Drift | null => {
    if (driftCache.has(row)) return driftCache.get(row) ?? null;
    let drift: Drift | null = null;
    const toBase = row.base ?? fallbackBase;
    const toBaseSha = toBase ? resolveCommit(cwd, toBase) : null;
    const fromBase = row.baseSha ?? toBaseSha;
    if (
      row.head &&
      head &&
      row.head !== head &&
      toBaseSha &&
      fromBase &&
      !untrusted(reasonsOf(row))
    )
      drift = verdictDrift(cwd, {
        from: row.head,
        to: head,
        fromBase,
        toBase: toBaseSha,
        kind: typeof row.kind === "string" ? row.kind : "review",
      });
    driftCache.set(row, drift);
    return drift;
  };
  // The same patch-id and diff hash are not enough to carry a pass (#334):
  // both drop hunk line numbers, so an edit moved within a file keeps them.
  // The branch's own files must be identical blobs too (sameOwnChange), or
  // the head must be exactly the judged head cleanly rebased onto the moved
  // base (cleanRebase): a base edit elsewhere in a file the branch touches.
  // A failure keeps the looser carry: it fails closed by applying more.
  // How a pass's own files match: identical blobs, a clean rebase, or neither.
  const exactCache = new Map<ReadRow, "same" | "rebase" | null>();
  const exactMatch = (row: ReadRow): "same" | "rebase" | null => {
    let exact = exactCache.get(row);
    if (exact === undefined) {
      const toBase = row.base ?? fallbackBase;
      const toBaseSha = toBase ? resolveCommit(cwd, toBase) : null;
      const fromBase = row.baseSha ?? toBaseSha;
      const range =
        row.head && head && toBaseSha && fromBase
          ? { from: row.head, to: head, fromBase, toBase: toBaseSha }
          : null;
      exact = !range
        ? null
        : sameOwnChange(cwd, range)
          ? "same"
          : cleanRebase(cwd, range)
            ? "rebase"
            : null;
      exactCache.set(row, exact);
    }
    return exact;
  };
  /** The facts `ownMatch` reads for `row` at the head: git runs only for those it reaches. */
  const factsOf = (row: ReadRow): OwnFacts => {
    const failing = FAILING.has(String(row.result));
    return {
      sameHead: Boolean(row.head && row.head === head),
      keysEqual: () =>
        verdictBasis(row, { head: null, ...keyFor(row.base ?? fallbackBase) }) === "carried",
      exact: () => exactMatch(row) !== null,
      restacked: () => restackCarries(failing ? null : cwd, rows, branch, row.head, head),
      driftCarries: () => driftOf(row)?.carries === true,
      failing,
    };
  };
  const basisOf = (row: ReadRow): Exclude<VerdictBasis, "none"> => {
    const own = ownMatch(factsOf(row));
    return own === null ? "stale" : own === "fresh" ? "fresh" : "carried";
  };
  /** A pass its keys carry only through a clean rebase (the base also edited a branch file), or a drift's carry. */
  const carryOf = (row: ReadRow): CarryNote | null => {
    const own = ownMatch(factsOf(row));
    if (own === "keys" && row.head && !FAILING.has(String(row.result)))
      return exactMatch(row) === "rebase" ? { rule: "rebase", since: row.head, files: [] } : null;
    const drift = own === "drift" ? driftOf(row) : null;
    return drift?.carries ? { rule: drift.rule, since: drift.since, files: drift.files } : null;
  };
  // A newer row is judged under the failure's own base, so a row recorded
  // with a different --base cannot make unchanged code look changed. When
  // both rows were keyed against the same base commit, the newer row's own
  // stored keys are that comparison already: no git call per row.
  const sameCode = (failed: ReadRow, row: ReadRow): boolean => {
    if (failed.head && failed.head === row.head) return true;
    const base = failed.base ?? fallbackBase;
    const stored =
      (row.base ?? fallbackBase) === base && row.baseSha !== null && row.baseSha === failed.baseSha;
    const keys = stored ? { patchId: row.patchId, diffHash: row.diffHash } : keysAt(base, row.head);
    return (
      verdictBasis(failed, { head: row.head, ...keys }) !== "stale" ||
      restackCarries(null, rows, branch, failed.head, row.head)
    );
  };
  const authors = authorSessions(cwd, rows, branch, { base: fallbackBase, head }, scope);
  // A failure is an author's only when chained ledger rows written before it
  // made its session an author. `ledger verdict` refuses an author's
  // independent verdict, so authorship gained afterwards (a forged row, a
  // commit or an empty amend under the reviewer's id, a trailer) never
  // discounts a failure (audit N13, mv83zyg6 P2b).
  // "Before" is verdict precedence (byRank), not raw seq: a row
  // imported from the mirror sits where it was recorded, not where it landed.
  const rank = mirrorRanks(rows);
  const byRank = (a: ReadRow, b: ReadRow) => (rank.get(a) ?? a.seq) - (rank.get(b) ?? b.seq);
  const failureAuthorCache = new Map<ReadRow, Set<string>>();
  const failureAuthors = (row: ReadRow): Set<string> => {
    let set = failureAuthorCache.get(row);
    if (!set) {
      set = authorSessions(
        cwd,
        rows.filter((other) => other.integrity === "verified" && byRank(other, row) < 0),
        branch,
        { base: null, head: null },
        scope,
      );
      failureAuthorCache.set(row, set);
    }
    return set;
  };
  const reasonCache = new Map<ReadRow, RejectReason[]>();
  const reasonsOf = (row: ReadRow): RejectReason[] => {
    let reasons = reasonCache.get(row);
    if (!reasons) {
      const failing = FAILING.has(String(row.result));
      reasons = [
        ...trustReasons(cwd, row),
        ...independenceReasons(row, failing ? failureAuthors(row) : authors),
      ];
      reasonCache.set(row, reasons);
    }
    return reasons;
  };
  // A verdict the user voided (`ledger void`, #759) is no verdict at all, so
  // it retires nothing either (#792); voids are read first, so row order never
  // changes the result. Only a trusted verdict retires another: an unverified
  // row or one acting as an unissued or unbound session never supersedes (N13,
  // mv83zyg6 P1).
  const voided = verdictVoids(rows, { chained: true });
  const retired = new Set(voided.keys());
  for (const row of rows)
    if (
      row.type === "verdict" &&
      row.supersedes &&
      !row.supersedeIgnored &&
      !voided.has(row.id) &&
      trustReasons(cwd, row).length === 0
    )
      retired.add(row.supersedes);
  // Verdict precedence follows when each verdict was recorded. Local rows keep
  // their ledger order; a row imported from the mirror (#311) is appended
  // whenever a gate first sees it, so it is placed after the last local row
  // recorded at or before its own `at`, never ahead of a newer local verdict.
  const byKind = new Map<string, ReadRow[]>();
  for (const row of rows.toSorted(byRank))
    if (isLiveVerdict(row, retired) && scope(row)) {
      const kind = typeof row.kind === "string" ? row.kind : "review";
      byKind.set(kind, [...(byKind.get(kind) ?? []), row]);
    }
  const verdicts: VerdictEntry[] = [];
  const warnings: string[] = [];
  for (const [kind, list] of byKind) {
    const row = effectiveOf(
      list,
      reasonsOf,
      sameCode,
      (candidate) => basisOf(candidate) !== "stale",
    );
    if (!row) continue;
    const basis = basisOf(row);
    const current = basis !== "stale";
    const independence = reasonsOf(row);
    const reasons: RejectReason[] = [
      ...(current ? [] : (["stale"] as const)),
      ...(PASSING.has(String(row.result)) ? [] : (["not_passing"] as const)),
      ...independence,
    ];
    verdicts.push({
      kind,
      basis,
      current,
      independent: independence.length === 0,
      accepted: reasons.length === 0,
      reasons,
      carry: carryOf(row),
      verdict: row,
    });
    // The author's own failure never displaces an independent pass, but it
    // must not vanish either.
    if (reasons.length === 0)
      for (const later of list)
        if (
          byRank(later, row) > 0 &&
          reasonsOf(later).length > 0 &&
          !untrusted(reasonsOf(later)) &&
          FAILING.has(String(later.result)) &&
          basisOf(later) !== "stale"
        )
          warnings.push(
            `the author's own (self) ${String(later.result)} ${kind} verdict ${later.id} by ${later.actor.session ?? "no session"} on the current code is newer than the accepted pass ${row.id}: read it before merging`,
          );
  }
  for (const row of rows)
    if (row.integrity === "unverified" && scope(row))
      warnings.push(
        `ledger row ${row.id} (${row.type}) on ${row.branch ?? branch} is unverified: the workit CLI did not write it or it changed afterwards (workit ledger verify-integrity)`,
      );
  // An edited, removed or moved row anywhere breaks the chain; honest appends
  // never do. Until it is repaired no verdict is accepted (mv83zyg6 P3/P4).
  const tampered = ledgerTampering(cwd);
  if (tampered.length) {
    warnings.push(tamperedWarning(cwd, tampered));
    for (const entry of verdicts) {
      entry.accepted = false;
      entry.reasons = [...entry.reasons, "ledger_tampered"];
    }
  }
  verdicts.sort((a, b) => byRank(a.verdict, b.verdict));
  const newestCurrent = verdicts.findLast((entry) => entry.current) ?? verdicts.at(-1) ?? null;
  const failing = verdicts.find(
    (entry) => entry.current && entry.independent && FAILING.has(String(entry.verdict.result)),
  );
  const newestAccepted =
    verdicts.findLast(
      (entry) => entry.accepted && STRONG_RESULTS.has(String(entry.verdict.result)),
    ) ?? null;
  const accepted = tampered.length
    ? {
        accepted: false,
        verdict: null,
        reasons: ["ledger_tampered"] as RejectReason[],
      }
    : newestAccepted && !failing
      ? { accepted: true, verdict: newestAccepted.verdict, reasons: [] }
      : {
          accepted: false,
          verdict: failing?.verdict ?? null,
          reasons: failing
            ? (["failing_verdict"] as RejectReason[])
            : !newestCurrent
              ? (["no_verdict"] as RejectReason[])
              : newestCurrent.reasons.length
                ? newestCurrent.reasons
                : (["type_check_only"] as RejectReason[]),
        };
  // The author's latest pass or failure on the current code wins, across
  // kinds: a newer failure cancels an older pass (review finding mvkcoxgb).
  const latestSelf = failing
    ? undefined
    : verdicts.findLast(
        (entry) =>
          entry.current &&
          !entry.independent &&
          !untrusted(entry.reasons) &&
          (STRONG_RESULTS.has(String(entry.verdict.result)) ||
            FAILING.has(String(entry.verdict.result))),
      );
  const selfEntry =
    latestSelf && STRONG_RESULTS.has(String(latestSelf.verdict.result)) ? latestSelf : undefined;
  const carryEntry =
    verdicts.find((entry) => entry.verdict === accepted.verdict && entry.accepted) ?? newestCurrent;
  // A focused re-verify: nothing applies now, and the newest trusted pass is
  // stale only by a small change off risk paths (the drift's lane is self).
  const lastPass =
    accepted.accepted || failing || tampered.length
      ? undefined
      : verdicts.findLast(
          (entry) =>
            !entry.current &&
            !untrusted(entry.reasons) &&
            STRONG_RESULTS.has(String(entry.verdict.result)),
        );
  const drift = lastPass ? driftOf(lastPass.verdict) : null;
  const reverify: Reverify | null =
    drift && !drift.carries && drift.focused && drift.files
      ? { scope: "focused", since: drift.since, files: drift.files }
      : null;
  const check: VerdictCheck = {
    branch,
    head,
    review: accepted.accepted ? "verified" : selfEntry ? "self-reviewed" : "unreviewed",
    selfVerdict: accepted.accepted ? null : (selfEntry?.verdict ?? null),
    base: newestCurrent?.verdict.base ?? fallbackBase,
    patchId: keyFor(newestCurrent?.verdict.base ?? fallbackBase).patchId,
    current: {
      basis: newestCurrent?.basis ?? "none",
      verdict: newestCurrent?.verdict ?? null,
    },
    carry: carryEntry?.carry ?? null,
    reverify,
    accepted,
    verdicts,
    authors: [...authors].toSorted(),
    warnings,
  };
  const own = accepted.verdict ? factsOf(accepted.verdict) : NO_VERDICT;
  return { check, own: { ...own, trusted: accepted.accepted } };
}

// ---------------------------------------------------------------------------
// verdict mirror (#311): verdicts survive a throwaway clone
//
// A clone has its own `.git`, so its ledger dies with it. Every verdict is
// also appended to a per-user mirror keyed by the clone's `origin` (one hop:
// a clone of a local checkout is keyed by that checkout's origin), at
// `<state dir>/verdicts/<key>/ledger.jsonl`, hash-chained like a ledger. The
// gates of any checkout of the same remote import its rows for the branch
// they check into their own ledger (same id, re-chained), so a verdict
// recorded in a clone is found after the clone is deleted. Imported rows keep
// every field, so session trust, independence and carry are judged as for a
// row recorded here. Only rows that verify in the mirror's chain are taken.

/** The remote identity of `cwd`'s `origin`: host and path, lowercased; null without one. */
export function remoteIdentity(cwd: string, hop = 0): string | null {
  const raw = originUrl(cwd);
  if (!raw) return null;
  // A clone of a local checkout: that checkout's own origin names the remote.
  if (hop === 0 && !/^[\w+.-]+:\/\/|^[^/\\]+@[^/\\]+:/u.test(raw)) {
    const local = raw.replace(/^file:\/\//u, "");
    const resolved = path.isAbsolute(local) ? local : path.resolve(cwd, local);
    if (fs.existsSync(resolved)) return remoteIdentity(resolved, 1);
  }
  const parsed = parseRemoteUrl(raw);
  if (!parsed || parsed.protocol === "file") return null;
  return `${parsed.host}${parsed.port ? `:${parsed.port}` : ""}/${parsed.path}`.toLowerCase();
}

const mirrorKeys = new Map<string, string | null>();
/** The verdict mirror file for `cwd`'s remote, or null when it has no remote origin. */
export function verdictMirrorPath(cwd: string): string | null {
  const top = gitDirs(cwd)?.commonDir ?? null;
  if (!top) return null;
  let identity = mirrorKeys.get(top);
  if (identity === undefined) {
    identity = remoteIdentity(cwd);
    mirrorKeys.set(top, identity);
  }
  if (!identity) return null;
  const key = createHash("sha256").update(identity).digest("hex").slice(0, 32);
  return path.join(resolveStateDir(), "verdicts", key, "ledger.jsonl");
}

/** Append a recorded verdict or void to the mirror (best effort: the local row is the record). */
function mirrorVerdict(cwd: string, row: Record<string, unknown>): void {
  const file = verdictMirrorPath(cwd);
  const local = ledgerPath(cwd);
  if (!file || !local.ok || file === local.value) return;
  const { prevHash: _prev, rowHash: _row, ...fields } = row;
  appendLine(
    file,
    (previous) => {
      const next = sealed(
        { ...fields, mirroredFrom: local.value },
        String(row.id),
        String(row.at),
        previous,
      );
      return Buffer.byteLength(next.line) > MAX_LINE_BYTES
        ? err("invalid_input", "verdict row too long to mirror")
        : { ok: true, value: next.line };
    },
    {},
  );
}

const importedStamp = new Map<string, string>();

/**
 * Import the mirror's verdicts on `branch` that this checkout's ledger lacks,
 * and return them as read back (with integrity). Empty when there is no
 * mirror, nothing new, or the ledger is busy.
 */
function importMirroredVerdicts(cwd: string, branch: string): ReadRow[] {
  const file = verdictMirrorPath(cwd);
  const local = ledgerPath(cwd);
  if (!file || !local.ok || file === local.value) return [];
  let stamp: string;
  try {
    stamp = `${branch}\0${fileStamp(fs.statSync(file))}`;
  } catch {
    return [];
  }
  const cacheKey = `${local.value}\0${file}`;
  if (importedStamp.get(cacheKey) === stamp) return [];
  const mirror = readLedgerAt(cwd, file, { integrity: true });
  if (!mirror.ok) return [];
  const candidates = mirror.value.rows.filter(
    (row) =>
      (row.type === "verdict" || row.type === VOID_TYPE) &&
      row.branch === branch &&
      row.integrity === "verified",
  );
  const added = new Set<string>();
  try {
    fs.mkdirSync(path.dirname(local.value), { recursive: true });
  } catch {
    return [];
  }
  const done = candidates.length
    ? withLedgerLock(local.value, () => {
        const have = readLedgerAt(cwd, local.value, {});
        if (!have.ok) return false;
        const ids = new Set(have.value.rows.map((row) => row.id));
        for (const row of candidates) {
          if (ids.has(row.id)) continue;
          const {
            v: _v,
            id,
            at,
            seq: _seq,
            superseded: _superseded,
            supersedeIgnored: _ignored,
            integrity: _integrity,
            integrityReason: _reason,
            ...fields
          } = row;
          const written = appendLine(
            local.value,
            (previous) => ({
              ok: true,
              value: sealed(fields, id, at, previous).line,
            }),
            { heldLock: true },
          );
          if (!written.ok) return false;
          ids.add(id);
          added.add(id);
        }
        return true;
      })
    : true;
  if (done) importedStamp.set(cacheKey, stamp);
  if (!added.size) return [];
  const read = readLedgerAt(cwd, local.value, { integrity: true });
  return read.ok ? read.value.rows.filter((row) => added.has(row.id)) : [];
}

// ---------------------------------------------------------------------------
// recording helpers

export type RecordContext = {
  cwd: string;
  actor: LedgerActor;
  branch?: string | null;
  base?: string | null;
  pr?: number;
  supersedes?: string;
  /** Where `actor.session` came from (verdicts record it). Default: the environment. */
  sessionSource?: SessionSource;
  /** The caller presented the token bound to its issued session (verdicts record it). */
  sessionBound?: boolean;
  now?: Date;
};

const common = (context: RecordContext, key: CodeKey) => ({
  ...key,
  actor: context.actor,
  ...(context.pr === undefined ? {} : { pr: context.pr }),
  ...(context.supersedes ? { supersedes: context.supersedes } : {}),
});

/** Cheap key for notes: branch and head only (no tree hashing, no patch-id). */
const noteKey = (context: RecordContext): CodeKey => {
  const branch = context.branch ?? currentBranch(context.cwd);
  return {
    branch,
    head: branch ? branchHead(context.cwd, branch) : headSha(context.cwd),
    base: null,
    baseSha: null,
    patchId: null,
    diffHash: null,
    tree: null,
    dirty: null,
  };
};

const required = (value: string | undefined | null, flag: string): LedgerResult<string> => {
  const text = value?.trim();
  return text ? { ok: true, value: text } : err("invalid_input", `${flag} is required`);
};

/** The row a `--supersedes` value names: an id, or the row number `ledger list` prints (`#12` or `12`). */
export function findSupersedeTarget<T extends { id: string; seq: number }>(
  rows: readonly T[],
  value: string,
): T | undefined {
  const byId = rows.find((row) => row.id === value);
  if (byId) return byId;
  const number = /^#?(\d+)$/.exec(value.trim());
  return number ? rows.find((row) => row.seq === Number(number[1])) : undefined;
}

/** Refuse a supersede link that the reader would ignore. */
function checkSupersede(
  context: RecordContext,
  type: string,
  row: { self?: boolean; kind?: string; branch?: string | null } = {},
): LedgerResult<string | undefined> {
  if (!context.supersedes) return { ok: true, value: undefined };
  const ledger = readLedger(context.cwd);
  if (!ledger.ok) return ledger;
  const target = findSupersedeTarget(ledger.value.rows, context.supersedes);
  if (!target) return err("not_found", `no ledger row ${context.supersedes} to supersede`);
  const branch =
    row.branch === undefined ? (context.branch ?? currentBranch(context.cwd)) : row.branch;
  const problem = supersedeAllowed(
    { type, actor: context.actor, ...row, branch },
    target,
    renameAwareBranch((name) => branchScope(context.cwd, name), branch),
  );
  return problem
    ? err("invalid_input", `--supersedes: ${problem}`)
    : { ok: true, value: target.id };
}

export function recordDecision(
  context: RecordContext,
  input: {
    what?: string;
    why?: string;
    refs?: string[];
    by?: string;
    views?: string[];
    keep?: string[];
  },
): LedgerResult<DecisionRow> {
  if (input.by !== undefined && input.by !== "decider")
    return err("invalid_input", `--by takes "decider", got "${input.by}"`);
  // A keep is the user's word for their own work; a decider's call is never the user's answer.
  if (input.by !== undefined && input.keep?.length)
    return err("invalid_input", "--keep records the user's keep; it does not take --by decider");
  const keep: string[] = [];
  for (const value of input.keep ?? []) {
    const parsed = parseKeepTarget(value, context.cwd);
    if (!parsed)
      return err(
        "invalid_input",
        `--keep takes branch:<name>, worktree:<path> or proc:<id>, got "${value}"`,
      );
    keep.push(`${parsed.kind}:${parsed.target}`);
  }
  if (input.by === undefined && input.views?.length)
    return err("invalid_input", "--view needs --by decider");
  const what = required(input.what, "<what>");
  if (!what.ok) return what;
  const why = required(input.why, "--why");
  if (!why.ok) return why;
  const link = checkSupersede(context, "decision");
  if (!link.ok) return link;
  return appendRow<DecisionRow>(
    context.cwd,
    {
      ...common({ ...context, supersedes: link.value }, noteKey(context)),
      type: "decision",
      what: what.value,
      why: why.value,
      refs: input.refs ?? [],
      ...(input.by === "decider" ? { by: "decider" as const } : {}),
      ...(input.views?.length ? { views: input.views } : {}),
      ...(keep.length ? { keep } : {}),
    },
    { now: context.now },
  );
}

export function recordRuling(
  context: RecordContext,
  input: { what?: string; why?: string; costIfWrong?: string; refs?: string[] },
): LedgerResult<RulingRow> {
  const what = required(input.what, "<what>");
  if (!what.ok) return what;
  const why = required(input.why, "--why");
  if (!why.ok) return why;
  const cost = required(input.costIfWrong, "--cost-if-wrong");
  if (!cost.ok) return cost;
  const link = checkSupersede(context, "ruling");
  if (!link.ok) return link;
  return appendRow<RulingRow>(
    context.cwd,
    {
      ...common({ ...context, supersedes: link.value }, noteKey(context)),
      type: "ruling",
      what: what.value,
      why: why.value,
      costIfWrong: cost.value,
      refs: input.refs ?? [],
    },
    { now: context.now },
  );
}

/**
 * May this row speak for the fanout's lead? With recorded leads (the current
 * one and any it took over from) only their rows count; a plan from before
 * leads (null) takes any session.
 */
const fromLead = (row: ReadRow, leads: readonly string[] | null): boolean =>
  leads === null || (row.actor.session !== null && leads.includes(row.actor.session));

/**
 * The standing orders in force for `fanout`, oldest first (D17: odd rows are
 * skipped). Given the plan's lead session, orders and clears recorded by any
 * other session are ignored, so a worker can neither add nor clear one.
 */
export function activeStanding(
  rows: readonly ReadRow[],
  fanout: string,
  leads: readonly string[] | null = null,
): ReadRow[] {
  const active: ReadRow[] = [];
  for (const row of rows) {
    if (row.fanout !== fanout || !fromLead(row, leads)) continue;
    if (row.type === "standing" && typeof row.what === "string" && row.what.trim()) {
      if (!row.superseded) active.push(row);
    } else if (row.type === "standing.cleared") {
      const target = str(row.target);
      if (target === null) active.length = 0;
      else {
        const index = active.findIndex((order) => order.id === target);
        if (index >= 0) active.splice(index, 1);
      }
    }
  }
  return active;
}

/**
 * A worker or verifier session by the ids workit hands out: `fanout brief`'s
 * `<lead>-w-<slice>[+try<n>]`, a verifier's `<lead>-v<n>`, the Claude Code
 * hook's `<lead>:<agent id>` and `--as` ids (`<session>:<role>:<hex>`). Host
 * session ids carry no colon. Used where no recorded lead decides: plans that
 * predate `leadSession`, and `fanout plan --take-lead`.
 */
export const isDelegateSession = (session: string | null): boolean =>
  session !== null &&
  (/-w-[a-z0-9._-]+(?:\+try\d)?$/u.test(session) ||
    /-v\d+$/u.test(session) ||
    session.includes(":"));

/**
 * Standing orders come from the fanout's lead: the session that first made
 * the plan (`lead`). A plan without one falls back to refusing the session
 * ids handed to workers and verifiers.
 */
function leadOnly(context: RecordContext, lead: string | null): LedgerResult<void> {
  const session = context.actor.session;
  if (lead !== null ? session === lead : !isDelegateSession(session))
    return { ok: true, value: undefined };
  return err(
    "blocked",
    lead !== null
      ? `session ${session ?? "(none)"} is not the fanout's lead (${lead}): standing orders come from the lead`
      : `session ${session} is a worker or verifier: standing orders come from the lead`,
    lead !== null
      ? `the lead in a new session? workit fanout plan <plan.json> --take-lead from this session; a worker or verifier reports the order to the lead instead`
      : "a worker or verifier reports the order to the lead instead",
  );
}

/** Running workers see a new revision on their next hook (hooks/standing.ts). */
function signalStanding<T extends { id: string }>(
  cwd: string,
  result: LedgerResult<T>,
): LedgerResult<T> {
  const root = result.ok ? storeRoot(cwd) : null;
  if (result.ok && root?.ok && root.value.shared) bumpStandingRev(root.value.root, result.value.id);
  return result;
}

/** The stop line's text, as briefs and running workers read it. */
export const stopOrderText = (note: string | null): string =>
  `STOP: start nothing new, stop every process you started (dev servers, browsers, watchers), commit only finished work, and report to the lead now${note ? ` (${note})` : ""}`;

export function recordStanding(
  context: RecordContext,
  input: { fanout: string; lead: string | null; what?: string; stop?: boolean },
): LedgerResult<StandingRow> {
  const what: LedgerResult<string> = input.stop
    ? { ok: true, value: stopOrderText(input.what?.trim() || null) }
    : required(input.what, "<order>");
  if (!what.ok) return what;
  // One order per line of every brief: a newline or control character would
  // let an order forge other brief fields.
  if (/\p{Cc}/u.test(what.value))
    return err(
      "invalid_input",
      "a standing order is one line: no newlines or control characters",
      'add each order separately: workit ledger standing add "<order>"',
    );
  const lead = leadOnly(context, input.lead);
  if (!lead.ok) return lead;
  const link = checkSupersede(context, "standing");
  if (!link.ok) return link;
  const recorded = appendRow<StandingRow>(
    context.cwd,
    {
      ...common({ ...context, supersedes: link.value }, noteKey(context)),
      type: "standing",
      fanout: input.fanout,
      what: what.value,
      ...(input.stop ? { stop: true as const } : {}),
    },
    { now: context.now },
  );
  return signalStanding(context.cwd, recorded);
}

/** Clear one standing order by id (it must be in force), or all of them; lead only. */
export function clearStanding(
  context: RecordContext,
  input: {
    fanout: string;
    lead: string | null;
    leads?: readonly string[] | null;
    target: string | null;
  },
): LedgerResult<StandingClearedRow> {
  const lead = leadOnly(context, input.lead);
  if (!lead.ok) return lead;
  if (input.target !== null) {
    const ledger = readLedger(context.cwd);
    if (!ledger.ok) return ledger;
    if (
      !activeStanding(ledger.value.rows, input.fanout, input.leads ?? null).some(
        (row) => row.id === input.target,
      )
    )
      return err(
        "not_found",
        `no standing order ${input.target} in force for fanout ${input.fanout}`,
        `workit ledger standing list --fanout ${input.fanout}`,
      );
  }
  return signalStanding(
    context.cwd,
    appendRow<StandingClearedRow>(
      context.cwd,
      {
        ...common(context, noteKey(context)),
        type: "standing.cleared",
        fanout: input.fanout,
        target: input.target,
      },
      { now: context.now },
    ),
  );
}

/** Lift the stop line: clear each stop order in force and keep the others; lead only. */
export function liftStop(
  context: RecordContext,
  input: {
    fanout: string;
    lead: string | null;
    leads?: readonly string[] | null;
  },
): LedgerResult<StandingClearedRow[]> {
  const lead = leadOnly(context, input.lead);
  if (!lead.ok) return lead;
  const ledger = readLedger(context.cwd);
  if (!ledger.ok) return ledger;
  const stops = activeStanding(ledger.value.rows, input.fanout, input.leads ?? null).filter(
    (row) => row.stop === true,
  );
  if (!stops.length)
    return err(
      "not_found",
      `no stop line in force for fanout ${input.fanout}`,
      `workit ledger standing list --fanout ${input.fanout}`,
    );
  const cleared: StandingClearedRow[] = [];
  for (const stop of stops) {
    const row = clearStanding(context, { ...input, target: stop.id });
    if (!row.ok) return row;
    cleared.push(row.value);
  }
  return { ok: true, value: cleared };
}

const MAX_UNTRACKED_LISTED = 20;

/** Untracked, non-ignored files in `cwd`'s worktree: they never change the head a verdict judges. */
function untrackedFiles(cwd: string): string[] {
  const listed = gitRun(cwd, ["ls-files", "--others", "--exclude-standard"]);
  return listed.ok ? listed.stdout.split("\n").filter(Boolean) : [];
}

/**
 * Tracked files with uncommitted changes in the checkout that holds `branch`:
 * `cwd` itself when it has the branch checked out (`checkedOut`) or
 * sits exactly on its head (a verifier's detached worktree judges what it
 * holds), else the worktree that has the branch checked out, if any; none when
 * `head` is no longer the branch's tip, which that worktree has left. Null when
 * git cannot say.
 */
function trackedDirtOf(
  cwd: string,
  branch: string,
  head: string,
  checkedOut: boolean,
): string[] | null {
  if (checkedOut || headSha(cwd) === head) return trackedChangedPaths(cwd);
  if (branchHead(cwd, branch) !== head) return [];
  const list = git(cwd, ["worktree", "list", "--porcelain"]);
  let worktree: string | null = null;
  for (const line of (list ?? "").split("\n")) {
    if (line.startsWith("worktree ")) worktree = line.slice("worktree ".length);
    else if (line === `branch refs/heads/${branch}` && worktree)
      return trackedChangedPaths(worktree) ?? [];
  }
  return [];
}

const MAX_SIBLINGS = 200;

/**
 * Checkouts next to `cwd`'s main checkout (the workspace's other repos) that
 * have a local branch `branch`; at most MAX_SIBLINGS directories are read.
 */
function siblingsWithBranch(cwd: string, branch: string): string[] {
  const commonDir = gitDirs(cwd)?.commonDir;
  if (!commonDir || path.basename(commonDir) !== ".git") return [];
  const main = path.dirname(commonDir);
  const parent = path.dirname(main);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(parent, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .slice(0, MAX_SIBLINGS)
    .map((entry) => path.join(parent, entry.name))
    .filter(
      (dir) =>
        dir !== main &&
        fs.existsSync(path.join(dir, ".git")) &&
        resolveCommit(dir, `refs/heads/${branch}`) !== null,
    );
}

/**
 * Checkouts directly under `dir` (not itself a checkout) that have a local
 * branch `branch`, reading the first MAX_SIBLINGS directories by name;
 * `truncated` when there were more, so a lone match is not proof of one.
 */
function childrenWithBranch(
  dir: string,
  branch: string,
): { candidates: string[]; truncated: boolean } {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { candidates: [], truncated: false };
  }
  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted();
  const candidates = dirs
    .slice(0, MAX_SIBLINGS)
    .map((name) => path.join(dir, name))
    .filter(
      (child) =>
        fs.existsSync(path.join(child, ".git")) &&
        resolveCommit(child, `refs/heads/${branch}`) !== null,
    );
  return { candidates, truncated: dirs.length > MAX_SIBLINGS };
}

/**
 * Where a verdict for `branch` filed from `cwd` belongs (#759): `cwd` itself
 * when it is a checkout (`here`: a branch missing there stays the
 * branch_not_in_repo refusal, never a silent move to a sibling), else the
 * checkouts directly under it (the parent of the workspace's repos) that have
 * the branch. One candidate from a complete scan is where the CLI records it;
 * `truncated` means the scan stopped at MAX_SIBLINGS directories.
 */
export function verdictCheckouts(
  cwd: string,
  branch: string,
): { here: true } | { here: false; candidates: string[]; truncated: boolean } {
  if (gitDirs(cwd) !== null) return { here: true };
  return { here: false, ...childrenWithBranch(cwd, branch) };
}

/**
 * Refuse a verdict for `branch` when this repository has no such branch
 * (#759): a verdict about another repo's branch must never land here. Null
 * when the branch exists, or is the checked-out branch (an unborn branch says
 * so where its head is read).
 */
export function branchNotInRepo(cwd: string, branch: string): LedgerError | null {
  if (branchHead(cwd, branch) !== null || currentBranch(cwd) === branch) return null;
  const top = gitDirs(cwd)?.top ?? cwd;
  const siblings = siblingsWithBranch(cwd, branch);
  return err(
    "invalid_input",
    `branch_not_in_repo: ${top} has no branch ${branch}${siblings.length ? ` (${siblings.join(", ")} has it)` : ""}; a verdict is filed in the repo whose branch it judges, so nothing was recorded`,
    `record it in that repo: workit --cwd ${siblings.length === 1 ? siblings[0] : `<the checkout that has ${branch}>`} ledger verdict <result> --how "<what you ran>" --branch ${branch}`,
  );
}

/**
 * Void a verdict that is wrong on its face (filed on the wrong repo or
 * branch, #759): the gates stop counting it, and it stays in the ledger with
 * the reason. The caller (the CLI) admits only the user at a terminal.
 */
export function recordVerdictVoid(
  context: RecordContext,
  input: { target: string; reason?: string },
): LedgerResult<VerdictVoidRow> {
  const reason = required(input.reason, "--reason");
  if (!reason.ok) return reason;
  const ledger = readLedger(context.cwd);
  if (!ledger.ok) return ledger;
  const target = findSupersedeTarget(ledger.value.rows, input.target);
  if (!target)
    return err("not_found", `no ledger row ${input.target}`, "workit ledger list --type verdict");
  if (target.type !== "verdict")
    return err("invalid_input", `${target.id} is a ${target.type} row, not a verdict`);
  const already = verdictVoids(ledger.value.rows).get(target.id);
  if (already)
    return err(
      "invalid_input",
      `verdict ${target.id} is already voided (${already.id}: ${already.reason})`,
    );
  const recorded = appendRaw<VerdictVoidRow>(
    context.cwd,
    {
      observer: "workit_cli",
      type: VOID_TYPE,
      actor: context.actor,
      branch: target.branch,
      head: target.head,
      target: target.id,
      targetResult: str(target.result),
      targetKind: str(target.kind) ?? "review",
      reason: reason.value,
    },
    { now: context.now },
  );
  if (recorded.ok) mirrorVerdict(context.cwd, recorded.value);
  return recorded;
}

/** Verdicts that claim the checks passed: only these are held to the head their checks ran on. */
const CHECKED_RESULTS: ReadonlySet<string> = new Set(["verified", "tests-verified"]);

/**
 * Whose `workit check` rows a verdict session is held to (#972).
 *
 * Stamp mode (`stampBound`: the verdict's session was issued by a
 * SubagentStart hook, or its host is a STAMPING_HOSTS one, Claude Code or
 * Codex): only rows whose agent id a claimed hook stamp named
 * (`agentFrom: "stamp"`, agent-stamp.ts) count. A subagent `S:a` owns the
 * stamped rows of session S and agent a; a lead S its stamped rows with no
 * agent id. An unstamped (`none`), environment-named (`env`) or legacy row,
 * and a row under the whole `S:a`, are nobody's: an id the shell forged binds
 * nothing.
 *
 * Otherwise (OpenCode, CI, a terminal): `S:a` owns the rows of session S and
 * agent id a and the rows under the whole `S:a` (an OpenCode child's own
 * shell, a declared verifier); a plain session S owns
 * its rows with no agent id.
 */
function sessionOwnsRun(session: string, row: ReadRow, stampBound: boolean): boolean {
  const colon = session.indexOf(":");
  const agent = row.actor.agentId ?? null;
  if (stampBound)
    return (
      row.agentFrom === "stamp" &&
      row.actor.session === (colon > 0 ? session.slice(0, colon) : session) &&
      agent === (colon > 0 ? session.slice(colon + 1) : null)
    );
  if (row.actor.session === session && agent === null) return true;
  return (
    colon > 0 && row.actor.session === session.slice(0, colon) && agent === session.slice(colon + 1)
  );
}

/**
 * The check runs a verdict on `head` would outlive (retro C20): the check rows
 * named in `refs` that ran on another head or on a dirty worktree (unless a
 * cited clean run of the same check is on `head`); and, per
 * check name, the session's latest run on the branch when it ran on another
 * head (or dirty) and no clean run of that name by the session is on `head`
 * (a run of a configured check is cleared only by a configured run). Names
 * in `ciCovered` are skipped: CI on the head covered them. A run its caller
 * stopped (`interrupted`) is no evidence either way. A run on a dirty
 * worktree is never evidence for the head, whatever its dirt (#1007).
 */
function evidenceOffHead(
  rows: readonly ReadRow[],
  input: {
    branch: string;
    head: string;
    session: string | null;
    /** Hold the session only to stamp-bound rows (sessionOwnsRun). */
    stampBound: boolean;
    refs: readonly string[];
    ciCovered: ReadonlySet<string>;
  },
): ReadRow[] {
  const runs = rows.filter(
    (row) =>
      row.type === "check" &&
      row.observer === "workit_cli" &&
      row.result !== "interrupted" &&
      typeof row.head === "string" &&
      row.head !== "",
  );
  const onHead = (row: ReadRow) => row.head === input.head && row.dirty !== true;
  const cited = runs.filter((row) => input.refs.includes(row.id));
  // A cited run on an older head is cleared by a cited clean run of the same check on this one.
  const named = cited.filter(
    (row) =>
      !onHead(row) &&
      !cited.some((other) => onHead(other) && str(other.name) !== null && other.name === row.name),
  );
  if (!input.session) return named;
  const { session, stampBound } = input;
  const latest = new Map<string, ReadRow>();
  const cleared = new Set<string>();
  for (const row of runs) {
    const name = str(row.name);
    if (!name || row.branch !== input.branch || !sessionOwnsRun(session, row, stampBound)) continue;
    // An ad-hoc `--name <n> -- <cmd>` never stands in for a configured run of <n>.
    if (latest.get(name)?.configured === true && row.configured !== true) continue;
    latest.set(name, row);
  }
  for (const row of runs) {
    const name = str(row.name);
    const last = name ? latest.get(name) : undefined;
    if (!name || !last || row.branch !== input.branch || !sessionOwnsRun(session, row, stampBound))
      continue;
    if (onHead(row) && (last.configured !== true || row.configured === true)) cleared.add(name);
  }
  const stale = [...latest.entries()]
    .filter(([name, row]) => !cleared.has(name) && !input.ciCovered.has(name) && !onHead(row))
    .map(([, row]) => row);
  return [...named, ...stale.filter((row) => !named.includes(row))];
}

/** Whether `refs` name a clean, passing `workit check` run on `head`. */
const passingRunCited = (
  rows: readonly ReadRow[],
  head: string,
  refs: readonly string[],
): boolean =>
  rows.some(
    (row) =>
      refs.includes(row.id) &&
      row.type === "check" &&
      row.observer === "workit_cli" &&
      row.result === "passed" &&
      row.head === head &&
      row.dirty !== true,
  );

/**
 * The first of `runs` whose head the verdict cannot carry to `to`: a run on a
 * dirty worktree, or a code change landed since it (core/policy/carry.ts,
 * the rules `pr status` reads as "carried"). A docs, changelog or
 * bookkeeping follow-up, tests only under a `unit` verdict, or a rebase with
 * the patch unchanged carries. A run keyed to another base is compared on
 * the verdict's.
 */
function uncarriedRun(
  cwd: string,
  runs: readonly ReadRow[],
  to: { head: string; base: string | null; baseSha: string | null; kind: string },
): { row: ReadRow; why: string } | null {
  for (const row of runs) {
    if (row.dirty === true)
      return { row, why: "it ran on uncommitted changes, which no commit holds" };
    const from = String(row.head);
    const fromBase = (row.base === to.base ? str(row.baseSha) : null) ?? to.baseSha;
    const drift =
      to.baseSha && fromBase
        ? verdictDrift(cwd, { from, to: to.head, fromBase, toBase: to.baseSha, kind: to.kind })
        : null;
    if (drift?.carries) continue;
    const files = drift?.files;
    const why = files?.length
      ? `a code change landed since: ${files.slice(0, 8).join(", ")}${files.length > 8 ? ` and ${files.length - 8} more` : ""}`
      : `a change landed since (${drift ? drift.reason : "no base to read it against"})`;
    return { row, why };
  }
  return null;
}

/** `text` as one shell word: bare when it holds only safe characters, else single-quoted. */
const shellQuote = (text: string): string =>
  /^[\w./:@%+=,-]+$/u.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;

/** A tracked path as one safe token: JSON-quoted when it holds a control, format or separator character, a comma or parenthesis. */
const showPath = (file: string): string =>
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp},()]/u.test(file) ? JSON.stringify(file) : file;

const listPaths = (files: readonly string[]): string =>
  `${files.slice(0, 8).map(showPath).join(", ")}${files.length > 8 ? ` and ${files.length - 8} more` : ""}`;

/**
 * The remedy for checks whose only runs on `head` were on uncommitted changes
 * (#1007): a dirty run is never evidence for the head, so the check reruns on
 * a clean tree, here or in a clean worktree of the head. `names` must be valid
 * check names or `<name>`.
 */
export const dirtyRunRemedy = (head: string, names: readonly string[]): string =>
  `a run on uncommitted changes is never evidence for the head: remove, commit or stash the uncommitted and untracked files and rerun ${names
    .map((name) => `workit check ${name}`)
    .join("; ")}, or ask the lead for a clean worktree of ${head.slice(0, 12)} and run ${names
    .map((name) => `workit check --cwd <dir> ${name}`)
    .join("; ")} there`;

/**
 * The session's run of `after`'s check on `head`, recorded after it, that a
 * stamp-bound verdict could not count because no hook stamp named its agent
 * (#999): a piped `workit check`, or one inside a script or a substitution,
 * is recorded `agentFrom: "none"` under the lead's session.
 */
function unstampedRerun(
  rows: readonly ReadRow[],
  input: {
    after: ReadRow;
    branch: string;
    head: string;
    session: string;
  },
): ReadRow | null {
  const name = str(input.after.name);
  const colon = input.session.indexOf(":");
  const lead = colon > 0 ? input.session.slice(0, colon) : input.session;
  return (
    rows.findLast(
      (row) =>
        row.seq > input.after.seq &&
        row.type === "check" &&
        row.observer === "workit_cli" &&
        row.agentFrom !== "stamp" &&
        row.result !== "interrupted" &&
        name !== null &&
        row.name === name &&
        row.branch === input.branch &&
        row.head === input.head &&
        row.actor.session === lead &&
        row.dirty !== true,
    ) ?? null
  );
}

/** What `ledger check` and `ledger verdict <branch>` leave behind: the tip a session read. */
const SEEN_TYPE = "judge.seen";
/** Bookkeeping for `judgedHead` (`judge.started` is the SubagentStart hook's): no news in a brief. */
const JUDGE_TRACES: ReadonlySet<string> = new Set([SEEN_TYPE, "judge.started"]);
/** Rows that show which commit of the branch a judge had before it. */
const SIGHTINGS: ReadonlySet<string> = new Set([SEEN_TYPE, "check", "pr.status", "ruling"]);
/** Rows of a session that runs the branch: it follows the tip, so its newest sighting counts. */
const STEWARD_ROWS: ReadonlySet<string> = new Set([
  "pr.created",
  "push.verified",
  "fanout.worktree.created",
]);

const isAncestor = (cwd: string, older: string, newer: string): boolean =>
  safeRef(older) && safeRef(newer) && gitRun(cwd, ["merge-base", "--is-ancestor", older, newer]).ok;

/** Whether `sha` is a commit of `branch` itself: under its tip, and not one the base has too. */
const isOlderCommit = (cwd: string, sha: string, tip: string, base: string | null): boolean =>
  isAncestor(cwd, sha, tip) && !(base !== null && isAncestor(cwd, sha, base));

type RefEntry = { sha: string; at: number };

/** A ref's reflog here, newest first: each value and the moment (ms, whole seconds) it was set. */
function refHistory(cwd: string, ref: string): RefEntry[] {
  if (resolveCommit(cwd, ref) === null) return [];
  const log = git(cwd, ["log", "-g", "--date=unix", "--format=%H%x09%gd", ref, "--"]);
  return (log ?? "").split("\n").flatMap((line) => {
    const [sha = "", selector = ""] = line.split("\t");
    const at = Number(/@\{(\d+)\}$/u.exec(selector)?.[1]) * 1000;
    return sha && Number.isFinite(at) ? [{ sha, at }] : [];
  });
}

/** The reflogs that can say when `branch` moved: its own, then its remote-tracking ref's. */
const branchHistories = (cwd: string, branch: string): RefEntry[][] =>
  safeRef(branch)
    ? [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`].map((ref) => refHistory(cwd, ref))
    : [];

/** When the commit object was written here: its loose file's time, which no commit date fakes; null once packed. */
function writtenAt(cwd: string, sha: string): number | null {
  const gitDir = gitDirs(cwd)?.commonDir;
  if (!gitDir) return null;
  try {
    return fs.statSync(path.join(gitDir, "objects", sha.slice(0, 2), sha.slice(2))).mtimeMs;
  } catch {
    return null;
  }
}

/** Rows that put a commit on a branch, written as it happened. */
const LANDING_ROWS: ReadonlySet<string> = new Set([
  "commit.recorded",
  "branch.rebased",
  "stack.restacked",
  "push.verified",
]);

/**
 * When `tip` was put on `branch`, and the commit it had before, or null when
 * nothing here says. A reflog's oldest entry only says when the ref arrived in
 * this clone, so it never counts. A reflog takes its time from the
 * committer date, so a backdated commit is dated by its object's file and its
 * ledger row, whichever is later.
 */
function landedAt(
  cwd: string,
  rows: readonly ReadRow[],
  branch: string,
  tip: string,
): { at: number; before: string | null } | null {
  const moves = branchHistories(cwd, branch).flatMap((history) => {
    const older = history.findIndex((entry) => entry.sha !== tip);
    return older > 0 ? [{ at: history[older - 1].at, before: history[older].sha }] : [];
  });
  const scope = branchScope(cwd, branch);
  const landings = rows.filter(
    (row) => LANDING_ROWS.has(row.type) && row.head === tip && scope(row),
  );
  const move = moves.toSorted((a, b) => a.at - b.at)[0];
  const made = landings.findLast((row) => row.type !== "push.verified");
  if (move)
    return {
      at: Math.max(move.at, writtenAt(cwd, tip) ?? 0, made ? Date.parse(made.at) : 0),
      before: move.before,
    };
  const row = made ?? landings[0];
  return row ? { at: Date.parse(row.at), before: str(row.previous) ?? str(row.fromHead) } : null;
}

/** The commit `branch` was at when the clock read `at`, or null when no reflog here goes back that far. */
const tipAt = (cwd: string, branch: string, tip: string, at: number): string | null => {
  for (const history of branchHistories(cwd, branch)) {
    const then = history.find((entry) => entry.sha !== tip && entry.at <= at);
    if (then) return then.sha;
  }
  return null;
};

/** OpenCode's `ses_<12 hex>` holds the inverted low 36 bits of its creation in ms (then a counter). */
const OPENCODE_ID = /^ses_([0-9a-f]{9})[0-9a-f]{3}/u;
const OPENCODE_SPAN = 2 ** 36;
/** Codex's thread id is a UUIDv7: its first 48 bits are its creation in ms. */
const UUID_V7 = /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-/u;

/** When the host created `session`, read from its own id, or null (Claude Code's says nothing). */
function createdAt(actor: LedgerActor, session: string, now: number): number | null {
  const id = session.slice(session.lastIndexOf(":") + 1);
  let at = Number.NaN;
  if (actor.host === "opencode") {
    const low = OPENCODE_SPAN - 1 - Number.parseInt(OPENCODE_ID.exec(id)?.[1] ?? "", 16);
    at = now - ((((now - low) % OPENCODE_SPAN) + OPENCODE_SPAN) % OPENCODE_SPAN);
  } else if (actor.host.startsWith("codex")) {
    const [, high, low] = UUID_V7.exec(id) ?? [];
    at = Number.parseInt(`${high}${low}`, 16);
  }
  // A session older than this is a changed id format, not a judge.
  return at <= now && now - at < 90 * 86_400_000 ? at : null;
}

/** Whether `session` itself wrote `row`: a lead's row never counts for its subagent, nor the reverse. */
const wroteRow = (session: string, row: ReadRow, stampBound: boolean): boolean => {
  if (row.type === "check") return sessionOwnsRun(session, row, stampBound);
  if (sessionOwnsRun(session, row, false)) return true;
  const other = row.actor.session;
  return (
    other !== null &&
    row.actor.agentId === null &&
    (derivesFrom(session, other) || derivesFrom(other, session))
  );
};

const cleanRunOn = (row: ReadRow, head: string): boolean =>
  row.type === "check" &&
  row.observer === "workit_cli" &&
  row.result !== "interrupted" &&
  row.dirty !== true &&
  row.head === head;

/** Whether a commit of `from..to` is known, by its ledger row or trailer, to be another session's. */
function othersCommitted(
  cwd: string,
  rows: readonly ReadRow[],
  session: string,
  from: string,
  to: string,
): boolean {
  if (from === to) return false;
  const since = new Set((git(cwd, ["rev-list", `${from}..${to}`, "--"]) ?? "").split("\n"));
  const authors = rows
    .filter((row) => row.type === "commit.recorded" && row.head !== null && since.has(row.head))
    .map((row) => str(row.session) ?? row.actor.session);
  return [...authors, ...trailerSessions(cwd, from, to)].some(
    (author) => author !== null && !authoredBy(new Set([author]), session),
  );
}

/** What a verdict is about: `head` null when nothing shows it; `began` when time, not a trace, says it. */
type Judged = { head: string | null; began?: number; landed?: number };

/**
 * The commit a session's verdict on `branch` is about:
 *   - the one its checkout stands detached on, the tip or an older one of the branch;
 *   - `--self`: the newest commit the author's own rows name, once a commit
 *     another session made landed on it;
 *   - the tip, once its own clean check ran there;
 *   - the first commit it left a trace of (SIGHTINGS) since its last verdict
 *     here; a `pr status` or `ci wait` only names the PR's head, so it never
 *     vouches for a tip put there after the session began;
 *   - with no trace here at all, the tip unless it was put there after the
 *     review skill was loaded, or the session began: its start row, its own id
 *     or its first ledger row;
 *   - a verdict that supersedes one: the commit that one judged.
 */
function judgedFrom(
  context: RecordContext,
  rows: readonly ReadRow[],
  input: {
    branch: string;
    tip: string;
    base: string | null;
    session: string | null;
    self: boolean;
    stampBound: boolean;
  },
): Judged {
  const { cwd, actor } = context;
  const { branch, tip, session, stampBound } = input;
  if (currentBranch(cwd) === null) {
    const here = headSha(cwd);
    if (here === tip || (here && isOlderCommit(cwd, here, tip, input.base))) return { head: here };
  }
  if (!session) return { head: null };
  const own = rows.filter((row) => wroteRow(session, row, stampBound));
  const scope = branchScope(cwd, branch);
  const here = own.filter((row) => row.head !== null && scope(row));
  if (input.self) {
    const named = here.filter((row) => row.type !== "verdict" && row.type !== "pr.status");
    const newest = named.some((row) => row.head === tip) ? tip : named.at(-1)?.head;
    const theirs = newest && othersCommitted(cwd, rows, session, newest, tip);
    return { head: theirs ? newest : tip };
  }
  const last = here.findLast((row) => row.type === "verdict");
  const seen = here.filter((row) => row.seq > (last?.seq ?? 0) && SIGHTINGS.has(row.type));
  if (seen.some((row) => cleanRunOn(row, tip))) return { head: tip };
  if (here.some((row) => STEWARD_ROWS.has(row.type))) return { head: seen.at(-1)?.head ?? null };
  const first = seen[0];
  if (first && first.type !== "pr.status") {
    const loaded = loadedReview(own, first.seq);
    if (loaded === null) return { head: first.head };
  }
  const began = loadedReview(own, first?.seq) ?? (last ? null : sessionBegan(actor, session, own));
  const landing = began === null ? null : landedAt(cwd, rows, branch, tip);
  if (began !== null && landing) {
    if (landing.at <= began) return { head: tip };
    const had = tipAt(cwd, branch, tip, began) ?? landing.before;
    return { head: had, began, landed: landing.at };
  }
  const replaced = context.supersedes ? findSupersedeTarget(rows, context.supersedes) : undefined;
  return { head: first?.head ?? replaced?.head ?? null };
}

/** When the session loaded the review skill since its last verdict and before its row `until`, or null. */
function loadedReview(own: readonly ReadRow[], until = Number.POSITIVE_INFINITY): number | null {
  const judged = own.findLast((row) => row.type === "verdict")?.seq ?? 0;
  const row = own.findLast(
    (candidate) =>
      candidate.type === "skill.loaded" &&
      candidate.skill === "workit-review" &&
      candidate.seq > judged &&
      candidate.seq < until,
  );
  return row ? Date.parse(row.at) : null;
}

/** The earliest moment a session shows: its id's creation time, or its first row (its SubagentStart one). */
function sessionBegan(actor: LedgerActor, session: string, own: readonly ReadRow[]): number | null {
  const first = own[0] ? Date.parse(own[0].at) : null;
  const created = createdAt(actor, session, Date.now());
  return created !== null && first !== null ? Math.min(created, first) : (created ?? first);
}

const stamp = (ms: number): string => new Date(ms).toISOString().replace(/\.\d+Z$/u, "Z");

/**
 * The commit a verdict binds (audit V1): the one that was judged, never a tip
 * the branch moved to meanwhile. The tip when the judge had it, or when the
 * change since carries (core/policy/carry.ts: docs, a rebase with the patch
 * unchanged); a failed or blocked verdict binds the judged commit; a passing
 * one is refused `head_moved`, naming both commits, what changed and the ways
 * on. When nothing shows what the session had, the tip, with a `note` saying so.
 * `tip`: the PR's head for a `--pr` verdict, whose branch may not be here.
 */
export function judgedHead(
  context: RecordContext,
  input: {
    result: string;
    kind?: string;
    self?: boolean;
    derivedFrom?: string | null;
    tip?: string;
  },
): LedgerResult<{ head: string; note?: string }> {
  const { cwd } = context;
  const branch = context.branch ?? currentBranch(cwd);
  const tip = input.tip ?? (branch ? branchHead(cwd, branch) : null);
  if (!branch || !tip) return err("not_found", `branch "${branch}" has no commit to judge`);
  const ledger = readLedger(cwd);
  if (!ledger.ok) return ledger;
  const { rows } = ledger.value;
  const session = input.derivedFrom ?? context.actor.session;
  const base = context.base ?? defaultBase(cwd);
  const judged = judgedFrom(context, rows, {
    branch,
    tip,
    base,
    session,
    self: input.self === true,
    stampBound:
      session !== null &&
      (STAMPING_HOSTS.has(context.actor.host) || issuedBinding(cwd, session) !== null),
  });
  const now = tip.slice(0, 12);
  const from = judged.head !== null && resolveCommit(cwd, judged.head) ? judged.head : null;
  if (from === tip) return { ok: true, value: { head: tip } };
  if (from === null && judged.began === undefined) {
    const landing = landedAt(cwd, rows, branch, tip);
    const when = landing ? `put on ${branch} at ${stamp(landing.at)}` : "landing time unknown";
    const note = `bound to ${now} (${when}): nothing here shows which commit this session began on; --head <sha> names another`;
    return { ok: true, value: { head: tip, note } };
  }
  const baseSha = base ? resolveCommit(cwd, base) : null;
  const drift =
    from && baseSha
      ? verdictDrift(cwd, {
          from,
          to: tip,
          fromBase: baseSha,
          toBase: baseSha,
          kind: input.kind ?? "review",
        })
      : null;
  if (drift?.carries) return { ok: true, value: { head: tip } };
  if (FAILING.has(input.result)) return { ok: true, value: { head: from ?? tip } };
  const was = from?.slice(0, 12);
  const size = from ? git(cwd, ["diff", "--shortstat", from, tip, "--"]) : null;
  const files = drift?.files?.length ? `: ${listPaths(drift.files)}` : "";
  const relation =
    from && isAncestor(cwd, from, tip) ? "an older commit of it" : "which is no longer on it";
  const since = judged.landed === undefined ? "" : ` since ${stamp(judged.landed)}`;
  const had =
    judged.began === undefined
      ? `you judged ${was}, ${relation}`
      : `your session began at ${stamp(judged.began)}${was ? `, when it was at ${was}, ${relation}` : ""}`;
  return err(
    "blocked",
    `head_moved: ${branch} is at ${now}${since}, but ${had}; since then ${size ?? "it changed"}${files}. A verdict binds only the commit that was judged, so nothing was recorded`,
    was
      ? `git diff ${was} ${now}  # look at the difference, then record again with --head ${now} (also when you did read it); or record for the commit you judged with --head ${was} (the gate will not count it for ${now})`
      : `record again with --head ${now} if that is the commit you read; else read it first`,
  );
}

/**
 * The commit `--head <wanted>` names for a verdict on `branch`: its tip, an
 * older commit of it, or a tip it had here before an amend; null for any other.
 */
export function namedHead(
  cwd: string,
  branch: string,
  wanted: string,
  base: string | null,
): string | null {
  const tip = branchHead(cwd, branch);
  if (!tip || !/^[0-9a-f]{4,64}$/u.test(wanted)) return null;
  if (tip.startsWith(wanted)) return tip;
  const sha = resolveCommit(cwd, wanted);
  if (!sha) return null;
  const trunk = base ?? defaultBase(cwd);
  if (isOlderCommit(cwd, sha, tip, trunk)) return sha;
  const had = branchHistories(cwd, branch).some((log) => log.some((entry) => entry.sha === sha));
  return had && !(trunk !== null && isAncestor(cwd, sha, trunk)) ? sha : null;
}

/**
 * Leave a trace of the tip a session read, so a later verdict of its own
 * binds it: one row per tip, none for a session that authored the branch or a
 * tip the base has. Best effort: a read never fails for it.
 */
export function noteSeen(
  cwd: string,
  actor: LedgerActor,
  branch: string,
  rows: readonly ReadRow[],
): void {
  const { session } = actor;
  const tip = branchHead(cwd, branch);
  if (!session || !tip) return;
  const self = actor.agentId === null ? session : `${session}:${actor.agentId}`;
  const own = rows.filter((row) => row.branch === branch && wroteRow(self, row, false));
  if (own.some((row) => row.type === "commit.recorded")) return;
  const last = own.findLast((row) => row.type === "verdict" || SIGHTINGS.has(row.type));
  if (last?.head === tip) return;
  const base = defaultBase(cwd);
  if (base !== null && isAncestor(cwd, tip, base)) return;
  appendObserved(cwd, {
    type: SEEN_TYPE,
    actor,
    branch,
    head: tip,
    what: `read ${branch} at ${tip.slice(0, 12)}`,
  });
}

/**
 * Record an agent-asserted verdict on a branch's committed head: `input.head`,
 * the judged commit the CLI settled with `judgedHead`, else the tip. Refused on
 * uncommitted changes to tracked files (the head would not be what was
 * judged; untracked files are listed on the row), when its evidence ran on
 * another head (the branch moved after the checks), for an author session
 * unless `--self`, and, for an independent live `verified`, unless it stores
 * a capture or cites a passing check run on the head (capture_missing).
 * Without a session the verdict is recorded as self: an unknown actor cannot
 * be told apart from the author.
 */
export function recordVerdict(
  context: RecordContext,
  input: {
    result: string;
    kind?: string;
    how?: string;
    surface?: string | null;
    self?: boolean;
    evidenceRefs?: string[];
    checkEvidence?: CheckEvidenceItem[];
    /** Files to store with the verdict (`--capture`), relative to `context.cwd`. */
    captures?: string[];
    /**
     * A role id derived from another session (`--as`): the session it was
     * derived from. `null` means it was derived from no session, which makes
     * the verdict self. An author's derived id is refused like the author.
     */
    derivedFrom?: string | null;
    /** The judged commit (`judgedHead`, or the one --head names); the branch's tip when absent. */
    head?: string;
  },
): LedgerResult<VerdictRow> {
  if (!(VERDICT_RESULTS as readonly string[]).includes(input.result))
    return err(
      "invalid_input",
      `unknown verdict "${input.result}"; expected ${VERDICT_RESULTS.join("|")}`,
    );
  const kind = input.kind ?? "review";
  if (!(VERDICT_KINDS as readonly string[]).includes(kind))
    return err("invalid_input", `--kind must be ${VERDICT_KINDS.join("|")}`);
  const surface = input.surface ?? null;
  if (surface !== null && !(VERDICT_SURFACES as readonly string[]).includes(surface))
    return err("invalid_input", `--surface must be ${VERDICT_SURFACES.join("|")}`);
  const how = required(input.how, "--how");
  if (!how.ok) return how;
  if (gitDirs(context.cwd) === null)
    return err(
      "invalid_input",
      `${context.cwd} is not inside a git checkout, so there is no commit to judge`,
      "pass --cwd <the worktree or checkout the verdict is for>",
    );
  const branch = context.branch ?? currentBranch(context.cwd);
  if (!branch)
    return err(
      "invalid_input",
      "HEAD is detached; name the branch the verdict is for",
      "pass --branch <branch>",
    );
  const missing = branchNotInRepo(context.cwd, branch);
  if (missing) return missing;
  const ledger = readLedger(context.cwd);
  if (!ledger.ok) return ledger;
  const key = codeKey(context.cwd, { branch, base: context.base, head: input.head });
  if (!key.head) return err("not_found", `branch "${branch}" has no commit to judge`);
  // Tracked changes only: an untracked file cannot change the head and is
  // recorded on the row instead. Any tracked dirt refuses, in the diff or not.
  const dirt = trackedDirtOf(context.cwd, branch, key.head, key.dirty !== null);
  if (dirt === null || dirt.length > 0)
    return err(
      "blocked",
      `dirty_worktree: ${branch} has uncommitted changes to tracked files${dirt?.length ? ` (${listPaths(dirt)})` : ""}, so its head is not what was judged`,
      "commit or stash the changes, re-check, then record the verdict",
    );
  const session = context.actor.session;
  const stampBound =
    session !== null &&
    (STAMPING_HOSTS.has(context.actor.host) || issuedBinding(context.cwd, session) !== null);
  // Only an independent verdict that claims the checks passed is held to
  // their head; failed and blocked always record, and a --self verdict (never
  // accepted) keeps its no-passing-test warning instead.
  const offHead =
    CHECKED_RESULTS.has(input.result) && input.self !== true
      ? evidenceOffHead(ledger.value.rows, {
          branch,
          head: key.head,
          session,
          stampBound,
          refs: input.evidenceRefs ?? [],
          ciCovered: new Set(
            (input.checkEvidence ?? [])
              .filter((item) => item.via === "ci")
              .map((item) => item.name),
          ),
        })
      : [];
  const moved = uncarriedRun(context.cwd, offHead, {
    head: key.head,
    base: key.base,
    baseSha: key.baseSha,
    kind,
  });
  if (moved) {
    const from = String(moved.row.head).slice(0, 12);
    const unbound =
      stampBound && session
        ? unstampedRerun(ledger.value.rows, {
            after: moved.row,
            branch,
            head: key.head,
            session,
          })
        : null;
    const name = str(moved.row.name) ?? "check";
    // A name from the ledger goes into a command only when it is a valid check name.
    const rerun = isCheckName(name) ? name : "<name>";
    const dirtyRun = moved.row.dirty === true && moved.row.head === key.head;
    return err(
      "blocked",
      `head_moved: the check run ${moved.row.id} (${name}) ran on ${from}${moved.row.dirty === true ? " (dirty)" : ""}${moved.row.head === key.head ? `, ${branch}'s head,` : `, but ${branch} is now at ${key.head.slice(0, 12)}`} and ${moved.why}; a verdict is keyed to the head, so it would claim ${key.head.slice(0, 12)} was judged${unbound ? `. Your later run ${unbound.id} of ${name} at ${unbound.at} on ${key.head.slice(0, 12)} was unstamped (agentFrom: ${str(unbound.agentFrom) ?? "none"}): a piped call, or one inside a script or command substitution, is not bound to you, so it does not count` : ""}`,
      unbound
        ? `rerun it as a plain call, not piped or wrapped: workit check ${rerun} (from another directory: workit check --cwd ${shellQuote(context.cwd)} ${rerun}); then record again`
        : dirtyRun
          ? `${dirtyRunRemedy(key.head, [rerun])}; then record again`
          : `judge ${key.head.slice(0, 12)}: run the checks on it (workit check <name> in a clean checkout of it), then record again; to judge ${from}, record on a branch whose head it is`,
    );
  }
  const selfReason: SelfReason | null =
    input.self === true ? "flag" : session && input.derivedFrom !== null ? null : "no_session";
  const self = selfReason !== null;
  const authors = authorSessions(context.cwd, ledger.value.rows, branch, {
    base: key.base,
    head: key.head,
  });
  const authoring = [session, input.derivedFrom].find(
    (candidate): candidate is string =>
      typeof candidate === "string" && authoredBy(authors, candidate),
  );
  if (!self && authoring)
    return err(
      "blocked",
      `author_verdict: session ${authoring} authored ${branch}; a verdict must come from a different session`,
      input.derivedFrom === undefined
        ? `have a non-author session record the verdict: spawn a verifier subagent, which gets its own host-derived session (${HOST_DERIVED_SESSIONS}); or, as the author, pass --self (self-reviewed, never accepted)`
        : `run the verifier as a separate session: spawn a verifier subagent, which gets its own host-derived session (${HOST_DERIVED_SESSIONS})`,
    );
  const captureFiles = input.captures ?? [];
  if (
    input.result === "verified" &&
    kind === "live" &&
    !self &&
    captureFiles.length === 0 &&
    !passingRunCited(ledger.value.rows, key.head, input.evidenceRefs ?? [])
  )
    return err(
      "blocked",
      `capture_missing: a live verified verdict on ${key.head.slice(0, 12)} records what was observed, and this one names no capture and no passing check run on that head`,
      `attach what you saw: --capture <file> per log, screenshot or HTTP transcript (repeatable, at most ${CAPTURE_MAX_BYTES / 1024 / 1024} MB each); or cite a passing check run on this head: --evidence <the evidence id workit check printed> (its ledger row id also works); or record --kind unit when only tests ran`,
    );
  const link = checkSupersede(context, "verdict", { self, kind, branch });
  if (!link.ok) return link;
  const captures: StoredCapture[] = [];
  if (captureFiles.length) {
    const store = storeRoot(context.cwd);
    if (!store.ok) return store;
    for (const file of captureFiles) {
      const stored = storeCapture(store.value.root, path.resolve(context.cwd, file));
      if (stored instanceof Error)
        return err(
          "invalid_input",
          stored.message,
          stored.message.startsWith("capture_too_large")
            ? `attach a smaller file (at most ${CAPTURE_MAX_BYTES / 1024 / 1024} MB): trim the log or transcript to what was observed`
            : "pass --capture <file> for a file that exists (a relative path is read from the checkout)",
        );
      captures.push(stored);
    }
    storeCapturesInDb(store.value.root, captures, (context.now ?? new Date()).getTime());
  }
  const recorded = appendRow<VerdictRow>(
    context.cwd,
    {
      ...common({ ...context, supersedes: link.value }, key),
      type: "verdict",
      kind: kind as VerdictKind,
      result: input.result as VerdictResult,
      how: how.value,
      surface: surface as VerdictSurface | null,
      observer: "agent_asserted",
      self,
      selfReason,
      sessionSource: context.sessionSource ?? "env",
      ...(context.sessionBound === true ? { sessionBound: true } : {}),
      evidenceRefs: input.evidenceRefs ?? [],
      ...(input.checkEvidence?.length ? { checkEvidence: input.checkEvidence } : {}),
      ...(captures.length ? { captures } : {}),
      ...untrackedField(context.cwd),
    },
    { now: context.now },
  );
  if (recorded.ok) mirrorVerdict(context.cwd, recorded.value);
  return recorded;
}

/**
 * Copies each stored capture file into store.db, as `workit check` does its
 * logs, when this process opens store.db (the CLI; a hook never loads SQLite,
 * so it keeps the file only). Best effort: the file stays the fallback.
 */
function storeCapturesInDb(root: string, captures: readonly StoredCapture[], now: number): void {
  withStoreDb(root, (db) => {
    if (!db) return;
    for (const capture of captures)
      try {
        const content = fs.readFileSync(path.join(root, capture.ref));
        putBlob(db, capture.digest.slice("sha256:".length), content, now);
      } catch {
        // The file copy still answers a read.
      }
  });
}

function untrackedField(cwd: string): {
  untracked?: string[];
  untrackedCount?: number;
} {
  const files = untrackedFiles(cwd);
  return files.length
    ? {
        untracked: files.slice(0, MAX_UNTRACKED_LISTED),
        untrackedCount: files.length,
      }
    : {};
}

export function recordHandoff(
  context: RecordContext,
  input: { note: string | null; next: string; nextGiven: boolean },
): LedgerResult<HandoffRow> {
  return appendRow<HandoffRow>(
    context.cwd,
    {
      ...common(context, noteKey(context)),
      type: "handoff",
      note: input.note,
      next: input.next,
      nextGiven: input.nextGiven,
    },
    { now: context.now },
  );
}

// ---------------------------------------------------------------------------
// handoff brief (replaces export/import: the ledger is shared across worktrees)

export type RowSummary = {
  seq: number;
  id: string;
  at: string;
  type: string;
  branch: string | null;
  summary: string;
  /** Why a reader should discount the row: superseded, ignored (by the trust rules), self. */
  labels: Array<"superseded" | "ignored" | "self" | "decider">;
};

/** Row types that count only when an observing verb wrote them. */
const OBSERVED_ONLY: ReadonlySet<string> = new Set([
  "check",
  "merge.unverified",
  "policy.judged",
  "verdict.voided",
  ...HOLD_ROW_TYPES,
  ...PR_ROW_TYPES,
]);

export function rowLabels(row: ReadRow): RowSummary["labels"] {
  const labels: RowSummary["labels"] = [];
  if (row.superseded) labels.push("superseded");
  if (row.supersedeIgnored || (OBSERVED_ONLY.has(row.type) && row.observer !== "workit_cli"))
    labels.push("ignored");
  if (row.type === "verdict" && row.self === true) labels.push("self");
  if (row.type === "decision" && row.by === "decider") labels.push("decider");
  return labels;
}

export function summarizeRow(row: ReadRow): RowSummary {
  const text = (key: string): string => str(row[key]) ?? "";
  let summary: string;
  switch (row.type) {
    case "decision": {
      const views = Array.isArray(row.views) ? row.views.map(String) : [];
      const keep = Array.isArray(row.keep) ? row.keep.map(String) : [];
      summary = `${row.by === "decider" ? "[decider] " : ""}${text("what")} (why: ${text("why")}${views.length ? `; views: ${views.join(" | ")}` : ""}${keep.length ? `; keep: ${keep.join(", ")}` : ""})`;
      break;
    }
    case "ruling":
      summary = `${text("what")} (why: ${text("why")}; cost if wrong: ${text("costIfWrong")})`;
      break;
    case "verdict":
      summary = `${text("result")} [${text("kind") || "review"}] at ${(row.head ?? "?").slice(0, 12)}${row.self === true ? ` (self${text("selfReason") === "no_session" ? ": no session" : ""})` : ""}${text("sessionSource") === "flag" ? ` (session ${row.actor.session ?? "?"} named by --session)` : ""}: ${text("how")}`;
      break;
    case "verdict.voided":
      summary = `voided verdict ${text("target")} (${text("targetResult") || "?"}; reason: ${text("reason")})`;
      break;
    case "policy.judged": {
      const lifted = Array.isArray(row.lifted) ? row.lifted.map(String) : [];
      const requirements = Array.isArray(row.requirements) ? row.requirements.map(String) : [];
      summary = `judged by ${row.actor.session ?? "no session"}: ${requirements.length ? requirements.join(", ") : "no requirements"}${lifted.length ? `; lifted ${lifted.join(", ")} (why: ${text("why") || "none given"})` : ""}`;
      break;
    }
    case "handoff":
      summary = `next: ${text("next")}${text("note") ? ` (note: ${text("note")})` : ""}`;
      break;
    case "standing":
      summary = `${text("what")} (fanout ${text("fanout")})`;
      break;
    case "standing.cleared":
      summary = `cleared ${text("target") || "every standing order"} (fanout ${text("fanout")})`;
      break;
    case "skill.loaded":
      summary = `${text("skill")} (${text("via") || "tool"})${row.actor.session ? "" : " (no session)"}`;
      break;
    case "commit.recorded":
      summary = `${(row.head ?? "?").slice(0, 12)} ${text("subject")}${row.actor.session ? "" : " (no session)"}`;
      break;
    case "push.verified":
    case "push.noop":
      summary = `${text("remote")} ${(str(row.previous) ?? "(new)").slice(0, 12)} -> ${(row.head ?? "?").slice(0, 12)}${row.forced === true ? " (force-with-lease)" : ""}`;
      break;
    case "pr.created":
      summary = `#${row.pr ?? "?"} -> ${text("base")} at ${(row.head ?? "?").slice(0, 12)}${row.created === false ? " (existing)" : ""}`;
      break;
    case "pr.status":
      summary = `#${row.pr ?? "?"} ${text("state") && text("state") !== "open" ? `${text("state")} ` : ""}checks ${text("checks") || "?"} at ${(row.head ?? "?").slice(0, 12)}`;
      break;
    case "pr.merged":
      summary = `#${row.pr ?? "?"} ${text("method")} at ${(row.head ?? "?").slice(0, 12)}${text("mergeSha") ? ` -> ${text("mergeSha").slice(0, 12)}` : ""}`;
      break;
    case "pr.linked":
      summary = `#${row.pr ?? "?"} links ${text("tracker")} ${text("issueRepo") ? `${text("issueRepo")}` : ""}${text("tracker") === "youtrack" ? "" : "#"}${text("issue")} (${text("relation") || "closes"}, from ${text("source") || "?"})`;
      break;
    case "merge.unverified":
      summary = `#${row.pr ?? "?"} unverified merge requested at ${(row.head ?? "?").slice(0, 12)} (reason: ${text("reason")})`;
      break;
    case "check": {
      const argv = Array.isArray(row.argv) ? row.argv.map(String).join(" ") : "";
      const exit = typeof row.exitCode === "number" ? `, exit ${row.exitCode}` : "";
      summary = `${text("name") || argv || "check"} ${text("result") || "?"}${exit}${row.timedOut === true ? ", timed out" : ""}`;
      break;
    }
    case "pr.merge.intent":
      summary = `#${row.pr ?? "?"} merge requested (${text("method") || "?"}) at ${(row.head ?? "?").slice(0, 12)}`;
      break;
    case "pr.merge.verified":
      summary = `#${row.pr ?? "?"} merge confirmed${text("mergeSha") ? ` -> ${text("mergeSha").slice(0, 12)}` : ""}`;
      break;
    case "fanout.planned":
      summary = `${text("fanout")}: ${typeof row.slices === "number" ? row.slices : "?"} slice(s)`;
      break;
    case "branch.hold":
      summary = `held: no push or PR until the user asks (why: ${text("why")})`;
      break;
    case "branch.hold.cleared":
      summary = "hold cleared";
      break;
    case "delivery.verified":
      summary = `${text("expect")} delivered at ${(row.head ?? "?").slice(0, 12)}`;
      break;
    default:
      summary = text("what") || text("name") || row.type;
  }
  return {
    seq: row.seq,
    id: row.id,
    at: row.at,
    type: row.type,
    branch: row.branch,
    summary,
    labels: rowLabels(row),
  };
}

export type StackPosition = {
  name: string;
  index: number;
  size: number;
  parent: string | null;
  pr: number | null;
};

/** The branch's place in a cached stack (`<store>/stacks/*.json`, S12), if any. */
export function stackPosition(root: string, branch: string): StackPosition | null {
  const dir = path.join(root, "stacks");
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return null;
  }
  for (const name of names.toSorted()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    } catch {
      continue;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.branches)) continue;
    const branches = parsed.branches.filter(isRecord);
    const index = branches.findIndex((entry) => entry.branch === branch);
    if (index < 0) continue;
    const entry = branches[index];
    return {
      name: str(parsed.name) ?? name.replace(/\.json$/u, ""),
      index: index + 1,
      size: branches.length,
      parent: str(entry.parent),
      pr: typeof entry.pr === "number" ? entry.pr : null,
    };
  }
  return null;
}

export type CheckFreshness = {
  name: string;
  /** The latest result that is evidence; `interrupted` only when no other run exists. */
  result: string | null;
  fresh: boolean;
  at: string;
  /** A later run of this check was interrupted by this signal (it is no evidence). */
  interruptedSince?: string;
};

type VerdictSummary = Omit<VerdictEntry, "verdict"> & { summary: string };

/** A next step a session recorded with `workit handoff --record --next`. */
export type RecordedNext = {
  id: string;
  at: string;
  text: string;
  note: string | null;
  session: string | null;
  /** Why the step may no longer apply (its branch landed or is gone), or null. */
  outdated: string | null;
};

export type HandoffBrief = {
  store: { root: string; shared: boolean; ledger: string };
  branch: string | null;
  head: string | null;
  subject: string | null;
  base: string | null;
  ahead: number | null;
  behind: number | null;
  dirty: { dirty: boolean; files: number; paths: string[] };
  pr: number | null;
  stack: StackPosition | null;
  verdict: {
    current: VerdictCheck["current"]["basis"];
    accepted: boolean;
    reasons: RejectReason[];
    verdicts: VerdictSummary[];
  };
  checks: CheckFreshness[];
  rulings: RowSummary[];
  /** `outdated` is set on a handoff row whose branch landed or is gone. */
  recent: Array<RowSummary & { outdated?: string }>;
  lastHandoff: { at: string; note: string | null; next: string } | null;
  /** The newest recorded step on this branch: the headline of the printed brief. */
  recordedNext: RecordedNext | null;
  /**
   * The newest recorded step of each other session on this branch, except the
   * headline and the reading session's own; newest first, at most MAX_OTHER_NEXTS.
   */
  otherNexts: RecordedNext[];
  /** How many such steps there are, listed or not. */
  otherNextCount: number;
  note: string | null;
  next: string;
  /** Was `next` given now with --next, or is it the computed `nextCommand`? */
  nextGiven: boolean;
  nextCommand: string;
  skippedRows: number;
};

const MAX_DIRTY_PATHS = 10;

const dirtyState = (cwd: string): HandoffBrief["dirty"] => {
  const run = gitRun(
    cwd,
    ["status", "--porcelain=v1", "-z", "--untracked-files=normal"],
    GIT_TIMEOUTS.worktree,
  );
  if (!run.ok) return { dirty: false, files: 0, paths: [] };
  const paths: string[] = [];
  const entries = run.stdout.split("\0");
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    // Renames and copies carry the source path as the next entry.
    if (entry[0] === "R" || entry[0] === "C") index += 1;
  }
  return {
    dirty: paths.length > 0,
    files: paths.length,
    paths: paths.slice(0, MAX_DIRTY_PATHS),
  };
};

const nextCommandFor = (
  brief: Omit<HandoffBrief, "nextCommand" | "next" | "nextGiven">,
): string => {
  const branchFlag = brief.branch ? ` --branch ${brief.branch}` : "";
  const verify = `workit ledger verdict verified${branchFlag} --how "<method and evidence>"  (from a session that did not author the branch, with WORKIT_SESSION_ID set)`;
  if (!brief.head) return "make the first commit on this branch, then: workit handoff";
  if (brief.dirty.dirty)
    return `commit or stash the ${brief.dirty.files} changed file(s), then: workit handoff`;
  const stale = brief.checks.find((check) => !check.fresh);
  if (stale) return `workit check ${stale.name}`;
  const { verdict } = brief;
  if (verdict.reasons.includes("failing_verdict"))
    return `fix what the failing verdict found, then get a new independent verdict: ${verify}`;
  if (!verdict.accepted) return verify;
  return brief.pr === null ? "workit pr create" : `workit pr status --pr ${brief.pr}`;
};

/**
 * The commands `nextCommandFor` prints, to tell a computed `next` from a given
 * one in rows written before `nextGiven`; newer rows never go through this.
 */
const COMPUTED_NEXT = [
  /^make the first commit on this branch, then: workit handoff$/u,
  /^commit or stash the \d+ changed file\(s\), then: workit handoff$/u,
  /^workit check \S+$/u,
  /^(?:fix what the failing verdict found, then get a new independent verdict: )?workit ledger verdict verified .*--how "<method and evidence>"/u,
  /^workit pr create$/u,
  /^workit pr status --pr \d+$/u,
];

/** Did somebody record this row's step, or did `--record` store the computed command? */
const stepGiven = (row: ReadRow): boolean => {
  const next = str(row.next)?.trim();
  if (row.type !== "handoff" || !next) return false;
  return typeof row.nextGiven === "boolean"
    ? row.nextGiven
    : !COMPUTED_NEXT.some((shape) => shape.test(next));
};

const MAX_OTHER_NEXTS = 4;

/** The newest recorded step of each session, newest first; rows with no session each count. */
const recordedSteps = (rows: readonly ReadRow[]): ReadRow[] => {
  const sessions = new Set<string>();
  return rows.toReversed().filter((row) => {
    if (!stepGiven(row)) return false;
    const { session } = row.actor;
    if (session === null) return true;
    if (sessions.has(session)) return false;
    sessions.add(session);
    return true;
  });
};

/**
 * Did a merge commit bring `tip` into `base`? A tip on the base's first-parent
 * line is not called merged: a branch with no commits of its own looks the
 * same as a fast-forwarded one.
 */
const mergedIntoBase = (cwd: string, tip: string, base: string): boolean => {
  if (!gitRun(cwd, ["merge-base", "--is-ancestor", tip, base]).ok) return false;
  const line = git(cwd, ["rev-list", "--first-parent", "--parents", base, `^${tip}`]);
  const oldest = line?.split("\n").at(-1)?.split(" ");
  return oldest !== undefined && oldest[1] !== tip;
};

/** What git says ended a branch: gone, or already in the base; null when neither. */
const branchEnded = (cwd: string, branch: string, base: string | null): string | null => {
  const tip = branchHead(cwd, branch);
  if (!tip) return `${branch} no longer exists`;
  const upstream = git(cwd, [
    "for-each-ref",
    "--format=%(upstream) %(upstream:track)",
    `refs/heads/${branch}`,
  ]);
  if (upstream?.endsWith(`/${branch} [gone]`)) return `${branch} was deleted on its remote`;
  return base && mergedIntoBase(cwd, tip, base)
    ? `every commit of ${branch} is already in ${base}`
    : null;
};

/** Why a handoff row's step may no longer apply; git is asked once per branch. */
const outdatedReasons = (cwd: string, rows: readonly ReadRow[], base: string | null) => {
  const ended = new Map<string, string | null>();
  return (row: ReadRow): string | null => {
    const { branch } = row;
    // With no recorded head the branch had no commit yet: nothing can have landed.
    if (!branch || !row.head) return null;
    const landed = rows.findLast(
      (other) =>
        other.seq > row.seq &&
        other.branch === branch &&
        other.observer === "workit_cli" &&
        (other.type === "pr.merged" || (other.type === "pr.status" && other.state === "merged")),
    );
    if (landed)
      return `PR ${landed.pr === undefined ? "" : `#${landed.pr} `}of ${branch} merged after it was recorded`;
    if (!ended.has(branch)) ended.set(branch, branchEnded(cwd, branch, base));
    return ended.get(branch) ?? null;
  };
};

/**
 * A compact resume brief for the checked-out branch: code state, dirty files,
 * stack position, verdict acceptance, check freshness, rulings, the newest
 * ledger rows, the steps sessions recorded, and one computed next command.
 */
export function buildHandoff(
  cwd: string,
  options: {
    last?: number;
    note?: string | null;
    next?: string | null;
    /** The reading session: its own earlier step is not one of the others. */
    session?: string | null;
  } = {},
): LedgerResult<HandoffBrief> {
  const store = storeRoot(cwd);
  if (!store.ok) return store;
  const read = readLedger(cwd);
  if (!read.ok) return read;
  const ledger = read.value;
  const branch = currentBranch(cwd);
  const head = headSha(cwd);
  const base = defaultBase(cwd);
  let ahead: number | null = null;
  let behind: number | null = null;
  if (base && head) {
    const counts = git(cwd, ["rev-list", "--left-right", "--count", `${base}...HEAD`]);
    const [left, right] = (counts ?? "").split(/\s+/u).map(Number);
    if (Number.isFinite(left) && Number.isFinite(right)) {
      behind = left;
      ahead = right;
    }
  }
  const mine = branch ? filterRows(ledger.rows, { branch }) : [];
  const stack = branch ? stackPosition(store.value.root, branch) : null;
  const pr =
    stack?.pr ??
    mine.findLast(
      (row) => row.pr !== undefined && PR_ROW_TYPES.has(row.type) && row.observer === "workit_cli",
    )?.pr ??
    null;
  const check = branch ? checkVerdicts(cwd, branch, ledger.rows) : null;
  const checkRows = mine.filter(
    (row) => row.type === "check" && row.observer === "workit_cli" && str(row.name),
  );
  // An interrupted run (its caller stopped it) is no result: the run before
  // it stands, marked with the signal of the later interruption.
  const latestChecks = new Map<string, { row: ReadRow; interrupted: string | null }>();
  for (const row of checkRows) {
    const name = str(row.name) as string;
    const prior = latestChecks.get(name);
    if (row.result !== "interrupted") latestChecks.set(name, { row, interrupted: null });
    else if (prior && prior.row.result !== "interrupted")
      latestChecks.set(name, { ...prior, interrupted: str(row.signal) ?? "a signal" });
    else latestChecks.set(name, { row, interrupted: null });
  }
  const tree = latestChecks.size ? (worktreeTree(cwd)?.key ?? null) : null;
  const checks: CheckFreshness[] = [...latestChecks.entries()].map(
    ([name, { row, interrupted }]) => ({
      name,
      result: str(row.result),
      fresh: tree !== null && row.tree === tree,
      at: row.at,
      ...(interrupted ? { interruptedSince: interrupted } : {}),
    }),
  );
  const lastHandoffRow = mine.findLast((row) => row.type === "handoff");
  const outdated = outdatedReasons(cwd, ledger.rows, base);
  const recordedNextOf = (row: ReadRow): RecordedNext => ({
    id: row.id,
    at: row.at,
    text: (str(row.next) ?? "").trim(),
    note: str(row.note),
    session: row.actor.session,
    outdated: outdated(row),
  });
  const givenNext = options.next?.trim() || null;
  const steps = recordedSteps(mine);
  // A step given now is the headline, so the newest recorded one is among the others.
  const others = (givenNext === null ? steps.slice(1) : steps).filter(
    (row) => row.actor.session === null || row.actor.session !== options.session,
  );
  const partial: Omit<HandoffBrief, "nextCommand" | "next" | "nextGiven"> = {
    store: {
      root: store.value.root,
      shared: store.value.shared,
      ledger: ledger.path,
    },
    branch,
    head,
    subject: head ? git(cwd, ["log", "-1", "--format=%s", head]) : null,
    base,
    ahead,
    behind,
    dirty: dirtyState(cwd),
    pr,
    stack,
    verdict: {
      current: check?.current.basis ?? "none",
      accepted: check?.accepted.accepted ?? false,
      reasons: check?.accepted.reasons ?? ["no_verdict"],
      verdicts: (check?.verdicts ?? []).map(({ verdict: row, ...rest }) => ({
        ...rest,
        summary: summarizeRow(row).summary,
      })),
    },
    checks,
    rulings: mine
      .filter((row) => row.type === "ruling" && !row.superseded)
      .slice(-5)
      .map(summarizeRow),
    recent: ledger.rows
      .filter((row) => !JUDGE_TRACES.has(row.type))
      .slice(-(options.last ?? 10))
      .map((row) => {
        const reason = row.type === "handoff" ? outdated(row) : null;
        return { ...summarizeRow(row), ...(reason ? { outdated: reason } : {}) };
      }),
    lastHandoff: lastHandoffRow
      ? {
          at: lastHandoffRow.at,
          note: str(lastHandoffRow.note),
          next: str(lastHandoffRow.next) ?? "",
        }
      : null,
    recordedNext: steps[0] ? recordedNextOf(steps[0]) : null,
    otherNexts: others.slice(0, MAX_OTHER_NEXTS).map(recordedNextOf),
    otherNextCount: others.length,
    note: options.note?.trim() || null,
    skippedRows: ledger.skipped,
  };
  const nextCommand = nextCommandFor(partial);
  return {
    ok: true,
    value: {
      ...partial,
      nextCommand,
      next: givenNext ?? nextCommand,
      nextGiven: givenNext !== null,
    },
  };
}
