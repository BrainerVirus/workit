// Write-gate regression tests: the legacy no-plan / open-choice before-write
// gate was removed (keeping registry guards and the live-session guard), while
// shellWrites keeps recognizing working-tree edits accurately.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
  shellWrites,
} from "@/packages/workit-core/src/hooks/index";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";
import { legacyTask } from "../legacy-task";
import { fixture, tempRoot } from "./hook-fixtures";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const judged = () => {
  const root = tempRoot("workit-write-gate-");
  roots.push(root);
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root });
  git("init", "-q", "-b", "feature/x");
  git("commit", "-q", "--allow-empty", "-m", "init");
  mkdirSync(path.join(root, "src"));
  legacyTask(root);
  return { root };
};

test("Given a branch task with a legacy before-write requirement, When any host edits code, Then the removed before-write gate does not block it", () => {
  const { root } = judged();
  const claudeOut = dispatchHook(
    claudeCodeAdapter,
    fixture("claude-code", "pre-tool-use-write", root, {
      tool_name: "Write",
      tool_input: { file_path: "src/a.ts", content: "x" },
    }),
  ).json as { hookSpecificOutput?: { permissionDecision?: string } };
  expect(claudeOut.hookSpecificOutput?.permissionDecision).toBeUndefined();

  const codexOut = dispatchHook(
    codexAdapter,
    fixture("codex", "pre-tool-use-apply-patch", root, {}),
    {},
  ).json as { hookSpecificOutput?: { permissionDecision?: string } };
  expect(codexOut.hookSpecificOutput?.permissionDecision).toBeUndefined();

  const opencodeEvent = {
    action: "edit",
    resources: ["src/a.ts"],
    effect: "allow",
    message: undefined as string | undefined,
  };
  evaluateShellPermission(root, opencodeEvent);
  expect(opencodeEvent.effect).toBe("allow");
});

test("shell write recognition: working-tree edits only, with their targets; never quotes or history moves", () => {
  const cases: [string, string[] | null][] = [
    ["echo x > a.ts", ["a.ts"]],
    ["cat <<EOF >> b.ts\nhello > x\nEOF\nls", ["b.ts"]],
    ["sed -i 's/a/b/' a.ts", ["a.ts"]],
    ["rm -rf build", ["build"]],
    ["printf x | tee a.ts", ["a.ts"]],
    ["mkdir -p docs/plans && touch docs/plans/x.md", ["docs/plans", "docs/plans/x.md"]],
    ["cp a b /tmp/x", ["/tmp/x"]],
    ["git checkout -- f.ts", ["f.ts"]],
    ["git restore src/a.ts", ["src/a.ts"]],
    ["Set-Content -Path src/a.ts -Value x", ["src/a.ts"]],
    ["git apply fix.diff", null],
  ];
  for (const [command, targets] of cases)
    expect(shellWrites(command), command).toEqual({ writes: true, targets });
  for (const command of [
    "ls -la",
    "git status",
    "git commit -m 'x > y'",
    "git merge main",
    "git rebase origin/main",
    "git stash pop",
    "git checkout main",
    "bun test 2>&1",
    "echo hi >&2",
    "echo 'a > b'",
    "grep -r x src > /dev/null",
    'workit ledger decision "a > b" --why c',
  ])
    expect(shellWrites(command).writes, command).toBe(false);
});

const SCRATCH = "/tmp/x";
const SOURCE = "src/core.ts";
const LOCAL = "a";
const UNCHANGED = [
  `if true; then rm ${SOURCE}; fi`,
  `{ rm -f ${LOCAL}; }`,
  `S=${SCRATCH}; for p in a b; do mkdir -p $S/$p; done`,
];

test("G keywords, braces and an unquoted Windows path, W shellWrites reads them, T its result stays unchanged on Windows too", () => {
  const platform = process.platform;
  try {
    for (const name of [platform, "win32"]) {
      Object.defineProperty(process, "platform", { value: name });
      for (const command of UNCHANGED)
        expect(shellWrites(command), command).toEqual({ writes: false, targets: null });
      expect(shellWrites("echo x > C:\\x\\y")).toEqual({ writes: true, targets: ["C:xy"] });
    }
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
  }
});
