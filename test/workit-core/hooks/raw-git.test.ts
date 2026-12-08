// Audit B1/B2: raw git/forge commands on an agent's shell. Inside a Workit
// workspace a gate bypass (`gh pr merge`, a push onto a protected branch) is
// denied with the workit command to run instead; routine raw delivery
// commands run with a short nudge; a raw commit is recorded for the session
// so its own verdict is not independent. Hooks fail open.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  claudeCodeAdapter,
  codexAdapter,
  cursorAdapter,
  dispatchHook,
} from "@/packages/workit-core/src/hooks/index";
import { rawAction, rawInvocations } from "@/packages/workit-core/src/hooks/raw-git";
import {
  appendObserved,
  checkVerdicts,
  readLedger,
  recordVerdict,
} from "@/packages/workit-core/src/ledger";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";
import { observeShellBefore, observeShellResult } from "@/packages/workit-opencode/src/v2/shell";
import { enforceToolPolicy, observeToolResult } from "@/packages/workit-pi/src/tools";
import { fixture, tempRoot, withProtectedMain } from "./hook-fixtures";

// Spawns git and every host's hook per test: about 19 s on a parallel macOS
// shard (#415).
setDefaultTimeout(process.platform === "win32" ? 60_000 : 30_000);

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => {
  const run = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
};

/** A checkout on `branch` (main exists too); `store` makes it a Workit workspace. */
const repo = (options: { branch?: string; store?: boolean; at?: string } = {}) => {
  const root = options.at ?? tempRoot("workit-raw-git-");
  if (!options.at) roots.push(root);
  mkdirSync(root, { recursive: true });
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-q", "--allow-empty", "-m", "init");
  if (options.branch) git(root, "checkout", "-q", "-b", options.branch);
  if (options.store !== false) mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  return root;
};

const commitFile = (root: string, name: string, extra: string[] = []) => {
  writeFileSync(path.join(root, name), `${name}\n`);
  git(root, "add", name);
  git(root, "commit", "-q", "-m", `feat: ${name}`, ...extra);
  return git(root, "rev-parse", "HEAD");
};

/** Single-quoted for a posix shell (Windows paths keep their backslashes). */
const sq = (value: string) => `'${value}'`;

const claude = (
  cwd: string,
  command: string,
  event = "PreToolUse",
  extra: Record<string, unknown> = {},
) =>
  dispatchHook(claudeCodeAdapter, {
    hook_event_name: event,
    session_id: "s-lead",
    cwd,
    tool_name: "Bash",
    tool_input: { command },
    ...extra,
  });

type ClaudeOut = {
  hookSpecificOutput?: {
    permissionDecision?: string;
    permissionDecisionReason?: string;
    additionalContext?: string;
  };
};
let sessions = 0;
/** One PreToolUse call, by default in a fresh session: each nudge kind shows once per session. */
const claudeOut = (cwd: string, command: string, extra: Record<string, unknown> = {}) =>
  (
    claude(cwd, command, "PreToolUse", { session_id: `s-${++sessions}`, ...extra })
      .json as ClaudeOut
  ).hookSpecificOutput;

/** Pending raw-commit notes in a checkout's store. */
const commitNotes = (root: string) =>
  readdirSync(path.join(root, ".git", "workit", "hooks")).filter((name) =>
    name.startsWith("commit-"),
  );

const commitRows = (root: string) => {
  const ledger = readLedger(root);
  if (!ledger.ok) return [];
  return ledger.value.rows.filter((row) => row.type === "commit.recorded");
};

// ---------------------------------------------------------------------------
// classification (pure string parsing)

const classify = (command: string, dialect: "posix" | "powershell" = "posix") =>
  rawInvocations(command, dialect).map((invocation) => ({
    dir: invocation.dir,
    action: rawAction(invocation),
  }));

const commit = { kind: "commit" as const, amend: false };
/** A push; `[null]` alone is a bare push, which push.default resolves later. */
const push = (targets: Array<string | null>, remote: string | null, blindForce = false) => ({
  kind: "push" as const,
  targets,
  blindForce,
  remote,
  ...(targets.length === 1 && targets[0] === null ? { implicit: true as const } : {}),
});

test("classification: workit check and lock run run the wrapped command in --cwd, relative to the shell and through nested wrappers", () => {
  const dirs = (command: string) => classify(command).map((row) => row.dir);
  expect(dirs("workit check --cwd /lead -- git commit -am x")).toEqual(["/lead"]);
  expect(dirs("workit check --cwd=/lead --shell -- 'git commit -am x'")).toEqual(["/lead"]);
  expect(dirs("workit --cwd /lead check -- git commit -am x")).toEqual(["/lead"]);
  expect(dirs("workit lock run --cwd /lead -- git -C sub push")).toEqual([
    path.join("/lead", "sub"),
  ]);
  expect(dirs("cd /a && workit check --cwd b -- git add .")).toEqual([path.join("/a", "b")]);
  expect(dirs("workit check --cwd /a -- workit check --cwd /lead -- git add .")).toEqual(["/lead"]);
  expect(dirs("workit check --cwd /a -- workit check --cwd b -- git add .")).toEqual([
    path.join("/a", "b"),
  ]);
  // The --cwd scopes the wrapped command only; the next one runs where the shell is.
  expect(dirs("workit check --cwd /lead -- git add . && git add .")).toEqual(["/lead", null]);
  expect(dirs("workit check -- git status")).toEqual([null]);
  expect(classify("workit check --cwd /lead -- git push origin main")[0]).toEqual({
    dir: "/lead",
    action: push(["main"], "origin"),
  });
});

test("classification: chains, cd, -C, env prefixes, quoting and bash -c find the raw command and its directory", () => {
  const table: Array<[string, unknown]> = [
    [
      "git status && git log --oneline -3",
      [
        { dir: null, action: null },
        { dir: null, action: null },
      ],
    ],
    [
      "git fetch origin; git diff main",
      [
        { dir: null, action: null },
        { dir: null, action: null },
      ],
    ],
    [`git commit -m "fix: a; b && c"`, [{ dir: null, action: commit }]],
    [`git commit -m "say \\"hi\\" && go"`, [{ dir: null, action: commit }]],
    ["git commit --amend --no-edit", [{ dir: null, action: { kind: "commit", amend: true } }]],
    ["cd sub && git commit -qam x", [{ dir: "sub", action: commit }]],
    ["git -C ../other commit -m x", [{ dir: "../other", action: commit }]],
    ["cd a && git -C b commit -m x", [{ dir: path.join("a", "b"), action: commit }]],
    [
      "GIT_AUTHOR_NAME=x FOO=1 git -c core.editor=true commit -m y",
      [{ dir: null, action: commit }],
    ],
    ["/usr/bin/git commit -m y", [{ dir: null, action: commit }]],
    [
      "bash -lc 'cd repo && gh pr merge 5 --squash'",
      [{ dir: "repo", action: { kind: "merge", forge: "gh" } }],
    ],
    ["glab mr merge 3", [{ dir: null, action: { kind: "merge", forge: "glab" } }]],
    ["gh pr create --fill", [{ dir: null, action: { kind: "pr-create", forge: "gh" } }]],
    ["gh pr checks 7 --watch", [{ dir: null, action: { kind: "pr-read", forge: "gh" } }]],
    ["gh issue list", [{ dir: null, action: null }]],
    ["git push --force origin HEAD:main", [{ dir: null, action: push(["main"], "origin", true) }]],
    [
      "git push --force-with-lease origin +feature/x",
      [{ dir: null, action: push(["feature/x"], "origin") }],
    ],
    [
      "git push -u origin feature/x:refs/heads/main",
      [{ dir: null, action: push(["main"], "origin") }],
    ],
    ["git push --repo=origin HEAD:main", [{ dir: null, action: push(["main"], "origin") }]],
    ["git push --repo origin main", [{ dir: null, action: push(["main"], "origin") }]],
    ["git push", [{ dir: null, action: push([null], null) }]],
    ["git push origin --tags", [{ dir: null, action: { ...push([], "origin"), allTags: true } }]],
    [
      "git push origin HEAD:refs/tags/v1 --delete",
      [{ dir: null, action: { ...push([], "origin"), tags: ["v1"], deletes: true } }],
    ],
    ["echo git commit", []],
    ["grep -r 'git push' .", []],
    // Help and dry runs change nothing.
    ["gh pr merge --help", [{ dir: null, action: null }]],
    ["gh pr merge -h", [{ dir: null, action: null }]],
    ["git push --help", [{ dir: null, action: null }]],
    ["git push --dry-run origin HEAD:main", [{ dir: null, action: null }]],
    ["git push -n origin HEAD:main", [{ dir: null, action: null }]],
    ["git commit --dry-run -m x", [{ dir: null, action: null }]],
    ["git help push", [{ dir: null, action: null }]],
    ["gh pr help", [{ dir: null, action: null }]],
    // `help` or `-h` as an option's value is no help request.
    ["git commit -m help", [{ dir: null, action: commit }]],
    ["git commit -m -h", [{ dir: null, action: commit }]],
    [
      'gh pr create --title help --body "-h"',
      [{ dir: null, action: { kind: "pr-create", forge: "gh" } }],
    ],
    ["glab mr merge 3 -m --help", [{ dir: null, action: { kind: "merge", forge: "glab" } }]],
    ["git push origin help", [{ dir: null, action: push(["help"], "origin") }]],
    ["git commit -m x -- --help", [{ dir: null, action: commit }]],
    // A subshell's cd ends with it; pushd/popd is a stack.
    [
      "(cd ../other && git status); git push",
      [
        { dir: "../other", action: null },
        { dir: null, action: push([null], null) },
      ],
    ],
    [
      "pushd ../other && git commit -m x && popd && git push",
      [
        { dir: "../other", action: commit },
        { dir: null, action: push([null], null) },
      ],
    ],
    [
      "echo $(cd ../other && git status) && git push",
      [
        { dir: "../other", action: null },
        { dir: null, action: push([null], null) },
      ],
    ],
    // A directory that cannot be known gets no decision.
    ["cd - && git push", [{ dir: undefined, action: push([null], null) }]],
    ["cd $REPO && git push", [{ dir: undefined, action: push([null], null) }]],
    ["popd && git push", [{ dir: undefined, action: push([null], null) }]],
  ];
  for (const [command, expected] of table)
    expect(classify(command) as unknown, command).toEqual(expected);
});

test("classification: BSD xargs -J puts the input where its word stands and -R takes a value, so the git under it is found", () => {
  const rows = (command: string) => classify(command);
  for (const command of [
    "echo /lead | xargs -J % git -C % commit -m x",
    "echo /lead | xargs -J% git -C % commit -m x",
    "echo /lead | xargs -R 2 -I {} git -C {} commit -m x",
  ])
    expect(rows(command), command).toEqual([{ dir: "/lead", action: commit }]);
  // No word matches the -J string: the input is appended, as without -J.
  expect(rows("echo main | xargs -J % git push origin")).toEqual([
    { dir: null, action: push(["main"], "origin") },
  ]);
});

test("classification: PowerShell keeps backslashes as path separators and uses its own quoting", () => {
  expect(classify(String.raw`git -C C:\repo push origin main`, "powershell")).toEqual([
    { dir: String.raw`C:\repo`, action: push(["main"], "origin") },
  ]);
  // The same text in a posix shell escapes the `r`.
  expect(classify(String.raw`git -C C:\repo push origin main`)[0].dir).toBe("C:repo");
  expect(
    classify("Set-Location 'C:\\work\\it''s'; git commit -m \"say `\"hi`\"\"", "powershell"),
  ).toEqual([{ dir: String.raw`C:\work\it's`, action: commit }]);
  expect(
    classify(String.raw`Push-Location "D:\a b"; git push; Pop-Location; git push`, "powershell"),
  ).toEqual([
    { dir: String.raw`D:\a b`, action: push([null], null) },
    { dir: null, action: push([null], null) },
  ]);
});

// ---------------------------------------------------------------------------
// pre-tool decisions

test("G a Workit workspace, W gh pr merge, glab mr merge or a push onto main, T denied with the workit command", async () => {
  await withProtectedMain(() => {
    const root = repo({ branch: "feature/x" });
    for (const command of ["gh pr merge 5 --squash", "cd . && glab mr merge 3"]) {
      const out = claudeOut(root, command);
      expect(out?.permissionDecision, command).toBe("deny");
      expect(out?.permissionDecisionReason, command).toContain("workit pr merge");
    }
    // Outside git-flow the protected trunk only moves through a PR.
    for (const command of [
      "git push --force origin HEAD:main",
      "git push origin feature/x:main",
      "git push origin --delete main",
      "git push origin :main",
      "git push --repo=origin HEAD:main",
    ]) {
      const out = claudeOut(root, command);
      expect(out?.permissionDecision, command).toBe("deny");
      expect(out?.permissionDecisionReason, command).toContain(
        "workit git push --force-with-lease",
      );
      expect(out?.permissionDecisionReason, command).not.toContain("--release");
    }
    // A bare push targets the checked-out branch: refused on main, nudged on a feature branch.
    const onMain = repo();
    expect(claudeOut(onMain, "git push")?.permissionDecision).toBe("deny");
    expect(claudeOut(root, "git push")?.permissionDecision).toBeUndefined();
  });
});

test("per preset, W a raw push onto a protected branch, T only git-flow main and develop name workit git push --release; elsewhere the trunk moves through a PR", async () => {
  await withProtectedMain((configDir) => {
    const table: Array<[Record<string, unknown>, string[], string[]]> = [
      [{ preset: "gitflow" }, ["main", "develop"], []],
      [{ preset: "github-flow" }, [], ["main"]],
      [
        { preset: "custom", allowed: ["task/*"], protected: ["main", "stable"] },
        [],
        ["main", "stable", "develop"],
      ],
    ];
    for (const [branchPolicy, release, other] of table) {
      writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ branchPolicy }));
      const root = repo();
      for (const name of ["develop", "stable"]) git(root, "branch", name);
      const label = String(branchPolicy.preset);
      for (const branch of release) {
        const out = claudeOut(root, `git push origin ${branch}`);
        expect(out?.permissionDecision, `${label} ${branch}`).toBe("deny");
        expect(out?.permissionDecisionReason, `${label} ${branch}`).toContain(
          `workit git push --release ${branch} [--release v<version>]`,
        );
        expect(out?.permissionDecisionReason, branch).toContain("release=true");
      }
      for (const branch of other) {
        const out = claudeOut(root, `git push origin ${branch}`);
        expect(out?.permissionDecision, `${label} ${branch}`).toBe("deny");
        expect(out?.permissionDecisionReason).toContain("land it with `workit pr merge`");
        expect(out?.permissionDecisionReason).not.toContain("--release");
      }
      // A blind force is never a release push.
      const forced = claudeOut(root, "git push --force origin main");
      expect(forced?.permissionDecisionReason).toContain("workit git push --force-with-lease");
      expect(forced?.permissionDecisionReason).not.toContain("--release");
    }
  });
});

test("G help, a dry run or a fork remote, T never denied", async () => {
  await withProtectedMain(() => {
    const root = repo({ branch: "feature/x" });
    git(root, "remote", "add", "origin", path.join(root, "origin.git"));
    git(root, "remote", "add", "fork", path.join(root, "fork.git"));
    for (const command of [
      "gh pr merge --help",
      "git push --help",
      "git push --dry-run origin HEAD:main",
      "git push -n origin HEAD:main",
    ])
      expect(claude(root, command).json, command).toEqual({});
    const fork = claudeOut(root, "git push fork main");
    expect(fork?.permissionDecision).toBeUndefined();
    expect(fork?.additionalContext).toContain("workit git push");
    expect(claudeOut(root, "git push origin main")?.permissionDecision).toBe("deny");
  });
});

test("G a feature branch and a sibling repo on main, W the sibling is entered only in a subshell or pushd/popd, T the push is nudged, not denied", async () => {
  await withProtectedMain(() => {
    const parent = tempRoot("workit-raw-git-pair-");
    roots.push(parent);
    const root = repo({ branch: "feature/x", at: path.join(parent, "work") });
    repo({ at: path.join(parent, "other") });
    for (const command of [
      "(cd ../other && git status); git push",
      "pushd ../other && git status && popd && git push",
    ]) {
      const out = claudeOut(root, command);
      expect(out?.permissionDecision, command).toBeUndefined();
      expect(out?.additionalContext, command).toContain("workit git push");
    }
    // Without the subshell the push really runs in the sibling, on main.
    expect(claudeOut(root, "cd ../other && git push")?.permissionDecision).toBe("deny");
    // `cd -` leaves the directory unknown: no decision at all.
    expect(claude(root, "cd ../other && cd - && git push").json).toEqual({});
  });
});

test("G a protected repository and a sibling folder, W a raw push onto main redirected there by git's environment, T it is denied; one whose target git cannot be read is denied too (#545)", async () => {
  await withProtectedMain(() => {
    const parent = tempRoot("workit-raw-git-env-");
    roots.push(parent);
    const root = repo({ branch: "feature/x", at: path.join(parent, "strict") });
    git(root, "remote", "add", "origin", path.join(parent, "origin.git"));
    // A plain repository outside every Workit workspace.
    const other = repo({ at: path.join(parent, "other"), store: false });
    const gitDir = sq(path.join(root, ".git"));
    for (const command of [
      `GIT_DIR=${gitDir} GIT_WORK_TREE=${sq(root)} git push origin main`,
      `env GIT_DIR=${gitDir} git push origin main`,
      `export GIT_DIR=${gitDir}; git push origin main`,
      `git --git-dir=${gitDir} push origin main`,
      // The common directory holds the refs and the remotes git pushes.
      `GIT_COMMON_DIR=${gitDir} git push origin main`,
      `export GIT_COMMON_DIR=${gitDir}; git push origin main`,
      // Where git would push cannot be read: refused rather than waved through.
      "GIT_DIR=$STRICT git push origin main",
      'git --git-dir "$STRICT" push origin main',
    ])
      expect(claudeOut(other, command)?.permissionDecision, command).toBe("deny");
    const unknown = claudeOut(other, "GIT_DIR=$STRICT git push origin main");
    expect(unknown?.permissionDecisionReason).toContain("Unset GIT_DIR, or cd into the repository");
    // Reads and a dotfile repository's own push stay allowed.
    for (const command of [
      "GIT_DIR=$STRICT git status",
      `GIT_DIR=${gitDir} git log -1`,
      "GIT_DIR=$HOME/.dotfiles GIT_WORK_TREE=$HOME git commit -qam x",
    ])
      expect(claudeOut(other, command)?.permissionDecision, command).toBeUndefined();
  });
});

test("G Claude Code's PowerShell tool, W git -C <path with a backslash> push onto main, T the path is read as PowerShell does", async () => {
  await withProtectedMain(() => {
    const parent = tempRoot("workit-raw-git-ps-");
    roots.push(parent);
    // `a\b`: nested directories on Windows, one directory name elsewhere.
    const at =
      process.platform === "win32" ? path.join(parent, "a", "b") : path.join(parent, "a\\b");
    repo({ branch: "feature/x", at });
    const command = String.raw`git -C a\b push origin HEAD:main`;
    const powershell = claudeOut(parent, command, { tool_name: "PowerShell" });
    expect(powershell?.permissionDecision).toBe("deny");
    // Bash reads `a\b` as `ab`, which is no repository.
    expect(claude(parent, command).json).toEqual({});
    // The branch policy reads the same dialect (event.dialect reaches shellPolicy).
    const create = String.raw`git -C a\b switch -c chore/x`;
    const created = claudeOut(parent, create, { tool_name: "PowerShell" });
    expect(created?.permissionDecision).toBe("deny");
    expect(created?.permissionDecisionReason).toContain("branch_policy_denied");
    expect(claudeOut(parent, create)?.permissionDecision).toBeUndefined();
  });
});

test("G a Workit workspace, W routine raw delivery commands, T they run with a nudge naming the workit equivalent", async () => {
  await withProtectedMain(() => {
    const root = repo({ branch: "feature/x" });
    const nudges: Array<[string, string]> = [
      ["git commit -qam 'feat: x'", "workit git commit -m"],
      ["git push -u origin feature/x", "workit git push"],
      ["git push --force origin feature/x", "workit git push --force-with-lease"],
      ["gh pr create --fill", "workit pr create"],
      ["glab mr create --fill", "workit pr create"],
    ];
    // A commit whose message is "help" is still a commit.
    nudges.push(["git commit -m help", "workit git commit -m"]);
    for (const [command, verb] of nudges) {
      const out = claudeOut(root, command);
      expect(out?.permissionDecision, command).toBeUndefined();
      expect(out?.additionalContext, command).toContain(verb);
    }
    // Read-only git and gh run raw with no nudge (#428).
    for (const command of [
      "git status",
      "git log -3",
      "git diff main",
      "git show HEAD",
      "git branch --list",
      "git rev-parse HEAD",
      "git fetch origin",
      "gh pr view 4 && gh pr checks 4",
      "gh pr list",
      "gh pr status",
      "gh pr diff 4",
      "gh run view 1",
      "gh run list",
    ])
      expect(claude(root, command).json, command).toEqual({});
  });
});

test("G a repository Workit does not manage, W gh pr merge or a push onto main, T no decision", async () => {
  await withProtectedMain(() => {
    const root = repo({ store: false });
    // A raw commit on main is denied even here: the config names main protected (raw-git-commit.test.ts).
    for (const command of ["gh pr merge 5", "git push origin HEAD:main"])
      expect(claude(root, command).json, command).toEqual({});
  });
});

test("G a workspaces.json entry matching the checkout (no store yet), T it is a Workit workspace", async () => {
  await withProtectedMain((configDir) => {
    const root = repo({ store: false });
    writeFileSync(
      path.join(configDir, "workspaces.json"),
      JSON.stringify({ workspaces: [{ name: "w", glob: `${root.replaceAll("\\", "/")}/**` }] }),
    );
    expect(claudeOut(root, "gh pr merge 2")?.permissionDecision).toBe("deny");
  });
});

// ---------------------------------------------------------------------------
// per-host output shapes

test("each host renders the deny on its own channel and the nudge without granting permission", async () => {
  await withProtectedMain(() => {
    const root = repo({ branch: "feature/x" });
    const codex = (command: string) =>
      dispatchHook(
        codexAdapter,
        fixture("codex", "pre-tool-use-bash", root, { tool_input: { command } }),
        {},
      );
    expect(codex("gh pr merge 1").json).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("workit pr merge"),
      },
    });
    expect(codex("git commit -m x").json).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: expect.stringContaining("workit git commit"),
      },
    });

    // Each host in its own checkout: the live-session guard (#274) refuses a
    // second host's session where it cannot tell processes apart (Windows).
    const cursorRoot = repo({ branch: "feature/x" });
    const cursor = (command: string) =>
      dispatchHook(
        cursorAdapter,
        fixture("cursor", "before-shell-execution", cursorRoot, { command }),
      );
    const denied = cursor("gh pr merge 1");
    expect(denied.exitCode).toBe(2);
    expect(denied.json).toMatchObject({
      permission: "deny",
      agent_message: expect.stringContaining("workit pr merge"),
    });
    const nudged = cursor("git commit -m x");
    expect(nudged.exitCode).toBe(0);
    // Cursor's shell has no session id: the nudge names the conversation's.
    expect(nudged.json).toEqual({
      agent_message: expect.stringMatching(/workit --session \S+ git commit/),
    });

    // The in-process hosts get their own checkout: the live-session guard
    // (#274) refuses one host's session in a checkout another host's owns.
    const shared = repo({ branch: "feature/x" });
    const opencode = (command: string, workdirs?: Map<string, string>) => {
      const event = { sessionID: "ses_1", action: "shell", resources: [command], effect: "allow" };
      evaluateShellPermission(shared, event, workdirs);
      return event as typeof event & { message?: string };
    };
    expect(opencode("gh pr merge 1")).toMatchObject({
      effect: "deny",
      message: expect.stringContaining("workit pr merge"),
    });
    expect(opencode("git commit -m x").effect).toBe("allow");
    // The shell tool's workdir (noted by execute.before) is where `git push` runs.
    const onMain = repo();
    expect(opencode("git push").effect).toBe("allow");
    expect(opencode("git push", new Map([["ses_1", onMain]])).effect).toBe("deny");

    // Pi gets its own checkout: on Windows (no pid start time) OpenCode's
    // live-session marker in `shared` would refuse a different host.
    const piRoot = repo({ branch: "feature/x" });
    const ctx = {
      cwd: piRoot,
      isProjectTrusted: () => true,
      sessionManager: { getSessionId: () => "pi-1" },
    };
    expect(
      enforceToolPolicy(
        { toolName: "bash", input: { command: "glab mr merge 2" } } as never,
        ctx as never,
      ),
    ).toEqual({ block: true, reason: expect.stringContaining("workit pr merge") });
    expect(
      enforceToolPolicy(
        { toolName: "bash", input: { command: "git commit -m x" } } as never,
        ctx as never,
      ),
    ).toBeUndefined();
  });
});

/**
 * A Workit workspace on feature/x with a tag and a real (local, bare)
 * origin: a branch the remote already has is never judged.
 */
const pushWorkspace = () => {
  const root = repo({ branch: "feature/x" });
  git(root, "tag", "v1.0.0");
  git(root, "tag", "v1");
  git(root, "tag", "v1.4");
  const origin = path.join(root, "origin.git");
  git(root, "init", "-q", "--bare", origin);
  git(root, "remote", "add", "origin", origin);
  return { root, origin };
};

type PushHost = "claude_code" | "codex" | "cursor" | "opencode" | "pi";

/** The deny reason one host gives for `command` in `root` (it must deny). */
const denialOn = (host: PushHost, root: string, command: string): string => {
  switch (host) {
    case "claude_code":
      return String(claudeOut(root, command)?.permissionDecisionReason);
    case "codex": {
      const out = dispatchHook(
        codexAdapter,
        fixture("codex", "pre-tool-use-bash", root, { tool_input: { command } }),
        {},
      ).json as { hookSpecificOutput?: { permissionDecisionReason?: string } };
      return String(out.hookSpecificOutput?.permissionDecisionReason);
    }
    case "cursor": {
      const out = dispatchHook(
        cursorAdapter,
        fixture("cursor", "before-shell-execution", root, { command }),
      );
      expect(out.exitCode, `cursor ${command}`).toBe(2);
      return String((out.json as { agent_message?: string }).agent_message);
    }
    case "opencode": {
      const event = { sessionID: "ses_1", action: "shell", resources: [command], effect: "allow" };
      evaluateShellPermission(root, event);
      expect(event.effect, `opencode ${command}`).toBe("deny");
      return String((event as { message?: string }).message);
    }
    case "pi": {
      const pi = enforceToolPolicy(
        { toolName: "bash", input: { command } } as never,
        {
          cwd: root,
          isProjectTrusted: () => true,
          sessionManager: { getSessionId: () => "pi-1" },
        } as never,
      ) as { reason?: string } | undefined;
      return String(pi?.reason);
    }
  }
};

// One test per host: each pays its own git spawns (slow on Windows CI).
for (const host of ["claude_code", "codex", "cursor", "opencode", "pi"] as const)
  test(`G a Workit workspace, W a raw push onto an off-policy name or of a tag, T ${host} denies it with the closest name or the release command`, async () => {
    await withProtectedMain(() => {
      const { root } = pushWorkspace();
      const denial = (command: string) => denialOn(host, root, command);
      for (const command of [
        "git push origin HEAD:refs/heads/chore/x",
        "git push origin HEAD:chore/x",
        "git push -u origin chore/x",
      ]) {
        const reason = denial(command);
        expect(reason, command).toContain('allowed_pattern: branch "chore/x"');
        expect(reason, command).toContain('use "feature/x"');
      }
      for (const command of ["git push origin v1.0.0", "git push origin refs/tags/v1.0.0"])
        expect(denial(command), command).toContain("workit git push --release v1.0.0");
      // A floating alias names the verb that moves it, never git push --release.
      for (const command of ["git push origin v1", "git push origin refs/tags/v1.4"]) {
        const reason = denial(command);
        expect(reason, command).toContain("workit release tag v1.<minor>.<patch> --float-major");
        expect(reason, command).not.toContain("git push --release");
      }
      expect(denial("git push --tags")).toContain("workit git push --release v<version>");
      // --all and --branches expand to the local branches new on the remote.
      git(root, "branch", "chore/local");
      for (const command of ["git push --all origin", "git push --branches"])
        expect(denial(command), command).toContain('allowed_pattern: branch "chore/local"');
      git(root, "branch", "-D", "chore/local");
      expect(denial("git push --mirror origin")).toContain("--mirror");
    });
  });

test("G a Workit workspace, W a raw push of a compliant, deleted or already-remote name, T it runs", async () => {
  await withProtectedMain(() => {
    const { root, origin } = pushWorkspace();
    const allowed = (command: string) =>
      expect(claudeOut(root, command)?.permissionDecision, command).toBeUndefined();
    // Deleting an off-policy branch is not a new name; a compliant push still runs.
    allowed("git push origin --delete chore/old");
    allowed("git push origin :chore/old");
    allowed("git push -u origin feature/x");
    // --follow-tags only pushes tags the pushed commits reach: not a tag push.
    allowed("git push --follow-tags origin feature/x");
    // A branch the remote already has (a bot or legacy name) is not new:
    // seen through the tracking ref, or through ls-remote when never fetched.
    git(root, "branch", "dependabot/npm/x");
    git(root, "push", "-q", "origin", "dependabot/npm/x");
    git(root, "fetch", "-q", "origin");
    allowed("git push origin dependabot/npm/x");
    allowed("git push --force-with-lease origin dependabot/npm/x");
    git(root, "branch", "my-legacy");
    git(root, "push", "-q", origin, "my-legacy");
    // Newer git updates the tracking ref when the pushed URL matches a
    // configured remote; drop it so the name is only seen through ls-remote.
    git(root, "update-ref", "-d", "refs/remotes/origin/my-legacy");
    expect(() =>
      git(root, "rev-parse", "--verify", "-q", "refs/remotes/origin/my-legacy"),
    ).toThrow();
    allowed("git push origin my-legacy");
    git(root, "switch", "-q", "my-legacy");
    allowed("git push");
    git(root, "switch", "-q", "feature/x");
  });
});

test("G OpenCode, W a raw branch creation, T the branch policy is read in the shell tool's workdir like the other hosts", async () => {
  await withProtectedMain((configDir) => {
    const work = repo({ branch: "feature/x" });
    const other = repo({ branch: "feature/x" });
    // Only `work` has a workspace policy that refuses chore/*.
    writeFileSync(
      path.join(configDir, "config.json"),
      JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
    );
    writeFileSync(
      path.join(configDir, "workspaces.json"),
      JSON.stringify({
        workspaces: [
          {
            name: "work",
            glob: `${work.replaceAll("\\", "/")}/**`,
            branchPolicy: { preset: "custom", allowed: ["feature/*"], protected: ["main"] },
          },
        ],
      }),
    );
    const opencode = (workdirs?: Map<string, string>) => {
      const event = {
        sessionID: "ses_1",
        action: "shell",
        resources: ["git switch -c chore/x"],
        effect: "allow",
      };
      evaluateShellPermission(other, event, workdirs);
      return event.effect;
    };
    expect(opencode()).toBe("allow");
    expect(opencode(new Map([["ses_1", work]]))).toBe("deny");
  });
});

// ---------------------------------------------------------------------------
// recording raw commits (B2)

const asLead = { host: "claude_code", session: "s-lead", agentId: null };

/** Claude PreToolUse, `run` (the command's effect), then PostToolUse, one tool-use id. */
const claudeCall = (cwd: string, command: string, run: () => void, session = "s-lead") => {
  const ids = { tool_use_id: `tu-${Math.random().toString(36).slice(2)}`, session_id: session };
  claude(cwd, command, "PreToolUse", ids);
  run();
  return claude(cwd, command, "PostToolUse", { ...ids, tool_response: { stdout: "" } });
};

test("G a raw commit and no hook record, T the author's own verdict reads as independent (the gap this closes)", async () => {
  await withProtectedMain(() => {
    const root = repo({ branch: "feature/x" });
    commitFile(root, "a.txt");
    expect(recordVerdict({ cwd: root, actor: asLead }, { result: "verified", how: "x" }).ok).toBe(
      true,
    );
  });
});

test("G Claude Pre/PostToolUse around a raw git commit, T commit.recorded names the session and its verdict is not independent", async () => {
  await withProtectedMain(() => {
    const root = repo({ branch: "feature/x" });
    let sha = "";
    const post = claudeCall(root, "git commit -m 'feat: a.txt'", () => {
      sha = commitFile(root, "a.txt");
    });
    expect(post.json).toEqual({});
    expect(commitRows(root)).toEqual([
      expect.objectContaining({
        branch: "feature/x",
        sha,
        session: "s-lead",
        observer: "host_hook",
        actor: expect.objectContaining({ host: "claude_code", session: "s-lead" }),
      }),
    ]);
    // The marker is spent: a repeated PostToolUse records nothing more.
    claude(root, "git commit -m 'feat: a.txt'", "PostToolUse");
    expect(commitRows(root)).toHaveLength(1);

    const refused = recordVerdict({ cwd: root, actor: asLead }, { result: "verified", how: "x" });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toContain("author_verdict");
    const ledger = readLedger(root);
    if (!ledger.ok) throw new Error(ledger.error);
    expect(checkVerdicts(root, "feature/x", ledger.value.rows).authors).toEqual(["s-lead"]);
    expect(
      recordVerdict(
        { cwd: root, actor: { ...asLead, session: "s-lead-v1" } },
        { result: "verified", how: "ran it" },
      ).ok,
    ).toBe(true);
  });
});

test("G a raw commit whose message is help, T it is still recorded for the session", async () => {
  await withProtectedMain(() => {
    const root = repo({ branch: "feature/x" });
    let sha = "";
    claudeCall(root, "git commit -m help", () => {
      sha = commitFile(root, "help.txt");
    });
    expect(commitRows(root)).toEqual([expect.objectContaining({ sha, session: "s-lead" })]);
  });
});

test("G a raw commit that fails (also behind || true), T nothing is recorded, even with a recent HEAD", async () => {
  await withProtectedMain(() => {
    const root = repo({ branch: "feature/x" });
    commitFile(root, "recent.txt"); // someone's commit, seconds ago
    for (const command of [
      "git commit -m 'feat: nothing'",
      "git commit -m 'feat: nothing' || true",
    ])
      claudeCall(root, command, () => {
        // Nothing staged: the commit fails and HEAD stays.
        spawnSync("git", ["commit", "-q", "-m", "feat: nothing"], { cwd: root });
      });
    expect(commitRows(root)).toEqual([]);
  });
});

test("G a PostToolUse with no PreToolUse note, T nothing is recorded", async () => {
  await withProtectedMain(() => {
    const root = repo({ branch: "feature/x" });
    commitFile(root, "b.txt");
    claude(root, "git commit -m x", "PostToolUse", { tool_use_id: "never-noted" });
    expect(commitRows(root)).toEqual([]);
  });
});

test("G another session commits during this session's failing commit, T this session records nothing", async () => {
  await withProtectedMain(() => {
    const root = repo({ branch: "feature/x" });
    // Another session's workit commit: a Workit-Session trailer names it.
    claudeCall(root, "git commit -m 'feat: mine' || true", () => {
      commitFile(root, "theirs.txt", ["--trailer", "Workit-Session: s-other"]);
    });
    // Another session's raw commit its own hook already recorded.
    claudeCall(root, "git commit -m 'feat: mine' || true", () => {
      const sha = commitFile(root, "theirs2.txt");
      const row = appendObserved(root, {
        type: "commit.recorded",
        actor: { host: "codex_cli", session: "s-other2", agentId: null },
        branch: "feature/x",
        head: sha,
        sha,
        session: "s-other2",
      });
      if (!row.ok) throw new Error(row.error);
    });
    expect(commitRows(root).map((row) => row.session)).toEqual(["s-other2"]);
  });
});

test("G an old HEAD (made before the note), T nothing is recorded", async () => {
  await withProtectedMain(() => {
    const root = repo({ branch: "feature/x" });
    claudeCall(root, "git commit -m old", () => {
      writeFileSync(path.join(root, "c.txt"), "c\n");
      git(root, "add", "c.txt");
      spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "old"], {
        cwd: root,
        env: { ...process.env, GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" },
      });
    });
    expect(commitRows(root)).toEqual([]);
  });
});

test("G Codex Pre/PostToolUse around a raw amend in another directory (cd x &&), T it is recorded there", async () => {
  await withProtectedMain(() => {
    const parent = tempRoot("workit-raw-git-parent-");
    roots.push(parent);
    const root = repo({ branch: "feature/y" });
    commitFile(root, "b.txt");
    const command = `cd ${sq(root)} && git commit --amend --no-edit -m 'feat: b2'`;
    const payload = (event: string) => ({
      hook_event_name: event,
      session_id: "codex-thread-1",
      cwd: parent,
      tool_name: "Bash",
      tool_use_id: "call-7",
      tool_input: { command },
      tool_response: "ok",
    });
    expect(dispatchHook(codexAdapter, payload("PreToolUse"), {}).error).toBeNull();
    git(root, "commit", "-q", "--amend", "--no-edit", "-m", "feat: b2");
    const amended = git(root, "rev-parse", "HEAD");
    expect(dispatchHook(codexAdapter, payload("PostToolUse"), {}).error).toBeNull();
    expect(commitRows(root)).toEqual([
      expect.objectContaining({ sha: amended, session: "codex-thread-1", branch: "feature/y" }),
    ]);
  });
});

test("G Cursor (no post-tool event), W a raw commit, T the session's next shell command records it", async () => {
  await withProtectedMain(() => {
    const root = repo({ branch: "feature/x" });
    const cursor = (command: string) =>
      dispatchHook(cursorAdapter, fixture("cursor", "before-shell-execution", root, { command }));
    cursor("git commit -m 'feat: c'");
    const sha = commitFile(root, "c.txt");
    expect(commitRows(root)).toEqual([]);
    expect(cursor("ls").exitCode).toBe(0);
    const session = String(fixture("cursor", "before-shell-execution", root).conversation_id);
    expect(commitRows(root)).toEqual([
      expect.objectContaining({ sha, session, branch: "feature/x" }),
    ]);
    // The commit note is settled; only the per-session nudge marker remains.
    expect(commitNotes(root)).toEqual([]);
  });
});

test("G a commit run in a workspace from an unrelated repository, T the note lives in the workspace and no store appears in the unrelated one", async () => {
  await withProtectedMain(() => {
    const unrelated = repo({ store: false });
    const workspace = repo({ branch: "feature/x" });
    dispatchHook(
      cursorAdapter,
      fixture("cursor", "before-shell-execution", unrelated, {
        command: `cd ${sq(workspace)} && git commit -m 'feat: d'`,
      }),
    );
    expect(existsSync(path.join(unrelated, ".git", "workit"))).toBe(false);
    expect(commitNotes(workspace)).toHaveLength(1);
  });
});

test("G OpenCode and Pi shell calls around a raw commit, T recorded for the session and the nudge is appended", async () => {
  await withProtectedMain(() => {
    const root = repo({ branch: "feature/x" });
    const call = {
      tool: "shell",
      sessionID: "ses_oc",
      id: "call-1",
      input: { command: "git commit -m 'feat: d'" },
    };
    observeShellBefore(root, call, new Map());
    const sha = commitFile(root, "d.txt");
    const after = {
      ...call,
      status: "completed" as const,
      result: { content: "[feature/x abc] feat: d" },
    };
    observeShellResult(root, after);
    expect(after.result.content).toContain("workit git commit -m");
    expect(commitRows(root)).toEqual([expect.objectContaining({ sha, session: "ses_oc" })]);

    const ctx = {
      cwd: root,
      isProjectTrusted: () => true,
      sessionManager: { getSessionId: () => "pi-1" },
    };
    const input = { command: "git commit -m 'feat: e'" };
    void enforceToolPolicy({ toolName: "bash", toolCallId: "t1", input } as never, ctx as never);
    const sha2 = commitFile(root, "e.txt");
    const result = observeToolResult(
      {
        type: "tool_result",
        toolName: "bash",
        toolCallId: "t1",
        input,
        content: [{ type: "text", text: "ok" }],
        isError: false,
        details: undefined,
      } as never,
      ctx as never,
    );
    expect(result?.content.at(-1)).toEqual({
      type: "text",
      text: expect.stringContaining("workit git commit -m"),
    });
    expect(commitRows(root).at(-1)).toEqual(
      expect.objectContaining({ sha: sha2, session: "pi-1" }),
    );
  });
});

// ---------------------------------------------------------------------------
// fail open

test("G an unreadable branch policy on Cursor, W a push onto main, T the hook still defers to Cursor (fail open)", async () => {
  await withProtectedMain((configDir) => {
    const root = repo({ branch: "feature/x" });
    writeFileSync(path.join(configDir, "workspaces.json"), "{ not json");
    const out = dispatchHook(
      cursorAdapter,
      fixture("cursor", "before-shell-execution", root, { command: "git push origin HEAD:main" }),
    );
    expect(out.error).toBeNull();
    expect(out.exitCode).toBe(0);
    expect(out.json).not.toHaveProperty("permission");
  });
});

test("G an unwritable ledger, W a raw commit PostToolUse, T no error escapes and nothing is denied", async () => {
  await withProtectedMain(() => {
    const root = repo({ branch: "feature/x" });
    const store = path.join(root, ".git", "workit");
    writeFileSync(path.join(store, "ledger"), "a file where the ledger directory belongs");
    const out = claudeCall(root, "git commit -m x", () => commitFile(root, "f.txt"));
    expect(out.error).toBeNull();
    expect(out.json).toEqual({});
    expect(existsSync(path.join(store, "ledger", "ledger.jsonl"))).toBe(false);
  });
});

test("G one main session, W repeated raw push / commit, T each nudge kind shows once; a command running workit gets none; denies still apply", async () => {
  await withProtectedMain(() => {
    const root = repo({ branch: "feature/x" });
    const say = (command: string, session = "s-throttle") =>
      claudeOut(root, command, { session_id: session })?.additionalContext ?? "";
    expect(say("git push -u origin feature/x")).toContain("workit git push");
    expect(say("git push origin feature/x")).toBe("");
    // A blind force push is its own kind: its warning still shows once.
    expect(say("git push --force origin feature/x")).toContain("--force-with-lease");
    expect(say("git commit -qam 'feat: x'")).toContain("workit git commit -m");
    expect(say("git commit -qam 'feat: y'")).toBe("");
    // Another session, or a subagent of this one, is nudged on its own.
    expect(say("git push origin feature/x", "s-other")).toContain("workit git push");
    expect(
      claudeOut(root, "git push origin feature/x", { session_id: "s-throttle", agent_id: "a1" })
        ?.additionalContext,
    ).toContain("workit git push");
    // A Workit role's start text already says how it runs git (steering.ts):
    // an implementer or a judge gets no git nudge, and denies still apply.
    for (const agent_type of ["workit:implementer", "workit:verifier"]) {
      const agent = { session_id: "s-role", agent_id: `a-${agent_type.slice(7)}`, agent_type };
      for (const command of [
        "git commit -qam 'feat: r'",
        "git push origin feature/x",
        "gh pr create --fill",
      ])
        expect(claudeOut(root, command, agent)?.additionalContext ?? "", command).not.toMatch(
          /(?:^|\n)workit: /,
        );
      expect(claudeOut(root, "gh pr merge 4", agent)?.permissionDecision).toBe("deny");
    }
    // A command that runs a workit verb itself gets no raw-git nudge (the
    // once-per-session workit-ship skill line is a different nudge).
    for (const [index, command] of [
      "gh pr view 5 && workit pr merge --pr 5",
      "workit git commit -m 'feat: z' && git push",
      "npx -y @workit-dev/cli pr create --fill; gh pr view",
      "bash -c 'workit ci wait --pr 5 && gh pr view 5'",
    ].entries())
      expect(say(command, `s-verb-${index}`), command).not.toMatch(/(?:^|\n)workit: /);
    // Denies are unaffected by the throttle and by a workit verb.
    for (let index = 0; index < 2; index++)
      expect(
        claudeOut(root, "workit pr status && gh pr merge 4", { session_id: "s-throttle" })
          ?.permissionDecision,
      ).toBe("deny");
  });
});

test("G Claude Code's PowerShell tool, W a raw push hides in an assignment, a script block, a continued line or Start-Process, T it is denied (review mv828t3f)", async () => {
  await withProtectedMain(() => {
    const root = repo({ branch: "feature/x" });
    const ps = (command: string) =>
      claudeOut(root, command, { tool_name: "PowerShell" })?.permissionDecision;
    for (const command of [
      "$null = git push origin HEAD:main",
      "$out = git push origin HEAD:main 2>&1",
      "git push `\n origin HEAD:main",
      "Invoke-Expression -Command 'git push origin HEAD:main'",
      "Invoke-Command -ScriptBlock { git push origin HEAD:main }",
      "Invoke-Command { git push origin HEAD:main }",
      "1 | ForEach-Object { git push origin HEAD:main }",
      "1 | % { git push origin HEAD:main }",
      ". { git push origin HEAD:main }",
      "try { git push origin HEAD:main } catch {}",
      "Start-Process git -ArgumentList 'push','origin','HEAD:main' -Wait",
      "$r = gh pr merge 1",
      "<# note #> git push origin HEAD:main",
    ])
      expect(ps(command), command).toBe("deny");
    for (const command of [
      "git status # git push origin HEAD:main",
      "$h = @{ a = 1 }; git log -1",
      "Start-Process notepad -ArgumentList 'x.txt'",
    ])
      expect(ps(command), command).toBeUndefined();
  });
});

test("G a permissive branch policy, W a push onto heads/main, T it is denied as main (heads/ reaches refs/heads/)", async () => {
  await withProtectedMain((configDir) => {
    writeFileSync(
      path.join(configDir, "config.json"),
      JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
    );
    const root = repo({ branch: "feature/x" });
    expect(claudeOut(root, "git push origin HEAD:heads/main")?.permissionDecision).toBe("deny");
    expect(claudeOut(root, "git push origin HEAD:heads-up")?.permissionDecision).toBeUndefined();
  });
});
