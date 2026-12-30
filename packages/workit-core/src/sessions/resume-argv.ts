// How each host resumes one of its sessions. Apart from launch.ts, which reads
// the hosts' stores: OpenCode's TUI plugin loads this alone.
import type { SessionHost } from "../store/index-db/schema";

/** A host session id as the hosts mint them (UUIDs, `ses_…`, `rollout` ids): never an option or a path. */
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

const RESUME: Record<SessionHost, (id: string) => string[]> = {
  "claude-code": (id) => ["claude", "--resume", id],
  codex: (id) => ["codex", "resume", id],
  opencode: (id) => ["opencode", "--session", id],
  antigravity: (id) => ["agy", "--resume", id],
};

/** The argv that resumes session `id` in its own host; throws on an id that could be read as an option. */
export const resumeArgv = (host: SessionHost, id: string): string[] => {
  if (!SESSION_ID.test(id)) throw new Error(`not a session id: ${id}`);
  return RESUME[host](id);
};

/** The same for a host that a store names; null for one that Workit cannot resume. */
export const resumeArgvOf = (host: string, id: string): string[] | null =>
  Object.hasOwn(RESUME, host) && SESSION_ID.test(id) ? resumeArgv(host as SessionHost, id) : null;
