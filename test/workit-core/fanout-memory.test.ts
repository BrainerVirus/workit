// #1445 item 10: free-memory / recommended concurrency advice for
// `workit fanout worktree create`.
import "@/test/shared/state-isolation";
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import {
  availableMemoryBytes,
  fanoutConcurrencyAdvice,
  parseMemAvailable,
  parseVmStatAvailable,
} from "@/packages/workit-core/src/core/resources";

const GIB = 1024 ** 3;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("Given Linux /proc/meminfo or macOS vm_stat output, When parsed, Then available memory in bytes is returned accurately", () => {
  expect(
    parseMemAvailable(
      "MemTotal:       16384000 kB\nMemFree:         1000000 kB\nMemAvailable:    8388608 kB\n",
    ),
  ).toBe(8 * GIB);
  expect(parseMemAvailable("MemTotal: 16384000 kB\n")).toBeNull();

  const vmStat = [
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
    "Pages free:                               100000.",
    "Pages active:                             200000.",
    "Pages inactive:                           150000.",
    "Pages speculative:                         12144.",
    "Pages purgeable:                               0.",
  ].join("\n");
  expect(parseVmStatAvailable(vmStat)).toBe(262144 * 16384);
  expect(
    availableMemoryBytes({ platform: "linux", readFile: () => "MemAvailable: 4194304 kB\n" }),
  ).toBe(4 * GIB);
  expect(availableMemoryBytes({ platform: "darwin", vmStat: () => vmStat })).toBe(262144 * 16384);
});

test("Given available and total RAM, When fanoutConcurrencyAdvice runs, Then a 16 GiB machine with 10 GiB free recommends 4 agents (under 8) and never drops below 1", () => {
  const mid = fanoutConcurrencyAdvice({ totalBytes: 16 * GIB, availableBytes: 10 * GIB });
  expect(mid.recommended).toBe(4);
  expect(mid.line).toBe(
    "memory: 10.0 GiB available of 16.0 GiB; recommended concurrency: up to 4 parallel agents (~2 GiB each)",
  );

  const tight = fanoutConcurrencyAdvice({ totalBytes: 8 * GIB, availableBytes: 2.5 * GIB });
  expect(tight.recommended).toBe(1);
  expect(tight.line).toContain("up to 1 parallel agent (");
});

test("Given a repository, When workit fanout worktree create runs, Then both text and JSON output report free memory and recommended concurrency", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-fanout-mem-")));
  dirs.push(root);
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: 30_000 });
    if (r.status !== 0) throw new Error(r.stderr);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Workit Test");
  git("config", "commit.gpgsign", "false");
  writeFileSync(path.join(root, "a.txt"), "hi\n");
  git("add", ".");
  git("commit", "-qm", "base");

  let stdout = "";
  const code = await main(
    ["fanout", "worktree", "create", "slice-a", "--branch", "feature/slice-a"],
    {
      cwd: root,
      env: { ...process.env, PATH: process.env.PATH ?? "", WORKIT_SESSION_ID: "lead-1" },
      stdout: (text) => void (stdout += text),
      stderr: () => {},
    },
  );
  expect(code).toBe(0);
  expect(stdout).toContain("WORKTREE: ");
  expect(stdout).toMatch(
    /memory: \d+\.\d GiB available of \d+\.\d GiB; recommended concurrency: up to \d+ parallel agent/u,
  );

  let jsonOut = "";
  const codeJson = await main(
    ["fanout", "worktree", "create", "slice-a", "--branch", "feature/slice-a", "--json"],
    {
      cwd: root,
      env: { ...process.env, PATH: process.env.PATH ?? "", WORKIT_SESSION_ID: "lead-1" },
      stdout: (text) => void (jsonOut += text),
      stderr: () => {},
    },
  );
  expect(codeJson).toBe(0);
  const parsed = JSON.parse(jsonOut);
  expect(parsed.data.memory.recommended).toBeGreaterThanOrEqual(1);
  expect(parsed.data.memory.availableBytes).toBeGreaterThan(0);
});
