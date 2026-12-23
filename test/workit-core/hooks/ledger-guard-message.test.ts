// The registry guard (#1204): an edit tool, or a shell write to a literal path,
// on a ledger, a store or the grants file is refused with the command to use
// instead. Every other shell command passes: from 2026-12-09 to 2026-12-21 the
// shell walk it replaces refused 80 commands and stopped no real mistake.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { fixture } from "./hook-fixtures";

const tmp = realpathSync.native(mkdtempSync(path.join(tmpdir(), "workit-ledger-guard-")));
const repo = path.join(tmp, "repo");
const state = path.join(tmp, "state");
const ledger = path.join(repo, ".git", "workit", "ledger");
const saved = process.env.WORKIT_STATE_DIR;
let home: ConfigHome;
beforeAll(() => {
  process.env.WORKIT_STATE_DIR = state;
  home = useConfigHome("workit-ledger-guard-home-");
  spawnSync("git", ["init", "-q", "-b", "feature/x", repo], { timeout: 30_000 });
  mkdirSync(ledger, { recursive: true });
  writeFileSync(path.join(ledger, "ledger.jsonl"), "{}\n");
});
afterAll(() => {
  home.restore();
  if (saved === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = saved;
  rmSync(tmp, { recursive: true, force: true });
});

/** The guard's refusal of one Claude Code tool call in the repository, or null. */
const refusal = (tool_name: string, tool_input: Record<string, unknown>): string | null => {
  const out = dispatchHook(
    claudeCodeAdapter,
    fixture("claude-code", "pre-tool-use-write", repo, { tool_name, tool_input }),
  ).json as {
    hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
  };
  return out.hookSpecificOutput?.permissionDecision === "deny"
    ? (out.hookSpecificOutput.permissionDecisionReason ?? "")
    : null;
};
/** A path as a POSIX shell spells it. */
const sh = (file: string) => file.replaceAll("\\", "/");

const targets = (): Array<[file: string, guard: string, instead: string]> => [
  [path.join(ledger, "ledger.jsonl"), "ledger guard", "workit ledger"],
  [path.join(repo, ".git", "workit", "store.db"), "ledger guard", "workit ledger"],
  [path.join(state, "verdicts", "sets", "ledger.jsonl"), "ledger guard", "workit ledger"],
  [path.join(state, "approvals", "grants", "a.json"), "approvals guard", "workit approve"],
  [path.join(state, "issued", "s.json"), "issued-registry guard", "verifier or reviewer agent"],
  [path.join(home.configDir, "workspaces.json"), "config guard", "workit grant set"],
];

test("Given a ledger, a store, a state registry or the grants file, When an edit tool or a literal shell write names it, Then it is refused with what to use instead", () => {
  for (const [file, guard, instead] of targets()) {
    for (const [tool, input] of [
      ["Edit", { file_path: file, old_string: "a", new_string: "b" }],
      ["Write", { file_path: file, content: "x" }],
      ["Bash", { command: `echo x >> ${sh(file)}` }],
      ["Bash", { command: `cp a.json ${sh(file)}` }],
    ] as const) {
      const reason = refusal(tool, input);
      expect(reason, `${tool} ${JSON.stringify(input)}`).toContain(guard);
      expect(reason).toContain(instead);
    }
    expect(refusal("Bash", { command: `cat ${sh(file)}` }), file).toBeNull();
  }
});

test("Given a symlink to the ledger dir, When an edit tool writes through it, Then it is refused", () => {
  const link = path.join(tmp, "link");
  symlinkSync(ledger, link, process.platform === "win32" ? "junction" : "dir");
  expect(refusal("Write", { file_path: path.join(link, "ledger.jsonl") })).toContain(
    "ledger guard",
  );
});

test("Given the command shapes the shell walk refused by mistake, When they run, Then no guard refuses them", () => {
  const scratch = sh(path.join(tmp, "scratch"));
  for (const command of [
    `S=${scratch}; rm -rf $S; mkdir -p $S`,
    `D="${scratch}/sound"; rm -rf "$D"/*`,
    `S=${scratch}; rm -rf $S/copy; cp -r . $S/copy; cd $S/copy; rm -f .git`,
    `export HOME=${scratch}/home; mkdir -p $HOME/.config/workit`,
    `WORKIT_STATE_DIR=${scratch}/state workit ledger list`,
    `rm -rf ${scratch}`,
    "d=$(mktemp -d); rm -rf $d",
    `python3 - <<'EOF'\nimport sqlite3\nsqlite3.connect("file:${sh(ledger)}/../store.db?mode=ro", uri=True)\nEOF`,
  ])
    expect(refusal("Bash", { command }), command).toBeNull();
});
