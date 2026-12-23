// Two syncs of index.db at once, and a sync killed part way (audit S7): Claude
// Code counts are added to a session, so each transcript byte must be added
// once whatever the order. A child process runs the real sync and stops at a
// named point of its n-th write until it is released or killed.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { openIndexDb } from "@/packages/workit-core/src/store/index-db/schema";
import {
  listSessions,
  syncIndex,
  type SessionSummary,
} from "@/packages/workit-core/src/store/index-db/sync";
import type { ThreadsStore } from "@/packages/workit-core/src/store/threads/store";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

setDefaultTimeout(spawnHeavyTimeout());

const FIXTURE = path.resolve(import.meta.dir, "../../fixtures/index-db/claude-projects");
const SOURCE = path.resolve(import.meta.dir, "../../../packages/workit-core/src/store/index-db");
const LEAD = "11111111-1111-4111-8111-111111111111";
/** The fixture's lead session, counted once (claude-code.test.ts spells its parts out). */
const LEAD_TOTAL = 402;

const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) await kill(child);
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const setup = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-index-race-"));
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
  const project = path.join(projects, "-home-dev-proj");
  return { root, env, project, transcript: path.join(project, `${LEAD}.jsonl`) };
};

const withStore = <T>(env: NodeJS.ProcessEnv, use: (store: ThreadsStore) => T): T => {
  const store = openIndexDb(env);
  try {
    return use(store);
  } finally {
    store.close();
  }
};

const sync = (env: NodeJS.ProcessEnv): SessionSummary[] =>
  withStore(env, (store) => {
    syncIndex(store, env);
    return listSessions(store);
  });

/** Runs `between` once, just before the next write of `store` takes the lock. */
const beforeNextWrite = (store: ThreadsStore, between: () => void): void => {
  const write = store.write;
  store.write = (body) => {
    store.write = write;
    between();
    return write(body);
  };
};

const totalOf = (sessions: SessionSummary[], id: string): number | undefined =>
  sessions.find((session) => session.id === id)?.tokens.total;

/** One assistant line of 4 x `usage` tokens. */
const line = (id: string, usage: number, extra: Record<string, unknown> = {}) =>
  `${JSON.stringify({
    ...extra,
    type: "assistant",
    timestamp: "2026-12-01T11:00:00.000Z",
    message: {
      id,
      model: "claude-opus-5-5",
      content: [{ type: "tool_use", id: `toolu_${id}`, name: "Read", input: {} }],
      usage: {
        input_tokens: usage,
        output_tokens: usage,
        cache_read_input_tokens: usage,
        cache_creation_input_tokens: usage,
      },
    },
  })}\n`;

const CHILD = `
  import { existsSync, writeFileSync } from "node:fs";
  import { openIndexDb } from ${JSON.stringify(path.join(SOURCE, "schema.ts"))};
  import { listSessions, syncIndex } from ${JSON.stringify(path.join(SOURCE, "sync.ts"))};
  const { HOLD_AT, HOLD_READY, HOLD_GO } = process.env;
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const reach = (point) => {
    if (point !== HOLD_AT) return;
    writeFileSync(HOLD_READY, "");
    while (!existsSync(HOLD_GO)) Atomics.wait(cell, 0, 0, 5);
  };
  const store = openIndexDb(process.env);
  const write = store.write;
  let count = 0;
  store.write = (body) => {
    const n = ++count;
    reach("before " + n);
    const result = write((db) => {
      const value = body(db);
      reach("inside " + n);
      return value;
    });
    reach("after " + n);
    return result;
  };
  syncIndex(store, process.env);
  const sessions = listSessions(store);
  store.close();
  console.log(JSON.stringify(sessions));
`;

const closed = (child: ChildProcess): Promise<void> =>
  new Promise((done) => {
    if (child.exitCode !== null || child.signalCode !== null) done();
    else child.once("close", () => done());
  });
const kill = async (child: ChildProcess): Promise<void> => {
  child.kill("SIGKILL");
  await closed(child);
};

/** Starts a real sync in its own process and answers once it stopped at `at`. */
const heldSync = async (env: NodeJS.ProcessEnv, root: string, at: string) => {
  const dir = mkdtempSync(path.join(root, "hold-"));
  const ready = path.join(dir, "ready");
  const go = path.join(dir, "go");
  const child = spawn(process.execPath, ["-e", CHILD], {
    env: {
      ...process.env,
      PATH: process.env.PATH,
      ...env,
      HOLD_AT: at,
      HOLD_READY: ready,
      HOLD_GO: go,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  while (!existsSync(ready)) {
    if (child.exitCode !== null) throw new Error(`the sync never reached "${at}": ${err}`);
    await new Promise((done) => setTimeout(done, 5));
  }
  return {
    child,
    release: async (): Promise<SessionSummary[]> => {
      const end = new Promise<void>((done) => child.once("close", () => done()));
      writeFileSync(go, "");
      await end;
      if (child.exitCode !== 0) throw new Error(err);
      return JSON.parse(out) as SessionSummary[];
    },
  };
};

test("Given two processes that both read the same new part of a transcript, When both write it, Then the counts equal one sync's", async () => {
  const { root, env, transcript } = setup();
  const before = sync(env);
  expect(totalOf(before, LEAD)).toBe(LEAD_TOTAL);
  appendFileSync(transcript, line("msg_R1", 10));

  const first = await heldSync(env, root, "before 1");
  const second = await heldSync(env, root, "before 1");
  await first.release();
  const after = await second.release();

  expect(totalOf(after, LEAD)).toBe(LEAD_TOTAL + 40);
  expect(after.find((session) => session.id === LEAD)?.toolCalls).toBe(3);
  expect(sync(env)).toEqual(after);
});

test("Given a second sync that read further than the first, When the first commits before it, Then the second still lists every line once", async () => {
  const { root, env, transcript } = setup();
  sync(env);
  appendFileSync(transcript, line("msg_R1", 10));
  const first = await heldSync(env, root, "before 1");
  appendFileSync(transcript, line("msg_R2", 100));
  const second = await heldSync(env, root, "before 1");
  await first.release();

  expect(totalOf(await second.release(), LEAD)).toBe(LEAD_TOTAL + 440);
});

test("Given a sync about to add a transcript's new part, When another sync finds an older reader version and starts the index again, Then the old counts are not kept under the new part", () => {
  const { env, transcript } = setup();
  sync(env);
  withStore(env, (store) =>
    store.write((db) => db.run("UPDATE sessions SET total_tokens = total_tokens * 2")),
  );
  appendFileSync(transcript, line("msg_R1", 10));
  withStore(env, (store) => {
    beforeNextWrite(store, () =>
      // What resetStaleIndex commits: every watermark gone, the rows still there.
      withStore(env, (other) => other.write((db) => db.exec("DELETE FROM sources"))),
    );
    syncIndex(store, env);
    expect(totalOf(listSessions(store), LEAD)).toBe(LEAD_TOTAL + 40);
  });
});

test("Given a sync about to drop OpenCode's copy of a session, When another sync drops it first and gives its row id to a new session, Then the new session stays", () => {
  const { env, project } = setup();
  sync(env);
  const twin = path.join(project, "twin.jsonl");
  writeFileSync(twin, line("msg_T1", 1));
  expect(totalOf(sync(env), "twin")).toBe(4);
  appendFileSync(twin, line("msg_T2", 1, { entrypoint: "opencode" }));

  withStore(env, (store) => {
    beforeNextWrite(store, () => {
      sync(env);
      writeFileSync(path.join(project, "later.jsonl"), line("msg_L1", 5));
      expect(totalOf(sync(env), "later")).toBe(20);
    });
    syncIndex(store, env);
    const sessions = listSessions(store);
    expect(totalOf(sessions, "later")).toBe(20);
    expect(totalOf(sessions, "twin")).toBeUndefined();
  });
});

test("Given counts an earlier version doubled, When the next sync runs, Then they are counted again from the transcript", () => {
  const { env } = setup();
  const right = sync(env);
  withStore(env, (store) =>
    store.write((db) => {
      db.run("UPDATE sessions SET total_tokens = total_tokens * 2, tool_calls = tool_calls * 2");
      // The last version whose syncs could add the same part twice.
      db.run("UPDATE meta SET value = '3' WHERE key = 'reader_version'");
    }),
  );
  expect(sync(env)).toEqual(right);
});

// A first sync writes once for the reader version, then once per transcript (three).
test.each(["inside 1", "after 1", "inside 2", "after 2", "inside 3", "after 4"])(
  "Given a first sync killed %s, When the next sync runs, Then the counts are right",
  async (at) => {
    const { root, env } = setup();
    const { child } = await heldSync(env, root, at);
    await kill(child);
    const sessions = sync(env);
    expect(totalOf(sessions, LEAD)).toBe(LEAD_TOTAL);
    expect(sessions.map((session) => session.tokens.total).toSorted((a, b) => a - b)).toEqual([
      14, 300, 402,
    ]);
  },
);

test.each(["before 1", "inside 1", "after 1"])(
  "Given a sync of an appended part killed %s, When the next sync runs, Then the part is counted once",
  async (at) => {
    const { root, env, transcript } = setup();
    sync(env);
    appendFileSync(transcript, line("msg_R1", 10));
    const { child } = await heldSync(env, root, at);
    await kill(child);
    expect(totalOf(sync(env), LEAD)).toBe(LEAD_TOTAL + 40);
  },
);
