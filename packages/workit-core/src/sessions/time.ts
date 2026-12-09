// The time a host session took, estimated from its activity (#1057 step 10):
// the gaps between its events summed, each capped so a session left open over
// lunch does not count the lunch. Always an estimate: a person confirms it
// before it is logged anywhere.
import fs from "node:fs";
import { claudeProjectsDir, transcripts } from "../store/index-db/claude-code";
import type { HostName } from "../store/index-db/schema";

/** A gap between two events longer than this counts as this much. */
export const GAP_CAP_MS = 5 * 60_000;

export type Activity = {
  /** The capped gaps summed. */
  activeMs: number;
  /** First event to last. */
  wallMs: number;
  events: number;
  lastMs: number;
};

/** The activity of a session from its event times, or null without any. */
export const estimateActivity = (stamps: number[], capMs = GAP_CAP_MS): Activity | null => {
  const sorted = stamps.filter(Number.isFinite).toSorted((a, b) => a - b);
  if (!sorted.length) return null;
  let activeMs = 0;
  for (let i = 1; i < sorted.length; i++) activeMs += Math.min(sorted[i] - sorted[i - 1], capMs);
  const lastMs = sorted[sorted.length - 1];
  return { activeMs, wallMs: lastMs - sorted[0], events: sorted.length, lastMs };
};

const TIMESTAMP = /"timestamp":"([^"]+)"/u;

/**
 * The event times of the host's session `id`, read from the host's own store;
 * null for a host Workit has no event timeline for yet (only Claude Code's
 * transcripts carry one per event today).
 */
export const activityStamps = (
  env: NodeJS.ProcessEnv,
  host: HostName | "unknown",
  id: string,
): number[] | null => {
  if (host !== "claude-code") return null;
  const found = transcripts(claudeProjectsDir(env)).find((t) => t.nativeId === id);
  if (found === undefined) return [];
  const stamps: number[] = [];
  for (const line of fs.readFileSync(found.file, "utf8").split("\n")) {
    const match = TIMESTAMP.exec(line);
    if (match) stamps.push(Date.parse(match[1]));
  }
  return stamps;
};
