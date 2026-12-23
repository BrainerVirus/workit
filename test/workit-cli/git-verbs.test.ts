import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { appendObserved, readLedger } from "@/packages/workit-core/src/ledger";
import { fixture, replayRunner, replyError } from "@/test/shared/helpers/forge-replay";
import {
  makeRemoteRepo,
  sshForgeRemote,
  withHome,
  type RemoteRepo,
} from "@/test/shared/helpers/git-remote";
import { judgingTip } from "@/test/shared/helpers/judging-tip";

// S11 `workit git branch|commit|push` and `verify-delivery push` against real
// git: a temp checkout whose origin is a local bare repository.

setDefaultTimeout(60_000);

let configDir = "";
let configHome: ConfigHome;
const original = { ...forgeDeps };
const GITHUB_FLOW = {
  branchPolicy: { preset: "github-flow" },
  commitPolicy: { preset: "conventional" },
};
beforeAll(() => {
  configHome = useConfigHome("wk-git-config-");
  configDir = configHome.configDir;
});
afterAll(() => {
  configHome.restore();
});

const repos: RemoteRepo[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  for (const name of ["workspaces.json", "config.json"])
    rmSync(path.join(configDir, name), { force: true });
  for (const repo of repos.splice(0)) repo.cleanup();
});

const setup = (config: Record<string, unknown> = GITHUB_FLOW, subjects?: string[]): RemoteRepo => {
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify(config));
  const repo = makeRemoteRepo(subjects);
  repos.push(repo);
  return repo;
};

const workspace = (repo: RemoteRepo, entry: Record<string, unknown>) =>
  writeFileSync(
    path.join(configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [{ name: "w", glob: `${repo.root.replaceAll("\\", "/")}/**`, ...entry }],
    }),
  );

const SESSION = { ...process.env, WORKIT_SESSION_ID: "author-1" };

const run = async (argv: string[], cwd: string, env: NodeJS.ProcessEnv = SESSION) => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd,
    env,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await main(judgingTip(io.cwd, argv), io);
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

const rows = (cwd: string, type: string) => {
  const ledger = readLedger(cwd);
  if (!ledger.ok) throw new Error(ledger.error);
  return ledger.value.rows.filter((row) => row.type === type);
};

// ---------------------------------------------------------------------------
// branch

test("git branch: given a policy-valid name, then it branches from the freshly fetched default target", async () => {
  const repo = setup();
  // origin/main moved since the last fetch; the stale local main must not be the base.
  const upstream = repo.pushFromElsewhere("main");
  const result = await run(["git", "branch", "feature/a", "--json"], repo.cwd);
  expect(result.code).toBe(0);
  expect(result.json().data).toMatchObject({
    branch: "feature/a",
    previous: "main",
    base: "main",
    baseRef: "refs/remotes/origin/main",
    baseSha: upstream,
    carried: false,
  });
  expect(repo.git("branch", "--show-current")).toBe("feature/a");
  expect(repo.git("rev-parse", "HEAD")).toBe(upstream);
  // --no-track: the new branch never pushes to its base by accident.
  expect(() => repo.git("config", "branch.feature/a.merge")).toThrow();
});

test("git branch: protected and off-pattern names are blocked (exit 3) and nothing is created", async () => {
  const repo = setup({ branchPolicy: { preset: "gitflow" } });
  const protectedName = await run(
    ["git", "branch", "develop", "--base", "main", "--json"],
    repo.cwd,
  );
  expect(protectedName.code).toBe(3);
  expect(protectedName.json()).toMatchObject({ ok: false, code: "blocked" });
  expect(protectedName.json().error).toContain("protected_ref");
  const offPattern = await run(["git", "branch", "wip-x", "--base", "main"], repo.cwd);
  expect(offPattern.code).toBe(3);
  expect(offPattern.stderr).toContain("allowed_pattern");
  expect(offPattern.stderr).toContain('unblock: use "feature/wip-x"');
  expect(offPattern.stderr).toContain("the allowed kinds are feature/, bugfix/, hotfix/, release/");
  // An agent's habitual prefixes map to the git-flow kind.
  const fix = await run(["git", "branch", "fix/login", "--base", "main"], repo.cwd);
  expect(fix.code).toBe(3);
  expect(fix.stderr).toContain('use "bugfix/login"');
  expect(repo.git("branch", "--list")).toBe("* main");
  // --kind/--slug compose the same checked name.
  const composed = await run(
    ["git", "branch", "--kind", "bugfix", "--slug", "login", "--base", "main"],
    repo.cwd,
  );
  expect(composed.code).toBe(0);
  expect(repo.git("branch", "--show-current")).toBe("bugfix/login");
  const chore = await run(["git", "branch", "--kind", "chore", "--slug", "x"], repo.cwd);
  expect(chore.code).toBe(2);
  expect(chore.stderr).toContain("--kind must be feature, bugfix, release, hotfix");
  expect(chore.stderr).toContain("did you mean --kind feature?");
});

test("git branch: tracked dirt needs --carry; an existing branch or a local stack parent", async () => {
  const repo = setup();
  repo.write("base-0.txt", "changed\n");
  const dirty = await run(["git", "branch", "feature/a", "--json"], repo.cwd);
  expect(dirty.code).toBe(3);
  expect(dirty.json().error).toContain("dirty_worktree");
  const carried = await run(["git", "branch", "feature/a", "--carry", "--json"], repo.cwd);
  expect(carried.code).toBe(0);
  expect(carried.json().data.carried).toBe(true);
  expect(repo.git("status", "--porcelain")).toBe("M base-0.txt");
  repo.git("commit", "-qam", "feat: a");
  const stacked = await run(
    ["git", "branch", "feature/b", "--base", "feature/a", "--json"],
    repo.cwd,
  );
  expect(stacked.json().data).toMatchObject({
    base: "feature/a",
    baseRef: "refs/heads/feature/a",
    baseSha: repo.git("rev-parse", "feature/a"),
  });
  const again = await run(["git", "branch", "feature/a"], repo.cwd);
  expect(again.code).toBe(1);
  expect(again.stderr).toContain("branch_exists");
  expect(again.stderr).toContain("unblock: git switch feature/a");
});

// ---------------------------------------------------------------------------
// commit

test("git commit: the configured convention gates the subject (exit 3, nothing committed)", async () => {
  const repo = setup();
  repo.git("switch", "-q", "-c", "feature/a");
  repo.write("a.txt", "a\n");
  const head = repo.git("rev-parse", "HEAD");
  const bad = await run(["git", "commit", "--json", "-m", "added stuff", "--", "a.txt"], repo.cwd);
  expect(bad.code).toBe(3);
  expect(bad.json()).toMatchObject({
    code: "blocked",
    unblock:
      'workit git commit -m "feat(<scope>): added stuff" -- <paths>  # name the scope, or drop (<scope>)',
  });
  expect(bad.json().error).toContain("commit_style");
  expect(repo.git("rev-parse", "HEAD")).toBe(head);
});

test("git commit: commitPolicy auto follows the flavor the history uses", async () => {
  const repo = setup({ ...GITHUB_FLOW, commitPolicy: { preset: "auto" } }, [
    "feat: one",
    "fix: two",
    "chore: three",
  ]);
  repo.git("switch", "-q", "-c", "feature/a");
  repo.write("a.txt", "a\n");
  const bad = await run(["git", "commit", "-m", "Added a", "--", "a.txt"], repo.cwd);
  expect(bad.code).toBe(3);
  expect(bad.stderr).toContain("does not follow the conventional style this repository uses");
  expect((await run(["git", "commit", "-m", "feat: add a", "--", "a.txt"], repo.cwd)).code).toBe(0);
});

test("git commit: unrelated dirt is never swept in; paths commit only themselves", async () => {
  const repo = setup();
  repo.git("switch", "-q", "-c", "feature/a");
  repo.write("mine.txt", "mine\n");
  repo.write("unrelated.txt", "not mine\n");
  repo.write("staged-by-someone.txt", "staged\n");
  repo.git("add", "staged-by-someone.txt");
  repo.git("reset", "-q");
  const nothing = await run(["git", "commit", "-m", "feat: mine", "--json"], repo.cwd);
  expect(nothing.code).toBe(3);
  expect(nothing.json().error).toContain("nothing_staged");
  expect(nothing.json().unblock).toContain("-- <paths>");

  repo.git("add", "staged-by-someone.txt");
  const result = await run(
    ["git", "commit", "--json", "-m", "feat: mine", "--", "mine.txt"],
    repo.cwd,
  );
  expect(result.code).toBe(0);
  const data = result.json().data;
  expect(data).toMatchObject({ branch: "feature/a", files: ["mine.txt"], session: "author-1" });
  expect(data.leftDirty).toBe(2);
  expect(repo.git("show", "--name-only", "--format=", "HEAD")).toBe("mine.txt");
  // The pre-staged file stays staged and uncommitted.
  expect(repo.git("diff", "--cached", "--name-only")).toBe("staged-by-someone.txt");

  // --all is the explicit opt-in for everything.
  const all = await run(["git", "commit", "-m", "chore: rest", "--all", "--json"], repo.cwd);
  expect(all.json().data.files.toSorted()).toEqual(["staged-by-someone.txt", "unrelated.txt"]);
  expect(repo.git("status", "--porcelain")).toBe("");
  const clean = await run(["git", "commit", "-m", "chore: none"], repo.cwd);
  expect(clean.code).toBe(1);
  expect(clean.stderr).toContain("nothing_to_commit");
});

test("git commit: the session goes into a Workit-Session trailer and an observed commit.recorded row", async () => {
  const repo = setup();
  repo.git("switch", "-q", "-c", "feature/a");
  repo.write("a.txt", "a\n");
  const result = await run(
    ["git", "commit", "-m", "feat: a", "-m", "Body text.", "--", "a.txt"],
    repo.cwd,
  );
  expect(result.code).toBe(0);
  const sha = repo.git("rev-parse", "HEAD");
  expect(repo.git("log", "-1", "--format=%B")).toBe(
    "feat: a\n\nBody text.\n\nWorkit-Session: author-1",
  );
  const recorded = rows(repo.cwd, "commit.recorded");
  expect(recorded).toHaveLength(1);
  expect(recorded[0]).toMatchObject({
    observer: "workit_cli",
    branch: "feature/a",
    head: sha,
    session: "author-1",
    subject: "feat: a",
    files: ["a.txt"],
    actor: { session: "author-1" },
  });
  // The author check (D18) now refuses this session's own verdict.
  const own = await run(["ledger", "verdict", "verified", "--how", "ran it"], repo.cwd);
  expect(own.code).toBe(3);
  expect(own.stderr).toContain("author_verdict");

  // Without a session: no trailer, and the human output says so.
  repo.write("b.txt", "b\n");
  const env = { ...process.env };
  delete env.WORKIT_SESSION_ID;
  const anonymous = await run(["git", "commit", "-m", "feat: b", "--", "b.txt"], repo.cwd, env);
  expect(anonymous.stdout).toContain("WORKIT_SESSION_ID is unset");
  expect(repo.git("log", "-1", "--format=%B")).toBe("feat: b");
  const bad = await run(["git", "commit", "-m", "feat: c", "--all"], repo.cwd, {
    ...process.env,
    WORKIT_SESSION_ID: "a\nWorkit-Session: forged",
  });
  expect(bad.code).toBe(2);
});

// D18: a verifier must be a different session. `--as <role>` only mints a
// distinct id per verifier; it never turns the author (or no session at all)
// into an independent verifier. The lead hands each verifier its own session.
test("Given the lead's commit, When the lead records with --as verifier, Then it is refused as the author, and with no session it is refused as unbound (#505)", async () => {
  const repo = setup();
  repo.git("switch", "-q", "-c", "feature/slice");
  repo.write("s.txt", "s\n");
  expect((await run(["git", "commit", "-m", "feat: slice", "--", "s.txt"], repo.cwd)).code).toBe(0);
  const asVerifier = await run(
    ["ledger", "verdict", "verified", "--how", "ran it", "--as", "verifier"],
    repo.cwd,
  );
  expect(asVerifier.code).toBe(3);
  expect(asVerifier.stderr).toContain("author_verdict");
  expect(asVerifier.stderr).toContain("run the verifier as a separate session");
  const bare = { ...process.env };
  delete bare.WORKIT_SESSION_ID;
  const anon = await run(
    ["ledger", "verdict", "verified", "--how", "x", "--as", "verifier", "--json"],
    repo.cwd,
    bare,
  );
  expect(anon.code).toBe(3);
  expect(anon.stdout + anon.stderr).toContain("no_session");
  const check = await run(["ledger", "check", "--json"], repo.cwd);
  expect(check.json().data.accepted.accepted).toBe(false);
});

test("Given the lead's commit, When a verifier the lead started with its own session records, Then it is accepted, and --as ids stay distinct per verifier", async () => {
  const repo = setup();
  repo.git("switch", "-q", "-c", "feature/slice");
  repo.write("s.txt", "s\n");
  expect((await run(["git", "commit", "-m", "feat: slice", "--", "s.txt"], repo.cwd)).code).toBe(0);
  const verifier = { ...process.env, WORKIT_SESSION_ID: "author-1-v1" };
  const verify = () =>
    run(
      [
        "ledger",
        "verdict",
        "tests-verified",
        "--kind",
        "unit",
        "--how",
        "check exit 0",
        "--as",
        "verifier",
        "--json",
      ],
      repo.cwd,
      verifier,
    );
  const first = await verify();
  expect(first.code, first.stderr).toBe(0);
  const second = await verify();
  const sessions = [first, second].map((r) => r.json().data.actor.session as string);
  expect(sessions[0]).toMatch(/^author-1-v1:verifier:[0-9a-f]{8}$/);
  expect(sessions[1]).not.toBe(sessions[0]);
  expect((await run(["ledger", "check", "--json"], repo.cwd)).json().data.accepted.accepted).toBe(
    true,
  );
  // The Claude Code hook names a subagent's own session; --session uses it as is.
  const hookNamed = await run(
    [
      "ledger",
      "verdict",
      "verified",
      "--kind",
      "review",
      "--how",
      "read the diff",
      "--session",
      "author-1:agent-7",
    ],
    repo.cwd,
  );
  expect(hookNamed.code, hookNamed.stderr).toBe(0);
  expect(
    (await run(["ledger", "verdict", "verified", "--how", "x", "--as", "Bad Role"], repo.cwd)).code,
  ).toBe(2);
});

// workit-fanout resume mode: a replacement worker must not re-run
// `workit git branch` (the branch exists) and cannot switch to the branch
// while the dead worker's worktree still holds it.
test("Given a stuck worker's worktree on its branch, When a replacement resumes, Then branch creation and switch fail until the old worktree is removed, and git switch then succeeds", async () => {
  const repo = setup();
  repo.git("branch", "feature/slice");
  const old = path.join(repo.root, "wt-old");
  const fresh = path.join(repo.root, "wt-new");
  repo.git("worktree", "add", "-q", old, "feature/slice");
  repo.git("worktree", "add", "-q", "--detach", fresh, "HEAD");
  const again = await run(["git", "branch", "feature/slice", "--json"], fresh);
  expect(again.code).toBe(1);
  expect(again.json().error).toContain("branch_exists");
  const held = spawnSync("git", ["switch", "feature/slice"], { cwd: fresh, encoding: "utf8" });
  expect(held.status).not.toBe(0);
  expect(held.stderr).toMatch(/already (used|checked out) by worktree/);
  repo.git("worktree", "remove", "--force", old);
  const resumed = spawnSync("git", ["switch", "feature/slice"], { cwd: fresh, encoding: "utf8" });
  expect(resumed.status, resumed.stderr).toBe(0);
});

test("git commit: a protected branch is refused (exit 3) with the branch command", async () => {
  const repo = setup();
  repo.write("a.txt", "a\n");
  const result = await run(["git", "commit", "-m", "feat: a", "--all", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.json().error).toContain("protected_branch: main");
  expect(result.json().unblock).toContain("workit git branch");
  expect(repo.git("status", "--porcelain")).toBe("?? a.txt");
  expect((await run(["git", "commit", "--all"], repo.cwd)).code).toBe(2);
  expect((await run(["git", "commit", "-m", "x", "--all", "a.txt"], repo.cwd)).code).toBe(2);
});

// ---------------------------------------------------------------------------
// push + verify-delivery

const feature = async (repo: RemoteRepo, file = "a.txt") => {
  if (repo.git("branch", "--show-current") !== "feature/a")
    repo.git("switch", "-q", "-c", "feature/a");
  repo.write(file, `${file}\n`);
  const result = await run(["git", "commit", "-m", `feat: ${file}`, "--", file], repo.cwd);
  expect(result.code).toBe(0);
  return repo.git("rev-parse", "HEAD");
};

test("git add stages like git stage, and git push -u origin <branch> pushes the current branch", async () => {
  const repo = setup();
  repo.git("switch", "-q", "-c", "feature/a");
  repo.write("a.txt", "a\n");
  const added = await run(["git", "add", "--", "a.txt"], repo.cwd);
  expect(added.code).toBe(0);
  expect(repo.git("diff", "--cached", "--name-only")).toBe("a.txt");
  const commit = await run(["git", "commit", "--staged", "-m", "feat: a"], repo.cwd);
  expect(commit.code).toBe(0);
  const sha = repo.git("rev-parse", "HEAD");
  const other = await run(["git", "push", "-u", "origin", "feature/other", "--json"], repo.cwd);
  expect(other.code).not.toBe(0);
  const pushed = await run(["git", "push", "-u", "origin", "feature/a", "--json"], repo.cwd);
  expect(pushed.code).toBe(0);
  expect(repo.remoteTip("feature/a")).toBe(sha);
});

test("git push: a protected branch the remote already has is refused", async () => {
  const repo = setup();
  repo.write("a.txt", "a\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "feat: direct");
  const before = repo.remoteTip("main");
  const result = await run(["git", "push", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.json().error).toContain("protected_branch: main");
  expect(repo.remoteTip("main")).toBe(before);
});

test("git push: given a push, then the remote tip is verified, recorded, and verify-delivery agrees", async () => {
  const repo = setup();
  const sha = await feature(repo);
  const pushed = await run(["git", "push", "--set-upstream", "--json"], repo.cwd);
  expect(pushed.code).toBe(0);
  expect(pushed.json().data).toMatchObject({
    remote: "origin",
    branch: "feature/a",
    sha,
    previous: null,
    pushed: true,
    forced: false,
    delivered: true,
    upstream: true,
  });
  expect(repo.remoteTip("feature/a")).toBe(sha);
  expect(repo.git("config", "branch.feature/a.merge")).toBe("refs/heads/feature/a");
  expect(rows(repo.cwd, "push.verified").at(-1)).toMatchObject({
    observer: "workit_cli",
    branch: "feature/a",
    head: sha,
    previous: null,
  });

  const verified = await run(["verify-delivery", "push", "--json"], repo.cwd);
  expect(verified.code).toBe(0);
  expect(verified.json().data).toMatchObject({
    expect: "pushed",
    delivered: true,
    observations: [{ kind: "remote_tip", expected: sha, observed: sha, ok: true }],
  });
  expect(rows(repo.cwd, "delivery.verified")).toHaveLength(1);
  const again = await run(["git", "push"], repo.cwd);
  expect(again.code).toBe(0);
  expect(again.stdout).toContain("already at");
});

test("verify-delivery: given a local-only commit, then it is NOT delivered (exit 1) and says how far behind the remote is", async () => {
  const repo = setup();
  const pushedSha = await feature(repo);
  expect((await run(["git", "push"], repo.cwd)).code).toBe(0);
  const local = await feature(repo, "b.txt");
  const result = await run(["verify-delivery", "--expect", "pushed", "--json"], repo.cwd);
  expect(result.code).toBe(1);
  const envelope = result.json();
  expect(envelope).toMatchObject({
    ok: false,
    code: "failed",
    unblock: "workit git push",
    data: {
      delivered: false,
      observations: [{ kind: "remote_tip", expected: local, observed: pushedSha, ok: false }],
    },
  });
  expect(envelope.error).toContain("1 local commit(s) not on origin/feature/a");
  expect(rows(repo.cwd, "delivery.verified")).toHaveLength(0);

  repo.git("switch", "-q", "-c", "feature/never");
  const never = await run(["verify-delivery", "push"], repo.cwd);
  expect(never.code).toBe(1);
  expect(never.stdout).toContain("x  remote_tip");
  expect(never.stderr).toContain("does not exist on");
  expect((await run(["verify-delivery", "push", "--sha", "zz"], repo.cwd)).code).toBe(2);
});

// POSIX shell hook in the bare remote.
test.skipIf(process.platform === "win32")(
  "git push: given a remote that does not end up at the pushed SHA, then push_unverified (exit 1), not delivered",
  async () => {
    const repo = setup();
    const base = repo.git("rev-parse", "main");
    await feature(repo);
    // A server-side hook moves the branch back after accepting the push.
    const hooks = path.join(repo.root, "bare-hooks");
    mkdirSync(hooks);
    writeFileSync(
      path.join(hooks, "post-receive"),
      `#!/bin/sh\ngit update-ref refs/heads/feature/a ${base}\n`,
      { mode: 0o755 },
    );
    spawnSync("git", ["config", "core.hooksPath", hooks], { cwd: repo.bare });
    const result = await run(["git", "push", "--json"], repo.cwd);
    expect(result.code).toBe(1);
    expect(result.json().error).toContain("push_unverified");
    expect(result.json().unblock).toBe("workit verify-delivery push");
    expect(rows(repo.cwd, "push.verified")).toHaveLength(0);
  },
);

test("git push: a rewrite needs --force-with-lease; plain --force is refused", async () => {
  const repo = setup();
  const first = await feature(repo);
  expect((await run(["git", "push"], repo.cwd)).code).toBe(0);
  repo.git("commit", "-q", "--amend", "-m", "feat: amended");
  const amended = repo.git("rev-parse", "HEAD");
  const rejected = await run(["git", "push", "--json"], repo.cwd);
  expect(rejected.code).toBe(1);
  expect(rejected.json().error).toContain("non_fast_forward");
  expect(rejected.json().unblock).toContain("--force-with-lease");
  expect(repo.remoteTip("feature/a")).toBe(first);
  const force = await run(["git", "push", "--force", "--json"], repo.cwd);
  expect(force.code).toBe(2);
  expect(force.json().error).toContain("--force-with-lease");
  const leased = await run(["git", "push", "--force-with-lease", "--json"], repo.cwd);
  expect(leased.code).toBe(0);
  expect(leased.json().data).toMatchObject({ previous: first, sha: amended, forced: true });
  expect(repo.remoteTip("feature/a")).toBe(amended);
});

test("git push: --force-with-lease refuses when someone else pushed since workit recorded the tip", async () => {
  const repo = setup();
  await feature(repo);
  expect((await run(["git", "push"], repo.cwd)).code).toBe(0);
  const theirs = repo.pushFromElsewhere("feature/a");
  repo.git("commit", "-q", "--amend", "-m", "feat: mine again");
  const result = await run(["git", "push", "--force-with-lease", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.json().error).toContain("lease_mismatch");
  // The hint integrates their work; it never suggests overwriting it.
  expect(result.json().unblock).toContain(
    "git fetch origin feature/a && git rebase origin/feature/a",
  );
  expect(result.json().unblock).not.toContain(theirs);
  expect(repo.remoteTip("feature/a")).toBe(theirs);
  // An explicit --expect still has to be integrated locally...
  const explicit = await run(
    ["git", "push", "--force-with-lease", "--expect", theirs, "--json"],
    repo.cwd,
  );
  expect(explicit.code).toBe(3);
  expect(explicit.json().error).toContain("lease_not_integrated");
  expect(explicit.json().unblock).toContain("--overwrite-unintegrated");
  expect(repo.remoteTip("feature/a")).toBe(theirs);
  // ...unless dropping their commits is stated explicitly.
  const overwrite = await run(
    ["git", "push", "--force-with-lease", "--expect", theirs, "--overwrite-unintegrated"],
    repo.cwd,
  );
  expect(overwrite.code).toBe(0);
  expect(repo.remoteTip("feature/a")).toBe(repo.git("rev-parse", "HEAD"));
  expect((await run(["git", "push", "--expect", theirs], repo.cwd)).code).toBe(2);
  expect((await run(["git", "push", "--overwrite-unintegrated"], repo.cwd)).code).toBe(2);
});

test("git push: a no-op push of someone else's tip is push.noop and never becomes the lease (reviewer B2)", async () => {
  const repo = setup();
  await feature(repo);
  expect((await run(["git", "push"], repo.cwd)).code).toBe(0);
  const mine = repo.git("rev-parse", "HEAD");
  const theirs = repo.pushFromElsewhere("feature/a");
  // Look at their tip locally and "push" it: nothing moves on the remote.
  repo.git("fetch", "-q", "origin");
  repo.git("reset", "-q", "--hard", theirs);
  const noop = await run(["git", "push", "--json"], repo.cwd);
  expect(noop.code).toBe(0);
  expect(noop.json().data).toMatchObject({ pushed: false, sha: theirs });
  expect(rows(repo.cwd, "push.noop").at(-1)).toMatchObject({ head: theirs, pushed: false });
  // Back to my work, rewrite it, and force: the lease is still my last real push.
  repo.git("reset", "-q", "--hard", mine);
  repo.git("commit", "-q", "--amend", "-m", "feat: rewritten");
  const result = await run(["git", "push", "--force-with-lease", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.json().error).toContain("lease_mismatch");
  expect(repo.remoteTip("feature/a")).toBe(theirs);
});

test("git push: a push.verified row without pushed:true (written before no-ops were split out) is not a lease anchor", async () => {
  const repo = setup();
  await feature(repo);
  repo.git("push", "-q", "origin", "feature/a");
  const theirs = repo.pushFromElsewhere("feature/a");
  appendObserved(repo.cwd, {
    type: "push.verified",
    actor: { host: "cli", session: null, agentId: null },
    branch: "feature/a",
    head: theirs,
    forced: false,
  });
  repo.git("fetch", "-q", "origin");
  repo.git("reset", "-q", "--hard", theirs);
  repo.git("reset", "-q", "--hard", "HEAD@{1}");
  repo.git("commit", "-q", "--amend", "-m", "feat: rewritten");
  const result = await run(["git", "push", "--force-with-lease", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.json().error).toContain("lease_unknown");
  expect(repo.remoteTip("feature/a")).toBe(theirs);
});

test("git push: given a stale-but-fetched tracking ref and no workit record, then --force-with-lease is lease_unknown (never overwrites)", async () => {
  const repo = setup();
  await feature(repo);
  // Pushed outside workit: no push.verified row.
  repo.git("push", "-q", "origin", "feature/a");
  const theirs = repo.pushFromElsewhere("feature/a");
  // A plain fetch moves origin/feature/a to their commit; it must not become the lease.
  repo.git("fetch", "-q", "origin");
  expect(repo.git("rev-parse", "origin/feature/a")).toBe(theirs);
  repo.git("commit", "-q", "--amend", "-m", "feat: rewritten");
  const result = await run(["git", "push", "--force-with-lease", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.json().error).toContain("lease_unknown");
  expect(result.json().unblock).toContain("git rebase origin/feature/a");
  expect(repo.remoteTip("feature/a")).toBe(theirs);
});

test("git push: a recorded tip that local history never contained is lease_not_integrated (--force-if-includes)", async () => {
  const repo = setup();
  await feature(repo);
  expect((await run(["git", "push"], repo.cwd)).code).toBe(0);
  const pushed = repo.git("rev-parse", "HEAD");
  // Local branch replaced wholesale and its history forgotten.
  repo.git("reset", "-q", "--hard", "main");
  repo.git("reflog", "expire", "--expire=now", "--all");
  repo.write("z.txt", "z\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "feat: unrelated");
  const result = await run(["git", "push", "--force-with-lease", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.json().error).toContain("lease_not_integrated");
  expect(repo.remoteTip("feature/a")).toBe(pushed);
});

// The lease is enforced by the server-side compare, not only by workit's
// pre-check: a ref that moves between ls-remote and the push is refused.
test.skipIf(process.platform === "win32")(
  "git push: given the remote ref moves after the pre-check, then the push is refused by the lease (never a blind force)",
  async () => {
    const repo = setup();
    await feature(repo);
    expect((await run(["git", "push"], repo.cwd)).code).toBe(0);
    const mainTip = repo.remoteTip("main");
    repo.git("commit", "-q", "--amend", "-m", "feat: rewritten");
    // receive-pack wrapper: someone else's update lands just before our push is negotiated.
    const wrapper = path.join(repo.root, "racing-receive-pack");
    writeFileSync(
      wrapper,
      `#!/bin/sh\ngit --git-dir="$1" update-ref refs/heads/feature/a ${mainTip}\nexec git-receive-pack "$@"\n`,
      { mode: 0o755 },
    );
    repo.git("config", "remote.origin.receivepack", wrapper);
    const result = await run(["git", "push", "--force-with-lease", "--json"], repo.cwd);
    expect(result.code).toBe(3);
    expect(result.json().error).toContain("moved while pushing");
    expect(repo.remoteTip("feature/a")).toBe(mainTip);
  },
);

test.skipIf(process.platform === "win32")(
  "git commit: the repository's own pre-commit and commit-msg hooks run and can refuse",
  async () => {
    const repo = setup();
    repo.git("switch", "-q", "-c", "feature/a");
    const hooks = repo.git("config", "core.hooksPath");
    writeFileSync(
      path.join(hooks, "pre-commit"),
      `#!/bin/sh\ntouch "${path.join(repo.root, "pre-commit-ran")}"\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(hooks, "commit-msg"),
      '#!/bin/sh\nif grep -q WIP "$1"; then echo "commit-msg: no WIP commits" >&2; exit 1; fi\n',
      { mode: 0o755 },
    );
    repo.write("a.txt", "a\n");
    const head = repo.git("rev-parse", "HEAD");
    const refused = await run(
      ["git", "commit", "--json", "-m", "feat: WIP thing", "--", "a.txt"],
      repo.cwd,
    );
    expect(refused.code).toBe(1);
    expect(refused.json().error).toContain("commit-msg: no WIP commits");
    expect(repo.git("rev-parse", "HEAD")).toBe(head);
    const ok = await run(["git", "commit", "-m", "feat: real thing", "--", "a.txt"], repo.cwd);
    expect(ok.code).toBe(0);
    expect(existsSync(path.join(repo.root, "pre-commit-ran"))).toBe(true);
    expect(rows(repo.cwd, "commit.recorded")).toHaveLength(1);
  },
);

// An auto-fix pre-commit hook (lint-staged, lefthook stage_fixed): it rewrites
// each staged *.txt file to upper case and re-adds it to the index git hands
// the hook (GIT_INDEX_FILE). A `keep-*` file also gets a note in the working
// tree only, so its working tree still differs from the commit afterwards.
const AUTOFIX_HOOK = `#!/bin/sh
[ -n "$GIT_INDEX_FILE" ] || { echo "pre-commit: GIT_INDEX_FILE unset" >&2; exit 1; }
git diff --cached --name-only --diff-filter=ACM -- '*.txt' | while read -r f; do
  tr a-z A-Z < "$f" > "$f.fix" && mv "$f.fix" "$f" && git add -- "$f"
  case "$f" in keep-*) echo "note" >> "$f" ;; esac
done
`;

const autofixRepo = () => {
  const repo = setup();
  repo.git("switch", "-q", "-c", "feature/a");
  writeFileSync(path.join(repo.git("config", "core.hooksPath"), "pre-commit"), AUTOFIX_HOOK, {
    mode: 0o755,
  });
  return repo;
};

/** Paths whose index entry differs from HEAD (staged) / whose working tree differs from the index. */
const indexState = (cwd: string) => {
  const names = (...args: string[]) =>
    spawnSync("git", ["diff", "--name-only", ...args], { cwd, encoding: "utf8" })
      .stdout.split("\n")
      .filter(Boolean)
      .toSorted();
  return { staged: names("--cached"), unstaged: names() };
};

test.skipIf(process.platform === "win32")(
  "git commit -- <paths>: an auto-fix pre-commit hook leaves the committed paths clean in the real index",
  async () => {
    const repo = autofixRepo();
    repo.write("a.txt", "hello\n");
    repo.write("keep-b.txt", "kept\n");
    repo.write("staged.md", "the user's own staged change\n");
    repo.git("add", "staged.md");
    const result = await run(
      ["git", "commit", "--json", "-m", "feat: fixed", "--", "a.txt", "keep-b.txt"],
      repo.cwd,
    );
    expect(result.code).toBe(0);
    expect(result.json().data.files).toEqual(["a.txt", "keep-b.txt"]);
    expect(repo.git("show", "HEAD:a.txt")).toBe("HELLO");
    expect(repo.git("show", "HEAD:keep-b.txt")).toBe("KEPT");
    // a.txt: working tree == HEAD, so its index entry is HEAD's, not the pre-hook copy.
    expect(repo.git("show", ":a.txt")).toBe("HELLO");
    // keep-b.txt still differs from HEAD in the working tree: its index entry is untouched.
    expect(repo.git("show", ":keep-b.txt")).toBe("kept");
    // The user's staged path was not committed and stays staged.
    expect(indexState(repo.cwd)).toEqual({
      staged: ["keep-b.txt", "staged.md"],
      unstaged: ["keep-b.txt"],
    });
    expect(result.json().data.leftDirty).toBe(2);
  },
);

test.skipIf(process.platform === "win32")(
  "git commit -- <paths>: in a linked worktree an auto-fix hook leaves the committed path clean",
  async () => {
    const repo = autofixRepo();
    const linked = path.join(repo.root, "linked");
    repo.git("worktree", "add", "-q", "-b", "feature/b", linked);
    writeFileSync(path.join(linked, "a.txt"), "hello\n");
    const result = await run(["git", "commit", "-m", "feat: fixed", "--", "a.txt"], linked);
    expect(result.code).toBe(0);
    const show = (spec: string) =>
      spawnSync("git", ["show", spec], { cwd: linked, encoding: "utf8" }).stdout;
    expect(show("HEAD:a.txt")).toBe("HELLO\n");
    expect(show(":a.txt")).toBe("HELLO\n");
    expect(indexState(linked)).toEqual({ staged: [], unstaged: [] });
    // The main checkout's index is not the linked worktree's.
    expect(indexState(repo.cwd)).toEqual({ staged: [], unstaged: [] });
  },
);

test.skipIf(process.platform === "win32")(
  "git commit -- <paths>: a failing pre-commit hook records no commit and leaves the index as staged",
  async () => {
    const repo = autofixRepo();
    writeFileSync(
      path.join(repo.git("config", "core.hooksPath"), "pre-commit"),
      '#!/bin/sh\necho "pre-commit: lint failed" >&2\nexit 1\n',
      { mode: 0o755 },
    );
    repo.write("a.txt", "hello\n");
    const head = repo.git("rev-parse", "HEAD");
    const result = await run(
      ["git", "commit", "--json", "-m", "feat: refused", "--", "a.txt"],
      repo.cwd,
    );
    expect(result.code).toBe(1);
    expect(result.json().error).toContain("pre-commit: lint failed");
    expect(repo.git("rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(path.join(repo.cwd, "a.txt"), "utf8")).toBe("hello\n");
    expect(repo.git("show", ":a.txt")).toBe("hello");
    expect(indexState(repo.cwd)).toEqual({ staged: ["a.txt"], unstaged: [] });
    expect(rows(repo.cwd, "commit.recorded")).toHaveLength(0);
  },
);

// ---------------------------------------------------------------------------
// identity and grants (forge remote; nothing reaches the network)

const forgeRemote = (repo: RemoteRepo, kind: "github" | "gitlab") => {
  repo.git(
    "remote",
    "set-url",
    "--push",
    "origin",
    kind === "github" ? "https://github.com/o/r.git" : "https://gitlab.com/group/project.git",
  );
};

test("git push: given vcs.account=alice but glab reports another user, then blocked with the glab auth unblock and nothing pushed", async () => {
  const repo = setup();
  await feature(repo);
  forgeRemote(repo, "gitlab");
  workspace(repo, { vcs: { provider: "gitlab", account: "alice" } });
  const runner = replayRunner({
    "GET user": JSON.stringify({ id: 9, username: "other" }),
    "GET projects/group%2Fproject": fixture("gitlab/project.json"),
  });
  forgeDeps.runner = runner;
  const result = await run(["git", "push", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.json()).toMatchObject({ ok: false, code: "blocked" });
  expect(result.json().error).toContain("identity_mismatch");
  expect(result.json().error).toContain("other");
  // glab keeps one login per host: the fix is a workspace token, never a global switch.
  expect(result.json().unblock).toContain("vcs.tokenFile");
  expect(result.json().unblock).not.toContain("glab auth login");
  expect(repo.remoteTip("feature/a")).toBeNull();
  expect(rows(repo.cwd, "push.verified")).toHaveLength(0);
});

test.skipIf(process.platform === "win32")(
  "git push: a rejected workspace token blocks the push, and the token is never printed",
  async () => {
    const repo = setup();
    await feature(repo);
    sshForgeRemote(repo, "git@github.com:o/r.git");
    const token = "ghp_S3cretS3cretS3cretS3cretS3cret0000";
    const tokenFile = path.join(repo.root, "token");
    writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
    workspace(repo, { vcs: { provider: "github", account: "octo", tokenFile } });
    const runner = replayRunner({
      "GET user": replyError(`gh: Bad credentials for token ${token} (HTTP 401)`),
    });
    forgeDeps.runner = runner;
    const { json, human } = await withHome(configHome.home, async () => ({
      json: await run(["git", "push", "--json"], repo.cwd),
      human: await run(["git", "push"], repo.cwd),
    }));
    expect(json.code).toBe(5);
    expect(json.json().error).toBe("gh is not authenticated for github.com");
    expect(runner.calls.every((call) => call.token === token)).toBe(true);
    for (const output of [json.stdout, json.stderr, human.stdout, human.stderr])
      expect(output).not.toContain(token);
    expect(repo.remoteTip("feature/a")).toBeNull();
  },
);

test.skipIf(process.platform === "win32")(
  "git push: given gh has no login for the workspace account, then the push is blocked (git could push as the active account)",
  async () => {
    const repo = setup();
    await feature(repo);
    sshForgeRemote(repo, "git@github.com:o/r.git");
    workspace(repo, { vcs: { provider: "github", account: "octo" } });
    const bin = fakeGh(repo, 'echo "no oauth token found for github.com account octo" >&2\nexit 1');
    const result = await withHome(configHome.home, () =>
      run(["git", "push", "--json"], repo.cwd, { ...SESSION, PATH: bin }),
    );
    expect(result.code).toBe(3);
    expect(result.json().error).toBe(
      "identity_unavailable: gh has no login for octo on github.com (workspace w)",
    );
    expect(result.json().unblock).toStartWith("gh auth login --hostname github.com");
    expect(repo.remoteTip("feature/a")).toBeNull();
    expect(rows(repo.cwd, "push.verified")).toHaveLength(0);
  },
);

test("git push: an explicit push=false grant and a grant without an account are both blocked", async () => {
  const repo = setup();
  await feature(repo);
  workspace(repo, { vcs: { provider: "github" }, autonomy: { push: false } });
  const denied = await run(["git", "push", "--json"], repo.cwd);
  expect(denied.code).toBe(3);
  expect(denied.json()).toMatchObject({ code: "blocked", data: { reason: "grant_required" } });
  expect(denied.json().error).toBe('grant_required: push is not granted for workspace "w"');
  expect(repo.remoteTip("feature/a")).toBeNull();

  forgeRemote(repo, "github");
  workspace(repo, { vcs: { provider: "github" }, autonomy: { push: true } });
  forgeDeps.runner = replayRunner({
    "GET repos/o/r": fixture("github/repo.json"),
    "GET user": fixture("github/user.json"),
  });
  const accountless = await run(["git", "push", "--json"], repo.cwd);
  expect(accountless.code).toBe(3);
  expect(accountless.json()).toMatchObject({ data: { reason: "account_required" } });
});

test("git: usage errors exit 2 with the subcommand usage", async () => {
  const repo = setup();
  expect((await run(["git"], repo.cwd)).code).toBe(2);
  expect((await run(["git", "rewind"], repo.cwd)).code).toBe(2);
  expect((await run(["git", "branch"], repo.cwd)).code).toBe(2);
  expect((await run(["git", "push", "origin"], repo.cwd)).code).toBe(2);
  const help = await run(["help", "git"], repo.cwd);
  expect(help.stdout).toContain("usage: workit git branch <name>");
  expect(help.stdout).not.toContain("coming in");
  expect(readFileSync(path.join(configDir, "config.json"), "utf8")).toContain("github-flow");
});

// ---------------------------------------------------------------------------
// push identity is best effort (B1): git decides the transport, so only a
// forge that names another account blocks. Fake ssh transports keep every
// push offline while the push URL is a real forge address.

const fakeGh = (repo: RemoteRepo, body: string): string => {
  const bin = path.join(repo.root, "fake-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "gh"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return bin;
};

const lastPush = (cwd: string) => rows(cwd, "push.verified").at(-1);

test.skipIf(process.platform === "win32")(
  "git push: given gh hangs, then it still pushes within the 5s identity budget, warns why the check was skipped, and records it",
  async () => {
    const repo = setup();
    const sha = await feature(repo);
    sshForgeRemote(repo, "git@github.com:o/r.git");
    workspace(repo, { vcs: { provider: "github", account: "octo" } });
    const bin = fakeGh(
      repo,
      `exec ${spawnSync("sh", ["-c", "command -v sleep"], { encoding: "utf8" }).stdout.trim()} 30`,
    );
    const started = Date.now();
    const result = await withHome(configHome.home, () =>
      run(["git", "push"], repo.cwd, { ...SESSION, PATH: bin }),
    );
    const elapsed = Date.now() - started;
    expect(result.code).toBe(0);
    expect(repo.remoteTip("feature/a")).toBe(sha);
    expect(elapsed).toBeLessThan(10_000);
    expect(result.stderr).toContain(
      "warning: identity check skipped: gh auth token timed out after",
    );
    expect(result.stdout).not.toContain("warning:");
    expect(lastPush(repo.cwd)).toMatchObject({
      head: sha,
      identity: {
        status: "skipped",
        forge: "github",
        account: "octo",
        login: null,
        reason: expect.stringContaining("gh auth token timed out"),
      },
    });
  },
);

test.skipIf(process.platform === "win32")(
  "git push: given gh fails with a network error or is not installed, then it pushes with a warning naming the cause",
  async () => {
    const repo = setup();
    await feature(repo);
    sshForgeRemote(repo, "git@github.com:o/r.git");
    workspace(repo, { vcs: { provider: "github", account: "octo" } });
    const bin = fakeGh(
      repo,
      'if [ "$1" = auth ]; then echo gho_octo; exit 0; fi\necho "error connecting to api.github.com" >&2\nexit 1',
    );
    const failing = await withHome(configHome.home, () =>
      run(["git", "push", "--json"], repo.cwd, { ...SESSION, PATH: bin }),
    );
    expect(failing.code).toBe(0);
    expect(failing.json().data.identity).toMatchObject({ status: "skipped" });
    expect(failing.json().warnings).toHaveLength(1);
    expect(failing.json().warnings[0]).toStartWith(
      "identity check skipped: gh api user failed (network)",
    );
    expect(failing.stderr).toContain(
      "warning: identity check skipped: gh api user failed (network)",
    );
    expect(failing.json().data.identity.reason).toContain(
      "(network): error connecting to api.github.com",
    );

    const sha = await feature(repo, "b.txt");
    const empty = path.join(repo.root, "empty-bin");
    mkdirSync(empty);
    const missing = await withHome(configHome.home, () =>
      run(["git", "push", "--json"], repo.cwd, { ...SESSION, PATH: empty }),
    );
    expect(missing.code).toBe(0);
    expect(missing.json().data.identity).toMatchObject({
      status: "skipped",
      reason: "gh is not installed",
    });
    expect(repo.remoteTip("feature/a")).toBe(sha);
    expect(lastPush(repo.cwd)?.identity).toMatchObject({ reason: "gh is not installed" });
  },
);

test.skipIf(process.platform === "win32")(
  "git push: the token lookup and /user share one 5s budget (a slow token leaves /user only the rest)",
  async () => {
    const repo = setup();
    await feature(repo);
    sshForgeRemote(repo, "git@github.com:o/r.git");
    workspace(repo, { vcs: { provider: "github", account: "octo" } });
    let clock = 0;
    const offered: number[] = [];
    forgeDeps.now = () => clock;
    forgeDeps.runner = (_bin, args, options) => {
      offered.push(options.timeoutMs);
      if (args[0] === "auth") {
        clock += 3_000;
        return { status: 0, stdout: "gho_octo\n", stderr: "", timedOut: false, missing: false };
      }
      clock += options.timeoutMs; // /user hangs until killed
      return { status: null, stdout: "", stderr: "", timedOut: true, missing: false };
    };
    const result = await withHome(configHome.home, () => run(["git", "push", "--json"], repo.cwd));
    expect(result.code).toBe(0);
    expect(offered).toEqual([5_000, 2_000]);
    expect(clock).toBe(5_000);
    expect(result.json().data.identity.reason).toBe("gh api user timed out after 2000 ms");
  },
);

test.skipIf(process.platform === "win32")(
  "git push: given gh answers with another account, then it is still refused and nothing is pushed",
  async () => {
    const repo = setup();
    await feature(repo);
    sshForgeRemote(repo, "git@github.com:o/r.git");
    workspace(repo, { vcs: { provider: "github", account: "octo" } });
    forgeDeps.runner = replayRunner({
      "CLI auth token --hostname github.com --user octo": "gho_octo",
      "GET user": JSON.stringify({ login: "personal-me" }),
    });
    const result = await withHome(configHome.home, () => run(["git", "push", "--json"], repo.cwd));
    expect(result.code).toBe(3);
    expect(result.json().error).toStartWith(
      "identity_mismatch: the gh login is personal-me but workspace w expects octo",
    );
    expect(repo.remoteTip("feature/a")).toBeNull();
    expect(rows(repo.cwd, "push.verified")).toHaveLength(0);
  },
);

test.skipIf(process.platform === "win32")(
  "git push: given a linked worktree outside every workspace glob, then it uses the main checkout's workspace account (B2)",
  async () => {
    const repo = setup();
    sshForgeRemote(repo, "git@github.com:o/r.git");
    workspace(repo, { vcs: { provider: "github", account: "octo" } });
    const outside = mkdtempSync(path.join(os.tmpdir(), "wk-outside-wt-"));
    try {
      const wt = path.join(outside, "wt");
      repo.git("worktree", "add", "-q", wt, "-b", "feature/wt");
      writeFileSync(path.join(wt, "w.txt"), "w\n");
      spawnSync("git", ["add", "w.txt"], { cwd: wt });
      spawnSync("git", ["commit", "-qm", "feat: w"], { cwd: wt });
      const runner = replayRunner({
        "CLI auth token --hostname github.com --user octo": "gho_octo_token",
        "GET user": fixture("github/user.json"),
      });
      forgeDeps.runner = runner;
      const result = await withHome(configHome.home, () => run(["git", "push", "--json"], wt));
      expect(result.code).toBe(0);
      expect(result.json().data.identity).toEqual({
        status: "verified",
        forge: "github",
        account: "octo",
        login: "octo",
      });
      expect(runner.calls.find((call) => call.endpoint === "user")?.token).toBe("gho_octo_token");
      expect(repo.remoteTip("feature/wt")).toBe(repo.git("rev-parse", "feature/wt"));
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "git push: given a remote that is neither GitHub nor GitLab, then it pushes with git only and the forge verbs say so (M9)",
  async () => {
    const repo = setup();
    const sha = await feature(repo);
    sshForgeRemote(repo, "git@bitbucket.org:o/bb.git");
    const runner = replayRunner({});
    forgeDeps.runner = runner;
    const pushed = await withHome(configHome.home, () => run(["git", "push", "--json"], repo.cwd));
    expect(pushed.code).toBe(0);
    expect(pushed.json().data.identity).toMatchObject({ status: "skipped", forge: null });
    expect(pushed.json().data.identity.reason).toStartWith(
      "unsupported_forge: ssh host bitbucket.org is not a GitHub/GitLab host or an alias workit can resolve; account checks skipped",
    );
    expect(repo.remoteTip("feature/a")).toBe(sha);
    expect(runner.calls).toEqual([]);
    const status = await withHome(configHome.home, () => run(["pr", "status", "--json"], repo.cwd));
    expect(status.code).toBe(5);
    expect(status.json().error).toStartWith("unsupported_forge:");
    // Mapping bitbucket.org to github.com would break git: the fix is conditional.
    expect(status.json().unblock).not.toMatch(/^map the alias/u);
    expect(status.json().unblock).toContain("other forges (Bitbucket, Gitea…) have no PR/CI verbs");
  },
);

test.skipIf(process.platform === "win32")(
  "git push: given a GitHub repo under a GitLab workspace, then push works with a note and PR verbs give a fix workit can apply (M11)",
  async () => {
    const repo = setup();
    const sha = await feature(repo);
    sshForgeRemote(repo, "git@github.com:o/r.git");
    workspace(repo, { vcs: { provider: "gitlab", account: "alice" } });
    const runner = replayRunner({});
    forgeDeps.runner = runner;
    const pushed = await withHome(configHome.home, () => run(["git", "push", "--json"], repo.cwd));
    expect(pushed.code).toBe(0);
    expect(pushed.json().data.identity.reason).toStartWith("forge_mismatch:");
    expect(repo.remoteTip("feature/a")).toBe(sha);
    expect(runner.calls).toEqual([]);
    const status = await withHome(configHome.home, () => run(["pr", "status", "--json"], repo.cwd));
    expect(status.code).toBe(3);
    expect(status.json().error).toStartWith("forge_mismatch:");
    expect(status.json().unblock).toContain('"vcs": {"provider": "github"}');
    expect(status.json().unblock).not.toContain("workit-github-override");
  },
);

test("config problems are clean blocked envelopes, never an uncaught failure (M12)", async () => {
  const repo = setup();
  const root = repo.root.replaceAll("\\", "/");
  writeFileSync(
    path.join(configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        { name: "a", glob: `${root}/**` },
        { name: "b", glob: `${root}/*` },
      ],
    }),
  );
  const branch = await run(["git", "branch", "feature/y", "--json"], repo.cwd);
  expect(branch.code).toBe(3);
  expect(branch.json()).toMatchObject({ ok: false, code: "blocked" });
  expect(branch.json().error).toContain("ambiguous workspace");
  expect(branch.json().unblock).toContain("workspaces.json");
  expect(repo.git("branch", "--show-current")).toBe("main");

  workspace(repo, { vcs: { account: "octo" } });
  repo.git("switch", "-q", "-c", "feature/z");
  const create = await run(["pr", "create", "--title", "feat: z", "--json"], repo.cwd);
  expect(create.code).toBe(3);
  expect(create.json()).toMatchObject({ ok: false, code: "blocked" });
  expect(create.json().error).toContain("vcs");
});
