// Owned session scratch and temp build folder cleanup (#1248).
//
// Lists every subfolder under Workit's state scratch root (`<state>/scratch/`)
// and, when inside a checkout, `<checkout>/.workit-scratch/`, reporting size,
// age, owner session, and whether a process uses it.
//
// Safety invariants:
// - Never follows symlinks or touches directories owned by another user.
// - Never deletes a folder holding a `KEEP` file (at any depth, skipping
//   `node_modules` and `.git`) or containing an unreadable directory.
// - Never deletes a folder a running process has as its working directory
//   (Linux `/proc`, plus this process's cwd everywhere) or a heavy lease holds.
// - Never deletes a folder whose owner session is active (or is the caller's
//   own session family) or whose managed worktree still exists on disk.
// - Unknown-owner folders are reported ONLY and NEVER deleted automatically.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SCRATCH_DIR,
  SCRATCH_OWNER_FILE,
  scratchRoot,
  writeScratchOwner,
} from "../fanout-worktree";
import { gitDirs } from "../git/facts";
import { cwdProbe, type ProcessCwd } from "./cleanup";
import { sliceFacts, type SliceFacts } from "./cleanup-new-work";
import {
  checkoutKey,
  leadOf,
  LIVE_SESSION_TTL_MS,
  liveProbe,
  type LiveMarker,
} from "./live-session";
import { leaseDir, parseLease, staleReason } from "./resources";
import { stateDir, worktreesDir } from "./workit-paths.mjs";

export { writeScratchOwner };

/** Default idle window after which an owned scratch folder without a live marker is considered idle/ended. */
const SCRATCH_IDLE_MS = LIVE_SESSION_TTL_MS;

/** Minimum total size of unknown-owner scratch folders before `--auto` mentions them to the user. */
export const SCRATCH_ATTENTION_BYTES = 100 * 1024 * 1024;

const KEEP_FILE = "KEEP";
const SAFE_SESSION_DIR = /^[A-Za-z0-9_.@+][A-Za-z0-9_.:@/+-]{0,127}$/u;

type ScratchOwnerMarker = {
  version: 1;
  session: string;
  lead?: string;
  host?: string;
  pid?: number | null;
  pidStart?: string | null;
  machine?: string;
  createdAt?: string;
  endedAt?: string;
  repo?: string;
};

export type ScratchOwnerState = "active" | "ended" | "unknown";

export type ScratchEntry = {
  path: string;
  scope: "state" | "checkout";
  bytes: number;
  ageMs: number;
  ownerSession: string | null;
  ownerState: ScratchOwnerState;
  /** True if a process has its cwd inside it; false if none; null when the OS cannot probe other processes. */
  inUse: boolean | null;
  processHold: string | null;
  hasKeep: boolean;
  action: "remove" | "keep";
  /** Only what is in it keeps it from an automatic cleanup. */
  isLeft?: true;
  reason: string;
};

export type ScratchSweep = {
  apply: boolean;
  entries: ScratchEntry[];
  removed: string[];
  /** With `automatic`: how many stayed only for what is in them, and their size. */
  left: number;
  leftBytes: number;
  reclaimedBytes: number;
  /** True on macOS/Windows where Workit cannot probe other processes' working directories via `/proc`. */
  processProbeLimited: boolean;
  notes: string[];
};

export type ScratchSweepOptions = {
  apply: boolean;
  /** Nobody asked for it (`gc --auto`): only empty folders go. */
  automatic?: boolean;
  env?: NodeJS.ProcessEnv;
  callerSession?: string | null;
  now?: number;
  /** Idle age threshold in ms (default: SCRATCH_IDLE_MS = 15 min). */
  idleMs?: number;
  /** Skip inspecting `<checkout>/.workit-scratch` (e.g. when workspace has `cleanup: keep`). */
  skipCheckout?: boolean;
  /** Override liveness check for tests. */
  alive?: (pid: number) => boolean;
  /** Override hostname for tests. */
  machine?: string;
};

const sessionSafe = (value: string): string => value.replace(/[^A-Za-z0-9_.:@/+-]/gu, "-");

const canonical = (target: string): string => {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
};

const foldPath = (target: string): string =>
  process.platform === "darwin" || process.platform === "win32" ? target.toLowerCase() : target;

const inside = (child: string, parent: string): boolean => {
  const rel = path.relative(foldPath(canonical(parent)), foldPath(canonical(child)));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

const isOwnedRealDir = (dir: string): boolean => {
  try {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    return uid === null || stat.uid === uid;
  } catch {
    return false;
  }
};

/** Ensure every path segment from `root` down to `target` is a real directory owned by this user. */
const safeDirUnder = (target: string, root: string): boolean => {
  const absRoot = path.resolve(root);
  const absTarget = path.resolve(target);
  const rel = path.relative(absRoot, absTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  for (let probe = absTarget; ; probe = path.dirname(probe)) {
    if (!isOwnedRealDir(probe)) return false;
    if (probe === absRoot) return true;
    if (path.dirname(probe) === probe) return false;
  }
};

/** Lenient reader for `.workit-owner.json` (coding standard D17). */
const readScratchOwner = (dir: string): ScratchOwnerMarker | null => {
  const file = path.join(dir, SCRATCH_OWNER_FILE);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || typeof raw.session !== "string" || !raw.session.trim())
      return null;
    return {
      version: 1,
      session: raw.session.trim(),
      ...(typeof raw.lead === "string" && raw.lead.trim() ? { lead: raw.lead.trim() } : {}),
      ...(typeof raw.host === "string" && raw.host.trim() ? { host: raw.host.trim() } : {}),
      ...(typeof raw.pid === "number" ? { pid: raw.pid } : {}),
      ...(typeof raw.pidStart === "string" ? { pidStart: raw.pidStart } : {}),
      ...(typeof raw.machine === "string" ? { machine: raw.machine } : {}),
      ...(typeof raw.repo === "string" && raw.repo ? { repo: raw.repo } : {}),
      ...(typeof raw.createdAt === "string" ? { createdAt: raw.createdAt } : {}),
      ...(typeof raw.endedAt === "string" && !Number.isNaN(Date.parse(raw.endedAt))
        ? { endedAt: raw.endedAt }
        : {}),
    };
  } catch {
    return null;
  }
};

const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

type LiveIndex = {
  /** All markers indexed by session id and lead id. */
  bySession: Map<string, LiveMarker[]>;
  /** Marker indexed by canonical checkout key. */
  byCheckout: Map<string, LiveMarker>;
};

const readLiveIndex = (state: string): LiveIndex => {
  const bySession = new Map<string, LiveMarker[]>();
  const byCheckout = new Map<string, LiveMarker>();
  const dir = path.join(state, "live-sessions");
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { bySession, byCheckout };
  }
  const add = (key: string, marker: LiveMarker) => {
    const list = bySession.get(key);
    if (list) list.push(marker);
    else bySession.set(key, [marker]);
  };
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const value = JSON.parse(
        fs.readFileSync(path.join(dir, name), "utf8"),
      ) as Partial<LiveMarker>;
      if (
        value?.version !== 1 ||
        typeof value.session !== "string" ||
        typeof value.host !== "string" ||
        typeof value.heartbeatAt !== "string" ||
        Number.isNaN(Date.parse(value.heartbeatAt))
      )
        continue;
      const marker: LiveMarker = {
        version: 1,
        session: value.session,
        leads: Array.isArray(value.leads)
          ? value.leads.filter((item) => typeof item === "string")
          : [],
        host: value.host,
        pid: typeof value.pid === "number" ? value.pid : null,
        pidStart: typeof value.pidStart === "string" ? value.pidStart : null,
        machine: typeof value.machine === "string" ? value.machine : "",
        checkout: typeof value.checkout === "string" ? value.checkout : "",
        heartbeatAt: value.heartbeatAt,
        ...(typeof value.endedAt === "string" && !Number.isNaN(Date.parse(value.endedAt))
          ? { endedAt: value.endedAt }
          : {}),
      };
      add(marker.session, marker);
      add(leadOf(marker.session), marker);
      for (const lead of marker.leads) add(lead, marker);
      if (marker.checkout) byCheckout.set(checkoutKey(marker.checkout), marker);
    } catch {
      // Unreadable marker ignored.
    }
  }
  return { bySession, byCheckout };
};

const markerIsLive = (
  marker: LiveMarker,
  now: number,
  alive: (pid: number) => boolean,
  machine: string,
): boolean => {
  if (marker.endedAt) return false;
  if (now - Date.parse(marker.heartbeatAt) > LIVE_SESSION_TTL_MS) return false;
  if (marker.machine !== machine || marker.pid === null) return true;
  if (!alive(marker.pid)) return false;
  if (marker.pidStart === null) return true;
  const start = liveProbe.start(marker.pid);
  return start === null || start === marker.pidStart;
};

const activeLeaseCwds = (env: NodeJS.ProcessEnv): { cwds: string[]; unreadable: boolean } => {
  const dir = leaseDir(env);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { cwds: [], unreadable: false };
    return { cwds: [], unreadable: true };
  }
  const cwds: string[] = [];
  for (const name of names) {
    if (!/^slot-\d+\.json$/u.test(name)) continue;
    try {
      const lease = parseLease(fs.readFileSync(path.join(dir, name), "utf8"));
      if (lease?.cwd && !staleReason(lease)) cwds.push(lease.cwd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { cwds, unreadable: true };
    }
  }
  return { cwds, unreadable: false };
};

type DirStats = {
  bytes: number;
  newestMtimeMs: number;
  hasKeep: boolean;
  unreadable: boolean;
};

/** Single-pass measurement of bytes, newest mtime, and KEEP presence (never follows symlinks). */
const measureDir = (dir: string): DirStats => {
  let bytes = 0;
  let newestMtimeMs = 0;
  let hasKeep = false;
  let unreadable = false;
  try {
    newestMtimeMs = fs.lstatSync(dir).mtimeMs;
  } catch {
    return { bytes: 0, newestMtimeMs: 0, hasKeep: false, unreadable: true };
  }
  const pending: { current: string; checkKeep: boolean }[] = [{ current: dir, checkKeep: true }];
  while (pending.length) {
    const item = pending.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(item.current, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") unreadable = true;
      continue;
    }
    for (const entry of entries) {
      if (item.checkKeep && entry.name === KEEP_FILE) hasKeep = true;
      const full = path.join(item.current, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(full);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") unreadable = true;
        continue;
      }
      if (stat.mtimeMs > newestMtimeMs) newestMtimeMs = stat.mtimeMs;
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        const skipKeep = entry.name === "node_modules" || entry.name === ".git";
        pending.push({ current: full, checkKeep: item.checkKeep && !skipKeep });
      } else {
        bytes += stat.size;
      }
    }
  }
  return { bytes, newestMtimeMs, hasKeep, unreadable };
};

/** A file or a link somebody put into `dir`, at any depth; what cannot be read counts as one. */
const hasContent = (dir: string, own: readonly string[] = []): boolean => {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .some((entry) =>
        entry.isDirectory() ? hasContent(path.join(dir, entry.name)) : !own.includes(entry.name),
      );
  } catch {
    return true;
  }
};

type CandidateDir = {
  path: string;
  root: string;
  scope: "state" | "checkout";
  /** Session name implied by `<state>/scratch/sessions/<name>`, if any. */
  impliedSession: string | null;
  /** Corresponding managed worktree path for `<state>/scratch/<repo>/<slice>`, if any. */
  worktreePath: string | null;
};

const safeChildren = (dir: string): fs.Dirent[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

const discoverCandidates = (
  cwd: string,
  env: NodeJS.ProcessEnv,
  skipCheckout: boolean,
): CandidateDir[] => {
  const out: CandidateDir[] = [];
  const root = scratchRoot(env);
  if (isOwnedRealDir(root)) {
    const wtRoot = worktreesDir(env);
    for (const top of safeChildren(root)) {
      if (top.name === ".trash" || !top.isDirectory() || top.isSymbolicLink()) continue;
      const topPath = path.join(root, top.name);
      if (!isOwnedRealDir(topPath)) continue;
      if (top.name === "sessions") {
        for (const sess of safeChildren(topPath)) {
          if (!sess.isDirectory() || sess.isSymbolicLink()) continue;
          const full = path.join(topPath, sess.name);
          if (!isOwnedRealDir(full)) continue;
          out.push({
            path: full,
            root,
            scope: "state",
            impliedSession: SAFE_SESSION_DIR.test(sess.name) ? sess.name : null,
            worktreePath: null,
          });
        }
        continue;
      }
      // If the top-level directory itself has a valid owner marker, treat it directly as a scratch folder.
      if (readScratchOwner(topPath) !== null) {
        out.push({
          path: topPath,
          root,
          scope: "state",
          impliedSession: null,
          worktreePath: null,
        });
        continue;
      }
      // Otherwise treat `<state>/scratch/<repo>/<slice>` subfolders.
      for (const child of safeChildren(topPath)) {
        if (child.name === ".trash" || !child.isDirectory() || child.isSymbolicLink()) continue;
        const full = path.join(topPath, child.name);
        if (!isOwnedRealDir(full)) continue;
        // Race attempts `<slice>+try<n>` map to `<slice>`'s worktree.
        const sliceName = child.name.replace(/\+try\d+$/u, "");
        out.push({
          path: full,
          root,
          scope: "state",
          impliedSession: null,
          worktreePath: path.join(wtRoot, top.name, sliceName),
        });
      }
    }
  }
  if (!skipCheckout) {
    const top = gitDirs(cwd)?.top;
    if (top) {
      const checkoutScratch = path.join(top, SCRATCH_DIR);
      if (isOwnedRealDir(checkoutScratch)) {
        for (const child of safeChildren(checkoutScratch)) {
          if (!child.isDirectory() || child.isSymbolicLink()) continue;
          const full = path.join(checkoutScratch, child.name);
          if (!isOwnedRealDir(full)) continue;
          out.push({
            path: full,
            root: checkoutScratch,
            scope: "checkout",
            impliedSession: null,
            worktreePath: null,
          });
        }
      }
    }
  }
  return out.toSorted((a, b) => a.path.localeCompare(b.path));
};

const sameSessionFamily = (a: string, b: string): boolean => {
  const safeA = sessionSafe(a.trim());
  const safeB = sessionSafe(b.trim());
  if (!safeA || !safeB) return false;
  return safeA === safeB || leadOf(safeA) === leadOf(safeB);
};

const markerPidVerifiedDead = (
  marker: { pid?: number | null; pidStart?: string | null; machine?: string },
  alive: (pid: number) => boolean,
  machine: string,
): boolean => {
  if (typeof marker.pid !== "number") return false;
  if (marker.machine && marker.machine !== machine) return false;
  if (!alive(marker.pid)) return true;
  if (marker.pidStart == null) return false;
  const current = liveProbe.start(marker.pid);
  return current !== null && current !== marker.pidStart;
};

const judgeOwner = (
  candidate: CandidateDir,
  ageMs: number,
  newestMtimeMs: number,
  live: LiveIndex,
  options: {
    callerSession: string | null;
    now: number;
    idleMs: number;
    alive: (pid: number) => boolean;
    machine: string;
  },
): { ownerSession: string | null; ownerState: ScratchOwnerState; detail: string } => {
  const marker = readScratchOwner(candidate.path);
  let ownerSession: string | null = marker?.session ?? candidate.impliedSession;
  if (!ownerSession && candidate.worktreePath) {
    const wtMarker = live.byCheckout.get(checkoutKey(candidate.worktreePath));
    if (wtMarker) ownerSession = wtMarker.session;
  }
  if (!ownerSession)
    return {
      ownerSession: null,
      ownerState: "unknown",
      detail: "unknown owner (reported only; never deleted automatically)",
    };

  if (options.callerSession && sameSessionFamily(ownerSession, options.callerSession))
    return {
      ownerSession,
      ownerState: "active",
      detail: `owner session ${ownerSession} is this session`,
    };

  const liveMarkers = [
    ...(live.bySession.get(ownerSession) ?? []),
    ...(live.bySession.get(leadOf(ownerSession)) ?? []),
  ];
  if (liveMarkers.length > 0) {
    const anyLive = liveMarkers.some((m) =>
      markerIsLive(m, options.now, options.alive, options.machine),
    );
    if (anyLive)
      return {
        ownerSession,
        ownerState: "active",
        detail: `owner session ${ownerSession} is active`,
      };
    // `Stop` and OpenCode turn completion set `endedAt` after a single turn while
    // the session (or a background helper) may still continue using its scratch.
    // Require either a verified dead host pid with no later writes, OR both the
    // scratch folder and every `endedAt` timestamp to be past `idleMs` (#1248).
    const allDeadAndQuiet =
      liveMarkers.every((m) => markerPidVerifiedDead(m, options.alive, options.machine)) &&
      liveMarkers.every((m) => {
        const at = Date.parse(m.endedAt ?? m.heartbeatAt);
        return Number.isFinite(at) && newestMtimeMs <= at;
      });
    const allEndedPastIdle =
      ageMs >= options.idleMs &&
      liveMarkers.every((m) => !m.endedAt || options.now - Date.parse(m.endedAt) >= options.idleMs);
    if (allDeadAndQuiet || allEndedPastIdle)
      return { ownerSession, ownerState: "ended", detail: `owner session ${ownerSession} ended` };
    return {
      ownerSession,
      ownerState: "active",
      detail: `owner session ${ownerSession} recently stopped/active`,
    };
  }

  if (marker?.endedAt) {
    const endedMs = Date.parse(marker.endedAt);
    const deadAndQuiet =
      markerPidVerifiedDead(marker, options.alive, options.machine) &&
      Number.isFinite(endedMs) &&
      newestMtimeMs <= endedMs;
    if (deadAndQuiet || (ageMs >= options.idleMs && options.now - endedMs >= options.idleMs))
      return { ownerSession, ownerState: "ended", detail: `owner session ${ownerSession} ended` };
    return {
      ownerSession,
      ownerState: "active",
      detail: `owner session ${ownerSession} recently stopped/active`,
    };
  }

  if (
    marker &&
    typeof marker.pid === "number" &&
    (!marker.machine || marker.machine === options.machine)
  ) {
    if (markerPidVerifiedDead(marker, options.alive, options.machine))
      return {
        ownerSession,
        ownerState: "ended",
        detail: `owner session ${ownerSession} process exited`,
      };
    if (ageMs < options.idleMs)
      return {
        ownerSession,
        ownerState: "active",
        detail: `owner session ${ownerSession} is active`,
      };
    return {
      ownerSession,
      ownerState: "ended",
      detail: `owner session ${ownerSession} idle`,
    };
  }

  if (ageMs < options.idleMs)
    return {
      ownerSession,
      ownerState: "active",
      detail: `owner session ${ownerSession} recently active`,
    };
  return {
    ownerSession,
    ownerState: "ended",
    detail: `owner session ${ownerSession} idle/ended`,
  };
};

const processHoldFrom = (
  dir: string,
  procs: ProcessCwd[] | null,
  ownCwd: string,
): { inUse: boolean | null; hold: string | null } => {
  const own = { pid: process.pid, name: "workit", cwd: ownCwd };
  const list = procs ?? [own];
  const held = list.filter((proc) => inside(proc.cwd, dir));
  if (held.length > 0) {
    return {
      inUse: true,
      hold: `a process runs in it (${held[0].name}, pid ${held[0].pid}${held.length > 1 ? `, and ${held.length - 1} more` : ""})`,
    };
  }
  return { inUse: procs === null ? null : false, hold: null };
};

/**
 * List (and with `apply`, safely remove) scratch subfolders whose owner
 * session has ended or gone idle. Unknown-owner folders, active-owner folders,
 * in-use folders, and `KEEP`-marked folders are always preserved.
 */
export function sweepScratch(cwd: string, options: ScratchSweepOptions): ScratchSweep {
  const env = options.env ?? process.env;
  const idleMs = options.idleMs ?? SCRATCH_IDLE_MS;
  const alive = options.alive ?? processAlive;
  const machine = options.machine ?? os.hostname();
  const callerSession = options.callerSession ?? null;

  type EvalSnapshot = {
    procs: ProcessCwd[] | null;
    live: LiveIndex;
    leases: { cwds: string[]; unreadable: boolean };
    now: number;
  };
  const takeSnapshot = (): EvalSnapshot => ({
    procs: cwdProbe.list(),
    live: readLiveIndex(stateDir(env)),
    leases: activeLeaseCwds(env),
    now: options.now ?? Date.now(),
  });
  const initialSnapshot = takeSnapshot();
  const processProbeLimited = initialSnapshot.procs === null;
  const ownCwd = process.cwd();
  const candidates = discoverCandidates(cwd, env, options.skipCheckout ?? false);

  const out: ScratchSweep = {
    apply: options.apply,
    entries: [],
    removed: [],
    left: 0,
    leftBytes: 0,
    reclaimedBytes: 0,
    processProbeLimited,
    notes: [],
  };
  if (processProbeLimited)
    out.notes.push(
      `process-cwd probe unavailable on ${process.platform}; relies on live-session markers, heavy leases, KEEP files and idle age`,
    );

  // One read of the plans for each repository that has scratch dirs here.
  const repos = new Map<string, SliceFacts>();
  const factsOf = (repo: string): SliceFacts => {
    const facts = repos.get(repo) ?? sliceFacts(repo);
    repos.set(repo, facts);
    return facts;
  };
  const evaluate = (candidate: CandidateDir, snap: EvalSnapshot): ScratchEntry => {
    const stats = measureDir(candidate.path);
    const ageMs = stats.newestMtimeMs > 0 ? Math.max(0, snap.now - stats.newestMtimeMs) : 0;
    const proc = processHoldFrom(candidate.path, snap.procs, ownCwd);
    const owner = judgeOwner(candidate, ageMs, stats.newestMtimeMs, snap.live, {
      callerSession,
      now: snap.now,
      idleMs,
      alive,
      machine,
    });
    const base = {
      path: candidate.path,
      scope: candidate.scope,
      bytes: stats.bytes,
      ageMs,
      ownerSession: owner.ownerSession,
      ownerState: owner.ownerState,
      inUse: proc.inUse,
      processHold: proc.hold,
      hasKeep: stats.hasKeep || stats.unreadable,
    };
    if (stats.unreadable)
      return { ...base, action: "keep", reason: "cannot read a file or directory inside it" };
    if (stats.hasKeep) return { ...base, action: "keep", reason: `holds a ${KEEP_FILE} file` };
    if (proc.hold) return { ...base, action: "keep", reason: proc.hold };
    if (snap.leases.unreadable)
      return { ...base, action: "keep", reason: "heavy leases cannot be read" };
    if (snap.leases.cwds.some((leaseCwd) => inside(leaseCwd, candidate.path)))
      return { ...base, action: "keep", reason: "a heavy lease holder runs in it" };
    if (candidate.worktreePath && fs.existsSync(candidate.worktreePath))
      return {
        ...base,
        action: "keep",
        reason: "worktree still exists (managed by gc --worktrees)",
      };
    if (owner.ownerState !== "ended") return { ...base, action: "keep", reason: owner.detail };
    // Its worktree is gone, but the notes in it are the slice's until that landed.
    const open =
      candidate.worktreePath &&
      factsOf(readScratchOwner(candidate.path)?.repo ?? cwd).hold({
        branch: null,
        worktree: candidate.worktreePath,
        isGone: true,
      });
    if (open) return { ...base, action: "keep", reason: open };
    if (options.automatic && hasContent(candidate.path, [SCRATCH_OWNER_FILE]))
      return {
        ...base,
        action: "keep",
        isLeft: true,
        reason: `${owner.detail}, but it holds files; workit gc --scratch --apply removes it`,
      };
    return { ...base, action: "remove", reason: owner.detail };
  };

  for (const candidate of candidates) {
    const entry = evaluate(candidate, initialSnapshot);
    if (!options.apply || entry.action !== "remove") {
      out.entries.push(entry);
      if (entry.action === "remove") out.reclaimedBytes += entry.bytes;
      continue;
    }
    // Re-check right before deletion with fresh process, live-session, and lease snapshots to prevent TOCTOU races.
    if (!safeDirUnder(candidate.path, candidate.root)) {
      out.entries.push({
        ...entry,
        action: "keep",
        reason: "path is no longer a safe scratch dir",
      });
      continue;
    }
    const freshCheck = evaluate(candidate, takeSnapshot());
    if (freshCheck.action !== "remove") {
      out.entries.push(freshCheck);
      continue;
    }
    try {
      fs.rmSync(candidate.path, { recursive: true, force: true });
      out.entries.push(freshCheck);
      out.removed.push(candidate.path);
      out.reclaimedBytes += freshCheck.bytes;
      // Tidy empty repo or sessions parent dir under `<state>/scratch`, never the root itself.
      const parent = path.dirname(path.resolve(candidate.path));
      if (
        candidate.scope === "state" &&
        parent !== path.resolve(candidate.root) &&
        safeDirUnder(parent, candidate.root)
      ) {
        try {
          if (fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
        } catch {
          // Non-empty or raced: leave it.
        }
      }
    } catch (error) {
      out.entries.push({
        ...freshCheck,
        action: "keep",
        reason: `could not remove: ${(error as Error).message}`,
      });
    }
  }
  for (const entry of out.entries)
    if (entry.isLeft) {
      out.left += 1;
      out.leftBytes += entry.bytes;
    }
  return out;
}
