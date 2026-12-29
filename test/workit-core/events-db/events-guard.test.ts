// docs/specs/events-db.md: only Workit writes its event store and the
// hook-denial spool; an agent's edit or shell write to them is denied the way
// the verdict store's is (test/workit-core/hooks/verdict-store-guard.test.ts).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { fixture, tempRoot } from "../hooks/hook-fixtures";

const base = mkdtempSync(path.join(tmpdir(), "workit-events-guard-"));
const state = path.join(base, "state");
const root = tempRoot("workit-events-guard-root-");
const saved = process.env.WORKIT_STATE_DIR;
let home: ConfigHome;
beforeAll(() => {
  process.env.WORKIT_STATE_DIR = state;
  home = useConfigHome("workit-events-guard-home-");
  mkdirSync(path.join(state, "hook-denials"), { recursive: true });
  mkdirSync(path.join(state, "agent-handoffs"), { recursive: true });
  for (const name of [
    "workit.db",
    "workit.db-wal",
    "workit.db-shm",
    "hook-denials.spool",
    path.join("hook-denials", "0001765000000001-123-abcdef.jsonl"),
    path.join("agent-handoffs", "0001765000000001-123-abcdef.jsonl"),
  ])
    writeFileSync(path.join(state, name), "");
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

const TARGETS = [
  "workit.db",
  "workit.db-wal",
  "workit.db-shm",
  "hook-denials.spool",
  "hook-denials",
  path.join("hook-denials", "0001765000000001-123-abcdef.jsonl"),
  "agent-handoffs",
  path.join("agent-handoffs", "0001765000000001-123-abcdef.jsonl"),
].map((name) => path.join(state, name));

test("G the event store and the denial spool, W Claude Code Edit/Write targets them, T denied by the ledger guard", () => {
  for (const file of TARGETS)
    for (const tool of ["Edit", "Write"]) {
      const out = claude(tool, { file_path: file });
      expect([file, tool, out?.permissionDecision]).toEqual([file, tool, "deny"]);
      expect(out?.permissionDecisionReason).toContain("ledger guard");
    }
  expect(claude("Write", { file_path: path.join(state, "logs", "x.log") })).toBeUndefined();
});

test("G shell writes into the event store or the denial spool, W Claude Code runs them, T denied; reads pass", () => {
  for (const file of TARGETS)
    for (const command of [
      `echo 1 >> ${file}`,
      `printf x | tee -a ${file}`,
      `cp /tmp/x ${file}`,
      `rm -f ${file}`,
      `sqlite3 ${file} 'DELETE FROM runs' > ${file}`,
    ])
      expect(claude("Bash", { command })?.permissionDecision, command).toBe("deny");
  expect(claude("Bash", { command: `wc -c ${TARGETS[0]}` })).toBeUndefined();
  expect(claude("Bash", { command: `cat ${TARGETS[3]}` })).toBeUndefined();
});
