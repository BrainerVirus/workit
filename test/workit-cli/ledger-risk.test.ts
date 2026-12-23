// `workit ledger risk`: how a person or agent raises the review of a change
// whose diff does not show its risk.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { prLaneGate } from "@/packages/workit-core/src/core/policy/pr-lane";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]): string =>
  spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
  }).stdout.trim();
/** A branch whose one commit adds `file`. */
const repo = (file: string): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-risk-"));
  dirs.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-q", "--allow-empty", "-m", "base");
  git(root, "switch", "-q", "-c", "feature/x");
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), "export const a = 1;\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "change");
  return root;
};
const risk = async (cwd: string, ...args: string[]) => {
  let stdout = "";
  let stderr = "";
  const code = await main(["ledger", "risk", ...args], {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "lead", WORKIT_WORKSPACE_ROOT: "" },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr };
};
const gateLane = (root: string): string =>
  prLaneGate(root, { accepted: { accepted: false, reasons: [] }, selfVerdict: null } as never, {
    branch: "feature/x",
    base: "main",
    head: git(root, "rev-parse", "HEAD"),
  }).lane.lane;

test("G a docs change, W its risk is recorded high, T the merge gate asks the full lane; normal gives it back to the diff", async () => {
  const root = repo("README.md");
  expect(gateLane(root)).toBe("none");
  const raised = await risk(root, "high", "--why", "it documents the restore order");
  expect(raised.code, raised.stderr).toBe(0);
  expect(raised.stdout).toContain("recorded risk high on feature/x: lane full");
  expect(gateLane(root)).toBe("full");
  expect((await risk(root, "normal", "--why", "the order did not change")).code).toBe(0);
  expect(gateLane(root)).toBe("none");
});

test("G a change on a risk path, W its risk is recorded normal, T the lane stays full: a judgment never lowers what the diff asks", async () => {
  const root = repo("src/hooks/guard.ts");
  expect(gateLane(root)).toBe("full");
  expect((await risk(root, "normal", "--why", "small")).code).toBe(0);
  expect(gateLane(root)).toBe("full");
});

test("G no reason, another word or a detached HEAD, T nothing is recorded and the usage is named", async () => {
  const root = repo("README.md");
  for (const args of [["high"], ["low", "--why", "x"], ["--why", "x"], ["high", "--why", " "]]) {
    const refused = await risk(root, ...args);
    expect(refused.code, args.join(" ")).not.toBe(0);
    expect(refused.stderr).toContain('workit ledger risk high|normal --why "<why>"');
  }
  git(root, "switch", "-q", "--detach");
  expect((await risk(root, "high", "--why", "x")).code).not.toBe(0);
  git(root, "switch", "-q", "feature/x");
  expect(gateLane(root)).toBe("none");
});
