// A hook judges when its folder is gone: a session outlives a removed worktree,
// and its calls get the answers they get in a folder that exists. Each host's
// own payload goes through the entry point the host registers.
import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { hookFolder } from "@/packages/workit-core/src/hooks/cwd-normalize";
import definition from "@/packages/workit-opencode/src/v2/plugin";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import { fakeHost } from "@/test/workit-opencode/fake-host";
import { antigravityFixture, fixture } from "./hook-fixtures";

setDefaultTimeout(spawnHeavyTimeout());

const PACKAGES = path.resolve(import.meta.dir, "../../../packages");
const base = realpathSync(mkdtempSync(path.join(tmpdir(), "wk-folder-gone-")));
const home = path.join(base, "home");
const state = path.join(base, "state");
/** A checkout Workit manages. */
const checkout = (...at: string[]): string => {
  const root = path.join(base, ...at);
  spawnSync("git", ["init", "-q", "-b", "feature/x", root], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
  mkdirSync(path.join(root, ".git", "workit", "tasks"), { recursive: true });
  return root;
};
const repo = checkout("repo");
const kept = path.join(repo, "kept");
/** Folders that were made and removed again. */
const inRepo = path.join(repo, "packages", "one");
const beside = path.join(base, "area", "one");
const inState = path.join(state, "worktrees", "repo", "one");
mkdirSync(home);
mkdirSync(kept);
mkdirSync(path.join(state, "approvals", "grants"), { recursive: true });
checkout("area", "two");
checkout("area", "one", "two");
mkdirSync(inRepo, { recursive: true });
mkdirSync(inState, { recursive: true });
for (const dir of [inRepo, beside, path.dirname(inState)])
  rmSync(dir, { recursive: true, force: true });
afterAll(() => rmSync(base, { recursive: true, force: true }));

const env: NodeJS.ProcessEnv = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  CODEX_HOME: path.join(home, ".codex"),
  WORKIT_STATE_DIR: state,
  WORKIT_CONFIG_DIR: path.join(home, "config"),
  // The judge itself, whatever program of Workit this machine has.
  WORKIT_NATIVE_HOOK: "0",
  WORKIT_PROGRAM: "0",
};
delete env.WORKIT_CONFIG;
delete env.T3CODE_THREAD_ID;

type Host = "claude-code" | "codex" | "antigravity";
const ENTRY: Record<Host, string[]> = {
  "claude-code": ["node", path.join(PACKAGES, "workit-claude-code", "bin", "workit-hook.mjs")],
  codex: [process.execPath, path.join(PACKAGES, "workit-codex", "hooks", "launcher.ts")],
  antigravity: [
    process.execPath,
    path.join(PACKAGES, "workit-antigravity", "hooks", "launcher.ts"),
  ],
};
const HOSTS: Host[] = ["claude-code", "codex", "antigravity"];

const payload = (host: Host, name: string, cwd: string, overrides: Record<string, unknown>) =>
  host === "antigravity"
    ? { ...antigravityFixture(`agy-1.6.7/${name}`, cwd), ...overrides }
    : fixture(host, name, cwd, { transcript_path: null, ...overrides });

/** One event of `host` through its hook command; `reason` is the refusal, null when the call runs. */
const hook = (host: Host, name: string, cwd: string, overrides: Record<string, unknown> = {}) => {
  const [command, entry] = ENTRY[host];
  const child = spawnSync(command, [entry], {
    input: JSON.stringify(payload(host, name, cwd, overrides)),
    encoding: "utf8",
    env,
    timeout: 60_000,
  });
  expect(child.status, child.stderr).toBe(0);
  const answer = JSON.parse(child.stdout || "{}") as {
    decision?: string;
    reason?: string;
    hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
  };
  const { permissionDecision, permissionDecisionReason } = answer.hookSpecificOutput ?? {
    permissionDecision: answer.decision,
    permissionDecisionReason: answer.reason,
  };
  return {
    stdout: child.stdout,
    stderr: child.stderr,
    reason: permissionDecision === "deny" ? (permissionDecisionReason ?? "") : null,
  };
};
const shell = (host: Host, cwd: string, command: string) =>
  host === "antigravity"
    ? hook(host, "pre-tool-use-run-command", cwd, {
        toolCall: { id: "call_1", name: "run_command", args: { CommandLine: command } },
      })
    : hook(host, "pre-tool-use-bash", cwd, { tool_input: { command } });

const STORE = `rm -rf ${path.join(state, "approvals").replaceAll("\\", "/")}`;

test.each(HOSTS)(
  "%s: Given a session whose folder is gone, When it sends a call that is always refused, Then it is refused in the usual words",
  (host) => {
    const usual = shell(host, kept, STORE).reason;
    expect(usual).toContain("workit approvals guard:");
    for (const gone of [beside, inState]) expect(shell(host, gone, STORE).reason).toBe(usual);
  },
);

test.each(HOSTS)(
  "%s: Given a session whose folder is gone, When it sends a harmless call, Then the call runs and nothing is said",
  (host) => {
    // The second one is read by the full judge, not by the launcher alone.
    for (const command of ["ls -la", "git status"])
      expect(shell(host, beside, command), command).toEqual({
        stdout:
          host === "codex" ? '{"hookSpecificOutput":{"hookEventName":"PreToolUse"}}\n' : "{}\n",
        stderr: "",
        reason: null,
      });
  },
);

test.each(HOSTS)(
  "%s: Given a folder that is gone inside a repository, When a git call is refused in that repository, Then it is refused from there too",
  (host) => {
    const command = "git push --no-verify origin feature/x";
    const usual = shell(host, kept, command).reason;
    expect(usual).toContain("--no-verify");
    expect(shell(host, inRepo, command).reason).toBe(usual);
  },
);

test.each(HOSTS)(
  "%s: Given a folder that is gone, When a command names a relative path, Then it is read from the named folder and never from the one above",
  (host) => {
    const push = "git push --no-verify origin feature/x";
    // `two` was in the removed folder; the checkout of that name beside it is another one.
    expect(shell(host, beside, `cd two && ${push}`).reason).toBeNull();
    expect(shell(host, beside, `git -C two push --no-verify origin x`).reason).toBeNull();
    expect(shell(host, beside, `cd ../two && ${push}`).reason).toContain("--no-verify");
    // Two folders are gone here: from the nearest one above, this would lead elsewhere.
    expect(shell(host, inState, "rm -rf ../../../approvals").reason).toContain("approvals guard:");
    expect(shell(host, path.join(state, "gone"), "rm -rf approvals").reason).toBeNull();
  },
);

test("Given a folder that is gone, When an edit names a relative path, Then it is judged from the named folder", () => {
  const edit = (file: string) => ({ tool_input: { file_path: file, content: "x" } });
  const patch = (file: string) => ({
    tool_input: { command: `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch\n` },
  });
  const file = (name: string) => ({
    toolCall: { id: "call_1", name: "write_file", args: { Path: name, Content: "x" } },
  });
  const ledger = "../../.git/workit/ledger/a.jsonl";
  const write = "pre-tool-use-write";
  const apply = "pre-tool-use-apply-patch";
  const agy = "pre-tool-use-write-file-subagent";
  expect(hook("claude-code", write, inRepo, edit(ledger)).reason).toContain("ledger guard:");
  expect(hook("codex", apply, inRepo, patch(ledger)).reason).toContain("ledger guard:");
  expect(hook("antigravity", agy, inRepo, file(ledger)).reason).toContain("ledger guard:");
  // Two folders are gone here: from the nearest one above, this would lead elsewhere.
  const grant = "../../../approvals/grants/a.json";
  expect(hook("claude-code", write, inState, edit(grant)).reason).toContain("approvals guard:");
  expect(hook("codex", apply, inState, patch(grant)).reason).toContain("approvals guard:");
  expect(hook("antigravity", agy, inState, file(grant)).reason).toContain("approvals guard:");
  expect(hook("claude-code", write, inRepo, edit("src/a.ts")).reason).toBeNull();
  expect(hook("codex", apply, inRepo, patch("src/a.ts")).reason).toBeNull();
  expect(hook("antigravity", agy, inRepo, file("src/a.ts")).reason).toBeNull();
});

test.each(HOSTS)(
  "%s: Given a session whose folder is gone, When it starts, gets a prompt, ends a helper or stops, Then no hook rejects its input",
  (host) => {
    for (const name of host === "antigravity"
      ? ["session-start", "pre-invocation", "session-start-subagent", "stop-subagent", "stop"]
      : [
          host === "codex" ? "session-start" : "session-start-compact",
          "user-prompt-submit",
          "subagent-stop",
          "stop",
        ]) {
      const { stdout, stderr } = hook(host, name, inRepo);
      expect(stderr, name).toBe("");
      expect(stdout, name).not.toContain("workit diagnostic");
    }
  },
);

/** Calls refused in a repository, from a folder of it that is gone: in place, and beside or after a relative folder. */
const IN_REPO = ["", "git -C sub status; ", "cd ..; ", "cd sub; "]
  .map((before) => `${before}git push --no-verify origin feature/x`)
  .concat("git -C . push --no-verify origin feature/x");

test.each(HOSTS)(
  "%s: Given a folder that is gone inside a repository, When a command holds a relative folder and a git call, Then each call is judged where it runs",
  (host) => {
    for (const command of IN_REPO)
      expect(shell(host, inRepo, command).reason, command).toContain("--no-verify");
  },
);

test.each(HOSTS)(
  "%s: Given a file where the session's folder was, When a git call is refused in that repository, Then it is refused from there too",
  (host) => {
    const file = path.join(repo, `file-${host}`);
    writeFileSync(file, "a");
    for (const command of IN_REPO)
      expect(shell(host, file, command).reason, command).toContain("--no-verify");
  },
);

test("antigravity: Given a call that names no folder of its own, When a workspace of the session is gone, Then one that exists is taken first, and else the gone one", () => {
  const push = "git push --no-verify origin feature/x";
  const from = (workspacePaths: string[], cwd?: string) =>
    hook("antigravity", "pre-tool-use-run-command", kept, {
      cwd,
      workspacePaths,
      toolCall: { id: "call_1", name: "run_command", args: { CommandLine: push } },
    }).reason;
  expect(from([inRepo])).toContain("--no-verify");
  expect(from([beside, kept])).toContain("--no-verify");
  // The folder that the call names comes first, also when it is gone.
  expect(from([beside], inRepo)).toContain("--no-verify");
  expect(from([kept], beside)).toBeNull();
});

/** OpenCode's permission hook, as the plugin registers it. */
type Permission = { effect: string; message?: string };
let evaluate: (event: object) => unknown;
let host: Awaited<ReturnType<typeof fakeHost>>;
const saved = { state: process.env.WORKIT_STATE_DIR, config: process.env.WORKIT_CONFIG_DIR };
const openFolder = path.join(repo, "packages", "open");
beforeAll(async () => {
  process.env.WORKIT_STATE_DIR = state;
  process.env.WORKIT_CONFIG_DIR = env.WORKIT_CONFIG_DIR;
  mkdirSync(openFolder, { recursive: true });
  const setup = definition.setup;
  const spy = spyOn(definition, "setup").mockImplementation((ctx) =>
    setup({
      ...ctx,
      permission: {
        hook: async (_name: string, fn: (event: object) => unknown) => {
          evaluate = fn;
          return { dispose: async () => {} };
        },
      },
    } as never),
  );
  host = await fakeHost(openFolder, "ses_lead", { providerID: "openai", id: "gpt-6" });
  spy.mockRestore();
  rmSync(openFolder, { recursive: true, force: true });
});
afterAll(async () => {
  await host.stop();
  for (const [key, value] of [
    ["WORKIT_STATE_DIR", saved.state],
    ["WORKIT_CONFIG_DIR", saved.config],
  ] as const)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

const permission = async (command: string): Promise<Permission> => {
  await host.shellCall("call_1", { command });
  const event = { sessionID: "ses_lead", action: "shell", resources: [command], effect: "allow" };
  await evaluate(event);
  return event;
};

test("opencode: Given a folder that is gone inside a repository, When a command holds a git call that is refused there, Then it is refused from there too", async () => {
  for (const command of IN_REPO) {
    const { effect, message } = await permission(command);
    expect(effect, command).toBe("deny");
    expect(message, command).toContain("--no-verify");
  }
  // No folder above the one it names is that repository.
  const elsewhere = `cd ${beside.replaceAll("\\", "/")} && git push --no-verify origin x`;
  expect((await permission(elsewhere)).effect).toBe("allow");
});

test("opencode: Given a file where the session's folder was, When a git call is refused in that repository, Then it is refused from there too", async () => {
  writeFileSync(openFolder, "a");
  try {
    for (const command of IN_REPO) expect((await permission(command)).effect, command).toBe("deny");
  } finally {
    rmSync(openFolder);
  }
});

test("opencode: Given a session whose folder is gone, When it sends a call, Then the always refused one is refused in the usual words and a harmless one runs", async () => {
  const refused = await permission(STORE);
  expect(refused.effect).toBe("deny");
  expect(refused.message).toBe(shell("codex", kept, STORE).reason ?? "");
  expect((await permission("rm -rf ../../.git/workit/ledger")).effect).toBe("deny");
  for (const command of ["ls -la", "git status"]) {
    const { effect, message } = await permission(command);
    expect({ effect, message }, command).toEqual({ effect: "allow", message: undefined });
  }
});

test("Given what a payload can name as its folder, When the hook looks for the one to work in, Then an existing one is taken as it is and only an absolute path is climbed", () => {
  expect(hookFolder(kept)).toEqual({ cwd: kept });
  expect(hookFolder(inState)).toEqual({ cwd: path.join(state, "worktrees"), goneCwd: inState });
  const file = path.join(kept, "a.txt");
  writeFileSync(file, "a");
  expect(hookFolder(file)).toEqual({ cwd: kept, goneCwd: file });
  for (const none of [undefined, "", "gone", "./gone", 7]) expect(hookFolder(none)).toBeNull();
});
