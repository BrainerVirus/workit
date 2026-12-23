import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { rerunLogPath } from "@/packages/workit-core/src/forge/reruns";

// Two `ci rerun`s of one head in two real processes. The forge is a stub that
// notes each rerun in `posts` and, for the slow process, answers only once
// the test writes `go`.

setDefaultTimeout(60_000);

const REPORT = path.resolve(import.meta.dir, "../../../packages/workit-core/src/forge/report.ts");
const HEAD = "a".repeat(40);

const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const setup = () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-rerun-race-")));
  dirs.push(root);
  spawnSync("git", ["init", "-q", "-b", "main", root], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
  const script = path.join(root, "rerun.ts");
  writeFileSync(
    script,
    `import { appendFileSync, existsSync } from "node:fs";
import { executeBranchRerun } from ${JSON.stringify(REPORT)};
const [root, slow] = process.argv.slice(2);
const check = { name: "test", context: "test", state: "failing", conclusion: "failure", url: null, runId: 7, jobId: 8, scope: null, required: null };
const forge = { kind: "github", repo: "o/r", rerun: () => {
  appendFileSync(root + "/posts", "rerun\\n");
  while (slow === "slow" && !existsSync(root + "/go")) Bun.sleepSync(10);
  return { ok: true, data: null };
} };
const out = executeBranchRerun(root, { forge } as any, "main", { sha: ${JSON.stringify(HEAD)}, checks: [check], requiredKnown: false } as any, { failed: true, names: [], reason: "flake", force: false });
console.log(JSON.stringify(out));
`,
  );
  const lock = rerunLogPath(root)!.replace(/\.jsonl$/u, ".lock");
  const start = (speed: "slow" | "fast") => {
    const child = spawn(process.execPath, [script, root, speed], {
      cwd: root,
      stdio: ["ignore", "pipe", "inherit"],
    });
    children.push(child);
    let stdout = "";
    child.stdout.on("data", (chunk) => void (stdout += chunk));
    const done = new Promise<string>((resolve) => child.on("close", () => resolve(stdout)));
    return { child, done, result: async () => JSON.parse(await done) };
  };
  const posts = () =>
    existsSync(path.join(root, "posts"))
      ? readFileSync(path.join(root, "posts"), "utf8").trim().split("\n").length
      : 0;
  const posted = async () => {
    for (const until = Date.now() + 30_000; posts() === 0; await Bun.sleep(10))
      if (Date.now() > until) throw new Error("the slow rerun never reached the forge");
  };
  return { root, lock, start, posts, posted, go: () => writeFileSync(path.join(root, "go"), "") };
};

test("Given a ci rerun whose forge call outlasts a minute, When a second one starts, Then it is busy and the forge gets one rerun", async () => {
  const race = setup();
  const slow = race.start("slow");
  await race.posted();
  const old = new Date(Date.now() - 5 * 60_000);
  utimesSync(race.lock, old, old);

  expect(await race.start("fast").result()).toMatchObject({ ok: false, code: "busy" });
  expect(race.posts()).toBe(1);

  race.go();
  expect(await slow.result()).toMatchObject({ ok: true, data: { recorded: true } });
  expect(existsSync(race.lock)).toBe(false);
  const third = await race.start("fast").result();
  expect(third.error).toStartWith("rerun_limit:");
  expect(race.posts()).toBe(1);
});

test("Given a lock that now belongs to another call, When the slow owner ends, Then it leaves that lock alone", async () => {
  const race = setup();
  const slow = race.start("slow");
  await race.posted();
  rmSync(race.lock);
  writeFileSync(race.lock, "another owner");
  race.go();
  expect((await slow.result()).ok).toBe(true);
  expect(readFileSync(race.lock, "utf8")).toBe("another owner");
});

test("Given a ci rerun killed while the forge handles it, When the next one starts, Then the dead lock is taken over at once and the rerun counts", async () => {
  const race = setup();
  const slow = race.start("slow");
  await race.posted();
  slow.child.kill("SIGKILL");
  await slow.done;
  const next = await race.start("fast").result();
  expect(next.error).toStartWith("rerun_limit:");
  expect(race.posts()).toBe(1);
  expect(existsSync(race.lock)).toBe(false);
});
