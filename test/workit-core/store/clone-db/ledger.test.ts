// #1057 step 10: store.db keeps a copy of ledger.jsonl, imported from a stored
// byte offset. The JSONL stays the only write target and what every reader
// reads; the copy is checked against readLedger (row count, order, hashes).
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readLedgerAt, sealed } from "@/packages/workit-core/src/ledger";
import { checkLedgerCopy, importLedger } from "@/packages/workit-core/src/store/clone-db/ledger";
import { openStoreDb } from "@/packages/workit-core/src/store/clone-db/schema";
import type { ThreadsStore } from "@/packages/workit-core/src/store/threads/store";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A store root with an empty `ledger/` dir; returns the root and the ledger file. */
const storeRoot = (): { root: string; file: string } => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-clone-db-ledger-"));
  dirs.push(root);
  mkdirSync(path.join(root, "ledger"));
  return { root, file: path.join(root, "ledger", "ledger.jsonl") };
};

/** The bytes appendLine writes for a chained row: a fence newline, the row, a newline. */
let previous: string | null = null;
const row = (id: string, fields: Record<string, unknown> = {}): string => {
  const { line } = sealed(
    { type: "decision", what: id, actor: {}, ...fields },
    id,
    "2030-01-01T00:00:00.000Z",
    previous,
  );
  previous = line.trim();
  return `\n${line}`;
};

const withStore = <T>(root: string, body: (store: ThreadsStore) => T): T => {
  const store = openStoreDb(root);
  try {
    return body(store);
  } finally {
    store.close();
  }
};

const stored = (store: ThreadsStore): { seq: number; id: string }[] =>
  store.db
    .all("SELECT seq, id FROM ledger ORDER BY seq")
    .map((r) => ({ seq: Number(r.seq), id: Buffer.from(r.id as Uint8Array).toString("utf8") }));

const jsonl = (root: string, file: string): { seq: number; id: string }[] => {
  const read = readLedgerAt(root, file, {});
  if (!read.ok) throw new Error(read.error);
  return read.value.rows.map((r) => ({ seq: r.seq, id: r.id }));
};

test("G a ledger with blank, junk and legacy lines, W imported twice, T store.db rows equal readLedger's count and seq order and the second import adds none", () => {
  previous = null;
  const { root, file } = storeRoot();
  writeFileSync(
    file,
    `${JSON.stringify({ v: 1, id: "legacy-1", at: "2029-01-01T00:00:00.000Z", type: "ruling", actor: {} })}\n` +
      "not json\n\n" +
      `${JSON.stringify({ v: 1, id: "", at: "x", type: "ruling" })}\n` +
      row("a") +
      row("b") +
      row("c"),
  );
  withStore(root, (store) => {
    const first = importLedger(store, file);
    expect(first).toEqual({ rows: 4, added: 4, offset: statSync(file).size });
    expect(importLedger(store, file)).toEqual({ rows: 4, added: 0, offset: statSync(file).size });
    expect(stored(store)).toEqual(jsonl(root, file));
    expect(stored(store).map((r) => r.id)).toEqual(["legacy-1", "a", "b", "c"]);
    // Each row: its line's sha256 (the next row's prevHash) and its zstd line.
    const last = store.db.get("SELECT hash FROM ledger WHERE seq = 4");
    expect(Buffer.from(last?.hash as Uint8Array).toString("hex")).toBe(
      createHash("sha256")
        .update(previous ?? "")
        .digest("hex"),
    );
  });
  appendFileSync(file, row("d"));
  withStore(root, (store) => {
    expect(importLedger(store, file).added).toBe(1);
    expect(stored(store)).toEqual(jsonl(root, file));
  });
});

test("G a torn last line, W imported, T the offset stops at the last newline and the next import picks up the completed row", () => {
  previous = null;
  const { root, file } = storeRoot();
  const whole = row("a") + row("b");
  const torn = row("c");
  const cut = torn.length - 20;
  writeFileSync(file, whole + torn.slice(0, cut));
  withStore(root, (store) => {
    const first = importLedger(store, file);
    expect(first).toEqual({ rows: 2, added: 2, offset: Buffer.byteLength(`${whole}\n`) });
    expect(stored(store).map((r) => r.id)).toEqual(["a", "b"]);
    appendFileSync(file, torn.slice(cut));
    expect(importLedger(store, file)).toEqual({ rows: 3, added: 1, offset: statSync(file).size });
    expect(stored(store)).toEqual(jsonl(root, file));
  });
});

test("G a ledger rewritten shorter than the stored offset, W imported, T the copy is rebuilt from the start", () => {
  previous = null;
  const { root, file } = storeRoot();
  writeFileSync(file, row("a") + row("b") + row("c"));
  withStore(root, (store) => importLedger(store, file));
  previous = null;
  writeFileSync(file, row("x"));
  withStore(root, (store) => {
    expect(importLedger(store, file)).toEqual({ rows: 1, added: 1, offset: statSync(file).size });
    expect(stored(store)).toEqual([{ seq: 1, id: "x" }]);
  });
});

test("G a ledger longer than one import step, W imported, T every row is stored once, in order", () => {
  previous = null;
  const { root, file } = storeRoot();
  const pad = "p".repeat(3000);
  writeFileSync(file, Array.from({ length: 3000 }, (_, i) => row(`r${i}`, { pad })).join(""));
  withStore(root, (store) => {
    expect(importLedger(store, file).rows).toBe(3000);
    expect(stored(store)).toEqual(jsonl(root, file));
  });
});

test("G no ledger file, W imported, T an empty copy", () => {
  const { root, file } = storeRoot();
  withStore(root, (store) =>
    expect(importLedger(store, file)).toEqual({ rows: 0, added: 0, offset: 0 }),
  );
});

test("G a copy in step, W checked, T parity match; G a copy that differs, W checked, T a mismatch naming the row, reads stay on the JSONL and the next check rebuilds the copy", () => {
  previous = null;
  const { root, file } = storeRoot();
  writeFileSync(file, row("a") + row("b") + row("c"));
  const rows = () => {
    const read = readLedgerAt(root, file, {});
    if (!read.ok) throw new Error(read.error);
    return read.value.rows;
  };
  expect(checkLedgerCopy(file, rows())).toEqual({
    parity: "match",
    jsonl_rows: 3,
    stored_rows: 3,
    reads: "jsonl",
  });
  withStore(root, (store) =>
    store.write((db) =>
      db.run("UPDATE ledger SET body = (SELECT body FROM ledger WHERE seq = 1) WHERE seq = 2"),
    ),
  );
  expect(checkLedgerCopy(file, rows())).toEqual({
    parity: "mismatch",
    jsonl_rows: 3,
    stored_rows: 3,
    mismatch: { seq: 2, reason: "content" },
    reads: "jsonl",
  });
  expect(checkLedgerCopy(file, rows())).toMatchObject({ parity: "match", stored_rows: 3 });
  withStore(root, (store) => store.write((db) => db.run("DELETE FROM ledger WHERE seq = 3")));
  expect(checkLedgerCopy(file, rows())).toMatchObject({
    parity: "mismatch",
    stored_rows: 2,
    mismatch: { seq: 3, reason: "missing" },
  });
});

test("G a row appended after readLedger read the file, W checked, T the copy catches up and still matches", () => {
  previous = null;
  const { root, file } = storeRoot();
  writeFileSync(file, row("a"));
  const read = readLedgerAt(root, file, {});
  if (!read.ok) throw new Error(read.error);
  appendFileSync(file, row("b"));
  expect(checkLedgerCopy(file, read.value.rows)).toEqual({
    parity: "match",
    jsonl_rows: 1,
    stored_rows: 2,
    reads: "jsonl",
  });
});
