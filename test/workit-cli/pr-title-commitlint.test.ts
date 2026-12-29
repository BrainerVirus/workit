import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { checkPrTitle, shortenTitle } from "@/packages/workit-cli/src/verbs/pr";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  type ForgeRepo,
} from "@/test/shared/helpers/forge-replay";

// #1159: pr create / pr edit --title apply commitlint's subject-case,
// subject-full-stop and type-case, not only the header length. The table's
// verdicts are @commitlint/lint 21.3 with config-conventional on each title.

setDefaultTimeout(60_000);

let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-pr-title-");
});
afterAll(() => configHome.restore());

const repos: ForgeRepo[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  rmSync(path.join(configHome.configDir, "config.json"), { force: true });
  for (const repo of repos.splice(0)) repo.cleanup();
});

const CONVENTIONAL = { extends: ["@commitlint/config-conventional"] };

const lintRepo = (config: unknown = CONVENTIONAL, name = ".commitlintrc.json") => {
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const repo = makeForgeRepo("github");
  repos.push(repo);
  const runner = replayRunner(
    {
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
      "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
      "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
      "graphql find": fixture("github/find-none.json"),
      "POST repos/o/r/pulls": JSON.stringify({
        number: 13,
        html_url: "https://github.com/o/r/pull/13",
        state: "open",
        head: { ref: "feature/x", sha: "{{HEAD}}" },
      }),
    },
    repo.subs,
  );
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });
  writeFileSync(
    path.join(repo.cwd, name),
    typeof config === "string" ? config : JSON.stringify(config),
  );
  return { repo, runner };
};

const create = async (repo: ForgeRepo, title: string) => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd: repo.cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "author-1" },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await main(["pr", "create", "--base", "main", "--title", title, "--json"], io);
  return { code, stdout, stderr };
};

// [title, the commitlint rules that refuse it ("" = valid)]
const TABLE: Array<[string, string]> = [
  ["chore(deps): OpenCode plugin 2.5, …", "subject-case"],
  ["docs: README for the tour", "subject-case"],
  ["refactor: ALL CAPS", "subject-case"],
  ["feat: A", "subject-case"],
  ["fix: Élan", "subject-case"],
  ["fix:  Leading space", "subject-case"],
  ["fix: x.", "subject-full-stop"],
  ["perf: ä.", "subject-full-stop"],
  ["Fix: x", "type-case"],
  ["fix: x...", ""],
  ["fix: `Eslint` thing", ""],
  ['fix: "Quoted" start', ""],
  ["fix: 'Quoted' start", ""],
  ["feat: don't Break", ""],
  ["feat: 2FA prompt", ""],
  ["feat: iOS support", ""],
  ["fix: éclair", ""],
  ["fix: émile Zola", ""],
  ["feat(UI): x", ""],
  ["feat(cli)!: x", ""],
  ["fix(cli,core): y", ""],
  ["test: x:", ""],
  ["fix: x!", ""],
  ["ci: x?", ""],
  ["build: v2 bump", ""],
];

test("Given config-conventional, checkPrTitle refuses exactly the titles commitlint refuses, naming the rule", () => {
  const { repo } = lintRepo();
  for (const [title, rules] of TABLE) {
    const { error } = checkPrTitle(repo.cwd, title);
    if (!rules) expect(error, title).toBeNull();
    else for (const rule of rules.split(",")) expect(error ?? "", title).toContain(rule);
  }
});

test("Given a repo commitlint config with subject-case, When pr create gets the #1158 title, Then it is refused naming subject-case before any forge call", async () => {
  const { repo, runner } = lintRepo();
  const result = await create(repo, "chore(deps): OpenCode plugin 2.5");
  expect(result.code).not.toBe(0);
  expect(result.stdout).toContain('"invalid_input"');
  expect(result.stdout).toContain("must not be sentence-case (commitlint subject-case)");
  expect(runner.calls.filter((call) => call.method === "POST")).toHaveLength(0);
});

test("Given a title commitlint accepts, When pr create runs, Then the PR is opened", async () => {
  const { repo, runner } = lintRepo();
  const result = await create(repo, "chore(deps): the OpenCode plugin 2.5");
  expect(result.code, result.stdout).toBe(0);
  expect(JSON.parse(result.stdout).data).toMatchObject({ number: 13, created: true });
  expect(runner.calls.some((call) => call.method === "POST")).toBe(true);
});

test("a plain capitalized subject gets a lowered retry; an acronym does not", () => {
  const { repo } = lintRepo();
  expect(checkPrTitle(repo.cwd, "feat: Add x").error).toContain('e.g. "feat: add x"');
  expect(checkPrTitle(repo.cwd, "docs: README x").error).not.toContain("e.g.");
});

test("own rules: subject-case off, a lower-case always rule, and an unmirrored case left to CI with a note", () => {
  const off = lintRepo({ ...CONVENTIONAL, rules: { "subject-case": [0] } });
  expect(checkPrTitle(off.repo.cwd, "feat: Add x").error).toBeNull();
  const always = lintRepo({ rules: { "subject-case": [2, "always", "lower-case"] } });
  expect(checkPrTitle(always.repo.cwd, "feat: add X").error).toContain(
    "must be lower-case (commitlint subject-case)",
  );
  expect(checkPrTitle(always.repo.cwd, "feat: add x").error).toBeNull();
  const kebab = lintRepo({ rules: { "subject-case": [2, "always", "kebab-case"] } });
  const read = checkPrTitle(kebab.repo.cwd, "feat: Add x");
  expect(read.error).toBeNull();
  expect(read.notes.join("\n")).toContain("commitlint subject-case not mirrored here");
  const stop = lintRepo({ ...CONVENTIONAL, rules: { "subject-full-stop": [0] } });
  expect(checkPrTitle(stop.repo.cwd, "fix: x.").error).toBeNull();
});

test("a JS config extending config-conventional gets the case rules it does not name", () => {
  const plain = lintRepo(
    "export default { extends: ['@commitlint/config-conventional'] };",
    "commitlint.config.js",
  );
  expect(checkPrTitle(plain.repo.cwd, "feat: Add x").error).toContain("subject-case");
  const own = lintRepo(
    "export default { extends: ['@commitlint/config-conventional'], rules: { 'subject-case': [0] } };",
    "commitlint.config.js",
  );
  expect(checkPrTitle(own.repo.cwd, "feat: Add x").error).toBeNull();
});

test("Given a too-long title with a long word in the second half, When shortenTitle runs, Then it cuts on a word boundary instead of mid-word", () => {
  const title =
    "fix(cli): update packages/workit-core/src/forge/merge-gate-merged-base.ts and more text";
  const shortened = shortenTitle(title, 60);
  expect(shortened).toBe("fix(cli): update");
  expect(shortened.length).toBeLessThanOrEqual(60);
  // Single gigantic token with no space in the subject still falls back cleanly without dropping the subject.
  const single = `fix(cli): ${"a".repeat(100)}`;
  expect(shortenTitle(single, 40)).toHaveLength(40);
});

test("Given valid Conventional Commit titles containing a second colon, When checkPrTitle runs, Then all are accepted", () => {
  const { repo } = lintRepo();
  for (const title of [
    "fix(cli): a: b",
    "fix(cli): a: B",
    "fix(cli): a (b): c",
    "fix: a: b: c",
    "fix(a:b): c",
  ])
    expect(checkPrTitle(repo.cwd, title).error, title).toBeNull();
});
