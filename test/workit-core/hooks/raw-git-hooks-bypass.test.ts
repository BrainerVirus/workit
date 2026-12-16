// #1200: a raw commit, merge or push that skips the repository's git hooks
// (`-c core.hooksPath=…` however spelled, `--no-verify`) is refused inside a
// Workit workspace, naming the workit verb that runs the hooks.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { tempRoot } from "./hook-fixtures";

setDefaultTimeout(process.platform === "win32" ? 60_000 : 30_000);

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => {
  const run = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 20_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
};

/** A checkout on feature/x; `store` makes it a Workit workspace. */
const repo = (store = true) => {
  const root = tempRoot("workit-hooks-bypass-");
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-q", "--allow-empty", "-m", "init");
  git(root, "checkout", "-q", "-b", "feature/x");
  if (store) mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  return root;
};

type ClaudeOut = {
  hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
};
let sessions = 0;
const judge = (cwd: string, command: string) =>
  (
    dispatchHook(claudeCodeAdapter, {
      hook_event_name: "PreToolUse",
      session_id: `s-bypass-${++sessions}`,
      cwd,
      tool_name: "Bash",
      tool_input: { command },
    }).json as ClaudeOut
  ).hookSpecificOutput;

test("Given git -c core.hooksPath=/dev/null commit -q --no-edit, When the hook judges it, Then it is refused and the refusal names workit git commit and workit git merge", () => {
  const root = repo();
  const out = judge(root, "git -c core.hooksPath=/dev/null commit -q --no-edit");
  expect(out?.permissionDecision).toBe("deny");
  expect(out?.permissionDecisionReason).toContain("core.hooksPath=/dev/null");
  expect(out?.permissionDecisionReason).toContain("workit git commit");
  expect(out?.permissionDecisionReason).toContain("workit git merge --continue");
});

test("Given each spelling of core.hooksPath on a hooked subcommand, When judged, Then every one is refused", () => {
  const root = repo();
  for (const command of [
    "git -c core.hooksPath=/dev/null merge origin/main",
    "git -C . -c Core.HooksPath=x push",
    "git -c color.ui=never -c core.hookspath= cherry-pick abc123",
    "git --config-env core.hooksPath=EMPTY revert HEAD",
    "git --config-env=core.hooksPath=EMPTY am 0001.patch",
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
    "env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git push",
    "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath'='/dev/null'\" && git commit -m x",
    "git config core.hooksPath /dev/null && git commit -m x",
    "bash -c 'git -c core.hooksPath=/dev/null commit -m x'",
  ]) {
    const out = judge(root, command);
    expect(out?.permissionDecision, command).toBe("deny");
    expect(out?.permissionDecisionReason, command).toContain("skips the repository's git hooks");
  }
});

test("Given git commit --no-verify -m x and git push --no-verify, When judged, Then both are refused; git -c color.ui=never status stays allowed", () => {
  const root = repo();
  for (const [command, verb] of [
    ["git commit --no-verify -m x", "workit git commit"],
    ["git commit -qn -m x", "workit git commit"],
    ["git commit -nm x", "workit git commit"],
    ["git commit --no-verif -m x", "workit git commit"],
    ["git push --no-verify", "workit git push"],
    ["git push --no-verify origin feature/x", "workit git push"],
    ["git merge --no-verify origin/main", "workit git merge"],
  ] as const) {
    const out = judge(root, command);
    expect(out?.permissionDecision, command).toBe("deny");
    expect(out?.permissionDecisionReason, command).toContain(verb);
  }
  for (const command of [
    "git -c color.ui=never status",
    "git -c core.hooksPath=/dev/null status",
    "git commit -m -n",
    "git commit --no-verify --verify -m x",
    "git commit -m 'skip --no-verify next time'",
    "git log --no-verify",
  ]) {
    expect(judge(root, command)?.permissionDecision, command).not.toBe("deny");
  }
});

// Decision 420f3463 items 1 and 3 (#1206 verifier gaps): a config write of
// core.hooksPath in any scope, and pull/rebase under an override, skip hooks too.
test.each([
  ["git config core.hooksPath /x"],
  ["git config --global core.hooksPath /x"],
  ["git config --system core.hooksPath /x"],
  ["git config --local Core.HooksPath /dev/null"],
  ["git config set core.hooksPath /x"],
  ["git config --file .git/config core.hooksPath /x"],
])("Given `%s`, When the hook judges it, Then it is refused naming core.hooksPath", (command) => {
  const out = judge(repo(), command);
  expect(out?.permissionDecision).toBe("deny");
  expect(out?.permissionDecisionReason).toContain("core.hooksPath");
  expect(out?.permissionDecisionReason).toContain("skips the repository's git hooks");
});

test.each([
  ["git config --unset core.hooksPath"],
  ["git config --global --unset-all core.hooksPath"],
  ["git config unset core.hooksPath"],
  ["git config --get core.hooksPath"],
  ["git config core.hooksPath"],
  ["git config user.name x"],
])("Given `%s`, When the hook judges it, Then it is allowed", (command) => {
  expect(judge(repo(), command)?.permissionDecision).not.toBe("deny");
});

test.each([
  ["git -c core.hooksPath=/x pull", "git pull"],
  ["git -c core.hooksPath=/x rebase origin/main", "git rebase"],
  [`GIT_CONFIG_PARAMETERS="'core.hookspath'='/x'" git rebase origin/main`, "git rebase"],
  ["git pull --no-verify", "git pull"],
  ["git rebase --no-verify origin/main", "git rebase"],
])("Given `%s`, When the hook judges it, Then it is refused naming %s", (command, verb) => {
  const out = judge(repo(), command);
  expect(out?.permissionDecision).toBe("deny");
  expect(out?.permissionDecisionReason).toContain(verb);
  expect(out?.permissionDecisionReason).toContain("skips the repository's git hooks");
});

test.each([
  ["git pull"],
  ["git rebase origin/main"],
  ["git -c user.name=x commit -m x"],
  ["git -c user.name=x pull"],
])("Given `%s`, When the hook judges it, Then it is not refused as a hooks skip", (command) => {
  expect(judge(repo(), command)?.permissionDecisionReason ?? "").not.toContain(
    "skips the repository's git hooks",
  );
});

test("Given a git alias that skips the hooks, When judged in a Workit workspace, Then the expansion is refused", () => {
  const root = repo();
  git(root, "config", "alias.ci", "commit --no-verify");
  const out = judge(root, "git ci -m x");
  expect(out?.permissionDecision).toBe("deny");
  expect(out?.permissionDecisionReason).toContain("--no-verify");
});

test("Given a repository Workit does not manage, When a hook-skipping commit is judged, Then it is left alone", () => {
  const root = repo(false);
  expect(judge(root, "git commit --no-verify -m x")?.permissionDecision).not.toBe("deny");
});
