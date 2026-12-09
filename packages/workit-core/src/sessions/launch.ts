// How each host resumes one of its sessions, starts a new one with a first
// prompt, and where its transcript lives (#1057, sessions-catalog §2): argv
// arrays only, never a shell string, and never a host's own session format.
// Workit reads the host stores; the host stays their only writer.
import fs from "node:fs";
import path from "node:path";
import { claudeProjectsDir, transcripts } from "../store/index-db/claude-code";
import { codexDir, newestState } from "../store/index-db/codex";
import { opencodeDataDir } from "../store/index-db/opencode";
import { columnsOf, openReadOnly } from "../store/index-db/read-only";
import type { HostName } from "../store/index-db/schema";

/** A host session id as the hosts mint them (UUIDs, `ses_…`, `rollout` ids): never an option or a path. */
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

const RESUME: Record<HostName, (id: string) => string[]> = {
  "claude-code": (id) => ["claude", "--resume", id],
  codex: (id) => ["codex", "resume", id],
  opencode: (id) => ["opencode", "--session", id],
  cursor: (id) => ["agent", "--resume", id],
  pi: (id) => ["pi", "--session", id],
};

const START: Record<HostName, (prompt: string) => string[]> = {
  "claude-code": (prompt) => ["claude", prompt],
  codex: (prompt) => ["codex", prompt],
  opencode: (prompt) => ["opencode", "--prompt", prompt],
  cursor: (prompt) => ["agent", prompt],
  pi: (prompt) => ["pi", prompt],
};

/** The argv that resumes session `id` in its own host; throws on an id that could be read as an option. */
export const resumeArgv = (host: HostName, id: string): string[] => {
  if (!SESSION_ID.test(id)) throw new Error(`not a session id: ${id}`);
  return RESUME[host](id);
};

/** The argv that starts a new `host` session with `prompt` as its first message. */
export const startArgv = (host: HostName, prompt: string): string[] => START[host](prompt);

const codexRollout = (env: NodeJS.ProcessEnv, id: string): string | null => {
  const file = newestState(codexDir(env));
  if (file === undefined) return null;
  const db = openReadOnly(file);
  try {
    if (!columnsOf(db, "threads").has("rollout_path")) return null;
    const value = db.all("SELECT rollout_path FROM threads WHERE id = $id", { id })[0]
      ?.rollout_path;
    return typeof value === "string" && value ? value : null;
  } finally {
    db.close();
  }
};

/**
 * Where the host keeps the session's transcript: a file, or for OpenCode its
 * database with the session id; null when it cannot be found.
 */
export const transcriptPointer = (
  env: NodeJS.ProcessEnv,
  host: HostName | "unknown",
  id: string,
): string | null => {
  try {
    if (host === "claude-code")
      return transcripts(claudeProjectsDir(env)).find((t) => t.nativeId === id)?.file ?? null;
    if (host === "codex") return codexRollout(env, id);
    if (host === "opencode") {
      const file = path.join(opencodeDataDir(env), "opencode.db");
      return fs.existsSync(file) ? `${file} (session ${id})` : null;
    }
    return null;
  } catch {
    return null;
  }
};

/** `argv` as one line a person can paste into a POSIX shell. */
export const shellLine = (argv: string[]): string =>
  argv
    .map((word) => (/^[\w./:=@%+-]+$/u.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`))
    .join(" ");
