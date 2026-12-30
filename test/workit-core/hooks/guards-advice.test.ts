// #1514: what only advises runs, with its line where the host can show one: a
// chain with heavy work, a branch name off the policy, a raw `gh pr edit` or
// `ready`. Their neighbours that a grant or a remote depends on still refuse,
// and so does a command nobody could read, where the hook is the only gate.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  antigravityAdapter,
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
} from "@/packages/workit-core/src/hooks/index";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";
import { observeShellResult, showNotes } from "@/packages/workit-opencode/src/v2/shell";
import { guardOf, payloadOf, verdictOf } from "@/scripts/replay-hooks";
import { fixture, tempRoot, withProtectedMain } from "./hook-fixtures";

setDefaultTimeout(process.platform === "win32" ? 60_000 : 30_000);

const root = realpathSync(tempRoot("workit-advice-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const git = (...args: string[]) =>
  spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd: root,
    timeout: 20_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
git("init", "-q", "-b", "main");
git("commit", "-q", "--allow-empty", "-m", "init");
git("switch", "-q", "-c", "feature/x");
git("remote", "add", "origin", "git@github.com:o/r.git");
mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
// The heavy gate speaks only where a `workit` could run.
const bin = path.join(root, ".git", "bin");
mkdirSync(bin);
for (const name of ["workit", "workit.cmd"]) {
  writeFileSync(path.join(bin, name), "");
  chmodSync(path.join(bin, name), 0o755);
}
const withWorkit = async (run: () => void) => {
  const saved = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${saved}`;
  try {
    await withProtectedMain(run);
  } finally {
    process.env.PATH = saved;
  }
};

let calls = 0;
const HOSTS = ["claude-code", "codex", "antigravity", "opencode"] as const;
/** What `host` answers to `command`: the guard that refuses it, or what the model is shown. */
const ask = (
  host: (typeof HOSTS)[number],
  command: string,
  more = {},
  session = `advice-${++calls}`,
) => {
  if (host === "opencode") {
    const shell = { sessionID: session, action: "shell", resources: [command], effect: "allow" };
    evaluateShellPermission(root, shell);
    const input = { command };
    const result = { content: "" };
    const done = { sessionID: session, tool: "shell", id: "1", input, result };
    const event = { ...done, status: "completed" as const };
    showNotes(event);
    observeShellResult(root, event);
    const { effect, message } = shell as typeof shell & { message?: string };
    return {
      refusedBy: guardOf({ decision: effect, reason: message }),
      text: event.result.content,
    };
  }
  const { json } =
    host === "antigravity"
      ? dispatchHook(antigravityAdapter, payloadOf(host, { command, cwd: root, session }, 1), {})
      : dispatchHook(
          host === "codex" ? codexAdapter : claudeCodeAdapter,
          fixture(host, "pre-tool-use-bash", root, {
            session_id: session,
            tool_input: { command },
            ...more,
          }),
          {},
        );
  expect(verdictOf(json), command).not.toBe("ask");
  return { refusedBy: guardOf(json), text: JSON.stringify(json) };
};

test.each([...HOSTS])(
  "Given a Workit workspace, When %s is asked for a heavy chain, a branch name off the policy or a raw PR edit, Then each runs, with its line where the host shows one",
  async (host) => {
    await withWorkit(() => {
      for (const [command, line] of [
        ["git status && make test", "workit check --heavy -- make test"],
        ["git switch -c chore/x", "allowed_pattern"],
        ["git switch -c Main && gh pr edit 4 --title x", "workit pr edit"],
        ["gh pr ready 6", "workit pr ready"],
        ["for n in 1 2; do gh pr ready $n --undo; done", "workit pr ready"],
      ]) {
        const { refusedBy, text } = ask(host, command);
        expect(refusedBy, command).toBeNull();
        if (host !== "antigravity") expect(text, command).toContain(line);
      }
    });
  },
);

test.each([...HOSTS])(
  "Given commands that stand beside the advised ones, When %s is asked for them, Then a push onto main, a merge and a command that hides either are still refused",
  async (host) => {
    const deep = (inner: string) => `${"eval ".repeat(6)}${inner}`;
    await withWorkit(() => {
      for (const [command, guard] of [
        ["make test && git push origin HEAD:main", "raw push"],
        ["gh pr ready 6 && gh pr merge 6", "raw merge"],
        [deep("git push origin HEAD:main"), "hook failure"],
        [deep("g''h pr merge 6"), "hook failure"],
        [deep("rm .git/workit/store.db"), "hook failure"],
        [deep("git commit -m x"), "hook failure"],
        [deep("git commit --no-verify -m x"), "hook failure"],
        [deep("git config core.hooksPath /dev/null"), "hook failure"],
        [deep("git merge feature/y"), "hook failure"],
        [deep("git send-pack origin HEAD:refs/heads/main"), "hook failure"],
        [deep("gh release create v1"), "hook failure"],
        [deep("'V=merge; gh pr $V 6'"), "hook failure"],
      ])
        expect(ask(host, command).refusedBy, command).toBe(guard);
      for (const command of [
        "touch notes.txt",
        "gh pr edit 4 --title x",
        "git status",
        "echo merge",
      ])
        expect(ask(host, deep(command)).refusedBy, command).toBeNull();
    });
  },
);

test.each(["claude-code", "codex", "opencode"] as const)(
  "Given a session that heard of a heavy chain or a branch name, When %s is asked for the same again, Then it runs without the line, and another session hears it",
  async (host) => {
    await withWorkit(() => {
      for (const [command, line] of [
        ["git status && make test", "workit check --heavy -- make test"],
        ["git switch -c chore/x", "allowed_pattern"],
      ]) {
        const session = `once-${host}`;
        expect(ask(host, command, {}, session).text, command).toContain(line);
        const again = ask(host, command, {}, session);
        expect(again.refusedBy, command).toBeNull();
        expect(again.text, command).not.toContain(line);
        expect(ask(host, command).text, command).toContain(line);
      }
    });
  },
);

test("Given an implementer, whose start text told it how to run git, When it edits a PR by hand, Then it still hears of workit pr edit, and nothing of a plain push", async () => {
  const agent = { agent_id: "a1", agent_type: "general-purpose" };
  await withWorkit(() => {
    expect(ask("claude-code", "gh pr edit 4 --title x", agent).text).toContain("workit pr edit");
  });
});
