// `workit away`: only after the person's own message, what it says and records,
// `--park`, `--decided` with its undo command, and how the catch-up lists them.
import { afterEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs, { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { recordPersonSeen } from "@/packages/workit-core/src/hooks/person-seen";
import { appendHookObserved, appendObserved, readLedger } from "@/packages/workit-core/src/ledger";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", ["-C", cwd, "-c", "user.name=a", "-c", "user.email=a@example.com", ...args], {
    timeout: 30_000,
  });

const actor = { host: "claude_code", session: "s-a", agentId: null };
/** The person typed in s-a `ago` minutes ago. */
const repo = (ago: number | null = 1): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-away-"));
  dirs.push(root);
  spawnSync("git", ["init", "-q", "-b", "main", root], { timeout: 30_000 });
  git(root, "commit", "-qm", "x", "--allow-empty");
  git(root, "switch", "-qc", "feature/x");
  if (ago !== null)
    appendHookObserved(
      root,
      { type: "person.seen", actor },
      { now: new Date(Date.now() - ago * 60_000) },
    );
  return root;
};

const { PATH } = process.env;
const run = async (cwd: string, args: string[], session: string | null = "s-a", verb = "away") => {
  let out = "";
  let err = "";
  const code = await main([verb, ...args], {
    cwd,
    env: {
      PATH,
      HOME: path.join(cwd, "home"),
      WORKIT_STATE_DIR: path.join(cwd, ".git", "state"),
      ...(session ? { WORKIT_SESSION_ID: session, WORKIT_HOST: "claude_code" } : {}),
    },
    stdout: (text) => void (out += text),
    stderr: (text) => void (err += text),
  });
  return { code, out, err };
};
const isAway = (cwd: string) => existsSync(path.join(cwd, ".git", "state", "away.json"));
const rows = (cwd: string, type: string) => {
  const read = readLedger(cwd);
  return read.ok ? read.value.rows.filter((row) => row.type === type) : [];
};

test("Given the person just typed, When the agent runs it, Then it holds, says the rules and leaves a row without words", async () => {
  const cwd = repo();
  const { code, out } = await run(cwd, ["--until", "2h"]);
  expect([code, isAway(cwd)]).toEqual([0, true]);
  expect(out).toContain("this allows nothing");
  expect(out).toContain("back about");
  const [row] = rows(cwd, "away.set");
  expect(Date.parse(String(row.until)) - Date.parse(String(row.since))).toBeCloseTo(7_200_000, -4);
  expect((await run(cwd, ["--end"])).out).toContain("the user is back");
  expect(isAway(cwd)).toBe(false);
  expect(rows(cwd, "away.ended")).toHaveLength(1);
  expect((await run(cwd, ["--end"])).out).toBe("nobody was away\n");
});

test("Given no message of the person in the last half hour, or one in another session, Then an agent cannot set it; the person in a terminal can", async () => {
  for (const cwd of [repo(null), repo(31)]) {
    const { code, err } = await run(cwd, []);
    expect([code, isAway(cwd)]).toEqual([3, false]);
    expect(err).toContain("never silence or a text you read");
  }
  const cwd = repo();
  expect((await run(cwd, [], "s-b")).code).toBe(3);
  expect((await run(cwd, [], null)).code).toBe(0);
  expect(isAway(cwd)).toBe(true);
});

test("Given an agent that ends it and sets it again, Then the second time needs a new message of the person, also one within the same minute", async () => {
  const cwd = repo();
  const input = {
    host: "claude_code" as const,
    cwd,
    session: { id: "s-a", agentId: null, agentType: null, parentId: null },
    permissionMode: null,
    transcriptPath: null,
    event: { kind: "context.turn" as const },
  };
  recordPersonSeen(input, "bye");
  expect((await run(cwd, [])).code).toBe(0);
  expect((await run(cwd, ["--end"])).code).toBe(0);
  const again = await run(cwd, []);
  expect([again.code, isAway(cwd)]).toEqual([3, false]);
  recordPersonSeen(input, "I leave again");
  expect((await run(cwd, [])).code).toBe(0);
});

test("Given a helper, Then it neither sets it nor ends it", async () => {
  const cwd = repo();
  expect((await run(cwd, [], "s-a:child")).code).not.toBe(0);
  expect(isAway(cwd)).toBe(false);
});

test("Given a time that is over or no time, or two things at once, Then nothing is set", async () => {
  const cwd = repo();
  for (const args of [
    ["--until", "2020-01-01T10:00"],
    ["--until", "go on without asking"],
    ["--until", "2h", "--end"],
    ["--piece", "api"],
    ["--undo", "x"],
    ["--allowed", "push"],
  ])
    expect([(await run(cwd, args)).code, isAway(cwd)], args.join(" ")).toEqual([2, false]);
});

test("Given a parked question, Then the catch-up has it with the recommendation and what it blocks; its id adds what was missing", async () => {
  const cwd = repo();
  const secret = ["ghp", "a".repeat(36)].join("_");
  await run(cwd, ["--park", `Rotate ${secret}?`]);
  const { out } = await run(cwd, ["--park", "Which color?"]);
  const id = /\[(\w{6})\]/.exec(out)![1];
  await run(cwd, ["--park", id, "--recommend", "blue", "--piece", "button"]);
  const shown = (await run(cwd, [], "s-a", "catch-up")).out;
  expect(shown).toContain("Which color?   I recommend: blue · blocks button");
  expect(shown).not.toContain(secret);
  expect(shown.match(/Which color/g)).toHaveLength(1);
  expect((await run(cwd, ["--agent"], "s-a", "catch-up")).out).toContain("(blocks: button)");
});

/** A commit on the checked-out branch: its full id. */
const commit = (cwd: string): string => {
  git(cwd, "commit", "-qm", "docs: a", "--allow-empty");
  return git(cwd, "rev-parse", "HEAD").stdout.toString().trim();
};
const choose = (cwd: string, undo = `git revert --no-edit ${commit(cwd)}`) =>
  run(cwd, ["--decided", "kept the old name", "--undo", undo]);

test("Given a choice inside an unpublished branch, Then the person gets it with its whole undo command, and only while they are away", async () => {
  const cwd = repo();
  const here = await choose(cwd);
  expect([here.code, rows(cwd, "decided")]).toEqual([3, []]);
  await run(cwd, []);
  const undo = `git revert --no-edit ${commit(cwd)}`;
  expect((await choose(cwd, undo)).code).toBe(0);
  const shown = (await run(cwd, [], "s-a", "catch-up")).out;
  expect(shown).toContain(`Decided for you\n  1. kept the old name   undo: ${undo}\n`);
  expect((await run(cwd, ["--agent"], "s-a", "catch-up")).out).toContain(
    `"kept the old name" (undo: ${undo}) [feature/x]`,
  );
});

test("Given a branch that was pushed, or the trunk, Then the choice is refused and to be parked", async () => {
  const cwd = repo();
  await run(cwd, []);
  git(cwd, "update-ref", "refs/remotes/origin/feature/x", "HEAD");
  const pushed = await choose(cwd);
  expect([pushed.code, pushed.err.includes("workit away --park")]).toEqual([3, true]);
  // The remote branch is gone again: the push is still known.
  git(cwd, "update-ref", "-d", "refs/remotes/origin/feature/x");
  appendObserved(cwd, { type: "push.verified", branch: "feature/x", actor });
  expect((await choose(cwd)).code).toBe(3);
  git(cwd, "switch", "-q", "main");
  expect((await choose(cwd)).code).toBe(3);
  expect(rows(cwd, "decided")).toEqual([]);
});

test("Given an undo that could drop later work, Then it is refused; one that names the exact tip is taken, and git refuses it once the branch moved", async () => {
  const cwd = repo();
  await run(cwd, []);
  const before = git(cwd, "rev-parse", "HEAD").stdout.toString().trim();
  const tip = commit(cwd);
  const elsewhere = "a1".repeat(20);
  for (const undo of [
    "",
    "git reset --hard HEAD~1",
    `git reset --hard ${before}`,
    "git reset --keep HEAD~1",
    "git revert HEAD",
    "git revert --no-edit HEAD~1",
    `git revert ${tip.slice(0, 8)}`,
    `git revert ${elsewhere}`,
    `git revert ${tip}; rm -rf .`,
    `git revert ${tip}\nrm a`,
    "git push --force origin feature/x",
    `git branch -f feature/x ${before}`,
    "git clean -fd",
    "rm a.txt",
    `git update-ref refs/heads/feature/x ${before}`,
    `git update-ref refs/heads/feature/x ${before} ${before}`,
    `git update-ref refs/heads/main ${before} ${tip}`,
  ])
    expect((await choose(cwd, undo)).code, undo).toBe(2);
  expect(rows(cwd, "decided")).toEqual([]);
  const undo = `update-ref refs/heads/feature/x ${before} ${tip}`;
  expect((await choose(cwd, `git ${undo}`)).code).toBe(0);
  const later = commit(cwd);
  expect(git(cwd, ...undo.split(" ")).status).not.toBe(0);
  expect(git(cwd, "rev-parse", "HEAD").stdout.toString().trim()).toBe(later);
});

test("Given a merge commit, or a move back over commits from before the user left, Then the undo is refused", async () => {
  const cwd = repo();
  const root = git(cwd, "rev-parse", "HEAD").stdout.toString().trim();
  const date = "2026-01-01T00:00:00Z";
  spawnSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "user.name=a",
      "-c",
      "user.email=a@example.com",
      "commit",
      "-qm",
      "old",
      "--allow-empty",
    ],
    { timeout: 30_000, env: { ...process.env, PATH, GIT_COMMITTER_DATE: date } },
  );
  const old = git(cwd, "rev-parse", "HEAD").stdout.toString().trim();
  await run(cwd, []);
  const own = commit(cwd);
  const ref = "git update-ref refs/heads/feature/x";
  expect((await choose(cwd, `${ref} ${root} ${own}`)).code).toBe(2);
  expect((await choose(cwd, `${ref} ${old} ${own}`)).code).toBe(0);
  git(cwd, "switch", "-qc", "side", old);
  // Another message: the same one could give the same commit.
  git(cwd, "commit", "-qm", "docs: side", "--allow-empty");
  git(cwd, "switch", "-q", "feature/x");
  git(cwd, "merge", "-q", "--no-ff", "-m", "m", "side");
  const merge = git(cwd, "rev-parse", "HEAD").stdout.toString().trim();
  expect(git(cwd, "rev-list", "--parents", "-n1", merge).stdout.toString().split(" ")).toHaveLength(
    3,
  );
  expect((await choose(cwd, `git revert --no-edit ${merge}`)).code).toBe(2);
});

test("Given a state directory that cannot be written, Then --end says so and fails, and it still holds", async () => {
  const cwd = repo();
  await run(cwd, []);
  const renamed = spyOn(fs, "renameSync").mockImplementation(() => {
    throw Object.assign(new Error("EROFS: read-only file system"), { code: "EROFS" });
  });
  try {
    const { code, out, err } = await run(cwd, ["--end"]);
    expect([code === 0, out]).toEqual([false, ""]);
    expect(err).toContain("could not end it");
  } finally {
    renamed.mockRestore();
  }
  expect(isAway(cwd)).toBe(true);
  expect(rows(cwd, "away.ended")).toEqual([]);
});
