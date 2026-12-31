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
import {
  inRepoLedger,
  underConfig,
  underRegistry,
  literalWrites,
} from "@/packages/workit-core/src/hooks/write-gate";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { fixture } from "./hook-fixtures";

const tmp = realpathSync.native(mkdtempSync(path.join(tmpdir(), "workit-ledger-guard-")));
const repo = path.join(tmp, "repo");
const state = path.join(tmp, "state");
const ledger = path.join(repo, ".git", "workit", "ledger");
const saved = process.env.WORKIT_STATE_DIR;
const savedTmp = process.env.TMP;
let home: ConfigHome;
beforeAll(() => {
  process.env.WORKIT_STATE_DIR = state;
  // The system's own TMP holds this test's state dir: `$TMP` below is some other folder.
  delete process.env.TMP;
  home = useConfigHome("workit-ledger-guard-home-");
  spawnSync("git", ["init", "-q", "-b", "feature/x", repo], { timeout: 30_000 });
  mkdirSync(ledger, { recursive: true });
  writeFileSync(path.join(ledger, "ledger.jsonl"), "{}\n");
});
afterAll(() => {
  home.restore();
  if (savedTmp !== undefined) process.env.TMP = savedTmp;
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

test("Given one edit command Workit cannot read, When the same call writes a ledger, Then the known write is refused", () => {
  const file = sh(path.join(ledger, "ledger.jsonl"));
  for (const command of [
    `git apply x.patch && echo x >> ${file}`,
    `rm ${file}; patch -p1 < x.patch`,
  ])
    expect(refusal("Bash", { command }), command).toContain("ledger guard");
});

test("Given a write inside braces or after a shell keyword, When it names a ledger, Then it is refused", () => {
  const file = sh(path.join(ledger, "ledger.jsonl"));
  for (const command of [
    `{ rm -f ${file}; }`,
    `if rm ${file}; then echo ok; fi`,
    `if true; then cp a ${file}; else rm ${file}; fi`,
    `if true; then echo ok; else rm ${file}; fi`,
    `for f in a b; do cp $f ${file}; done`,
  ])
    expect(refusal("Bash", { command }), command).toContain("ledger guard");
});

test("Given the home dir spelled ~, $HOME or ${HOME}, quoted or not, When a shell write names the grants file under it, Then it is refused", () => {
  const prior = process.env.HOME;
  process.env.HOME = path.dirname(home.configDir);
  try {
    const rest = `/${path.basename(home.configDir)}/workspaces.json`;
    for (const at of [
      `~${rest}`,
      `$HOME${rest}`,
      `\${HOME}${rest}`,
      `"$HOME${rest}"`,
      `"\${HOME}"${rest}`,
    ])
      expect(refusal("Bash", { command: `cp a.json ${at}` }), at).toContain("config guard");
  } finally {
    if (prior === undefined) delete process.env.HOME;
    else process.env.HOME = prior;
  }
});

test("Given a Windows path with backslashes, unquoted or quoted, in Git Bash or PowerShell, When a command writes it, Then its registry is found; a read or a neighbour is none", () => {
  const winState = "C:\\Users\\RUNNER~1\\st";
  const config = "C:\\Users\\RUNNER~1\\AppData\\Roaming\\workit";
  const found = (command: string, dialect: "posix" | "powershell") =>
    literalWrites(command, dialect, ["C:\\w"], "win32")
      .map(
        (file) =>
          underRegistry(winState, "C:\\w", file, "win32") ??
          (inRepoLedger(file) ? "ledger" : null) ??
          (underConfig(config, "C:\\w", file, "win32") ? "grants" : null),
      )
      .find(Boolean) ?? null;
  const files: Array<[file: string, registry: string | null]> = [
    [`${winState}\\issued\\x`, "issued"],
    [`${winState}\\approvals/grants/a.json`, "approvals"],
    [`${winState}\\verdicts\\sets\\ledger.jsonl`, "ledger"],
    [`${winState}\\folders\\app-1a2b\\ledger\\ledger.jsonl`, "ledger"],
    ["C:\\repo\\.git\\workit\\ledger\\ledger.jsonl", "ledger"],
    [`${config}\\workspaces.json`, "grants"],
    [`${config.toLowerCase()}\\Workspaces.json.SEAL`, "grants"],
    [`${config}\\youtrack.json`, null],
    [`${winState}\\folders\\app-1a2b\\tasks\\note.txt`, null],
  ];
  for (const [file, registry] of files) {
    for (const word of [file, `"${file}"`]) {
      for (const command of [`echo x > ${word}`, `cp x.json ${word}`, `rm -rf ${word}`])
        expect(found(command, "posix"), command).toBe(registry as never);
      for (const command of [`echo x > ${word}`, `Set-Content -Path ${word} -Value x`])
        expect(found(command, "powershell"), command).toBe(registry as never);
    }
    for (const command of [`cat ${file}`, `cp ${file} backup.json`])
      expect(found(command, "posix"), command).toBeNull();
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
    'rm -rf "$TMP"',
    "rm -rf $T",
    'mv "$TMP/a" "$TMP/b"',
    "rm -rf /tmp/workit-scratch-dir",
    "d=$(mktemp -d); rm -rf $d",
    `python3 - <<'EOF'\nimport sqlite3\nsqlite3.connect("file:${sh(ledger)}/../store.db?mode=ro", uri=True)\nEOF`,
  ])
    expect(refusal("Bash", { command }), command).toBeNull();
});

test("Given literal `.git/workit` removal, When rm targets it directly, Then ledger guard still blocks it", () => {
  for (const command of [
    "rm -rf .git/workit",
    `rm -rf ${sh(path.join(repo, ".git", "workit"))}`,
    `mv ${sh(path.join(repo, ".git", "workit"))} /tmp/moved`,
  ])
    expect(refusal("Bash", { command }), command).toContain("ledger guard");
});

test("Given Git Bash on Windows, When a backslash quotes a letter instead of parting a path, Then the write is found in both readings", () => {
  const store = path.win32.resolve("C:\\s\\workit\\threads.db");
  const found = (command: string) =>
    literalWrites(command, "posix", ["C:\\s"], "win32").map((file) => path.win32.resolve(file));
  for (const command of [
    "c\\d workit && rm threads.db",
    "cd workit && r\\m threads.db",
    "rm C:\\s\\workit\\threads.db",
  ])
    expect(found(command), command).toContain(store);
});
