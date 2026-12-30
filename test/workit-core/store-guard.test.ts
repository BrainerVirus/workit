// #1336: a test that opens the store of the checkout it runs from fails,
// named. Each case is an inner `bun test` run with this repo's preloads, aimed
// at the store of a throwaway "checkout", so the real one is never touched.
import { afterAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bunTest, comparingStore } from "@/scripts/test";
import { storeOf } from "@/test/shared/store-dir";
import { spawnHeavyTimeout, windowsScaled } from "@/test/shared/timeouts";

setDefaultTimeout(spawnHeavyTimeout() * 2);
const ROOT = path.resolve(import.meta.dir, "../..");
const dir = mkdtempSync(path.join(tmpdir(), "wk-store-guard-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => {
  const run = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 20_000 });
  if (run.status !== 0) throw new Error(run.stderr);
};
const checkout = path.join(dir, "checkout");
mkdirSync(checkout);
git(checkout, "init", "-q", "-b", "main");
git(
  checkout,
  "-c",
  "user.name=a",
  "-c",
  "user.email=a@example.test",
  "commit",
  "-q",
  "--allow-empty",
  "-m",
  "x",
);
const linked = path.join(dir, "linked");
git(checkout, "worktree", "add", "-q", linked, "-b", "side");
const store = storeOf(checkout);

const js = (value: unknown) => JSON.stringify(value);
const START = `
  import { TaskStore, WorkitCore } from ${js(path.join(ROOT, "packages/workit-core/src/core"))};
  import { taskStartRequest } from ${js(path.join(ROOT, "test/workit-core/task-fixtures"))};
  export const start = (root: string) =>
    new WorkitCore(new TaskStore(root), {
      root, caller: { host: "opencode", actor: "a" }, capabilities: [], constraints: [],
      now: () => new Date().toISOString(),
    }).task(taskStartRequest());
`;
writeFileSync(path.join(dir, "start.ts"), START);

/** One inner run of a test file with `body` as its only test. */
const inner = (name: string, body: string, from = { cwd: ROOT, temp: tmpdir() }) => {
  const file = path.join(dir, `${name}.test.ts`);
  writeFileSync(
    file,
    `import { test } from "bun:test";
     import { spawnSync } from "node:child_process";
     import { start } from "./start";
     void [spawnSync, start];
     test("inner", () => { ${body} }, 60_000);\n`,
  );
  const run = spawnSync(process.execPath, ["test", file], {
    cwd: from.cwd,
    encoding: "utf8",
    timeout: windowsScaled(30_000),
    env: {
      ...process.env,
      PATH: process.env.PATH,
      WORKIT_TEST_REAL_STORE: store,
      TMPDIR: from.temp,
      TEMP: from.temp,
      TMP: from.temp,
    },
  });
  return { status: run.status, output: run.stdout + run.stderr };
};

const expectNamed = (name: string, run: ReturnType<typeof inner>) => {
  expect(run.output).toContain(`${name}.test.ts opened the store of the checkout`);
  expect(run.output).toContain(store);
  expect(run.output).toContain("(fail) inner");
  expect(run.status).toBe(1);
  expect(existsSync(store)).toBe(false);
};

test("Given a test that starts a task in process with a worktree of the checkout as its root, Then its run fails, names the file and writes nothing", () => {
  expectNamed("in-process", inner("in-process", `try { start(${js(linked)}); } catch {}`));
});

test("Given a test whose child process starts the task, Then its run fails though the test ignores the child", () => {
  const code = `import { start } from ${js(path.join(dir, "start.ts"))}; start(process.cwd());`;
  const body = `spawnSync(process.execPath, ["-e", ${js(code)}], { cwd: ${js(checkout)}, timeout: 20_000, env: process.env });`;
  expectNamed("child", inner("child", body));
});

test.skipIf(process.platform === "win32")(
  "Given a test whose script goes on after a failed cd, Then the run fails",
  () => {
    const code = `import { start } from ${js(path.join(dir, "start.ts"))}; start(process.cwd());`;
    writeFileSync(path.join(dir, "entry.ts"), code);
    const script = `cd /no/such/dir; "$0" "$1"`;
    const body = `spawnSync("sh", ["-c", ${js(script)}, process.execPath, ${js(path.join(dir, "entry.ts"))}], { cwd: ${js(checkout)}, timeout: 20_000, env: process.env });`;
    expectNamed("shell", inner("shell", body));
  },
);

test("Given a test that runs a hook bundle under node with the checkout as its cwd, Then its run fails though the hook fails open", () => {
  const bundle = path.join(dir, "hook.mjs");
  const built = spawnSync(
    process.execPath,
    ["build", "packages/workit-core/src/hooks/run.ts", "--target=node", `--outfile=${bundle}`],
    { cwd: ROOT, encoding: "utf8", timeout: windowsScaled(30_000) },
  );
  expect(built.status).toBe(0);
  const payload = js({
    hook_event_name: "UserPromptSubmit",
    session_id: "5b1c1a52-0000-4000-8000-000000000001",
    cwd: checkout,
    prompt: "implement the change",
  });
  const body = `spawnSync("node", [${js(bundle)}, "claude_code"], { cwd: ${js(checkout)}, input: ${js(payload)}, timeout: 20_000, env: process.env });`;
  expectNamed("hook", inner("hook", body));
});

// How the task of #1336 got in: a fixture's temp dir, no repo of its own, inside the checkout.
test("Given a TMPDIR inside the checkout, Then a test that starts a task in its temp dir fails, also when bun starts elsewhere and skips the preloads", () => {
  const temp = path.join(checkout, "tmp");
  mkdirSync(temp);
  const body = `
    const { mkdtempSync } = require("node:fs");
    try { start(mkdtempSync(${js(path.join(temp, "x-"))})); } catch {}`;
  expectNamed("temp-inside", inner("temp-inside", body, { cwd: ROOT, temp }));
  const elsewhere = inner("elsewhere", body, { cwd: dir, temp });
  expect(elsewhere.output).toContain("elsewhere.test.ts opened the store of the checkout");
  expect(elsewhere.status).toBe(1);
  expect(existsSync(path.join(store, "task-index.json"))).toBe(false);
  rmSync(store, { recursive: true, force: true });
});

test("Given another session that writes to the same store during the run, Then the run passes", () => {
  const { NODE_OPTIONS: _node, BUN_OPTIONS: _bun, ...session } = process.env;
  const code = `import { start } from ${js(path.join(dir, "start.ts"))}; start(process.cwd());`;
  // The other session is a process without the guard, as a live host's is.
  const body = `
    const other = spawnSync(process.execPath, ["-e", ${js(code)}], {
      cwd: ${js(checkout)}, timeout: 20_000, encoding: "utf8", env: ${js(session)},
    });
    if (other.status !== 0) throw new Error(other.stderr);`;
  try {
    const run = inner("other-session", body);
    expect(run.output).toContain("1 pass");
    expect(run.status).toBe(0);
    expect(readFileSync(path.join(store, "task-index.json"), "utf8")).toContain("test task");
  } finally {
    rmSync(store, { recursive: true, force: true });
  }
});

test.each([
  ["bun-sqlite", `new (process.getBuiltinModule("bun:sqlite").Database)(FILE)`],
  ["bun-write", `void Bun.write(FILE, "x")`],
  ["bun-file", `void Bun.write(Bun.file(FILE), "x")`],
  [
    "node-sqlite",
    `spawnSync("node", ["-e", "new (process.getBuiltinModule('node:sqlite').DatabaseSync)(process.env.FILE)"], { env: { ...process.env, FILE }, timeout: 20_000 })`,
  ],
])(
  "Given a test that opens a file of the store without node:fs (%s), Then its run fails and names it",
  (name, call) => {
    const body = `const FILE = ${js(path.join(store, "store.db"))}; try { ${call}; } catch {}`;
    expectNamed(name, inner(name, body));
  },
);

test("Given a tier in GitHub Actions whose test writes the store through a child without the guard, Then bunTest fails; elsewhere it does not compare", () => {
  const code = `require("node:fs").mkdirSync(${js(store)}, { recursive: true })`;
  const file = path.join(dir, "tier.test.ts");
  writeFileSync(
    file,
    `import { expect, test } from "bun:test";
     import { spawnSync } from "node:child_process";
     test("inner", () => {
       const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
       expect(spawnSync(process.execPath, ["-e", ${js(code)}], { env, timeout: 20_000 }).status).toBe(0);
     }, 60_000);\n`,
  );
  const before = process.env.GITHUB_ACTIONS;
  const tier = (actions: string) => {
    process.env.GITHUB_ACTIONS = actions;
    try {
      return bunTest([file], () => store);
    } finally {
      rmSync(store, { recursive: true, force: true });
    }
  };
  try {
    expect(tier("true")).toBe(1);
    expect(tier("false")).toBe(0);
  } finally {
    if (before === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = before;
  }
});

test("Given a CI tier that changes the store, Then the comparison fails it; an unchanged store keeps the tier's status", () => {
  const compared = path.join(dir, "compared");
  expect(comparingStore(compared, () => 0)).toBe(0);
  const write = (text: string) => {
    mkdirSync(path.join(compared, "tasks"), { recursive: true });
    writeFileSync(path.join(compared, "tasks", "x"), text);
    return 0;
  };
  expect(comparingStore(compared, () => write("a"))).toBe(1);
  expect(comparingStore(compared, () => write("longer"))).toBe(1);
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(comparingStore(compared, () => 0)).toBe(0);
    expect(log.mock.calls).toEqual([["store unchanged (3 entries)"]]);
  } finally {
    log.mockRestore();
  }
  expect(comparingStore(compared, () => 3)).toBe(3);
});

test("Given a clone and its linked worktree, Then both have the clone's store", () => {
  expect(store).toEndWith(path.join("checkout", ".git", "workit"));
  expect(storeOf(linked)).toBe(store);
});
