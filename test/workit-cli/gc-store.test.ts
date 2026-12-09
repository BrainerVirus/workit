// #1057 step 10: `workit check` stores its log in the clone's store.db, the
// ledger row's logDigest reads back through readBlob, and `workit gc --store
// [--apply]` drops the store.db blobs no ledger row names once they are older
// than 30 days.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { putStoreBlob, readBlob } from "@/packages/workit-core/src/core/blob-store";
import { readLedger, storeRoot } from "@/packages/workit-core/src/ledger";
import { openStoreDb, storeDbFile } from "@/packages/workit-core/src/store/clone-db/schema";
import { readTaskRow, saveTask } from "@/packages/workit-core/src/store/clone-db/tasks";

setDefaultTimeout(30_000);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): void => {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 15_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
};

const repo = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-gc-store-"));
  dirs.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Workit Test");
  git(root, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(root, "a.txt"), "one\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "checkout", "-qb", "feature/x");
  return root;
};

const run = async (cwd: string, argv: string[]) => {
  let stdout = "";
  // --json goes before a `--` that ends the verb's own arguments.
  const code = await main([argv[0], "--json", ...argv.slice(1)], {
    cwd,
    env: {
      ...process.env,
      WORKIT_SESSION_ID: "s-agent",
      WORKIT_WORKSPACE_ROOT: "",
      WORKIT_STATE_DIR: path.join(cwd, ".git", "wk-state"),
    },
    stdout: (text) => void (stdout += text),
    stderr: () => undefined,
  });
  return { code, envelope: JSON.parse(stdout) };
};

const DAY = 86_400_000;
const digestOf = (text: string): string =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;

test("G a check run, W its log is stored, T store.db holds it and the ledger row's logDigest resolves through readBlob", async () => {
  const root = repo();
  const checked = await run(root, ["check", "--", process.execPath, "-e", "console.log('hello')"]);
  expect(checked.code).toBe(0);
  const store = storeRoot(root);
  if (!store.ok) throw new Error(store.error);
  expect(existsSync(storeDbFile(store.value.root))).toBe(true);
  const ledger = readLedger(root);
  if (!ledger.ok) throw new Error(ledger.error);
  const row = ledger.value.rows.findLast((item) => item.type === "check");
  expect(row?.logDigest).toMatch(/^sha256:[0-9a-f]{64}$/u);
  rmSync(path.join(store.value.root, "blobs", "logs"), { recursive: true, force: true });
  expect(readBlob(store.value.root, String(row?.logDigest))?.toString()).toContain("hello");
});

test("G old referenced, old unreferenced and new unreferenced blobs, W `workit gc --store` then `--apply`, T only the old unreferenced one is dropped", async () => {
  const root = repo();
  expect(
    (await run(root, ["check", "--", process.execPath, "-e", "console.log('kept')"])).code,
  ).toBe(0);
  const store = storeRoot(root);
  if (!store.ok) throw new Error(store.error);
  const dir = store.value.root;
  const ledger = readLedger(root);
  if (!ledger.ok) throw new Error(ledger.error);
  const referenced = String(ledger.value.rows.findLast((item) => item.type === "check")?.logDigest);
  const log = readBlob(dir, referenced);
  if (!log) throw new Error("no stored log");
  const old = Date.now() - 31 * DAY;
  // Stored again 31 days ago: the referenced log is old too.
  expect(putStoreBlob(dir, referenced, log, old)).toBe(true);
  expect(putStoreBlob(dir, digestOf("orphan"), "orphan", old)).toBe(true);
  expect(putStoreBlob(dir, digestOf("fresh"), "fresh", Date.now() - DAY)).toBe(true);

  const dry = await run(root, ["gc", "--store"]);
  expect(dry.code).toBe(0);
  expect(dry.envelope.data).toMatchObject({
    apply: false,
    blobs: { removed: 1, removedBytes: "orphan".length, kept: 2 },
  });
  expect(readBlob(dir, digestOf("orphan"))?.toString()).toBe("orphan");

  const applied = await run(root, ["gc", "--store", "--apply"]);
  expect(applied.code).toBe(0);
  expect(applied.envelope.data).toMatchObject({ apply: true, blobs: { removed: 1, kept: 2 } });
  expect(readBlob(dir, digestOf("orphan"))).toBeNull();
  expect(readBlob(dir, referenced)).toEqual(log);
  expect(readBlob(dir, digestOf("fresh"))?.toString()).toBe("fresh");
});

test("G a clone with no store.db, W `workit gc --store --apply`, T nothing to drop and no store.db is made", async () => {
  const root = repo();
  const applied = await run(root, ["gc", "--store", "--apply"]);
  expect(applied.code).toBe(0);
  expect(applied.envelope.data).toMatchObject({ apply: true, blobs: null });
  const store = storeRoot(root);
  if (!store.ok) throw new Error(store.error);
  expect(existsSync(storeDbFile(store.value.root))).toBe(false);
});

test("G `workit gc --store` with an argument another form takes, T it exits 2 naming it", async () => {
  const root = repo();
  const refused = await run(root, ["gc", "--store", "--prune-recovery"]);
  expect(refused.code).toBe(2);
  expect(refused.envelope.error).toMatch(/^unknown argument --prune-recovery\b/u);
});

test("G an old unreferenced 2 MB blob and task rows with and without a task dir, W `workit gc --store` then `--apply`, T the apply vacuums store.db, reports the bytes reclaimed and drops only the orphan task", async () => {
  const root = repo();
  const store = storeRoot(root);
  if (!store.ok) throw new Error(store.error);
  const dir = store.value.root;
  const big = randomBytes(2 * 1024 * 1024);
  expect(
    putStoreBlob(dir, `sha256:${createHash("sha256").update(big).digest("hex")}`, big, 0),
  ).toBe(true);
  mkdirSync(path.join(dir, "tasks", "live-task"), { recursive: true });
  const db = openStoreDb(dir);
  try {
    for (const id of ["live-task", "gone-task"])
      expect(
        saveTask(db, id, null, [], {
          seq: 1,
          lastId: "e1",
          logStart: 0,
          snapshotSeq: 0,
          state: { record: null, key: null, legacy: null },
        }),
      ).toBe(true);
  } finally {
    db.close();
  }

  const dry = await run(root, ["gc", "--store"]);
  expect(dry.code).toBe(0);
  expect(dry.envelope.data).toMatchObject({ tasks: { removed: 1, kept: 1 }, reclaimedBytes: 0 });

  const before = statSync(storeDbFile(dir)).size;
  const applied = await run(root, ["gc", "--store", "--apply"]);
  expect(applied.code).toBe(0);
  expect(applied.envelope.data).toMatchObject({
    blobs: { removed: 1 },
    tasks: { removed: 1, kept: 1 },
  });
  expect(applied.envelope.data.reclaimedBytes).toBeGreaterThan(1024 * 1024);
  expect(statSync(storeDbFile(dir)).size).toBeLessThan(before - 1024 * 1024);
  const after = openStoreDb(dir);
  try {
    expect(readTaskRow(after, "gone-task")).toBeNull();
    expect(readTaskRow(after, "live-task")?.seq).toBe(1);
  } finally {
    after.close();
  }
});

test("G task rows in store.db and no tasks/ directory at all, W `workit gc --store --apply`, T no task row is dropped, since a missing tasks/ says nothing about which tasks are gone", async () => {
  const root = repo();
  const store = storeRoot(root);
  if (!store.ok) throw new Error(store.error);
  const dir = store.value.root;
  mkdirSync(dir, { recursive: true });
  const db = openStoreDb(dir);
  try {
    expect(
      saveTask(db, "some-task", null, [], {
        seq: 1,
        lastId: "e1",
        logStart: 0,
        snapshotSeq: 0,
        state: { record: null, key: null, legacy: null },
      }),
    ).toBe(true);
  } finally {
    db.close();
  }
  expect(existsSync(path.join(dir, "tasks"))).toBe(false);

  const applied = await run(root, ["gc", "--store", "--apply"]);
  expect(applied.code).toBe(0);
  expect(applied.envelope.data).toMatchObject({ tasks: { removed: 0, kept: 0 } });
  const after = openStoreDb(dir);
  try {
    expect(readTaskRow(after, "some-task")?.seq).toBe(1);
  } finally {
    after.close();
  }
});
