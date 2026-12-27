// #1057 step 10: tasks move into the per-clone store.db (`task`, `task_event`).
// The CLI's TaskStore imports a task on first touch and keeps its files
// complete, so hooks, in-process hosts and an older Workit still read them.
import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore, WorkitCore } from "@/packages/workit-core/src/core";
import { TaskReader } from "@/packages/workit-core/src/core/task-read";
import { success, type TaskRecord } from "@/packages/workit-core/src/core/task-contract";
import * as eventLog from "@/packages/workit-core/src/store/event-log";
import { openStoreDb, storeDbFile } from "@/packages/workit-core/src/store/clone-db/schema";
import { readTaskRow, saveTask, taskEvents } from "@/packages/workit-core/src/store/clone-db/tasks";
import { eventsFileOf, eventsOf, storeDirOf, taskDirOf } from "./store-files";
import { ref, scope } from "./task-fixtures";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const fixtureRoot = () => {
  const root = mkdtempSync(join(tmpdir(), "workit-task-db-"));
  roots.push(root);
  roots.push(storeDirOf(root));
  return root;
};

const provenance = {
  kind: "host_observed" as const,
  host: "workit_cli" as const,
  session: null,
  workerId: null,
};

/** A store that writes files only, as an older Workit, a hook or an in-process host does. */
const filesOnly = (root: string) => new TaskStore(root, { storeDb: false });
const withDb = (root: string) => new TaskStore(root, { storeDb: true });

const start = (store: TaskStore, objective: string): TaskRecord => {
  const workspace = store.readWorkspace();
  if (!workspace.ok) throw new Error(workspace.error);
  const created = store.create({
    expectedWorkspaceRevision: workspace.data?.revision ?? null,
    provenance,
    intent: { objective, scope: scope(), authorityRefs: [ref()] },
  });
  if (!created.ok) throw new Error(created.error);
  return created.data;
};

const progress = (store: TaskStore, task: TaskRecord, summary: string): TaskRecord => {
  const changed = store.mutateTask(task.id, task.revision, (current) =>
    success(null, null, { ...current, progress: { ...current.progress, summary } }),
  );
  if (!changed.ok) throw new Error(changed.error);
  return changed.data;
};

/** The task's events in store.db as [seq, id] pairs, in stored order. */
const dbEvents = (root: string, taskId: string): Array<[number, string]> => {
  const store = openStoreDb(storeDirOf(root));
  try {
    return taskEvents(store, taskId).map((event) => [event.seq, event.id]);
  } finally {
    store.close();
  }
};
const fileEvents = (root: string, taskId: string): Array<[number, string]> =>
  eventsOf(root, taskId).map((event) => [event.seq as number, event.id as string]);

test("G a task written before store.db, W the CLI first reads it, T store.db holds its events in the order and number of its events.jsonl and its files are untouched", () => {
  const root = fixtureRoot();
  const old = filesOnly(root);
  let task = start(old, "imported on first touch");
  for (const summary of ["one", "two", "three"]) task = progress(old, task, summary);
  const bytes = readFileSync(eventsFileOf(root, task.id), "utf8");
  expect(existsSync(storeDbFile(storeDirOf(root)))).toBe(false);

  expect(withDb(root).readTask(task.id)).toMatchObject({ ok: true, data: { id: task.id } });

  expect(fileEvents(root, task.id)).toHaveLength(4);
  expect(dbEvents(root, task.id)).toEqual(fileEvents(root, task.id));
  expect(readFileSync(eventsFileOf(root, task.id), "utf8")).toBe(bytes);
});

test("G two tasks and the CLI touches one, W an older Workit reads the other, T its files are complete and it was never imported", () => {
  const root = fixtureRoot();
  const old = filesOnly(root);
  const touched = start(old, "touched");
  let untouched = start(old, "never imported");
  untouched = progress(old, untouched, "still files only");
  const dir = taskDirOf(root, untouched.id);
  const before = {
    events: readFileSync(join(dir, "events.jsonl"), "utf8"),
    snapshot: readFileSync(join(dir, "snapshot.json"), "utf8"),
  };

  progress(withDb(root), touched, "through store.db");

  expect(dbEvents(root, untouched.id)).toEqual([]);
  expect(readFileSync(join(dir, "events.jsonl"), "utf8")).toBe(before.events);
  expect(readFileSync(join(dir, "snapshot.json"), "utf8")).toBe(before.snapshot);
  // TaskReader is what hooks load: no SQLite, files only.
  expect(new TaskReader(root).readTask(untouched.id)).toMatchObject({
    ok: true,
    data: { progress: { summary: "still files only" } },
  });
  // The touched task's files stay complete too.
  expect(new TaskReader(root).readTask(touched.id)).toMatchObject({
    ok: true,
    data: { progress: { summary: "through store.db" } },
  });
});

test("G an imported task, W the CLI appends an event, T store.db holds it once and `task inspect` reads it", () => {
  const root = fixtureRoot();
  const store = withDb(root);
  const task = start(store, "new events");
  expect(dbEvents(root, task.id)).toEqual(fileEvents(root, task.id));

  progress(store, task, "stored once");
  // Later reads do not store it again.
  withDb(root).readTask(task.id);
  withDb(root).listTasks();

  const events = dbEvents(root, task.id);
  expect(events).toHaveLength(2);
  expect(events).toEqual(fileEvents(root, task.id));
  const inspected = new WorkitCore(withDb(root), {
    root,
    caller: { host: "workit_cli", actor: "test" },
    capabilities: [],
    constraints: [],
    now: () => new Date().toISOString().replace(/\.\d{3}Z$/u, "Z"),
  }).task({ schemaVersion: 1, action: "inspect", taskId: task.id });
  expect(JSON.stringify(inspected)).toContain("stored once");
  expect(inspected.ok).toBe(true);
});

test("G an imported task, W a files-only writer appends to it, T the next CLI read stores the new events and reads the latest state", () => {
  const root = fixtureRoot();
  let task = start(withDb(root), "catch up");
  task = progress(filesOnly(root), task, "written without store.db");
  task = progress(filesOnly(root), task, "twice");

  expect(withDb(root).readTask(task.id)).toMatchObject({
    ok: true,
    data: { progress: { summary: "twice" } },
  });
  expect(dbEvents(root, task.id)).toHaveLength(3);
  expect(dbEvents(root, task.id)).toEqual(fileEvents(root, task.id));
});

test("G an imported task whose log gc compacts, W the CLI reads it, T store.db matches the compacted log", () => {
  const root = fixtureRoot();
  const store = withDb(root);
  let task = start(store, "compacted");
  for (let index = 0; index < 60; index += 1) task = progress(store, task, `step ${index}`);
  expect(dbEvents(root, task.id)).toHaveLength(61);

  expect(store.collectGarbage({ compactAbove: 55 })).toMatchObject({ ok: true });
  withDb(root).readTask(task.id);

  expect(fileEvents(root, task.id).length).toBeLessThan(61);
  expect(dbEvents(root, task.id)).toEqual(fileEvents(root, task.id));
  expect(withDb(root).readTask(task.id)).toMatchObject({
    ok: true,
    data: { progress: { summary: "step 59" } },
  });
});

test("G an imported task, W the CLI reads it again, T it reads its stored state and the log from its last stored event, never a replay", () => {
  const root = fixtureRoot();
  const store = withDb(root);
  let task = start(store, "read from store.db");
  for (let index = 0; index < 5; index += 1) task = progress(store, task, `step ${index}`);
  // Without its snapshot.json a files-only read replays the log from byte 0.
  rmSync(join(taskDirOf(root, task.id), "snapshot.json"));
  const readLog = spyOn(eventLog, "readLog");
  try {
    expect(withDb(root).readTask(task.id)).toMatchObject({
      ok: true,
      data: { progress: { summary: "step 4" } },
    });
    expect(readLog).toHaveBeenCalled();
    expect(readLog.mock.calls.every(([, from]) => (from ?? 0) > 0)).toBe(true);
  } finally {
    readLog.mockRestore();
  }
});

test("G a process with no migration reporter (a hook or an in-process host), W it writes a task, T no store.db is opened", () => {
  const root = fixtureRoot();
  // A CLI main() run earlier in this test process installs the reporter.
  const slot = Symbol.for("workit.migrationReporter");
  const global = globalThis as Record<symbol, unknown>;
  const reporter = global[slot];
  delete global[slot];
  try {
    const store = new TaskStore(root);
    progress(store, start(store, "files only"), "still files only");
  } finally {
    if (reporter !== undefined) global[slot] = reporter;
  }
  expect(existsSync(storeDbFile(storeDirOf(root)))).toBe(false);
});

test("G a store.db at v3 (tasks, then the ledger copy), W its meta is read, T compat_version is 1, so a build that knows only v1 (blobs) keeps opening it", () => {
  const store = openStoreDb(storeDirOf(fixtureRoot()));
  try {
    const version = (key: string) =>
      store.db.get("SELECT value FROM meta WHERE key = $key", { key })?.value;
    expect([version("schema_version"), version("compat_version")]).toEqual(["3", "1"]);
  } finally {
    store.close();
  }
});

/** store.db files this process holds open (from /proc/self/fd; none where it does not exist). */
const openStoreDbFiles = (): string[] => {
  const fds = "/proc/self/fd";
  if (!existsSync(fds)) return [];
  const open: string[] = [];
  for (const fd of readdirSync(fds))
    try {
      const target = readlinkSync(join(fds, fd));
      if (/store\.db(?:-wal|-shm)?$/u.test(target)) open.push(target);
    } catch {}
  return open;
};

test("G the CLI store writes, reads and lists a task, W the calls return, T no store.db file stays open and its store dir can be removed", () => {
  const root = fixtureRoot();
  const store = withDb(root);
  const task = progress(store, start(store, "closed after each call"), "written");
  expect(store.readTask(task.id).ok).toBe(true);
  expect(store.listTasks().ok).toBe(true);
  expect(dbEvents(root, task.id)).toHaveLength(2);

  expect(openStoreDbFiles()).toEqual([]);
  rmSync(storeDirOf(root), { recursive: true });
  expect(existsSync(storeDirOf(root))).toBe(false);
});

test("G a compacted task row stored at seq N, W a stale pre-compaction reader calls saveTask replace at equal seq N, T saveTask returns false and keeps the compacted row intact", () => {
  const root = fixtureRoot();
  const store = openStoreDb(storeDirOf(root));
  try {
    const taskId = "task-compact-seq";
    const compactedEvent = {
      seq: 5,
      id: "ev-compacted-5",
      at: "2026-01-01T00:00:00Z",
      type: "compacted",
      payload: {},
    } as unknown as Parameters<typeof saveTask>[3][number];
    const staleEvents = [1, 2, 3, 4, 5].map(
      (seq) =>
        ({
          seq,
          id: `ev-old-${seq}`,
          at: "2026-01-01T00:00:00Z",
          type: "progress",
          payload: {},
        }) as unknown as Parameters<typeof saveTask>[3][number],
    );
    expect(
      saveTask(store, taskId, null, [compactedEvent], {
        seq: 5,
        lastId: "ev-compacted-5",
        logStart: 120,
        snapshotSeq: 5,
        state: { record: { id: taskId, version: "compacted" }, key: null, legacy: null },
      }),
    ).toBe(true);

    // Pre-compaction reader tries to replace at equal seq 5 -> must be rejected.
    expect(
      saveTask(store, taskId, "replace", staleEvents, {
        seq: 5,
        lastId: "ev-old-5",
        logStart: 900,
        snapshotSeq: 0,
        state: { record: { id: taskId, version: "stale" }, key: null, legacy: null },
      }),
    ).toBe(false);

    // Equal logStart at equal seq is also rejected.
    expect(
      saveTask(store, taskId, "replace", staleEvents, {
        seq: 5,
        lastId: "ev-old-5",
        logStart: 120,
        snapshotSeq: 0,
        state: { record: { id: taskId, version: "same-start" }, key: null, legacy: null },
      }),
    ).toBe(false);

    expect(readTaskRow(store, taskId)).toMatchObject({
      seq: 5,
      lastId: "ev-compacted-5",
      logStart: 120,
      snapshotSeq: 5,
      state: { record: { id: taskId, version: "compacted" } },
    });
    expect(taskEvents(store, taskId)).toHaveLength(1);

    // Strictly newer seq 6 is still accepted by replace.
    const newerEvent = {
      seq: 6,
      id: "ev-new-6",
      at: "2026-01-01T00:00:01Z",
      type: "progress",
      payload: {},
    } as unknown as Parameters<typeof saveTask>[3][number];
    expect(
      saveTask(store, taskId, "replace", [compactedEvent, newerEvent], {
        seq: 6,
        lastId: "ev-new-6",
        logStart: 240,
        snapshotSeq: 5,
        state: { record: { id: taskId, version: "newer" }, key: null, legacy: null },
      }),
    ).toBe(true);
    expect(readTaskRow(store, taskId)?.seq).toBe(6);
  } finally {
    store.close();
  }
});

test("G an imported task compacted by a files-only process (equal seq, smaller logStart), W the CLI reads it, T store.db heals to the compacted log while stale pre-compaction replaces are rejected", () => {
  const root = fixtureRoot();
  const store = withDb(root);
  let task = start(store, "files-only compaction");
  for (let index = 0; index < 60; index += 1) task = progress(store, task, `step ${index}`);
  const beforeRow = (() => {
    const db = openStoreDb(storeDirOf(root));
    try {
      return readTaskRow(db, task.id)!;
    } finally {
      db.close();
    }
  })();
  expect(dbEvents(root, task.id)).toHaveLength(61);

  // Files-only gc compacts events.jsonl without touching store.db (same seq, smaller logStart).
  expect(filesOnly(root).collectGarbage({ compactAbove: 55 })).toMatchObject({ ok: true });
  expect(fileEvents(root, task.id).length).toBeLessThan(61);

  // Reading through withDb heals store.db at equal seq because compacted logStart is strictly smaller.
  expect(withDb(root).readTask(task.id)).toMatchObject({
    ok: true,
    data: { progress: { summary: "step 59" } },
  });
  expect(dbEvents(root, task.id)).toEqual(fileEvents(root, task.id));

  // A stale pre-compaction reader holding the old larger logStart at the same seq is rejected.
  const db = openStoreDb(storeDirOf(root));
  try {
    const healed = readTaskRow(db, task.id)!;
    expect(healed.seq).toBe(beforeRow.seq);
    expect(healed.logStart).toBeLessThan(beforeRow.logStart);
    expect(saveTask(db, task.id, "replace", [], beforeRow)).toBe(false);
    expect(readTaskRow(db, task.id)?.logStart).toBe(healed.logStart);
  } finally {
    db.close();
  }
});
