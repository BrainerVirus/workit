// Retention for the per-user state markers hooks read (#1057). Hooks never
// load SQLite, so these stay files; `workit gc` removes the ones past their
// retention by mtime (a heartbeat or a rewrite refreshes it). The CLI-only
// markers live in workit.db instead (docs/agents/file-locations.md#state-markers).
//
// A worktree binding is written once and never refreshed, so it goes when its
// worktree is gone, never by age while the worktree exists; one that cannot
// be read goes after 30 days.
//
// Issued ids and their token hashes (host-session.ts) go a lead at a time,
// both trees together, and only once every id of that lead is past
// ISSUED_RETENTION_MS and no live-session marker of the lead is left. Live
// sessions are kept as long, so a resumed verifier keeps its token (#312).
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { leadOf } from "./live-session";
import { endOldWords } from "./old-requests";

const DAY_MS = 86_400_000;

/** Per marker dir: how long an entry (a file, or an agent-stamps session dir) lives past its last write. */
export const MARKER_RETENTION_MS = {
  "live-sessions": 30 * DAY_MS,
  "worktree-bind": 30 * DAY_MS,
  "stale-plugin": 7 * DAY_MS,
  "agent-stamps": 7 * DAY_MS,
  "drafts-shown": 30 * DAY_MS,
  // The newest card of each thread of T3 Code; an older one draws itself (hooks/catch-up-thread.ts).
  "thread-cards": 14 * DAY_MS,
  // Only versions up to 5.0.1 wrote these.
  "said-once": 30 * DAY_MS,
} as const;

export const ISSUED_RETENTION_MS = 30 * DAY_MS;
/** Per-session hook markers in `<store>/hooks/` (`skills-*.json*`, `turn-*.json`, `catch-up-*.shown`). */
const HOOK_MARKER_RETENTION_MS = 30 * DAY_MS;
/** Set-aside `model-limits.jsonl.old`: past a monthly limit's reset (core/model-fallback.ts). */
const LIMITS_OLD_RETENTION_MS = 35 * DAY_MS;

type MarkerDir =
  | keyof typeof MARKER_RETENTION_MS
  | "issued"
  | "issued-tokens"
  | "hooks"
  | "requests"
  | "model-limits";

export type MarkerCount = { removed: number; kept: number };

export type MarkerPrune = {
  dryRun: boolean;
  /** Entries removed (or, in a dry run, that would be). */
  removed: number;
  kept: number;
  dirs: Partial<Record<MarkerDir, MarkerCount>>;
};

/** The issued registry's name for a lead (host-session.ts `hash`). */
const leadHash = (lead: string): string =>
  createHash("sha256").update(lead).digest("hex").slice(0, 32);

const entries = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

const mtime = (file: string): number | null => {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
};

/** The newest mtime of `dir` and its entries, or null when it is gone. */
const newest = (dir: string): number | null =>
  entries(dir).reduce<number | null>((latest, name) => {
    const at = mtime(path.join(dir, name));
    return at === null || (latest !== null && latest >= at) ? latest : at;
  }, mtime(dir));

/** Lead hashes with a live-session marker. */
const markedLeads = (state: string): Set<string> => {
  const dir = path.join(state, "live-sessions");
  const leads = new Set<string>();
  for (const name of entries(dir)) {
    const file = path.join(dir, name);
    try {
      const value = JSON.parse(fs.readFileSync(file, "utf8")) as {
        session?: unknown;
        leads?: unknown;
      };
      const named = [
        ...(typeof value.session === "string" ? [value.session, leadOf(value.session)] : []),
        ...(Array.isArray(value.leads)
          ? value.leads.filter((lead) => typeof lead === "string")
          : []),
      ];
      for (const lead of named) leads.add(leadHash(lead));
    } catch {
      // An unreadable marker names no lead.
    }
  }
  return leads;
};

/** The worktree a binding file names, or null when it cannot be read. */
const boundWorktree = (file: string): string | null => {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as { worktree?: unknown };
    return typeof value.worktree === "string" && value.worktree ? value.worktree : null;
  } catch {
    return null;
  }
};

/**
 * Removes the hook-read markers under `state` past their retention (none
 * when `dryRun`), and counts what each dir removed and kept. Every error
 * reads as "keep it": gc never fails on a marker.
 */
export function pruneMarkers(
  state: string,
  options: { now?: number; dryRun?: boolean; storeDir?: string } = {},
): MarkerPrune {
  const now = options.now ?? Date.now();
  const dryRun = options.dryRun ?? false;
  const report: MarkerPrune = { dryRun, removed: 0, kept: 0, dirs: {} };
  const count = (dir: MarkerDir, target: string | null) => {
    const slot = (report.dirs[dir] ??= { removed: 0, kept: 0 });
    if (target === null) {
      slot.kept += 1;
      report.kept += 1;
      return;
    }
    try {
      if (!dryRun) fs.rmSync(target, { recursive: true, force: true });
      slot.removed += 1;
      report.removed += 1;
    } catch {
      slot.kept += 1;
      report.kept += 1;
    }
  };

  // Read before live-sessions is pruned below.
  const live = markedLeads(state);
  const issued = path.join(state, "issued");
  const tokens = path.join(state, "issued-tokens");
  for (const lead of new Set([...entries(issued), ...entries(tokens)])) {
    const at = Math.max(newest(path.join(issued, lead)) ?? 0, newest(path.join(tokens, lead)) ?? 0);
    const expired = !live.has(lead) && now - at > ISSUED_RETENTION_MS;
    for (const [dir, root] of [
      ["issued", issued],
      ["issued-tokens", tokens],
    ] as const)
      if (fs.existsSync(path.join(root, lead))) count(dir, expired ? path.join(root, lead) : null);
  }

  for (const [dir, retention] of Object.entries(MARKER_RETENTION_MS) as [MarkerDir, number][]) {
    const root = path.join(state, dir);
    for (const name of entries(root)) {
      const target = path.join(root, name);
      const bound = dir === "worktree-bind" ? boundWorktree(target) : null;
      const at = mtime(target);
      const expired = bound !== null ? !fs.existsSync(bound) : at !== null && now - at > retention;
      count(dir, expired ? target : null);
    }
  }

  endOldWords(state, now, (file, over) => count("requests", over ? file : null));

  // Set-aside model-limits file past a monthly limit's reset.
  const oldLimits = path.join(state, "model-limits.jsonl.old");
  const oldLimitsAt = mtime(oldLimits);
  if (oldLimitsAt !== null)
    count("model-limits", now - oldLimitsAt > LIMITS_OLD_RETENTION_MS ? oldLimits : null);

  // Per-session hook markers under `<store>/hooks/`: group `skills-<id>.json` with
  // its `.log` and companion files so an active session's base file stays as long
  // as any file in its group is fresh; repo-wide singletons stay untouched.
  if (options.storeDir) {
    const hooksRoot = path.join(options.storeDir, "hooks");
    const groups = new Map<string, string[]>();
    const singles: string[] = [];
    for (const name of entries(hooksRoot)) {
      const skill = /^(skills-[^./]+\.json)(?:\..+)?$/u.exec(name);
      if (skill) {
        const list = groups.get(skill[1]) ?? [];
        list.push(name);
        groups.set(skill[1], list);
      } else if (/^(?:turn-[^./]+\.json|catch-up-.+\.shown)$/u.test(name)) {
        singles.push(name);
      }
    }
    for (const files of groups.values()) {
      const times = files.map((name) => mtime(path.join(hooksRoot, name)));
      const expired =
        times.every((at): at is number => at !== null) &&
        now - Math.max(...times) > HOOK_MARKER_RETENTION_MS;
      for (const name of files) count("hooks", expired ? path.join(hooksRoot, name) : null);
    }
    for (const name of singles) {
      const target = path.join(hooksRoot, name);
      const at = mtime(target);
      count("hooks", at !== null && now - at > HOOK_MARKER_RETENTION_MS ? target : null);
    }
  }
  return report;
}
