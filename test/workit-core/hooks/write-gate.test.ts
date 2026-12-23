// S17: the before-write gate. With no writer lease, a branch task's unmet
// before-write requirements deny writes where the host has a pre-write hook,
// with the exact unblock, and allow them once the requirement is met. Hosts
// without a write hook say the gate is advisory.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TaskStore, WorkitCore } from "@/packages/workit-core/src/core";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
  shellWrites,
} from "@/packages/workit-core/src/hooks/index";
import { recordDecision } from "@/packages/workit-core/src/ledger";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";
import { fixture, tempRoot } from "./hook-fixtures";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

/** A git checkout on feature/x whose branch task carries `judgment`. */
const judged = (judgment: Record<string, unknown>) => {
  const root = tempRoot("workit-write-gate-");
  roots.push(root);
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root });
  git("init", "-q", "-b", "feature/x");
  git("commit", "-q", "--allow-empty", "-m", "init");
  mkdirSync(path.join(root, "src"));
  const core = new WorkitCore(new TaskStore(root), {
    root,
    caller: { host: "workit_cli", actor: "cli" },
    capabilities: [],
    constraints: [],
    now: "2026-01-01T00:00:00Z",
  });
  const assessed = core.policy({ action: "assess", ...judgment });
  if (!assessed.ok) throw new Error(assessed.error);
  return { root, core };
};

const claude = (root: string, toolName: string, toolInput: Record<string, unknown>) =>
  dispatchHook(
    claudeCodeAdapter,
    fixture("claude-code", "pre-tool-use-write", root, {
      tool_name: toolName,
      tool_input: toolInput,
    }),
  ).json as {
    hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
  };

const opencode = (root: string, action: string, resources: string[]) => {
  const event = { action, resources, effect: "allow", message: undefined as string | undefined };
  evaluateShellPermission(root, event);
  return event;
};

const decide = (root: string) =>
  expect(
    recordDecision(
      { cwd: root, actor: { host: "workit_cli", session: "lead", agentId: null } },
      { what: "option A", why: "the user picked A" },
    ).ok,
  ).toBe(true);

test("G an open product choice, W Claude Code edits code, T denied with the decision unblock until the decision is recorded", () => {
  const { root } = judged({ productChoiceOpen: "yes" });
  const denied = claude(root, "Write", { file_path: "src/a.ts", content: "x" });
  expect(denied.hookSpecificOutput?.permissionDecision).toBe("deny");
  expect(denied.hookSpecificOutput?.permissionDecisionReason).toContain(
    'workit ledger decision "<choice>" --why "<reason>"',
  );
  for (const tool of ["Edit", "MultiEdit"])
    expect(
      claude(root, tool, { file_path: "src/a.ts" }).hookSpecificOutput?.permissionDecision,
    ).toBe("deny");
  // Shell writes are gated too; reads and Workit's own commands are not.
  expect(
    claude(root, "Bash", { command: "echo x > src/a.ts" }).hookSpecificOutput?.permissionDecision,
  ).toBe("deny");
  expect(claude(root, "Bash", { command: "ls -la src" }).hookSpecificOutput).toBeUndefined();
  expect(
    claude(root, "Bash", { command: 'workit ledger decision "a > b" --why "c"' })
      .hookSpecificOutput,
  ).toBeUndefined();
  // Plans, docs and Markdown stay writable.
  expect(
    claude(root, "Write", { file_path: "docs/plans/x.ts" }).hookSpecificOutput,
  ).toBeUndefined();
  expect(claude(root, "Write", { file_path: "NOTES.md" }).hookSpecificOutput).toBeUndefined();
  decide(root);
  expect(claude(root, "Write", { file_path: "src/a.ts" }).hookSpecificOutput).toBeUndefined();
});

test("G a needed plan, W OpenCode edits code, T denied with the plan unblock until the plan is recorded", () => {
  const { root, core } = judged({ needsPlan: true });
  const denied = opencode(root, "edit", ["src/a.ts"]);
  expect(denied.effect).toBe("deny");
  expect(denied.message).toContain("workit policy assess --ref <path>");
  expect(opencode(root, "shell", ["sed -i s/a/b/ src/a.ts"]).effect).toBe("deny");
  expect(opencode(root, "shell", ["git status"]).effect).toBe("allow");
  expect(opencode(root, "edit", ["docs/plan.md"]).effect).toBe("allow");
  writeFileSync(path.join(root, "docs-plan.md"), "# plan\n");
  // A ref to a missing file does not count; an existing one does.
  expect(core.policy({ action: "assess", refs: ["docs/missing.md"] }).ok).toBe(true);
  expect(opencode(root, "edit", ["src/a.ts"]).effect).toBe("deny");
  expect(core.policy({ action: "assess", refs: "docs-plan.md" }).ok).toBe(true);
  expect(opencode(root, "edit", ["src/a.ts"]).effect).toBe("allow");
});

test("G a high-risk judgment, T Claude Code denies code writes before a plan; trivial work is never gated", () => {
  const { root } = judged({ riskTier: "high" });
  const denied = claude(root, "Write", { file_path: "src/a.ts", content: "x" });
  expect(denied.hookSpecificOutput?.permissionDecision).toBe("deny");
  expect(denied.hookSpecificOutput?.permissionDecisionReason).toContain("plan");
  expect(claude(root, "Write", { file_path: "docs/plan.md" }).hookSpecificOutput).toBeUndefined();
  const trivial = judged({ riskTier: "trivial", behaviorChange: true });
  expect(
    claude(trivial.root, "Write", { file_path: "src/a.ts" }).hookSpecificOutput,
  ).toBeUndefined();
});

test("G an open product choice, W an OpenCode write names no file, T it is gated as an unknown target", () => {
  const { root } = judged({ productChoiceOpen: "yes" });
  expect(opencode(root, "edit", []).effect).toBe("deny");
  expect(opencode(root, "edit", ["docs/notes.md"]).effect).toBe("allow");
});

const codexPatch = (root: string, patch?: string) =>
  dispatchHook(
    codexAdapter,
    fixture(
      "codex",
      "pre-tool-use-apply-patch",
      root,
      patch ? { tool_input: { command: patch } } : {},
    ),
    {},
  ).json as {
    hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
  };

test("G an open product choice, W Codex apply_patch edits code, T denied with the decision unblock; docs stay writable and the session claims no advisory gate", () => {
  const { root } = judged({ productChoiceOpen: "yes" });
  const start = dispatchHook(codexAdapter, fixture("codex", "session-start", root), {}).json as {
    hookSpecificOutput?: { additionalContext?: string };
  };
  expect(start.hookSpecificOutput?.additionalContext).not.toContain("advisory here");
  const denied = codexPatch(root);
  expect(denied.hookSpecificOutput?.permissionDecision).toBe("deny");
  expect(denied.hookSpecificOutput?.permissionDecisionReason).toContain(
    'workit ledger decision "<choice>" --why "<reason>"',
  );
  // A rename into src/ is a code write even when the source is a doc.
  expect(
    codexPatch(
      root,
      "*** Begin Patch\n*** Update File: docs/a.md\n*** Move to: src/a.ts\n*** End Patch\n",
    ).hookSpecificOutput?.permissionDecision,
  ).toBe("deny");
  expect(
    codexPatch(root, "*** Begin Patch\n*** Add File: docs/notes.md\n+x\n*** End Patch\n")
      .hookSpecificOutput?.permissionDecision,
  ).toBeUndefined();
  // Edit and Write are Codex matcher aliases; were they sent as names, they gate the same.
  for (const tool_name of ["Edit", "Write"])
    expect(
      (
        dispatchHook(
          codexAdapter,
          fixture("codex", "pre-tool-use-apply-patch", root, { tool_name }),
          {},
        ).json as { hookSpecificOutput?: { permissionDecision?: string } }
      ).hookSpecificOutput?.permissionDecision,
      tool_name,
    ).toBe("deny");
  // Codex trims patch lines, so an indented header still writes src/a.ts; a
  // body with no readable header has unknown targets. Both are gated.
  for (const patch of [
    "*** Begin Patch\n  *** Add File: src/a.ts\n+x\n*** End Patch\n",
    "\t*** Begin Patch\n\t*** Update File: src/a.ts\n@@\n-a\n+b\n\t*** End Patch\n",
    "not a patch at all",
    "*** Begin Patch\n*** End Patch\n",
  ])
    expect(codexPatch(root, patch).hookSpecificOutput?.permissionDecision, patch).toBe("deny");
  expect(
    codexPatch(root, "*** Begin Patch\n   *** Add File: docs/notes.md\n+x\n*** End Patch\n")
      .hookSpecificOutput?.permissionDecision,
  ).toBeUndefined();
  decide(root);
  expect(codexPatch(root).hookSpecificOutput?.permissionDecision).toBeUndefined();
});

test("G an open product choice, W a Codex shell command writes a source file, T it is denied; reads and doc writes pass", () => {
  const { root } = judged({ productChoiceOpen: "yes" });
  const shell = (command: string) =>
    (
      dispatchHook(
        codexAdapter,
        fixture("codex", "pre-tool-use-bash", root, { tool_input: { command } }),
        {},
      ).json as { hookSpecificOutput?: { permissionDecision?: string } }
    ).hookSpecificOutput?.permissionDecision;
  for (const command of ["echo x > src/a.ts", "sed -i 's/a/b/' src/a.ts"])
    expect(shell(command), command).toBe("deny");
  for (const command of ["cat src/a.ts", "echo x > docs/notes.md"])
    expect(shell(command), command).toBeUndefined();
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
/** Commands the before-write gate reads as it did before the registry guard got its own reading (#1280). */
const UNCHANGED = [
  `if true; then rm ${SOURCE}; fi`,
  `{ rm -f ${LOCAL}; }`,
  `S=${SCRATCH}; for p in a b; do mkdir -p $S/$p; done`,
];

test("G keywords, braces and an unquoted Windows path, W shellWrites reads them, T its result is the before-write gate's own, on Windows too", () => {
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

test("G an open product choice, W a command starts with a keyword or a brace, T Claude Code, Codex and OpenCode let it through; a plain write stays denied", () => {
  const hosts: Record<string, (root: string, command: string) => string> = {
    "Claude Code": (root, command) =>
      claude(root, "Bash", { command }).hookSpecificOutput?.permissionDecision ?? "allow",
    Codex: (root, command) =>
      (
        dispatchHook(
          codexAdapter,
          fixture("codex", "pre-tool-use-bash", root, { tool_input: { command } }),
          {},
        ).json as { hookSpecificOutput?: { permissionDecision?: string } }
      ).hookSpecificOutput?.permissionDecision ?? "allow",
    OpenCode: (root, command) => opencode(root, "shell", [command]).effect,
  };
  for (const [host, run] of Object.entries(hosts)) {
    // A checkout each: a second host in one is another live session, refused on Windows.
    const { root } = judged({ productChoiceOpen: "yes" });
    for (const command of UNCHANGED)
      expect(run(root, command), `${host}: ${command}`).toBe("allow");
    for (const command of ["rm src/core.ts", "echo x > C:\\x\\y"])
      expect(run(root, command), `${host}: ${command}`).toBe("deny");
  }
});

test("the gate never blocks its own unblock path, files outside the checkout, or Markdown/docs/plans; it does gate .txt and nested docs dirs", () => {
  const { root } = judged({ productChoiceOpen: true, needsPlan: true });
  const bash = (command: string) =>
    claude(root, "Bash", { command }).hookSpecificOutput?.permissionDecision ?? "allow";
  const write = (file_path: string) =>
    claude(root, "Write", { file_path }).hookSpecificOutput?.permissionDecision ?? "allow";
  expect(bash('workit ledger decision "A" --why "user"')).toBe("allow");
  expect(bash("mkdir -p docs/plans && echo '# plan' > docs/plans/x.md")).toBe("allow");
  expect(bash("echo x > /tmp/scratch.txt")).toBe("allow");
  expect(bash("git commit -m wip")).toBe("allow");
  expect(write(path.join(tmpdir(), "outside.ts"))).toBe("allow");
  expect(write("plans/rollout.ts")).toBe("allow");
  expect(write("notes.txt")).toBe("deny");
  expect(write("src/docs/a.ts")).toBe("deny");
  expect(bash("cp src/a.ts src/b.ts")).toBe("deny");
});

test("G a needed plan, W an approved limitation waives it, T the write gate clears as close-time evaluation does", () => {
  const { root, core } = judged({ needsPlan: true });
  expect(opencode(root, "edit", ["src/a.ts"]).effect).toBe("deny");
  const plan = core.policy({ action: "explain" });
  if (!plan.ok || !plan.data) throw new Error("explain failed");
  const requirement = plan.data.requirements.find((item) => item.ruleId === "plan")!;
  expect(
    core.decision({
      action: "record",
      purpose: "limitation",
      response: "approved",
      presented: "Skip the written plan for this one?",
      requirementIds: [requirement.id],
    }).ok,
  ).toBe(true);
  expect(opencode(root, "edit", ["src/a.ts"]).effect).toBe("allow");
});

test("G a long-lived host, W the cited plan file appears without a new revision, T the cached gate re-reads it", () => {
  const { root, core } = judged({ needsPlan: true, refs: ["docs-plan.txt"] });
  expect(opencode(root, "edit", ["src/a.ts"]).effect).toBe("deny");
  writeFileSync(path.join(root, "docs-plan.txt"), "plan\n");
  expect(opencode(root, "edit", ["src/a.ts"]).effect).toBe("allow");
  // The cited plan itself is writable even though .txt is not exempt.
  void core;
  rmSync(path.join(root, "docs-plan.txt"));
  expect(opencode(root, "edit", ["docs-plan.txt"]).effect).toBe("allow");
});

test("G a checkout reached through a symlink (macOS /var → /private/var), T in-checkout edits stay gated and outside ones do not", () => {
  const { root } = judged({ productChoiceOpen: true });
  const link = path.join(tmpdir(), `workit-link-${process.pid}-${Date.now()}`);
  symlinkSync(root, link, "dir");
  roots.push(link);
  expect(opencode(link, "edit", [path.join(link, "src", "a.ts")]).effect).toBe("deny");
  expect(opencode(link, "edit", ["src/new/b.ts"]).effect).toBe("deny");
  expect(opencode(root, "edit", [path.join(link, "src", "a.ts")]).effect).toBe("deny");
  expect(opencode(link, "edit", [path.join(root, "docs", "x.md")]).effect).toBe("allow");
  expect(opencode(link, "edit", [path.join(tmpdir(), "elsewhere", "c.ts")]).effect).toBe("allow");
});
