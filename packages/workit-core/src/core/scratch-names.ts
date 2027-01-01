// The names Workit uses for scratch files. Alone here: what reads them while it loads must not wait for a cycle.
export const SCRATCH_DIR = ".workit-scratch";

/** Metadata file identifying the session that created a scratch subfolder. */
export const SCRATCH_OWNER_FILE = ".workit-owner.json";

/** In a scratch dir that is in the trash: the mark of the entry it belongs to. Its place alone proves nothing: a later slice of that name gets the same one. */
export const SCRATCH_MARK = ".workit-trashed";

/** The log of the install that made a worktree's dependencies. */
export const INSTALL_LOG = "deps-install.log";

/** What Workit itself puts at the top of a scratch dir; nobody's note. */
export const OWN_SCRATCH_FILES: ReadonlySet<string> = new Set([
  SCRATCH_OWNER_FILE,
  SCRATCH_MARK,
  INSTALL_LOG,
]);
