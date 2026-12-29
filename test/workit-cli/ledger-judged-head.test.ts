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
import { appendObserved, recordVerdict } from "@/packages/workit-core/src/ledger";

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
  expect(old.code, old.stdout).toBe(3);
  expect(old.json.error).toBe(
    `head_moved: ${s1.slice(0, 12)} is not the tip of feature/x; since then: 1 file changed, 1 insertion(+), 1 deletion(-) (b.ts)`,
  );
  expect(old.json.unblock).toContain(`git diff ${s1.slice(0, 12)} ${s2.slice(0, 12)}`);
  expect(old.json.unblock).toContain(`--head ${s2.slice(0, 12)}`);
  expect(await verdicts(root)).toEqual([]);

  const tip = await record(root, "verified", ["--head", s2]);
  expect(tip.json.data.head).toBe(s2);
  expect(tip.stderr).toBe("");
  expect(await accepted(root)).toBe(true);
});

test("Given a docs commit after the judged one, When the judge names what it read, Then it is refused; naming the tip records and is accepted", async () => {
  const { root, s1 } = authored();
  const s2 = commit(root, "docs/notes.md", "notes\n");
  const old = await record(root, "verified", ["--head", s1]);
  expect(old.code, old.stdout).toBe(3);
  expect(old.json.error).toStartWith("head_moved: ");
  expect(old.json.error).toContain("docs/notes.md");
  expect(await verdicts(root)).toEqual([]);
  expect((await record(root, "verified", ["--head", s2])).json.data.head).toBe(s2);
  expect(await accepted(root)).toBe(true);
});

// A test for each: all four in one make four repositories and some 200 git calls,
// more than 15 s on a loaded runner.
const REWRITES: Record<string, (root: string) => void> = {
  "a rebase": (root) => {
    git(root, "checkout", "-q", "main");
    commit(root, "c.ts", "export const c = 1;\n");
    git(root, "checkout", "-q", "feature/x");
    git(root, "rebase", "-q", "main");
  },
  "an amended message": (root) =>
    void git(root, "commit", "-q", "--amend", "-m", "another message"),
  "an empty commit": (root) =>
    void git(root, "commit", "-q", "--allow-empty", "-m", "retrigger CI"),
  "a squash": (root) => {
    git(root, "reset", "-q", "--soft", "main");
    git(root, "commit", "-qm", "squashed");
  },
};
for (const [name, rewrite] of Object.entries(REWRITES))
  test(`Given ${name} with the same patch, When the judge names the commit it read, Then the tip is bound and the output says so`, async () => {
    const { root } = authored();
    const read = commit(root, "d.ts", "export const d = 1;\n");
    rewrite(root);
    const tip = git(root, "rev-parse", "HEAD");
    const recorded = await record(root, "verified", ["--head", read]);
    expect(recorded.code, recorded.stdout).toBe(0);
    expect(recorded.json.data.head).toBe(tip);
    expect(recorded.stderr).toContain(`recorded for the tip ${tip.slice(0, 12)}`);
    expect(await accepted(root)).toBe(true);
  });

test("Given an amend that changed the code, When the judge names the commit it read, Then a pass is refused and a failure is recorded for the tip", async () => {
  const { root, s1 } = authored();
  writeFileSync(path.join(root, "b.ts"), "export const b = 2;\n");
  git(root, "commit", "-qa", "--amend", "--no-edit");
  const refused = await record(root, "verified", ["--head", s1]);
  expect(refused.code, refused.stdout).toBe(3);
  expect(refused.json.error).toStartWith("head_moved: ");
  const failed = await record(root, "failed", ["--head", s1]);
  expect(failed.json.data.head).toBe(git(root, "rev-parse", "HEAD"));
});

test("Given a failed or blocked verdict, When it names no commit or an older one, Then the tip is bound and the output says what was read", async () => {
  for (const result of ["failed", "blocked"]) {
    const { root, s1 } = authored();
    const s2 = commit(root, "b.ts", "export const b = 2;\n");
    expect((await record(root, result)).json.data.head).toBe(s2);
    const named = await record(root, result, ["--head", s1]);
    expect(named.code, named.stdout).toBe(0);
    expect(named.json.data.head).toBe(s2);
    expect(named.stderr).toContain(
      `recorded for the tip ${s2.slice(0, 12)}; you read ${s1.slice(0, 12)}`,
    );
  }
});

test("Given --self, When it names no commit, Then the tip is bound; an older one is refused", async () => {
  const { root, s1 } = authored();
  const s2 = commit(root, "b.ts", "export const b = 2;\n");
  expect((await record(root, "tests-verified", ["--self"])).json.data.head).toBe(s2);
  const old = await record(root, "tests-verified", ["--self", "--head", s1]);
  expect(old.json.error).toStartWith("head_moved: ");
});

test("Given a detached checkout, When a verdict names no branch, Then the error asks for --branch", async () => {
  const { root, s1 } = authored();
  git(root, "switch", "-q", "--detach");
  for (const head of [[], ["--head", s1]]) {
    const refused = await run(root, ["ledger", "verdict", "verified", "--how", "x", ...head]);
    expect(refused.code).toBe(2);
    expect(refused.json.unblock).toContain("--branch <branch>");
  }
});

test("Given a tip that moved between the read of --head and the write, When a pass is recorded, Then it is refused", () => {
  const { root, s1 } = authored();
  commit(root, "b.ts", "export const b = 2;\n");
  const actor = { host: "cli", session: "s-judge", agentId: null };
  const late = recordVerdict({ cwd: root, actor }, { result: "verified", how: "x", head: s1 });
  expect(late.ok ? "recorded" : late.error).toStartWith("head_moved: ");
});

test("Given the branch's author, When it records a pass with no --head or a bad one, Then it gets author_verdict and no word about --head", async () => {
  const { root, s1 } = authored();
  commit(root, "b.ts", "export const b = 2;\n");
  authoredBy(root, "s-judge");
  for (const head of [[], ["--head", "HEAD"], ["--head", s1]]) {
    const refused = await record(root, "verified", head);
    expect(refused.code).toBe(3);
    expect(refused.json.error).toStartWith("author_verdict");
    expect(refused.stdout).not.toContain("--head");
  }
});

test("Given a set verdict, When it names no commit or an older one, Then nothing is shared; the tip is", async () => {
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
  expect(old.json.error).toStartWith("head_moved: ");
  expect(await verdicts(root)).toEqual([]);
  const tip = await record(root, "verified", [...flags, "--head", s2], env);
  expect(tip.json.data).toMatchObject({ head: s2, set: { name: "deps" } });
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

test("Given a local branch that is behind the judged commit on origin, When a verdict names the judged commit with --head, Then head_moved advises updating the local branch", async () => {
  const { root, s1 } = authored();
  const bare = path.join(temp(), "bare.git");
  git(root, "init", "-q", "--bare", bare);
  git(root, "remote", "add", "origin", bare);
  const s2 = commit(root, "b.ts", "export const b = 2;\n");
  git(root, "push", "-q", "origin", "main", "feature/x");
  // Reset local feature/x back to s1 while origin/feature/x stays at s2.
  git(root, "reset", "-q", "--hard", s1);
  const refused = await record(root, "verified", ["--head", s2]);
  expect(refused.code, refused.stdout).toBe(3);
  expect(refused.json.error).toStartWith("head_moved:");
  expect(refused.json.error).toContain(
    `local feature/x is at ${s1.slice(0, 12)}, behind the judged ${s2.slice(0, 12)}`,
  );
  expect(refused.json.unblock).toContain(`update feature/x to ${s2.slice(0, 12)}`);
  expect(refused.json.unblock).toContain(`--head ${s2.slice(0, 12)}`);
  expect(refused.json.unblock).not.toContain(`--head ${s1.slice(0, 12)}`);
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
