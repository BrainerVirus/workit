// A folder store moved across devices while another process still writes to
// the old place (audit map-2): every row ends in the new store or stays in
// the old one, never in neither.
import { afterEach, expect, spyOn, test } from "bun:test";
import fs, {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { folderStoreIo, migrateFolderStore } from "@/packages/workit-core/src/store/folder-store";

const MODULE = path.resolve(
  import.meta.dir,
  "../../../packages/workit-core/src/store/folder-store.ts",
);
const dirs: string[] = [];
const real = { ...folderStoreIo };
afterEach(() => {
  Object.assign(folderStoreIo, real);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A folder with an old `.workit` ledger, its new store, and renames between them refused (EXDEV). */
const world = () => {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-folder-append-")));
  dirs.push(dir);
  const workit = path.join(dir, "folder", ".workit");
  const target = path.join(dir, "state", "store");
  mkdirSync(path.join(workit, "ledger"), { recursive: true });
  const ledger = path.join(workit, "ledger", "ledger.jsonl");
  writeFileSync(ledger, "row 1\n");
  folderStoreIo.rename = (from, to) => {
    if (from.startsWith(workit)) throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
    real.rename(from, to);
  };
  const move = () => migrateFolderStore(path.join(dir, "folder"), target, () => {});
  return { dir, workit, target, ledger, moved: path.join(target, "ledger", "ledger.jsonl"), move };
};

/** Every line of every file below `dir`. */
const rows = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .flatMap((entry) =>
          readFileSync(path.join(entry.parentPath, entry.name), "utf8").trim().split("\n"),
        )
    : [];

test("Given a row appended right after its file was copied, Then the moved file has it", () => {
  const w = world();
  let appended = false;
  folderStoreIo.copyFile = (from, to) => {
    real.copyFile(from, to);
    if (!appended) appendFileSync(w.ledger, "row 2\n");
    appended = true;
  };
  expect(w.move()?.kept).toEqual([]);
  expect(readFileSync(w.moved, "utf8")).toBe("row 1\nrow 2\n");
  expect(existsSync(w.workit)).toBe(false);
});

test("Given a file created in a folder while that folder is moved, Then it is not lost", () => {
  const w = world();
  folderStoreIo.copyFile = (from, to) => {
    real.copyFile(from, to);
    writeFileSync(path.join(w.workit, "ledger", "late.jsonl"), "late row\n");
  };
  w.move();
  expect([...rows(w.workit), ...rows(w.target)].toSorted()).toEqual(["late row", "row 1"]);
  folderStoreIo.copyFile = real.copyFile;
  w.move();
  expect(rows(w.target).toSorted()).toEqual(["late row", "row 1"]);
  expect(existsSync(w.workit)).toBe(false);
});

test("Given a file the store already holds, When a row is appended after the two were compared, Then the row stays", () => {
  const w = world();
  mkdirSync(path.dirname(w.moved), { recursive: true });
  writeFileSync(w.moved, "row 1\n");
  const read = fs.readFileSync;
  let appended = false;
  const spy = spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof read>) => {
    const bytes = read(...args);
    // The store's copy is read last: the comparison is over.
    if (String(args[0]) === w.moved && !appended) {
      appended = true;
      appendFileSync(w.ledger, "row 2\n");
    }
    return bytes;
  }) as typeof read);
  try {
    w.move();
  } finally {
    spy.mockRestore();
  }
  expect(appended).toBe(true);
  expect([...rows(w.workit), ...rows(w.target)]).toContain("row 2");
});

test("Given a move killed at any filesystem step, Then no row is lost and the next move finishes it", async () => {
  const script = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const [folder, target, workit, at] = process.argv.slice(2);
let changes = 0;
for (const name of ["renameSync", "rmSync", "linkSync", "unlinkSync", "copyFileSync", "mkdirSync", "rmdirSync"]) {
  const run = fs[name];
  fs[name] = (...args) => {
    if ((changes += 1) === Number(at)) {
      process.kill(process.pid, "SIGKILL");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
    }
    return run(...args);
  };
}
syncBuiltinESMExports();
const { folderStoreIo, migrateFolderStore } = await import(${JSON.stringify(MODULE)});
const rename = folderStoreIo.rename;
folderStoreIo.rename = (from, to) => {
  if (from.startsWith(workit)) throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
  rename(from, to);
};
migrateFolderStore(folder, target, () => {});
`;
  let step = 1;
  for (; step < 60; step += 1) {
    const w = world();
    const file = path.join(w.dir, "move.mjs");
    writeFileSync(file, script);
    const child = Bun.spawn(
      [process.execPath, file, path.dirname(w.workit), w.target, w.workit, String(step)],
      { env: process.env, stdout: "pipe", stderr: "pipe" },
    );
    const code = await child.exited;
    const at = `killed at step ${step}`;
    expect([...rows(w.workit), ...rows(w.target)], at).toContain("row 1");
    expect(w.move()?.kept ?? [], at).toEqual([]);
    expect(readFileSync(w.moved, "utf8"), at).toBe("row 1\n");
    expect(rows(w.workit), at).toEqual([]);
    if (code === 0) break;
  }
  expect(step).toBeGreaterThan(4);
  expect(step).toBeLessThan(60);
}, 120_000);
