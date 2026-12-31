// A machine with one session of each host, for the tests of the words (docs/specs/session-words.md).
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { collectWords } from "@/packages/workit-core/src/store/index-db/collect";
import { openIndexDb } from "@/packages/workit-core/src/store/index-db/schema";
import { findWords, wordsOf } from "@/packages/workit-core/src/store/index-db/words";
import type { ThreadsStore } from "@/packages/workit-core/src/store/threads/store";

export const DAY = 86_400_000;
export const CLAUDE = "11111111-1111-4111-8111-111111111111";
export const HELPER = "agent-a1";
export const CODEX = "019a0000-0000-7000-8000-000000000001";
/** Two days ago, on a full second. */
export const START = Math.floor(Date.now() / 1000) * 1000 - 2 * DAY;
const iso = (at: number): string => new Date(at).toISOString();
const lines = (rows: readonly object[]): string =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join("");

export const makeWorld = () => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-words-")));
  const repo = path.join(root, "work", "shop");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: process.env.PATH,
    HOME: root,
    WORKIT_STATE_DIR: path.join(root, "state"),
    WORKIT_CONFIG_DIR: path.join(root, "config"),
    WORKIT_CLAUDE_PROJECTS_DIR: path.join(root, "claude"),
    WORKIT_CODEX_DIR: path.join(root, "codex"),
    WORKIT_OPENCODE_DATA_DIR: path.join(root, "opencode"),
  };
  delete env.WORKIT_CONFIG;
  for (const dir of ["config", "claude/shop", "codex", "opencode"])
    mkdirSync(path.join(root, dir), { recursive: true });
  mkdirSync(path.join(repo, ".git", "workit", "ledger"), { recursive: true });
  const transcript = path.join(root, "claude", "shop", `${CLAUDE}.jsonl`);
  const ledger = path.join(repo, ".git", "workit", "ledger", "ledger.jsonl");

  /** Lines of Claude Code: each part is what a real one has besides its text. */
  const claude = {
    typed: (text: string, at = START, more: object = {}) => ({
      type: "user",
      origin: { kind: "human" },
      promptSource: "typed",
      entrypoint: "cli",
      cwd: repo,
      timestamp: iso(at),
      message: { role: "user", content: text },
      ...more,
    }),
    answer: (text: string, at = START, more: object = {}) => ({
      type: "assistant",
      entrypoint: "cli",
      cwd: repo,
      timestamp: iso(at),
      message: {
        id: `msg_${at}`,
        model: "opus",
        content: [
          { type: "thinking", thinking: "THOUGHT" },
          { type: "text", text },
          { type: "tool_use", id: "t1", name: "Bash", input: { command: "TOOL-INPUT" } },
        ],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
      ...more,
    }),
  };

  const opencodeFile = path.join(root, "opencode", "opencode.db");
  const opencode = (use: (db: Database) => void): void => {
    const db = new Database(opencodeFile);
    db.exec("PRAGMA journal_mode = WAL");
    use(db);
    db.close();
  };
  opencode((db) =>
    db.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, model TEXT,
        time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL,
        time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
        type TEXT NOT NULL, data TEXT NOT NULL);`),
  );
  const session = (id: string, parent: string | null = null, directory = repo): void =>
    opencode((db) =>
      db
        .query(
          'INSERT INTO session_v2 (id, parent_id, directory, model, time_created, time_updated) VALUES (?, ?, ?, \'{"id":"opus"}\', ?, ?)',
        )
        .run(id, parent, directory, START, START),
    );
  /** One message; `parts` are `[type, text]`, and `data` replaces what a finished one has. */
  const message = (
    id: string,
    seq: number,
    type: string,
    data: object,
    parts: [string, string][] = [],
    at = START + seq * 1000,
  ): void =>
    opencode((db) => {
      const key = `${id}-${seq}`;
      db.query("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        key,
        id,
        type,
        seq,
        at,
        at,
        JSON.stringify(data),
      );
      parts.forEach(([kind, text], ordinal) =>
        db
          .query("INSERT INTO session_part VALUES (?, ?, ?, ?, ?)")
          .run(key, id, ordinal, kind, JSON.stringify({ type: kind, text })),
      );
    });

  const rollout = path.join(root, "codex", "rollout-1.jsonl");
  const codexThread = (id = CODEX, source = "cli", file = rollout, cwd = repo): void => {
    const db = new Database(path.join(root, "codex", "state_5.sqlite"));
    db.exec(
      "CREATE TABLE IF NOT EXISTS threads (id TEXT, rollout_path TEXT, updated_at INTEGER, cwd TEXT, model TEXT, source TEXT)",
    );
    db.query("INSERT INTO threads VALUES (?, ?, ?, ?, 'sol', ?)").run(
      id,
      file,
      START / 1000,
      cwd,
      source,
    );
    db.close();
  };
  const codex = {
    typed: (text: string, at = START) => ({
      timestamp: iso(at),
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: { type: "UserMessage", content: [{ type: "text", text }] },
      },
    }),
    answer: (text: string, at = START) => ({
      timestamp: iso(at),
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
    }),
    turn: (cwd: string, at = START) => ({
      timestamp: iso(at),
      type: "turn_context",
      payload: { cwd, model: "sol" },
    }),
    output: (text: string, at = START) => ({
      timestamp: iso(at),
      type: "response_item",
      payload: { type: "function_call_output", output: text },
    }),
  };

  /** A folder of no workspace. */
  const blog = path.join(root, "home", "blog");
  mkdirSync(blog, { recursive: true });
  const setting = (sessionWords: unknown): void =>
    writeFileSync(path.join(root, "config", "config.json"), JSON.stringify({ sessionWords }));
  /** `acme` is left out: the folder `work` with the repository, or what `entry` says (`glob` below the root). */
  const leaveOut = ({ glob = "work/**", ...entry }: { glob?: string; remotes?: string[] } = {}) => {
    writeFileSync(
      path.join(root, "config", "workspaces.json"),
      JSON.stringify({ workspaces: [{ name: "acme", glob: `${root}/${glob}`, ...entry }] }),
    );
    setting({ except: ["acme"] });
  };
  /** An OpenCode session that begins with the messages of `origin`. */
  const fork = (id: string, origin: string, directory: string): void => {
    session(id, null, directory);
    opencode((db) => {
      const has = db.query(
        "SELECT 1 FROM pragma_table_info('session_v2') WHERE name = 'fork_session_id'",
      );
      if (!has.get()) db.exec("ALTER TABLE session_v2 ADD COLUMN fork_session_id TEXT");
      db.query("UPDATE session_v2 SET fork_session_id = ? WHERE id = ?").run(origin, id);
    });
  };
  /** The file of a helper of the Claude Code session, with one report. */
  const claudeHelper = (text: string, cwd: string, id = HELPER): string => {
    const dir = path.join(path.dirname(transcript), CLAUDE, "subagents");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.jsonl`);
    writeFileSync(file, lines([claude.answer(text, START, { isSidechain: true, cwd })]));
    return file;
  };
  /** A worktree of the repository outside of it, as git writes it. */
  const worktree = (name: string): string => {
    const dir = path.join(root, "trees", name);
    const git = path.join(repo, ".git", "worktrees", name);
    mkdirSync(dir, { recursive: true });
    mkdirSync(git, { recursive: true });
    writeFileSync(path.join(git, "commondir"), "../..\n");
    writeFileSync(path.join(git, "gitdir"), `${path.join(dir, ".git")}\n`);
    writeFileSync(path.join(git, "HEAD"), "ref: refs/heads/x\n");
    writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(dir, ".git"), `gitdir: ${git}\n`);
    return dir;
  };

  const withStore = <T>(use: (store: ThreadsStore) => T): T => {
    const store = openIndexDb(env);
    try {
      return use(store);
    } finally {
      store.close();
    }
  };

  return {
    root,
    repo,
    env,
    transcript,
    ledger,
    lines,
    claude,
    session,
    message,
    opencode,
    rollout,
    codexThread,
    codex,
    pack: (file: string, rows: readonly object[]) =>
      writeFileSync(`${file}.zst`, zstdCompressSync(Buffer.from(lines(rows)))),
    decision: (what: string, by: object, at = START) => ({
      type: "decision",
      at: iso(at),
      what,
      why: `because ${what}`,
      actor: by,
    }),
    config: setting,
    blog,
    leaveOut,
    fork,
    claudeHelper,
    worktree,
    withStore,
    collect: (options?: Parameters<typeof collectWords>[1]) => collectWords(env, options),
    words: (host: "claude-code" | "codex" | "opencode", id: string): string[] =>
      withStore((store) => wordsOf(store, host, id).map(({ kind, text }) => `${kind}: ${text}`)),
    find: (query: string, filter: Parameters<typeof findWords>[1] = {}, limit = 20) =>
      withStore((store) => findWords(store, { ...filter, query }, limit)),
  };
};
export type World = ReturnType<typeof makeWorld>;
