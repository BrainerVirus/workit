import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  activeSession,
  claimLiveSession,
  hostPid,
  markerFile,
  type LiveMarker,
} from "@/packages/workit-core/src/core/live-session";
import {
  antigravityAdapter,
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
} from "@/packages/workit-core/src/hooks/index";
import { createV2Lifecycle } from "@/packages/workit-opencode/src/v2/lifecycle";
import { showLiveNote } from "@/packages/workit-opencode/src/v2/shell";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";
import { fixture } from "./hooks/hook-fixtures";

// #274, #1514: the live-session note on every host. Another live agent session
// (its marker: session, host, pid, heartbeat) owns checkout X; a different
// session's edit or mutating git/shell command in X runs, and is told once
// whose checkout it is, by each host's own way. A read is told nothing.

const roots: string[] = [];
let state: string;
let previousState: string | undefined;
let sleeper: ChildProcess;

beforeEach(() => {
  previousState = process.env.WORKIT_STATE_DIR;
  state = mkdtempSync(path.join(os.tmpdir(), "wk-live-state-"));
  roots.push(state);
  process.env.WORKIT_STATE_DIR = state;
});
afterEach(() => {
  if (previousState === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = previousState;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
afterAll(() => sleeper?.kill());

/** A live process that is not this test run (the foreign owner). */
const foreignPid = (): number => {
  sleeper ??= spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)"], { stdio: "ignore" });
  return sleeper.pid as number;
};

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};
const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });

const repo = (): string => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-live-repo-")));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-q", "--allow-empty", "-m", "init");
  git(root, "checkout", "-q", "-b", "feature/x");
  mkdirSync(path.join(root, "src"));
  return root;
};

const own = (checkout: string, marker: Partial<LiveMarker> = {}) => {
  const file = markerFile(checkout);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      session: "other-session",
      leads: ["other-session"],
      host: "opencode",
      pid: foreignPid(),
      machine: os.hostname(),
      checkout,
      heartbeatAt: new Date(Date.now() - 3 * 60_000).toISOString(),
      ...marker,
    }),
  );
  return file;
};

let sessions = 0;
/** One shell call in Claude Code, of a session of its own: each is told once. */
const claudeShell = (cwd: string, command: string, session = `claude-other-${++sessions}`) =>
  dispatchHook(
    claudeCodeAdapter,
    fixture("claude-code", "pre-tool-use-bash", cwd, {
      session_id: session,
      tool_input: { command, description: "x" },
    }),
    {},
  ).json as {
    hookSpecificOutput?: {
      permissionDecision?: string;
      permissionDecisionReason?: string;
      additionalContext?: string;
    };
  };

const IN_USE = "is also in use by another live agent session";
/** `deny`, `note` for the live-session note beside a call that runs, else `none`. */
const decisionOf = ({ hookSpecificOutput: out }: ReturnType<typeof claudeShell>) =>
  out?.permissionDecision ?? (out?.additionalContext?.includes(IN_USE) ? "note" : "none");

/** A path as an agent writes it in a bash command (Git Bash on Windows): quoted, forward slashes. */
const q = (dir: string): string => `'${dir.replaceAll("\\", "/")}'`;

test("G another live session owns the checkout, W a Claude Code session edits or runs a mutating command, T it runs with a note naming owner, host, age and the worktree to make; a read has none", () => {
  const root = repo();
  own(root);

  const write = dispatchHook(
    claudeCodeAdapter,
    fixture("claude-code", "pre-tool-use-write", root),
    {},
  ).json as ReturnType<typeof claudeShell>;
  expect(write.hookSpecificOutput?.permissionDecision).toBeUndefined();
  const note = write.hookSpecificOutput?.additionalContext ?? "";
  expect(note).toContain(`${root} ${IN_USE}, OpenCode session other-session`);
  expect(note).toContain("last active 3 min ago");
  expect(note).toContain("git worktree add");

  for (const command of [
    "git commit -m x",
    "git switch main",
    "git reset --hard",
    "git stash",
    "echo x > src/a.ts",
    "workit git commit -m x",
  ])
    expect(decisionOf(claudeShell(root, command)), command).toBe("note");
  for (const command of [
    "git status",
    "git log --oneline",
    "git diff",
    "git stash list",
    "cat src/a.ts",
    "git worktree add ../mine -b feature/mine",
    "echo x > /tmp/elsewhere.txt",
  ])
    expect(decisionOf(claudeShell(root, command)), command).not.toBe("note");
});

test("G another live session owns the checkout, W one session writes there again and the owner goes on, T it is told once; another session is told too", () => {
  const root = repo();
  own(root);
  expect(decisionOf(claudeShell(root, "git commit -m x", "me"))).toBe("note");
  expect(decisionOf(claudeShell(root, "git commit -m y", "me"))).toBe("none");
  // The owner's next write renews its marker, which keeps who was told.
  claimLiveSession(path.join(root, "a.ts"), {
    host: "opencode",
    session: "other-session",
    leads: ["other-session"],
    pid: foreignPid,
  });
  expect(decisionOf(claudeShell(root, "git commit -m z", "me"))).toBe("none");
  expect(decisionOf(claudeShell(root, "git commit -m x", "third"))).toBe("note");
});

test("G another live session owns the checkout, W Codex, OpenCode and Antigravity sessions write there, T each runs and each host has the note where it can show one", () => {
  const root = repo();
  own(root, { host: "claude_code", session: "claude-lead", leads: ["claude-lead"] });
  const claude = `${IN_USE}, Claude Code session claude-lead`;

  const codex = (session_id: string, event: string, more = {}) =>
    dispatchHook(codexAdapter, fixture("codex", event, root, { session_id, ...more }), {})
      .json as ReturnType<typeof claudeShell>;
  for (const answer of [
    codex("c1", "pre-tool-use-apply-patch"),
    codex("c2", "pre-tool-use-bash", { tool_input: { command: "git commit -m x" } }),
  ]) {
    expect(decisionOf(answer)).toBe("note");
    expect(answer.hookSpecificOutput?.additionalContext).toContain(claude);
  }

  // OpenCode shows it on the result: its permission hook has no line for a call that runs.
  const tools = [
    { sessionID: "ses_1", tool: "edit", action: "edit", input: { filePath: "src/a.ts" } },
    { sessionID: "ses_2", tool: "shell", action: "shell", input: { command: "git rebase main" } },
  ];
  for (const { sessionID, tool, action, input } of tools) {
    const resources = [input.filePath ?? input.command ?? ""];
    const asked = { sessionID, action, resources, effect: "allow" };
    evaluateShellPermission(root, asked);
    expect(asked.effect).toBe("allow");
    const done = {
      sessionID,
      tool,
      id: "1",
      input,
      status: "completed" as const,
      result: { content: "ok" },
    };
    showLiveNote(done);
    expect(done.result.content).toContain(claude);
    const again = { ...done, result: { content: "ok" } };
    showLiveNote(again);
    expect(again.result.content).toBe("ok");
  }

  // Antigravity's tool hook has no text for the model: its next turn has it.
  const agy = (hookEventName: string, more = {}) =>
    JSON.stringify(
      dispatchHook(
        antigravityAdapter,
        { hookEventName, conversationId: "agy-1", cwd: root, ...more },
        {},
      ).json,
    );
  const args = { Path: path.join(root, "src/a.ts") };
  expect(agy("PreToolUse", { toolCall: { id: "t1", name: "write_file", args } })).toBe("{}");
  expect(agy("PreInvocation")).toContain(claude);
  expect(agy("PreInvocation")).not.toContain(claude);
});

test("G a session owns the checkout, W it, its subagents or a fanout worker of its lead write, T never told", () => {
  const root = repo();
  own(root, { host: "claude_code", session: "lead-7", leads: ["lead-7"] });
  for (const session of ["lead-7", "lead-7:agent-3", "lead-7-w-api"])
    expect(decisionOf(claudeShell(root, "git commit -m x", session)), session).not.toBe("note");
  // A subagent whose tool events carry another id (Codex, OpenCode
  // children) runs in its lead's host process: same pid, same owner.
  own(root, {
    host: "codex_cli",
    session: "conv-lead",
    leads: ["conv-lead"],
    pid: hostPid("hook-process"),
  });
  const sub = dispatchHook(
    codexAdapter,
    fixture("codex", "pre-tool-use-bash", root, {
      session_id: "conv-sub",
      tool_input: { command: "git commit -m x" },
    }),
    {},
  ).json as ReturnType<typeof claudeShell>;
  expect(sub.hookSpecificOutput?.permissionDecision).not.toBe("note");
});

test("G the owner's process is gone or its heartbeat expired, W another session writes, T allowed and it becomes the owner", () => {
  const root = repo();
  const dead = spawnSync(process.execPath, ["-e", "process.pid"]).pid;
  own(root, { pid: dead });
  expect(decisionOf(claudeShell(root, "git commit -m x"))).not.toBe("note");

  const other = repo();
  own(other, { heartbeatAt: new Date(Date.now() - 60 * 60_000).toISOString() });
  expect(decisionOf(claudeShell(other, "touch src/a.ts"))).not.toBe("note");
  // The writer claimed it: another session from a different process is told now.
  expect(activeSession(other, "ses_9", state)).not.toBeNull();
});

test("G two worktrees of one repository, W the owner of one is live, T a session in the other worktree may write", () => {
  const root = repo();
  const tree = path.join(path.dirname(root), `${path.basename(root)}-wt`);
  roots.push(tree);
  expect(git(root, "worktree", "add", "-q", tree, "-b", "feature/y").status).toBe(0);
  own(root);
  expect(decisionOf(claudeShell(realpathSync(tree), "git commit -m x"))).not.toBe("note");
  expect(decisionOf(claudeShell(root, "git commit -m x"))).toBe("note");
});

test("G a workspace with liveSessionGuard false, W another session writes in an owned checkout, T allowed", () => {
  const root = repo();
  own(root);
  const config = mkdtempSync(path.join(os.tmpdir(), "wk-live-config-"));
  roots.push(config);
  writeFileSync(
    path.join(config, "workspaces.json"),
    JSON.stringify({ workspaces: [{ name: "repo", glob: `${root}/**`, liveSessionGuard: false }] }),
  );
  const previous = process.env.WORKIT_CONFIG;
  process.env.WORKIT_CONFIG = config;
  try {
    expect(decisionOf(claudeShell(root, "git commit -m x"))).not.toBe("note");
  } finally {
    if (previous === undefined) delete process.env.WORKIT_CONFIG;
    else process.env.WORKIT_CONFIG = previous;
  }
});

test("G the marker store is unreadable or a marker is corrupt, W a session writes, T the guard fails open", () => {
  const root = repo();
  const file = own(root);
  writeFileSync(file, "{not json");
  expect(decisionOf(claudeShell(root, "git commit -m x"))).not.toBe("note");

  // The state dir is a file: nothing can be read or written there.
  const blocked = path.join(state, "as-file");
  writeFileSync(blocked, "x");
  process.env.WORKIT_STATE_DIR = blocked;
  expect(decisionOf(claudeShell(repo(), "git commit -m x"))).not.toBe("note");
});

test("G an owned checkout and a free one, W the command changes directory first, T the guard judges the directory each git command and write runs in", () => {
  const owned = repo();
  own(owned);
  const free = repo();
  const tree = path.join(path.dirname(owned), `${path.basename(owned)}-own-wt`);
  roots.push(tree);
  expect(git(owned, "worktree", "add", "-q", tree, "-b", "feature/own").status).toBe(0);
  const mine = realpathSync(tree);
  // The deny's own advice: move to your worktree and commit there.
  expect(decisionOf(claudeShell(owned, `cd ${q(mine)} && git commit -m x`))).not.toBe("note");
  expect(decisionOf(claudeShell(owned, `git -C ${q(mine)} commit -m x`))).not.toBe("note");
  for (const command of [
    `cd ${q(owned)} && git commit -m x`,
    `(cd ${q(owned)}; git reset --hard)`,
    `pushd ${q(owned)} && git stash`,
    `git -C ${q(owned)} commit -m x`,
    `cd ${q(owned)} && echo x > src/a.ts`,
    `cd ${q(owned)} && touch src/a.ts`,
  ])
    expect(decisionOf(claudeShell(free, command)), command).toBe("note");
  // A directory that cannot be known is skipped, never denied.
  expect(decisionOf(claudeShell(free, "cd $SOMEWHERE && git commit -m x"))).not.toBe("note");
});

test("G an owned checkout whose path has a mid-path ~ (a Windows 8.3 short name like RUNNER~1), W a command cds there and writes, T told", () => {
  const parent = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-live-tilde-")));
  roots.push(parent);
  const owned = path.join(parent, "RUNNER~1");
  mkdirSync(owned);
  git(owned, "init", "-q", "-b", "main");
  git(owned, "commit", "-q", "--allow-empty", "-m", "init");
  mkdirSync(path.join(owned, "src"));
  own(owned);
  const free = repo();
  for (const command of [`cd ${q(owned)} && echo x > src/a.ts`, `(cd ${q(owned)}; touch src/a.ts)`])
    expect(decisionOf(claudeShell(free, command)), command).toBe("note");
  // A leading ~ still expands to an unknown home directory: skipped, not denied.
  expect(decisionOf(claudeShell(free, "cd ~/elsewhere && echo x > a.ts"))).not.toBe("note");
});

test("G an owned checkout, W git or workit runs through a shell, a substitution, env -i, git.exe or npx, T still told", () => {
  const root = repo();
  own(root);
  for (const command of [
    "bash -c 'git commit -m x'",
    'sh -c "git reset --hard"',
    "echo $(git stash)",
    "env -i git commit -m x",
    "git.exe commit -m x",
    "npx workit git commit -m x",
    "npx -y @workit-dev/cli git branch feature/y",
    "bash -c 'workit git commit -m x'",
    "echo x > .git/hooks/pre-commit",
  ])
    expect(decisionOf(claudeShell(root, command)), command).toBe("note");
});

test("G an owned checkout, W help, dry runs or workit git sync run, T allowed; git commit -n still commits", () => {
  const root = repo();
  own(root);
  for (const command of [
    "git commit --help",
    "git reset -h",
    "git clean -n",
    "git clean -nd",
    "git add --dry-run .",
    "workit git commit --help",
    "workit git sync",
  ])
    expect(decisionOf(claudeShell(root, command)), command).not.toBe("note");
  expect(decisionOf(claudeShell(root, "git commit -n -m x"))).toBe("note");
});

test("G an owned and a free checkout, W writes follow popd, a ( … ) group or an unknown-target edit, T each is judged in the directory it runs in", () => {
  const owned = repo();
  own(owned);
  const free = repo();
  for (const command of [
    `pushd ${q(owned)} && popd && echo x > src/a.ts`,
    `(cd ${q(owned)}) && echo x > src/a.ts`,
    `cd ${q(owned)} && cd ${q(free)} && patch -p1 < fix.diff`,
  ])
    expect(decisionOf(claudeShell(free, command)), command).not.toBe("note");
  for (const command of [
    `pushd ${q(free)} && popd && touch src/a.ts`,
    `(cd ${q(owned)}; echo x > src/a.ts)`,
    `cd ${q(owned)} && patch -p1 < fix.diff`,
  ])
    expect(
      decisionOf(claudeShell(command.startsWith("pushd") ? owned : free, command)),
      command,
    ).toBe("note");
});

test("G an owned worktree, W git reaches it through a variable set after a cd, or a loop's own cd, T still told", () => {
  const root = repo();
  const other = repo();
  own(root);
  const base = path.dirname(root);
  for (const command of [
    `cd ${q(other)} && W=${q(root)}; git -C $W merge --no-edit origin/main`,
    `cd ${q(other)} && W=${q(root)}; git -C $W checkout -- a.ts`,
    `cd ${q(other)} && git fetch -q origin && W=${q(root)}; git -C "$W" rebase --onto origin/main abc`,
    `cd ${q(base)} && for d in ${path.basename(root)}; do (cd $d && git pull -q --ff-only); done`,
  ])
    expect(decisionOf(claudeShell(other, command)), command).toBe("note");
});

test("G another live session owns the checkout (#1169), W a second session writes Workit notes, handoffs, plans, retros or .workit-scratch, T allowed; tracked edits, ledger and traversal stay denied", () => {
  const root = repo();
  own(root);

  // Direct write tool into .git/workit/{notes,handoffs,plans,retros} and .workit-scratch.
  for (const file of [
    path.join(root, ".git", "workit", "notes", "pr-body.md"),
    path.join(root, ".git", "workit", "handoffs", "resume.md"),
    path.join(root, ".git", "workit", "plans", "plan.md"),
    path.join(root, ".git", "workit", "retros", "retro.md"),
    path.join(root, ".workit-scratch", "probe.log"),
  ]) {
    const res = dispatchHook(
      claudeCodeAdapter,
      fixture("claude-code", "pre-tool-use-write", root, { tool_input: { file_path: file } }),
      {},
    ).json as ReturnType<typeof claudeShell>;
    expect(decisionOf(res), file).not.toBe("note");
  }

  // Shell redirects into .git/workit/notes and via `$(workit dir notes|handoffs)`.
  for (const command of [
    "mkdir -p .git/workit/notes && echo body > .git/workit/notes/pr-body.md",
    'cat > "$(workit dir notes)/pr-body.md"',
    'N=$(workit dir handoffs); echo resume > "$N/resume.md"',
    "mkdir -p .workit-scratch && echo ok > .workit-scratch/probe.log",
  ])
    expect(decisionOf(claudeShell(root, command)), command).not.toBe("note");

  // Tracked-file edit, ledger write, .git/hooks write, traversal out of notes, and mixed scratch+tracked stay denied.
  for (const command of [
    "echo x > src/a.ts",
    "echo x > .git/hooks/pre-commit",
    'echo x > "$(workit dir notes)/../../hooks/pre-commit"',
    "mkdir -p .workit-scratch && echo x > a.ts",
  ])
    expect(decisionOf(claudeShell(root, command)), command).toBe("note");
});

test("G another live session owns the checkout (#1169), W the advised workit fanout worktree create or git worktree add flow runs, T allowed", () => {
  const root = repo();
  own(root);
  const mine = path.join(path.dirname(root), `${path.basename(root)}-mine-wt`);
  for (const command of [
    "workit fanout worktree create slice-a",
    `git worktree add ${q(mine)} -b feature/mine`,
    `git worktree add ${q(mine)} -b feature/mine && cd ${q(mine)} && echo x > a.ts`,
  ])
    expect(decisionOf(claudeShell(root, command)), command).not.toBe("note");
});

test("G an Antigravity session owns a checkout under a shared host PID (#1169), W Stop fires with fullyIdle true, T the checkout is free at once; fullyIdle false keeps it held and a subagent Stop releases only its own worktree", () => {
  const root = repo();
  const wt = path.join(path.dirname(root), `${path.basename(root)}-agy-wt`);
  roots.push(wt);
  expect(git(root, "worktree", "add", "-q", wt, "-b", "feature/agy").status).toBe(0);
  const wtReal = realpathSync(wt);

  // Lead writes in root, subagent writes in wt.
  const leadPre = dispatchHook(
    antigravityAdapter,
    {
      hookEventName: "PreToolUse",
      conversationId: "agy-lead",
      cwd: root,
      toolCall: { id: "t1", name: "write_file", args: { Path: path.join(root, "src/a.ts") } },
    },
    {},
  );
  expect(leadPre.json).toEqual({});
  const subPre = dispatchHook(
    antigravityAdapter,
    {
      hookEventName: "PreToolUse",
      conversationId: "agy-sub",
      cwd: wtReal,
      toolCall: { id: "t2", name: "write_file", args: { Path: path.join(wtReal, "src/b.ts") } },
    },
    { ANTIGRAVITY_ROOT_CONVERSATION_ID: "agy-lead" },
  );
  expect(subPre.json).toEqual({});
  expect(activeSession(root, "other-session", state)).not.toBeNull();
  expect(activeSession(wtReal, "other-session", state)).not.toBeNull();

  // Subagent stops: its worktree is immediately free, lead's checkout stays held.
  dispatchHook(
    antigravityAdapter,
    {
      hookEventName: "Stop",
      conversationId: "agy-sub",
      cwd: wtReal,
      fullyIdle: true,
    },
    { ANTIGRAVITY_ROOT_CONVERSATION_ID: "agy-lead" },
  );
  expect(activeSession(wtReal, "other-session", state)).toBeNull();
  expect(activeSession(root, "other-session", state)).not.toBeNull();

  // Lead Stop with fullyIdle: false (background work running) keeps root held.
  dispatchHook(
    antigravityAdapter,
    {
      hookEventName: "Stop",
      conversationId: "agy-lead",
      cwd: root,
      fullyIdle: false,
    },
    {},
  );
  expect(activeSession(root, "other-session", state)).not.toBeNull();

  // Lead Stop with fullyIdle: true releases root immediately.
  dispatchHook(
    antigravityAdapter,
    {
      hookEventName: "Stop",
      conversationId: "agy-lead",
      cwd: root,
      fullyIdle: true,
    },
    {},
  );
  expect(activeSession(root, "other-session", state)).toBeNull();
  expect(decisionOf(claudeShell(root, "git commit -m x"))).not.toBe("note");
});

for (const eventType of [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.idle",
  "session.deleted",
] as const)
  test(`G an OpenCode session owns a checkout under a shared server PID (#1169), W ${eventType} fires, T the checkout is free at once`, async () => {
    const root = repo();
    own(root, { host: "opencode", session: "ses-oc-1", leads: ["ses-oc-1"] });
    expect(decisionOf(claudeShell(root, "git commit -m x"))).toBe("note");
    expect(activeSession(root, "claude-session-1", state)).not.toBeNull();

    const lifecycle = createV2Lifecycle({
      root,
      getSession: async () => null,
    });
    await lifecycle.handleEvent({
      type: eventType,
      data: { sessionID: "ses-oc-1" },
      location: { directory: root },
    });

    expect(activeSession(root, "claude-session-1", state)).toBeNull();
    expect(decisionOf(claudeShell(root, "git commit -m x"))).not.toBe("note");
  });
