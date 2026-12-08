import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { TaskStore } from "@/packages/workit-core/src/core";
import { readLedger } from "@/packages/workit-core/src/ledger";
import { localCheckRows } from "@/packages/workit-core/src/core/policy/check-evidence";
import { scanLedger } from "@/packages/workit-core/src/stats/ledgers";

// #1053: a configured check whose exact clean tree and argv already passed is
// reused instead of spawned again; --force, a dirty tree, another argv, a
// failed run and an ad-hoc check all run the command.

const BUN = process.execPath;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = (prefix: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

/**
 * A repo on a feature branch whose `test` check appends to a counter outside
 * the repo (so a spawn is countable) and fails while `fail` exists there. The
 * check config is ignored, so changing the argv leaves the tree as it is.
 */
const setup = () => {
  const root = temp("wk-check-reuse-");
  const outside = temp("wk-check-reuse-out-");
  const counter = path.join(outside, "runs");
  const failFlag = path.join(outside, "fail");
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Workit Test");
  git(root, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(root, "a.txt"), "one\n");
  writeFileSync(path.join(root, ".gitignore"), ".workit/\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "checkout", "-qb", "feature/x");
  const configure = (extra: string[] = []) => {
    mkdirSync(path.join(root, ".workit"), { recursive: true });
    const script = `const fs=require('fs');fs.appendFileSync(${JSON.stringify(counter)},'x');process.exit(fs.existsSync(${JSON.stringify(failFlag)})?1:0)`;
    writeFileSync(
      path.join(root, ".workit", "checks.json"),
      JSON.stringify({ checks: { test: [BUN, "-e", script, ...extra] } }),
    );
  };
  configure();
  const runs = () => (existsSync(counter) ? readFileSync(counter, "utf8").length : 0);
  return { root, counter, failFlag, configure, runs };
};

const run = async (cwd: string, argv: string[]) => {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "s-agent", WORKIT_WORKSPACE_ROOT: "" },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr };
};

const checkRows = (root: string) => {
  const read = readLedger(root);
  if (!read.ok) throw new Error(read.error);
  return {
    path: read.value.path,
    rows: read.value.rows.filter((row) => row.type === "check"),
  };
};

test("G a clean tree where `workit check test` passed, W it runs again, T it spawns nothing, prints the reused line, exits 0, and the head has passing evidence that adds no stats hours", async () => {
  const { root, runs } = setup();
  expect((await run(root, ["check", "test"])).code).toBe(0);
  expect(runs()).toBe(1);
  const [first] = checkRows(root).rows;

  const again = await run(root, ["check", "test"]);
  expect(again.code).toBe(0);
  expect(runs()).toBe(1);
  expect(again.stderr).toMatch(
    new RegExp(
      `^workit check test: reused passing run ${first.id} \\(same tree ${String(first.tree).slice(0, 12)}, \\d+s ago\\); --force reruns\\n$`,
    ),
  );

  const { path: ledger, rows } = checkRows(root);
  expect(rows).toHaveLength(2);
  const head = git(root, "rev-parse", "HEAD");
  expect(rows[1]).toMatchObject({
    result: "passed",
    head,
    dirty: false,
    configured: true,
    reusedFrom: first.id,
    durationMs: null,
  });
  // Gates read the reused row as a clean passing run of the head.
  expect(localCheckRows(rows).at(-1)).toEqual({
    name: "test",
    head,
    dirty: false,
    passed: true,
    configured: true,
  });
  // A reuse of a reuse names the run that actually ran, and the branch's task
  // records it as evidence pointing at the reuse row.
  const json = await run(root, ["check", "test", "--json"]);
  const data = JSON.parse(json.stdout).data;
  expect(data).toMatchObject({ reusedFrom: first.id, evidenceId: expect.any(String) });
  const tasks = new TaskStore(root).listTasks();
  if (!tasks.ok) throw new Error(tasks.error);
  const evidence = tasks.data
    .flatMap((task) => task.evidence)
    .find((entry) => entry.data.observation?.ledgerRowId === data.ledgerRowId);
  expect(evidence?.data.observation).toMatchObject({
    durationMs: 0,
    exitCode: 0,
    ledgerRowId: data.ledgerRowId,
    logTail: [`reused passing run ${first.id}`],
  });
  // Stats count only the one real run's duration.
  expect(scanLedger(ledger, 0, Date.now() + 60_000).checks.map((check) => check.ms)).toEqual([
    first.durationMs as number,
  ]);
});

test("G a passing run on this tree, W --force, T the command runs", async () => {
  const { root, runs } = setup();
  await run(root, ["check", "test"]);
  const forced = await run(root, ["check", "test", "--force"]);
  expect(forced.code).toBe(0);
  expect(runs()).toBe(2);
  expect(forced.stderr).not.toContain("reused");
  expect(checkRows(root).rows.at(-1)?.reusedFrom).toBeUndefined();
});

test("G a passing run, W the tree is dirty, the argv changed, the last run failed or the check is ad hoc, T the command runs", async () => {
  const { root, failFlag, configure, runs } = setup();
  await run(root, ["check", "test"]);

  writeFileSync(path.join(root, "new.txt"), "untracked\n");
  await run(root, ["check", "test"]);
  expect(runs()).toBe(2);
  rmSync(path.join(root, "new.txt"));

  configure(["extra-arg"]);
  await run(root, ["check", "test"]);
  expect(runs()).toBe(3);

  // The fail flag lives outside the tree, so only --force sees it.
  writeFileSync(failFlag, "");
  expect((await run(root, ["check", "test"])).code).toBe(0);
  expect(runs()).toBe(3);
  expect((await run(root, ["check", "test", "--force"])).code).toBe(1);
  rmSync(failFlag);
  // The last run on this tree failed, so the earlier pass is not reused.
  expect((await run(root, ["check", "test"])).code).toBe(0);
  expect(runs()).toBe(5);
  // ...and now that it passed again, it is.
  expect((await run(root, ["check", "test"])).stderr).toContain("reused passing run");
  expect(runs()).toBe(5);

  const adHoc = [BUN, "-e", "process.exit(0)"];
  await run(root, ["check", "--name", "smoke", "--", ...adHoc]);
  const second = await run(root, ["check", "--name", "smoke", "--", ...adHoc]);
  expect(second.stderr).not.toContain("reused");
  const smoke = checkRows(root).rows.filter((row) => row.name === "smoke");
  expect(smoke).toHaveLength(2);
  expect(smoke.every((row) => typeof row.durationMs === "number")).toBe(true);
});
