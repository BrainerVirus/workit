// #1412: with a git that never answers each hook ends within one short budget,
// and a guard that could not look never answers as if it had found nothing.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
  type HookInput,
} from "@/packages/workit-core/src/hooks/index";
import { hookBudget, dispatchWithin } from "@/packages/workit-core/src/hooks/deadline";
import { stoppedDenial } from "@/packages/workit-core/src/hooks/git-stopped";
import { stopObligation } from "@/packages/workit-core/src/hooks/stop";
import { forgetGitDirs } from "@/packages/workit-core/src/git/facts";
import { gitStops, limitGitPerTurn } from "@/packages/workit-core/src/git/run";
import { appendHookObserved } from "@/packages/workit-core/src/ledger";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";
import { observeShellBefore, observeShellResult } from "@/packages/workit-opencode/src/v2/shell";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { hangGit, killGit, restoreGit } from "@/test/shared/helpers/hung-git";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import { tempRoot } from "./hook-fixtures";

setDefaultTimeout(spawnHeavyTimeout());

/** What one hook may spend on git (docs/agents/hosts.md, hook deadline limits). */
const PROCESS_MS = 5_000;
const PLUGIN_MS = 3_000;

let home: ConfigHome;
let root: string;
const state = process.env.WORKIT_STATE_DIR;
beforeEach(() => {
  // A SubagentStart records an issued session there.
  process.env.WORKIT_STATE_DIR = tempRoot("workit-git-stopped-state-");
  home = useConfigHome("workit-git-stopped-");
  const parent = tempRoot("workit-git-stopped-");
  root = path.join(parent, "work");
  mkdirSync(root);
  const git = (...args: string[]) => {
    const run = spawnSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
    return run.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  git("remote", "add", "origin", path.join(parent, "origin.git"));
  git("config", "alias.p", "push");
  git("config", "alias.lg", "log --graph");
  git("switch", "-q", "-c", "feature/x");
  mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  writeFileSync(
    path.join(home.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${parent.replaceAll("\\", "/")}/**`,
          vcs: { provider: "github", account: "octo" },
          autonomy: { push: true, pr: true, merge: "verified" },
          defaultEndpoint: "pr",
        },
      ],
    }),
  );
  git("commit", "-q", "--allow-empty", "-m", "feat: a");
  const sha = git("rev-parse", "HEAD");
  appendHookObserved(root, {
    type: "commit.recorded",
    actor: { host: "claude_code", session: "s-lead", agentId: null },
    branch: "feature/x",
    head: sha,
    sha,
    session: "s-lead",
    agentId: null,
    subject: "feat: a",
    files: [],
    fileCount: 0,
  });
  forgetGitDirs();
});
afterEach(() => {
  restoreGit();
  gitStops.clear();
  home.restore();
  if (state === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = state;
});

const bash = (command: string) => ({
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_use_id: "t1",
  tool_input: { command },
});
const run = (adapter: typeof claudeCodeAdapter, payload: Record<string, unknown>) => {
  const done = dispatchHook(adapter, { session_id: "s-lead", cwd: root, ...payload });
  expect(done.error).toBeNull();
  const json = (done.json ?? {}) as {
    decision?: string;
    hookSpecificOutput?: {
      permissionDecision?: string;
      permissionDecisionReason?: string;
      additionalContext?: string;
    };
  };
  return { ...json, ...json.hookSpecificOutput };
};

test.each([
  ["Stop", { hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "Done." }],
  ["SessionStart", { hook_event_name: "SessionStart", source: "startup" }],
  ["UserPromptSubmit", { hook_event_name: "UserPromptSubmit", prompt: "push it and open the PR" }],
  [
    "SubagentStart",
    { hook_event_name: "SubagentStart", agent_id: "a1", agent_type: "workit:verifier" },
  ],
  ["SubagentStop", { hook_event_name: "SubagentStop", agent_id: "a1" }],
  ["a push", bash("git push origin main")],
  ["an alias", bash("git p origin main")],
  ["a new branch", bash("git switch -c feature/z && git push && gh pr merge 3 && git lg")],
  ["a commit", bash("git commit -m x")],
  ["after a commit", { ...bash("git commit -m x"), hook_event_name: "PostToolUse" }],
])(
  "Given a git that never answers, When the hook of %s runs, Then all its git calls together stay in the budget on Claude Code and Codex",
  (_name, payload) => {
    for (const adapter of [claudeCodeAdapter, codexAdapter]) {
      forgetGitDirs();
      const git = hangGit();
      dispatchHook(adapter, { session_id: "s-lead", cwd: root, ...payload });
      expect(git.spent()).toBeLessThanOrEqual(PROCESS_MS);
      restoreGit();
    }
  },
);

test("Given a push whose target nobody could read, When the guard judges it, Then it is denied with a retry in one line; with git back it is judged", () => {
  hangGit();
  for (const command of ["git push origin main", "git p origin main"]) {
    forgetGitDirs();
    const { permissionDecision, permissionDecisionReason: why } = run(
      claudeCodeAdapter,
      bash(command),
    );
    expect(permissionDecision, command).toBe("deny");
    expect(why, command).toContain("git did not answer in time");
    expect(why, command).toContain("Run it again");
    expect(why, command).not.toContain("\n");
  }
  restoreGit();
  expect(run(claudeCodeAdapter, bash("git p origin main")).permissionDecisionReason).toContain(
    "onto main, a protected branch",
  );
  expect(run(claudeCodeAdapter, bash("git lg")).permissionDecision).toBeUndefined();
});

test("Given a git that something kills, When an alias of a push is judged, Then it is denied with a retry that does not say time ran out", () => {
  killGit("SIGKILL");
  const { permissionDecision, permissionDecisionReason: why } = run(
    claudeCodeAdapter,
    bash("git p origin main"),
  );
  expect(permissionDecision).toBe("deny");
  expect(why).toContain("`git config` was killed by SIGKILL");
  expect(why).toContain("Run it again");
  expect(why).not.toContain("in time");
});

test("Given a git that never answers, When a call that the forge or the CLI also gates is judged, Then it runs, and one line says that nobody checked it", () => {
  hangGit();
  const { permissionDecision, additionalContext } = run(
    claudeCodeAdapter,
    bash("git switch -c feature/z"),
  );
  expect(permissionDecision).toBeUndefined();
  expect(additionalContext).toContain("Workit did not check this call");
});

test("Given a git that never answers, When calls that need no git are judged, Then nothing is said and nothing waits", () => {
  const git = hangGit();
  for (const command of ["ls", "git status", "git log -1"])
    expect(run(claudeCodeAdapter, bash(command)), command).toEqual({});
  expect(git.calls).toEqual([]);
});

test("Given a server that does not answer, When a push of a new branch is judged, Then the git here is not taken for a stopped one", () => {
  hangGit((args) => !args.includes("ls-remote"));
  expect(
    run(claudeCodeAdapter, bash("git push origin odd-name")).permissionDecision,
  ).toBeUndefined();
});

test("Given a session with an unpushed commit, When it stops and git answers, Then it goes on once; When git hangs, Then it ends quietly", () => {
  const stop = {
    hook_event_name: "Stop",
    stop_hook_active: false,
    last_assistant_message: "Done.",
  };
  hangGit();
  expect(run(claudeCodeAdapter, stop)).toEqual({});
  restoreGit();
  forgetGitDirs();
  expect(run(claudeCodeAdapter, stop).decision).toBe("block");
});

test("Given a git that never answers, When a session or a worker starts, Then it still gets the contract and its orders", () => {
  hangGit();
  expect(
    run(claudeCodeAdapter, { hook_event_name: "SessionStart", source: "startup" })
      .additionalContext,
  ).toContain("<workit-contract>");
  expect(
    run(claudeCodeAdapter, {
      hook_event_name: "SubagentStart",
      agent_id: "a1",
      agent_type: "workit:implementer",
    }).additionalContext,
  ).toContain("WORKER ORDERS");
});

test("Given a hook that starts near the host's own limit, When git hangs, Then git gets only what is left before the host ends the hook", async () => {
  const git = hangGit();
  const budget = hookBudget(
    {},
    { startedAt: 0, now: () => 11_900, record: () => {} },
    "claude_code",
  );
  await dispatchWithin(
    claudeCodeAdapter,
    { session_id: "s-lead", cwd: root, ...bash("git push origin main") },
    {},
    budget,
  );
  // Claude Code ends it at 15 s: 11.9 s are gone, and 12 s + 2 s is where git ends.
  expect(git.spent()).toBe(2_100);
});

test("Given OpenCode, When git hangs, Then neither its permission nor its shell hooks hold the process past the bound, and the push does not pass", () => {
  const input = { command: "git p origin main" };
  const steps: Array<() => void> = [
    () => {
      const event = {
        sessionID: "s1",
        action: "shell",
        resources: [input.command],
        effect: "allow",
      };
      evaluateShellPermission(root, event);
      expect(event.effect).toBe("deny");
      expect(String((event as { message?: string }).message)).toContain(
        "git did not answer in time",
      );
    },
    () => {
      const event = { sessionID: "s1", action: "shell", resources: ["ls -la"], effect: "allow" };
      evaluateShellPermission(root, event);
      expect(event.effect).toBe("allow");
    },
    () => observeShellBefore(root, { tool: "shell", sessionID: "s1", id: "c1", input }, new Map()),
    () =>
      observeShellResult(root, {
        tool: "shell",
        sessionID: "s1",
        id: "c1",
        input,
        status: "completed",
        result: { content: "ok" },
      }),
    () =>
      void stopObligation(
        {
          host: "opencode",
          cwd: root,
          session: { id: "s-lead", agentId: null, agentType: null, parentId: null },
          permissionMode: null,
          transcriptPath: null,
          event: { kind: "stop", lastMessage: "Done.", stopHookActive: false },
        },
        claudeCodeAdapter.descriptor,
      ),
  ];
  for (const step of steps) {
    forgetGitDirs();
    limitGitPerTurn(null);
    limitGitPerTurn(PLUGIN_MS);
    const git = hangGit();
    step();
    expect(git.spent()).toBeLessThanOrEqual(PLUGIN_MS);
    restoreGit();
  }
});

test("Given a stop, When the call is a write, Then only a path that this hook alone protects is denied", () => {
  const stop = {
    stopped: true,
    command: "git config",
    ms: 3_000,
    killedBy: null,
    printed: "",
  } as const;
  const write = (file: string): Pick<HookInput, "event" | "session"> => ({
    event: { kind: "write.pre", tool: "Edit", paths: [file], toolUseId: null },
    session: { id: "s1", agentId: null, agentType: null, parentId: null },
  });
  expect(stoppedDenial(write("src/a.ts"), stop)).toBeNull();
  expect(stoppedDenial(write("/r/.git/workit/ledger/a.jsonl"), stop)).toContain("Run it again");
});
