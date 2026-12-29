import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  restoreTrash,
  sweepRemoteBranches,
  trashedBranches,
  type RemoteBranchForge,
  type RemoteBranchPr,
  type RemoteRepoState,
} from "@/packages/workit-core/src/core/cleanup";
import { createRemoteBranchForge } from "@/packages/workit-core/src/forge/remote-branches";
import { resolveForge } from "@/packages/workit-core/src/forge/resolve";
import { readLedger } from "@/packages/workit-core/src/ledger";
import { replayRunner, type Call } from "@/test/shared/helpers/forge-replay";
import { removeDir } from "@/test/shared/helpers/remove-dir";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

// #1198: `workit gc --remote` lists and deletes ONLY merged, unmoved remote
// branches, saving a 14-day local backup ref under `refs/workit/trash/` before
// each atomic compare-and-delete. Protected branches, tags, open-PR bases/heads,
// forks, other authors' branches (by default), moved branches and closed-unmerged
// branches are never deleted.

setDefaultTimeout(spawnHeavyTimeout());

let home: ConfigHome;
beforeAll(() => {
  home = useConfigHome("wk-gcremote-core-config-");
});
afterAll(() => home.restore());

const roots: string[] = [];
afterEach(() => {
  rmSync(path.join(home.configDir, "config.json"), { force: true });
  for (const root of roots.splice(0)) removeDir(root);
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", timeout: 10_000 }).trim();

const commit = (cwd: string, file: string, text: string) => {
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", `feat: ${file}`);
  return git(cwd, "rev-parse", "HEAD");
};

const actor = { host: "cli", session: "s-remote", agentId: null };

const remoteHeads = (bare: string): string[] =>
  git(bare, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads")
    .split("\n")
    .filter(Boolean)
    .toSorted();

const remoteTags = (bare: string): string[] =>
  git(bare, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/tags")
    .split("\n")
    .filter(Boolean)
    .toSorted();

/**
 * Fixture remote (`bare`) and working clone (`work`) with every #1198 branch class:
 * - main (default)
 * - release/1.0 (long-lived)
 * - feature/protected-rule (forge branch-protection marked)
 * - feature/merged-mine (merged PR by alice, unmoved) + same-named tag
 * - feature/merged-moved (merged PR by alice, new commit pushed after merge)
 * - feature/unmerged-open (open PR by alice)
 * - feature/open-base (merged PR by alice, used as base by another open PR)
 * - feature/fork-pr (merged PR by alice, cross-repo fork PR)
 * - feature/other-author (merged PR by bob, unmoved)
 * - feature/closed-unmerged (closed-unmerged PR by alice, unmoved)
 * - tag v1.0.0
 */
function setupFixture() {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-gcremote-")));
  roots.push(root);
  const bare = path.join(root, "remote.git");
  const work = path.join(root, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare], { timeout: 10_000 });
  execFileSync("git", ["clone", "-q", bare, work], { timeout: 10_000 });
  git(work, "config", "user.email", "alice@acme.test");
  git(work, "config", "user.name", "alice");
  git(work, "config", "commit.gpgsign", "false");

  const baseSha = commit(work, "base.txt", "base\n");
  git(work, "branch", "-M", "main");
  git(work, "push", "-q", "-u", "origin", "main");
  git(work, "tag", "v1.0.0", baseSha);
  git(work, "push", "-q", "origin", "refs/tags/v1.0.0");

  const makeBranch = (name: string, file: string, extraCommit = false) => {
    git(work, "switch", "-q", "-c", name, "main");
    const first = commit(work, file, `${name}\n`);
    const tip = extraCommit ? commit(work, `${file}.extra`, "moved\n") : first;
    git(work, "push", "-q", "origin", name);
    git(work, "switch", "-q", "main");
    return { first, tip };
  };

  const release = makeBranch("release/1.0", "rel.txt");
  const protectedRule = makeBranch("feature/protected-rule", "prot.txt");
  const mergedMine = makeBranch("feature/merged-mine", "mine.txt");
  // Same-named tag as the merged branch: must NEVER be listed or deleted!
  git(work, "tag", "feature/merged-mine", mergedMine.tip);
  git(work, "push", "-q", "origin", "refs/tags/feature/merged-mine");

  const mergedMoved = makeBranch("feature/merged-moved", "moved.txt", true);
  const unmergedOpen = makeBranch("feature/unmerged-open", "open.txt");
  const openBase = makeBranch("feature/open-base", "open-base.txt");
  const forkPr = makeBranch("feature/fork-pr", "fork.txt");
  const otherAuthor = makeBranch("feature/other-author", "other.txt");
  const closedUnmerged = makeBranch("feature/closed-unmerged", "closed.txt");

  // Delete local feature branches so tests also confirm remote-only branches work cleanly.
  for (const name of [
    "release/1.0",
    "feature/protected-rule",
    "feature/merged-mine",
    "feature/merged-moved",
    "feature/unmerged-open",
    "feature/open-base",
    "feature/fork-pr",
    "feature/other-author",
    "feature/closed-unmerged",
  ])
    git(work, "branch", "-D", name);

  const repoState: RemoteRepoState = {
    defaultBranch: "main",
    protectedBranches: new Set(["main", "feature/protected-rule"]),
    openBaseBranches: new Set(["main", "feature/open-base"]),
    openHeadBranches: new Set(["feature/unmerged-open"]),
    viewer: "alice",
  };

  const prsByBranch: Record<string, RemoteBranchPr[]> = {
    "feature/merged-mine": [
      {
        number: 10,
        state: "merged",
        base: "main",
        headSha: mergedMine.tip,
        author: "alice",
        sameRepo: true,
      },
    ],
    "feature/merged-moved": [
      {
        number: 11,
        state: "merged",
        base: "main",
        headSha: mergedMoved.first, // tip moved past PR head!
        author: "alice",
        sameRepo: true,
      },
    ],
    "feature/unmerged-open": [
      {
        number: 12,
        state: "open",
        base: "main",
        headSha: unmergedOpen.tip,
        author: "alice",
        sameRepo: true,
      },
    ],
    "feature/open-base": [
      {
        number: 13,
        state: "merged",
        base: "main",
        headSha: openBase.tip,
        author: "alice",
        sameRepo: true,
      },
    ],
    "feature/fork-pr": [
      {
        number: 14,
        state: "merged",
        base: "main",
        headSha: forkPr.tip,
        author: "alice",
        sameRepo: false, // cross-repo fork PR!
      },
    ],
    "feature/other-author": [
      {
        number: 15,
        state: "merged",
        base: "main",
        headSha: otherAuthor.tip,
        author: "bob",
        sameRepo: true,
      },
    ],
    "feature/closed-unmerged": [
      {
        number: 16,
        state: "closed",
        base: "main",
        headSha: closedUnmerged.tip,
        author: "alice",
        sameRepo: true,
      },
    ],
    "release/1.0": [
      {
        number: 17,
        state: "merged",
        base: "main",
        headSha: release.tip,
        author: "alice",
        sameRepo: true,
      },
    ],
    "feature/protected-rule": [
      {
        number: 18,
        state: "merged",
        base: "main",
        headSha: protectedRule.tip,
        author: "alice",
        sameRepo: true,
      },
    ],
  };

  const forge: RemoteBranchForge = {
    repoState: () => ({ ok: true, data: repoState }),
    listPrs: (names) => ({
      ok: true,
      data: new Map(names.map((name) => [name, prsByBranch[name] ?? []])),
    }),
  };

  return {
    root,
    bare,
    work,
    forge,
    repoState,
    prsByBranch,
    shas: {
      mergedMine: mergedMine.tip,
      otherAuthor: otherAuthor.tip,
      closedUnmerged: closedUnmerged.tip,
    },
  };
}

test("Given a fixture remote with every branch class, When dry-run runs, Then ONLY merged+unmoved by current author is deletable, closed-unmerged is separate, and nothing changes", () => {
  const env = setupFixture();
  const beforeHeads = remoteHeads(env.bare);
  const beforeTags = remoteTags(env.bare);

  const res = sweepRemoteBranches(env.work, { apply: false, actor, forge: env.forge });
  expect(res.ok).toBe(true);
  if (!res.ok) return;

  expect(res.data.deletable).toEqual([
    {
      name: "feature/merged-mine",
      sha: env.shas.mergedMine,
      pr: 10,
      base: "main",
      author: "alice",
    },
  ]);
  expect(res.data.closedUnmerged).toEqual([
    {
      name: "feature/closed-unmerged",
      sha: env.shas.closedUnmerged,
      pr: 16,
      base: "main",
      author: "alice",
    },
  ]);
  expect(res.data.deleted).toEqual([]);
  expect(res.data.failed).toEqual([]);
  expect(remoteHeads(env.bare)).toEqual(beforeHeads);
  expect(remoteTags(env.bare)).toEqual(beforeTags);
  expect(trashedBranches(env.work)).toEqual([]);
});

test("Given the fixture remote, When apply runs, Then a 14-day backup ref is written under refs/workit/trash/ and ONLY the merged unmoved branch is deleted", () => {
  const env = setupFixture();
  const beforeHeads = remoteHeads(env.bare);
  const beforeTags = remoteTags(env.bare);

  const res = sweepRemoteBranches(env.work, { apply: true, actor, forge: env.forge });
  expect(res.ok).toBe(true);
  if (!res.ok) return;

  expect(res.data.deleted).toHaveLength(1);
  expect(res.data.deleted[0]).toMatchObject({
    name: "feature/merged-mine",
    sha: env.shas.mergedMine,
    pr: 10,
  });
  expect(res.data.deleted[0].backupRef).toMatch(
    /^refs\/workit\/trash\/\d{8}\/feature\/merged-mine$/u,
  );
  expect(res.data.failed).toEqual([]);

  // Remote has every branch EXCEPT feature/merged-mine, and ALL tags stay intact.
  expect(remoteHeads(env.bare)).toEqual(
    beforeHeads.filter((name) => name !== "feature/merged-mine"),
  );
  expect(remoteTags(env.bare)).toEqual(beforeTags);

  // Backup ref exists locally and `restoreTrash` brings the branch back at its exact commit.
  const trashed = trashedBranches(env.work);
  expect(trashed).toHaveLength(1);
  expect(trashed[0]).toMatchObject({ name: "feature/merged-mine", tip: env.shas.mergedMine });
  const restored = restoreTrash(env.work, "feature/merged-mine");
  expect("error" in restored).toBe(false);
  expect(git(env.work, "rev-parse", "refs/heads/feature/merged-mine")).toBe(env.shas.mergedMine);

  // Ledger records one cleanup.removed row.
  const ledger = readLedger(env.work);
  if (!ledger.ok) throw new Error(ledger.error);
  const rows = ledger.value.rows.filter((row) => row.type === "cleanup.removed");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    trigger: "gc --remote",
    remote: "origin",
    branches: ["feature/merged-mine"],
  });
});

test("Given includeOthers true, Then another author's merged unmoved branch is also deleted while all other guards still hold", () => {
  const env = setupFixture();
  const res = sweepRemoteBranches(env.work, {
    apply: true,
    actor,
    forge: env.forge,
    includeOthers: true,
  });
  expect(res.ok).toBe(true);
  if (!res.ok) return;
  expect(res.data.deleted.map((entry) => entry.name).toSorted()).toEqual([
    "feature/merged-mine",
    "feature/other-author",
  ]);
  const remaining = remoteHeads(env.bare);
  expect(remaining).not.toContain("feature/merged-mine");
  expect(remaining).not.toContain("feature/other-author");
  expect(remaining).toContain("feature/closed-unmerged");
  expect(remaining).toContain("feature/fork-pr");
  expect(remaining).toContain("feature/merged-moved");
  expect(remaining).toContain("feature/open-base");
  expect(remaining).toContain("feature/protected-rule");
  expect(remaining).toContain("feature/unmerged-open");
  expect(remaining).toContain("main");
  expect(remaining).toContain("release/1.0");
});

test("Given a remote merged branch whose commit does not exist in the local object store yet, When apply runs, Then it fetches the commit first to write the 14-day backup ref and deletes the remote branch", () => {
  const env = setupFixture();
  // Push a brand-new branch from a separate clone so `env.work` has never fetched its commit.
  const otherClone = path.join(env.root, "other");
  execFileSync("git", ["clone", "-q", env.bare, otherClone], { timeout: 10_000 });
  git(otherClone, "config", "user.email", "alice@acme.test");
  git(otherClone, "config", "user.name", "alice");
  git(otherClone, "config", "commit.gpgsign", "false");
  git(otherClone, "switch", "-q", "-c", "feature/remote-only");
  const remoteOnlySha = commit(otherClone, "remote-only.txt", "only on remote\n");
  git(otherClone, "push", "-q", "origin", "feature/remote-only");

  // Confirm `env.work` does NOT have `remoteOnlySha` locally yet.
  expect(() => git(env.work, "cat-file", "-e", `${remoteOnlySha}^{commit}`)).toThrow();

  env.prsByBranch["feature/remote-only"] = [
    {
      number: 99,
      state: "merged",
      base: "main",
      headSha: remoteOnlySha,
      author: "alice",
      sameRepo: true,
    },
  ];
  const res = sweepRemoteBranches(env.work, { apply: true, actor, forge: env.forge });
  expect(res.ok).toBe(true);
  if (!res.ok) return;
  expect(res.data.deleted.map((entry) => entry.name)).toContain("feature/remote-only");
  expect(remoteHeads(env.bare)).not.toContain("feature/remote-only");
  expect(
    trashedBranches(env.work).some(
      (b) => b.name === "feature/remote-only" && b.tip === remoteOnlySha,
    ),
  ).toBe(true);
});

test("Given a concurrent push advancing the remote branch after ls-remote, When apply runs, Then atomic force-with-lease rejects deletion and cleans up the unused backup ref", () => {
  const env = setupFixture();
  const otherClone = path.join(env.root, "race");
  execFileSync("git", ["clone", "-q", env.bare, otherClone], { timeout: 10_000 });
  git(otherClone, "config", "user.email", "alice@acme.test");
  git(otherClone, "config", "user.name", "alice");
  git(otherClone, "config", "commit.gpgsign", "false");
  git(otherClone, "switch", "-q", "-c", "feature/merged-mine", "origin/feature/merged-mine");

  let racedSha = "";
  const racingForge: RemoteBranchForge = {
    repoState: env.forge.repoState,
    listPrs: (names) => {
      // Simulate someone pushing a new commit right after ls-remote returned the old tip!
      racedSha = commit(otherClone, "race.txt", "late commit\n");
      git(otherClone, "push", "-q", "origin", "refs/heads/feature/merged-mine");
      return env.forge.listPrs(names);
    },
  };

  const res = sweepRemoteBranches(env.work, { apply: true, actor, forge: racingForge });
  expect(res.ok).toBe(true);
  if (!res.ok) return;
  expect(res.data.deleted).toEqual([]);
  expect(res.data.failed).toHaveLength(1);
  expect(res.data.failed[0].name).toBe("feature/merged-mine");
  expect(res.data.failed[0].reason).toContain("moved since it was checked");
  // Remote branch stayed intact at the new commit, and no bogus trash ref was left behind!
  expect(git(env.bare, "rev-parse", "refs/heads/feature/merged-mine")).toBe(racedSha);
  expect(trashedBranches(env.work)).toEqual([]);
});

test("Given unreadable viewer without includeOthers, truncated PR lists, or unknown remote, Then sweepRemoteBranches fails closed and deletes nothing", () => {
  const env = setupFixture();
  const noViewer = sweepRemoteBranches(env.work, {
    apply: true,
    actor,
    forge: {
      repoState: () => ({ ok: true, data: { ...env.repoState, viewer: null } }),
      listPrs: env.forge.listPrs,
    },
  });
  expect(noViewer.ok).toBe(false);
  if (!noViewer.ok) expect(noViewer.code).toBe("blocked");

  const truncated = sweepRemoteBranches(env.work, {
    apply: true,
    actor,
    forge: {
      repoState: env.forge.repoState,
      listPrs: (names) => ({
        ok: true,
        data: new Map(names.map((name) => [name, "truncated" as const])),
      }),
    },
  });
  expect(truncated.ok).toBe(true);
  if (truncated.ok) expect(truncated.data.deletable).toEqual([]);

  const missingRemote = sweepRemoteBranches(env.work, {
    apply: false,
    actor,
    forge: env.forge,
    remote: "no-such-remote",
  });
  expect(missingRemote.ok).toBe(false);
  if (!missingRemote.ok) expect(missingRemote.code).toBe("not_found");
});

test("Given a second configured remote passed via remote option, Then only that remote is swept", () => {
  const env = setupFixture();
  const secondBare = path.join(env.root, "upstream.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", secondBare], { timeout: 10_000 });
  git(env.work, "remote", "add", "upstream", secondBare);
  git(env.work, "push", "-q", "upstream", "main");
  git(env.work, "push", "-q", "upstream", `${env.shas.mergedMine}:refs/heads/feature/merged-mine`);

  const res = sweepRemoteBranches(env.work, {
    apply: true,
    actor,
    forge: env.forge,
    remote: "upstream",
  });
  expect(res.ok).toBe(true);
  if (!res.ok) return;
  expect(res.data.remote).toBe("upstream");
  expect(res.data.deleted.map((e) => e.name)).toEqual(["feature/merged-mine"]);
  expect(remoteHeads(secondBare)).toEqual(["main"]);
  // origin was untouched!
  expect(remoteHeads(env.bare)).toContain("feature/merged-mine");
});

test("Given GitHub and GitLab replay fixtures, When createRemoteBranchForge runs, Then repoState and listPrs parse default, protected, open bases, forks and authors", () => {
  const sha = "a".repeat(40);
  for (const kind of ["github", "gitlab"] as const) {
    const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `wk-gcrm-${kind}-`)));
    roots.push(root);
    execFileSync("git", ["init", "-q", "-b", "main", root], { timeout: 10_000 });
    git(root, "remote", "add", "origin", `https://${kind}.com/acme/app.git`);

    const listReply = (call: Call) =>
      JSON.stringify({
        data: {
          repo: Object.fromEntries(
            Object.entries(call.vars)
              .filter(([key]) => /^h\d+$/u.test(key))
              .map(([key, head]) => [
                `b${key.slice(1)}`,
                {
                  pageInfo: { hasNextPage: false },
                  nodes:
                    head === "feature/a"
                      ? [
                          kind === "github"
                            ? {
                                number: 42,
                                state: "MERGED",
                                base: "main",
                                headSha: sha,
                                isCrossRepository: false,
                                headRepository: { nameWithOwner: "acme/app" },
                                author: { login: "alice" },
                              }
                            : {
                                number: "42",
                                state: "merged",
                                base: "main",
                                headSha: sha,
                                sourceProjectId: 7,
                                targetProjectId: 7,
                                author: { username: "alice" },
                              },
                        ]
                      : head === "feature/fork"
                        ? [
                            kind === "github"
                              ? {
                                  number: 43,
                                  state: "MERGED",
                                  base: "main",
                                  headSha: sha,
                                  isCrossRepository: true,
                                  headRepository: { nameWithOwner: "bob/app" },
                                  author: { login: "alice" },
                                }
                              : {
                                  number: "43",
                                  state: "merged",
                                  base: "main",
                                  headSha: sha,
                                  sourceProjectId: 99,
                                  targetProjectId: 7,
                                  author: { username: "alice" },
                                },
                          ]
                        : [],
                },
              ]),
          ),
        },
      });

    const runner = replayRunner({
      "GET repos/acme/app": JSON.stringify({ id: 7, fork: false }),
      "GET projects/acme%2Fapp": JSON.stringify({ id: 7 }),
      "GET repos/acme/app/branches?protected=true&per_page=100&page=1": JSON.stringify([
        { name: "main", protected: true },
        { name: "feature/guarded", protected: true },
      ]),
      "GET projects/acme%2Fapp/repository/branches?per_page=100&page=1": JSON.stringify([
        { name: "main", default: true, protected: true },
        { name: "feature/guarded", default: false, protected: true },
        { name: "feature/a", default: false, protected: false },
      ]),
      "GET projects/acme%2Fapp/merge_requests?state=opened&per_page=100&page=1": JSON.stringify([
        {
          target_branch: "feature/stack-base",
          source_branch: "feature/stack-child",
          source_project_id: 7,
          target_project_id: 7,
        },
      ]),
      "graphql status": (call) =>
        call.vars.h0 !== undefined
          ? listReply(call)
          : JSON.stringify({
              data: {
                repository: {
                  defaultBranchRef: { name: "main" },
                  pullRequests: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        baseRefName: "feature/stack-base",
                        headRefName: "feature/stack-child",
                        isCrossRepository: false,
                      },
                    ],
                  },
                },
              },
            }),
      "graphql find": listReply,
    });

    const resolved = resolveForge(root, { runner });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    const remoteForge = createRemoteBranchForge(resolved.data, "alice");
    const state = remoteForge.repoState();
    expect(state.ok).toBe(true);
    if (!state.ok) return;
    expect(state.data.defaultBranch).toBe("main");
    expect([...state.data.protectedBranches].toSorted()).toEqual(["feature/guarded", "main"]);
    expect([...state.data.openBaseBranches]).toEqual(["feature/stack-base"]);
    expect([...state.data.openHeadBranches]).toEqual(["feature/stack-child"]);
    expect(state.data.viewer).toBe("alice");

    const prs = remoteForge.listPrs(["feature/a", "feature/fork"]);
    expect(prs.ok).toBe(true);
    if (!prs.ok) return;
    expect(prs.data.get("feature/a")).toEqual([
      { number: 42, state: "merged", base: "main", headSha: sha, author: "alice", sameRepo: true },
    ]);
    expect(prs.data.get("feature/fork")).toEqual([
      { number: 43, state: "merged", base: "main", headSha: sha, author: "alice", sameRepo: false },
    ]);
  }
});

test("Given a missing remote commit that cannot be fetched, When apply runs, Then no backup ref is written and the remote branch is NOT deleted", () => {
  const env = setupFixture();
  const otherClone = path.join(env.root, "unfetchable-other");
  execFileSync("git", ["clone", "-q", env.bare, otherClone], { timeout: 10_000 });
  git(otherClone, "config", "user.email", "alice@acme.test");
  git(otherClone, "config", "user.name", "alice");
  git(otherClone, "config", "commit.gpgsign", "false");
  git(otherClone, "switch", "-q", "-c", "feature/unfetchable");
  const originalSha = commit(otherClone, "u1.txt", "first\n");
  git(otherClone, "push", "-q", "origin", "refs/heads/feature/unfetchable");
  expect(() => git(env.work, "cat-file", "-e", `${originalSha}^{commit}`)).toThrow();

  let replacedSha = "";
  const forge: RemoteBranchForge = {
    repoState: env.forge.repoState,
    listPrs: (names) => {
      // Replace the remote branch tip with an unrelated commit before fetch runs so
      // `git fetch origin refs/heads/feature/unfetchable` does NOT retrieve `originalSha`.
      git(otherClone, "reset", "--hard", "origin/main");
      replacedSha = commit(otherClone, "u2.txt", "replaced\n");
      git(otherClone, "push", "-q", "--force", "origin", "refs/heads/feature/unfetchable");
      return {
        ok: true,
        data: new Map(
          names.map((name) => [
            name,
            name === "feature/unfetchable"
              ? [
                  {
                    number: 77,
                    state: "merged" as const,
                    base: "main",
                    headSha: originalSha,
                    author: "alice",
                    sameRepo: true,
                  },
                ]
              : [],
          ]),
        ),
      };
    },
  };

  const res = sweepRemoteBranches(env.work, { apply: true, actor, forge });
  expect(res.ok).toBe(true);
  if (!res.ok) return;
  expect(res.data.deleted).toEqual([]);
  expect(res.data.failed).toEqual([
    {
      name: "feature/unfetchable",
      sha: originalSha,
      reason: "could not fetch commit for 14-day local backup ref; remote branch kept",
    },
  ]);
  expect(trashedBranches(env.work)).toEqual([]);
  expect(git(env.bare, "rev-parse", "refs/heads/feature/unfetchable")).toBe(replacedSha);
});

test("Given a GitLab MR missing targetProjectId or sourceProjectId (even when sourceProjectId matches headProjectId), Then sameRepo fails closed as false", () => {
  const sha = "b".repeat(40);
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-gcrm-gl-fc-")));
  roots.push(root);
  execFileSync("git", ["init", "-q", "-b", "main", root], { timeout: 10_000 });
  git(root, "remote", "add", "origin", "https://gitlab.com/acme/app.git");

  const runner = replayRunner({
    "GET projects/acme%2Fapp": JSON.stringify({ id: 7 }),
    "graphql status": JSON.stringify({
      data: {
        repo: {
          b0: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                number: "51",
                state: "merged",
                base: "main",
                headSha: sha,
                sourceProjectId: 7,
                targetProjectId: null,
                author: { username: "alice" },
              },
            ],
          },
          b1: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                number: "52",
                state: "merged",
                base: "main",
                headSha: sha,
                sourceProjectId: null,
                targetProjectId: 7,
                author: { username: "alice" },
              },
            ],
          },
        },
      },
    }),
  });

  const resolved = resolveForge(root, { runner });
  expect(resolved.ok).toBe(true);
  if (!resolved.ok) return;
  const remoteForge = createRemoteBranchForge(resolved.data, "alice");
  const prs = remoteForge.listPrs(["feature/no-target-id", "feature/no-source-id"]);
  expect(prs.ok).toBe(true);
  if (!prs.ok) return;
  expect(prs.data.get("feature/no-target-id")).toEqual([
    { number: 51, state: "merged", base: "main", headSha: sha, author: "alice", sameRepo: false },
  ]);
  expect(prs.data.get("feature/no-source-id")).toEqual([
    { number: 52, state: "merged", base: "main", headSha: sha, author: "alice", sameRepo: false },
  ]);
});

test("Given incomplete GitHub GraphQL replies (missing pageInfo or nodes), Then repoState fails closed and listPrs omits malformed branch lists", () => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-gcrm-gh-partial-")));
  roots.push(root);
  execFileSync("git", ["init", "-q", "-b", "main", root], { timeout: 10_000 });
  git(root, "remote", "add", "origin", "https://github.com/acme/app.git");

  const runner = replayRunner({
    "GET repos/acme/app": JSON.stringify({ id: 7, fork: false }),
    "graphql status": JSON.stringify({
      data: {
        repository: {
          defaultBranchRef: { name: "main" },
          pullRequests: { nodes: [] }, // missing pageInfo!
        },
      },
    }),
    "graphql find": JSON.stringify({
      data: {
        repo: {
          b0: { nodes: [] }, // missing pageInfo!
          b1: { pageInfo: { hasNextPage: false } }, // missing nodes!
        },
      },
    }),
  });

  const resolved = resolveForge(root, { runner });
  expect(resolved.ok).toBe(true);
  if (!resolved.ok) return;
  const remoteForge = createRemoteBranchForge(resolved.data, "alice");
  const state = remoteForge.repoState();
  expect(state.ok).toBe(false);
  if (!state.ok) expect(state.error).toContain("incomplete GraphQL response");

  const prs = remoteForge.listPrs(["feature/bad-a", "feature/bad-b"]);
  expect(prs.ok).toBe(true);
  if (!prs.ok) return;
  expect(prs.data.has("feature/bad-a")).toBe(false);
  expect(prs.data.has("feature/bad-b")).toBe(false);
});
