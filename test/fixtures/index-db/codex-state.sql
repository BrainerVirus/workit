-- A Codex state_<N>.sqlite threads table from an older Codex: no git_branch
-- and no created_at_ms / updated_at_ms columns.
CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  rollout_path TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  cwd TEXT NOT NULL,
  title TEXT NOT NULL,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  first_user_message TEXT NOT NULL DEFAULT '',
  model TEXT
);
INSERT INTO threads VALUES
  ('019a0000-0000-7000-8000-000000000001', '/home/dev/.codex/sessions/r1.jsonl.zst', 1796000000, 1796000600, '/home/dev/proj', 'Secret WORKIT-CANARY-7f3a9c', 12345, 'use WORKIT-CANARY-7f3a9c', 'gpt-6.2-sol'),
  ('019a0000-0000-7000-8000-000000000002', '/home/dev/.codex/sessions/r2.jsonl.zst', 1796001000, 1796001100, '/home/dev/other', 'hello', 678, 'hello', NULL);
