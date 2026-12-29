// The agent hand-off detector and spool (docs/specs/events-db.md, stats.md):
// detects assistant text blocks that hand a command over to the user (the same
// pattern Claude Code's transcript reader uses) and spools numeric/hashed lines
// into per-burst O_EXCL files under `<state>/agent-handoffs/`, drained into
// `<state>/workit.db` by the CLI and `workit stats`. Hooks and plugins never
// load SQLite, so this module imports only node:crypto, node:fs, node:path,
// the state-dir resolver and DENY_HOSTS.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stateDir } from "../core/workit-paths.mjs";
import { DENY_HOSTS } from "./deny-spool";

/** Directory holding per-burst immutable `<ts>-<pid>-<rand>.jsonl` hand-off spool files. */
export const HANDOFF_SPOOL_DIR = "agent-handoffs";

/** The direction review's hand-off test (2026-12-07): assistant text sending a command to the person. */
const HANDOFF_PATTERN =
  /(run (this|it|the following)? ?(command )?(in|from) your (own )?(terminal|shell)|outside the agent|in your (own )?terminal|^\s*!\s*\S|type `?!|run `?!|you(?:'ll| will)? need to run|please run|can you run|run this yourself|run it yourself)/imu;

/** Whether an assistant text block hands a command over to the person (one hit per matching block). */
export const isHandoffText = (said: string): boolean =>
  !said.startsWith("<") && HANDOFF_PATTERN.test(said);

/** One detected hand-off text block: its epoch ms timestamp and a deterministic dedup key. */
export type HandoffEvent = { at: number; key: string };

const hostIdOf = (host: string): number => {
  const id = (DENY_HOSTS as readonly string[]).indexOf(host);
  return id < 0 ? 0 : id;
};

const shortHash = (value: string): string =>
  createHash("sha256").update(value).digest("hex").slice(0, 16);

export const handoffSpoolDir = (env: NodeJS.ProcessEnv = process.env): string =>
  path.join(stateDir(env), HANDOFF_SPOOL_DIR);

/**
 * Spools one run's detected hand-off blocks into a per-burst O_EXCL file under
 * `<state>/agent-handoffs/`. Each line holds only `<at> <hostId> <sessionHash>
 * <eventHash>` — never message text or raw session ids. Best effort: a missing
 * or read-only state dir never throws.
 */
export const spoolHandoffs = (
  host: string,
  sessionId: string,
  events: readonly HandoffEvent[],
  env: NodeJS.ProcessEnv = process.env,
): void => {
  if (events.length === 0) return;
  try {
    const dir = handoffSpoolDir({ ...process.env, ...env });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const hostId = hostIdOf(host);
    const sessionHash = shortHash(`${host}\0${sessionId}`);
    const lines = events
      .map(
        (event) =>
          `${Math.trunc(event.at)} ${hostId} ${sessionHash} ${shortHash(`${host}\0${sessionId}\0${event.key}`)}\n`,
      )
      .join("");
    const stamp = String(Math.max(0, Math.trunc(events[0].at))).padStart(16, "0");
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const id = `${stamp}-${process.pid}-${randomBytes(6).toString("hex")}`;
      const tmp = path.join(dir, `.tmp-${id}`);
      const final = path.join(dir, `${id}.jsonl`);
      try {
        writeFileSync(tmp, lines, { flag: "wx", mode: 0o600 });
        renameSync(tmp, final);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        try {
          rmSync(tmp, { force: true });
        } catch {
          // Best-effort cleanup of a partial temp file.
        }
        return;
      }
    }
  } catch {
    // Best effort: losing a hand-off count never breaks the host session.
  }
};
