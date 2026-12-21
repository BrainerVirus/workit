// #1047 step 0: the Claude Code reader of index.db (docs/specs/index-db.md).
// A fixture projects dir (test/fixtures/index-db/claude-projects) with two
// sessions, one with a subagent transcript, copied per test so appends stay local.
import { afterEach, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { readTail } from "@/packages/workit-core/src/store/index-db/claude-code";
import { indexDbFile, openIndexDb } from "@/packages/workit-core/src/store/index-db/schema";
import {
  listSessions,
  syncIndex,
  type SessionSummary,
} from "@/packages/workit-core/src/store/index-db/sync";

const FIXTURE = path.resolve(import.meta.dir, "../../fixtures/index-db/claude-projects");
const LEAD = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const CANARY = "WORKIT-CANARY-7f3a9c";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const setup = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-index-cc-"));
  dirs.push(root);
  const projects = path.join(root, "projects");
  cpSync(FIXTURE, projects, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    WORKIT_STATE_DIR: path.join(root, "state"),
    WORKIT_CLAUDE_PROJECTS_DIR: projects,
    WORKIT_CODEX_DIR: path.join(root, "no-codex"),
    WORKIT_OPENCODE_DATA_DIR: path.join(root, "no-opencode"),
  };
  return { env, transcript: path.join(projects, "-home-dev-proj", `${LEAD}.jsonl`) };
};

const sync = (env: NodeJS.ProcessEnv) => {
  const store = openIndexDb(env);
  try {
    const hosts = syncIndex(store, env);
    return {
      read: hosts.find((host) => host.host === "claude-code")?.read,
      sessions: listSessions(store),
    };
  } finally {
    store.close();
  }
};

const byId = (sessions: SessionSummary[], id: string): SessionSummary => {
  const found = sessions.find((session) => session.id === id);
  if (!found) throw new Error(`no session ${id} in ${sessions.map((s) => s.id).join(", ")}`);
  return found;
};

const assistantLine = (id: string, minute: number, usage: number) =>
  `${JSON.stringify({
    type: "assistant",
    sessionId: LEAD,
    cwd: "/home/dev/proj",
    timestamp: `2026-12-01T11:${String(minute).padStart(2, "0")}:00.000Z`,
    message: {
      id,
      model: "claude-opus-5-5",
      content: [{ type: "text", text: "more" }],
      usage: {
        input_tokens: usage,
        output_tokens: usage,
        cache_read_input_tokens: usage,
        cache_creation_input_tokens: usage,
      },
    },
  })}\n`;

test("Given two fixture sessions, one with a subagent, When the index syncs, Then each lists its deduped token totals and counters and the subagent names its lead", () => {
  const { env } = setup();
  const { sessions } = sync(env);
  expect(sessions.map((session) => session.id).toSorted()).toEqual(
    ["agent-a1", LEAD, OTHER].toSorted(),
  );

  const lead = byId(sessions, LEAD);
  // msg_A1 is written twice (one line per content block): counted once.
  expect(lead.tokens).toEqual({
    input: 16,
    output: 29,
    reasoning: null,
    cacheRead: 303,
    cacheWrite: 54,
    total: 402,
  });
  expect(lead).toMatchObject({
    host: "claude-code",
    lead: null,
    subagent: false,
    model: "claude-opus-5-5",
    cwd: "/home/dev/proj",
    branch: "feature/x",
    startedMs: Date.parse("2026-12-01T10:00:00.000Z"),
    updatedMs: Date.parse("2026-12-01T10:05:00.000Z"),
    costMicro: null,
    toolCalls: 2,
    workitCalls: 1,
    hookDenials: 1,
    refusals: 1,
    handoffs: 0,
    refusalCodes: { grant_required: 1 },
  });
  // The other session's assistant asks the person to run a command in their terminal.
  expect(byId(sessions, OTHER).handoffs).toBe(1);

  expect(byId(sessions, OTHER).tokens).toMatchObject({ input: 100, output: 200, total: 300 });
  expect(byId(sessions, "agent-a1")).toMatchObject({
    lead: LEAD,
    subagent: true,
    model: "claude-sonnet-5",
    toolCalls: 1,
    workitCalls: 0,
    tokens: { input: 2, output: 3, cacheRead: 4, cacheWrite: 5, total: 14 },
  });
});

test("Given a synced fixture, When 3 lines are appended to one transcript, Then the next sync parses only those bytes and the totals grow by exactly them", () => {
  const { env, transcript } = setup();
  const first = sync(env);
  const before = byId(first.sessions, LEAD);
  expect(first.read).toBeGreaterThan(0);

  const appended =
    assistantLine("msg_A4", 1, 1) + assistantLine("msg_A5", 2, 2) + assistantLine("msg_A6", 3, 3);
  appendFileSync(transcript, appended);
  const second = sync(env);
  expect(second.read).toBe(Buffer.byteLength(appended));
  const after = byId(second.sessions, LEAD);
  expect(after.tokens.input).toBe((before.tokens.input ?? 0) + 6);
  expect(after.tokens.total).toBe(before.tokens.total + 24);
  expect(after.updatedMs).toBe(Date.parse("2026-12-01T11:03:00.000Z"));
  expect(byId(second.sessions, OTHER)).toEqual(byId(first.sessions, OTHER));

  // Nothing new: nothing parsed.
  expect(sync(env).read).toBe(0);
});

test("Given a hook-deny result of a Workit command that names a code and `Retry as`, When it is indexed, Then it adds 1 hook denial and 0 refusals", () => {
  const { env, transcript } = setup();
  const before = byId(sync(env).sessions, LEAD);
  const base = { sessionId: LEAD, cwd: "/home/dev/proj", timestamp: "2026-12-01T11:00:00.000Z" };
  const lines = [
    {
      ...base,
      type: "assistant",
      message: {
        id: "msg_H1",
        model: "claude-opus-5-5",
        content: [
          {
            type: "tool_use",
            id: "toolu_h",
            name: "Bash",
            input: { command: "workit check test | tail" },
          },
        ],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    {
      ...base,
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_h",
            content:
              "PreToolUse:Bash hook error: workit exit-pipe: branch_policy_denied.\nRetry as: workit check test",
            is_error: true,
          },
        ],
      },
    },
  ];
  appendFileSync(transcript, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  const after = byId(sync(env).sessions, LEAD);
  expect(after.hookDenials).toBe((before.hookDenials ?? 0) + 1);
  expect(after.refusals).toBe(before.refusals);
  expect(after.refusalCodes).toEqual(before.refusalCodes);
  expect(after.workitCalls).toBe((before.workitCalls ?? 0) + 1);
});

test("Given a torn last line, When the index syncs, Then it waits for the rest of the line and counts it once whole, and a repeat of the last message id is not counted twice", () => {
  const { env, transcript } = setup();
  const before = byId(sync(env).sessions, LEAD);

  const whole = assistantLine("msg_A7", 7, 10);
  const cut = 40;
  appendFileSync(transcript, whole.slice(0, cut));
  const torn = sync(env);
  expect(torn.read).toBe(0);
  expect(byId(torn.sessions, LEAD).tokens.total).toBe(before.tokens.total);

  // The rest of the line, then a second line of the same message (another content block).
  appendFileSync(transcript, whole.slice(cut) + assistantLine("msg_A7", 8, 10));
  const healed = byId(sync(env).sessions, LEAD);
  expect(healed.tokens.total).toBe(before.tokens.total + 40);

  appendFileSync(transcript, assistantLine("msg_A7", 9, 10));
  expect(byId(sync(env).sessions, LEAD).tokens.total).toBe(before.tokens.total + 40);
});

test("Given a transcript replaced by a shorter file, When the index syncs, Then the session is counted again from the start", () => {
  const { env, transcript } = setup();
  sync(env);
  const lines = readFileSync(transcript, "utf8").split("\n");
  writeFileSync(transcript, `${lines.slice(0, 2).join("\n")}\n`);
  const lead = byId(sync(env).sessions, LEAD);
  expect(lead.tokens.total).toBe(180);
  expect(lead.toolCalls).toBe(0);
  expect(lead.refusals).toBe(0);
  expect(lead.refusalCodes).toEqual({});
});

test("Given a transcript replaced in place by different lines of a larger or equal size, When the index syncs, Then the session is counted again from the start, not from the old watermark", () => {
  const { env, transcript } = setup();
  const first = byId(sync(env).sessions, LEAD);
  const lines = readFileSync(transcript, "utf8").split("\n").filter(Boolean);
  // Same inode (truncate and rewrite), different first bytes: its lines in reverse, then again.
  const replaced = lines.toReversed();
  writeFileSync(transcript, `${replaced.join("\n")}\n`);
  const sameSize = byId(sync(env).sessions, LEAD);
  expect(sameSize.tokens.total).toBe(first.tokens.total);
  expect(sameSize.toolCalls).toBe(first.toolCalls);
  // Then a larger rewrite that again starts differently: the original order, twice.
  writeFileSync(transcript, `${[...lines, ...lines].join("\n")}\n`);
  const larger = byId(sync(env).sessions, LEAD);
  // Every message id repeats, so a parse from the start counts each once: the totals stay put.
  expect(larger.tokens.total).toBe(first.tokens.total);
  expect(larger.toolCalls).toBe(2 * first.toolCalls!);
});

test("Given a transcript still under 256 bytes, When it grows, Then the next sync reads only the appended bytes (the first-bytes check compares the same span)", () => {
  const { env, transcript } = setup();
  const small = path.join(path.dirname(transcript), "33333333-3333-4333-8333-333333333333.jsonl");
  const first = `${JSON.stringify({ type: "user", timestamp: "2026-12-03T00:00:00.000Z" })}\n`;
  writeFileSync(small, first);
  expect(first.length).toBeLessThan(256);
  sync(env);
  const appended = `${JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-03T00:00:01.000Z",
    message: {
      id: "msg_C1",
      model: "claude-opus-5-5",
      content: [],
      usage: { input_tokens: 7, output_tokens: 3 },
    },
  })}\n`;
  appendFileSync(small, appended);
  const grown = sync(env);
  expect(grown.read).toBe(Buffer.byteLength(appended));
  expect(byId(grown.sessions, "33333333-3333-4333-8333-333333333333").tokens.total).toBe(10);
});

test("Given an index read by an older reader version, When it syncs, Then every transcript still on disk is read again from the start, and a session whose transcript is gone keeps its row", () => {
  const { env, transcript } = setup();
  const first = sync(env);
  // The host pruned one transcript since: only the index remembers that session.
  rmSync(path.join(path.dirname(transcript), `${OTHER}.jsonl`));
  const store = openIndexDb(env);
  try {
    // An older reader's counts: a doubled total and an older version mark.
    store.write((db) => {
      db.run("UPDATE sessions SET total_tokens = total_tokens * 2");
      db.run("UPDATE meta SET value = '1' WHERE key = 'reader_version'");
    });
  } finally {
    store.close();
  }
  const again = sync(env);
  expect(again.read).toBeGreaterThan(0);
  expect(byId(again.sessions, LEAD).tokens.total).toBe(byId(first.sessions, LEAD).tokens.total);
  expect(byId(again.sessions, OTHER).tokens.total).toBe(
    2 * byId(first.sessions, OTHER).tokens.total,
  );
  // Same version: nothing is read again.
  expect(sync(env).read).toBe(0);
});

const TWIN = "44444444-4444-4444-8444-444444444444";
/** A transcript line as the host writes it: `entrypoint` names what started the session. */
const from = (entrypoint: string, line: string) =>
  `${JSON.stringify({ ...JSON.parse(line), entrypoint })}\n`;

test("Given transcripts from OpenCode, the CLI and one whose tool input names an opencode entrypoint, When the index syncs, Then only OpenCode's own copy is left out", () => {
  const { env, transcript } = setup();
  const dir = path.dirname(transcript);
  // The first lines carry no entrypoint (a queue operation), as in a real transcript.
  const queued = `${JSON.stringify({ type: "queue-operation", timestamp: "2026-12-01T11:00:00.000Z" })}\n`;
  writeFileSync(
    path.join(dir, `${TWIN}.jsonl`),
    queued + from("opencode", assistantLine("msg_T1", 1, 10)),
  );
  writeFileSync(path.join(dir, "cli.jsonl"), from("cli", assistantLine("msg_T2", 1, 10)));
  const nested = JSON.parse(assistantLine("msg_T3", 1, 10));
  nested.message.content = [
    { type: "tool_use", id: "t", name: "Edit", input: { entrypoint: "opencode" } },
  ];
  writeFileSync(path.join(dir, "nested.jsonl"), `${JSON.stringify(nested)}\n`);

  const { sessions } = sync(env);
  // The fixture's own transcripts have no entrypoint field: still Claude Code's.
  expect(sessions.map((session) => session.id).toSorted()).toEqual(
    [LEAD, OTHER, "agent-a1", "cli", "nested"].toSorted(),
  );
  // The twin is not parsed again, and stays out.
  const again = sync(env);
  expect(again.read).toBe(0);
  expect(again.sessions).toHaveLength(5);
});

test("Given a twin indexed as a Claude Code lead by an older reader, When the index syncs, Then its row, refusals and watermark are gone and its subagent keeps its own row", () => {
  const { env, transcript } = setup();
  sync(env);
  const lines = readFileSync(transcript, "utf8").split("\n").filter(Boolean);
  writeFileSync(transcript, lines.map((line) => from("opencode", line)).join(""));
  const store = openIndexDb(env);
  try {
    store.write((db) => db.run("UPDATE meta SET value = '2' WHERE key = 'reader_version'"));
    syncIndex(store, env);
    const sessions = listSessions(store);
    expect(sessions.map((session) => session.id).toSorted()).toEqual(
      [OTHER, "agent-a1"].toSorted(),
    );
    expect(store.db.get("SELECT count(*) AS n FROM session_refusals")?.n).toBe(0);
    expect(store.db.get("SELECT count(*) AS n FROM sources")?.n).toBe(2);
  } finally {
    store.close();
  }
});

test("Given a transcript indexed before a line named its entrypoint, When a line naming OpenCode is appended, Then the session is dropped", () => {
  const { env, transcript } = setup();
  const file = path.join(path.dirname(transcript), `${TWIN}.jsonl`);
  writeFileSync(file, assistantLine("msg_T1", 1, 10));
  expect(byId(sync(env).sessions, TWIN).tokens.total).toBe(40);
  appendFileSync(file, from("opencode", assistantLine("msg_T2", 2, 10)));
  expect(sync(env).sessions.map((session) => session.id)).not.toContain(TWIN);
});

test("Given a transcript holding a canary secret in user text, tool input and tool output, When it is indexed, Then index.db and its -wal and -shm never hold the canary", () => {
  const { env, transcript } = setup();
  const source = readFileSync(transcript, "utf8");
  // The fixture really carries it in all three places.
  expect(source).toContain(`the token is ${CANARY}`);
  expect(source).toContain(`workit pr create --token ${CANARY}`);
  expect(source).toContain(`grant_required: pr create needs a grant (${CANARY})`);

  const store = openIndexDb(env);
  const file = indexDbFile(env);
  const files = [file, `${file}-wal`, `${file}-shm`];
  try {
    syncIndex(store, env);
    expect(listSessions(store).length).toBe(3);
    // While open, the new pages sit in the WAL.
    expect(statSync(`${file}-wal`).size).toBeGreaterThan(0);
    for (const name of files)
      if (existsSync(name)) expect(readFileSync(name).includes(CANARY), name).toBe(false);
  } finally {
    store.close();
  }
  for (const name of files)
    if (existsSync(name)) expect(readFileSync(name).includes(CANARY), name).toBe(false);
});

// #1061: one line spanning many read chunks, read with a 1 KiB chunk.
const bigLine = (id: string, usage: number, bytes: number) => {
  const line = assistantLine(id, 2, usage);
  return line.replace('"text":"more"', `"text":"${"x".repeat(bytes - line.length + 4)}"`);
};
const writeTranscript = (lines: string[]) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-index-cc-big-"));
  dirs.push(dir);
  const file = path.join(dir, `${LEAD}.jsonl`);
  writeFileSync(file, lines.join(""));
  return { file, size: statSync(file).size };
};

test("Given a line 20 read chunks long, When it is indexed, Then its chunks are joined once (bytes copied stay linear in the line) and it counts", () => {
  const big = bigLine("msg_big", 1000, 20 * 1024);
  expect(Buffer.byteLength(big)).toBe(20 * 1024);
  const { file, size } = writeTranscript([
    assistantLine("msg_a", 1, 10),
    big,
    assistantLine("msg_c", 3, 7),
  ]);
  let copied = 0;
  const concat = Buffer.concat;
  const spy = spyOn(Buffer, "concat").mockImplementation((list, length) => {
    const joined = concat(list, length);
    copied += joined.length;
    return joined;
  });
  try {
    const { delta, end } = readTail(file, 0, size, null, { chunk: 1024, maxLine: 64 * 1024 });
    expect(end).toBe(size);
    expect(delta.input).toBe(1017);
  } finally {
    spy.mockRestore();
  }
  // Joined once at its newline: the line's bytes, never a re-copy per chunk (~210 KiB).
  expect(copied).toBeLessThanOrEqual(20 * 1024);
  expect(copied).toBeGreaterThan(19 * 1024);
});

test("Given a line over the line cap, When it is indexed, Then it is skipped unparsed, the offset moves past it and the lines after it still count", () => {
  const { file, size } = writeTranscript([
    assistantLine("msg_a", 1, 10),
    bigLine("msg_big", 1000, 20 * 1024),
    assistantLine("msg_c", 3, 7),
  ]);
  const { delta, end } = readTail(file, 0, size, null, { chunk: 1024, maxLine: 8 * 1024 });
  expect(end).toBe(size);
  expect(delta.input).toBe(17);
  expect(delta.updated).toBe(Date.parse("2026-12-01T11:03:00.000Z"));
});
