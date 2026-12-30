// #1516: a removed name answers with one line, an old setting never fails, and
// the commit lint names the rule for a major version.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runDoctor } from "@/packages/workit-cli/src/admin/doctor";
import { main } from "@/packages/workit-cli/src/main";
import { REMOVED_NAMES } from "@/packages/workit-cli/src/removed-names";
import { findVerb } from "@/packages/workit-cli/src/verbs/registry";
import { REPO_ROOT } from "@/test/shared/helpers/packages";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

setDefaultTimeout(spawnHeavyTimeout());

const scratch = mkdtempSync(path.join(os.tmpdir(), "wk-removed-names-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const run = async (...argv: string[]) => {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    cwd: scratch,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr };
};

test.each([
  [["machine", "scan"]],
  [["machine", "check", "--changed"]],
  [["machine", "--help"]],
  [["help", "machine"]],
])(
  "Given the removed `workit machine`, When %p runs, Then one line says so and it exits 2",
  async (argv) => {
    const { code, stdout, stderr } = await run(...argv);
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr.trim().split("\n")).toHaveLength(1);
    expect(stderr).toContain("workit machine is gone since 5.1: nothing replaces it");
  },
);

test("Given each row of the table, When its name runs, Then one line names the version and what to use", async () => {
  expect(Object.keys(REMOVED_NAMES)).toEqual(["machine", "evidence", "policy", "state"]);
  for (const [name, { since, instead }] of Object.entries(REMOVED_NAMES)) {
    expect(findVerb(name), name).toBeUndefined();
    const { code, stderr } = await run(name);
    expect(code, name).toBe(2);
    expect(stderr.trim().split("\n"), name).toHaveLength(1);
    expect(stderr).toContain(`workit ${name} is gone since ${since}: ${instead}`);
  }
});

test("Given a repo with an old .workit/machines.json, When doctor runs in a folder of it, Then one info row says it is ignored; without the file there is no row", () => {
  const repo = path.join(scratch, "repo");
  const inner = path.join(repo, "src");
  mkdirSync(inner, { recursive: true });
  const git = spawnSync("git", ["init", "-q", repo], { encoding: "utf8", timeout: 30_000 });
  expect(git.status).toBe(0);
  const row = () =>
    runDoctor({
      host: "cli",
      cwd: inner,
      home: scratch,
      configDir: path.join(scratch, "config"),
      stateDir: path.join(scratch, "state"),
      env: { PATH: process.env.PATH ?? "", WORKIT_CONFIG: path.join(scratch, "config") },
    }).checks.find((check) => check.id === "removed_settings");
  expect(row()).toBeUndefined();
  mkdirSync(path.join(repo, ".workit"));
  // Not even valid JSON: nothing reads it any more.
  writeFileSync(path.join(repo, ".workit", "machines.json"), "{ broken");
  expect(row()).toEqual({
    id: "removed_settings",
    status: "info",
    detail:
      ".workit/machines.json is ignored since 5.1 (workit machine is gone); you can delete it",
  });
});

test("Given a title with `!`, When this repo's commit lint reads it, Then it fails and links the rule; the same title without it passes", () => {
  const lint = (title: string) =>
    spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "node_modules", "@commitlint", "cli", "cli.js"), "--verbose"],
      { cwd: REPO_ROOT, input: `${title}\n`, encoding: "utf8", timeout: 60_000 },
    );
  for (const title of ["feat!: drop a part", "fix(cli)!: drop a part"]) {
    const refused = lint(title);
    expect(refused.status, title).toBe(1);
    expect(refused.stdout).toContain("[subject-exclamation-mark]");
    expect(refused.stdout).toContain("docs/agents/release.md#when-a-version-is-major");
  }
  expect(lint("feat: drop a part").status).toBe(0);
});
