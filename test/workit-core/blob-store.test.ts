// #1057 step 10: a check log is stored in the per-clone store.db and read
// back by digest; a blob stored before store.db (a file under blobs/) still
// reads, and a read never creates store.db.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { pruneCaptures, pruneCheckLogs, storeLog } from "@/packages/workit-core/src/checks";
import { storeCapture } from "@/packages/workit-core/src/core/blob-file";
import { readBlob } from "@/packages/workit-core/src/core/blob-store";
import { openStoreDb, storeDbFile } from "@/packages/workit-core/src/store/clone-db/schema";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-blob-store-"));
  dirs.push(dir);
  return dir;
};
const sha = (content: string | Buffer): string =>
  createHash("sha256").update(content).digest("hex");

test("G a check log, W storeLog stores it, T store.db holds its zstd blob and readBlob resolves the digest without the file", () => {
  const root = temp();
  const log = "line 1\nline 2\n".repeat(500);
  const stored = storeLog(root, log);
  expect(stored?.digest).toBe(`sha256:${sha(log)}`);
  const store = openStoreDb(root);
  try {
    const row = store.db.get("SELECT bytes, size FROM blob WHERE digest = $digest", {
      digest: Buffer.from(sha(log), "hex"),
    });
    expect(row?.size).toBe(log.length);
    expect([...Buffer.from(row?.bytes as Uint8Array).subarray(0, 4)]).toEqual([
      0x28, 0xb5, 0x2f, 0xfd,
    ]);
  } finally {
    store.close();
  }
  // The file copy (the path `workit check` prints) is pruned first; the DB still answers.
  rmSync(path.join(root, stored!.ref));
  expect(readBlob(root, stored!.digest)?.toString()).toBe(log);
});

test("G a log and a capture stored only as files under blobs/, W read by digest, T both resolve and no store.db is made", () => {
  const root = temp();
  const log = "an old log\n";
  const capture = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]);
  mkdirSync(path.join(root, "blobs", "logs"), { recursive: true });
  mkdirSync(path.join(root, "blobs", "captures"), { recursive: true });
  writeFileSync(path.join(root, "blobs", "logs", `${sha(log)}.log`), log);
  writeFileSync(path.join(root, "blobs", "captures", `${sha(capture)}.png`), capture);
  expect(readBlob(root, `sha256:${sha(log)}`)?.toString()).toBe(log);
  expect(readBlob(root, `sha256:${sha(capture)}`)).toEqual(capture);
  expect(readBlob(root, `sha256:${"0".repeat(64)}`)).toBeNull();
  expect(readBlob(root, "sha256:../../etc/passwd")).toBeNull();
  expect(existsSync(storeDbFile(root))).toBe(false);
});

test("G a blob in both store.db and a file, W read, T store.db answers first", () => {
  const root = temp();
  const log = "from the db\n";
  storeLog(root, log);
  writeFileSync(path.join(root, "blobs", "logs", `${sha(log)}.log`), "a stale file copy\n");
  expect(readBlob(root, `sha256:${sha(log)}`)?.toString()).toBe(log);
});

/** Past the 30 days gc keeps a file blob. */
const age = (file: string) => {
  const old = new Date(Date.now() - 40 * 86_400_000);
  utimesSync(file, old, old);
};

test("Given two logs stored 40 days ago, When one is stored again and gc prunes, Then that one stays and the other goes", () => {
  const root = temp();
  const cited = storeLog(root, "cited again\n")!;
  const forgotten = storeLog(root, "not cited\n")!;
  for (const { ref } of [cited, forgotten]) age(path.join(root, ref));
  expect(storeLog(root, "cited again\n")).toEqual(cited);
  expect(pruneCheckLogs(root)).toMatchObject({ removed: 1, kept: 1 });
  expect(existsSync(path.join(root, cited.ref))).toBe(true);
  expect(existsSync(path.join(root, forgotten.ref))).toBe(false);
});

test("Given a capture stored 40 days ago, When a new verdict stores the same capture and gc prunes, Then it stays", () => {
  const root = temp();
  const file = path.join(root, "shot.png");
  writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
  const first = storeCapture(root, file);
  if (first instanceof Error) throw first;
  age(path.join(root, first.ref));
  expect(storeCapture(root, file)).toEqual(first);
  expect(pruneCaptures(root)).toMatchObject({ removed: 0, kept: 1 });
  expect(readBlob(root, first.digest)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
});
