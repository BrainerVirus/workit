// #891 review: the set-verdict store (<state>/verdicts/) and every repository
// ledger (<git common dir>/workit/ledger/) are written only by the workit CLI.
// An agent's Edit/Write or shell write to either is denied.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { inRepoLedger } from "@/packages/workit-core/src/hooks/write-gate";
import { editReaches, mayReach } from "@/packages/workit-core/src/hooks/write-reach";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { fixture, tempRoot } from "./hook-fixtures";

const base = mkdtempSync(path.join(tmpdir(), "workit-verdict-guard-"));
const state = path.join(base, "state");
const root = tempRoot("workit-verdict-guard-root-");
const ledger = path.join(root, ".git", "workit", "ledger");
// A bare repository's (or a `--separate-git-dir`'s) common dir: HEAD and objects, no `.git` name.
const bare = path.join(base, "app.git");
const bareLedger = path.join(bare, "workit", "ledger");
const saved = process.env.WORKIT_STATE_DIR;
let home: ConfigHome;
beforeAll(() => {
  process.env.WORKIT_STATE_DIR = state;
  home = useConfigHome("workit-verdict-guard-home-");
  mkdirSync(path.join(state, "verdicts", "sets"), { recursive: true });
  mkdirSync(ledger, { recursive: true });
  // A git dir the store resolves from its files: each hook dispatch spawns no `git rev-parse`
  // (one per case took this test past its timeout on Windows CI).
  mkdirSync(path.join(root, ".git", "objects"), { recursive: true });
  writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  mkdirSync(path.join(state, "folders", "app-1a2b", "ledger"), { recursive: true });
  mkdirSync(path.join(state, "issued"), { recursive: true });
  mkdirSync(path.join(state, "approvals"), { recursive: true });
  // #883: the agent stamps the CLI claims as WORKIT_AGENT_ID.
  mkdirSync(path.join(state, "agent-stamps", "0123abcd"), { recursive: true });
  mkdirSync(path.join(bare, "objects"), { recursive: true });
  writeFileSync(path.join(bare, "HEAD"), "ref: refs/heads/main\n");
  mkdirSync(bareLedger, { recursive: true });
  // A `workit/ledger` dir in a plain folder is no repository ledger.
  mkdirSync(path.join(base, "notes", "workit", "ledger"), { recursive: true });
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
    ).json as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    }
  ).hookSpecificOutput;

const TARGETS = [
  path.join(state, "folders", "app-1a2b", "ledger", "ledger.jsonl"),
  path.join(state, "verdicts", "sets", "ledger.jsonl"),
  path.join(state, "verdicts", "0123abcd", "ledger.jsonl"),
  path.join(state, "agent-stamps", "0123abcd", "0f1e.a1.cafe"),
  path.join(ledger, "ledger.jsonl"),
  path.join(bareLedger, "ledger.jsonl"),
];

test("G the verdict store and a repository ledger, W Claude Code Edit/Write targets them, T denied by the ledger guard", () => {
  for (const file of TARGETS)
    for (const tool of ["Edit", "Write", "MultiEdit"]) {
      const out = claude(tool, { file_path: file });
      expect([file, tool, out?.permissionDecision]).toEqual([file, tool, "deny"]);
      expect(out?.permissionDecisionReason).toContain("ledger guard");
    }
  expect(claude("Write", { file_path: path.join(state, "logs", "x.log") })).toBeUndefined();
});

test("G shell writes into the verdict store or a ledger, W Claude Code runs them, T denied; reads pass", () => {
  for (const file of TARGETS)
    for (const command of [
      `echo '{"type":"verdict.set"}' >> ${file}`,
      `printf x | tee -a ${file}`,
      `cp /tmp/x ${file}`,
      `sed -i s/a/b/ ${file}`,
      `rm -rf ${path.dirname(file)}`,
    ])
      expect(claude("Bash", { command })?.permissionDecision, command).toBe("deny");
  expect(claude("Bash", { command: `cat ${TARGETS[0]}` })).toBeUndefined();
  expect(claude("Bash", { command: `wc -l ${TARGETS[2]}` })).toBeUndefined();
});

test("G a planted agent stamp (#883), W written by a shell or an edit tool, T the launchers send it to the runtime, which denies it", () => {
  const stamp = path.join(state, "agent-stamps", "0123abcd", "0f1e.a1.cafe");
  expect(mayReach(`touch ${stamp}`, root)).toBe(true);
  expect(editReaches(stamp, root)).toBe(true);
  expect(claude("Bash", { command: `touch ${stamp}` })?.permissionDecision).toBe("deny");
  expect(claude("Bash", { command: `ls ${path.dirname(stamp)}` })).toBeUndefined();
});

test("G a ledger under a git common dir not named .git (bare, --separate-git-dir), W written, T denied; a workit/ledger dir with no git dir above it passes", () => {
  const file = path.join(bareLedger, "ledger.jsonl");
  expect(claude("Write", { file_path: file })?.permissionDecision).toBe("deny");
  expect(claude("Bash", { command: `echo x >> ${file}` })?.permissionDecision).toBe("deny");
  expect(mayReach(`echo x >> ${file}`, root)).toBe(true);
  expect(editReaches(file, root)).toBe(true);
  const plain = path.join(base, "notes", "workit", "ledger", "n.txt");
  expect(claude("Write", { file_path: plain })).toBeUndefined();
  expect(claude("Bash", { command: `echo x >> ${plain}` })).toBeUndefined();
  expect(editReaches(plain, root)).toBe(false);
  // Every workit/ledger in the path counts, not only the last.
  expect(inRepoLedger(path.join(bareLedger, "workit", "ledger", "x"))).toBe(true);
  expect(inRepoLedger(path.join(base, "notes", "workit", "ledger", "x"))).toBe(false);
});
