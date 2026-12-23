import "@/test/shared/state-isolation";
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BranchForge } from "@/packages/workit-core/src/core/cleanup";
import { readLedger } from "@/packages/workit-core/src/ledger";
import type { Io } from "@/packages/workit-cli/src/output";
import { gcDeps, run as gc } from "@/packages/workit-cli/src/verbs/gc";
import { connect, forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { replayRunner, type Call } from "@/test/shared/helpers/forge-replay";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import { removeDir } from "@/test/shared/helpers/remove-dir";

// #835: `workit gc --branches [--apply]` lists (and deletes) local branches
// whose work is on the trunk. Every gc form refuses an argument it does not
// know with exit 2, so no caller falls through to the task-store gc. The verb
// is called directly, so the test reaches gc's own argument check (`main`'s
// help parser refuses an option missing from the usage line before it).

setDefaultTimeout(spawnHeavyTimeout());

let home: ConfigHome;
const original = { ...gcDeps };
beforeAll(() => {
  home = useConfigHome("wk-gcbr-cli-config-");
});
afterAll(() => home.restore());

const roots: string[] = [];
afterEach(() => {
  Object.assign(gcDeps, original);
  for (const root of roots.splice(0)) removeDir(root);
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const commit = (cwd: string, file: string) => {
  writeFileSync(path.join(cwd, file), `${file}\n`);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", `add ${file}`);
};

/**
 * <root>/proj on main; feature/s (two commits) squash-merged onto main;
 * feature/u with a commit main never got. Both were committed on, so
 * neither is fresh.
 */
const setup = () => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-gcbr-cli-")));
  roots.push(root);
  const main = path.join(root, "proj");
  execFileSync("git", ["init", "-q", "-b", "main", main]);
  git(main, "config", "user.email", "t@t");
  git(main, "config", "user.name", "t");
  git(main, "config", "commit.gpgsign", "false");
  commit(main, "a.txt");
  git(main, "switch", "-q", "-c", "feature/s");
  commit(main, "s1.txt");
  commit(main, "s2.txt");
  const tip = git(main, "rev-parse", "HEAD");
  git(main, "switch", "-q", "-c", "feature/u", "main");
  commit(main, "u.txt");
  git(main, "switch", "-q", "main");
  git(main, "merge", "-q", "--squash", "feature/s");
  git(main, "commit", "-q", "-m", "squash feature/s (#12)");
  return { root, main, tip };
};

const fakeForge = (tip: string): BranchForge => ({
  listPrs: (names) => ({
    ok: true,
    data: new Map(
      names.map((name) => [
        name,
        name === "feature/s"
          ? [{ number: 12, state: "merged", base: "main", headSha: tip, ours: true }]
          : [],
      ]),
    ),
  }),
});

const run = async (argv: string[], cwd: string) => {
  let stdout = "";
  const io: Io = {
    cwd,
    json: argv.includes("--json"),
    env: { ...process.env, WORKIT_SESSION_ID: "lead-gc" },
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  };
  const code = await gc(argv.slice(1), io);
  return { code, stdout };
};

const branches = (main: string) =>
  git(main, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").toSorted();

test("Given a branch squash-merged by a PR at its tip (fake forge), When gc --branches runs, Then it is listed would delete … merged PR #12 and nothing changes", async () => {
  const env = setup();
  gcDeps.forge = () => fakeForge(env.tip);
  const result = await run(["gc", "--branches"], env.main);
  expect(result.code, result.stdout).toBe(0);
  expect(result.stdout).toContain("dry run");
  expect(result.stdout).toContain("would delete branch feature/s: merged PR #12");
  expect(result.stdout).toContain(
    "kept branch feature/u: 1 commit not on refs/heads/main by patch id",
  );
  expect(result.stdout).not.toContain("skipped");
  expect(branches(env.main)).toEqual(["feature/s", "feature/u", "main"]);
});

test("gc --branches --apply deletes the proven branch, keeps the unmerged one, and records one cleanup.removed row", async () => {
  const env = setup();
  gcDeps.forge = () => fakeForge(env.tip);
  const result = await run(["gc", "--branches", "--apply", "--json"], env.main);
  expect(result.code, result.stdout).toBe(0);
  const data = JSON.parse(result.stdout).data;
  expect(data.deleted).toEqual(["feature/s"]);
  expect(data.kept).toEqual([
    { name: "feature/u", reason: "1 commit not on refs/heads/main by patch id" },
  ]);
  expect(branches(env.main)).toEqual(["feature/u", "main"]);
  const ledger = readLedger(env.main);
  if (!ledger.ok) throw new Error(ledger.error);
  const rows = ledger.value.rows.filter((row) => row.type === "cleanup.removed");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ trigger: "gc --branches", branches: ["feature/s"] });
});

test("Given no forge access (no push remote), Then the output says the merged-PR check was skipped and only git proofs apply", async () => {
  const env = setup();
  const result = await run(["gc", "--branches"], env.main);
  expect(result.code, result.stdout).toBe(0);
  expect(result.stdout).toContain("merged-PR check skipped:");
  expect(result.stdout).toContain("would delete branch feature/s: squash-merged");
  expect(result.stdout).toContain("kept branch feature/u");
});

const REFUSED = [
  { form: "--procs", argv: ["gc", "--procs", "--apply", "--quiet"], named: "--quiet" },
  { form: "the task-store gc", argv: ["gc", "--dry-run", "--force"], named: "--force" },
  { form: "--worktrees", argv: ["gc", "--worktrees", "--apply", "--quiet"], named: "--quiet" },
  { form: "--branches", argv: ["gc", "--branches", "--apply", "--quiet"], named: "--quiet" },
  { form: "--branches", argv: ["gc", "--branches", "--procs"], named: "--procs" },
] as const;

for (const item of REFUSED)
  test(`Given \`workit ${item.argv.join(" ")}\` (${item.form}), Then it exits 2 naming ${item.named} and changes nothing`, async () => {
    const env = setup();
    gcDeps.forge = () => fakeForge(env.tip);
    const before = branches(env.main);
    const result = await run([...item.argv, "--json"], env.main);
    expect(result.code, result.stdout).toBe(2);
    expect(JSON.parse(result.stdout).error).toContain(`unknown argument ${item.named}`);
    expect(branches(env.main)).toEqual(before);
  });

test("gc --worktrees --branches together exits 2", async () => {
  const env = setup();
  const result = await run(["gc", "--worktrees", "--branches"], env.main);
  expect(result.code).toBe(2);
  expect(branches(env.main)).toEqual(["feature/s", "feature/u", "main"]);
});

test("Given a gh set-default remote that is missing, When gc --branches and the PR verbs resolve the forge, Then each prints the skipped-default note on stderr", () => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-gcbr-note-")));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "remote", "add", "origin", "https://github.com/me/r.git");
  git(root, "config", "remote.gone.gh-resolved", "base");
  const saved = forgeDeps.runner;
  forgeDeps.runner = replayRunner({
    "GET repos/me/r": JSON.stringify({ id: 7, fork: false }),
    "GET user": JSON.stringify({ login: "octo" }),
  });
  try {
    const stderrOf = (call: (io: Io) => unknown): string => {
      let stderr = "";
      call({
        cwd: root,
        json: false,
        env: { ...process.env, WORKIT_SESSION_ID: "lead-gc" },
        stdout: () => {},
        stderr: (text) => void (stderr += text),
      });
      return stderr;
    };
    const note =
      "workit: gh repo set-default names remote gone, not used as the PR base: that remote does not exist; using me/r";
    expect(stderrOf((io) => original.forge(io))).toStartWith(note);
    expect(stderrOf((io) => connect(io))).toStartWith(note);
  } finally {
    forgeDeps.runner = saved;
  }
});

/** The aliases `b<i>` of a branch-list query, answered from the names in `$h<i>`. */
const listReply =
  (nodes: (head: string) => unknown[]) =>
  (call: Call): string =>
    JSON.stringify({
      data: {
        repo: Object.fromEntries(
          Object.entries(call.vars)
            .filter(([key]) => /^h\d+$/u.test(key))
            .map(([key, head]) => [
              `b${key.slice(1)}`,
              { pageInfo: { hasNextPage: false }, nodes: nodes(head) },
            ]),
        ),
      },
    });

for (const kind of ["github", "gitlab"] as const)
  test(`Given 15 local branches on ${kind}, When gc --branches runs, Then it asks for their PRs in one call and no lookup fails`, async () => {
    const env = setup();
    const heads = Array.from({ length: 13 }, (_, index) => `feature/n${index}`);
    for (const head of heads) git(env.main, "branch", head, "feature/u");
    git(env.main, "remote", "add", "origin", `https://${kind}.com/me/r.git`);
    git(env.main, "update-ref", "refs/remotes/origin/main", "main");
    const saved = forgeDeps.runner;
    const merged = (head: string) =>
      head === "feature/s"
        ? [
            kind === "github"
              ? {
                  number: 12,
                  state: "MERGED",
                  base: "main",
                  headSha: env.tip,
                  owner: { login: "Me" },
                }
              : { number: "12", state: "merged", base: "main", headSha: env.tip, project: 7 },
          ]
        : head === "feature/n3"
          ? [
              kind === "github"
                ? { number: 13, state: "OPEN", base: "main", headSha: "x", owner: { login: "me" } }
                : { number: "13", state: "opened", base: "main", headSha: "x", project: 7 },
            ]
          : [];
    const runner = replayRunner({
      "GET repos/me/r": JSON.stringify({ id: 7, fork: false }),
      "GET projects/me%2Fr": JSON.stringify({ id: 7 }),
      "graphql find": listReply(merged),
      "graphql status": listReply(merged),
    });
    forgeDeps.runner = runner;
    try {
      const result = await run(["gc", "--branches"], env.main);
      expect(result.code, result.stdout).toBe(0);
      expect(result.stdout).toContain("would delete branch feature/s: merged PR #12");
      expect(result.stdout).toContain("kept branch feature/n3: open PR #13");
      expect(result.stdout).not.toContain("lookup failed");
      const lists = runner.calls.filter((call) => call.endpoint === "graphql");
      expect(lists).toHaveLength(1);
      expect(Object.keys(lists[0].vars).filter((key) => /^h\d+$/u.test(key))).toHaveLength(15);
      expect(runner.calls.length).toBeLessThanOrEqual(2);
    } finally {
      forgeDeps.runner = saved;
    }
  });

test("Given a merged branch that gc deleted and a restore brought back, When gc --branches --apply runs again, Then it stays and the output says until when", async () => {
  const env = setup();
  gcDeps.forge = () => fakeForge(env.tip);
  expect((await run(["gc", "--branches", "--apply"], env.main)).stdout).toContain(
    "deleted branch feature/s",
  );
  expect((await run(["gc", "--restore", "feature/s"], env.main)).code).toBe(0);
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const from = Date.now();
  const again = await run(["gc", "--branches", "--apply"], env.main);
  const lines = [from, Date.now()].map(
    (at) =>
      `kept branch feature/s: restored ${day(at)}, kept until ${day(at + 7 * 24 * 60 * 60 * 1000)}`,
  );
  expect(
    lines.some((line) => again.stdout.includes(line)),
    again.stdout,
  ).toBe(true);
  expect(git(env.main, "rev-parse", "feature/s")).toBe(env.tip);
});
