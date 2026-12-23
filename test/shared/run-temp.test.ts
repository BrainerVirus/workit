// About 96,000 temp dirs (16 GB) of earlier `bun test` runs sat in /tmp: most
// tests remove nothing. The preloads give each run one temp root and remove it
// however the run ends. Each case here is a real `bun test` of a small project
// with this repo's preloads, in a system temp dir of its own.
import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { makeRunRoot, OWNER_FILE, removeRunRoot, sweepRunRoots } from "./run-temp";
import { spawnHeavyTimeout, windowsScaled } from "./timeouts";

setDefaultTimeout(spawnHeavyTimeout() * 2);
const posix = process.platform !== "win32";
const DAY_MS = 24 * 3600 * 1000;
/** Above any pid Linux or macOS hands out. */
const DEAD_OWNER = "99999999.1";

const temp = (prefix: string) => mkdtempSync(path.join(os.tmpdir(), prefix));

/** A project whose tests run under this repo's temp preloads, and its empty system temp dir. */
const project = (files: Record<string, string>) => {
  const dir = temp("proj-");
  const system = temp("sys-");
  const preload = ["temp-cleanup.ts", "state-isolation.ts"].map((name) =>
    path.join(import.meta.dir, name),
  );
  writeFileSync(path.join(dir, "bunfig.toml"), `[test]\npreload = ${JSON.stringify(preload)}\n`);
  for (const [name, body] of Object.entries(files))
    writeFileSync(
      path.join(dir, name),
      `import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
const leak = () => mkdtempSync(path.join(os.tmpdir(), "workit-leak-"));
const at = (name: string) => path.join(${JSON.stringify(dir)}, name);
const until = async (name: string) => { while (!existsSync(at(name))) await Bun.sleep(20); };
${body}`,
    );
  const env = { ...process.env, PATH: process.env.PATH, TMPDIR: system, TMP: system, TEMP: system };
  return { dir, system, env };
};

const bunTest = ({ dir, env }: ReturnType<typeof project>, ...args: string[]) => {
  const run = spawnSync(process.execPath, ["test", ...args], {
    cwd: dir,
    env,
    encoding: "utf8",
    timeout: windowsScaled(15_000),
  });
  return { status: run.status, out: run.stdout + run.stderr };
};

/** What is left in `dir` once it is empty, or after 10 s. */
const leftIn = async (dir: string): Promise<string[]> => {
  for (let i = 0; i < 100 && readdirSync(dir).length > 0; i += 1) await Bun.sleep(100);
  return readdirSync(dir);
};

const waitFor = async (file: string): Promise<void> => {
  for (let i = 0; i < 100 && !existsSync(file); i += 1) await Bun.sleep(100);
  expect(existsSync(file)).toBe(true);
};

test.each([[[]], [["--isolate"]], [["--parallel=2"]]])(
  "Given tests that never remove their temp dirs, one of them failing, When `bun test` %p ends, Then the system temp dir is as it was",
  (args) => {
    const fixture = project({
      "a.test.ts": `test("a", () => { writeFileSync(path.join(leak(), "f"), "x"); });`,
      "b.test.ts": `test("b", () => { leak(); expect(1).toBe(2); });`,
    });
    writeFileSync(path.join(fixture.system, "someone-elses"), "keep");
    const { status, out } = bunTest(fixture, ...args);
    expect(out).toContain("1 pass");
    expect(out).toContain("1 fail");
    expect(status).toBe(1);
    expect(readdirSync(fixture.system)).toEqual(["someone-elses"]);
  },
);

test.skipIf(!posix)(
  "Given --bail, which skips every afterAll, When a test fails, Then nothing is left",
  async () => {
    const fixture = project({ "a.test.ts": `test("a", () => { leak(); expect(1).toBe(2); });` });
    expect(bunTest(fixture, "--bail").status).toBe(1);
    expect(await leftIn(fixture.system)).toEqual([]);
  },
);

test("Given two parallel workers, When one finishes its file first, Then the other's temp dirs are still there", () => {
  const { status, out } = bunTest(
    project({
      // Ends while b holds a temp dir; c starts only after a's root was removed.
      "a.test.ts": `test("a", async () => { leak(); await until("b-ready"); });`,
      "b.test.ts": `test("b", async () => {
  const mine = leak();
  writeFileSync(at("b-ready"), "");
  await until("c-ran");
  expect(existsSync(mine)).toBe(true);
});`,
      "c.test.ts": `test("c", async () => { await until("b-ready"); writeFileSync(at("c-ran"), ""); });`,
    }),
    "--parallel=2",
  );
  expect(out).toContain("3 pass");
  expect(status).toBe(0);
});

test.skipIf(!posix)(
  "Given a relative TMPDIR and --bail, When a test fails, Then the watcher still finds and removes the root",
  async () => {
    const fixture = project({ "a.test.ts": `test("a", () => { leak(); expect(1).toBe(2); });` });
    const relative = path.relative(fixture.dir, fixture.system);
    Object.assign(fixture.env, { TMPDIR: relative, TMP: relative, TEMP: relative });
    expect(bunTest(fixture, "--bail").status).toBe(1);
    expect(await leftIn(fixture.system)).toEqual([]);
  },
);

test.skipIf(!posix).each([
  ["SIGINT", "--isolate"],
  ["SIGINT", "--parallel=2"],
  ["SIGKILL", "--isolate"],
] as const)("Given a run stopped by %s (%s), Then its temp root goes too", async (signal, mode) => {
  const hang = `test("t", async () => { leak(); writeFileSync(at(path.basename(import.meta.path) + ".up"), ""); await Bun.sleep(60_000); }, 60_000);`;
  const fixture = project({ "a.test.ts": hang, "b.test.ts": hang });
  const child = spawn(process.execPath, ["test", mode], {
    cwd: fixture.dir,
    env: fixture.env,
    stdio: "ignore",
  });
  const ended = new Promise((resolve) => child.once("exit", resolve));
  await waitFor(path.join(fixture.dir, "a.test.ts.up"));
  if (mode === "--parallel=2") await waitFor(path.join(fixture.dir, "b.test.ts.up"));
  expect(readdirSync(fixture.system)).not.toEqual([]);
  child.kill(signal);
  await ended;
  expect(await leftIn(fixture.system)).toEqual([]);
});

const aged = (base: string, owner: string | null, ageMs: number): string => {
  const root = makeRunRoot(base);
  const file = path.join(root, OWNER_FILE);
  if (owner !== null) writeFileSync(file, owner);
  const at = new Date(Date.now() - ageMs);
  utimesSync(file, at, at);
  return path.basename(root);
};

test("Given roots of dead and live runs, When a later run starts, Then only a dead run's root older than a day goes", () => {
  const fixture = project({ "a.test.ts": `test("a", () => {});` });
  const { system } = fixture;
  const dead = aged(system, DEAD_OWNER, DAY_MS + 60_000);
  const recent = aged(system, DEAD_OWNER, DAY_MS - 3_600_000);
  const live = aged(system, null, 3 * DAY_MS); // owned by this process
  // Not what a run writes there, so not a run's.
  const strange = ["", "99999999", "99999999.", "x.1", `${DEAD_OWNER} y`, `${DEAD_OWNER}\n`].map(
    (owner) => aged(system, owner, 2 * DAY_MS),
  );
  mkdirSync(path.join(system, "wkt-no-owner"));
  mkdirSync(path.join(system, "workit-hook-state-old"));
  expect(readdirSync(system)).toContain(dead);
  expect(bunTest(fixture).status).toBe(0);
  expect(readdirSync(system).toSorted()).toEqual(
    [recent, live, ...strange, "wkt-no-owner", "workit-hook-state-old"].toSorted(),
  );
});

test.skipIf(!posix)(
  "Given a link named like a dead run's root, When roots are swept, Then the link and its target stay",
  () => {
    const [base, elsewhere] = [temp("base-"), temp("else-")];
    const target = path.join(elsewhere, aged(elsewhere, DEAD_OWNER, 2 * DAY_MS));
    symlinkSync(target, path.join(base, "wkt-link"));
    expect(sweepRunRoots(base)).toEqual([]);
    expect(readdirSync(base)).toEqual(["wkt-link"]);
    expect(readFileSync(path.join(target, OWNER_FILE), "utf8")).toBe(DEAD_OWNER);
  },
);

test.skipIf(!posix)(
  "Given a dir a test left without access, Then its root is still removed",
  () => {
    const root = makeRunRoot(temp("base-"));
    mkdirSync(path.join(root, "sealed", "in"), { recursive: true });
    chmodSync(path.join(root, "sealed"), 0);
    expect(removeRunRoot(root)).toBeNull();
    expect(existsSync(root)).toBe(false);
  },
);

test.skipIf(!posix)(
  "Given a TMPDIR as long as macOS's, When a test listens on a unix socket in a temp dir, Then its path fits",
  async () => {
    // /var/folders/<2>/<30>/T is 48 characters; build one as long under /tmp.
    const short = mkdtempSync("/tmp/wkt-mac-");
    try {
      const base = path.join(short, "x".repeat(48 - short.length - 1));
      mkdirSync(base);
      const dir = mkdtempSync(path.join(makeRunRoot(base), "workit-hook-state-"));
      const socket = path.join(dir, "server.sock");
      const server = net.createServer();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socket, resolve);
      });
      expect(existsSync(socket)).toBe(true);
      // Linux takes 107 characters, macOS 103.
      expect(socket.length).toBeLessThanOrEqual(103);
      await new Promise((resolve) => server.close(resolve));
    } finally {
      removeRunRoot(short);
    }
  },
);
