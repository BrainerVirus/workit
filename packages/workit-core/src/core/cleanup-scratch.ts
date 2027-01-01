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
// - Nothing with a file in it is deleted here. It is packed (old-notes.ts) once
//   its work is over and nobody used it for 7 days; an unknown owner's too.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scratchRoot, writeScratchOwner } from "../fanout-worktree";
import { mainCheckout, worktreeRoot } from "../fanout";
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
import {
  DAY_MS,
  dropWaiting,
  oldNotesRoot,
  readOldNotes,
  waitingFolders,
  type Origin,
} from "./old-notes-store";
import { leaseDir, parseLease, staleReason } from "./resources";
import { SCRATCH_DIR, SCRATCH_MARK, SCRATCH_OWNER_FILE } from "./scratch-names";
import { stateDir, worktreesDir } from "./workit-paths.mjs";
import { lastActiveAt } from "./session-activity";
import { hostFamily, workspaceCleanup } from "./workspaces";

export { writeScratchOwner };

/** Default idle window after which an owned scratch folder without a live marker is considered idle/ended. */
const SCRATCH_IDLE_MS = LIVE_SESSION_TTL_MS;

/** A folder that nobody used for this long is packed. */
export const PACK_AFTER_MS = 7 * DAY_MS;
/** Reading puts that off until this long after the last write: one search over the disk reads every folder. */
const READS_COUNT_MS = 30 * DAY_MS;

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
  /** Since a file in it was last written, or read in the first 30 days after that. */
  unusedMs: number;
  ownerSession: string | null;
  ownerState: ScratchOwnerState;
  /** True if a process has its cwd inside it; false if none; null when the OS cannot probe other processes. */
  inUse: boolean | null;
  processHold: string | null;
  hasKeep: boolean;
  /** `remove`: it is empty. `pack`: old-notes.ts takes it. */
  action: "remove" | "pack" | "keep";
  reason: string;
};

export type ScratchSweep = {
  apply: boolean;
  entries: ScratchEntry[];
  removed: string[];
  /** The folders to pack. */
  toPack: string[];
  reclaimedBytes: number;
  /** True on macOS/Windows where Workit cannot probe other processes' working directories via `/proc`. */
  processProbeLimited: boolean;
  notes: string[];
};

export type ScratchSweepOptions = {
  apply: boolean;
  /** Nobody asked for it (`gc --auto`): a checkout's own folders stay. */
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
export const readScratchOwner = (dir: string): ScratchOwnerMarker | null => {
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
  /** The newest time a file was written or read, Workit's own marks left out: it reads them itself. */
  newestUseMs: number;
  hasKeep: boolean;
  unreadable: boolean;
};

/** Workit's own marks at the top of a scratch folder: no use of it, and no content. */
const OWN_FILES = [SCRATCH_OWNER_FILE, SCRATCH_MARK];

/** Single-pass measurement of bytes, newest mtime, and KEEP presence (never follows symlinks). */
const measureDir = (dir: string): DirStats => {
  let bytes = 0;
  let newestMtimeMs = 0;
  let newestUseMs = 0;
  let hasKeep = false;
  let unreadable = false;
  try {
    newestMtimeMs = fs.lstatSync(dir).mtimeMs;
  } catch {
    return { bytes: 0, newestMtimeMs: 0, newestUseMs: 0, hasKeep: false, unreadable: true };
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
      // This very look reads the directories.
      if (stat.isFile() && !(item.current === dir && OWN_FILES.includes(entry.name)))
        newestUseMs = Math.max(newestUseMs, stat.atimeMs);
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        const skipKeep = entry.name === "node_modules" || entry.name === ".git";
        pending.push({ current: full, checkKeep: item.checkKeep && !skipKeep });
      } else {
        bytes += stat.size;
      }
    }
  }
  return {
    bytes,
    newestMtimeMs,
    newestUseMs: Math.max(newestUseMs, newestMtimeMs),
    hasKeep,
    unreadable,
  };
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

export type ScratchDir = {
  path: string;
  root: string;
  scope: "state" | "checkout";
  /** `<repo>/<slice>`, as its packed file is called. */
  name: string;
  /** Of a folder that a trash entry or a released slice handed over. */
  origin: Origin | null;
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

/** The main checkout that the linked worktree `worktree` belongs to, or null. */
export const mainRepoOfWorktree = (worktree: string): string | null => {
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

/**
 * A folder somebody made right under the scratch root, with files of its own:
 * one folder of notes, not a repository's. Any sign of a slice says otherwise.
 */
const isLooseFolder = (dir: string, worktrees: string): boolean => {
  const children = safeChildren(dir);
  return (
    children.some((child) => child.isFile()) &&
    !fs.existsSync(worktrees) &&
    !children.some(
      (child) =>
        child.name === ".trash" ||
        (child.isDirectory() && readScratchOwner(path.join(dir, child.name)) !== null),
    )
  );
};

const discoverCandidates = (
  cwd: string,
  env: NodeJS.ProcessEnv,
  skipCheckout: boolean,
): ScratchDir[] => {
  const out: ScratchDir[] = [];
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
            name: `sessions/${sess.name}`,
            origin: null,
            impliedSession: SAFE_SESSION_DIR.test(sess.name) ? sess.name : null,
            worktreePath: null,
          });
        }
        continue;
      }
      // If the top-level directory itself has a valid owner marker, treat it directly as a scratch folder.
      if (
        readScratchOwner(topPath) !== null ||
        isLooseFolder(topPath, path.join(wtRoot, top.name))
      ) {
        out.push({
          path: topPath,
          root,
          scope: "state",
          name: top.name,
          origin: null,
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
          name: `${top.name}/${child.name}`,
          origin: null,
          impliedSession: null,
          worktreePath: path.join(wtRoot, top.name, sliceName),
        });
      }
    }
  }
  for (const waiting of waitingFolders(env))
    if (isOwnedRealDir(waiting.path))
      out.push({
        path: waiting.path,
        root: oldNotesRoot(env),
        scope: "state",
        name: `${waiting.repoDir}/${path.basename(waiting.path)}`,
        origin: waiting.origin,
        impliedSession: null,
        worktreePath: null,
      });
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
            name: `${path.basename(worktreeRoot(top, env))}/${child.name}`,
            origin: null,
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

/** The process that `marker` names runs on this machine; one that only may be another by now counts as well. */
const stillRuns = (
  marker: { pid?: number | null; pidStart?: string | null; machine?: string },
  { alive, machine }: { alive: (pid: number) => boolean; machine: string },
): boolean =>
  typeof marker.pid === "number" &&
  (!marker.machine || marker.machine === machine) &&
  !markerPidVerifiedDead(marker, alive, machine);

/** Without work for this long a session that shares its process counts as over. */
const SHARED_SESSION_MS = 14 * DAY_MS;

/** The host of a session whose process runs others as well, so that it proves nothing for this one; else null. */
const sharedHost = (
  session: string,
  marker: ScratchOwnerMarker | null,
  liveMarkers: readonly LiveMarker[],
  live: LiveIndex,
): string | null => {
  const host = marker?.host ?? liveMarkers[0]?.host ?? (session.startsWith("ses_") && "opencode");
  if (!host) return null;
  const family = hostFamily(host);
  if (family === "opencode") return host;
  // One at a time there: another session of that process is the one before a /clear.
  if (family === "claude_code") return null;
  const isShared = liveMarkers.some(
    (one) =>
      one.pid !== null &&
      [...live.byCheckout.values()].some(
        (other) =>
          other.pid === one.pid &&
          other.pidStart === one.pidStart &&
          other.machine === one.machine &&
          !sameSessionFamily(other.session, session),
      ),
  );
  return isShared ? host : null;
};

const judgeOwner = (
  candidate: ScratchDir,
  ageMs: number,
  newestMtimeMs: number,
  live: LiveIndex,
  options: {
    callerSession: string | null;
    now: number;
    idleMs: number;
    alive: (pid: number) => boolean;
    machine: string;
    env: NodeJS.ProcessEnv;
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
      detail: "unknown owner",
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
  const shared = sharedHost(ownerSession, marker, liveMarkers, live);
  if (shared) {
    const last = lastActiveAt(options.env, ownerSession, shared, liveMarkers);
    const days = last === null ? null : Math.floor((options.now - last) / DAY_MS);
    if (last !== null && options.now - last >= SHARED_SESSION_MS)
      return {
        ownerSession,
        ownerState: "ended",
        detail: `owner session ${ownerSession} did nothing for ${days} days`,
      };
    return {
      ownerSession,
      ownerState: "active",
      detail:
        days === null
          ? `nothing says when owner session ${ownerSession} was last at work`
          : `owner session ${ownerSession} was at work in the last 14 days`,
    };
  }
  // However idle: a session may stay open for weeks.
  if ([...liveMarkers, ...(marker ? [marker] : [])].some((one) => stillRuns(one, options)))
    return {
      ownerSession,
      ownerState: "active",
      detail: `the process of owner session ${ownerSession} still runs`,
    };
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

type Snapshot = {
  procs: ProcessCwd[] | null;
  live: LiveIndex;
  leases: { cwds: string[]; unreadable: boolean };
  now: number;
};

/** Repositories by the name of their dir under `<state>/worktrees` and `<state>/scratch`. */
const repoFinder = (cwd: string, env: NodeJS.ProcessEnv) => {
  const known = new Map<string, string | null>();
  const trees = worktreesDir(env);
  const find = (name: string): string | null => {
    if (gitDirs(cwd) && path.basename(worktreeRoot(cwd, env)) === name) return mainCheckout(cwd);
    for (const dir of [path.join(trees, name), path.join(trees, name, ".trash")])
      for (const child of safeChildren(dir)) {
        const main = child.isDirectory() && mainRepoOfWorktree(path.join(dir, child.name));
        if (main) return main;
      }
    return null;
  };
  return (name: string): string | null => {
    const found = known.get(name) ?? find(name);
    known.set(name, found);
    return found;
  };
};

/** Finds the scratch folders, and says of each whether it is empty, to pack, or to keep and why. */
export const scratchJudge = (cwd: string, options: Omit<ScratchSweepOptions, "apply">) => {
  const env = options.env ?? process.env;
  const idleMs = options.idleMs ?? SCRATCH_IDLE_MS;
  const snapshot = (): Snapshot => ({
    procs: cwdProbe.list(),
    live: readLiveIndex(stateDir(env)),
    leases: activeLeaseCwds(env),
    now: options.now ?? Date.now(),
  });
  // One read of the plans for each repository that has scratch dirs here.
  const facts = new Map<string, SliceFacts>();
  const factsOf = (repo: string): SliceFacts => {
    const known = facts.get(repo) ?? sliceFacts(repo);
    facts.set(repo, known);
    return known;
  };
  const repoNamed = repoFinder(cwd, env);
  const repoOf = (dir: ScratchDir): string | null =>
    dir.origin?.repo ?? readScratchOwner(dir.path)?.repo ?? repoNamed(dir.name.split("/")[0]);
  // A packed file has all of these: a cleanup was cut short while it took them away.
  const clearing = new Set(
    readOldNotes(env).notes.flatMap(({ clearing: is, from }) => (is ? [from] : [])),
  );

  const judge = (
    dir: ScratchDir,
    snap: Snapshot = snapshot(),
    /** Its use does not count: packing it reads every file. */
    isPacked = false,
  ): ScratchEntry => {
    const stats = measureDir(dir.path);
    const ageMs = stats.newestMtimeMs > 0 ? Math.max(0, snap.now - stats.newestMtimeMs) : 0;
    const proc = processHoldFrom(dir.path, snap.procs, process.cwd());
    const owner = dir.origin
      ? { ownerSession: null, ownerState: "ended" as const, detail: "its slice has ended" }
      : judgeOwner(dir, ageMs, stats.newestMtimeMs, snap.live, {
          callerSession: options.callerSession ?? null,
          now: snap.now,
          idleMs,
          alive: options.alive ?? processAlive,
          machine: options.machine ?? os.hostname(),
          env,
        });
    const unusedMs = ageMs >= READS_COUNT_MS ? ageMs : Math.max(0, snap.now - stats.newestUseMs);
    const as = (action: ScratchEntry["action"], reason: string): ScratchEntry => ({
      path: dir.path,
      scope: dir.scope,
      bytes: stats.bytes,
      ageMs,
      unusedMs,
      ownerSession: owner.ownerSession,
      ownerState: owner.ownerState,
      inUse: proc.inUse,
      processHold: proc.hold,
      hasKeep: stats.hasKeep || stats.unreadable,
      action,
      reason,
    });
    if (stats.unreadable) return as("keep", "cannot read a file or directory inside it");
    if (stats.hasKeep) return as("keep", `holds a ${KEEP_FILE} file`);
    if (proc.hold) return as("keep", proc.hold);
    if (snap.leases.unreadable) return as("keep", "heavy leases cannot be read");
    if (snap.leases.cwds.some((leaseCwd) => inside(leaseCwd, dir.path)))
      return as("keep", "a heavy lease holder runs in it");
    if (dir.worktreePath && fs.existsSync(dir.worktreePath))
      return as("keep", "worktree still exists (managed by gc --worktrees)");
    if (owner.ownerState === "active") return as("keep", owner.detail);
    // Its worktree is gone, but the notes in it are the slice's until that landed.
    const open =
      dir.worktreePath &&
      factsOf(repoOf(dir) ?? cwd).hold({ branch: null, worktree: dir.worktreePath, isGone: true });
    if (open) return as("keep", open);
    const isKnown = owner.ownerState === "ended";
    const repo = options.automatic ? repoOf(dir) : null;
    if (repo && fs.existsSync(repo) && workspaceCleanup(repo).mode === "keep")
      return as("keep", "kept: workspace cleanup keep");
    const isClearing = clearing.has(dir.origin?.from ?? dir.path);
    if (!hasContent(dir.path, OWN_FILES) && !isClearing)
      return as(isKnown ? "remove" : "keep", owner.detail);
    if (dir.scope === "checkout") {
      if (!isKnown) return as("keep", `${owner.detail}, in a checkout`);
      if (options.automatic)
        return as("keep", `${owner.detail}, in a checkout; workit gc --scratch --apply packs it`);
    }
    if (!isPacked && !isClearing && unusedMs < PACK_AFTER_MS)
      return as("keep", `${owner.detail}; used in the last 7 days, and packed after that`);
    return as("pack", owner.detail);
  };
  return {
    dirs: discoverCandidates(cwd, env, options.skipCheckout ?? false),
    snapshot,
    judge,
    repoOf,
    factsOf,
  };
};
export type ScratchJudge = ReturnType<typeof scratchJudge>;

/** Remove a folder that holds nothing: its owner file goes last, so one that stays in part is still known. */
const removeEmpty = (dir: string): void => {
  const dropDirs = (at: string) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true }))
      if (entry.isDirectory()) {
        dropDirs(path.join(at, entry.name));
        fs.rmdirSync(path.join(at, entry.name));
      }
  };
  dropDirs(dir);
  for (const file of OWN_FILES.toReversed()) fs.rmSync(path.join(dir, file), { force: true });
  fs.rmdirSync(dir);
};

/** Remove the empty repo or sessions dir that `dir` was in, never the scratch root itself. */
export const tidyScratchParent = (dir: ScratchDir): void => {
  const parent = path.dirname(path.resolve(dir.path));
  if (dir.origin) dropWaiting(dir.path);
  else if (
    dir.scope === "state" &&
    parent !== path.resolve(dir.root) &&
    safeDirUnder(parent, dir.root)
  )
    try {
      fs.rmdirSync(parent);
    } catch {
      // Another folder is in it.
    }
};

/** `dir` is still a real directory of this user, reached through no link. */
export const isSafeScratch = (dir: ScratchDir): boolean => safeDirUnder(dir.path, dir.root);

/**
 * List the scratch folders and, with `apply`, remove the empty ones whose
 * session ended. Those to pack are only named: that takes longer (old-notes.ts).
 */
export function sweepScratch(cwd: string, options: ScratchSweepOptions): ScratchSweep {
  const { dirs, judge, snapshot } = scratchJudge(cwd, options);
  const first = snapshot();
  const out: ScratchSweep = {
    apply: options.apply,
    entries: [],
    removed: [],
    toPack: [],
    reclaimedBytes: 0,
    processProbeLimited: first.procs === null,
    notes: [],
  };
  if (out.processProbeLimited)
    out.notes.push(
      `process-cwd probe unavailable on ${process.platform}; relies on live-session markers, heavy leases, KEEP files and idle age`,
    );
  for (const dir of dirs) {
    const entry = judge(dir, first);
    if (!options.apply || entry.action !== "remove") {
      out.entries.push(entry);
      continue;
    }
    // Look again right before: a process or a file may have come meanwhile.
    const fresh: ScratchEntry = isSafeScratch(dir)
      ? judge(dir)
      : { ...entry, action: "keep", reason: "path is no longer a safe scratch dir" };
    out.entries.push(fresh);
    if (fresh.action !== "remove") continue;
    try {
      removeEmpty(dir.path);
      out.removed.push(dir.path);
      tidyScratchParent(dir);
    } catch (error) {
      fresh.action = "keep";
      fresh.reason = `could not remove: ${(error as Error).message}`;
    }
  }
  for (const entry of out.entries) {
    if (entry.action === "pack") out.toPack.push(entry.path);
    if (entry.action === "remove") out.reclaimedBytes += entry.bytes;
  }
  out.entries.sort((a, b) => b.bytes - a.bytes);
  return out;
}
