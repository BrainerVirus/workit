// A verdict binds the commit its judge worked on, never one the branch moved
// to meanwhile (audit V1). Each case drives the CLI with the judge's own
// session; the gate is what `ledger check` reads for the branch's tip.
import { afterEach, expect, test } from "bun:test";
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { recordIssuedSession } from "@/packages/workit-core/src/host-session";
import { appendHookObserved, appendObserved } from "@/packages/workit-core/src/ledger";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SPAWN: SpawnSyncOptionsWithStringEncoding = {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
};

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync("git", args, { ...SPAWN, cwd, timeout: 30_000 });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const commit = (root: string, file: string, content: string, date?: string): string => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), content);
  git(root, "add", "-A");
  const env = date ? { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : {};
  const made = spawnSync("git", ["commit", "-qm", `edit ${file}`], {
    ...SPAWN,
    cwd: root,
    timeout: 30_000,
    env: { ...process.env, ...env },
  });
  if (made.status !== 0) throw new Error(made.stderr);
  return git(root, "rev-parse", "HEAD");
};

const temp = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-judged-head-"));
  dirs.push(dir);
  return dir;
};

const identity = (root: string) => {
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Workit Test");
  git(root, "config", "commit.gpgsign", "false");
};

/** feature/x at s1 over main, checked out: the author's worktree. */
const authored = (date?: string) => {
  const root = temp();
  git(root, "init", "-q", "-b", "main");
  identity(root);
  commit(root, "a.ts", "export const a = 1;\n", date);
  git(root, "checkout", "-qb", "feature/x");
  const s1 = commit(root, "b.ts", "export const b = 1;\n", date);
  return { root, s1 };
};

const run = async (cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) => {
  let stdout = "";
  let stderr = "";
  const code = await main([...argv, "--json"], {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "s-judge", ...env },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr, json: JSON.parse(stdout) };
};

const start = (root: string, env?: NodeJS.ProcessEnv) =>
  run(root, ["ledger", "check", "--branch", "feature/x"], env);
const record = (root: string, result: string, extra: string[] = [], env?: NodeJS.ProcessEnv) =>
  run(root, ["ledger", "verdict", result, "--how", "x", "--branch", "feature/x", ...extra], env);
const accepted = async (root: string): Promise<boolean> =>
  (await run(root, ["ledger", "check", "--branch", "feature/x"], { WORKIT_SESSION_ID: "s-gate" }))
    .json.data.accepted.accepted;
const verdicts = async (root: string) =>
  (await run(root, ["ledger", "list", "--type", "verdict"])).json.data.rows;

test("Given a judge that started at s1 and an author that commits s2, When it records verified, Then it is refused with both commits and what changed, and each way on works", async () => {
  const { root, s1 } = authored();
  await start(root);
  const s2 = commit(root, "b.ts", "export const b = 2;\n");
  const refused = await record(root, "verified");
  expect(refused.code, refused.stdout).toBe(3);
  expect(refused.json.error).toStartWith("head_moved: ");
  for (const text of [s1.slice(0, 12), s2.slice(0, 12), "an older commit of it", "b.ts", "1 file"])
    expect(refused.json.error).toContain(text);
  expect(refused.json.unblock).toContain(`--head ${s1.slice(0, 12)}`);
  expect(refused.json.unblock).toContain(`--head ${s2.slice(0, 12)}`);
  expect(await verdicts(root)).toEqual([]);

  const old = await record(root, "verified", ["--head", s1.slice(0, 12)]);
  expect(old.code, old.stdout).toBe(0);
  expect(old.json.data.head).toBe(s1);
  expect(await accepted(root)).toBe(false);

  const moved = await record(root, "verified", ["--head", s2.slice(0, 12)]);
  expect(moved.code, moved.stdout).toBe(0);
  expect(moved.json.data.head).toBe(s2);
  expect(await accepted(root)).toBe(true);
});

test("Given nobody committed meanwhile, or a judge that left no trace, When it records verified, Then the plain command binds the tip", async () => {
  const { root, s1 } = authored();
  const untraced = await record(root, "verified", [], { WORKIT_SESSION_ID: "s-other" });
  expect(untraced.json.data.head).toBe(s1);
  await start(root);
  const plain = await record(root, "verified");
  expect(plain.code, plain.stdout).toBe(0);
  expect(plain.json.data.head).toBe(s1);
});

test("Given a docs commit or a clean rebase meanwhile, When the judge records verified, Then the plain command is recorded and accepted", async () => {
  const { root } = authored();
  await start(root);
  commit(root, "docs/notes.md", "notes\n");
  const docs = await record(root, "verified");
  expect(docs.code, docs.stdout).toBe(0);
  expect(await accepted(root)).toBe(true);

  const rebased = authored().root;
  await start(rebased);
  git(rebased, "checkout", "-q", "main");
  commit(rebased, "c.ts", "export const c = 1;\n");
  git(rebased, "checkout", "-q", "feature/x");
  git(rebased, "rebase", "-q", "main");
  const after = await record(rebased, "verified");
  expect(after.code, after.stdout).toBe(0);
  expect(await accepted(rebased)).toBe(true);
});

test("Given a judge whose verdict failed s1, When it looks at s2 and records verified, Then the verdict binds s2; a further s3 is refused", async () => {
  const { root, s1 } = authored();
  await start(root);
  expect((await record(root, "failed")).json.data.head).toBe(s1);
  const s2 = commit(root, "b.ts", "export const b = 2;\n");
  await start(root);
  const again = await record(root, "verified");
  expect(again.code, again.stdout).toBe(0);
  expect(again.json.data.head).toBe(s2);

  commit(root, "b.ts", "export const b = 3;\n");
  await start(root);
  commit(root, "b.ts", "export const b = 4;\n");
  expect((await record(root, "verified")).code).toBe(3);
});

test("Given s2 landed while a judge worked, When it records failed or blocked, Then it is never refused and binds s1", async () => {
  for (const result of ["failed", "blocked"]) {
    const { root, s1 } = authored();
    await start(root);
    commit(root, "b.ts", "export const b = 2;\n");
    const recorded = await record(root, result);
    expect(recorded.code, recorded.stdout).toBe(0);
    expect(recorded.json.data.head).toBe(s1);
    expect(recorded.stderr).toContain(`recorded for ${s1.slice(0, 12)}`);
  }
});

test("Given a judge that corrects its own verdict on s1 after s2 landed, When it records --supersedes, Then s2 is not accepted by it", async () => {
  const { root } = authored();
  const first = await record(root, "failed");
  commit(root, "b.ts", "export const b = 2;\n");
  const refused = await record(root, "verified", ["--supersedes", first.json.data.id]);
  expect(refused.code, refused.stdout).toBe(3);
  expect(refused.json.error).toStartWith("head_moved: ");
});

test("Given an author that last saw s1 and another session's s2, When it records --self, Then it is refused; once its own check ran on s2, it is recorded", async () => {
  const { root, s1 } = authored();
  const actor = { host: "cli", session: "s-author", agentId: null };
  appendObserved(root, { type: "commit.recorded", actor, branch: "feature/x", head: s1 });
  const s2 = commit(root, "b.ts", "export const b = 2;\n");
  appendObserved(root, {
    type: "commit.recorded",
    actor: { ...actor, session: "s-colleague" },
    branch: "feature/x",
    head: s2,
  });
  const env = { WORKIT_SESSION_ID: "s-author" };
  const refused = await record(root, "tests-verified", ["--self"], env);
  expect(refused.code, refused.stdout).toBe(3);
  expect(refused.json.error).toStartWith("head_moved: ");
  appendObserved(root, {
    type: "check",
    actor,
    branch: "feature/x",
    head: s2,
    dirty: false,
    name: "test",
    result: "passed",
  });
  expect((await record(root, "tests-verified", ["--self"], env)).json.data.head).toBe(s2);
});

test("Given an author's own later commit that no row names, When it records --self, Then the plain command binds the tip", async () => {
  const { root, s1 } = authored();
  const actor = { host: "cli", session: "s-author", agentId: null };
  appendObserved(root, { type: "commit.recorded", actor, branch: "feature/x", head: s1 });
  const s2 = commit(root, "b.ts", "export const b = 2;\n");
  const own = await record(root, "tests-verified", ["--self"], { WORKIT_SESSION_ID: "s-author" });
  expect(own.code, own.stdout).toBe(0);
  expect(own.json.data.head).toBe(s2);
});

test("Given a subagent of the lead that shares its shell and s2 landed, When it records --set, Then nothing is recorded in the set or the ledger", async () => {
  const { root } = authored();
  const token = recordIssuedSession(root, "lead", "lead:agent1");
  if (token === null) throw new Error("no token issued");
  const env = { WORKIT_SESSION_ID: "lead", WORKIT_HOST: "claude_code" };
  appendHookObserved(root, {
    type: "judge.seen",
    actor: { host: "claude_code", session: "lead", agentId: "agent1" },
    branch: "feature/x",
    head: git(root, "rev-parse", "HEAD"),
  });
  commit(root, "b.ts", "export const b = 2;\n");
  const flags = ["--session", "lead:agent1", `--token=${token}`];
  const refused = await record(root, "verified", [...flags, "--set", "deps"], env);
  expect(refused.code, refused.stdout).toBe(3);
  expect(refused.json.error).toStartWith("head_moved: ");
  expect(await verdicts(root)).toEqual([]);
});

test("Given a reviewer whose only trace is loading the review skill at s1, When s2 landed since, Then verified is refused naming both", async () => {
  const { root, s1 } = authored("2026-01-01T00:00:00Z");
  appendHookObserved(root, {
    type: "skill.loaded",
    actor: { host: "opencode", session: "s-judge", agentId: null },
    skill: "workit-review",
    via: "tool",
  });
  const later = new Date(Date.now() + 5_000).toISOString();
  commit(root, "b.ts", "export const b = 2;\n", later);
  const refused = await record(root, "verified");
  expect(refused.code, refused.stdout).toBe(3);
  expect(refused.json.error).toContain(s1.slice(0, 12));
});

test("Given a judge in its own clone standing detached on s1, When it fetched s2, Then verified is refused until it checks s2 out", async () => {
  const { root, s1 } = authored();
  const clone = path.join(temp(), "clone");
  git(root, "clone", "-q", root, clone);
  git(clone, "remote", "set-head", "origin", "main");
  git(clone, "switch", "-q", "--detach", s1);
  git(clone, "branch", "-qD", "feature/x");
  const s2 = commit(root, "b.ts", "export const b = 2;\n");
  git(clone, "fetch", "-q");
  const base = ["--base", "origin/main"];
  git(clone, "fetch", "-q", "origin", "main:refs/remotes/origin/main");
  const refused = await record(clone, "verified", base);
  expect(refused.code, refused.stdout).toBe(3);
  expect(refused.json.error).toContain(s1.slice(0, 12));
  git(clone, "switch", "-q", "--detach", s2);
  const recorded = await record(clone, "verified", base);
  expect(recorded.code, recorded.stdout).toBe(0);
  expect(recorded.json.data.head).toBe(s2);
});

test("Given a judge in the author's worktree and s2 pushed to the PR, When it records by number, Then it is refused naming s1", async () => {
  const { root, s1 } = authored();
  const bare = path.join(temp(), "bare.git");
  git(root, "init", "-q", "--bare", bare);
  git(root, "remote", "add", "origin", bare);
  git(root, "push", "-q", "origin", "main", "feature/x", "feature/x:refs/pull/7/head");
  await start(root);
  const s2 = commit(root, "b.ts", "export const b = 2;\n");
  git(root, "push", "-q", "origin", "feature/x", "feature/x:refs/pull/7/head");
  const byNumber = ["ledger", "verdict", "verified", "--how", "x", "--pr", "7"];
  const refused = await run(root, byNumber);
  expect(refused.code, refused.stdout).toBe(3);
  expect(refused.json.error).toContain(s1.slice(0, 12));
  const looked = await run(root, [...byNumber, "--head", s2]);
  expect(looked.code, looked.stdout).toBe(0);
  expect(looked.json.data.head).toBe(s2);
});

test("Given a commit that is not the branch's, When a verdict names it with --head, Then it is refused", async () => {
  const { root } = authored();
  const base = git(root, "rev-parse", "main");
  for (const head of [base, "deadbeef", "main"])
    expect((await record(root, "verified", ["--head", head])).code).toBe(2);
});
