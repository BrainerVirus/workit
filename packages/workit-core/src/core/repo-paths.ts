// Where a clone keeps its per-clone working files (docs/agents/file-locations.md).
// A repo's `.workit/` holds only committed team config (checks.json,
// risk-paths); plans, retro reports, handoffs and notes an agent writes live
// in the store, `<git-common-dir>/workit/` (shared by every worktree of the clone,
// beside the ledger and check logs), or `<state>/folders/<folder>-<hash>`
// outside git (never the folder itself).
// User-level locations (config, state, data, cache, runtime) are
// workit-paths.mjs's.
import fs from "node:fs";
import path from "node:path";
import { resolveStore } from "../store/paths";

/** The per-clone directories `workit dir <kind>` names and creates. */
export const REPO_DIR_KINDS = ["plans", "retros", "handoffs", "notes"] as const;
export type RepoDirKind = (typeof REPO_DIR_KINDS)[number];

export const isRepoDirKind = (kind: string): kind is RepoDirKind =>
  (REPO_DIR_KINDS as readonly string[]).includes(kind);

/**
 * The absolute per-clone directory of `kind` for `cwd`, created when missing,
 * or an Error when git cannot say where the store is.
 */
export function repoDir(kind: RepoDirKind, cwd: string): string | Error {
  const dir = repoDirPath(kind, cwd);
  if (dir instanceof Error) return dir;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Where `repoDir` puts `kind` for `cwd`, without creating it (a hook only reads). */
export function repoDirPath(kind: RepoDirKind, cwd: string): string | Error {
  const location = resolveStore(path.resolve(cwd));
  return location instanceof Error ? location : path.join(location.dir, kind);
}
