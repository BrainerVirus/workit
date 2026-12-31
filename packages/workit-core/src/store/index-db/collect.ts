// The words that the numbers' readers do not pass on their way (docs/specs/session-words.md): the messages of
// OpenCode, the rollouts of Codex, and the decisions and findings that Workit recorded. Only the detached
// `workit gc --auto` runs this: a bounded time, one short transaction for each session. What a session has is
// written together with how far it was read, and adding it twice changes nothing, so a kill or a second run at
// the same moment does no harm.
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream";
import { createZstdDecompress } from "node:zlib";
import { typedText } from "../../hooks/prompt-text";
import { cloneResolver, eachLine, topOf, type Clone } from "../../stats/ledgers";
import type { SqlRow } from "../threads/sqlite";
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
  erase,
  keeper,
  wordsNotice,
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

/** Each session behind its lead or its origin, so that it is known where that one was. */
const leadsFirst = (rows: SqlRow[], leadOf: (row: SqlRow) => string | null): SqlRow[] => {
  const left = new Map(rows.map((row) => [String(row.id), row]));
  const ordered: SqlRow[] = [];
  const add = (row: SqlRow): void => {
    if (!left.delete(String(row.id))) return;
    const lead = left.get(leadOf(row) ?? "");
    if (lead) add(lead);
    ordered.push(row);
  };
  rows.forEach(add);
  return ordered;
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

type Place = { location?: { directory?: unknown } };
type OpencodeMove = Place & { previous?: Place };
/** A session that goes on in another folder. */
const foldersOfMove = ({ location, previous }: OpencodeMove): string[] =>
  [location, previous?.location].map((each) => textOf(each?.directory)).filter(Boolean);

const takeOpencode: Take = async (store, env, words, isLate) => {
  const file = path.join(opencodeDataDir(env), "opencode.db");
  if (!fs.existsSync(file)) return;
  const source = openReadOnly(file);
  try {
    if (!columnsOf(source, "session_part").has("data")) return;
    const has = columnsOf(source, "session_v2").has("fork_session_id") ? "s." : "NULL AS ";
    const sessions = source.all(
      `SELECT s.id, s.parent_id, ${has}fork_session_id, s.directory, m.seq FROM session_v2 s JOIN
         (SELECT session_id, max(seq) AS seq FROM session_message GROUP BY session_id) m ON m.session_id = s.id`,
    );
    const before = (row: SqlRow) => {
      const id = row.parent_id ?? row.fork_session_id;
      return id === null ? null : String(id);
    };
    await takeEach(leadsFirst(sessions, before), isLate, (session) => {
      const native = String(session.id);
      const parent = session.parent_id === null ? null : String(session.parent_id);
      const fork = session.fork_session_id === null ? null : String(session.fork_session_id);
      const folders = [String(session.directory)];
      const known = store.db.get(
        `SELECT words_seq, EXISTS (SELECT 1 FROM places WHERE session = id AND path = $path) AS is_placed
           FROM sessions WHERE host = $host AND native_id = $native`,
        { host: hostId("opencode"), native, path: path.resolve(folders[0]) },
      );
      const from = Number(known?.words_seq ?? -1);
      const hasMore = from < Number(session.seq);
      // A fork is looked at each time: its origin may be left out since.
      if (!hasMore && known?.is_placed && fork === null) return;
      const found: Word[] = [];
      let seq = from;
      const onRow = (row: SqlRow): boolean => {
        const isAnswer = row.type === "assistant";
        const isOpen = isAnswer && row.completed === null;
        if (isOpen && Date.now() - Number(row.time_updated) < ABANDONED_MS) return true;
        const at = Number(row.time_created);
        if (isAnswer)
          found.push({ at, kind: parent === null ? "answer" : "report", text: textOf(row.answer) });
        // A helper's messages are its lead's.
        if (row.type === "user" && parent === null)
          found.push({
            at,
            kind: "typed",
            text: typedInOpencode(JSON.parse(String(row.data)) as OpencodeMessage),
          });
        if (row.type === "location-switched")
          folders.push(...foldersOfMove(JSON.parse(String(row.data)) as OpencodeMove));
        seq = Number(row.seq);
        return false;
      };
      if (hasMore)
        source.each(
          `SELECT m.seq, m.type, m.time_created, m.time_updated,
             CASE WHEN m.type IN ('user', 'location-switched') THEN m.data END AS data,
             CASE m.type WHEN 'assistant' THEN m.data ->> '$.time.completed' END AS completed, p.data ->> '$.text' AS answer
           FROM session_message m LEFT JOIN session_part p ON p.message_id = m.id AND p.type = 'text'
           WHERE m.session_id = $native AND m.seq > $from ORDER BY m.seq, p.ordinal`,
          { native, from },
          onRow,
        );
      store.write((db) => {
        const id = sessionRow(db, "opencode", native);
        db.run("UPDATE sessions SET words_seq = $seq WHERE id = $id", { id, seq });
        const lead = parent === null ? undefined : sessionRow(db, "opencode", parent);
        const origin = fork === null ? undefined : sessionRow(db, "opencode", fork);
        words.take(db, id, { folders, words: found, lead, from: origin });
      });
    });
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
  type?: unknown;
  timestamp?: unknown;
  payload?: {
    type?: unknown;
    role?: unknown;
    cwd?: unknown;
    message?: unknown;
    content?: { type?: unknown; text?: unknown }[];
    item?: { type?: unknown; content?: { text?: unknown }[] };
  };
};

const CODEX_MARKS = ['"output_text"', '"UserMessage"', '"user_message"', '"turn_context"'];
/** Most lines are tool output: they are never made a string. */
const codexLine = (raw: Buffer): RolloutLine =>
  CODEX_MARKS.some((mark) => raw.includes(mark))
    ? (JSON.parse(raw.toString("utf8")) as RolloutLine)
    : {};

/** An answer, or what the person typed as Codex itself says it, without the text it put in. */
const codexWord = (
  { timestamp, payload = {} }: RolloutLine,
  isHelper: boolean,
  isProgram: boolean,
): Word | null => {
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

/** The thread that started this one: `{"subagent":{"thread_spawn":{"parent_thread_id":"…"}}}`. */
const codexLead = ({ source }: SqlRow): string | null => {
  const found = /"parent_thread_id":"([^"]+)"/u.exec(String(source));
  return found && String(source).startsWith('{"subagent"') ? found[1] : null;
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
    await takeEach(leadsFirst(threads, codexLead), isLate, async (thread) => {
      const plain = String(thread.rollout_path).replace(/\.zst$/u, "");
      const rollout = [plain, `${plain}.zst`].find((each) => fs.existsSync(each));
      if (!rollout) return;
      const { ino: inode, size } = fs.statSync(rollout);
      const key = hash48(plain);
      const known = store.db.get("SELECT inode, size, offset FROM sources WHERE path_hash = $key", {
        key,
      });
      if (known && Number(known.inode) === inode && Number(known.size) === size) return;
      let offset = Number(known?.offset ?? 0);
      const from = String(thread.source);
      const found: Word[] = [];
      const folders = new Set([String(thread.cwd)]);
      for await (const [raw, end] of linesFrom(rollout, offset)) {
        offset = end;
        const line = codexLine(raw);
        // A turn may run in another folder than the thread.
        if (line.type === "turn_context" && line.payload?.cwd)
          folders.add(textOf(line.payload.cwd));
        const word = codexWord(line, from.startsWith('{"subagent"'), from === "exec");
        if (word) found.push(word);
      }
      const parent = codexLead(thread);
      store.write((db) => {
        const id = sessionRow(db, "codex", String(thread.id));
        const lead = parent === null ? undefined : sessionRow(db, "codex", parent);
        words.take(db, id, { folders: [...folders], words: found, lead });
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
type Recorded = { host: SessionHost | "unknown"; session: string; lead?: string; word: Word };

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
  const [session, lead] = textOf(by.session).split(":").toReversed();
  // The CLI writes `cli` for a person in a terminal, outside any session.
  return session && session !== "cli"
    ? {
        host,
        session,
        lead,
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

type TaskRecord = {
  provenance?: { session?: { host?: unknown; handle?: unknown } | null };
  recordedAt?: unknown;
  data?: {
    claim?: unknown;
    consequence?: unknown;
    disposition?: unknown;
    binding?: { presented?: unknown; statedChoice?: { text?: unknown } | null };
    response?: unknown;
  };
};

/** Each decision and finding in `value`, however deep: a change of a task, or the whole task where its log was made short. */
const recordsIn = (value: unknown): (Recorded | null)[] => {
  if (typeof value !== "object" || value === null) return [];
  const { provenance, recordedAt, data } = value as TaskRecord;
  if (!recordedAt || !data) return Object.values(value).flatMap(recordsIn);
  const by = { host: provenance?.session?.host, session: provenance?.session?.handle };
  // A check has a claim too, but nothing to decide about it.
  if (data.disposition)
    return [recorded(by, "finding", recordedAt, [data.claim, data.consequence])];
  const { presented, statedChoice } = data.binding ?? {};
  return presented
    ? [recorded(by, "decision", recordedAt, [presented, statedChoice?.text ?? data.response])]
    : [];
};

/** Read from the logs line by line: to load the tasks takes some hundred MB. */
const taskRecords = (common: string, since: number): (Recorded | null)[] => {
  const tasks = path.join(common, "workit", "tasks");
  if (!fs.existsSync(tasks)) return [];
  const found: (Recorded | null)[] = [];
  for (const task of fs.readdirSync(tasks)) {
    const log = path.join(tasks, task, "events.jsonl");
    if ((fs.statSync(log, { throwIfNoEntry: false })?.mtimeMs ?? 0) < since) continue;
    eachLine(log, (line) => {
      if (!line.includes('"disposition":') && !line.includes('"presented":')) return;
      try {
        found.push(...recordsIn(JSON.parse(line)));
      } catch {
        // A torn last line: it is whole at the next look.
      }
    });
  }
  return found;
};

const takeRecords: Take = async (store, _env, words, isLate) => {
  const cloneOf = cloneResolver();
  const clones = new Set<Clone>();
  for (const { cwd } of store.db.all("SELECT DISTINCT cwd FROM sessions WHERE cwd IS NOT NULL")) {
    const clone = cloneOf(String(cwd));
    if (clone && fs.existsSync(path.join(clone.common, "workit"))) clones.add(clone);
  }
  await takeEach(clones, isLate, ({ common, ledger }) => {
    const top = topOf(common);
    const repo = hash48(common);
    const now = Date.now();
    const last = store.db.get("SELECT read_ms FROM records WHERE repo = $repo", { repo })?.read_ms;
    const since = Number(last ?? 0) - OVERLAP_MS;
    const found = [
      ...(ledger && fs.statSync(ledger).mtimeMs >= since ? ledgerRecords(ledger) : []),
      ...taskRecords(common, since),
    ].filter((each) => each !== null && each.word.at >= since) as Recorded[];
    for (const key of new Set(found.map(sessionOf))) {
      const group = found.filter((each) => sessionOf(each) === key);
      store.write((db) => {
        const [{ host, session, lead }] = group;
        const rowOf = (native: string): number => {
          const known =
            host === "unknown" &&
            db.get("SELECT id FROM sessions WHERE native_id = $native ORDER BY host DESC", {
              native,
            });
          return known ? Number(known.id) : sessionRow(db, host, native);
        };
        const id = rowOf(session);
        db.run("UPDATE sessions SET cwd = COALESCE(cwd, $top) WHERE id = $id", { id, top });
        words.take(db, id, {
          folders: [top],
          words: group.map(({ word }) => word),
          lead: lead === undefined ? undefined : rowOf(lead),
        });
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
  const setting = wordsSetting(env);
  const store = openIndexDb(env);
  try {
    // Half saved or wrong: nothing is taken in and nothing is noted until it can be read.
    if (setting === "unknown") return null;
    if (setting === "off") keeper(store, env, now);
    else {
      syncIndex(store, env, isLate);
      const words = keeper(store, env, now);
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
    erase(store);
    return wordsNotice(store, env);
  } finally {
    store.close();
  }
};
