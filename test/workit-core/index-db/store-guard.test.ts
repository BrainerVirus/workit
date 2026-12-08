// #1061: only Workit writes its per-user stores. threads.db (docs/specs/threads.md)
// and index.db (docs/specs/index-db.md), with their -wal and -shm, are denied to
// an agent's edit or shell write the way workit.db is
// (test/workit-core/events-db/events-guard.test.ts); reads pass.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { fixture, tempRoot } from "../hooks/hook-fixtures";

const NAMES = [
  "threads.db",
  "threads.db-wal",
  "threads.db-shm",
  "index.db",
  "index.db-wal",
  "index.db-shm",
];

const base = mkdtempSync(path.join(tmpdir(), "workit-store-guard-"));
const state = path.join(base, "state");
const root = tempRoot("workit-store-guard-root-");
const saved = process.env.WORKIT_STATE_DIR;
let home: ConfigHome;
beforeAll(() => {
  process.env.WORKIT_STATE_DIR = state;
  home = useConfigHome("workit-store-guard-home-");
  mkdirSync(state, { recursive: true });
  for (const name of NAMES) writeFileSync(path.join(state, name), "");
  mkdirSync(path.join(root, ".git", "objects"), { recursive: true });
  writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
});
afterAll(() => {
  home.restore();
  if (saved === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = saved;
  rmSync(base, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

const claude = (toolName: string, toolInput: Record<string, unknown>) =>
  (
    dispatchHook(
      claudeCodeAdapter,
      fixture("claude-code", "pre-tool-use-write", root, {
        tool_name: toolName,
        tool_input: toolInput,
      }),
      { ...process.env, WORKIT_STATE_DIR: state },
    ).json as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    }
  ).hookSpecificOutput;

const TARGETS = NAMES.map((name) => path.join(state, name));

test("G threads.db and index.db with their -wal and -shm, W Claude Code Edit/Write targets them, T denied by the ledger guard", () => {
  for (const file of TARGETS)
    for (const tool of ["Edit", "Write"]) {
      const out = claude(tool, { file_path: file });
      expect([file, tool, out?.permissionDecision]).toEqual([file, tool, "deny"]);
      expect(out?.permissionDecisionReason).toContain("ledger guard");
    }
  // A neighbour that only shares the prefix is not a store.
  expect(claude("Write", { file_path: path.join(state, "threads.dbx") })).toBeUndefined();
});

test("G shell writes into threads.db* or index.db*, W Claude Code runs them, T denied; reads pass", () => {
  for (const file of TARGETS)
    for (const command of [
      `echo 1 >> ${file}`,
      `printf x | tee -a ${file}`,
      `cp /tmp/x ${file}`,
      `rm -f ${file}`,
      `sqlite3 ${file} 'DELETE FROM procs' > ${file}`,
    ])
      expect(claude("Bash", { command })?.permissionDecision, command).toBe("deny");
  for (const file of TARGETS) {
    expect(claude("Bash", { command: `wc -c ${file}` })).toBeUndefined();
    expect(claude("Bash", { command: `cat ${file}` })).toBeUndefined();
  }
});
