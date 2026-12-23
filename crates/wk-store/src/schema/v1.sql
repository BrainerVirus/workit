-- v1 of the per-user store (docs/specs/store.md). A released migration is
-- never edited: add v2.sql. Times are epoch milliseconds, ids are UUIDv7 text
-- unless said otherwise, hashes and commits are raw bytes.

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT, WITHOUT ROWID;
INSERT INTO meta VALUES
  ('hash_salt', lower(hex(randomblob(32)))),
  -- Which store minted a clone's row. Paths of another machine's clones, once
  -- imported, mean nothing here.
  ('machine', lower(hex(randomblob(16))));

-- Identity: a repository is a minted id; remotes and folders only point at it.
CREATE TABLE repo (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  scope TEXT NOT NULL,                  -- the workspace: work, personal, …
  created_at INTEGER NOT NULL,
  gone_at INTEGER
) STRICT;
CREATE INDEX repo_scope ON repo (scope);

CREATE TABLE repo_alias (
  repo TEXT NOT NULL REFERENCES repo (id),
  kind TEXT NOT NULL,                   -- remote | root_commit
  value TEXT NOT NULL,
  PRIMARY KEY (repo, kind, value)
) STRICT, WITHOUT ROWID;
-- One repository per remote. Forks share a root commit, so that is only a hint.
CREATE UNIQUE INDEX repo_alias_remote ON repo_alias (value) WHERE kind = 'remote';
CREATE INDEX repo_alias_value ON repo_alias (kind, value);

CREATE TABLE clone (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL REFERENCES repo (id),
  machine TEXT NOT NULL,
  common_dir TEXT NOT NULL,             -- the resolved git common dir
  seen_at INTEGER NOT NULL,
  gone_at INTEGER
) STRICT;
CREATE INDEX clone_repo ON clone (repo);
CREATE UNIQUE INDEX clone_place ON clone (machine, common_dir) WHERE gone_at IS NULL;

CREATE TABLE worktree (
  id TEXT PRIMARY KEY,
  clone TEXT NOT NULL REFERENCES clone (id),
  path TEXT NOT NULL,
  slice TEXT,
  branch TEXT,
  created_at INTEGER NOT NULL,
  removed_at INTEGER
) STRICT;
CREATE INDEX worktree_clone ON worktree (clone);

CREATE TABLE branch (
  id INTEGER PRIMARY KEY,
  repo TEXT NOT NULL REFERENCES repo (id),
  name TEXT NOT NULL,
  base TEXT,
  UNIQUE (repo, name)
) STRICT;

-- Work: a thread is one piece of it, across sessions and branches.
CREATE TABLE thread (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL REFERENCES repo (id),
  title TEXT NOT NULL,
  state INTEGER NOT NULL DEFAULT 0,     -- 0 is open
  next_step TEXT,
  pr INTEGER,
  last_at INTEGER NOT NULL
) STRICT;
CREATE INDEX thread_open ON thread (last_at DESC) WHERE state = 0;
CREATE INDEX thread_repo ON thread (repo, last_at);

CREATE TABLE thread_branch (
  thread TEXT NOT NULL REFERENCES thread (id),
  branch INTEGER NOT NULL REFERENCES branch (id),
  worktree TEXT REFERENCES worktree (id),
  PRIMARY KEY (thread, branch)
) STRICT, WITHOUT ROWID;

CREATE TABLE session (
  id INTEGER PRIMARY KEY,
  host TEXT NOT NULL,
  native_id TEXT NOT NULL,
  lead INTEGER REFERENCES session (id),
  thread TEXT REFERENCES thread (id),
  started_at INTEGER,
  updated_at INTEGER,
  model TEXT,
  cwd TEXT,
  -- NULL where the host gives no number, never 0.
  input_tokens INTEGER,
  output_tokens INTEGER,
  reasoning_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  total_tokens INTEGER,
  cost_micro INTEGER,
  UNIQUE (host, native_id)
) STRICT;
CREATE INDEX session_thread ON session (thread);

-- The ledger. `id` is the ledger row's own. `line` is kept byte for byte, so
-- each clone's hash chain verifies: `line_hash` is its sha256, which the next
-- row of the clone names in `prev_hash`. Retention sets `line` to NULL and
-- keeps the row, so a pruned range never breaks the chain around it.
CREATE TABLE event (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  repo TEXT NOT NULL REFERENCES repo (id),
  clone TEXT REFERENCES clone (id),
  branch INTEGER REFERENCES branch (id),
  thread TEXT REFERENCES thread (id),
  session INTEGER REFERENCES session (id),
  type TEXT NOT NULL,
  at INTEGER NOT NULL,
  head BLOB,
  line TEXT,
  line_hash BLOB NOT NULL,
  prev_hash BLOB,
  row_hash BLOB
) STRICT;
CREATE INDEX event_branch ON event (repo, branch, at);
CREATE INDEX event_thread ON event (thread, at);
CREATE INDEX event_clone ON event (clone, seq);
CREATE INDEX event_verdict ON event (repo, head, at) WHERE type = 'verdict';

-- Projections of `event`: written in its transaction, rebuilt from it.
CREATE TABLE verdict (
  event INTEGER PRIMARY KEY REFERENCES event (seq),
  repo TEXT NOT NULL REFERENCES repo (id),
  head BLOB NOT NULL,
  patch_id BLOB,
  result TEXT NOT NULL,
  lane TEXT,
  tier TEXT,
  model TEXT,
  verifier TEXT,
  voided_by INTEGER REFERENCES event (seq)
) STRICT;
CREATE INDEX verdict_head ON verdict (repo, head);
CREATE INDEX verdict_patch ON verdict (repo, patch_id);

CREATE TABLE check_run (
  event INTEGER PRIMARY KEY REFERENCES event (seq),
  repo TEXT NOT NULL REFERENCES repo (id),
  head BLOB,
  tree BLOB,
  name TEXT NOT NULL,
  exit INTEGER,
  duration_ms INTEGER,
  log_digest BLOB
) STRICT;
CREATE INDEX check_run_tree ON check_run (repo, tree, name);
CREATE INDEX check_run_head ON check_run (repo, head, name);

CREATE TABLE decision (
  event INTEGER PRIMARY KEY REFERENCES event (seq),
  repo TEXT NOT NULL REFERENCES repo (id),
  thread TEXT REFERENCES thread (id),
  kind TEXT NOT NULL,                   -- decision | ruling
  text TEXT NOT NULL,
  superseded_by INTEGER REFERENCES event (seq)
) STRICT;
CREATE INDEX decision_repo ON decision (repo);

CREATE TABLE finding (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL REFERENCES repo (id),
  thread TEXT REFERENCES thread (id),
  state TEXT NOT NULL,
  claim TEXT NOT NULL,
  event INTEGER REFERENCES event (seq)
) STRICT;
CREATE INDEX finding_repo ON finding (repo, state);

-- Files beside the database: plans, notes, captures, logs.
CREATE TABLE artifact (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL REFERENCES repo (id),
  thread TEXT REFERENCES thread (id),
  kind TEXT NOT NULL,
  path TEXT NOT NULL,                   -- relative to the store's directory
  title TEXT,
  digest BLOB,
  pinned INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX artifact_repo ON artifact (repo, kind, updated_at);
CREATE INDEX artifact_digest ON artifact (digest);

CREATE TABLE note (
  artifact TEXT PRIMARY KEY REFERENCES artifact (id),
  body TEXT NOT NULL
) STRICT;

CREATE TABLE handoff (
  thread TEXT NOT NULL REFERENCES thread (id),
  at INTEGER NOT NULL,
  brief TEXT NOT NULL,
  next_step TEXT,
  event INTEGER REFERENCES event (seq),
  PRIMARY KEY (thread, at)
) STRICT, WITHOUT ROWID;

-- Short-lived state, counters and bookkeeping.
CREATE TABLE lease (
  resource TEXT PRIMARY KEY,
  owner_session TEXT NOT NULL,
  pid INTEGER,
  pid_start TEXT,                       -- against a reused pid
  expires_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE metric (
  day INTEGER NOT NULL,                 -- days since 1970-01-01
  name TEXT NOT NULL,
  a TEXT NOT NULL DEFAULT '',
  b TEXT NOT NULL DEFAULT '',
  count INTEGER NOT NULL,
  sum REAL NOT NULL DEFAULT 0,
  buckets BLOB,
  PRIMARY KEY (day, name, a, b)
) STRICT, WITHOUT ROWID;

CREATE TABLE import_mark (
  source TEXT PRIMARY KEY,
  offset INTEGER NOT NULL,
  rows INTEGER NOT NULL,
  sha256 BLOB
) STRICT, WITHOUT ROWID;

-- Decisions, next steps and titles. The text stays in its own table; `kind`
-- and `ref` say which row a hit is.
CREATE VIRTUAL TABLE search USING fts5 (
  text, repo UNINDEXED, thread UNINDEXED, kind UNINDEXED, ref UNINDEXED,
  content = '', contentless_delete = 1, contentless_unindexed = 1
);
