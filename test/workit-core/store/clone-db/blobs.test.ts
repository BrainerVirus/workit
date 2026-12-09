// #1057 step 10: the per-clone store.db keeps check logs as zstd,
// content-addressed blobs; `workit gc --store` drops the unreferenced ones
// older than 30 days.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import {
  getBlob,
  pruneBlobs,
  putBlob,
  type BlobPruneReport,
} from "@/packages/workit-core/src/store/clone-db/blobs";
import { openStoreDb, storeDbFile } from "@/packages/workit-core/src/store/clone-db/schema";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-clone-db-"));
  dirs.push(dir);
  return dir;
};

const DAY = 86_400_000;
const hex = (char: string): string => char.repeat(64);

test("G a blob, W put, T store.db holds it zstd-compressed with its raw size, and get returns the bytes", () => {
  const root = temp();
  const content = Buffer.from("line\n".repeat(2000));
  const store = openStoreDb(root);
  try {
    putBlob(store, hex("a"), content, 1000);
    const row = store.db.get("SELECT bytes, size, created_at FROM blob");
    const bytes = Buffer.from(row?.bytes as Uint8Array);
    expect([...bytes.subarray(0, 4)]).toEqual([0x28, 0xb5, 0x2f, 0xfd]);
    expect(bytes.length).toBeLessThan(content.length / 10);
    expect(zstdDecompressSync(bytes)).toEqual(content);
    expect(row?.size).toBe(content.length);
    expect(row?.created_at).toBe(1000);
    expect(getBlob(store, hex("a"))).toEqual(content);
    expect(getBlob(store, hex("b"))).toBeNull();
  } finally {
    store.close();
  }
  if (process.platform !== "win32") expect(statSync(storeDbFile(root)).mode & 0o777).toBe(0o600);
});

test("G the same blob stored again, W put, T one row whose time is the latest store", () => {
  const store = openStoreDb(temp());
  try {
    putBlob(store, hex("a"), Buffer.from("x"), 1000);
    putBlob(store, hex("a"), Buffer.from("x"), 5000);
    expect(store.db.all("SELECT created_at FROM blob")).toEqual([{ created_at: 5000 }]);
  } finally {
    store.close();
  }
});

test("G old and new, referenced and unreferenced blobs, W pruned, T only the unreferenced ones older than 30 days go; a dry run drops nothing", () => {
  const store = openStoreDb(temp());
  const now = 100 * DAY;
  try {
    putBlob(store, hex("a"), Buffer.from("old, unreferenced"), now - 31 * DAY);
    putBlob(store, hex("b"), Buffer.from("old, referenced"), now - 31 * DAY);
    putBlob(store, hex("c"), Buffer.from("new, unreferenced"), now - 29 * DAY);
    const referenced = new Set([hex("b")]);
    const expected: BlobPruneReport = {
      removed: 1,
      removedBytes: "old, unreferenced".length,
      kept: 2,
    };
    expect(pruneBlobs(store, { referenced, now, dryRun: true })).toEqual(expected);
    expect(getBlob(store, hex("a"))).not.toBeNull();
    expect(pruneBlobs(store, { referenced, now })).toEqual(expected);
    expect(getBlob(store, hex("a"))).toBeNull();
    expect(getBlob(store, hex("b"))?.toString()).toBe("old, referenced");
    expect(getBlob(store, hex("c"))?.toString()).toBe("new, unreferenced");
  } finally {
    store.close();
  }
});
