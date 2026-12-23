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
-- One repository per remote. Forks share a root commit, so that one is no proof by itself.
CREATE UNIQUE INDEX repo_alias_remote ON repo_alias (value) WHERE kind = 'remote';
CREATE INDEX repo_alias_value ON repo_alias (kind, value);

CREATE TABLE clone (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL REFERENCES repo (id),
  machine TEXT NOT NULL,
  common_dir TEXT NOT NULL,             -- the resolved git common dir
  folder TEXT,                          -- which directory that is, whatever its path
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

-- Where rows come from: each ledger file is one, and so is the per-user file
-- of verdicts shared across repositories, which has no repository of its own.
-- `rows` and `bytes` say how far it is imported.
CREATE TABLE source (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,                   -- ledger | mirror | sets | …
  place TEXT NOT NULL,                  -- a clone's id, a remote, a path
  repo TEXT REFERENCES repo (id),
  clone TEXT REFERENCES clone (id),
  rows INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  sha256 BLOB,
  UNIQUE (kind, place)
) STRICT;

-- The ledger: every line of every source, in its order (`nr`, from 1, blank
-- lines not counted). One id may be in several sources: the verdict mirror
-- copies a verdict into other ledgers, and a set verdict has its verdict's id.
-- Inside a source the first line with an id is the row. A line written again
-- is `repeated`, one that is no row is `damaged`: both stay, and no query for
-- rows returns them.
--
-- `line` is kept byte for byte (a BLOB when it is no UTF-8), so each source's
-- hash chain verifies: `line_hash` is the sha256 the ledger takes of the line,
-- which a later row of the source names in `prev_hash`. Retention sets `line`
-- to NULL and keeps the row, so a pruned range never breaks the chain.
CREATE TABLE event (
  seq INTEGER PRIMARY KEY,
  source INTEGER NOT NULL REFERENCES source (id),
  nr INTEGER NOT NULL,
  fault TEXT CHECK (fault IN ('repeated', 'damaged')),
  id TEXT,
  repo TEXT REFERENCES repo (id),
  branch INTEGER REFERENCES branch (id),
  thread TEXT REFERENCES thread (id),
  session INTEGER REFERENCES session (id),
  type TEXT,
  at INTEGER,                           -- NULL when the line gives no time
  head BLOB,
  pr INTEGER,
  fanout TEXT,
  mirrored INTEGER NOT NULL DEFAULT 0,  -- copied from the verdict mirror
  line ANY,
  line_hash BLOB NOT NULL,
  prev_hash BLOB,
  row_hash BLOB,
  UNIQUE (source, nr),
  CHECK (fault IS 'damaged' OR (id IS NOT NULL AND type IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX event_id ON event (source, id) WHERE fault IS NULL;
CREATE INDEX event_any_id ON event (id) WHERE fault IS NULL;
-- One for each way the ledger is asked (ledger-queries.ts). By time and not by
-- `seq`: the ledgers of a repository's clones are imported one after another.
CREATE INDEX event_repo ON event (repo, at) WHERE fault IS NULL;
CREATE INDEX event_type ON event (repo, type, at) WHERE fault IS NULL;
CREATE INDEX event_branch ON event (repo, branch, at) WHERE fault IS NULL;
CREATE INDEX event_head ON event (repo, head, type) WHERE fault IS NULL AND head IS NOT NULL;
CREATE INDEX event_pr ON event (repo, pr, at) WHERE fault IS NULL AND pr IS NOT NULL;
CREATE INDEX event_fanout ON event (repo, fanout, at) WHERE fault IS NULL AND fanout IS NOT NULL;
CREATE INDEX event_thread ON event (thread, at) WHERE thread IS NOT NULL;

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

-- Decisions, next steps and titles. The text stays in its own table; `kind`
-- and `ref` say which row a hit is.
CREATE VIRTUAL TABLE search USING fts5 (
  text, repo UNINDEXED, thread UNINDEXED, kind UNINDEXED, ref UNINDEXED,
  content = '', contentless_delete = 1, contentless_unindexed = 1
);
