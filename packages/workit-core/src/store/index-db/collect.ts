// The words that the numbers' readers do not pass on their way (docs/specs/session-words.md): the messages of
// OpenCode, the rollouts of Codex, and the decisions and findings that Workit recorded. Only the detached
// `workit gc --auto` runs this: a bounded time, one short transaction for each session. What a session has is
// written together with how far it was read, and adding it twice changes nothing, so a kill or a second run at
// the same moment does no harm.
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream";
import { createZstdDecompress } from "node:zlib";
import { TaskReader } from "../../core/task-read";
import { cloneResolver, eachLine, type Clone } from "../../stats/ledgers";
import type { ThreadsStore } from "../threads/store";
import { codexDir, newestState } from "./codex";
import { hash48 } from "./hash";
import { opencodeDataDir } from "./opencode";
import { columnsOf, openReadOnly } from "./read-only";
import { hostId, openIndexDb, sessionRow, type SessionHost } from "./schema";
import { readIndexSettings } from "./settings";
import { syncIndex } from "./sync";
import {
  dropOldWords,
  keeper,
  offNotice,
  typedText,
  wordsSetting,
  type Keeper,
  type Word,
} from "./words";

type Take = (
  store: ThreadsStore,
  env: NodeJS.ProcessEnv,
  words: Keeper,
  isLate: () => boolean,
) => Promise<void>;

/** Takes one after the other while there is time. One that cannot be read never keeps the others out. */
const takeEach = async <T>(
  all: Iterable<T>,
  isLate: () => boolean,
  take: (each: T) => void | Promise<void>,
): Promise<void> => {
  for (const each of all) {
    if (isLate()) return;
    try {
      await take(each);
    } catch {
      // Its mark did not move, so the next run tries it again.
    }
  }
};

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

// ---------------------------------------------------------------------------
// OpenCode: `session_message` and the text parts of `session_part`, by each session's own count of messages

/** An answer that nobody finished in this time never will be: its host was stopped. */
const ABANDONED_MS = 60 * 60_000;

type OpencodeMessage = {
  text?: unknown;
  metadata?: { displayText?: unknown; automation?: unknown; sessionOrigin?: unknown };
};

/** What the person typed: without the text of the quotes and files they added, and not what a program sent. */
const typedInOpencode = ({ text, metadata = {} }: OpencodeMessage): string =>
  metadata.automation || metadata.sessionOrigin
    ? ""
    : typedText(textOf(metadata.displayText ?? text));

const takeOpencode: Take = async (store, env, words, isLate) => {
  const file = path.join(opencodeDataDir(env), "opencode.db");
  if (!fs.existsSync(file)) return;
  const source = openReadOnly(file);
  try {
    if (!columnsOf(source, "session_part").has("data")) return;
    const sessions = source.all(
      `SELECT s.id, s.parent_id, s.directory, m.seq FROM session_v2 s JOIN
         (SELECT session_id, max(seq) AS seq FROM session_message GROUP BY session_id) m ON m.session_id = s.id`,
    );
    await takeEach(
      sessions,
      isLate,
      ({ id: native, parent_id: parent, directory, seq: newest }) => {
        const known = store.db.get(
          "SELECT words_seq FROM sessions WHERE host = $host AND native_id = $native",
          { host: hostId("opencode"), native },
        );
        const from = Number(known?.words_seq ?? -1);
        if (from >= Number(newest)) return;
        const found: Word[] = [];
        let seq = from;
        const rows = source.all(
          `SELECT m.seq, m.type, m.time_created, m.time_updated, CASE m.type WHEN 'user' THEN m.data END AS typed,
           m.data ->> '$.time.completed' AS completed, p.data ->> '$.text' AS answer
         FROM session_message m LEFT JOIN session_part p ON p.message_id = m.id AND p.type = 'text'
         WHERE m.session_id = $native AND m.seq > $from ORDER BY m.seq, p.ordinal`,
          { native, from },
        );
        for (const row of rows) {
          const isAnswer = row.type === "assistant";
          const isOpen = isAnswer && row.completed === null;
          if (isOpen && Date.now() - Number(row.time_updated) < ABANDONED_MS) break;
          const at = Number(row.time_created);
          if (isAnswer)
            found.push({
              at,
              kind: parent === null ? "answer" : "report",
              text: textOf(row.answer),
            });
          // A helper's messages are its lead's.
          if (row.typed !== null && parent === null)
            found.push({
              at,
              kind: "typed",
              text: typedInOpencode(JSON.parse(String(row.typed)) as OpencodeMessage),
            });
          seq = Number(row.seq);
        }
        if (seq === from) return;
        store.write((db) => {
          const id = sessionRow(db, "opencode", String(native));
          words.keep(db, id, found, [String(directory)]);
          db.run("UPDATE sessions SET words_seq = $seq WHERE id = $id", { id, seq });
        });
      },
    );
  } finally {
    source.close();
  }
};

// ---------------------------------------------------------------------------
// Codex: the rollout of each thread, a JSONL file that Codex packs with zstd once it is old

/** Each full line of a rollout behind the byte `from` (of the unpacked text), and the byte after it. */
const linesFrom = async function* (file: string, from: number): AsyncGenerator<[Buffer, number]> {
  const isPacked = file.endsWith(".zst");
  // An error of either stream ends the loop below with it.
  const bytes = isPacked
    ? pipeline(fs.createReadStream(file), createZstdDecompress(), () => {})
    : fs.createReadStream(file, { start: from });
  let end = isPacked ? 0 : from;
  let begun: Buffer[] = [];
  for await (const chunk of bytes as AsyncIterable<Buffer>) {
    let start = 0;
    for (let at = chunk.indexOf(0x0a); at >= 0; at = chunk.indexOf(0x0a, start)) {
      const rest = chunk.subarray(start, at);
      const line = begun.length ? Buffer.concat([...begun, rest]) : rest;
      begun = [];
      end += line.length + 1;
      start = at + 1;
      if (end > from) yield [line, end];
    }
    begun.push(chunk.subarray(start));
  }
};

type RolloutLine = {
  timestamp?: unknown;
  payload?: {
    type?: unknown;
    role?: unknown;
    message?: unknown;
    content?: { type?: unknown; text?: unknown }[];
    item?: { type?: unknown; content?: { text?: unknown }[] };
  };
};

const CODEX_MARKS = ['"output_text"', '"UserMessage"', '"user_message"'];

/** An answer, or what the person typed as Codex itself says it, without the text it put in. */
const codexWord = (raw: Buffer, isHelper: boolean, isProgram: boolean): Word | null => {
  // Most lines are tool output: they are never made a string.
  if (!CODEX_MARKS.some((mark) => raw.includes(mark))) return null;
  const { timestamp, payload = {} } = JSON.parse(raw.toString("utf8")) as RolloutLine;
  const at = Date.parse(textOf(timestamp));
  const join = (content: { text?: unknown }[] = []): string =>
    content.map(({ text }) => textOf(text)).join("\n");
  if (payload.type === "message" && payload.role === "assistant")
    return { at, kind: isHelper ? "report" : "answer", text: join(payload.content) };
  if (isHelper || isProgram) return null;
  if (payload.type === "user_message")
    return { at, kind: "typed", text: typedText(textOf(payload.message)) };
  return payload.item?.type === "UserMessage"
    ? { at, kind: "typed", text: typedText(join(payload.item.content)) }
    : null;
};

const takeCodex: Take = async (store, env, words, isLate) => {
  const file = newestState(codexDir(env));
  if (file === undefined) return;
  const source = openReadOnly(file);
  try {
    const has = columnsOf(source, "threads");
    if (!has.has("rollout_path")) return;
    const threads = source.all(
      `SELECT id, rollout_path, cwd, ${has.has("source") ? "source" : "'' AS source"} FROM threads`,
    );
    await takeEach(threads, isLate, async (thread) => {
      const plain = String(thread.rollout_path).replace(/\.zst$/u, "");
      const rollout = [plain, `${plain}.zst`].find((each) => fs.existsSync(each));
      if (!rollout) return;
      const { ino: inode, size } = fs.statSync(rollout);
      const key = hash48(plain);
      const known = store.db.get("SELECT inode, size, offset FROM sources WHERE path_hash = $key", {
        key,
      });
      if (known && Number(known.inode) === inode && Number(known.size) === size) return;
      const isShorter = rollout === plain && size < Number(known?.offset ?? 0);
      let offset = isShorter ? 0 : Number(known?.offset ?? 0);
      const from = String(thread.source);
      const found: Word[] = [];
      for await (const [line, end] of linesFrom(rollout, offset)) {
        offset = end;
        const word = codexWord(line, from.startsWith('{"subagent"'), from === "exec");
        if (word) found.push(word);
      }
      store.write((db) => {
        const id = sessionRow(db, "codex", String(thread.id));
        words.keep(db, id, found, [String(thread.cwd)]);
        db.run(
          `INSERT INTO sources (path_hash, session_id, inode, size, offset) VALUES ($key, $id, $inode, $size, $offset)
           ON CONFLICT (path_hash) DO UPDATE SET inode = excluded.inode, size = excluded.size, offset = excluded.offset`,
          { key, id, inode, size, offset },
        );
      });
    });
  } finally {
    source.close();
  }
};

// ---------------------------------------------------------------------------
// Workit's own records: decisions and rulings of the ledger, decisions and findings of the tasks

/** A record that was begun before the last look may have been written after it. */
const OVERLAP_MS = 60_000;

const HOST_OF: Record<string, SessionHost> = {
  claude_code: "claude-code",
  codex_cli: "codex",
  opencode: "opencode",
};

/** `host` is unknown when the CLI recorded it: it names itself, and the session by its id. */
type Recorded = { host: SessionHost | "unknown"; session: string; word: Word };

const sessionOf = ({ host, session }: Recorded): string => `${host} ${session}`;

/** `null` when no session of a host recorded it. */
const recorded = (
  by: { host?: unknown; session?: unknown },
  kind: "decision" | "finding",
  at: unknown,
  texts: unknown[],
): Recorded | null => {
  const host = HOST_OF[textOf(by.host)] ?? "unknown";
  // A helper's id behind its lead's: `<lead>:<helper>`.
  const session = textOf(by.session).split(":").at(-1);
  // The CLI writes `cli` for a person in a terminal, outside any session.
  return session && session !== "cli"
    ? {
        host,
        session,
        word: {
          at: Date.parse(textOf(at)),
          kind,
          text: texts.map(textOf).filter(Boolean).join("\n"),
        },
      }
    : null;
};

const ledgerRecords = (file: string): (Recorded | null)[] => {
  const found: (Recorded | null)[] = [];
  eachLine(file, (line) => {
    if (!line.includes('"type":"decision"') && !line.includes('"type":"ruling"')) return;
    try {
      const row = JSON.parse(line) as Record<string, unknown> & { actor?: object };
      found.push(recorded(row.actor ?? {}, "decision", row.at, [row.what, row.why]));
    } catch {
      // A torn last line: it is whole at the next look.
    }
  });
  return found;
};

const taskRecords = (top: string, since: number): (Recorded | null)[] => {
  const reader = new TaskReader(top);
  const listed = reader.listStoreIndex();
  if (!listed.ok) return [];
  return listed.data
    .filter(({ updatedAt }) => Date.parse(updatedAt) >= since)
    .flatMap(({ id }) => {
      const task = reader.readStoreTask(id);
      if (!task.ok || !task.data) return [];
      const by = ({ session }: { session: unknown }) => {
        const { host, handle } = Object(session) as { host?: unknown; handle?: unknown };
        return { host, session: handle };
      };
      return [
        ...task.data.decisions.map(({ provenance, recordedAt, data }) =>
          recorded(by(provenance), "decision", recordedAt, [
            data.binding.presented,
            data.binding.statedChoice?.text ?? data.response,
          ]),
        ),
        ...task.data.findings.map(({ provenance, recordedAt, data }) =>
          recorded(by(provenance), "finding", recordedAt, [data.claim, data.consequence]),
        ),
      ];
    });
};

const takeRecords: Take = async (store, _env, words, isLate) => {
  const cloneOf = cloneResolver();
  const clones = new Set<Clone>();
  for (const { cwd } of store.db.all("SELECT DISTINCT cwd FROM sessions WHERE cwd IS NOT NULL")) {
    const clone = cloneOf(String(cwd));
    if (clone && fs.existsSync(path.join(clone.common, "workit"))) clones.add(clone);
  }
  await takeEach(clones, isLate, ({ common, ledger }) => {
    const top = path.basename(common) === ".git" ? path.dirname(common) : common;
    const repo = hash48(common);
    const now = Date.now();
    const last = store.db.get("SELECT read_ms FROM records WHERE repo = $repo", { repo })?.read_ms;
    const since = Number(last ?? 0) - OVERLAP_MS;
    const found = [
      ...(ledger && fs.statSync(ledger).mtimeMs >= since ? ledgerRecords(ledger) : []),
      ...taskRecords(top, since),
    ].filter((each) => each !== null && each.word.at >= since) as Recorded[];
    for (const key of new Set(found.map(sessionOf))) {
      const group = found.filter((each) => sessionOf(each) === key);
      store.write((db) => {
        const [{ host, session: native }] = group;
        const known =
          host === "unknown" &&
          db.get("SELECT id FROM sessions WHERE native_id = $native ORDER BY host DESC", {
            native,
          });
        const id = known ? Number(known.id) : sessionRow(db, host, native);
        db.run("UPDATE sessions SET cwd = COALESCE(cwd, $top) WHERE id = $id", { id, top });
        words.keep(
          db,
          id,
          group.map(({ word }) => word),
          [top],
        );
      });
    }
    store.write((db) =>
      db.run(
        "INSERT INTO records (repo, read_ms) VALUES ($repo, $now) ON CONFLICT (repo) DO UPDATE SET read_ms = excluded.read_ms",
        { repo, now },
      ),
    );
  });
};

/**
 * One run in the background: the numbers and words that are new, for at most `budgetMs`, then what is
 * too old goes. Answers a line for the person, or null.
 */
export const collectWords = async (
  env: NodeJS.ProcessEnv,
  { budgetMs = 30_000, now = Date.now() }: { budgetMs?: number; now?: number } = {},
): Promise<string | null> => {
  const end = Date.now() + budgetMs;
  const isLate = (): boolean => Date.now() >= end;
  const store = openIndexDb(env);
  try {
    const notice = offNotice(store, env);
    const words = keeper(store, env, now);
    if (wordsSetting(env) !== "off") {
      syncIndex(store, env, isLate);
      const { disabledHosts } = readIndexSettings(store);
      const takes: [SessionHost | null, Take][] = [
        ["opencode", takeOpencode],
        ["codex", takeCodex],
        [null, takeRecords],
      ];
      for (const [host, take] of takes) {
        if (isLate() || (host && disabledHosts.includes(host))) continue;
        try {
          await take(store, env, words, isLate);
        } catch {
          // Its store cannot be opened now: the others go on.
        }
      }
    }
    dropOldWords(store, now);
    return notice;
  } finally {
    store.close();
  }
};
