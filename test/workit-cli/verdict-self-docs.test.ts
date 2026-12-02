// #1012 (part 2): in a repository that configures no `test` check, a
// docs-only change cannot have a passing `workit check test` behind it, so
// the author's --self verdict is recorded without asking for one and is the
// self-reviewed verdict the self lane takes. A code change, or a repository
// that does configure `test`, still gets the warning.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { branchLane, laneGate } from "@/packages/workit-core/src/core/policy/lane";
import { checkVerdicts, readLedger } from "@/packages/workit-core/src/ledger";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const write = (root: string, file: string, content: string) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), content);
};

/** main with a README (and `base` files); feature/x commits `change`, checked out. */
const repo = (change: Record<string, string>, base: Record<string, string> = {}): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-self-docs-"));
  dirs.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Workit Test");
  git(root, "config", "commit.gpgsign", "false");
  for (const [file, content] of Object.entries({ "README.md": "# app\n", ...base }))
    write(root, file, content);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  git(root, "checkout", "-qb", "feature/x");
  for (const [file, content] of Object.entries(change)) write(root, file, content);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "change");
  return root;
};

const selfVerdict = async (cwd: string) => {
  let stdout = "";
  let stderr = "";
  const code = await main(
    ["ledger", "verdict", "verified", "--self", "--how", "read the wording", "--json"],
    {
      cwd,
      env: { ...process.env, WORKIT_SESSION_ID: "s-author" },
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
    },
  );
  return { code, stdout, stderr };
};

const WARNING = "no passing `workit check test` observed";

test("Given no test check configured and a docs-only diff, When the author records --self, Then it is accepted without the test warning and satisfies the self lane", async () => {
  const root = repo({ "README.md": "# app\n\nUsage.\n", "AGENTS.md": "Run the tests first.\n" });
  const recorded = await selfVerdict(root);
  expect(recorded.code, recorded.stderr).toBe(0);
  expect(recorded.stderr).not.toContain(WARNING);
  const ledger = readLedger(root, { integrity: true });
  if (!ledger.ok) throw new Error(ledger.error);
  const check = checkVerdicts(root, "feature/x", ledger.value.rows);
  expect(check.review).toBe("self-reviewed");
  expect(check.selfVerdict?.self).toBe(true);
  const lane = branchLane(root, { base: "main", head: git(root, "rev-parse", "HEAD") });
  expect(laneGate(check, "proportional", lane)).toMatchObject({ satisfied: true });
});

test("Given no test check configured and a code diff, When the author records --self, Then it still warns", async () => {
  const root = repo({ "src/app.ts": "export const a = 1;\n" });
  const recorded = await selfVerdict(root);
  expect(recorded.code).toBe(0);
  expect(recorded.stderr).toContain(WARNING);
});

test("Given a configured test check and a docs-only diff, When the author records --self without a run, Then it still warns", async () => {
  const root = repo(
    { "README.md": "# app\n\nUsage.\n" },
    { ".workit/checks.json": JSON.stringify({ checks: { test: ["bun", "test"] } }) },
  );
  const recorded = await selfVerdict(root);
  expect(recorded.code).toBe(0);
  expect(recorded.stderr).toContain(WARNING);
});
