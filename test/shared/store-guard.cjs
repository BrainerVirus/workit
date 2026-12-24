// Loaded into every test process and, through NODE_OPTIONS and BUN_OPTIONS,
// into every node and bun process it starts (store-guard.ts): opening or
// creating the store of the checkout the tests run from throws, and is logged
// for the test's own process, because hooks fail open and hide the throw.
// Another live session does not load this, so what it writes never counts.
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const INSTALLED = Symbol.for("workit.test.store-guard");
const append = fs.appendFileSync;
const fold = (file) => (process.platform === "win32" ? file.toLowerCase() : file);

/** Throws when `target` is the guarded store or inside it. */
const check = (what, target) => {
  const store = process.env.WORKIT_TEST_REAL_STORE;
  if (!store || target === null || typeof target === "number") return;
  const text = target instanceof URL ? target.href : String(target);
  if (!text.includes("workit")) return; // the store's own name: most calls end here
  const file = path.resolve(
    target instanceof URL ? require("node:url").fileURLToPath(target) : text,
  );
  if (fold(file) !== fold(store) && !fold(file).startsWith(fold(store + path.sep))) return;
  const line = `${what} ${file} (cwd ${process.cwd()}, process ${process.argv.slice(0, 4).join(" ")})`;
  try {
    append(process.env.WORKIT_TEST_STORE_LOG, `${line}\n`);
  } catch {} // the run's temp root is gone: the throw below still refuses
  throw new Error(`test run: refusing to open the store of the checkout under test: ${line}`);
};

/**
 * The sync and callback calls that open, list, create or remove a path, and how many leading
 * arguments are paths. Not node:fs/promises: no store code uses it, and loading it costs every
 * test file 2 ms.
 */
const CALLS = {
  open: 1,
  readFile: 1,
  writeFile: 1,
  appendFile: 1,
  mkdir: 1,
  mkdtemp: 1,
  readdir: 1,
  opendir: 1,
  rm: 1,
  rmdir: 1,
  unlink: 1,
  truncate: 1,
  rename: 2,
  copyFile: 2,
  cp: 2,
  link: 2,
};

const wrap = (name, paths) => {
  const original = fs[name];
  if (typeof original !== "function") return;
  const guarded = function (...args) {
    for (const target of args.slice(0, paths)) check(name, target);
    return Reflect.apply(original, this, args);
  };
  fs[name] = Object.defineProperties(guarded, Object.getOwnPropertyDescriptors(original));
};

/** SQLite opens its file without node:fs (store/threads/sqlite.ts loads it this way). */
const wrapSqlite = () => {
  const load = process.getBuiltinModule;
  if (typeof load !== "function") return;
  process.getBuiltinModule = function (id) {
    const loaded = Reflect.apply(load, process, [id]);
    const name = { "bun:sqlite": "Database", "node:sqlite": "DatabaseSync" }[id];
    if (!name || !loaded) return loaded;
    const guarded = new Proxy(loaded[name], {
      construct(target, args, self) {
        check(name, args[0] ?? null);
        return Reflect.construct(target, args, self);
      },
    });
    return { ...loaded, [name]: guarded };
  };
};

if (!fs[INSTALLED]) {
  Object.defineProperty(fs, INSTALLED, { value: true });
  for (const [name, paths] of Object.entries(CALLS)) {
    wrap(name, paths);
    wrap(`${name}Sync`, paths);
  }
  wrapSqlite();
  if (typeof Bun !== "undefined") {
    const write = Bun.write;
    Bun.write = function (target, ...rest) {
      check("Bun.write", target?.name ?? target); // a BunFile has its path as its name
      return Reflect.apply(write, this, [target, ...rest]);
    };
  }
  require("node:module").syncBuiltinESMExports?.(); // named imports see it too
}
