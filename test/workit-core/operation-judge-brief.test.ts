// A judge's tools refuse it a finding resolve, so the brief a lead launches
// judges from says so up front, on every host that launches them natively.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

let configHome: ConfigHome;
let root: string;
beforeAll(() => {
  configHome = useConfigHome("wk-judge-brief-");
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-judge-brief-cwd-")));
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base"],
  ])
    spawnSync("git", args, { cwd: root, timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] });
});
afterAll(() => {
  configHome.restore();
  rmSync(root, { recursive: true, force: true });
});

const run = async (argv: string[]): Promise<string> => {
  let out = "";
  const code = await main(argv, {
    cwd: root,
    env: { ...process.env, WORKIT_SESSION_ID: "lead-1" },
    stdout: (text) => void (out += text),
    stderr: (text) => void (out += text),
  });
  expect(code, out).toBe(0);
  return out;
};

test("Given a planned slice, When its brief renders for each host, Then the judge text says a judge records findings and never resolves one", async () => {
  const file = path.join(root, "plan.json");
  const slice = {
    id: "a",
    branch: "feature/a",
    tier: "standard",
    reason: "parallel",
    scope: ["a.ts"],
    goal: "g",
    acceptance: ["Given a, When b, Then c"],
    verify: ["workit check test"],
    forbidden: ["no edits outside SCOPE"],
  };
  writeFileSync(file, JSON.stringify({ name: "judges", trunk: "main", slices: [slice] }));
  await run(["fanout", "plan", file, "--json"]);
  for (const [host, label] of [
    ["opencode", "judges: "],
    ["codex", "judges: "],
    ["claude_code", "verifier SPAWN: "],
  ]) {
    const { text } = JSON.parse(
      await run(["fanout", "brief", "a", "--name", "judges", "--host", host, "--json"]),
    ).data;
    const line = String(text)
      .split("\n")
      .filter((entry) => entry.trim().startsWith(label));
    expect(line, host).toHaveLength(1);
    expect(line[0], host).toContain("record findings, never resolve one");
  }
});
