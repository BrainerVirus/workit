import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readLedger } from "@/packages/workit-core/src/ledger";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { prCreateDeps } from "@/packages/workit-cli/src/verbs/pr";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  type Call,
  type ForgeRepo,
  type Reply,
} from "@/test/shared/helpers/forge-replay";

// The opt-in changelog gate on `workit pr create`: with the workspace's
// `changelog: update|create`, a user-facing PR whose branch adds no bullet
// under ## [Unreleased] is refused before any PR opens. Default off.

setDefaultTimeout(60_000);

let configHome: ConfigHome;
const original = { ...forgeDeps };
const originalGit = prCreateDeps.git;
beforeAll(() => {
  configHome = useConfigHome("wk-pr-changelog-");
});
afterAll(() => configHome.restore());

const repos: ForgeRepo[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  prCreateDeps.git = originalGit;
  for (const name of ["workspaces.json", "config.json"])
    rmSync(path.join(configHome.configDir, name), { force: true });
  for (const repo of repos.splice(0)) repo.cleanup();
});

const run = async (argv: string[], cwd: string) => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "author-1" },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await main(argv, io);
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

const ROUTES: Record<string, Reply> = {
  "GET user": fixture("github/user.json"),
  "GET repos/o/r": fixture("github/repo.json"),
  "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
  "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
  "graphql find": fixture("github/find-none.json"),
  "POST repos/o/r/pulls": (call) =>
    JSON.stringify({
      number: 12,
      html_url: "https://github.com/o/r/pull/12",
      state: "open",
      head: { ref: call.vars.head, sha: "{{HEAD}}" },
    }),
};

/** A pushed feature/x checkout under workspace `w` with `entry`'s settings. */
const setup = (entry: Record<string, unknown> = {}) => {
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const repo = makeForgeRepo("github");
  repos.push(repo);
  writeFileSync(
    path.join(configHome.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [{ name: "w", glob: `${repo.root.replaceAll("\\", "/")}/**`, ...entry }],
    }),
  );
  const runner = replayRunner(ROUTES, repo.subs);
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });
  return { repo, runner };
};

/** Commit the changelog `file` with `text` on feature/x and push it. */
const commitChangelog = (repo: ForgeRepo, text: string, file = "CHANGELOG.md") => {
  mkdirSync(path.dirname(path.join(repo.cwd, file)), { recursive: true });
  writeFileSync(path.join(repo.cwd, file), text);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "docs(changelog): entry");
  repo.git("push", "-q", path.join(repo.root, "remote.git"), "feature/x");
  repo.subs["{{HEAD}}"] = repo.git("rev-parse", "HEAD");
};

const opened = (calls: readonly Call[]) =>
  calls.filter((call) => call.method === "POST" && call.endpoint.endsWith("pulls"));

const create = (repo: ForgeRepo, ...extra: string[]) =>
  run(
    ["pr", "create", "--base", "main", "--title", "feat: x", "--body", "Why: y", ...extra],
    repo.cwd,
  );

test("Given a workspace with no changelog setting, When pr create runs on a branch with no entry, Then the PR opens as before", async () => {
  const { repo, runner } = setup();
  const result = await create(repo, "--json");
  expect(result.code).toBe(0);
  expect(opened(runner.calls)).toHaveLength(1);
  expect(result.json().data.changelog).toBeUndefined();
});

test("Given changelog create and no CHANGELOG.md, When pr create --title 'feat: x' runs, Then it exits 3 with changelog_required, names workit changelog apply and opens nothing", async () => {
  const { repo, runner } = setup({ changelog: "create" });
  const human = await create(repo);
  expect(human.code).toBe(3);
  expect(human.stderr).toContain("workit: changelog_required: ");
  expect(human.stderr).toContain(
    `  unblock: Retry as: workit pr create --base main --title 'feat: x' --body 'Why: y' --changelog 'Added: <what users can now do>'`,
  );
  const json = await create(repo, "--json");
  expect(json.code).toBe(3);
  expect(json.json().data.reason).toBe("changelog_required");
  expect(opened(runner.calls)).toHaveLength(0);
});

test("Given changelog update and no CHANGELOG.md, When pr create runs, Then it opens the PR and says there is nothing to update", async () => {
  const { repo, runner } = setup({ changelog: "update" });
  const result = await create(repo);
  expect(result.code).toBe(0);
  expect(opened(runner.calls)).toHaveLength(1);
  expect(result.stdout).toContain(
    "changelog: update is on but this repo has no CHANGELOG.md; nothing to update\n",
  );
});

test("Given changelog create and a branch that adds an Unreleased bullet, When pr create runs, Then it opens the PR", async () => {
  const { repo, runner } = setup({ changelog: "create" });
  commitChangelog(repo, "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- You can now x\n");
  const result = await create(repo);
  expect(result.code).toBe(0);
  expect(opened(runner.calls)).toHaveLength(1);
  expect(result.stdout).toContain("changelog: 1 new Unreleased entry in CHANGELOG.md\n");
});

test("Given the gate is on, When the PR title is a non-user-facing type, Then it opens without an entry", async () => {
  const { repo, runner } = setup({ changelog: "create" });
  const result = await run(
    ["pr", "create", "--base", "main", "--title", "chore: bump deps", "--body", "b"],
    repo.cwd,
  );
  expect(result.code).toBe(0);
  expect(opened(runner.calls)).toHaveLength(1);
  expect(result.stdout).toContain("changelog: no entry needed (chore is not user-facing)\n");
});

test("Given the gate is on, When --no-changelog has a reason, Then the PR opens and its body records the reason", async () => {
  const { repo, runner } = setup({ changelog: "create" });
  const result = await create(repo, "--no-changelog", "internal flag, no user sees it");
  expect(result.code).toBe(0);
  const posted = opened(runner.calls);
  expect(posted).toHaveLength(1);
  expect(posted[0].vars.body).toBe(
    "Why: y\n\nChangelog: no entry (--no-changelog): internal flag, no user sees it",
  );
});

test("Given the gate is on, When --no-changelog has an empty reason, Then it is a usage error and opens nothing", async () => {
  const { repo, runner } = setup({ changelog: "create" });
  for (const reason of ["", "   "]) {
    const result = await create(repo, "--no-changelog", reason);
    expect(result.code, JSON.stringify(reason)).toBe(2);
  }
  expect(opened(runner.calls)).toHaveLength(0);
});

test("Given changelogPath docs/CHANGELOG.md, When the branch adds an entry there, Then the PR opens; without the setting, the refusal names the file and the command to point at it", async () => {
  const entry = "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- You can now x\n";
  const pointed = setup({ changelog: "create", changelogPath: "docs/CHANGELOG.md" });
  commitChangelog(pointed.repo, entry, "docs/CHANGELOG.md");
  const passed = await create(pointed.repo);
  expect(passed.code).toBe(0);
  expect(passed.stdout).toContain("changelog: 1 new Unreleased entry in docs/CHANGELOG.md\n");

  const unset = setup({ changelog: "create" });
  commitChangelog(unset.repo, "# Changelog\n\n## [Unreleased]\n", "docs/CHANGELOG.md");
  const refused = await create(unset.repo);
  expect(refused.code).toBe(3);
  expect(opened(unset.runner.calls)).toHaveLength(0);
  expect(refused.stderr).toContain("this repo has docs/CHANGELOG.md");
  expect(refused.stderr).toContain("workit workspace set w changelogPath=docs/CHANGELOG.md");
});

test("Given the gate is on and a PR base that neither the remote nor the checkout has, When pr create runs, Then it blocks with changelog_base_unknown and a fetch fix, and opens nothing", async () => {
  const { repo, runner } = setup({ changelog: "update" });
  commitChangelog(repo, "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- You can now x\n");
  const result = await run(
    ["pr", "create", "--base", "release/9", "--title", "feat: x", "--body", "Why: y", "--json"],
    repo.cwd,
  );
  expect(result.code).toBe(3);
  expect(opened(runner.calls)).toHaveLength(0);
  const body = result.json();
  expect(body.data.reason).toBe("changelog_base_unknown");
  expect(body.unblock).toStartWith("git fetch ");
  expect(body.unblock).toContain(" release/9");
  expect(body.unblock).not.toContain("--no-changelog");
});

/** Commit each of `files` on feature/x and push it. */
const commitFiles = (repo: ForgeRepo, files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo.cwd, file)), { recursive: true });
    writeFileSync(path.join(repo.cwd, file), text);
  }
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "feat: packages");
  repo.git("push", "-q", path.join(repo.root, "remote.git"), "feature/x");
  repo.subs["{{HEAD}}"] = repo.git("rev-parse", "HEAD");
};

const ENTRY = "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- You can now x\n";
const INDEX = "# Changelog\n\nSee each package's CHANGELOG.md.\n";
const PER_PACKAGE = {
  changelog: "update",
  docs: "when-user-facing",
  changelogPath: ["projects/*/CHANGELOG.md"],
};

/** The pr.check rows recorded for feature/x, as check -> status. */
const checkRows = (repo: ForgeRepo) => {
  const ledger = readLedger(repo.cwd);
  if (!ledger.ok) throw new Error(ledger.error);
  return ledger.value.rows
    .filter((row) => row.type === "pr.check" && row.branch === "feature/x")
    .map((row) => [row.check, row.status]);
};

test("Given changelogPath projects/*/CHANGELOG.md and a root index without Unreleased, When the branch adds an entry to projects/a, Then pr create opens the PR and names projects/a/CHANGELOG.md", async () => {
  const { repo, runner } = setup(PER_PACKAGE);
  commitFiles(repo, {
    "CHANGELOG.md": INDEX,
    "projects/a/index.ts": "export {};\n",
    "projects/a/CHANGELOG.md": ENTRY,
  });
  const result = await create(repo);
  expect(result.code).toBe(0);
  expect(opened(runner.calls)).toHaveLength(1);
  expect(result.stdout).toContain("changelog: 1 new Unreleased entry in projects/a/CHANGELOG.md\n");
});

test("Given per-package changelogs, When the diff touches projects/a and projects/b but only projects/a gains an entry, Then pr create blocks and names projects/b/CHANGELOG.md", async () => {
  const { repo, runner } = setup(PER_PACKAGE);
  commitFiles(repo, {
    "projects/a/CHANGELOG.md": ENTRY,
    "projects/b/CHANGELOG.md": INDEX,
    "projects/b/index.ts": "export {};\n",
  });
  const result = await create(repo);
  expect(result.code).toBe(3);
  expect(opened(runner.calls)).toHaveLength(0);
  expect(result.stderr).toContain(
    "adds no entry under ## [Unreleased] in projects/b/CHANGELOG.md (each changelog of a package the diff touches needs its own entry)",
  );
  expect(result.stderr).toContain("--path projects/b/CHANGELOG.md");
  expect(result.stdout).toContain(
    "changelog: blocked: no new Unreleased entry in projects/b/CHANGELOG.md",
  );
});

test("Given docs when-user-facing, When pr create passes, skips, is bypassed or blocks, Then each run records one changelog and one docs check and prints one line for each", async () => {
  const runs: Array<{ argv: string[]; code: number; changelog: string; docs: string }> = [
    { argv: [], code: 3, changelog: "missing", docs: "unconfirmed" },
    { argv: ["--no-changelog", "internal"], code: 0, changelog: "skipped", docs: "unconfirmed" },
  ];
  for (const { argv, code, changelog, docs } of runs) {
    const { repo } = setup({ changelog: "create", docs: "when-user-facing" });
    const result = await create(repo, ...argv);
    expect(result.code, argv.join(" ")).toBe(code);
    expect(checkRows(repo)).toEqual([
      ["changelog", changelog],
      ["docs", docs],
    ]);
    const lines = result.stdout.split("\n");
    expect(lines.filter((line) => line.startsWith("changelog: "))).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith("docs: "))).toHaveLength(1);
  }

  const passed = setup({ changelog: "update", docs: "when-user-facing" });
  commitFiles(passed.repo, { "CHANGELOG.md": ENTRY, "README.md": "# r\n" });
  const pass = await create(passed.repo);
  expect(pass.code).toBe(0);
  expect(checkRows(passed.repo)).toEqual([
    ["changelog", "has-entry"],
    ["docs", "updated"],
  ]);
  expect(pass.stdout).toContain("docs: updated README.md\n");

  const skipped = setup({ changelog: "create", docs: "when-user-facing" });
  const chore = await run(
    ["pr", "create", "--base", "main", "--title", "chore: x", "--body", "b", "--json"],
    skipped.repo.cwd,
  );
  expect(chore.code).toBe(0);
  expect(chore.json().data.docs).toEqual({ status: "not-user-facing", type: "chore" });
  expect(checkRows(skipped.repo)).toEqual([
    ["changelog", "not-user-facing"],
    ["docs", "not-user-facing"],
  ]);
});

test("Given docs when-user-facing and no doc in the diff, When the body has a Docs line, Then the docs check reads it as reported", async () => {
  const { repo } = setup({ docs: "when-user-facing" });
  const result = await run(
    [
      "pr",
      "create",
      "--base",
      "main",
      "--title",
      "feat: x",
      "--body",
      "Why: y\n\nDocs: checked README.md; nothing the diff made false.",
    ],
    repo.cwd,
  );
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("changelog: off (the workspace has no changelog step)\n");
  expect(result.stdout).toContain("docs: no doc changed; the PR body reports the docs pass\n");
});

test("Given neither step is on, When pr create runs, Then it records no check and prints no check line", async () => {
  const { repo } = setup();
  const result = await create(repo);
  expect(result.code).toBe(0);
  expect(checkRows(repo)).toEqual([]);
  expect(result.stdout).not.toContain("docs: ");
});

test("Given changelog create and no entry, When pr create --changelog 'Fixed: x' runs, Then the entry is committed with a Conventional subject, pushed and the PR opened in that one call", async () => {
  const { repo, runner } = setup({ changelog: "create" });
  const pushes: string[] = [];
  // The forge push URL is fake: push the branch to the bare remote instead, as git would.
  prCreateDeps.git = async (argv, io) => {
    if (argv[0] !== "push") return originalGit(argv, io);
    pushes.push(repo.git("rev-parse", "HEAD"));
    repo.git("push", "-q", path.join(repo.root, "remote.git"), "feature/x");
    return 0;
  };
  repo.git("config", "user.name", "t");
  repo.git("config", "user.email", "t@t");
  repo.git("config", "commit.gpgsign", "false");
  const routes = runner as unknown as { calls: Call[] };
  const head = () => repo.git("rev-parse", "HEAD");
  const result = await create(repo, "--changelog", "Fixed: x no longer crashes");
  expect(result.stderr).not.toContain("changelog_required");
  expect(pushes).toEqual([head()]);
  expect(repo.git("log", "-1", "--format=%s")).toBe("docs(changelog): add the changelog entry");
  expect(repo.git("show", "HEAD:CHANGELOG.md")).toContain("- x no longer crashes");
  expect(result.stdout).toContain('changelog: added "Fixed: x no longer crashes" to CHANGELOG.md');
  expect(opened(routes.calls)).toHaveLength(1);
});

test("Given main's [Unreleased] holds an entry tag v1.0.0 shipped, When pr create --changelog runs, Then the same commit moves it under [1.0.0], adds the new entry and says how many moved", async () => {
  const { repo, runner } = setup({ changelog: "create" });
  prCreateDeps.git = async (argv, io) => {
    if (argv[0] !== "push") return originalGit(argv, io);
    repo.git("push", "-q", path.join(repo.root, "remote.git"), "feature/x");
    return 0;
  };
  for (const [key, value] of [
    ["user.name", "t"],
    ["user.email", "t@t"],
    ["commit.gpgsign", "false"],
    ["tag.gpgsign", "false"],
  ])
    repo.git("config", key, value);
  // The release tagged main without writing back: main still lists the entry as unreleased.
  const remote = path.join(repo.root, "remote.git");
  repo.git("fetch", "-q", remote, "main");
  repo.git("switch", "-q", "-C", "main", "FETCH_HEAD");
  writeFileSync(
    path.join(repo.cwd, "CHANGELOG.md"),
    "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- Shipped in 1.0.0.\n",
  );
  repo.git("add", "CHANGELOG.md");
  repo.git("commit", "-q", "-m", "docs: changelog");
  repo.git("tag", "v1.0.0");
  repo.git("push", "-q", remote, "main");
  repo.git("switch", "-q", "feature/x");
  repo.git("rebase", "-q", "main");
  repo.git("push", "-q", "-f", remote, "feature/x");
  repo.subs["{{BASE}}"] = repo.git("rev-parse", "main");

  const result = await create(repo, "--changelog", "Fixed: x no longer crashes");
  expect(result.stderr).not.toContain("warning");
  expect(repo.git("log", "-1", "--format=%s")).toBe("docs(changelog): add the changelog entry");
  expect(repo.git("show", "HEAD:CHANGELOG.md")).toBe(
    "# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- x no longer crashes\n\n## [1.0.0] - " +
      repo.git("log", "-1", "--format=%cs", "v1.0.0") +
      "\n\n### Added\n\n- Shipped in 1.0.0.",
  );
  expect(result.stdout).toContain(
    'changelog: added "Fixed: x no longer crashes" to CHANGELOG.md (moved 1 shipped entry from [Unreleased] into [1.0.0]), committed',
  );
  expect(opened((runner as unknown as { calls: Call[] }).calls)).toHaveLength(1);
});

test("Given --changelog and a refused commit, When pr create runs, Then it says the changelog is left edited and uncommitted and opens nothing", async () => {
  const { repo, runner } = setup({ changelog: "create" });
  const before = repo.git("rev-parse", "HEAD");
  prCreateDeps.git = async (argv, io) => (argv[0] === "commit" ? 1 : originalGit(argv, io));
  const result = await create(repo, "--changelog", "Fixed: x no longer crashes", "--json");
  expect(result.code).not.toBe(0);
  const body = result.json();
  expect(body.error).toContain("CHANGELOG.md is left edited and uncommitted");
  expect(body.unblock).toContain("workit git commit -m 'docs(changelog): add the changelog entry'");
  expect(repo.git("rev-parse", "HEAD")).toBe(before);
  expect(repo.git("status", "--porcelain")).toContain("CHANGELOG.md");
  expect(opened((runner as unknown as { calls: Call[] }).calls)).toHaveLength(0);
});

test("Given --changelog and a refused push, When pr create runs, Then it says the entry is committed locally only and opens nothing", async () => {
  const { repo, runner } = setup({ changelog: "create" });
  repo.git("config", "user.name", "t");
  repo.git("config", "user.email", "t@t");
  repo.git("config", "commit.gpgsign", "false");
  prCreateDeps.git = async (argv, io) => (argv[0] === "push" ? 1 : originalGit(argv, io));
  const result = await create(repo, "--changelog", "Fixed: x no longer crashes", "--json");
  expect(result.code).not.toBe(0);
  expect(result.json().error).toContain("the entry is committed locally only");
  expect(repo.git("log", "-1", "--format=%s")).toBe("docs(changelog): add the changelog entry");
  expect(opened((runner as unknown as { calls: Call[] }).calls)).toHaveLength(0);
});

test("Given changelog create and no entry, When pr create runs without --changelog, Then the refusal's Retry as is the same call plus --changelog", async () => {
  const { repo } = setup({ changelog: "create" });
  const result = await create(repo);
  expect(result.code).toBe(3);
  expect(result.stderr).toContain(
    "Retry as: workit pr create --base main --title 'feat: x' --body 'Why: y' --changelog 'Added: <what users can now do>'",
  );
});

/** A repo whose commits need no signing and whose push goes to the bare remote. */
const pushable = () => {
  const made = setup({ changelog: "create" });
  const { repo, runner } = made;
  const pushes: string[] = [];
  prCreateDeps.git = async (argv, io) => {
    if (argv[0] !== "push") return originalGit(argv, io);
    pushes.push(repo.git("rev-parse", "HEAD"));
    repo.git("push", "-q", path.join(repo.root, "remote.git"), "feature/x");
    return 0;
  };
  repo.git("config", "user.name", "t");
  repo.git("config", "user.email", "t@t");
  repo.git("config", "commit.gpgsign", "false");
  return { repo, pushes, calls: (runner as unknown as { calls: Call[] }).calls };
};

test("Given two --changelog flags, When pr create runs, Then both entries are in one pushed commit and the PR opens; a rerun with a third adds only that one", async () => {
  const { repo, pushes, calls } = pushable();
  const two = ["--changelog", "Added: a clear verb", "--changelog", "Fixed: x no longer crashes"];
  const result = await create(repo, ...two);
  expect(result.stderr).not.toContain("changelog_required");
  expect(pushes).toEqual([repo.git("rev-parse", "HEAD")]);
  expect(repo.git("log", "-1", "--format=%s")).toBe("docs(changelog): add the changelog entries");
  const text = repo.git("show", "HEAD:CHANGELOG.md");
  expect(text).toMatch(/### Added\n\n- a clear verb\n/u);
  expect(text).toMatch(/### Fixed\n\n- x no longer crashes/u);
  expect(result.stdout).toContain(
    'added "Added: a clear verb", "Fixed: x no longer crashes" to CHANGELOG.md',
  );
  expect(opened(calls)).toHaveLength(1);

  await create(repo, ...two, "--changelog", "Fixed: y is faster");
  expect(pushes).toHaveLength(2);
  const bullets = repo
    .git("show", "HEAD:CHANGELOG.md")
    .split("\n")
    .filter((l) => l.startsWith("- "));
  expect(bullets.toSorted()).toEqual(["- a clear verb", "- x no longer crashes", "- y is faster"]);
});

test("Given two --changelog flags and one unknown section, When pr create runs, Then it fails before anything is written, pushed or opened", async () => {
  const { repo, pushes, calls } = pushable();
  const before = repo.git("rev-parse", "HEAD");
  for (const order of [
    ["Fixed: x", "Bugs: y"],
    ["Bugs: y", "Fixed: x"],
  ]) {
    const result = await create(repo, ...order.flatMap((entry) => ["--changelog", entry]));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('(got "Bugs: y")');
  }
  expect(repo.git("rev-parse", "HEAD")).toBe(before);
  expect(repo.git("status", "--porcelain")).toBe("");
  expect(pushes).toEqual([]);
  expect(opened(calls)).toHaveLength(0);
});

test("Given --changelog and a commit refused once, When the same command runs again, Then it commits the entry the first run wrote and opens the PR", async () => {
  const { repo, pushes, calls } = pushable();
  const push = prCreateDeps.git;
  prCreateDeps.git = async (argv, io) => (argv[0] === "commit" ? 1 : push(argv, io));
  const first = await create(repo, "--changelog", "Fixed: x no longer crashes", "--json");
  expect(first.json().unblock).toContain("run the same command again");
  prCreateDeps.git = push;
  const second = await create(repo, "--changelog", "Fixed: x no longer crashes");
  expect(second.stderr).not.toContain("changelog_required");
  expect(pushes).toEqual([repo.git("rev-parse", "HEAD")]);
  expect(repo.git("status", "--porcelain")).toBe("");
  const text = repo.git("show", "HEAD:CHANGELOG.md");
  expect(text.split("- x no longer crashes")).toHaveLength(2);
  expect(opened(calls)).toHaveLength(1);
});
