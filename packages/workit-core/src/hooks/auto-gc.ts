// Detached, rate-limited automatic cleanup trigger and one-time pending notice
// (#1248). Hooks never run SQLite or heavy git walks: they check two small
// stamp files under `<state>/gc/` and, at most once per AUTO_GC_INTERVAL_MS
// (10 minutes), launch `workit gc --auto` detached (`stdio: "ignore"`,
// `.unref()`, cwd = `<state>/gc` so no checkout is pinned on Windows, #904).
//
// When `workit gc --auto` actually cleans something up or finds items needing
// the user's attention, it writes one concise line to `<state>/gc/pending-notice.json`.
// The next hook surfaces that line once (atomic rename-and-remove) and stays
// silent when nothing happened (zero context growth).
import fs from "node:fs";
import path from "node:path";
import { locateWorkitCli } from "../core/cli-locate";
import { stateDir } from "../core/workit-paths.mjs";
import { spawnDetached, type SpawnRequest } from "./teardown";

/** Minimum interval between automatic cleanup sweeps (10 minutes). */
export const AUTO_GC_INTERVAL_MS = 10 * 60_000;

export const gcStateDir = (env: NodeJS.ProcessEnv = process.env): string =>
  path.join(stateDir(env), "gc");

export const autoGcStamp = (env: NodeJS.ProcessEnv = process.env): string =>
  path.join(gcStateDir(env), "auto.stamp");

const autoGcTriggerStamp = (env: NodeJS.ProcessEnv = process.env): string =>
  path.join(gcStateDir(env), "auto-trigger.stamp");

export const autoGcNoticeFile = (env: NodeJS.ProcessEnv = process.env): string =>
  path.join(gcStateDir(env), "pending-notice.json");

/** Seams for tests: a test run (WORKIT_TEST_RUN) never starts the real CLI. */
export const autoGcDeps = {
  spawn: (request: SpawnRequest): boolean =>
    request.env.WORKIT_TEST_RUN === undefined && spawnDetached(request),
  now: (): number => Date.now(),
};

/** Whether `stamp` was written less than `intervalMs` ago (and is not in the future). */
export const isFreshStamp = (
  stamp: string,
  now: number,
  intervalMs = AUTO_GC_INTERVAL_MS,
): boolean => {
  try {
    const last = Number(fs.readFileSync(stamp, "utf8").trim());
    return Number.isFinite(last) && now - last < intervalMs && last <= now;
  } catch {
    return false;
  }
};

/** Atomically take a claim lock (`wx`); an abandoned claim older than `intervalMs` is replaced. */
export const claimStampLock = (
  lockFile: string,
  now: number,
  intervalMs = AUTO_GC_INTERVAL_MS,
): boolean => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lockFile, String(now), { flag: "wx", mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
      let held = Number.NaN;
      try {
        const text = fs.readFileSync(lockFile, "utf8").trim();
        held = text.length > 0 ? Number(text) : Number.NaN;
      } catch {
        // Released meanwhile: retry once.
      }
      if (!Number.isFinite(held) || held <= 0) {
        try {
          held = fs.statSync(lockFile).mtimeMs;
        } catch {
          // Released meanwhile: retry once.
        }
      }
      // Compare `now - held < intervalMs` without `held <= now` so sub-millisecond
      // filesystem mtimes (e.g. APFS) slightly above integer `Date.now()` are never
      // mistaken for stale locks (#1248).
      if (Number.isFinite(held) && held > 0 && now - held < intervalMs) return false;
      try {
        fs.rmSync(lockFile, { force: true });
      } catch {
        return false;
      }
    }
  }
  return false;
};

/** Atomically write an epoch-ms stamp file (mode 0o600). */
export const writeStamp = (stampFile: string, now: number): void => {
  fs.mkdirSync(path.dirname(stampFile), { recursive: true });
  const temp = `${stampFile}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(temp, String(now), { mode: 0o600 });
    fs.renameSync(temp, stampFile);
  } catch {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // Best effort cleanup.
    }
  }
};

/**
 * Trigger `workit gc --auto` detached, at most once per AUTO_GC_INTERVAL_MS.
 * Fails open and never throws. Runs in `<state>/gc` (passing `cwd` via
 * `WORKIT_AUTO_GC_CWD`) so it never pins a checkout directory (#904) and never
 * needs shell path quoting on Windows.
 */
export function triggerAutoGc(cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.WORKIT_AUTO_GC === "0") return false;
  const now = autoGcDeps.now();
  const runStamp = autoGcStamp(env);
  const triggerStamp = autoGcTriggerStamp(env);
  const lock = `${triggerStamp}.claim`;
  try {
    if (isFreshStamp(runStamp, now) || isFreshStamp(triggerStamp, now)) return false;
    const dir = gcStateDir(env);
    fs.mkdirSync(dir, { recursive: true });
    if (!claimStampLock(lock, now)) return false;
  } catch {
    return false;
  }
  let started = false;
  try {
    if (isFreshStamp(runStamp, now) || isFreshStamp(triggerStamp, now)) return false;
    const cli = locateWorkitCli({ env });
    const dir = gcStateDir(env);
    const childEnv: NodeJS.ProcessEnv = {
      ...env,
      PATH: env.PATH ?? process.env.PATH ?? "",
      ...(cwd ? { WORKIT_AUTO_GC_CWD: cwd } : {}),
    };
    started = autoGcDeps.spawn({
      command: cli.command,
      args: [...cli.args, "gc", "--auto"],
      env: childEnv,
      cwd: dir,
      log: null,
    });
    if (started) writeStamp(triggerStamp, now);
  } catch {
    return false;
  } finally {
    try {
      fs.rmSync(lock, { force: true });
    } catch {
      // Abandoned lock expires after AUTO_GC_INTERVAL_MS.
    }
  }
  return started;
}

/** When a hook last showed what of the old notes is deleted in a week (core/old-notes-expire.ts). */
const toldFile = (env: NodeJS.ProcessEnv): string => path.join(gcStateDir(env), "told.stamp");

/** That time; null when it never did. Only what was shown counts, never what was written. */
export const oldNotesToldAt = (env: NodeJS.ProcessEnv = process.env): number | null => {
  try {
    return Number(fs.readFileSync(toldFile(env), "utf8").trim()) || null;
  } catch {
    return null;
  }
};

/**
 * Write a one-line pending auto-gc notice atomically (mode 0o600). Never throws.
 * `oldNotes` is a sentence of its own: it stays in the notice, whoever writes
 * the next one, until a hook has shown it.
 */
export function writeAutoGcNotice(
  line: string,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
  oldNotes: string | null = pending(env).oldNotes,
): void {
  const trimmed = line.trim();
  if (!trimmed && !oldNotes) return;
  try {
    const file = autoGcNoticeFile(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(
      temp,
      `${JSON.stringify({
        version: 1,
        line: [trimmed, oldNotes].filter(Boolean).join(" "),
        at: new Date(now).toISOString(),
        ...(oldNotes ? { oldNotes } : {}),
      })}\n`,
      { mode: 0o600 },
    );
    fs.renameSync(temp, file);
  } catch {
    // Fail open: a missed notice never breaks cleanup.
  }
}

/** What the unread notice says; empty without one. */
const pending = (env: NodeJS.ProcessEnv): { line: string; oldNotes: string | null } => {
  try {
    const { line, oldNotes } = JSON.parse(fs.readFileSync(autoGcNoticeFile(env), "utf8")) as Record<
      string,
      unknown
    >;
    return {
      line: typeof line === "string" ? line : "",
      oldNotes: typeof oldNotes === "string" ? oldNotes : null,
    };
  } catch {
    return { line: "", oldNotes: null };
  }
};

/** Put `oldNotes` into the pending notice, for any that was there; whether it is there now. */
export const leaveOldNotesNotice = (oldNotes: string, env: NodeJS.ProcessEnv): boolean => {
  const line = pending(env);
  const rest = line.oldNotes ? line.line.replace(line.oldNotes, "") : line.line;
  writeAutoGcNotice(rest, env, Date.now(), oldNotes);
  return pending(env).oldNotes === oldNotes;
};

/**
 * Atomically take and clear the pending auto-gc notice line, or return null
 * when none is pending. Two concurrent hooks never both surface the same line.
 * Never throws.
 */
export function takeAutoGcNotice(env: NodeJS.ProcessEnv = process.env): string | null {
  const file = autoGcNoticeFile(env);
  const taken = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.taken`;
  try {
    fs.renameSync(file, taken);
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(taken, "utf8")) as {
      line?: unknown;
      oldNotes?: unknown;
    };
    if (typeof parsed?.oldNotes === "string") writeStamp(toldFile(env), Date.now());
    return typeof parsed?.line === "string" && parsed.line.trim() ? parsed.line.trim() : null;
  } catch {
    return null;
  } finally {
    try {
      fs.rmSync(taken, { force: true });
    } catch {
      // A leftover taken file is never read again.
    }
  }
}
