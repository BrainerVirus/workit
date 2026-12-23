// A passing verdict names the commit it judged (--head), so a commit that lands
// while the judge reads is never approved unseen (audit V1). The gate is what
// `ledger check` reads for the branch's tip.
import { afterEach, expect, test } from "bun:test";
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { recordIssuedSession } from "@/packages/workit-core/src/host-session";
import { appendObserved } from "@/packages/workit-core/src/ledger";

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

const commit = (root: string, file: string, content: string): string => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), content);
  git(root, "add", "-A");
  git(root, "commit", "-qm", `edit ${file}`);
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
const authored = () => {
  const root = temp();
  git(root, "init", "-q", "-b", "main");
  identity(root);
  commit(root, "a.ts", "export const a = 1;\n");
  git(root, "checkout", "-qb", "feature/x");
  const s1 = commit(root, "b.ts", "export const b = 1;\n");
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

const record = (root: string, result: string, extra: string[] = [], env?: NodeJS.ProcessEnv) =>
  run(root, ["ledger", "verdict", result, "--how", "x", "--branch", "feature/x", ...extra], env);
const accepted = async (root: string): Promise<boolean> =>
  (await run(root, ["ledger", "check", "--branch", "feature/x"], { WORKIT_SESSION_ID: "s-gate" }))
    .json.data.accepted.accepted;
const verdicts = async (root: string) =>
  (await run(root, ["ledger", "list", "--type", "verdict"])).json.data.rows;
const authoredBy = (root: string, session: string) =>
  appendObserved(root, {
    type: "commit.recorded",
    actor: { host: "cli", session, agentId: null },
    branch: "feature/x",
    head: git(root, "rev-parse", "feature/x"),
  });

test("Given a commit that landed while a judge read, When it records a pass without --head, Then it is refused naming the tip, and no command carries it", async () => {
  const { root, s1 } = authored();
  const s2 = commit(root, "b.ts", "export const b = 2;\n");
  for (const result of ["verified", "tests-verified", "type-check-only"])
    for (const head of [
      [],
      ["--head", "HEAD"],
      ["--head", "feature/x"],
      ["--head", s2.slice(0, 6)],
    ]) {
      const refused = await record(root, result, head);
      expect(refused.code, refused.stdout).toBe(2);
      expect(refused.json.error).toBe(
        `head_required: say which commit you judged; the tip of feature/x is ${s2.slice(0, 12)} "edit b.ts", landed 0 min ago`,
      );
      expect(refused.json.unblock).toContain("--head <sha>");
      expect(refused.json.unblock).not.toContain(s2.slice(0, 7));
    }
  expect(await verdicts(root)).toEqual([]);

  const old = await record(root, "verified", ["--head", s1.slice(0, 7)]);
  expect(old.code, old.stdout).toBe(0);
  expect(old.json.data.head).toBe(s1);
  for (const text of [s1.slice(0, 12), s2.slice(0, 12), "1 file changed", "b.ts", "recheck"])
    expect(old.stderr).toContain(text);
  expect(await accepted(root)).toBe(false);

  const tip = await record(root, "verified", ["--head", s2]);
  expect(tip.json.data.head).toBe(s2);
  expect(tip.stderr).toBe("");
  expect(await accepted(root)).toBe(true);
});

test("Given a docs commit after the judged one, When the judge names what it read, Then the verdict binds it and the gate accepts it", async () => {
  const { root, s1 } = authored();
  commit(root, "docs/notes.md", "notes\n");
  expect((await record(root, "verified", ["--head", s1])).json.data.head).toBe(s1);
  expect(await accepted(root)).toBe(true);
});

test("Given a rebase, an amended message or a squash with the same patch, When the judge names the commit it read, Then the tip is bound and the output says so", async () => {
  const rewrites: Array<(root: string) => void> = [
    (root) => {
      git(root, "checkout", "-q", "main");
      commit(root, "c.ts", "export const c = 1;\n");
      git(root, "checkout", "-q", "feature/x");
      git(root, "rebase", "-q", "main");
    },
    (root) => void git(root, "commit", "-q", "--amend", "-m", "another message"),
    (root) => {
      git(root, "reset", "-q", "--soft", "main");
      git(root, "commit", "-qm", "squashed");
    },
  ];
  for (const rewrite of rewrites) {
    const { root } = authored();
    const read = commit(root, "d.ts", "export const d = 1;\n");
    rewrite(root);
    const tip = git(root, "rev-parse", "HEAD");
    const recorded = await record(root, "verified", ["--head", read]);
    expect(recorded.code, recorded.stdout).toBe(0);
    expect(recorded.json.data.head).toBe(tip);
    expect(recorded.stderr).toContain(`recorded for the tip ${tip.slice(0, 12)}`);
    expect(await accepted(root)).toBe(true);
  }
});

test("Given an amend that changed the code, When the judge names the commit it read, Then that commit is bound and the gate does not accept the tip", async () => {
  const { root, s1 } = authored();
  writeFileSync(path.join(root, "b.ts"), "export const b = 2;\n");
  git(root, "commit", "-qa", "--amend", "--no-edit");
  const recorded = await record(root, "verified", ["--head", s1]);
  expect(recorded.code, recorded.stdout).toBe(0);
  expect(recorded.json.data.head).toBe(s1);
  expect(recorded.stderr).toContain("no longer in feature/x");
  expect(await accepted(root)).toBe(false);
});

test("Given a failed or blocked verdict or --self, When no --head is given, Then the tip is bound; with one, that commit", async () => {
  for (const [result, ...flags] of [["failed"], ["blocked"], ["tests-verified", "--self"]]) {
    const { root, s1 } = authored();
    const s2 = commit(root, "b.ts", "export const b = 2;\n");
    const plain = await record(root, result, flags);
    expect(plain.code, plain.stdout).toBe(0);
    expect(plain.json.data.head).toBe(s2);
    expect((await record(root, result, [...flags, "--head", s1])).json.data.head).toBe(s1);
  }
});

test("Given the branch's author, When it records a pass with no --head or a bad one, Then it gets author_verdict and no word about --head", async () => {
  const { root } = authored();
  authoredBy(root, "s-judge");
  for (const head of [[], ["--head", "HEAD"]]) {
    const refused = await record(root, "verified", head);
    expect(refused.code).toBe(3);
    expect(refused.json.error).toStartWith("author_verdict");
    expect(refused.stdout).not.toContain("--head");
  }
});

test("Given a set verdict, When it names no commit, Then nothing is shared; when it names an older one, Then the set holds that commit's diff", async () => {
  const { root, s1 } = authored();
  const token = recordIssuedSession(root, "lead", "lead:agent1");
  if (token === null) throw new Error("no token issued");
  const env = { WORKIT_SESSION_ID: "lead", WORKIT_HOST: "claude_code" };
  const flags = ["--session", "lead:agent1", `--token=${token}`, "--set", "deps"];
  const s2 = commit(root, "b.ts", "export const b = 2;\n");
  const refused = await record(root, "verified", flags, env);
  expect(refused.json.error).toStartWith("head_required");
  expect(await verdicts(root)).toEqual([]);
  const old = await record(root, "verified", [...flags, "--head", s1], env);
  const tip = await record(root, "verified", [...flags, "--head", s2], env);
  expect(old.json.data).toMatchObject({ head: s1, set: { name: "deps" } });
  expect(tip.json.data.set.hash).not.toBe(old.json.data.set.hash);
});

test("Given a judge replacing its own verdict, When it names no commit with --supersedes, Then it is refused", async () => {
  const { root, s1 } = authored();
  const first = await record(root, "failed");
  const flags = ["--supersedes", first.json.data.id];
  expect((await record(root, "verified", flags)).json.error).toStartWith("head_required");
  expect((await record(root, "verified", [...flags, "--head", s1])).code).toBe(0);
});

test("Given a PR by number, When a pass names no commit, Then it is refused; an older one is not the PR's head", async () => {
  const { root, s1 } = authored();
  const bare = path.join(temp(), "bare.git");
  git(root, "init", "-q", "--bare", bare);
  git(root, "remote", "add", "origin", bare);
  const s2 = commit(root, "b.ts", "export const b = 2;\n");
  git(root, "push", "-q", "origin", "main", "feature/x", "feature/x:refs/pull/7/head");
  const byNumber = ["ledger", "verdict", "verified", "--how", "x", "--pr", "7"];
  for (const head of [[], ["--head", "HEAD"]])
    expect((await run(root, [...byNumber, ...head])).json.error).toStartWith("head_required");
  expect((await run(root, [...byNumber, "--head", s1])).json.error).toStartWith("head_moved");
  expect((await run(root, [...byNumber, "--head", s2])).json.data.head).toBe(s2);
});

test("Given a configured check green only in the CI of the judged commit, When a docs commit moved the tip, Then the verdict on the judged commit records", async () => {
  const { root } = authored();
  // Over 100 lines: a lane that needs the configured checks.
  commit(root, "big.ts", "export {};\n".repeat(150));
  const read = commit(root, ".workit/checks.json", '{"checks":{"test":["true"]}}\n');
  const actor = { host: "cli", session: "s-lead", agentId: null };
  const status = { type: "pr.status", actor, branch: "feature/x", head: read, pr: 7 };
  commit(root, "docs/notes.md", "notes\n");
  appendObserved(root, { ...status, checks: "failing" });
  expect((await record(root, "verified", ["--head", read])).json.error).toContain("check_missing");
  appendObserved(root, { ...status, checks: "passing" });
  expect((await record(root, "verified", ["--head", read])).json.data.head).toBe(read);
});

test("Given a commit that is not the branch's, When a verdict names it with --head, Then it is refused", async () => {
  const { root } = authored();
  const base = git(root, "rev-parse", "main");
  git(root, "checkout", "-q", "main");
  git(root, "checkout", "-qb", "feature/y");
  const other = commit(root, "y.ts", "export const y = 1;\n");
  for (const head of [base, "deadbeef", other]) {
    const refused = await record(root, "verified", ["--head", head]);
    expect(refused.code).toBe(2);
    expect(refused.json.error).toContain("is not the head of feature/x");
  }
});
