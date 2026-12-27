// CLI tests for `workit machine scan|check` and selective `workit pr create` advisory.
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { MACHINES_MANIFEST_PATH } from "@/packages/workit-core/src/machine/manifest";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  type ForgeRepo,
  type Reply,
} from "@/test/shared/helpers/forge-replay";
import { modelTimeout } from "@/test/shared/timeouts";

setDefaultTimeout(modelTimeout());

let configHome: ConfigHome;
const originalForge = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-machine-pr-");
});
afterAll(() => configHome.restore());

const dirs: string[] = [];
const repos: ForgeRepo[] = [];
afterEach(() => {
  Object.assign(forgeDeps, originalForge);
  for (const name of ["workspaces.json", "config.json"])
    rmSync(path.join(configHome.configDir, name), { force: true });
  for (const repo of repos.splice(0)) repo.cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "wk-machine-cli-"));
  dirs.push(dir);
  return dir;
};

const git = (cwd: string, ...args: string[]) => {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15_000 });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
};

const runCli = async (argv: string[], cwd: string) => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await main(argv, io);
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

test("Given a repo with concurrency hotspots and a model, When `workit machine scan` and `workit machine check` run, Then JSON and human output report ranked hotspots, drift, and 0 ms --changed no-op", async () => {
  const dir = tempDir();
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "commit.gpgsign", "false");
  mkdirSync(path.join(dir, ".workit"), { recursive: true });
  mkdirSync(path.join(dir, "src"), { recursive: true });
  mkdirSync(path.join(dir, "models"), { recursive: true });

  writeFileSync(path.join(dir, "src/counter.ts"), "export const add = (n: number) => n + 1;\n");
  writeFileSync(
    path.join(dir, "src/hot.ts"),
    'import fs from "node:fs";\nexport const grab = (p: string) => fs.openSync(p, "wx");\n',
  );
  writeFileSync(
    path.join(dir, "models/counter.tla.ts"),
    [
      'const STEP = "one" as "one" | "two";',
      "let count = 0;",
      "/** Code: `add` */",
      'export const add = () => { if (count < 2) count += STEP === "one" ? 1 : 3; };',
      "export const small = () => count < 3;",
    ].join("\n"),
  );
  writeFileSync(
    path.join(dir, MACHINES_MANIFEST_PATH),
    JSON.stringify({
      version: 1,
      machines: [
        {
          id: "counter",
          file: "models/counter.tla.ts",
          sources: ["src/counter.ts"],
          invariants: ["small"],
        },
      ],
    }),
  );
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "chore: seed");

  // scan --top 5 --json
  const scanJson = await runCli(["machine", "scan", "--top", "5", "--json"], dir);
  expect(scanJson.code, scanJson.stderr).toBe(0);
  expect(scanJson.json().data.candidates).toEqual([
    expect.objectContaining({ file: "src/hot.ts", status: "unmodeled", score: 2 }),
  ]);

  // scan human output
  const scanHuman = await runCli(["machine", "scan", "--top", "5"], dir);
  expect(scanHuman.code).toBe(0);
  expect(scanHuman.stdout).toContain("src/hot.ts");
  expect(scanHuman.stdout).toContain("unmodeled");

  // check --changed with no changes -> 0 ms, matched 0
  const checkChanged = await runCli(["machine", "check", "--changed", "--json"], dir);
  expect(checkChanged.code, checkChanged.stderr).toBe(0);
  expect(checkChanged.json().data).toMatchObject({
    status: "ok",
    matched: 0,
    durationMs: 0,
  });

  // check --all -> runs tla and passes
  const checkAll = await runCli(["machine", "check", "--all", "--json"], dir);
  expect(checkAll.code, checkAll.stderr).toBe(0);
  expect(checkAll.json().data).toMatchObject({ status: "ok", matched: 1 });
});

test("Given `workit pr create`, When a PR is ordinary vs adds concurrency locks, Then ordinary PR is silent and concurrency PR surfaces a concise machine advisory", async () => {
  const createPr = async (extraFile?: { name: string; content: string }) => {
    writeFileSync(
      path.join(configHome.configDir, "config.json"),
      JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
    );
    const repo = makeForgeRepo("github");
    repos.push(repo);
    if (extraFile) {
      writeFileSync(path.join(repo.cwd, extraFile.name), extraFile.content);
      repo.git("add", "-A");
      repo.git("commit", "-qm", "feat: add lock");
      const newHead = repo.git("rev-parse", "HEAD");
      const bare = repo.git("remote", "get-url", "origin");
      repo.git("push", "-q", bare, "feature/x");
      repo.git("update-ref", "refs/remotes/origin/feature/x", newHead);
      repo.subs["{{HEAD}}"] = newHead;
    }
    const head = repo.subs["{{HEAD}}"];
    const pull = JSON.stringify({
      number: 12,
      html_url: "https://github.com/o/r/pull/12",
      node_id: "PR_kwNode12",
      state: "open",
      merged: false,
      draft: false,
      title: "feat: demo",
      base: { ref: "main" },
      head: { ref: "feature/x", sha: head },
      user: { login: "octo" },
    });
    const routes: Record<string, Reply> = {
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
      "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
      "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
      "graphql find": fixture("github/find-none.json"),
      "POST repos/o/r/pulls": pull,
      "GET repos/o/r/pulls/12": pull,
    };
    Object.assign(forgeDeps, {
      runner: replayRunner(routes, repo.subs),
      sleep: async () => {},
      now: () => 0,
    });
    writeFileSync(
      path.join(configHome.configDir, "workspaces.json"),
      JSON.stringify({
        workspaces: [
          {
            name: "w",
            glob: `${repo.root.replaceAll("\\", "/")}/**`,
            vcs: { provider: "github", account: "octo" },
            autonomy: { pr: true },
          },
        ],
      }),
    );
    return runCli(
      ["pr", "create", "--title", "feat: demo", "--body", "demo body", "--json"],
      repo.cwd,
    );
  };

  const ordinary = await createPr();
  expect(ordinary.code, ordinary.stderr + ordinary.stdout).toBe(0);
  expect(ordinary.json().data.machineAdvisory).toBeUndefined();

  const concurrent = await createPr({
    name: "lock.ts",
    content:
      'import fs from "node:fs";\nexport const grab = (p: string) => fs.openSync(p, "wx");\n',
  });
  expect(concurrent.code, concurrent.stderr + concurrent.stdout).toBe(0);
  expect(concurrent.json().data.machineAdvisory).toMatchObject({
    unmodeledHotspots: [{ file: "lock.ts", score: 2, families: ["locks"] }],
  });
  expect(concurrent.json().data.machineAdvisory.lines[0]).toContain("workit machine scan lock.ts");
});
