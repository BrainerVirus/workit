// #1057 step 10: only Workit writes the per-clone store.db. It and its -wal,
// -shm and -journal, in a repository's `<git common dir>/workit` or a non-git
// folder's store, are denied to an agent's edit or shell write the way the
// ledger is (test/workit-core/index-db/store-guard.test.ts); reads pass.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { fixture, tempRoot } from "../../hooks/hook-fixtures";

const NAMES = ["store.db", "store.db-wal", "store.db-shm", "store.db-journal"];

const base = mkdtempSync(path.join(tmpdir(), "workit-clone-db-guard-"));
const state = path.join(base, "state");
const root = tempRoot("workit-clone-db-guard-root-");
const repoStore = path.join(root, ".git", "workit");
const folderStore = path.join(state, "folders", "notes-0123abcd");
const saved = process.env.WORKIT_STATE_DIR;
let home: ConfigHome;
beforeAll(() => {
  process.env.WORKIT_STATE_DIR = state;
  home = useConfigHome("workit-clone-db-guard-home-");
  mkdirSync(path.join(root, ".git", "objects"), { recursive: true });
  writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  for (const dir of [repoStore, folderStore]) {
    mkdirSync(dir, { recursive: true });
    for (const name of NAMES) writeFileSync(path.join(dir, name), "");
  }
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

const TARGETS = [repoStore, folderStore].flatMap((dir) =>
  NAMES.map((name) => path.join(dir, name)),
);

test("G store.db with its -wal, -shm and -journal, W Claude Code Edit/Write targets them, T denied by the ledger guard", () => {
  for (const file of TARGETS)
    for (const tool of ["Edit", "Write"]) {
      const out = claude(tool, { file_path: file });
      expect([file, tool, out?.permissionDecision]).toEqual([file, tool, "deny"]);
      expect(out?.permissionDecisionReason).toContain("ledger guard");
    }
  // A neighbour that only shares the prefix is not the store.
  expect(claude("Write", { file_path: path.join(repoStore, "store.dbx") })).toBeUndefined();
});

test.skipIf(process.platform === "win32")(
  "G a hard link in the repo to a folder store's store.db*, W Claude Code writes through it, T denied by the ledger guard",
  () => {
    for (const name of NAMES) {
      const link = path.join(root, `linked-${name}`);
      linkSync(path.join(folderStore, name), link);
      expect(claude("Write", { file_path: link })?.permissionDecision, name).toBe("deny");
      expect(claude("Bash", { command: `echo 1 >> ${link}` })?.permissionDecision, name).toBe(
        "deny",
      );
    }
  },
);

test("G shell writes into store.db*, W Claude Code runs them, T denied; reads pass", () => {
  for (const file of TARGETS)
    for (const command of [
      `echo 1 >> ${file}`,
      `printf x | tee -a ${file}`,
      `cp /tmp/x ${file}`,
      `rm -f ${file}`,
      `sqlite3 ${file} 'DELETE FROM blob' > ${file}`,
    ])
      expect(claude("Bash", { command })?.permissionDecision, command).toBe("deny");
  for (const file of TARGETS) {
    expect(claude("Bash", { command: `wc -c ${file}` })).toBeUndefined();
    expect(claude("Bash", { command: `cat ${file}` })).toBeUndefined();
  }
});
