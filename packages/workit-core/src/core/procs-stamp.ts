// Where the stamps of the idle rule are (core/procs-activity.ts writes them).
// Node builtins only: the Codex hook launcher reads one on every tool call.
import fs from "node:fs";
import path from "node:path";
import { stateDir } from "./workit-paths.mjs";

/** A session's lead: the part before `:` (an issued subagent id), minus a fanout `-w-<slice>` tail. */
export const leadOf = (session: string): string =>
  session.split(":")[0].replace(/-w-.*$/su, "") || session;

export const idleDir = (env: NodeJS.ProcessEnv): string =>
  path.join(stateDir(env), "procs", "idle");

/** A name that is safe in a shell glob and never hidden; two that fold together only look busier. */
const safeName = (value: string): string =>
  value.replace(/[^A-Za-z0-9_@+-]/gu, "-").slice(0, 120) || "none";

/** Where the family of `session` (its lead and the lead's agents) leaves its stamps. */
export const activityDir = (env: NodeJS.ProcessEnv, session: string): string =>
  path.join(idleDir(env), "sessions", safeName(leadOf(session)));

/** The sessions that a host process left while their agents were at work: a file for each, with its transcript's path. */
export const leftDir = (env: NodeJS.ProcessEnv, pid: number): string =>
  path.join(idleDir(env), "sessions", `host-${pid}`);

export const activityFile = (
  env: NodeJS.ProcessEnv,
  session: string,
  agent: string | null,
): string => path.join(activityDir(env, session), agent ? `a-${safeName(agent)}` : "lead");

/** The stamp of what a helper has at work beside its own run: a command in the background, or a helper of its own. */
export const besideOf = (helper: string, work: string): string => `${helper}+${work}`;

/**
 * In an idle stamp, where a busy one has the start of its process: its writer
 * also tells what goes on beside the run. One without it is of Workit 4.3.0 or
 * older, whose word of an end the catch-up does not take for the whole.
 */
export const WHOLE = "whole";

/** That it was looked up where a helper of Claude Code works, once its host had written it down. */
export const PLACED = "place";

/** In place of that work, with an idle stamp: the host names such work, but not whose it is. */
export const MAYBE = "maybe";

/** Whether the stamp says idle, so the next tool call begins a run nobody announced (a lead that woke by itself). */
export function stampedIdle(
  env: NodeJS.ProcessEnv,
  session: string,
  agent: string | null,
): boolean {
  try {
    return fs.readFileSync(activityFile(env, session, agent), "utf8").startsWith("idle");
  } catch {
    return false;
  }
}
