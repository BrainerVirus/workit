import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { appendObserved } from "@/packages/workit-core/src/ledger";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  type Call,
  type ForgeRepo,
  type Reply,
} from "@/test/shared/helpers/forge-replay";
import {
  makeRemoteRepo,
  sshForgeRemote,
  withHome,
  type RemoteRepo,
} from "@/test/shared/helpers/git-remote";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

// #1247: end-to-end CLI verification of surface-based docs drift checks
// (`pr create` & `release notes draft`), test-kind guidance (`pr create` &
// `fanout brief`), and the `fix:` red-before-green ledger fact check.

setDefaultTimeout(60_000);

let configHome: ConfigHome;
let stateDir = "";
const savedState = process.env.WORKIT_STATE_DIR;
const original = { ...forgeDeps };

beforeAll(() => {
  configHome = useConfigHome("wk-ship-docs-test-1247-");
  stateDir = mkdtempSync(path.join(os.tmpdir(), "wk-ship-1247-state-"));
  process.env.WORKIT_STATE_DIR = stateDir;
});

afterAll(() => {
  configHome.restore();
  if (savedState === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = savedState;
  rmSync(stateDir, { recursive: true, force: true });
});

const forgeRepos: ForgeRepo[] = [];
const remoteRepos: RemoteRepo[] = [];
const plainDirs: string[] = [];

afterEach(() => {
  Object.assign(forgeDeps, original);
  for (const name of ["workspaces.json", "config.json", "vcs.json"])
    rmSync(path.join(configHome.configDir, name), { force: true });
  for (const repo of forgeRepos.splice(0)) repo.cleanup();
  for (const repo of remoteRepos.splice(0)) repo.cleanup();
  for (const dir of plainDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const run = async (argv: string[], cwd: string, envExtra: NodeJS.ProcessEnv = {}) => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "author-1", ...envExtra },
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

const posted = (calls: readonly Call[]): boolean =>
  calls.some((call) => call.method === "POST" && call.endpoint.endsWith("pulls"));

const writeFiles = (root: string, files: Record<string, string>) => {
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(root, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
};

const setupPr = (options: {
  baseFiles?: Record<string, string>;
  branchFiles?: Record<string, string>;
  branch?: string;
  workspace?: Record<string, unknown>;
}) => {
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const repo = makeForgeRepo("github");
  forgeRepos.push(repo);
  const remoteGit = path.join(repo.root, "remote.git");
  const branch = options.branch ?? "feature/x";

  if (options.baseFiles) {
    repo.git("switch", "-q", "main");
    repo.git("reset", "-q", "--hard", repo.base);
    writeFiles(repo.cwd, options.baseFiles);
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "chore: base files");
    repo.git("push", "-q", remoteGit, "main");
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    if (branch === "feature/x") {
      repo.git("switch", "-q", "feature/x");
      repo.git("rebase", "-q", "main");
    } else {
      repo.git("switch", "-q", "-c", branch, "main");
    }
  } else if (branch !== "feature/x") {
    repo.git("switch", "-q", "-c", branch, "main");
  }

  if (options.branchFiles) {
    writeFiles(repo.cwd, options.branchFiles);
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "feat: branch change");
  }
  repo.git("push", "-q", "--force", remoteGit, branch);
  repo.git("update-ref", `refs/remotes/origin/${branch}`, "HEAD");

  const head = repo.git("rev-parse", "HEAD");
  const runner = replayRunner(ROUTES, { ...repo.subs, "{{HEAD}}": head });
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });
  writeFileSync(
    path.join(configHome.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "acme",
          glob: `${repo.root.replaceAll("\\", "/")}/**`,
          ...options.workspace,
        },
      ],
    }),
  );
  return { repo, runner, head, branch };
};

test("Done-When 1: Given a PR that removes a flag still named in docs/guides/, When pr create runs, Then it refuses with docs_drift_blocked naming file and line and opens nothing", async () => {
  const { repo, runner } = setupPr({
    baseFiles: {
      "packages/workit-cli/src/verbs/registry.ts":
        'export const VERBS = [{ name: "pr", subcommands: [{ name: "create", usage: "workit pr create [--title <t>] [--old-flag]" }] }];\n',
      "docs/guides/delivery.md": "# Delivery\n\nUse `--old-flag` to force legacy mode.\n",
    },
    branchFiles: {
      "packages/workit-cli/src/verbs/registry.ts":
        'export const VERBS = [{ name: "pr", subcommands: [{ name: "create", usage: "workit pr create [--title <t>]" }] }];\n',
    },
  });

  const res = await run(
    [
      "pr",
      "create",
      "--base",
      "main",
      "--title",
      "refactor(cli): drop old flag",
      "--body",
      "Why: y",
      "--json",
    ],
    repo.cwd,
  );
  expect(res.code).toBe(3);
  expect(posted(runner.calls)).toBe(false);
  const body = res.json();
  expect(body.data.reason).toBe("docs_drift_blocked");
  expect(body.error).toContain("--old-flag");
  expect(body.error).toContain("docs/guides/delivery.md:3");
});

test("Done-When 2: Given a PR that adds an undocumented flag (even if a skill file and docs/agents/ name it), When pr create runs, Then it warns with 1 advisory line and passes", async () => {
  const { repo, runner } = setupPr({
    baseFiles: {
      "packages/workit-cli/src/verbs/registry.ts":
        'export const VERBS = [{ name: "pr", subcommands: [{ name: "create", usage: "workit pr create [--title <t>]" }] }];\n',
      "README.md": "# Acme\n\nDocs.\n",
    },
    branchFiles: {
      "packages/workit-cli/src/verbs/registry.ts":
        'export const VERBS = [{ name: "pr", subcommands: [{ name: "create", usage: "workit pr create [--title <t>] [--fresh-flag]" }] }];\n',
      "packages/workit-core/skills/workit-ship/SKILL.md": "Use `--fresh-flag`.\n",
      "docs/agents/testing.md": "Agent note mentioning `--fresh-flag`.\n",
    },
  });

  const res = await run(
    ["pr", "create", "--base", "main", "--title", "feat(cli): add fresh flag", "--body", "Why: y"],
    repo.cwd,
  );
  expect(res.code, res.stderr).toBe(0);
  expect(posted(runner.calls)).toBe(true);
  const warningLines = res.stdout.split("\n").filter((line) => line.startsWith("warning: docs: "));
  expect(warningLines).toEqual([
    "warning: docs: new public surface mentioned in no user doc: --fresh-flag",
  ]);
});

test("Done-When 3: Given a fix: PR with no failing check in the ledger, When pr create runs, Then it warns and passes; when a failing check preceded a passing check on the branch and a test changed, Then it stays clean", async () => {
  const unred = setupPr({
    branch: "fix/crash",
    baseFiles: { "src/app.ts": "export const run = () => 1;\n" },
    branchFiles: {
      "src/app.ts": "export const run = () => 2;\n",
      "test/app.test.ts": "export const ok = true;\n",
    },
  });
  const warned = await run(
    ["pr", "create", "--base", "main", "--title", "fix: prevent crash", "--body", "Why: y"],
    unred.repo.cwd,
  );
  expect(warned.code, warned.stderr).toBe(0);
  expect(posted(unred.runner.calls)).toBe(true);
  expect(warned.stdout).toContain(
    "warning: test-kind: bug fix needs a test seen failing first, but no failing check run was recorded in the ledger on this branch",
  );

  const redGreen = setupPr({
    branch: "fix/crash-verified",
    baseFiles: { "src/app.ts": "export const run = () => 1;\n" },
    branchFiles: {
      "src/app.ts": "export const run = () => 2;\n",
      "test/app.test.ts": "export const ok = true;\n",
    },
  });
  appendObserved(redGreen.repo.cwd, {
    type: "check",
    actor: { session: "author-1", host: "cli", agentId: null },
    branch: "fix/crash-verified",
    head: redGreen.repo.base,
    name: "test",
    result: "failed",
    exitCode: 1,
  });
  appendObserved(redGreen.repo.cwd, {
    type: "check",
    actor: { session: "author-1", host: "cli", agentId: null },
    branch: "fix/crash-verified",
    head: redGreen.head,
    name: "test",
    result: "passed",
    exitCode: 0,
  });

  const clean = await run(
    ["pr", "create", "--base", "main", "--title", "fix: prevent crash", "--body", "Why: y"],
    redGreen.repo.cwd,
  );
  expect(clean.code, clean.stderr).toBe(0);
  expect(posted(redGreen.runner.calls)).toBe(true);
  expect(clean.stdout).not.toContain("warning: test-kind:");
});

test("Done-When 4: Given workit release notes draft, When new public surface items were added since the last release tag without user docs, Then it lists those undocumented surface changes", async () => {
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "gitflow" } }),
  );
  const repo = makeRemoteRepo();
  remoteRepos.push(repo);
  writeFiles(repo.cwd, {
    "package.json": JSON.stringify(
      { name: "acme", bin: { acme: "dist/cli.js" }, exports: { ".": "./dist/index.js" } },
      null,
      2,
    ),
    "README.md": "# acme\n\nUse `acme` CLI.\n",
  });
  repo.git("add", "-A");
  repo.git("commit", "-qm", "chore: v0.9.0 base");
  repo.git("push", "-q", "origin", "main");
  repo.git("tag", "v0.9.0", "main");

  repo.git("switch", "-q", "-c", "develop");
  writeFiles(repo.cwd, {
    "package.json": JSON.stringify(
      {
        name: "acme",
        bin: { acme: "dist/cli.js", "acme-migrate": "dist/migrate.js" },
        exports: { ".": "./dist/index.js", "./client": "./dist/client.js" },
      },
      null,
      2,
    ),
    "CHANGELOG.md": "# Changelog\n\n## [1.0.0] - 2026-10-14\n\n### Added\n\n- Client export\n",
  });
  repo.git("add", "-A");
  repo.git("commit", "-qm", "feat: add migrate bin and client export");
  repo.git("push", "-q", "origin", "develop");
  sshForgeRemote(repo, "git@github.com:o/r.git");

  writeFileSync(
    path.join(configHome.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${repo.root.replaceAll("\\", "/")}/**`,
          autonomy: { release: true },
          vcs: { provider: "github", account: "octo" },
        },
      ],
    }),
  );

  await run(["release", "start", "1.0.0"], repo.cwd);
  const human = await withHome(configHome.home, () =>
    run(["release", "notes", "draft", "1.0.0"], repo.cwd),
  );
  expect(human.code, human.stderr).toBe(0);
  expect(human.stdout).toContain("undocumented surface changes since v0.9.0 (in no user doc):");
  expect(human.stdout).toContain("- bin: acme-migrate (package.json)");
  expect(human.stdout).toContain("- export: ./client (package.json)");

  const json = await withHome(configHome.home, () =>
    run(["release", "notes", "draft", "1.0.0", "--json"], repo.cwd),
  );
  expect(json.code, json.stderr).toBe(0);
  expect(json.json().data.undocumentedSurface).toEqual([
    { kind: "bin", name: "acme-migrate", source: "package.json" },
    { kind: "export", name: "./client", source: "package.json", pkgName: "acme" },
  ]);
});

test("Given a repo with no detectable surface and docs=when-user-facing, When pr create runs with a Docs line in body, Then existing Docs behavior stays untouched", async () => {
  const { repo, runner } = setupPr({
    baseFiles: { "src/app.ts": "export const x = 1;\n" },
    branchFiles: { "src/app.ts": "export const x = 2;\n" },
    workspace: { docs: "when-user-facing" },
  });

  const res = await run(
    [
      "pr",
      "create",
      "--base",
      "main",
      "--title",
      "feat: update x",
      "--body",
      "Why: y\n\nDocs: checked README.md; nothing changed.",
    ],
    repo.cwd,
  );
  expect(res.code, res.stderr).toBe(0);
  expect(posted(runner.calls)).toBe(true);
  expect(res.stdout).toContain("docs: no doc changed; the PR body reports the docs pass\n");
});

test("Given a fanout plan with a parsing/fix slice vs an ordinary slice, When workit fanout brief runs, Then the specialized slice surfaces its test-kind recipe and verifier checklist clause while the ordinary slice stays quiet", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-brief-test-kind-"));
  plainDirs.push(root);
  const cwd = path.join(root, "app");
  mkdirSync(cwd);
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15_000 });
    if (r.status !== 0) throw new Error(r.stderr);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "alice");
  git("config", "user.email", "alice@acme.test");
  git("config", "commit.gpgsign", "false");
  writeFileSync(path.join(cwd, "README.md"), "# app\n");
  git("add", "-A");
  git("commit", "-qm", "chore: init");

  const planFile = path.join(root, "plan.json");
  writeFileSync(
    planFile,
    JSON.stringify({
      name: "ship-test-kind",
      trunk: "main",
      slices: [
        {
          id: "parse-fix",
          branch: "fix/shell-parse",
          tier: "standard",
          reason: "parallel",
          scope: ["src/shell-parse.ts", "test/shell-parse.test.ts"],
          goal: "Fix quoting edge case in shell parser",
          acceptance: ["Given escaped quotes, Then parser matches sh"],
          verify: ["workit check test"],
          forbidden: ["no edits outside SCOPE"],
        },
        {
          id: "plain",
          branch: "feature/plain",
          tier: "mundane",
          reason: "parallel",
          scope: ["src/greet.ts"],
          goal: "Add greeting helper",
          acceptance: ["Given name, Then greet returns string"],
          verify: ["workit check test"],
          forbidden: ["no edits outside SCOPE"],
        },
      ],
    }),
  );

  const planned = await run(["fanout", "plan", planFile, "--json"], cwd, {
    WORKIT_HOST: "claude_code",
  });
  expect(planned.code, planned.stderr).toBe(0);

  const specialized = await run(
    ["fanout", "brief", "parse-fix", "--host", "claude_code", "--json"],
    cwd,
    { WORKIT_HOST: "claude_code" },
  );
  expect(specialized.code, specialized.stderr).toBe(0);
  const specData = specialized.json().data;
  expect(specData.testKinds).toEqual([
    expect.objectContaining({
      kind: "parsing",
      recipe: "generated cases compared with a real parser",
    }),
    expect.objectContaining({
      kind: "bug-fix",
      recipe: "a test seen failing first",
    }),
  ]);
  expect(specData.text).toContain(
    "  test-kind: parsing -> generated cases compared with a real parser; bug fix -> a test seen failing first",
  );
  expect(specData.text).toContain(
    "verify test kind: parsing (generated cases compared with a real parser); bug fix (a test seen failing first)",
  );

  const plain = await run(["fanout", "brief", "plain", "--host", "claude_code", "--json"], cwd, {
    WORKIT_HOST: "claude_code",
  });
  expect(plain.code, plain.stderr).toBe(0);
  expect(plain.json().data.text).not.toContain("test-kind:");
  expect(plain.json().data.testKinds).toBeUndefined();
});
