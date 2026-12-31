import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  cleanupAfterMerge,
  managedWorktreeRoot,
  sweepWorktrees,
} from "@/packages/workit-core/src/core/cleanup";
import {
  LIVE_SESSION_TTL_MS,
  checkoutKey,
  liveProbe,
} from "@/packages/workit-core/src/core/live-session";
import { bootId, leaseDir, processStart } from "@/packages/workit-core/src/core/resources";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import { removeDir } from "@/test/shared/helpers/remove-dir";

// #835: build output (`bin/`, `target/`) and an older runtime's exact
// `.workit/` markers no longer keep a merged worktree; a worktree a live
// heavy-lease holder or another live session is in is never swept; a clean
// detached Workit worktree on a trunk commit is.

setDefaultTimeout(spawnHeavyTimeout());

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const actor = { host: "cli", session: "s-1", agentId: null };

const commit = (cwd: string, file: string, text: string) => {
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", `change ${file}`);
};

/** <root>/proj on main ignoring bin/ and target/; a merged worktree at <root>/proj-wt/m. */
const setup = () => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-gclo-")));
  roots.push(root);
  const main = path.join(root, "proj");
  execFileSync("git", ["init", "-q", "-b", "main", main]);
  git(main, "config", "user.email", "t@t");
  git(main, "config", "user.name", "t");
  git(main, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(main, ".gitignore"), "bin/\ntarget/\n");
  commit(main, "a.txt", "a\n");
  const env = {
    ...process.env,
    XDG_CACHE_HOME: path.join(root, "cache"),
    WORKIT_STATE_DIR: path.join(root, "state"),
  };
  const merged = path.join(root, "proj-wt", "m");
  mkdirSync(path.dirname(merged), { recursive: true });
  git(main, "worktree", "add", "-q", "-b", "feature/m", merged, "main");
  commit(merged, "m.txt", "m\n");
  git(main, "merge", "-q", "--ff-only", "feature/m");
  return { root, main, env, merged };
};

const put = (dir: string, files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  }
};

/** The 3.x workspace marker an older runtime left, pointing at the shared store. */
const WORKSPACE_MARKER = JSON.stringify({
  schemaVersion: 3,
  id: "w-1",
  runtime: { createdWith: "7.7.0" },
  store: { format: "workit-store", version: 1 },
  critical: ["store"],
});
const MOVED_MARKER = JSON.stringify({ format: "workit-store", version: 1, createdWith: "7.7.0" });

/** What a Claude Code session writes into a plugin's checkout by itself. */
const HOST_TYPES = {
  "packages/p/.claude-plugin/types/.gitignore": "*\n",
  "packages/p/.claude-plugin/types/tsconfig.json": "{}\n",
  "packages/p/.claude-plugin/types/claude-code/index.d.ts": "export {};\n",
  "packages/p/.claude-plugin/types/claude-code-mcp/index.d.ts": "export {};\n",
  "packages/p/.claude-plugin/types/claude-code-tools/index.d.ts": "export {};\n",
};

const LEFTOVERS = [
  { name: "an ignored bin/", files: { "bin/tool": "built\n" }, kept: null },
  { name: "an ignored target/", files: { "target/debug/x": "built\n" }, kept: null },
  {
    name: "an ignored .workit/ of exact markers (generated .gitignore of *)",
    files: {
      ".workit/.gitignore": "*\n",
      ".workit/workspace.json": WORKSPACE_MARKER,
      ".workit/store.moved.json": MOVED_MARKER,
    },
    kept: null,
  },
  {
    name: "an untracked .workit/ holding only the workspace marker",
    files: { ".workit/workspace.json": WORKSPACE_MARKER },
    kept: null,
  },
  {
    name: "an ignored .workit/ holding a marker and a notes file",
    files: {
      ".workit/.gitignore": "*\n",
      ".workit/workspace.json": WORKSPACE_MARKER,
      ".workit/notes.md": "mine\n",
    },
    kept: "ignored files that are not regenerable",
  },
  {
    name: "an untracked .workit/workspace.json with an extra field",
    files: { ".workit/workspace.json": JSON.stringify({ ...JSON.parse(WORKSPACE_MARKER), x: 1 }) },
    kept: "1 uncommitted change (.workit/workspace.json)",
  },
  {
    name: "the types Claude Code writes beside a plugin manifest",
    files: HOST_TYPES,
    kept: null,
  },
  {
    name: "those types and a file of the user's beside them",
    files: { ...HOST_TYPES, "packages/p/.claude-plugin/types/notes.md": "mine\n" },
    kept: "ignored files that are not regenerable",
  },
  {
    name: "those types and a file of the user's in one of their folders",
    files: { ...HOST_TYPES, "packages/p/.claude-plugin/types/claude-code/notes.md": "mine\n" },
    kept: "ignored files that are not regenerable",
  },
  {
    name: "an ignored types/ folder that is not beside a plugin manifest",
    files: { "types/.gitignore": "*\n", "types/claude-code/index.d.ts": "mine\n" },
    kept: "ignored files that are not regenerable",
  },
] as const;

for (const item of LEFTOVERS)
  test(`Given a merged worktree whose leftovers are ${item.name}, When gc --worktrees --apply runs, Then it is ${item.kept ? "kept" : "removed"}`, () => {
    const env = setup();
    put(env.merged, item.files);
    const applied = sweepWorktrees(env.main, { apply: true, actor, env: env.env });
    if (item.kept) {
      expect(applied.removed).toEqual([]);
      expect(applied.kept).toEqual([
        expect.objectContaining({
          branch: "feature/m",
          reason: expect.stringContaining(item.kept),
        }),
      ]);
      expect(existsSync(env.merged)).toBe(true);
    } else {
      expect(applied.removed).toHaveLength(1);
      expect(applied.deletedBranches).toEqual(["feature/m"]);
      expect(existsSync(env.merged)).toBe(false);
    }
  });

test("after a merge, a worktree whose only leftover is an untracked old .workit/ marker goes with its branch", async () => {
  const env = setup();
  const dir = path.join(managedWorktreeRoot(env.env), "proj", "slice");
  mkdirSync(path.dirname(dir), { recursive: true });
  git(env.main, "worktree", "add", "-q", "-b", "feature/x", dir, "main");
  commit(dir, "x.txt", "x\n");
  put(dir, { ".workit/workspace.json": WORKSPACE_MARKER, "bin/out": "built\n" });
  const out = await cleanupAfterMerge(env.main, "feature/x", git(dir, "rev-parse", "HEAD"), {
    actor,
    trigger: "pr merge",
    env: env.env,
  });
  expect(out).toMatchObject({ branchDeleted: true, dirty: null, notes: [] });
  expect(existsSync(dir)).toBe(false);
});

/** A heavy-lease slot held by this test process, its cwd inside `dir`. */
const holdLease = (env: NodeJS.ProcessEnv, dir: string) => {
  const leases = leaseDir(env);
  mkdirSync(leases, { recursive: true });
  writeFileSync(
    path.join(leases, "slot-0.json"),
    JSON.stringify({
      id: "lease-1",
      pid: process.pid,
      processStart: processStart(process.pid),
      bootId: bootId(),
      check: "test",
      cwd: path.join(dir, "packages"),
      session: "other",
      startedAt: new Date().toISOString(),
      scope: null,
    }),
  );
};

/** Another session's live-session marker for checkout `dir`, its heartbeat `ageMs` old. */
const liveMarker = (
  env: NodeJS.ProcessEnv,
  dir: string,
  ageMs: number,
  pid: number = process.pid,
  pidStart: string | null = liveProbe.start(process.pid),
) => {
  const file = path.join(
    env.WORKIT_STATE_DIR as string,
    "live-sessions",
    `${createHash("sha256").update(checkoutKey(dir)).digest("hex").slice(0, 32)}.json`,
  );
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      session: "other-session",
      leads: ["other-session"],
      host: "claude_code",
      pid,
      pidStart,
      machine: os.hostname(),
      checkout: dir,
      heartbeatAt: new Date(Date.now() - ageMs).toISOString(),
    }),
  );
  return file;
};

test("Given a merged worktree with a live heavy-lease holder inside it, Then gc --worktrees --apply keeps it with that reason", () => {
  const env = setup();
  holdLease(env.env, env.merged);
  const applied = sweepWorktrees(env.main, { apply: true, actor, env: env.env });
  expect(applied.removed).toEqual([]);
  expect(applied.kept).toEqual([
    expect.objectContaining({
      branch: "feature/m",
      reason: `a heavy lease holder runs in it (test, pid ${process.pid})`,
    }),
  ]);
  expect(existsSync(env.merged)).toBe(true);
});

const HOUR = 60 * 60 * 1000;

test("Given another session's marker whose pid is a live shared server, Then a heartbeat within the TTL keeps the worktree and an older one does not (#1169)", () => {
  const env = setup();
  liveMarker(env.env, env.merged, 60 * 1000);
  const fresh = sweepWorktrees(env.main, { apply: true, actor, env: env.env });
  expect(fresh.removed).toEqual([]);
  expect(fresh.kept).toEqual([expect.objectContaining({ reason: LIVE_REASON })]);
  liveMarker(env.env, env.merged, LIVE_SESSION_TTL_MS + 60 * 1000);
  const stale = sweepWorktrees(env.main, { apply: true, actor, env: env.env });
  expect(stale.removed).toHaveLength(1);
  expect(existsSync(env.merged)).toBe(false);
});

test("Given a marker that cannot be read, Then its last write says whether someone is there", () => {
  const env = setup();
  const file = liveMarker(env.env, env.merged, 0);
  writeFileSync(file, "{ torn");
  const kept = sweepWorktrees(env.main, { apply: true, actor, env: env.env });
  expect(kept.removed).toEqual([]);
  const old = new Date(Date.now() - HOUR);
  utimesSync(file, old, old);
  expect(sweepWorktrees(env.main, { apply: true, actor, env: env.env }).removed).toHaveLength(1);
});

// Windows has no process start time (the hosts.md lease limit): a reused pid
// cannot be told from the recorded process there, so the marker stays live.
test.skipIf(process.platform === "win32")(
  "Given a marker whose pid now belongs to another process (start time differs), Then it is not live and the merged worktree goes (POSIX: Windows reads no process start time)",
  () => {
    const env = setup();
    liveMarker(env.env, env.merged, 0, process.pid, "not-the-recorded-start");
    const applied = sweepWorktrees(env.main, { apply: true, actor, env: env.env });
    expect(applied.removed).toHaveLength(1);
  },
);

const LIVE_REASON = `another live session works in it (other-session, pid ${process.pid})`;

test("Given a process table that reads no start time (as on Windows), Then a fresh marker whose pid is alive keeps the worktree whatever start it recorded", () => {
  const env = setup();
  liveMarker(env.env, env.merged, 0, process.pid, "recorded-elsewhere");
  const start = liveProbe.start;
  liveProbe.start = () => null;
  try {
    const applied = sweepWorktrees(env.main, { apply: true, actor, env: env.env });
    expect(applied.removed).toEqual([]);
    expect(applied.kept).toEqual([expect.objectContaining({ reason: LIVE_REASON })]);
  } finally {
    liveProbe.start = start;
  }
});

for (const session of ["other-session:worker", "other-session-w-slice"])
  test(`Given a fresh marker of the sweeping session's lead (${session}), Then its family does not hold the worktree`, () => {
    const env = setup();
    liveMarker(env.env, env.merged, 0);
    const applied = sweepWorktrees(env.main, {
      apply: true,
      actor: { ...actor, session },
      env: env.env,
    });
    expect(applied.removed).toHaveLength(1);
  });

test("Given the sweeping session's own marker, Then it does not hold the worktree", () => {
  const env = setup();
  liveMarker(env.env, env.merged, 0);
  const applied = sweepWorktrees(env.main, {
    apply: true,
    actor: { ...actor, session: "other-session" },
    env: env.env,
  });
  expect(applied.removed).toHaveLength(1);
});

test("after a merge, a worktree another live session is in is kept with its branch", async () => {
  const env = setup();
  const dir = path.join(managedWorktreeRoot(env.env), "proj", "busy");
  mkdirSync(path.dirname(dir), { recursive: true });
  git(env.main, "worktree", "add", "-q", "-b", "feature/busy", dir, "main");
  commit(dir, "b.txt", "b\n");
  liveMarker(env.env, dir, 0);
  const out = await cleanupAfterMerge(env.main, "feature/busy", git(dir, "rev-parse", "HEAD"), {
    actor,
    trigger: "pr merge",
    env: env.env,
  });
  expect(out).toMatchObject({ branchDeleted: false, worktreeRemoved: null });
  expect(out.notes).toEqual([expect.stringContaining("another live session works in it")]);
  expect(existsSync(dir)).toBe(true);
});

test("Given a clean detached Workit worktree on a trunk commit with no live session, When gc --worktrees --apply runs, Then it stays its first day and is removed after it", () => {
  const env = setup();
  const dir = path.join(managedWorktreeRoot(env.env), "proj", "detached");
  mkdirSync(path.dirname(dir), { recursive: true });
  git(env.main, "worktree", "add", "-q", "--detach", dir, "main");
  // A reviewer's worktree looks like this from its first moment.
  expect(sweepWorktrees(env.main, { apply: false, actor, env: env.env }).kept).toEqual([
    { path: dir, branch: null, reason: "no commits of its own and used in the last 24 hours" },
  ]);
  const admin = git(dir, "rev-parse", "--absolute-git-dir");
  const then = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  for (const file of ["HEAD", path.join("logs", "HEAD")])
    utimesSync(path.join(admin, file), then, then);
  const applied = sweepWorktrees(env.main, { apply: true, actor, env: env.env });
  expect(applied.kept).toEqual([]);
  expect(applied.removable.map((item) => [item.branch, item.reason])).toContainEqual([
    null,
    "merged",
  ]);
  expect(applied.removed).toHaveLength(2);
  expect(existsSync(dir)).toBe(false);
});

test("Given a merged host-isolated worktree (.claude/worktrees/agent-*) in the temp dir, Then gc --worktrees --apply never removes its directory", () => {
  const env = setup();
  const agent = path.join(env.main, ".claude", "worktrees", "agent-z");
  mkdirSync(path.dirname(agent), { recursive: true });
  git(env.main, "worktree", "add", "-q", "-b", "worktree-agent-z", agent, "main");
  commit(agent, "z.txt", "z\n");
  git(env.main, "merge", "-q", "--ff-only", "worktree-agent-z");
  const applied = sweepWorktrees(env.main, { apply: true, actor, env: env.env });
  expect(applied.kept).toContainEqual(
    expect.objectContaining({
      branch: "worktree-agent-z",
      reason: "a host-owned worktree (.claude/worktrees); the host removes it",
    }),
  );
  expect(existsSync(agent)).toBe(true);
});

/** A clean detached managed worktree on main's tip, as `git worktree add --detach` leaves it. */
const detachedOnMain = (env: ReturnType<typeof setup>, name: string) => {
  const dir = path.join(managedWorktreeRoot(env.env), "proj", name);
  mkdirSync(path.dirname(dir), { recursive: true });
  git(env.main, "worktree", "add", "-q", "--detach", dir, "main");
  return dir;
};

test("Given a clean detached Workit worktree paused mid-rebase on a trunk commit, Then gc --worktrees --apply keeps it: a rebase is in progress", () => {
  const env = setup();
  const dir = detachedOnMain(env, "rebasing");
  // `--exec false` stops after replaying the last trunk commit: HEAD stays on the trunk.
  try {
    execFileSync("git", ["rebase", "--exec", "false", "HEAD~1"], { cwd: dir, stdio: "ignore" });
  } catch {
    // the failing exec pauses the rebase
  }
  expect(existsSync(path.join(git(dir, "rev-parse", "--absolute-git-dir"), "rebase-merge"))).toBe(
    true,
  );
  const applied = sweepWorktrees(env.main, { apply: true, actor, env: env.env });
  expect(applied.kept).toContainEqual(
    expect.objectContaining({ branch: null, reason: "a rebase is in progress" }),
  );
  expect(existsSync(dir)).toBe(true);
});

test("Given a clean detached Workit worktree with a bisect started on a trunk commit, Then gc --worktrees --apply keeps it: a bisect is in progress", () => {
  const env = setup();
  const dir = detachedOnMain(env, "bisecting");
  git(dir, "bisect", "start");
  const applied = sweepWorktrees(env.main, { apply: true, actor, env: env.env });
  expect(applied.kept).toContainEqual(
    expect.objectContaining({ branch: null, reason: "a bisect is in progress" }),
  );
  expect(existsSync(dir)).toBe(true);
});

test("after a merge, a worktree with a bisect in progress is kept with its branch", async () => {
  const env = setup();
  const dir = path.join(managedWorktreeRoot(env.env), "proj", "bisect-slice");
  mkdirSync(path.dirname(dir), { recursive: true });
  git(env.main, "worktree", "add", "-q", "-b", "feature/bis", dir, "main");
  commit(dir, "bis.txt", "bis\n");
  git(dir, "bisect", "start");
  const out = await cleanupAfterMerge(env.main, "feature/bis", git(dir, "rev-parse", "HEAD"), {
    actor,
    trigger: "pr merge",
    env: env.env,
  });
  expect(out).toMatchObject({ branchDeleted: false, worktreeRemoved: null });
  expect(out.notes).toEqual([expect.stringContaining("a bisect is in progress")]);
  expect(existsSync(dir)).toBe(true);
});

test("Given a merged release/x and a merged feature/g whose remote branches are gone, When gc --worktrees --apply runs, Then release/x is kept as long-lived and feature/g goes", () => {
  const env = setup();
  const bare = path.join(env.root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  git(env.main, "remote", "add", "origin", bare);
  git(env.main, "branch", "release/x", "main");
  git(env.main, "branch", "feature/g", "main");
  git(env.main, "push", "-q", "-u", "origin", "main", "release/x", "feature/g");
  git(env.main, "push", "-q", "origin", "--delete", "release/x", "feature/g");
  git(env.main, "fetch", "-q", "--prune", "origin");

  const applied = sweepWorktrees(env.main, { apply: true, actor, env: env.env });
  expect(applied.deletedBranches).toContain("feature/g");
  expect(applied.deletedBranches).not.toContain("release/x");
  expect(applied.kept).toContainEqual({
    path: "",
    branch: "release/x",
    reason: "remote branch gone, but a long-lived branch of the branch policy",
  });
  expect(git(env.main, "branch", "--list", "release/x")).not.toBe("");
});

const REGENERABLE_BUILD_CASES: ReadonlyArray<{
  name: string;
  gitignore: string;
  files: Record<string, string>;
  kept: string | null;
}> = [
  {
    name: "ignored .output/, test-results/, playwright-report/ and .wrangler/",
    gitignore: ".output/\ntest-results/\nplaywright-report/\n.wrangler/\n",
    files: {
      ".output/server/index.mjs": "export {};\n",
      "test-results/trace.zip": "zip\n",
      "playwright-report/index.html": "<html/>\n",
      ".wrangler/state/v3/d1/miniflare.sqlite": "cache\n",
    },
    kept: null,
  },
  {
    name: "ignored framework caches (.nuxt, .svelte-kit, .astro, .vite, .parcel-cache, coverage)",
    gitignore: ".nuxt/\n.svelte-kit/\n.astro/\n.vite/\n.parcel-cache/\ncoverage/\n",
    files: {
      ".nuxt/types.d.ts": "export {};\n",
      ".svelte-kit/generated/root.svelte": "<div/>\n",
      ".astro/types.d.ts": "export {};\n",
      "apps/web/.vite/deps/chunk.js": "1\n",
      ".parcel-cache/a": "1\n",
      "coverage/lcov.info": "SF:a\n",
    },
    kept: null,
  },
  {
    name: "ignored supabase/.temp/ and supabase/.branches/ (root and nested)",
    gitignore: "supabase/.temp/\nsupabase/.branches/\napps/web/supabase/.temp/\n",
    files: {
      "supabase/.temp/gotrue-version": "v2\n",
      "supabase/.branches/_current_branch": "main\n",
      "apps/web/supabase/.temp/cli-latest": "v1\n",
    },
    kept: null,
  },
  {
    name: "an ignored .env.local secret file alongside .output/",
    gitignore: ".output/\n.env.local\n",
    files: {
      ".output/server/index.mjs": "export {};\n",
      ".env.local": "API_KEY=secret\n",
    },
    kept: "ignored files that are not regenerable (.env.local)",
  },
  {
    name: "an ignored supabase/.env or stray .temp/ outside supabase/",
    gitignore: "supabase/.env\n.temp/\n",
    files: {
      "supabase/.env": "DB_PASS=secret\n",
      ".temp/custom.db": "data\n",
    },
    kept: "ignored files that are not regenerable",
  },
  {
    name: "an unknown ignored artifact directory",
    gitignore: "local-data/\n",
    files: {
      "local-data/dev.sqlite": "sqlite\n",
    },
    kept: "ignored files that are not regenerable (local-data/)",
  },
];

for (const item of REGENERABLE_BUILD_CASES)
  test(`Given a merged worktree holding ${item.name}, When gc --worktrees --apply runs, Then it is ${item.kept ? "kept" : "removed"}`, () => {
    const env = setup();
    writeFileSync(path.join(env.merged, ".gitignore"), `bin/\ntarget/\n${item.gitignore}`);
    git(env.merged, "add", ".gitignore");
    git(env.merged, "commit", "-q", "-m", "ignore build artifacts");
    git(env.main, "merge", "-q", "--ff-only", "feature/m");
    put(env.merged, item.files);
    const applied = sweepWorktrees(env.main, { apply: true, actor, env: env.env });
    if (item.kept) {
      expect(applied.removed).toEqual([]);
      expect(applied.kept).toContainEqual(
        expect.objectContaining({
          branch: "feature/m",
          reason: expect.stringContaining(item.kept),
        }),
      );
      expect(existsSync(env.merged)).toBe(true);
    } else {
      expect(applied.removed).toHaveLength(1);
      expect(applied.deletedBranches).toEqual(["feature/m"]);
      expect(existsSync(env.merged)).toBe(false);
    }
  });
