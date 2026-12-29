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
import type { HostName, SessionHost } from "../store/index-db/schema";

/** A host session id as the hosts mint them (UUIDs, `ses_…`, `rollout` ids): never an option or a path. */
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

const RESUME: Record<SessionHost, (id: string) => string[]> = {
  "claude-code": (id) => ["claude", "--resume", id],
  codex: (id) => ["codex", "resume", id],
  opencode: (id) => ["opencode", "--session", id],
  antigravity: (id) => ["agy", "--resume", id],
};

const START: Record<SessionHost, (prompt: string) => string[]> = {
  "claude-code": (prompt) => ["claude", prompt],
  codex: (prompt) => ["codex", prompt],
  opencode: (prompt) => ["opencode", "--prompt", prompt],
  antigravity: (prompt) => ["agy", "-i", prompt],
};

/** Each host's one-shot, non-interactive form: it runs the prompt and exits. */
const HEADLESS: Record<SessionHost, (prompt: string, model?: string) => string[]> = {
  "claude-code": (prompt, model) => ["claude", "-p", ...(model ? ["--model", model] : []), prompt],
  codex: (prompt, model) => ["codex", "exec", ...(model ? ["--model", model] : []), prompt],
  opencode: (prompt, model) => ["opencode", "run", ...(model ? ["--model", model] : []), prompt],
  antigravity: (prompt, model) => ["agy", ...(model ? ["--model", model] : []), "-p", prompt],
};

/** The argv that resumes session `id` in its own host; throws on an id that could be read as an option. */
export const resumeArgv = (host: SessionHost, id: string): string[] => {
  if (!SESSION_ID.test(id)) throw new Error(`not a session id: ${id}`);
  return RESUME[host](id);
};

/** The argv that starts a new `host` session with `prompt` as its first message. */
export const startArgv = (host: SessionHost, prompt: string): string[] => START[host](prompt);

/** The argv that runs `host` headless on `prompt` (optional `--model`); throws on a bad model name. */
export const headlessArgv = (host: SessionHost, prompt: string, model?: string): string[] => {
  if (model !== undefined) {
    const trimmed = model.trim();
    if (!trimmed || trimmed.startsWith("-")) throw new Error(`invalid model name: ${model}`);
    return HEADLESS[host](prompt, trimmed);
  }
  return HEADLESS[host](prompt);
};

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
