import "@/test/shared/state-isolation";
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RemoteBranchForge, RemoteBranchPr } from "@/packages/workit-core/src/core/cleanup";
import { main as workit } from "@/packages/workit-cli/src/main";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { gcDeps } from "@/packages/workit-cli/src/verbs/gc";
import { replayRunner } from "@/test/shared/helpers/forge-replay";
import { removeDir } from "@/test/shared/helpers/remove-dir";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

// #1198: `workit gc --remote [--apply | --dry-run] [--include-others] [--remote-name <name>]`
// End-to-end CLI tests through `main`: dry-run default, `--apply` under `push`
// grant (never `release`), 14-day trash backup + restore, closed-unmerged listed
// separately and never deleted, unknown-flag exit 2, and #545 git-redirect guard.

setDefaultTimeout(spawnHeavyTimeout());

let home: ConfigHome;
const originalDeps = { ...gcDeps };

beforeAll(() => {
  home = useConfigHome("wk-gcremote-cli-config-");
});
afterAll(() => home.restore());

const roots: string[] = [];
afterEach(() => {
  Object.assign(gcDeps, originalDeps);
  rmSync(path.join(home.configDir, "workspaces.json"), { force: true });
  for (const root of roots.splice(0)) removeDir(root);
});

const writeWorkspaces = (workspaces: unknown[]) =>
  writeFileSync(
    path.join(home.configDir, "workspaces.json"),
    `${JSON.stringify({ version: 1, workspaces }, null, 2)}\n`,
  );

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", timeout: 10_000 }).trim();

const commit = (cwd: string, file: string, text: string) => {
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", `feat: ${file}`);
  return git(cwd, "rev-parse", "HEAD");
};

const remoteHeads = (bare: string): string[] =>
  git(bare, "for-each-ref", "--format=%(refname:short)", "refs/heads")
    .split("\n")
    .filter(Boolean)
    .toSorted();

const remoteTags = (bare: string): string[] =>
  git(bare, "for-each-ref", "--format=%(refname:short)", "refs/tags")
    .split("\n")
    .filter(Boolean)
    .toSorted();

function setupFixture() {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-gcremote-cli-")));
  roots.push(root);
  const bare = path.join(root, "remote.git");
  const work = path.join(root, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare], { timeout: 10_000 });
  execFileSync("git", ["clone", "-q", bare, work], { timeout: 10_000 });
  git(work, "config", "user.email", "alice@acme.test");
  git(work, "config", "user.name", "alice");
  git(work, "config", "commit.gpgsign", "false");

  commit(work, "base.txt", "base\n");
  git(work, "branch", "-M", "main");
  git(work, "push", "-q", "-u", "origin", "main");
  git(work, "tag", "v1.0.0");
  git(work, "push", "-q", "origin", "refs/tags/v1.0.0");

  const pushBranch = (name: string, file: string, extra = false) => {
    git(work, "switch", "-q", "-c", name, "main");
    const first = commit(work, file, `${name}\n`);
    const tip = extra ? commit(work, `${file}.extra`, "moved\n") : first;
    git(work, "push", "-q", "origin", name);
    git(work, "switch", "-q", "main");
    git(work, "branch", "-D", name);
    return { first, tip };
  };

  const mergedMine = pushBranch("feature/merged-mine", "mine.txt");
  const mergedMoved = pushBranch("feature/merged-moved", "moved.txt", true);
  const openPr = pushBranch("feature/open-pr", "open.txt");
  const openBase = pushBranch("feature/open-base", "open-base.txt");
  const forkPr = pushBranch("feature/fork-pr", "fork.txt");
  const otherAuthor = pushBranch("feature/other-author", "other.txt");
  const closedUnmerged = pushBranch("feature/closed-unmerged", "closed.txt");

  const prs: Record<string, RemoteBranchPr[]> = {
    "feature/merged-mine": [
      {
        number: 20,
        state: "merged",
        base: "main",
        headSha: mergedMine.tip,
        author: "alice",
        sameRepo: true,
      },
    ],
    "feature/merged-moved": [
      {
        number: 21,
        state: "merged",
        base: "main",
        headSha: mergedMoved.first,
        author: "alice",
        sameRepo: true,
      },
    ],
    "feature/open-pr": [
      {
        number: 22,
        state: "open",
        base: "main",
        headSha: openPr.tip,
        author: "alice",
        sameRepo: true,
      },
    ],
    "feature/open-base": [
      {
        number: 23,
        state: "merged",
        base: "main",
        headSha: openBase.tip,
        author: "alice",
        sameRepo: true,
      },
    ],
    "feature/fork-pr": [
      {
        number: 24,
        state: "merged",
        base: "main",
        headSha: forkPr.tip,
        author: "alice",
        sameRepo: false,
      },
    ],
    "feature/other-author": [
      {
        number: 25,
        state: "merged",
        base: "main",
        headSha: otherAuthor.tip,
        author: "bob",
        sameRepo: true,
      },
    ],
    "feature/closed-unmerged": [
      {
        number: 26,
        state: "closed",
        base: "main",
        headSha: closedUnmerged.tip,
        author: "alice",
        sameRepo: true,
      },
    ],
  };

  const forge: RemoteBranchForge = {
    repoState: () => ({
      ok: true,
      data: {
        defaultBranch: "main",
        protectedBranches: new Set(["main"]),
        openBaseBranches: new Set(["main", "feature/open-base"]),
        openHeadBranches: new Set(["feature/open-pr"]),
        viewer: "alice",
      },
    }),
    listPrs: (names) => ({
      ok: true,
      data: new Map(names.map((name) => [name, prs[name] ?? []])),
    }),
  };

  return { root, bare, work, forge, mergedMineTip: mergedMine.tip };
}

const cli = async (argv: string[], cwd: string, extraEnv: Record<string, string> = {}) => {
  let stdout = "";
  let stderr = "";
  const code = await workit(argv, {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "lead-gc-remote", ...extraEnv },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr };
};

test("Given workit gc --remote without --apply (and with --dry-run), Then human output lists ONLY merged+unmoved and closed-unmerged separately, deleting nothing", async () => {
  const env = setupFixture();
  gcDeps.remoteForge = (_io, remoteName) => ({
    ok: true,
    data: { remote: remoteName ?? "origin", forge: env.forge, isForge: false, auth: null },
  });
  const beforeHeads = remoteHeads(env.bare);

  for (const argv of [
    ["gc", "--remote"],
    ["gc", "--remote", "--dry-run"],
  ]) {
    const res = await cli(argv, env.work);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain("dry run; --apply deletes");
    expect(res.stdout).toContain("would delete origin/feature/merged-mine (PR #20");
    expect(res.stdout).toContain("closed (not merged) — never deleted:");
    expect(res.stdout).toContain("origin/feature/closed-unmerged (PR #26");
    // Excluded branches and tags MUST NOT be listed in human output.
    for (const forbidden of [
      "origin/main",
      "feature/merged-moved",
      "feature/open-pr",
      "feature/open-base",
      "feature/fork-pr",
      "feature/other-author",
      "v1.0.0",
    ])
      expect(res.stdout, `${argv.join(" ")} must not list ${forbidden}`).not.toContain(forbidden);
    expect(remoteHeads(env.bare)).toEqual(beforeHeads);
  }
});

test("Given default grants (push: true, release: false), When workit gc --remote --apply runs, Then it deletes ONLY merged+unmoved without needing release grant, and workit gc --trash/--restore recovers it", async () => {
  const env = setupFixture();
  // Explicitly set push: true, release: false to prove release grant is NOT required (#1198).
  writeWorkspaces([
    {
      name: "acme",
      glob: `${env.root}/**`,
      vcs: { provider: "github", account: "alice" },
      autonomy: { push: true, release: false },
    },
  ]);
  gcDeps.remoteForge = (_io, remoteName) => ({
    ok: true,
    data: { remote: remoteName ?? "origin", forge: env.forge, isForge: true, auth: null },
  });

  const applied = await cli(["gc", "--remote", "--apply"], env.work);
  expect(applied.code, applied.stderr).toBe(0);
  expect(applied.stdout).toContain("deleted origin/feature/merged-mine (PR #20");
  expect(applied.stdout).toContain("backup refs/workit/trash/");
  expect(applied.stdout).toContain("closed (not merged) — never deleted:");
  expect(applied.stdout).toContain("origin/feature/closed-unmerged");

  expect(remoteHeads(env.bare)).not.toContain("feature/merged-mine");
  expect(remoteHeads(env.bare)).toContain("feature/closed-unmerged");
  expect(remoteHeads(env.bare)).toContain("feature/merged-moved");
  expect(remoteHeads(env.bare)).toContain("feature/open-pr");
  expect(remoteHeads(env.bare)).toContain("feature/open-base");
  expect(remoteHeads(env.bare)).toContain("feature/fork-pr");
  expect(remoteHeads(env.bare)).toContain("feature/other-author");
  expect(remoteHeads(env.bare)).toContain("main");
  expect(remoteTags(env.bare)).toEqual(["v1.0.0"]);

  const trash = await cli(["gc", "--trash"], env.work);
  expect(trash.code).toBe(0);
  expect(trash.stdout).toContain("branch feature/merged-mine: deleted ");

  const restored = await cli(["gc", "--restore", "feature/merged-mine"], env.work);
  expect(restored.code, restored.stderr).toBe(0);
  expect(git(env.work, "rev-parse", "refs/heads/feature/merged-mine")).toBe(env.mergedMineTip);
});

test("Given push: false grant, When workit gc --remote --apply runs, Then it is blocked with grant_required and deletes nothing; dry-run still works", async () => {
  const env = setupFixture();
  writeWorkspaces([
    {
      name: "locked",
      glob: `${env.root}/**`,
      vcs: { provider: "github", account: "alice" },
      autonomy: { push: false },
    },
  ]);
  gcDeps.remoteForge = (_io, remoteName) => ({
    ok: true,
    data: { remote: remoteName ?? "origin", forge: env.forge, isForge: true, auth: null },
  });
  const beforeHeads = remoteHeads(env.bare);

  const dry = await cli(["gc", "--remote"], env.work);
  expect(dry.code, dry.stderr).toBe(0);

  const applied = await cli(["gc", "--remote", "--apply", "--json"], env.work);
  expect(applied.code).toBe(3);
  const envelope = JSON.parse(applied.stdout);
  expect(envelope.code).toBe("blocked");
  expect(envelope.data.reason).toBe("grant_required");
  expect(remoteHeads(env.bare)).toEqual(beforeHeads);
});

test("Given --include-others and --remote-name=origin flags, When workit gc --remote runs through main, Then both flags are accepted and applied", async () => {
  const env = setupFixture();
  gcDeps.remoteForge = (_io, remoteName) => ({
    ok: true,
    data: { remote: remoteName ?? "origin", forge: env.forge, isForge: false, auth: null },
  });
  const res = await cli(
    ["gc", "--remote", "--include-others", "--remote-name=origin", "--json"],
    env.work,
  );
  expect(res.code, res.stderr).toBe(0);
  const data = JSON.parse(res.stdout).data;
  expect(data.deletable.map((entry: { name: string }) => entry.name).toSorted()).toEqual([
    "feature/merged-mine",
    "feature/other-author",
  ]);
});

test("Given invalid gc --remote option combinations, Then exit 2 and nothing changes", async () => {
  const env = setupFixture();
  const cases: string[][] = [
    ["gc", "--remote", "--apply", "--dry-run"],
    ["gc", "--remote", "--remote-name"],
    ["gc", "--remote", "--remote-name", "--apply"],
    ["gc", "--remote", "--remote-name="],
    ["gc", "--remote", "--branches"],
    ["gc", "--remote", "--bogus"],
  ];
  for (const argv of cases) {
    const res = await cli(argv, env.work);
    expect(res.code, argv.join(" ")).toBe(2);
  }
});

test("Given GIT_DIR set in environment (#545), When workit gc --remote --apply runs through main, Then it is refused with blocked before running", async () => {
  const env = setupFixture();
  const res = await cli(["gc", "--remote", "--apply", "--json"], env.work, {
    GIT_DIR: path.join(env.root, "elsewhere.git"),
  });
  expect(res.code).toBe(3);
  const envelope = JSON.parse(res.stdout);
  expect(envelope.code).toBe("blocked");
  expect(envelope.error).toContain("GIT_DIR");
});

test("Given a fork checkout (origin=alice/app, upstream=acme/app), When remoteForge resolves origin vs --remote-name upstream (and a fork without upstream), Then queries target the remote's own repo", () => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-gcremote-fork-")));
  roots.push(root);
  execFileSync("git", ["init", "-q", "-b", "main", root], { timeout: 10_000 });
  git(root, "remote", "add", "origin", "https://github.com/alice/app.git");
  git(root, "remote", "add", "upstream", "https://github.com/acme/app.git");

  const savedRunner = forgeDeps.runner;
  const runner = replayRunner({
    "GET repos/alice/app": JSON.stringify({
      id: 101,
      fork: true,
      parent: { full_name: "acme/app" },
    }),
    "GET user": JSON.stringify({ login: "alice" }),
    "graphql status": (call) =>
      JSON.stringify({
        data: {
          repository: {
            defaultBranchRef: { name: "main" },
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
          _seenOwner: call.vars.owner,
        },
      }),
    "GET repos/alice/app/branches?protected=true&per_page=100&page=1": JSON.stringify([
      { name: "main", protected: true },
    ]),
    "GET repos/acme/app/branches?protected=true&per_page=100&page=1": JSON.stringify([
      { name: "main", protected: true },
    ]),
  });
  forgeDeps.runner = runner;
  try {
    const io = {
      cwd: root,
      json: true,
      env: { ...process.env, WORKIT_SESSION_ID: "lead-fork" },
      stdout: () => {},
      stderr: () => {},
    };

    // 1. origin -> queries alice/app (NOT acme/app)!
    const originConn = originalDeps.remoteForge(io);
    expect(originConn.ok).toBe(true);
    if (!originConn.ok) return;
    expect(originConn.data.remote).toBe("origin");
    const originState = originConn.data.forge.repoState();
    expect(originState.ok).toBe(true);
    expect(runner.calls.some((c) => c.endpoint === "graphql" && c.vars.owner === "alice")).toBe(
      true,
    );
    expect(
      runner.calls.some((c) => c.endpoint.startsWith("repos/alice/app/branches?protected=true")),
    ).toBe(true);

    // 2. --remote-name upstream -> queries acme/app!
    const beforeLen = runner.calls.length;
    const upstreamConn = originalDeps.remoteForge(io, "upstream");
    expect(upstreamConn.ok).toBe(true);
    if (!upstreamConn.ok) return;
    expect(upstreamConn.data.remote).toBe("upstream");
    const upstreamState = upstreamConn.data.forge.repoState();
    expect(upstreamState.ok).toBe(true);
    const upstreamCalls = runner.calls.slice(beforeLen);
    expect(upstreamCalls.some((c) => c.endpoint === "graphql" && c.vars.owner === "acme")).toBe(
      true,
    );
    expect(
      upstreamCalls.some((c) => c.endpoint.startsWith("repos/acme/app/branches?protected=true")),
    ).toBe(true);

    // 3. Fork WITHOUT upstream remote (baseRemote falls back to origin): origin STILL targets alice/app!
    git(root, "remote", "remove", "upstream");
    const beforeNoUpstream = runner.calls.length;
    const forkOnlyConn = originalDeps.remoteForge(io);
    expect(forkOnlyConn.ok).toBe(true);
    if (!forkOnlyConn.ok) return;
    expect(forkOnlyConn.data.remote).toBe("origin");
    const forkOnlyState = forkOnlyConn.data.forge.repoState();
    expect(forkOnlyState.ok).toBe(true);
    const forkOnlyCalls = runner.calls.slice(beforeNoUpstream);
    expect(forkOnlyCalls.some((c) => c.endpoint === "graphql" && c.vars.owner === "alice")).toBe(
      true,
    );
    expect(
      forkOnlyCalls.some((c) => c.endpoint.startsWith("repos/alice/app/branches?protected=true")),
    ).toBe(true);
  } finally {
    forgeDeps.runner = savedRunner;
  }
});
