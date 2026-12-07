-- An OpenCode opencode.db session_v2 table (the columns Workit reads plus
-- text it must never copy), a lead session and one subagent child.
CREATE TABLE `session_v2` (
  `id` text PRIMARY KEY,
  `project_id` text NOT NULL,
  `parent_id` text,
  `slug` text NOT NULL,
  `directory` text NOT NULL,
  `title` text,
  `cost` real DEFAULT 0 NOT NULL,
  `tokens_input` integer DEFAULT 0 NOT NULL,
  `tokens_output` integer DEFAULT 0 NOT NULL,
  `tokens_reasoning` integer DEFAULT 0 NOT NULL,
  `tokens_cache_read` integer DEFAULT 0 NOT NULL,
  `tokens_cache_write` integer DEFAULT 0 NOT NULL,
  `model` text,
  `time_created` integer NOT NULL,
  `time_updated` integer NOT NULL
);
CREATE TABLE `part` (`id` text PRIMARY KEY, `session_id` text NOT NULL, `data` text NOT NULL);
INSERT INTO `session_v2` VALUES
  ('ses_lead', 'prj', NULL, 'lead', '/home/dev/proj', 'Secret WORKIT-CANARY-7f3a9c', 1.25, 1000, 2000, 300, 40000, 5000, '{"id":"opus","providerID":"anthropic"}', 1796000000000, 1796000900000),
  ('ses_child', 'prj', 'ses_lead', 'child', '/home/dev/proj', 'child', 0.5, 10, 20, 0, 400, 50, '{"id":"sonnet","providerID":"anthropic"}', 1796000100000, 1796000200000);
INSERT INTO `part` VALUES ('prt_1', 'ses_lead', '{"text":"WORKIT-CANARY-7f3a9c"}');
