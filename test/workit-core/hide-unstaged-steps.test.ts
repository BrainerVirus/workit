// Audit N7: the steps that hide a partly staged file's unstaged rest and put
// it back, interrupted before each of their file-system calls: once by a kill,
// once by another writer saving the file. Every run is a real process, and
// nothing the file ever held is lost.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { processAlive } from "@/packages/workit-core/src/git/hide-unstaged";
import { sweepUnstagedBackups } from "@/packages/workit-core/src/git/unstaged-backups";

setDefaultTimeout(120_000);

const HIDE = path.resolve(import.meta.dir, "../../packages/workit-core/src/git/hide-unstaged.ts");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const STAGED = "A\nb\nc\nd\ne\nf\ng\n";
const ORIGINAL = "A\nb\nc\nd\ne\nf\nG\n";

const git = (cwd: string, ...args: string[]) => {
  const run = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 20_000 });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
};

/** A repo with f.txt staged in part. */
const partly = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-hide-steps-"));
  roots.push(root);
  const cwd = path.join(root, "repo");
  mkdirSync(cwd);
  git(cwd, "init", "-q", "-b", "feature/x");
  git(cwd, "config", "core.autocrlf", "false");
  const file = path.join(cwd, "f.txt");
  writeFileSync(file, STAGED);
  git(cwd, "add", "f.txt");
  writeFileSync(file, ORIGINAL);
  return { root, cwd: realpathSync.native(cwd), file };
};

/**
 * Hides f.txt and puts it back in its own process. Before file-system call
 * number `at` it runs `act`: a kill, or a save of f.txt by "another writer".
 * Prints how many calls there were.
 */
const child = (root: string, cwd: string, at: number, act: "kill" | "write" | "rename") => {
  const script = path.join(root, "child.ts");
  writeFileSync(
    script,
    `import fs from "node:fs";
const real = { ...fs };
let calls = 0;
const act = () => {
  if (${JSON.stringify(act)} === "kill") process.kill(process.pid, "SIGKILL");
  let text = "";
  try { text = real.readFileSync("f.txt", "utf8"); } catch {}
  real.writeFileSync("../at", text);
  // A writer that edits what it read; with the file moved aside it saves what it had.
  const edited = (text || ${JSON.stringify(STAGED)}).replace("d\\n", "edited\\n");
  if (${JSON.stringify(act)} === "write") real.writeFileSync("f.txt", edited);
  else { real.writeFileSync("../new", edited); real.renameSync("../new", "f.txt"); }
};
for (const name of ["writeFileSync", "mkdirSync", "renameSync", "linkSync", "symlinkSync", "chmodSync", "copyFileSync", "rmSync"]) {
  const call = real[name];
  fs[name] = (...args) => { calls += 1; if (calls === ${at}) act(); return call(...args); };
}
const { hideUnstaged } = await import(${JSON.stringify(HIDE)});
const hidden = hideUnstaged(process.cwd(), ["f.txt"]);
if ("error" in hidden) throw new Error(hidden.error);
real.writeFileSync("../hidden", real.readFileSync("f.txt"));
const said = hidden.restore();
console.log(JSON.stringify({ calls, said }));
`,
  );
  const run = spawnSync(process.execPath, [script], { cwd, encoding: "utf8", timeout: 30_000 });
  return { ...run, answer: run.status === 0 ? JSON.parse(run.stdout) : null };
};

const stores = (cwd: string) => {
  const dir = path.join(cwd, ".git", "workit");
  return existsSync(dir) ? readdirSync(dir).map((name) => path.join(dir, name)) : [];
};

const strays = (cwd: string) => readdirSync(cwd).filter((name) => name.startsWith(".workit-"));

/**
 * What the sweep did with each folder. Windows may give the pid of the killed process to a new one,
 * which reads as a commit in progress: then it sweeps once more when that pid is free.
 */
const sweep = (cwd: string): string => {
  const swept = () =>
    sweepUnstagedBackups(cwd, { apply: true })
      .backups.map(({ action, reason }) => `${action}: ${reason}`)
      .join("; ");
  const first = swept();
  const pid = /commit in progress \(pid (\d+)\)/.exec(first)?.[1];
  if (!pid) return first;
  for (let tries = 0; tries < 100 && processAlive(Number(pid)); tries++) Bun.sleepSync(100);
  return `${first}; then ${swept()}`;
};

test("Given no interruption, Then the hooks see the staged content and the file gets its original back", () => {
  const { root, cwd, file } = partly();
  const run = child(root, cwd, 0, "kill");
  expect(run.status, run.stderr).toBe(0);
  expect(run.answer.said).toBeNull();
  // Fewer would mean the calls below are not the ones that matter.
  expect(run.answer.calls).toBeGreaterThan(12);
  expect(readFileSync(path.join(root, "hidden"), "utf8")).toBe(STAGED);
  expect(readFileSync(file, "utf8")).toBe(ORIGINAL);
  expect(stores(cwd)).toEqual([]);
  expect(strays(cwd)).toEqual([]);
});

test("Given a kill before any one of the steps, When gc --unstaged --apply runs, Then the file is its original again", () => {
  for (let at = 1; ; at += 1) {
    const { root, cwd, file } = partly();
    const run = child(root, cwd, at, "kill");
    if (run.status === 0) {
      expect(at).toBeGreaterThan(12);
      return;
    }
    // Killed, not failed: it had nothing to say.
    expect(run.stderr).toBe("");
    const step = `killed before call ${at}, sweep: ${sweep(cwd)}`;
    expect(readFileSync(file, "utf8"), step).toBe(ORIGINAL);
    expect(strays(cwd), step).toEqual([]);
  }
});

for (const how of ["write", "rename"] as const)
  test(`Given another writer saving the file (${how}) before any one of the steps, Then its edit and the unstaged rest both survive`, () => {
    for (let at = 1; ; at += 1) {
      const { root, cwd, file } = partly();
      const run = child(root, cwd, at, how);
      expect(run.status, `edit before call ${at}: ${run.stderr}`).toBe(0);
      if (!existsSync(path.join(root, "at"))) {
        expect(at).toBeGreaterThan(12);
        return;
      }
      const now = readFileSync(file, "utf8");
      expect(now, `edit before call ${at}`).toContain("edited\n");
      const copies = stores(cwd).flatMap((dir) =>
        readdirSync(dir)
          .filter((name) => /^(?:\d+|displaced-\d+)$/u.test(name))
          .map((name) => readFileSync(path.join(dir, name), "utf8")),
      );
      expect(
        [now, ...copies].some((text) => text.includes("G\n")),
        `edit before call ${at}: ${now}`,
      ).toBe(true);
      if (copies.length) expect(run.answer.said).toContain(stores(cwd)[0]);
      expect(strays(cwd), `edit before call ${at}`).toEqual([]);
    }
  });
