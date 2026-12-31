// Claude Code: `<projects>/*/<session>.jsonl` and their
// `<session>/subagents/*.jsonl`, append-only. Each file is keyed by a hash of
// its path, with its inode, size, a hash of its first bytes and a byte-offset
// watermark: a sync parses only the bytes appended since, up to the last full
// line (a torn last line waits for the next sync). A new inode, a shorter
// file or different first bytes (a file replaced in place, or a reused inode)
// is parsed again from the start. Only counters are kept: token kinds (one count per message
// id), tool calls, Workit calls, hook denials, refusal codes and hand-offs
// (assistant text asking the person to run something themselves), and the words
// of the person and the agents (words.ts). No text from a tool input or a tool
// result is stored.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { userHome } from "../../core/workit-paths.mjs";
import { isHandoffText } from "../../hooks/handoff-spool";
import type { SqlDb, SqlRow } from "../threads/sqlite";
import type { ThreadsStore } from "../threads/store";
import { hash48 } from "./hash";
import { hostId, REFUSAL_CODES, sessionRow, type RefusalCode } from "./schema";
import type { HostSync, Run } from "./sync";
import { typedText } from "../../hooks/prompt-text";
import type { Word } from "./words";

/** `WORKIT_CLAUDE_PROJECTS_DIR`, else `<CLAUDE_CONFIG_DIR or ~/.claude>/projects`. */
export const claudeProjectsDir = (env: NodeJS.ProcessEnv): string =>
  env.WORKIT_CLAUDE_PROJECTS_DIR ||
  path.join(env.CLAUDE_CONFIG_DIR || path.join(userHome(env), ".claude"), "projects");

export type Transcript = { file: string; nativeId: string; leadId?: string };

const listDir = (dir: string): fs.Dirent[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

/** Every session and subagent transcript under `root`. */
export const transcripts = (root: string): Transcript[] => {
  const found: Transcript[] = [];
  for (const project of listDir(root)) {
    if (!project.isDirectory()) continue;
    const projectDir = path.join(root, project.name);
    for (const entry of listDir(projectDir)) {
      if (entry.isFile() && entry.name.endsWith(".jsonl"))
        found.push({ file: path.join(projectDir, entry.name), nativeId: entry.name.slice(0, -6) });
      else if (entry.isDirectory()) {
        const subagents = path.join(projectDir, entry.name, "subagents");
        for (const sub of listDir(subagents))
          if (sub.isFile() && sub.name.endsWith(".jsonl"))
            found.push({
              file: path.join(subagents, sub.name),
              nativeId: sub.name.slice(0, -6),
              leadId: entry.name,
            });
      }
    }
  }
  return found;
};

/** Counters a slice of one transcript adds to its session. */
type Delta = {
  started: number | null;
  updated: number | null;
  model: string | null;
  cwd: string | null;
  branch: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  toolCalls: number;
  workitCalls: number;
  hookDenials: number;
  refusals: number;
  handoffs: number;
  codes: Map<RefusalCode, number>;
  lastMessage: number | null;
  words: Word[];
  folders: Set<string>;
};

const emptyDelta = (lastMessage: number | null): Delta => ({
  started: null,
  updated: null,
  model: null,
  cwd: null,
  branch: null,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  toolCalls: 0,
  workitCalls: 0,
  hookDenials: 0,
  refusals: 0,
  handoffs: 0,
  codes: new Map(),
  lastMessage,
  words: [],
  folders: new Set(),
});

const WORKIT_COMMAND = /\bworkit\b/u;
const HOOK_DENIAL = /hook error: workit [^:\n]+:/u;
const CODE_PATTERN =
  /\b([a-z]+(?:_[a-z]+)*_(?:denied|refused|required|mismatch|moved|failed|conflict|unsatisfied|not_bound|input))\b/gu;
const PHRASES: readonly [string, RefusalCode][] = [
  ["NEEDS_VERDICT", "NEEDS_VERDICT"],
  ["Retry as", "retry_as"],
  ["before stopping", "before_stopping"],
  ["denied by auto mode", "auto_mode_denied"],
  ["Permission for this action has been denied", "permission_refused"],
  ["Destructive or Unwanted", "destructive_or_unwanted"],
];
const KNOWN = new Set<string>(REFUSAL_CODES);
/** Cheap byte checks before a line is parsed: most transcript bytes are tool output Workit never reads. */
const PARSE_MARKERS = [
  "workit",
  "Workit",
  "auto mode",
  "Permission for this action",
  "Destructive",
];

type Block = Record<string, unknown>;
const isBlock = (value: unknown): value is Block => typeof value === "object" && value !== null;
const text = (value: unknown): string => (typeof value === "string" ? value : "");

const resultText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(isBlock)
    .map((part) => text(part.text))
    .join(" ");
};

const TIMESTAMP = /"timestamp":"([^"]+)"/u;
const CWD = /"cwd":"((?:[^"\\]|\\.)+)"/u;

const stamp = (delta: Delta, value: unknown): void => {
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(ms)) return;
  if (delta.started === null || ms < delta.started) delta.started = ms;
  if (delta.updated === null || ms > delta.updated) delta.updated = ms;
};

const addCode = (delta: Delta, code: RefusalCode): void => {
  delta.codes.set(code, (delta.codes.get(code) ?? 0) + 1);
};

/**
 * One tool result: a Workit hook denial, or else a Workit refusal (counted
 * once, with each code it names). A hook denial is never also a refusal, even
 * when its text names a code (`Retry as`).
 */
const readResult = (delta: Delta, block: Block, commands: Map<string, string>): void => {
  const content = resultText(block.content);
  if (HOOK_DENIAL.test(content)) {
    delta.hookDenials += 1;
    return;
  }
  const hits = new Set<RefusalCode>();
  let other = false;
  for (const match of content.matchAll(CODE_PATTERN))
    if (KNOWN.has(match[1])) hits.add(match[1] as RefusalCode);
    else other = true;
  for (const [phrase, code] of PHRASES) if (content.includes(phrase)) hits.add(code);
  if (hits.size === 0 && !other) return;
  const command = commands.get(text(block.tool_use_id)) ?? "";
  const fromWorkit =
    WORKIT_COMMAND.test(command) ||
    content.includes("Workit") ||
    content.slice(0, 400).includes("workit");
  const decisive =
    block.is_error === true ||
    hits.has("retry_as") ||
    hits.has("before_stopping") ||
    content.length < 3000;
  if (!fromWorkit || !decisive) return;
  delta.refusals += 1;
  for (const code of hits) addCode(delta, code);
  if (other) addCode(delta, "other");
};

const isPerson = (origin: unknown): boolean => isBlock(origin) && origin.kind === "human";

/** What the person typed in `line`: a message, or one that waited while the agent worked. */
const typedIn = (line: Block): string => {
  // A helper's first message is its lead's, and `claude -p` gets its prompt from a program.
  if (line.isSidechain === true || text(line.entrypoint).startsWith("sdk")) return "";
  if (line.type === "attachment") {
    const queued = isBlock(line.attachment) ? line.attachment : {};
    return queued.type === "queued_command" && isPerson(queued.origin)
      ? typedText(resultText(queued.prompt))
      : "";
  }
  // Older versions name no origin.
  const isOwn =
    line.origin === undefined
      ? line.isMeta !== true && line.isCompactSummary !== true && line.promptSource === undefined
      : isPerson(line.origin);
  return isOwn && isBlock(line.message) ? typedText(resultText(line.message.content)) : "";
};

const readAssistant = (
  delta: Delta,
  line: Block,
  seen: Set<number>,
  commands: Map<string, string>,
): void => {
  const message = isBlock(line.message) ? line.message : {};
  const model = text(message.model);
  if (model && model !== "<synthetic>") delta.model = model;
  const key = text(message.id) || text(line.requestId);
  const usage = isBlock(message.usage) ? message.usage : undefined;
  if (key && usage) {
    const hash = hash48(key);
    // Claude Code writes one line per content block, each with the message's usage.
    if (hash !== delta.lastMessage && !seen.has(hash)) {
      seen.add(hash);
      delta.input += Number(usage.input_tokens ?? 0) || 0;
      delta.output += Number(usage.output_tokens ?? 0) || 0;
      delta.cacheRead += Number(usage.cache_read_input_tokens ?? 0) || 0;
      delta.cacheWrite += Number(usage.cache_creation_input_tokens ?? 0) || 0;
    }
    delta.lastMessage = hash;
  }
  if (!Array.isArray(message.content)) return;
  for (const block of message.content) {
    if (isBlock(block) && block.type === "text") {
      if (isHandoffText(text(block.text))) delta.handoffs += 1;
      // What the host itself says in the agent's place, such as an error.
      if (model !== "<synthetic>")
        delta.words.push({
          at: Date.parse(text(line.timestamp)),
          kind: line.isSidechain === true ? "report" : "answer",
          text: text(block.text),
        });
      continue;
    }
    if (!isBlock(block) || block.type !== "tool_use") continue;
    delta.toolCalls += 1;
    const input = isBlock(block.input) ? block.input : {};
    const command = text(input.command);
    if (block.name === "Bash" && command) {
      commands.set(text(block.id), command);
      if (WORKIT_COMMAND.test(command)) delta.workitCalls += 1;
    }
  }
};

/** The folder of a line that is not read further. One with more than one is parsed: a tool's result may name another. */
const folderOf = (raw: string): string => {
  if (raw.indexOf('"cwd"') === raw.lastIndexOf('"cwd"'))
    return CWD.exec(raw)?.[1].replaceAll("\\\\", "\\") ?? "";
  try {
    return text((JSON.parse(raw) as Block).cwd);
  } catch {
    return "";
  }
};

/** Adds one JSONL line to `delta`. */
const readLine = (
  delta: Delta,
  raw: string,
  seen: Set<number>,
  commands: Map<string, string>,
): void => {
  const assistant = raw.includes('"type":"assistant"');
  const result = raw.includes('"tool_result"');
  const relevant =
    assistant ||
    (result && PARSE_MARKERS.some((marker) => raw.includes(marker))) ||
    (!result && (raw.includes('"type":"user"') || raw.includes('"queued_command"')));
  if (!relevant) {
    stamp(delta, TIMESTAMP.exec(raw)?.[1]);
    const cwd = folderOf(raw);
    if (cwd) delta.folders.add(cwd);
    return;
  }
  let line: unknown;
  try {
    line = JSON.parse(raw);
  } catch {
    return;
  }
  if (!isBlock(line)) return;
  stamp(delta, line.timestamp);
  if (typeof line.cwd === "string" && line.cwd) {
    delta.cwd = line.cwd;
    delta.folders.add(line.cwd);
  }
  if (typeof line.gitBranch === "string" && line.gitBranch) delta.branch = line.gitBranch;
  const typed = result || assistant ? "" : typedIn(line);
  if (typed) delta.words.push({ at: Date.parse(text(line.timestamp)), kind: "typed", text: typed });
  if (line.type === "assistant") readAssistant(delta, line, seen, commands);
  else if (line.type === "user") {
    const message = isBlock(line.message) ? line.message : {};
    if (!Array.isArray(message.content)) return;
    for (const block of message.content)
      if (isBlock(block) && block.type === "tool_result") readResult(delta, block, commands);
  }
};

const CHUNK = 1024 * 1024;
/** A longer line is skipped unparsed: no message is near that size, and parsing it means holding it whole. */
const MAX_LINE = 64 * 1024 * 1024;
/** How many leading bytes identify a transcript: its first line names the session. */
const HEAD_BYTES = 256;

/** A 48-bit hash of the file's first min(HEAD_BYTES, `upTo`) bytes: the same span on both sides of a compare. */
const headHash = (file: string, upTo: number): number => {
  const buffer = Buffer.alloc(Math.min(HEAD_BYTES, upTo));
  const fd = fs.openSync(file, "r");
  try {
    const got = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return createHash("sha256").update(buffer.subarray(0, got)).digest().readUIntBE(0, 6);
  } finally {
    fs.closeSync(fd);
  }
};

/** How readTail reads: its chunk size and the longest line it parses. */
type ReadLimits = { chunk: number; maxLine: number };

/**
 * Calls `onLine` with each full line of `file` from `offset` to `size` until it
 * answers true; returns the offset after the last full line. A line longer
 * than a chunk is kept as the list of its chunks and joined once, at its
 * newline; a line over `maxLine` is dropped as it grows and never passed on,
 * and the offset still moves past it.
 */
const eachLine = (
  file: string,
  offset: number,
  size: number,
  limits: ReadLimits,
  onLine: (raw: string) => boolean | void,
): number => {
  const fd = fs.openSync(file, "r");
  let end = offset;
  try {
    let position = offset;
    const buffer = Buffer.alloc(limits.chunk);
    // The unterminated line so far: its chunks and their byte count, or skipping once over the cap.
    let carry: Buffer[] = [];
    let carried = 0;
    let skipping = false;
    while (position < size) {
      const got = fs.readSync(fd, buffer, 0, Math.min(limits.chunk, size - position), position);
      if (got <= 0) break;
      const data = buffer.subarray(0, got);
      let start = 0;
      for (let at = data.indexOf(0x0a); at >= 0; at = data.indexOf(0x0a, start)) {
        const line = data.subarray(start, at);
        start = at + 1;
        if (!skipping && carried + line.length <= limits.maxLine) {
          // One string for each line: a string of the whole chunk stays in memory far longer.
          const raw = (carried ? Buffer.concat([...carry, line]) : line).toString("utf8");
          if (raw && onLine(raw)) return end;
        }
        end = position + start;
        carry = [];
        carried = 0;
        skipping = false;
      }
      position += got;
      carried += got - start;
      if (carried > limits.maxLine) skipping = true;
      if (skipping) carry = [];
      else if (start < got) carry.push(Buffer.from(data.subarray(start)));
    }
  } finally {
    fs.closeSync(fd);
  }
  return end;
};

/** Parses `file` from `offset` to `size`; returns the delta and the offset after the last full line. */
export const readTail = (
  file: string,
  offset: number,
  size: number,
  lastMessage: number | null,
  limits: ReadLimits = { chunk: CHUNK, maxLine: MAX_LINE },
): { delta: Delta; end: number } => {
  const delta = emptyDelta(lastMessage);
  const seen = new Set<number>();
  const commands = new Map<string, string>();
  const end = eachLine(file, offset, size, limits, (raw) => readLine(delta, raw, seen, commands));
  return { delta, end };
};

/** The entrypoint of a session OpenCode runs on the Claude Code harness. */
const OPENCODE_ENTRYPOINT = "opencode";
/** The entrypoint sits in a transcript's first lines: a small chunk usually finds it. */
const PROBE = { chunk: 64 * 1024, maxLine: MAX_LINE };

/**
 * Whether the transcript is OpenCode's own copy of a session its reader
 * already counts: the first line that names an `entrypoint` names OpenCode.
 */
const isOpencodeTwin = (file: string, size: number): boolean => {
  let entrypoint = "";
  eachLine(file, 0, size, PROBE, (raw) => {
    if (!raw.includes('"entrypoint"')) return false;
    try {
      const line: unknown = JSON.parse(raw);
      if (isBlock(line)) entrypoint = text(line.entrypoint);
    } catch {
      // Not a transcript line: the next one may name it.
    }
    return entrypoint !== "";
  });
  return entrypoint === OPENCODE_ENTRYPOINT;
};

/** Drops the Claude Code session `nativeId` with its counts and watermark, if it was indexed. */
const dropSession = (store: ThreadsStore, nativeId: string): void => {
  const find = (db: SqlDb) =>
    db.get("SELECT id FROM sessions WHERE host = $host AND native_id = $native", {
      host: hostId("claude-code"),
      native: nativeId,
    });
  if (!find(store.db)) return;
  store.write((db) => {
    // Read again under the write lock: another sync may have dropped it, and SQLite reuses a freed id.
    const row = find(db);
    if (!row) return;
    const id = Number(row.id);
    for (const table of ["session_refusals", "sources"])
      db.run(`DELETE FROM ${table} WHERE session_id = $id`, { id });
    db.run("UPDATE sessions SET lead_id = NULL WHERE lead_id = $id", { id });
    db.run("DELETE FROM sessions WHERE id = $id", { id });
  });
};

const resetSession = (db: SqlDb, id: number): void => {
  db.run(
    `UPDATE sessions SET started_ms = NULL, updated_ms = NULL, model = NULL, cwd = NULL,
       git_branch = NULL, input_tokens = 0, output_tokens = 0, cache_read_tokens = 0,
       cache_write_tokens = 0, total_tokens = 0, tool_calls = 0, workit_calls = 0,
       hook_denials = 0, refusals = 0, handoffs = 0 WHERE id = $id`,
    { id },
  );
  db.run("DELETE FROM session_refusals WHERE session_id = $id", { id });
};

const applyDelta = (db: SqlDb, id: number, delta: Delta): void => {
  const added = delta.input + delta.output + delta.cacheRead + delta.cacheWrite;
  db.run(
    `UPDATE sessions SET
       started_ms = CASE WHEN started_ms IS NULL OR $started < started_ms THEN $started ELSE started_ms END,
       updated_ms = CASE WHEN updated_ms IS NULL OR $updated > updated_ms THEN $updated ELSE updated_ms END,
       model = COALESCE($model, model), cwd = COALESCE($cwd, cwd),
       git_branch = COALESCE($branch, git_branch),
       input_tokens = COALESCE(input_tokens, 0) + $input,
       output_tokens = COALESCE(output_tokens, 0) + $output,
       cache_read_tokens = COALESCE(cache_read_tokens, 0) + $cacheRead,
       cache_write_tokens = COALESCE(cache_write_tokens, 0) + $cacheWrite,
       total_tokens = total_tokens + $added,
       tool_calls = COALESCE(tool_calls, 0) + $toolCalls,
       workit_calls = COALESCE(workit_calls, 0) + $workitCalls,
       hook_denials = COALESCE(hook_denials, 0) + $hookDenials,
       refusals = COALESCE(refusals, 0) + $refusals,
       handoffs = COALESCE(handoffs, 0) + $handoffs
     WHERE id = $id`,
    {
      id,
      started: delta.started,
      updated: delta.updated,
      model: delta.model,
      cwd: delta.cwd,
      branch: delta.branch,
      input: delta.input,
      output: delta.output,
      cacheRead: delta.cacheRead,
      cacheWrite: delta.cacheWrite,
      added,
      toolCalls: delta.toolCalls,
      workitCalls: delta.workitCalls,
      hookDenials: delta.hookDenials,
      refusals: delta.refusals,
      handoffs: delta.handoffs,
    },
  );
  for (const [code, count] of delta.codes)
    db.run(
      "INSERT INTO session_refusals (session_id, code, count) VALUES ($id, $code, $count) " +
        "ON CONFLICT (session_id, code) DO UPDATE SET count = count + excluded.count",
      { id, code: REFUSAL_CODES.indexOf(code) + 1, count },
    );
};

/** The watermark of the transcript `key`, or undefined before its first sync. */
const watermark = (db: SqlDb, key: number): SqlRow | undefined =>
  db.get("SELECT inode, size, offset, head, last_message FROM sources WHERE path_hash = $key", {
    key,
  });

/**
 * Adds what `transcript` gained since its watermark; answers the bytes
 * parsed. Null, with nothing written, when another sync moved the watermark
 * since it was read here: the counts are added to the session, so a part may
 * only go on top of the watermark it was read from.
 */
const syncTranscript = (
  store: ThreadsStore,
  transcript: Transcript,
  { sinceMs, words }: Run,
): number | null => {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(transcript.file);
  } catch {
    return 0;
  }
  if (sinceMs !== undefined && stat.mtimeMs < sinceMs) return 0;
  const key = hash48(transcript.file);
  const known = watermark(store.db, key);
  let fresh = !known || Number(known.inode) !== stat.ino || stat.size < Number(known.offset);
  if (!fresh && known && known.head !== null && Number(known.offset) > 0) {
    // The bytes under the watermark are no longer the ones read (replaced in place, inode reused).
    try {
      fresh = headHash(transcript.file, Number(known.offset)) !== Number(known.head);
    } catch {
      return 0;
    }
  }
  if (!fresh && known && stat.size === Number(known.size)) return 0;
  try {
    if (isOpencodeTwin(transcript.file, stat.size)) {
      dropSession(store, transcript.nativeId);
      return 0;
    }
  } catch {
    return 0;
  }
  const offset = fresh || !known ? 0 : Number(known.offset);
  const lastMessage =
    fresh || !known || known.last_message === null ? null : Number(known.last_message);
  const { delta, end } = readTail(transcript.file, offset, stat.size, lastMessage);
  let head: number | null = null;
  try {
    head = end > 0 ? headHash(transcript.file, end) : null;
  } catch {
    // Gone since the read: the next sync starts it again.
  }
  return store.write((db) => {
    if (!isDeepStrictEqual(watermark(db, key), known)) return null;
    const id = sessionRow(db, "claude-code", transcript.nativeId);
    if (fresh) resetSession(db, id);
    if (transcript.leadId !== undefined)
      db.run("UPDATE sessions SET lead_id = $lead, is_subagent = 1 WHERE id = $id", {
        id,
        lead: sessionRow(db, "claude-code", transcript.leadId),
      });
    applyDelta(db, id, delta);
    words.take(db, id, { folders: [...delta.folders], words: delta.words });
    db.run(
      `INSERT INTO sources (path_hash, session_id, inode, size, offset, head, last_message)
         VALUES ($key, $id, $inode, $size, $offset, $head, $last)
       ON CONFLICT (path_hash) DO UPDATE SET session_id = excluded.session_id,
         inode = excluded.inode, size = excluded.size, offset = excluded.offset,
         head = excluded.head, last_message = excluded.last_message`,
      { key, id, inode: stat.ino, size: stat.size, offset: end, head, last: delta.lastMessage },
    );
    return end - offset;
  });
};

/** Each lead before its helpers, and first the sessions with the oldest file: their host deletes them next. */
const inOrder = (all: Transcript[]): Transcript[] => {
  const oldest = new Map<string, number>();
  const leadOf = ({ leadId, nativeId }: Transcript): string => leadId ?? nativeId;
  for (const each of all) {
    const at = fs.statSync(each.file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    oldest.set(leadOf(each), Math.min(at, oldest.get(leadOf(each)) ?? at));
  }
  const ageOf = (each: Transcript): number => oldest.get(leadOf(each)) ?? 0;
  return all.toSorted(
    (a, b) =>
      ageOf(a) - ageOf(b) || Number(a.leadId !== undefined) - Number(b.leadId !== undefined),
  );
};

/**
 * Brings every transcript's session up to date; `read` is the bytes parsed.
 * A transcript not written since `sinceMs` (the retention cutoff) is skipped,
 * and one OpenCode wrote is never a Claude Code session.
 */
export const syncClaudeCode = (store: ThreadsStore, env: NodeJS.ProcessEnv, run: Run): HostSync => {
  const root = claudeProjectsDir(env);
  if (!fs.existsSync(root)) return { host: "claude-code", found: false, read: 0 };
  let read = 0;
  for (const transcript of inOrder(transcripts(root))) {
    if (run.isLate?.()) break;
    // Null means another sync committed this transcript first: go on from where it stopped.
    let added = syncTranscript(store, transcript, run);
    while (added === null) added = syncTranscript(store, transcript, run);
    read += added;
  }
  return { host: "claude-code", found: true, read };
};
