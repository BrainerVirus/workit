import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { openReadOnly } from "@/packages/workit-core/src/store/index-db/read-only";

const dir = mkdtempSync(path.join(os.tmpdir(), "wk-ro-wal-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("G a cleanly closed WAL-mode SQLite file with no -shm or -wal beside it, W openReadOnly reads it, T it falls back to immutable read-only and returns all rows", () => {
  const file = path.join(dir, "state_5.sqlite");
  const writer = new Database(file);
  writer.exec(
    "PRAGMA journal_mode = WAL; CREATE TABLE threads (id TEXT); INSERT INTO threads VALUES ('t1'), ('t2');",
  );
  writer.close();
  // Remove any leftover sidecars so SQLite is forced into WAL-without-shm.
  rmSync(`${file}-shm`, { force: true });
  rmSync(`${file}-wal`, { force: true });

  const ro = openReadOnly(file);
  try {
    expect(ro.all("SELECT id FROM threads ORDER BY id")).toEqual([{ id: "t1" }, { id: "t2" }]);
  } finally {
    ro.close();
  }
});

test("G a live WAL-mode SQLite file with uncheckpointed rows in -wal, W openReadOnly reads it, T it reads through the WAL and never skips uncheckpointed data", () => {
  const file = path.join(dir, "state_live_wal.sqlite");
  const writer = new Database(file);
  try {
    writer.exec(
      "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE threads (id TEXT); INSERT INTO threads VALUES ('from-wal');",
    );
    const ro = openReadOnly(file);
    try {
      expect(ro.all("SELECT id FROM threads")).toEqual([{ id: "from-wal" }]);
    } finally {
      ro.close();
    }
  } finally {
    writer.close();
  }
});
