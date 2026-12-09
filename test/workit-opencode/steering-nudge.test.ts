// OpenCode spends the raw-git nudge on the tool result (shell.after): a
// read-only gh/git command gets none.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { observeShellResult, type ShellAfterEvent } from "@/packages/workit-opencode/src/v2/shell";
import { tempRoot, withProtectedMain } from "@/test/workit-core/hooks/hook-fixtures";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const repo = () => {
  const root = tempRoot("workit-steering-nudge-");
  roots.push(root);
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  git("checkout", "-q", "-b", "feature/x");
  mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  return root;
};

let calls = 0;

/** What OpenCode's shell result carries after Workit observed it. */
const opencode = (root: string, command: string): string => {
  const event: ShellAfterEvent = {
    tool: "shell",
    sessionID: `oc-${++calls}`,
    id: `call-${calls}`,
    input: { command },
    status: "completed",
    result: { content: "ok" },
  };
  observeShellResult(root, event);
  return String(event.result?.content);
};

test("G OpenCode, W a read-only gh or git command, T its result carries no nudge", async () => {
  await withProtectedMain(() => {
    const root = repo();
    for (const command of ["gh pr view 4", "gh pr checks 4", "gh run list", "git status --short"]) {
      expect(opencode(root, command), command).toBe("ok");
    }
    // A routine raw push still reads the nudge where no brief said otherwise.
    expect(opencode(root, "git push -u origin feature/x")).toContain("workit git push");
  });
});
