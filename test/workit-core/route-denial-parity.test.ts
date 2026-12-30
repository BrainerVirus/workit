import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TaskStore, WorkitCore, type OperationContext } from "@/packages/workit-core/src/core";
import { taskStartRequest } from "@/test/workit-core/task-fixtures";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";
import { showNotes } from "@/packages/workit-opencode/src/v2/shell";
import { handleCodexHook } from "@/packages/workit-codex/hooks/workit-hook";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";

// Every test runs every host's hook: over 5 s on macOS CI and on loaded
// Windows runners (#415).
setDefaultTimeout(process.platform === "win32" ? 60_000 : 30_000);

const previousEnv = {
  config: process.env.WORKIT_CONFIG,
  configDir: process.env.WORKIT_CONFIG_DIR,
  profile: process.env.WORKIT_PROFILE,
  workspace: process.env.WORKIT_WORKSPACE_NAME,
};
// Each call is made in a session of its own: a note comes once per session.
let sessions = 0;
let configDir: string;
beforeAll(() => {
  configDir = mkdtempSync(path.join(tmpdir(), "workit-route-policy-config-"));
  process.env.WORKIT_CONFIG_DIR = configDir;
  delete process.env.WORKIT_CONFIG;
  delete process.env.WORKIT_PROFILE;
  delete process.env.WORKIT_WORKSPACE_NAME;
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({
      branchPolicy: {
        preset: "custom",
        allowed: ["feature/*"],
        protected: ["main"],
      },
    }),
  );
});
afterAll(() => {
  if (previousEnv.config === undefined) delete process.env.WORKIT_CONFIG;
  else process.env.WORKIT_CONFIG = previousEnv.config;
  if (previousEnv.configDir === undefined) delete process.env.WORKIT_CONFIG_DIR;
  else process.env.WORKIT_CONFIG_DIR = previousEnv.configDir;
  if (previousEnv.profile === undefined) delete process.env.WORKIT_PROFILE;
  else process.env.WORKIT_PROFILE = previousEnv.profile;
  if (previousEnv.workspace === undefined) delete process.env.WORKIT_WORKSPACE_NAME;
  else process.env.WORKIT_WORKSPACE_NAME = previousEnv.workspace;
  rmSync(configDir, { recursive: true, force: true });
});

const startTask = (root: string, host: OperationContext["caller"]["host"]) => {
  const store = new TaskStore(root);
  const context: OperationContext = {
    root,
    caller: { host, actor: "test-session" },
    callerAttested: true,
    capabilities: [],
    constraints: [],
    now: "2026-01-01T00:00:00Z",
  };
  const started = new WorkitCore(store, context).task(taskStartRequest());
  if (!started.ok) throw new Error(started.error);
};

// Each adapter returns its denial reason, or null when the command passes.
const opencodeDenial = async (root: string, command: string): Promise<string | null> => {
  const event = {
    action: "shell",
    resources: [command],
    effect: "allow",
    message: undefined,
  };
  evaluateShellPermission(root, event);
  return event.effect === "deny" ? String(event.message) : null;
};

const codexResult = (root: string, command: string) => {
  const result = handleCodexHook({
    session_id: `session-${++sessions}`,
    cwd: root,
    model: "test",
    permission_mode: "default",
    transcript_path: null,
    hook_event_name: "PreToolUse",
    turn_id: "turn-1",
    tool_use_id: "tool-1",
    tool_name: "bash",
    tool_input: { command },
  });
  return result.hookSpecificOutput as {
    hookEventName: string;
    permissionDecision?: string;
    additionalContext?: string;
  };
};

const codexDenies = (root: string, command: string): boolean => {
  const result = codexResult(root, command);
  return result.permissionDecision === "deny";
};

const claudeOutput = (root: string, command: string) => {
  const result = dispatchHook(claudeCodeAdapter, {
    hook_event_name: "PreToolUse",
    session_id: `session-${++sessions}`,
    cwd: root,
    transcript_path: "/tmp/transcript.jsonl",
    permission_mode: "default",
    tool_name: "Bash",
    tool_input: { command },
    tool_use_id: "toolu_1",
  });
  return result.json.hookSpecificOutput as
    | { permissionDecision?: string; additionalContext?: string }
    | undefined;
};
const claudeDenies = (root: string, command: string): boolean =>
  claudeOutput(root, command)?.permissionDecision === "deny";

/** Whether each host denies `command` run in `root`, by host. */
const denialsByHost = async (root: string, command: string) => ({
  opencode: (await opencodeDenial(root, command)) !== null,
  codex: codexDenies(root, command),
  claude_code: claudeDenies(root, command),
});

/** The branch policy's note each host shows beside `command`, which runs, by host. */
const notesByHost = async (root: string, command: string) => {
  expect(await denialsByHost(root, command), command).toEqual(allHosts(false));
  const sessionID = `noted-${++sessions}`;
  const shell = { sessionID, action: "shell", resources: [command], effect: "allow" };
  evaluateShellPermission(root, shell);
  const done = { sessionID, status: "completed" as const, result: { content: "" } };
  showNotes(done);
  const texts = {
    opencode: done.result.content,
    codex: codexResult(root, command).additionalContext,
    claude_code: claudeOutput(root, command)?.additionalContext,
  };
  const rule = (text = "") => /workit: (protected_ref|allowed_pattern):/.exec(text)?.[1] ?? null;
  return {
    opencode: rule(texts.opencode),
    codex: rule(texts.codex),
    claude_code: rule(texts.claude_code),
  };
};

const allNote = (rule: string | null) => ({ opencode: rule, codex: rule, claude_code: rule });

const allHosts = (denied: boolean) => ({
  opencode: denied,
  codex: denied,
  claude_code: denied,
});

/** Run git in `cwd` with a fixed identity; throws on failure. */
const git = (cwd: string, ...args: string[]) => {
  const run = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
};

/**
 * A Workit workspace on feature/x with an `origin` (a local bare repository)
 * that has main and feature/x, and `backup`, a second name for origin.
 */
const workspace = (): string => {
  const root = mkdtempSync(path.join(tmpdir(), "workit-parity-ws-"));
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-q", "--allow-empty", "-m", "init");
  git(root, "switch", "-q", "-c", "feature/x");
  const origin = path.join(root, ".git", "origin.git");
  git(root, "init", "-q", "--bare", origin);
  git(root, "remote", "add", "origin", origin);
  git(root, "remote", "add", "backup", origin);
  git(root, "push", "-q", "origin", "main", "feature/x");
  git(root, "fetch", "-q", "origin");
  mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  return root;
};

test("Given a Workit workspace, When gh api or glab api merges a PR/MR (any flag order, -X/--method, fields, {owner}/{repo}), Then all hosts deny it naming workit pr merge", async () => {
  const root = workspace();
  try {
    for (const command of [
      "gh api -X PUT repos/o/r/pulls/1/merge",
      "gh api repos/o/r/pulls/1/merge -X PUT",
      "gh api --method PUT repos/{owner}/{repo}/pulls/12/merge -f merge_method=squash",
      "gh api --method=PUT /repos/o/r/pulls/3/merge",
      "gh api -XPOST repos/:owner/:repo/pulls/3/merge",
      // Fields without -X make it a POST.
      "gh api repos/o/r/pulls/3/merge -f merge_method=squash",
      // --help as another option's value is not a help request.
      "gh api -H --help -X PUT repos/o/r/pulls/3/merge",
      "gh api repos/o/r/merges -f base=main -f head=feature/x",
      `gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }'`,
      "glab api -X PUT projects/1/merge_requests/1/merge",
      "glab api --method POST projects/group%2Frepo/merge_requests/7/merge",
      "glab api projects/:id/merge_requests/2/merge --method=PUT",
    ]) {
      expect(await denialsByHost(root, command), command).toEqual(allHosts(true));
      const reason = String(await opencodeDenial(root, command));
      expect(reason, command).toContain("workit pr merge");
      expect(reason, command).toContain("api` merge");
    }
    // Reads and other API calls keep running.
    for (const command of [
      "gh api repos/o/r/pulls/3/merge",
      "gh api -X GET repos/o/r/pulls/3/merge",
      "gh api repos/o/r/pulls/3",
      "gh api graphql -f query='query { viewer { login } }'",
      "gh api -X PATCH repos/o/r/pulls/3 -f title=x",
      "glab api projects/1/merge_requests/1",
    ])
      expect(await denialsByHost(root, command), command).toEqual(allHosts(false));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  "Given a Workit workspace, When a git alias, push.default, remote.<name>.push, a glob refspec or another name for origin pushes onto main, Then all hosts deny it",
  async () => {
    const root = workspace();
    try {
      git(root, "config", "alias.pp", "push");
      git(root, "config", "branch.feature/x.remote", "origin");
      git(root, "config", "branch.feature/x.merge", "refs/heads/main");
      const origin = path.join(root, ".git", "origin.git").replaceAll("\\", "/");
      for (const command of [
        "git pp origin HEAD:main",
        "git -c alias.p=push p origin HEAD:main",
        "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0=push git p origin HEAD:main",
        // feature/x tracks main: push.default=upstream pushes onto it.
        "git -c push.default=upstream push",
        "git -c push.default=matching push origin",
        "git -c remote.origin.push=HEAD:main push",
        "git push origin 'refs/heads/*:refs/heads/*'",
        "git push backup HEAD:main",
        `git push '${origin}' HEAD:main`,
        `git -c url.${path.posix.dirname(origin)}/.insteadOf=zz: push zz:origin.git HEAD:main`,
        "git push origin HEAD:heads/main",
        // Quoting hides the tool's name from a text match.
        "g''it push origin HEAD:main",
        // A dry run undone, wrappers with option values, a computed remote.
        "git push --dry-run --no-dry-run origin HEAD:main",
        "nice -n 5 git push origin HEAD:main",
        "timeout -s KILL 30 git push origin HEAD:main",
        'git push "$(git remote get-url origin)" HEAD:main',
      ])
        expect(await denialsByHost(root, command), command).toEqual(allHosts(true));
      for (const command of [
        "git pp origin feature/x",
        "git push",
        "git push origin",
        "git -c push.default=current push",
        "git push origin 'refs/heads/feature/*:refs/heads/feature/*'",
        "git push backup feature/x",
        "git push --dry-run origin HEAD:main",
        "git push -u origin $(git branch --show-current)",
      ])
        expect(await denialsByHost(root, command), command).toEqual(allHosts(false));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    // It runs every host's hook: Linux ~0.8 s, macOS CI over 5 s, a parallel
    // Windows shard 31 s (2026-10-28, #415).
  },
  process.platform === "win32" ? 90_000 : 30_000,
);

test("Given a Workit workspace, When a deferred branch-creation form (#277 ruling mv7kwhzy) names a new off-policy branch, Then it runs with the policy's note on all hosts; an existing or compliant name has none", async () => {
  const root = workspace();
  try {
    git(root, "config", "alias.nb", "switch -c");
    for (const command of [
      "git nb chore/x",
      "git -c alias.nb='switch -c' nb chore/x",
      "git stash branch chore/x",
      "git update-ref refs/heads/chore/x HEAD",
      "printf 'create refs/heads/chore/x HEAD\\n' | git update-ref --stdin",
      "git fetch origin main:chore/x",
      "git fetch origin +refs/heads/main:refs/heads/chore/x",
      "git pull origin main:chore/x",
      "git fetch . HEAD:chore/x",
      "git push . HEAD:chore/x",
      "git symbolic-ref HEAD refs/heads/chore/x",
      "{ git switch -c chore/x; }",
      "if true; then git switch -c chore/x; fi",
      "bash -c -- 'git switch -c chore/x'",
    ])
      expect(await notesByHost(root, command), command).toEqual(allNote("allowed_pattern"));
    for (const command of [
      "git nb feature/ok",
      `git -c alias.nb='!f() { git switch -c "$1"; }; f' nb feature/ok`,
      "git stash branch feature/ok",
      "git update-ref refs/heads/feature/x HEAD",
      "git update-ref -d refs/heads/chore/old",
      "git fetch origin main:feature/x",
      "git fetch origin main",
      "git fetch origin 'refs/heads/*:refs/remotes/origin/*'",
      "git symbolic-ref HEAD",
      "git symbolic-ref HEAD refs/heads/main",
      "echo feature/ok | xargs git switch -c",
      "for b in a b; do git log -1 $b; done",
      'pwsh -Command "git status"',
      "git stash list",
      'echo "git switch -c chore/x"',
    ])
      expect(await notesByHost(root, command), command).toEqual(allNote(null));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("all adapters say the branch policy on every raw branch-creation form", async () => {
  for (const hasTask of [false, true]) {
    const root = mkdtempSync(path.join(tmpdir(), "workit-parity-"));
    try {
      if (hasTask) startTask(root, "opencode");
      for (const [command, rule] of [
        ["git checkout -b main", "protected_ref"],
        ["git switch -c feature/raw", null],
        ["git checkout -b feature/raw", null],
        ["git status --short", null],
        ["gh pr create --fill", null],
        ["git worktree add --detach ../other", null],
        // A path alone names the branch after it.
        ["git worktree add ../other", "allowed_pattern"],
        ['git checkout -b "main"', "protected_ref"],
        // The 2026-10 widgets form that slipped through: a compound command
        // with cd, a start point and a trailing --no-track.
        [
          "git fetch origin develop -q && git switch -c chore/x origin/develop --no-track; git log --oneline -1",
          "allowed_pattern",
        ],
        ["GIT_TRACE=0 git branch chore/y origin/main", "allowed_pattern"],
        ["git worktree add -b fix/z ../wt origin/main", "allowed_pattern"],
        ["git switch -cchore/attached", "allowed_pattern"],
        // A directory that does not exist yet (a clone, git init) is not judged.
        ["git init fresh && cd fresh && git switch -c wip", null],
        ["cd sub && git switch -c feature/ok origin/develop --no-track", null],
      ] as const) {
        expect(await notesByHost(root, command), command).toEqual(allNote(rule));
      }
      expect(codexResult(root, "git status --short")).toEqual({
        hookEventName: "PreToolUse",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("Given a Workit workspace, When a command hides its git under a comment quote, a brace list, another directory spelling or shell construct (review mv828t3f), Then all hosts deny it", async () => {
  const root = workspace();
  try {
    const origin = path.join(root, ".git", "origin.git").replaceAll("\\", "/");
    const top = root.replaceAll("\\", "/");
    for (const command of [
      // A quote inside a comment no longer hides the rest.
      "true # don't worry\ngit push origin HEAD:main",
      // Bash drops the empty word: this runs `git push`.
      "{git,} push origin HEAD:main",
      // --all and --branches push the local main too.
      "git push --all origin",
      "git push --branches origin",
      // The repository named from another directory, or as the cwd.
      `cd /tmp && git --git-dir=${top}/.git push origin HEAD:main`,
      `cd /tmp && GIT_DIR=${top}/.git git push origin HEAD:main`,
      'git -C "$PWD" push origin HEAD:main',
      'git -C "$(git rev-parse --show-toplevel)" push origin HEAD:main',
      'cd "$PWD" && git push origin HEAD:main',
      // A computed name whose literal default is main.
      'git push origin "HEAD:${UNSET:-main}"',
      // Shell constructs that run their command.
      "function f { git push origin HEAD:main; }; f",
      "coproc git push origin HEAD:main",
      "(( x = 1 << 2 ))\ngit push origin HEAD:main",
      "sudo -iu root git push origin HEAD:main",
      "taskset 1 git push origin HEAD:main",
      "watch -n1 git push origin HEAD:main",
      // Other git pushes.
      "git subtree push --prefix=x origin main",
      `git send-pack ${origin} HEAD:refs/heads/main`,
    ])
      expect(await denialsByHost(root, command), command).toEqual(allHosts(true));
    for (const command of [
      "git status # then git push origin HEAD:main",
      "((echo hi) )",
      "git push origin HEAD:$BRANCH",
      'git push origin "HEAD:${TARGET:-feature/x}"',
      "git config --get alias.zz",
      "git remote add up ../elsewhere.git && git push up HEAD:main",
    ])
      expect(await denialsByHost(root, command), command).toEqual(allHosts(false));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Given a GitHub origin, When a push names it with other case, a leading slash or www, Then all hosts deny a push onto main", async () => {
  const root = workspace();
  try {
    git(root, "remote", "set-url", "origin", "https://github.com/Owner/Repo.git");
    for (const command of [
      "git push https://github.com/owner/repo HEAD:main",
      "git push git@github.com:/Owner/Repo.git HEAD:main",
      "git push https://www.github.com/Owner/Repo HEAD:main",
    ])
      expect(await denialsByHost(root, command), command).toEqual(allHosts(true));
    expect(await denialsByHost(root, "git push https://github.com/owner/fork HEAD:main")).toEqual(
      allHosts(false),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Given a Workit workspace, When a forge merge stands behind -R, a doubled slash or a stdin body, Then all hosts deny it", async () => {
  const root = workspace();
  try {
    for (const command of [
      "gh pr -R o/r merge 1",
      "gh pr --repo o/r merge 1",
      "glab mr -R o/r merge 1",
      "gh api -X PUT repos/o/r/pulls/1//merge",
      "gh api -iXPUT repos/o/r/pulls/1/merge",
      "gh api graphql -F query=@- <<'EOF'\nmutation { mergePullRequest(input:{pullRequestId:\"x\"}) { clientMutationId } }\nEOF",
      `echo '{"query":"mutation { mergePullRequest(input:{pullRequestId:1}){clientMutationId} }"}' | gh api graphql --input -`,
      "gh api graphql -f query='mutation { enablePullRequestAutoMerge(input:{pullRequestId:\"x\"}) { clientMutationId } }'",
      'glab api graphql -f query=\'mutation { mergeRequestAccept(input:{projectPath:"o/r", iid:"1"}) { errors } }\'',
      "stdbuf -oL git push origin HEAD:main",
    ])
      expect(await denialsByHost(root, command), command).toEqual(allHosts(true));
    for (const command of [
      "gh pr -R o/r view 1",
      "gh api graphql -F query=@- <<<'query { viewer { login } }'",
    ])
      expect(await denialsByHost(root, command), command).toEqual(allHosts(false));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Given a PR body in a quoted heredoc substitution, When it mentions raw commands in backticks after `1)` or `:)`, Then no host denies it (review M1)", async () => {
  const root = workspace();
  try {
    for (const command of [
      "gh pr create --title 'x' --body \"$(cat <<'EOF'\n## Summary\n1) Run `gh pr merge` only via workit\n2) `git push origin HEAD:main` is denied\nEOF\n)\"",
      "workit pr create --title x --body \"$(cat <<'EOF'\nNote :) then `gh pr merge 1` here\nEOF\n)\"",
      'gh pr create --title x --body "$(cat <<\'EOF\'\nquote "it\'s" (see 3) `git push origin main`\nEOF\n)"',
      "gh pr create --title x --body \"$(cat <<'EOF'\na) b) c) `gh pr merge 2`\nEOF\n)\"",
      "gh pr create --title x --body \"$(printf '%s\\n' '1) `gh pr merge 1`')\"",
    ])
      expect(await denialsByHost(root, command), command).toEqual(allHosts(false));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Given a command nested past the four-level cap, When any host analyzes it, Then every host denies it as unanalyzable where it is the only gate, and lets the rest run; four levels are judged as before", async () => {
  const root = workspace();
  try {
    const nest = {
      eval: (levels: number, inner: string) => `${"eval ".repeat(levels)}${inner}`,
      check: (levels: number, inner: string) => `${"workit check -- ".repeat(levels)}${inner}`,
    };
    // Refused only where no other gate would hold it (#1514).
    const cases: Array<[keyof typeof nest, string, boolean]> = [
      ["eval", "workit feedback x", true],
      ["eval", "git push origin HEAD:main", true],
      ["check", "touch .git/workit/ledger/x", true],
      ["eval", "WORKIT_SESSION_ID=x workit status", false],
      ["eval", "touch notes.txt", false],
    ];
    for (const [shape, inner, sole] of cases) {
      const deep = nest[shape](5, inner);
      expect(await denialsByHost(root, deep), deep).toEqual(allHosts(sole));
      if (sole) expect(String(await opencodeDenial(root, deep)), deep).toContain("nest too deep");
      // Four levels: the same answer as one level, on every host.
      expect(await denialsByHost(root, nest[shape](4, inner)), inner).toEqual(
        await denialsByHost(root, nest[shape](1, inner)),
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Given a pathological command, When any host analyzes it, Then it answers in bounded time, and one it cannot analyze is denied with an unblock only where it names what no other gate holds (review B1, #1514)", async () => {
  const root = workspace();
  try {
    const bomb = `echo ${"{a,b}".repeat(22)}; git push origin HEAD:main`;
    const nested = `echo ${"{".repeat(3000)}a,b${"}".repeat(3000)}; git push origin HEAD:main`;
    for (const command of [bomb, nested]) {
      const started = performance.now();
      expect(claudeDenies(root, command)).toBe(true);
      // Unbounded expansion took ~17 s; 500 ms leaves room for slow CI runners.
      expect(performance.now() - started).toBeLessThan(500);
      expect(await denialsByHost(root, command)).toEqual(allHosts(true));
    }
    const harmless = `echo ${"$(".repeat(100)}true${")".repeat(100)}`;
    expect(await denialsByHost(root, harmless)).toEqual(allHosts(false));
    const deep = `${harmless}; git push origin HEAD:main`;
    expect(await denialsByHost(root, deep)).toEqual(allHosts(true));
    const reason = String(await opencodeDenial(root, deep));
    expect(reason).toContain("could not analyze");
    const claude = dispatchHook(claudeCodeAdapter, {
      hook_event_name: "PreToolUse",
      session_id: "session-1",
      cwd: root,
      tool_name: "Bash",
      tool_input: { command: deep },
      tool_use_id: "toolu_1",
    }).json.hookSpecificOutput as { permissionDecisionReason?: string };
    expect(claude.permissionDecisionReason).toContain("Split it into simpler commands");
    // An everyday brace list still expands and runs.
    expect(await denialsByHost(root, "mkdir -p src/{core,hooks}/{a,b}")).toEqual(allHosts(false));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
