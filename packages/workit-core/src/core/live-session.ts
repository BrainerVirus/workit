// Live-session markers (#274): which agent session last wrote in a checkout,
// so another session that writes there is told, once, that a live agent works
// in it. One marker per checkout (a worktree's top level: worktrees of one
// repository are distinct checkouts) in the per-user state dir, so nothing is
// written into a repository Workit does not manage:
// `<state>/live-sessions/<hash of the checkout>.json`, holding the owner's
// session, lead, host, process id, machine and heartbeat. The hooks each host
// already runs write it on every allowed edit or mutating command.
//
// A marker is live while its heartbeat is younger than LIVE_SESSION_TTL_MS
// and, on the same machine, its process still runs. The owning session, its
// subagents (`<lead>:<agent>`, `<lead>-w-<slice>`, a parent session) and any
// session in the same host process are never told. Every state error reads
// as "no marker".
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveStore } from "../store/paths";
import { resolveStateDir } from "./logger";
import { existingOf, lookup } from "./lookups";
import { leadOf } from "./procs-stamp";
import { processStartOf } from "./store-lock";

export const LIVE_SESSION_TTL_MS = 15 * 60_000;
/** Rewrite a live marker of one's own at most this often. */
const HEARTBEAT_EVERY_MS = 30_000;

export type LiveOwner = {
  host: string;
  session: string;
  /** Lead ids this session counts as (its own lead, its parent's). */
  leads: string[];
  /**
   * The host process (null when it cannot be told), read lazily: off Linux
   * it costs `ps` calls, so only a write or a foreign marker asks for it.
   */
  pid: () => number | null;
};

export type LiveMarker = {
  version: 1;
  session: string;
  leads: string[];
  host: string;
  pid: number | null;
  /** The pid's start time, so a reused pid does not keep the marker alive. */
  pidStart: string | null;
  machine: string;
  checkout: string;
  heartbeatAt: string;
  /** Set when the host reported the session stopped, idle or deleted (#1169). */
  endedAt?: string;
  /** The other sessions already told that this one works here. */
  told?: string[];
};

export type LiveDeps = {
  now?: Date;
  alive?: (pid: number) => boolean;
  machine?: string;
  ttlMs?: number;
};

/**
 * What reads the process table; tests swap it to count `ps` calls or to act
 * as another platform.
 */
export const liveProbe = {
  platform: process.platform as string,
  run: (args: string[]): string =>
    spawnSync("ps", args, { encoding: "utf8", timeout: 2_000 }).stdout ?? "",
  start: (pid: number): string | null => processStartOf(pid),
};

export { leadOf };

const familyOf = (host: string): string => host.replace(/_(?:cli|desktop)$/u, "");

const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Parent pid and command line of `pid`: /proc on Linux, `ps` on other POSIX systems. */
const processInfo = (pid: number): { ppid: number; command: string } | null => {
  try {
    if (liveProbe.platform === "linux") {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const command = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
      return Number.isInteger(ppid) ? { ppid, command: command.trim() } : null;
    }
    if (liveProbe.platform === "win32") return null;
    const match = /^\s*(\d+)\s+(.*)$/su.exec(
      liveProbe.run(["-o", "ppid=,command=", "-p", String(pid)]),
    );
    return match ? { ppid: Number(match[1]), command: match[2].trim() } : null;
  } catch {
    return null;
  }
};

/** A process that only launches the hook and exits with it: a shell, npx, the hook launcher before the compiled program. */
const WRAPPER =
  /^(?:\S*\/)?(?:sh|bash|dash|zsh|ash|ksh|fish|env|timeout|npx|npm|bunx|cmd\.exe|pwsh|powershell)(?:\s|$)|npx-cli\.js|[\\/]workit-hook\.m?js(?:\s|$)/u;

const PIDS = new Map<string, number | null>();

/**
 * The long-lived host process behind this hook: the plugin's own process for
 * an in-process host (OpenCode); for a hook process (Claude Code, Codex),
 * the nearest ancestor that is not a launcher wrapper. Null when the
 * ancestry cannot be read (Windows). Cached per process.
 */
export const hostPid = (transport: string): number | null => {
  if (transport !== "hook-process") return process.pid;
  const key = `${liveProbe.platform}\0${process.ppid}`;
  if (PIDS.has(key)) return PIDS.get(key) ?? null;
  // Windows: no ancestry to walk, so no owner pid at all.
  if (liveProbe.platform === "win32") {
    PIDS.set(key, null);
    return null;
  }
  let pid = process.ppid;
  for (let hop = 0; hop < 4; hop++) {
    const info = processInfo(pid);
    if (!info || !WRAPPER.test(info.command) || info.ppid <= 1) break;
    pid = info.ppid;
  }
  PIDS.set(key, pid);
  return pid;
};

/** The command line of the host behind a hook process; empty where it cannot be read. */
export const hostCommand = (): string => {
  const pid = hostPid("hook-process");
  return pid === null ? "" : (processInfo(pid)?.command ?? "");
};

const sessionSafe = (value: string): string => value.replace(/[^A-Za-z0-9_.:@/+-]/gu, "-");

/** The owner a hook acts for, or null without a session id (never told, never recorded). */
export const liveOwner = (
  input: {
    host: string;
    session: { id: string; parentId: string | null; agentId?: string | null };
  },
  transport: string,
): LiveOwner | null => {
  const rawId = input.session.id?.trim();
  const rawAgent = input.session.agentId?.trim();
  const session = rawAgent || rawId;
  if (!session) return null;
  const leads = new Set([leadOf(sessionSafe(session))]);
  if (rawId) leads.add(leadOf(sessionSafe(rawId)));
  if (input.session.parentId) leads.add(leadOf(sessionSafe(input.session.parentId)));
  return {
    host: input.host,
    session: sessionSafe(session),
    leads: [...leads],
    pid: () => hostPid(transport),
  };
};

/** Resolve existing ancestor symlinks and normalize `..` without throwing on missing tails. */
const canonicalTarget = (target: string): string => {
  const file = path.resolve(target);
  const dir = existingOf(file);
  const real = lookup(`real ${dir}`, () => {
    try {
      return fs.realpathSync.native(dir);
    } catch {
      return null;
    }
  });
  return path.join(real ?? dir, file.slice(dir.length));
};

const PER_CLONE_WORK_DIR = /[\\/]workit[\\/](?:notes|handoffs|plans|retros)(?=[\\/]|$)/g;

/**
 * Paths under Workit's per-clone working folders (`<git-common-dir>/workit/`
 * `notes`, `handoffs`, `plans`, `retros`) or the checkout-root `.workit-scratch`
 * directory never collide with another session's working-tree edits and call
 * for no live-session note (#1169). Ledger, store and config guards
 * remain enforced elsewhere.
 */
export const isLiveGuardExempt = (target: string, checkout?: string | null): boolean => {
  const resolved = canonicalTarget(target);
  for (const { index } of resolved.matchAll(PER_CLONE_WORK_DIR)) {
    const gitDir = resolved.slice(0, index);
    if (
      /(?:^|[\\/])\.git$/u.test(gitDir) ||
      (fs.existsSync(path.join(gitDir, "HEAD")) && fs.existsSync(path.join(gitDir, "objects")))
    )
      return true;
  }
  if (checkout) {
    const scratch = path.join(canonicalTarget(checkout), ".workit-scratch");
    const fold = (value: string) =>
      process.platform === "darwin" || process.platform === "win32" ? value.toLowerCase() : value;
    const rel = path.relative(fold(scratch), fold(resolved));
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) return true;
  }
  return false;
};

/** The checkout (worktree top level) holding `target`; null outside git. */
const checkoutOf = (target: string): string | null => {
  const at = existingOf(path.resolve(target));
  return lookup(`checkout ${at}`, () => checkoutAt(at));
};

/** The checkout that holds `dir`, a file or folder that exists. */
const checkoutAt = (dir: string): string | null => {
  if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) dir = path.dirname(dir);
  // Inside a `.git` directory: the checkout it belongs to.
  const parts = dir.split(path.sep);
  const dotGit = parts.lastIndexOf(".git");
  if (dotGit > 0) dir = parts.slice(0, dotGit).join(path.sep) || path.sep;
  const location = resolveStore(dir);
  if (location instanceof Error || !location.shared || !location.top) return null;
  let top = location.top;
  try {
    top = fs.realpathSync.native(top);
  } catch {
    // keep git's spelling
  }
  return top;
};

/** The marker file of a checkout. */
export const markerFile = (top: string, state: string = resolveStateDir()): string =>
  path.join(
    state,
    "live-sessions",
    `${createHash("sha256").update(checkoutKey(top)).digest("hex").slice(0, 32)}.json`,
  );

/**
 * One spelling per checkout, however the path was written: resolved through
 * symlinks and Windows 8.3 short names (`RUNNER~1`), native separators, and
 * on Windows a lower-cased path (drive letter included).
 */
export const checkoutKey = (top: string, platform: string = process.platform): string => {
  let key = path.resolve(top);
  try {
    key = fs.realpathSync.native(key);
  } catch {
    // a path that does not exist keeps its resolved spelling
  }
  return platform === "win32" ? key.replaceAll("/", "\\").toLowerCase() : key;
};

const readMarker = (file: string): LiveMarker | null => {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<LiveMarker>;
    if (
      value?.version !== 1 ||
      typeof value.session !== "string" ||
      typeof value.host !== "string" ||
      typeof value.heartbeatAt !== "string" ||
      Number.isNaN(Date.parse(value.heartbeatAt))
    )
      return null;
    return {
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
      ...(Array.isArray(value.told)
        ? { told: value.told.filter((item) => typeof item === "string") }
        : {}),
    };
  } catch {
    return null;
  }
};

const ageOf = (marker: LiveMarker, now: Date): number =>
  now.getTime() - Date.parse(marker.heartbeatAt);

/**
 * Whether the marker's owner still counts: not ended by a host stop/idle/delete
 * event, a fresh heartbeat, and on this machine a running process that is still
 * the one recorded (same start time).
 */
const isLive = (marker: LiveMarker, deps: LiveDeps): boolean => {
  if (marker.endedAt) return false;
  const age = ageOf(marker, deps.now ?? new Date());
  if (age > (deps.ttlMs ?? LIVE_SESSION_TTL_MS)) return false;
  if (marker.machine !== (deps.machine ?? os.hostname()) || marker.pid === null) return true;
  if (!(deps.alive ?? processAlive)(marker.pid)) return false;
  if (marker.pidStart === null) return true;
  const start = liveProbe.start(marker.pid);
  return start === null || start === marker.pidStart;
};

/**
 * The session at work in the checkout `top`, or null: the marker's heartbeat
 * is within the TTL and its process is not known to be gone. A running pid
 * alone proves nothing, since OpenCode's sessions share one server process
 * (#1169). `session` and its family (its lead, the lead's subagents and
 * workers) never count. A marker that cannot be read counts while its last
 * write is within the TTL.
 */
export const activeSession = (
  top: string,
  session: string | null,
  state: string,
  deps: LiveDeps = {},
): { session: string; pid: number | null } | null => {
  const file = markerFile(top, state);
  const marker = readMarker(file);
  if (!marker) {
    try {
      const age = (deps.now ?? new Date()).getTime() - fs.statSync(file).mtimeMs;
      return age <= (deps.ttlMs ?? LIVE_SESSION_TTL_MS)
        ? { session: "its marker cannot be read", pid: null }
        : null;
    } catch {
      return null;
    }
  }
  const lead = session?.trim() ? leadOf(sessionSafe(session.trim())) : null;
  if (lead && (leadOf(marker.session) === lead || marker.leads.includes(lead))) return null;
  return isLive(marker, deps) ? { session: marker.session, pid: marker.pid } : null;
};

/** The same session, one of its subagents or fanout workers, or its lead: ids alone, no I/O. */
const sameLead = (marker: LiveMarker, owner: LiveOwner): boolean =>
  marker.session === owner.session ||
  owner.leads.some((lead) => lead === marker.session || marker.leads.includes(lead));

/**
 * The same session, one of its subagents or its lead, or another session of
 * the same host process. Where a pid is unknown (Windows), any session of the
 * same host family counts as the owner: the guard cannot tell a subagent or a
 * cleared session from another window there, and never speaks on a guess.
 */
export const sameOwner = (marker: LiveMarker, owner: LiveOwner, machine: string): boolean => {
  if (sameLead(marker, owner)) return true;
  if (marker.machine !== machine) return false;
  const pid = owner.pid();
  // Without a pid and its start time the process cannot be told apart.
  if (pid === null || marker.pid === null || marker.pidStart === null)
    return familyOf(marker.host) === familyOf(owner.host);
  return marker.pid === pid;
};

export type LiveConflict = { marker: LiveMarker; file: string; ageMs: number; checkout: string };

/** The live marker of another session in `target`'s checkout, or null (also on any error). */
export const liveConflict = (
  target: string,
  owner: LiveOwner,
  deps: LiveDeps = {},
): LiveConflict | null => {
  try {
    const checkout = checkoutOf(target);
    if (!checkout || isLiveGuardExempt(target, checkout)) return null;
    const file = markerFile(checkout);
    const marker = readMarker(file);
    // Ids first: the owner's own marker never costs a process-table read.
    if (!marker || sameLead(marker, owner) || !isLive(marker, deps)) return null;
    if (sameOwner(marker, owner, deps.machine ?? os.hostname())) return null;
    return { marker, file, ageMs: ageOf(marker, deps.now ?? new Date()), checkout };
  } catch {
    return null;
  }
};

/**
 * Record `owner` as the live session of `target`'s checkout (a fresh
 * heartbeat), unless another live session owns it; one's own active marker is
 * rewritten at most every 30 s. Two sessions claiming a free checkout at
 * the same instant race: each writes a temp file and renames it, the last
 * rename wins, and the loser is told at its next write. Never throws.
 */
export const claimLiveSession = (target: string, owner: LiveOwner, deps: LiveDeps = {}): void => {
  try {
    const checkout = checkoutOf(target);
    if (!checkout || isLiveGuardExempt(target, checkout)) return;
    const file = markerFile(checkout);
    const now = deps.now ?? new Date();
    const machine = deps.machine ?? os.hostname();
    const current = readMarker(file);
    if (current) {
      const age = ageOf(current, now);
      // One's own fresh, active marker: nothing to read or write.
      if (!current.endedAt && sameLead(current, owner) && age >= 0 && age < HEARTBEAT_EVERY_MS)
        return;
      if (!sameLead(current, owner) && isLive(current, deps) && !sameOwner(current, owner, machine))
        return;
    }
    const pid = owner.pid();
    const marker: LiveMarker = {
      version: 1,
      session: owner.session,
      leads: owner.leads,
      host: owner.host,
      pid,
      pidStart: pid === null ? null : liveProbe.start(pid),
      machine,
      checkout,
      heartbeatAt: now.toISOString(),
      ...(current?.told && sameLead(current, owner) ? { told: current.told } : {}),
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeMarker(file, marker);
  } catch {
    // Without a marker nobody is told.
  }
};

const writeMarker = (file: string, marker: LiveMarker): void => {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(marker));
  fs.renameSync(temp, file);
};

/** Whether `owner` still has to hear of `conflict`: true once, then the marker names it. */
export const tellOnce = ({ marker, file }: LiveConflict, owner: LiveOwner): boolean => {
  if (marker.told?.includes(owner.session)) return false;
  try {
    writeMarker(file, { ...marker, told: [...(marker.told ?? []), owner.session].slice(-50) });
    return true;
  } catch {
    // It cannot be written down: silence, not the same note at every write.
    return false;
  }
};

/**
 * Mark every live-session marker currently owned by `session` as ended
 * (`endedAt`), so a finished, idle or deleted session releases its checkout(s)
 * immediately even when other sessions share the same server/host PID (OpenCode,
 * Antigravity) (#1169). Preserves the marker file for `catch-up-elsewhere` and
 * browser ownership lookups, never alters another session's marker, and never
 * throws. Returns the number of markers ended.
 */
export const endLiveSession = (
  session: string | null | undefined,
  options: { state?: string; now?: Date } = {},
): number => {
  const safe = session?.trim() ? sessionSafe(session.trim()) : "";
  if (!safe) return 0;
  const dir = path.join(options.state ?? resolveStateDir(), "live-sessions");
  const endedAt = (options.now ?? new Date()).toISOString();
  let ended = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(dir, name);
      const marker = readMarker(file);
      if (!marker || marker.session !== safe || marker.endedAt) continue;
      try {
        writeMarker(file, { ...marker, endedAt });
        ended += 1;
      } catch {
        // Gone meanwhile or unwritable: fail open.
      }
    }
  } catch {
    // No live-sessions directory yet, or unreadable: fail open.
  }
  return ended;
};
