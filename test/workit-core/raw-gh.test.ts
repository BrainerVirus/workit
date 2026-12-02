// #1014: a raw `gh pr ready|merge|edit` (or `glab mr merge|update`) in a
// Workit workspace is denied with the `workit pr …` call that does the same,
// as `Retry as:`. #1027: a `gh api`/`glab api` call that writes a ref is
// denied like a raw push of it. Raw-git hints name `workit git push` for a
// first push and `workit git commit` for a root commit. A retry built from
// the agent's words keeps a `$VAR` expandable (heavy gate, ytrack guard too).
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { heavyPlan } from "@/packages/workit-core/src/core/heavy";
import {
  claudeCodeAdapter,
  codexAdapter,
  cursorAdapter,
  dispatchHook,
} from "@/packages/workit-core/src/hooks/index";
import { rawAction, rawInvocations, shellWord } from "@/packages/workit-core/src/hooks/raw-git";
import { ytrackGate } from "@/packages/workit-core/src/hooks/ytrack-guard";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";
import { enforceToolPolicy } from "@/packages/workit-pi/src/tools";
import { fixture, tempRoot, withProtectedMain } from "./hooks/hook-fixtures";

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

/** A Workit workspace on feature/x whose origin is github.com/o/r (or `origin`, or none). */
const workspace = (options: { origin?: string | null; commit?: boolean; branch?: string } = {}) => {
  const root = tempRoot("workit-raw-gh-");
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  if (options.commit !== false) {
    git(root, "commit", "-q", "--allow-empty", "-m", "init");
    git(root, "checkout", "-q", "-b", options.branch ?? "feature/x");
  }
  const origin = options.origin === undefined ? "git@github.com:o/r.git" : options.origin;
  if (origin) git(root, "remote", "add", "origin", origin);
  mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  return root;
};

let sessions = 0;
const claude = (cwd: string, command: string) => {
  const out = (
    dispatchHook(claudeCodeAdapter, {
      hook_event_name: "PreToolUse",
      session_id: `s-gh-${++sessions}`,
      cwd,
      tool_name: "Bash",
      tool_input: { command },
    }).json as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    }
  ).hookSpecificOutput;
  return { decision: out?.permissionDecision, reason: out?.permissionDecisionReason ?? "" };
};

const retryOf = (reason: string) => /\nRetry as: (.+)$/.exec(reason)?.[1] ?? null;

test("Given gh pr ready, merge or edit in a Workit workspace, When the hook runs, Then each is denied with the faithful workit pr call as Retry as, and that call passes the hook", async () => {
  await withProtectedMain(() => {
    const root = workspace();
    for (const [command, retry] of [
      ["gh pr ready 6 -R o/r", "workit pr ready --pr 6"],
      ["gh pr ready", "workit pr ready"],
      ["gh pr ready --undo https://github.com/o/r/pull/12", "workit pr ready --pr 12 --undo"],
      ["gh pr -R o/r ready 6", "workit pr ready --pr 6"],
      ["gh pr merge 3 --squash --delete-branch", "workit pr merge --pr 3 --squash --delete-branch"],
      [
        "gh pr merge 3 -s -d -t 'fix: x'",
        "workit pr merge --pr 3 --squash --delete-branch --subject 'fix: x'",
      ],
      ["gh pr merge feature/x --rebase", "workit pr merge --rebase"],
      [
        "gh pr edit 4 --title 'feat: y' --add-label a,b --base main",
        "workit pr edit --pr 4 --title 'feat: y' --add-label a --add-label b --base main",
      ],
      ["gh pr edit 4 --title=-leading", "workit pr edit --pr 4 --title=-leading"],
      ["glab mr merge 3 --squash -d -y", "workit pr merge --pr 3 --squash --delete-branch"],
      ["glab mr update 5 --ready", "workit pr ready --pr 5"],
      ["glab mr update 5 --draft", "workit pr ready --pr 5 --undo"],
      [
        "glab mr update !5 --label x --target-branch main",
        "workit pr edit --pr 5 --add-label x --base main",
      ],
      // The PR number in a variable stays a variable.
      ["gh pr ready $n -R o/r", 'workit pr ready --pr "$n"'],
    ]) {
      const out = claude(root, command);
      expect(out.decision, command).toBe("deny");
      expect(retryOf(out.reason), command).toBe(retry);
      expect(claude(root, retry).decision, retry).toBeUndefined();
    }
  });
});

test("Given a loop of raw gh pr ready calls, When the hook runs, Then it names each workit call and retries the first", async () => {
  await withProtectedMain(() => {
    const root = workspace();
    const out = claude(root, "for n in 7 8; do gh pr ready $n -R o/r; done");
    expect(out.decision).toBe("deny");
    expect(out.reason).toContain("`workit pr ready --pr 7`, `workit pr ready --pr 8`");
    expect(retryOf(out.reason)).toBe("workit pr ready --pr 7");
  });
});

test("Given a raw gh pr call from another directory, When the hook runs, Then the retry names that checkout with --cwd", async () => {
  await withProtectedMain(() => {
    const root = workspace();
    const parent = path.dirname(root);
    const out = claude(parent, `cd ${path.basename(root)} && gh pr ready 2`);
    expect(retryOf(out.reason)).toBe(`workit pr ready --cwd ${shellWord(root)} --pr 2`);
  });
});

test("Given a raw PR write no workit call reproduces, When the hook runs, Then ready and edit keep today's decision and merge stays denied without a retry", async () => {
  await withProtectedMain(() => {
    const root = workspace();
    for (const command of [
      "gh pr ready 6 -R other/repo",
      "gh pr ready 6 -R o/$repo",
      "GH_REPO=other/repo gh pr ready 6",
      "gh pr ready https://github.com/other/repo/pull/6",
      "gh pr edit 4 --add-assignee me",
      "gh pr edit 4 --body text",
      "gh pr ready some-other-branch",
      "glab mr update 5 --ready --title x",
    ])
      expect(claude(root, command).decision, command).toBeUndefined();
    for (const command of ["gh pr merge 3 --auto --squash", "gh pr merge 3 -R other/repo"]) {
      const out = claude(root, command);
      expect(out.decision, command).toBe("deny");
      expect(out.reason, command).toContain("workit pr merge");
      expect(retryOf(out.reason), command).toBeNull();
    }
    // No origin: the checkout's repository is unknown, so -R cannot be matched.
    expect(claude(workspace({ origin: null }), "gh pr ready 6 -R o/r").decision).toBeUndefined();
  });
});

test("classification: gh api and glab api ref writes are ref-write actions naming the ref; reads and other writes are not", () => {
  const action = (command: string) => rawInvocations(command).map(rawAction)[0] ?? null;
  expect(action("gh api -X POST repos/o/r/git/refs -f ref=refs/heads/main -f sha=abc")).toEqual({
    kind: "ref-write",
    forge: "gh",
    tag: false,
    branch: true,
    ref: "refs/heads/main",
    repo: "o/r",
  });
  expect(action("gh api repos/o/r/git/refs -f ref=refs/tags/v1 -f sha=abc")).toMatchObject({
    kind: "ref-write",
    tag: true,
    branch: false,
    ref: "refs/tags/v1",
  });
  expect(
    action("gh api -X PATCH repos/{owner}/{repo}/git/refs/heads/main -F force=true"),
  ).toMatchObject({
    kind: "ref-write",
    branch: true,
    ref: "refs/heads/main",
  });
  expect(action("gh api -X DELETE repos/o/r/git/refs/tags/v2")).toMatchObject({
    tag: true,
    branch: false,
  });
  // Several refs, a branch and a tag: both.
  expect(
    action(
      `gh api graphql -f query='mutation { updateRefs(input: {refUpdates: [{name: "refs/heads/x"}, {name: "refs/tags/v1"}]}) { clientMutationId } }'`,
    ),
  ).toMatchObject({ kind: "ref-write", tag: true, branch: true, ref: "refs/heads/x" });
  // The ref comes from stdin: unknown, so both.
  expect(action("gh api repos/o/r/git/refs --input body.json")).toMatchObject({
    tag: true,
    branch: true,
  });
  expect(
    action(
      `gh api graphql -f query='mutation { createRef(input: {repositoryId: "x", name: "refs/tags/v1", oid: "y"}) { ref { id } } }'`,
    ),
  ).toMatchObject({ kind: "ref-write", tag: true, branch: false, ref: "refs/tags/v1" });
  expect(
    action(
      `gh api graphql -f query='mutation($n: String!) { updateRef(input: {refId: $n, oid: "y"}) { clientMutationId } }'`,
    ),
  ).toMatchObject({
    kind: "ref-write",
    tag: true,
    branch: true,
  });
  expect(
    action(
      `gh api graphql -f query='mutation { createCommitOnBranch(input: {}) { commit { oid } } }'`,
    ),
  ).toMatchObject({
    tag: false,
    branch: true,
  });
  expect(action("gh api -X POST repos/o/r/branches/main/rename -f new_name=trunk")).toMatchObject({
    branch: true,
    tag: false,
  });
  expect(
    action("gh api -X PUT repos/o/r/contents/README.md -f message=x -f content=eA=="),
  ).toMatchObject({ branch: true });
  expect(
    action("glab api -X POST projects/o%2Fr/repository/tags -f tag_name=v1 -f ref=main"),
  ).toMatchObject({
    kind: "ref-write",
    forge: "glab",
    tag: true,
    branch: false,
    repo: "o/r",
  });
  expect(action("glab api -X DELETE projects/7/repository/branches/feature%2Fx")).toMatchObject({
    branch: true,
    tag: false,
  });
  for (const command of [
    "gh api repos/o/r/git/refs",
    "gh api repos/o/r/git/refs/heads/main",
    "gh api -X GET repos/o/r/git/matching-refs/tags",
    `gh api graphql -f query='query { repository(owner: "o", name: "r") { ref(qualifiedName: "main") { id } } }'`,
    "gh api -X POST repos/o/r/git/tags -f tag=v1 -f object=abc -f type=commit -f message=x",
    "glab api projects/o%2Fr/repository/branches",
  ])
    expect(action(command), command).toBeNull();
  // A merge mutation stays a merge.
  expect(
    action(
      `gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'`,
    ),
  ).toMatchObject({ kind: "merge" });
});

test("Given a gh api ref write in a Workit workspace, When the hook runs, Then it is denied naming workit git push or workit release tag; a ref read runs", async () => {
  await withProtectedMain(() => {
    const root = workspace();
    const branch = claude(
      root,
      "gh api -X POST repos/o/r/git/refs -f ref=refs/heads/main -f sha=abc",
    );
    expect(branch.decision).toBe("deny");
    expect(branch.reason).toContain("workit git push");
    expect(branch.reason).not.toContain("workit release tag");
    const tag = claude(root, "gh api -X POST repos/o/r/git/refs -f ref=refs/tags/v1 -f sha=abc");
    expect(tag.decision).toBe("deny");
    expect(tag.reason).toContain("workit release tag");
    const graphql = claude(
      root,
      `gh api graphql -f query='mutation { createRef(input: {repositoryId: "x", name: "refs/heads/main", oid: "y"}) { ref { id } } }'`,
    );
    expect(graphql.decision).toBe("deny");
    expect(graphql.reason).toContain("workit git push");
    const glab = claude(
      root,
      "glab api -X POST projects/o%2Fr/repository/tags -f tag_name=v1 -f ref=main",
    );
    expect(glab.reason).toContain("workit release tag");
    expect(claude(root, "gh api repos/o/r/git/refs").decision).toBeUndefined();
    expect(
      claude(root, "gh api repos/o/r/git/refs/heads/main --jq .object.sha").decision,
    ).toBeUndefined();
  });
});

test("host parity: Codex, Cursor, OpenCode and Pi deny a raw gh pr ready and a gh api ref write with the same reason", async () => {
  await withProtectedMain(() => {
    const ready = "gh pr ready 6";
    const ref = "gh api -X POST repos/o/r/git/refs -f ref=refs/tags/v1 -f sha=abc";
    const codexRoot = workspace();
    const codex = (command: string) =>
      (
        dispatchHook(
          codexAdapter,
          fixture("codex", "pre-tool-use-bash", codexRoot, { tool_input: { command } }),
          {},
        ).json as { hookSpecificOutput?: { permissionDecisionReason?: string } }
      ).hookSpecificOutput?.permissionDecisionReason ?? "";
    expect(codex(ready)).toContain("Retry as: workit pr ready --pr 6");
    expect(codex(ref)).toContain("workit release tag");

    const cursorRoot = workspace();
    const cursor = (command: string) =>
      dispatchHook(
        cursorAdapter,
        fixture("cursor", "before-shell-execution", cursorRoot, { command }),
      );
    for (const [command, text] of [
      [ready, "Retry as: workit pr ready --pr 6"],
      [ref, "workit release tag"],
    ]) {
      const out = cursor(command);
      expect(out.exitCode, command).toBe(2);
      expect(out.json, command).toMatchObject({
        permission: "deny",
        agent_message: expect.stringContaining(text),
      });
    }

    const opencodeRoot = workspace();
    const opencode = (command: string) => {
      const event = { sessionID: "ses_gh", action: "shell", resources: [command], effect: "allow" };
      evaluateShellPermission(opencodeRoot, event);
      return event as typeof event & { message?: string };
    };
    expect(opencode(ready)).toMatchObject({
      effect: "deny",
      message: expect.stringContaining("workit pr ready --pr 6"),
    });
    expect(opencode(ref)).toMatchObject({
      effect: "deny",
      message: expect.stringContaining("workit release tag"),
    });

    const piRoot = workspace();
    const ctx = {
      cwd: piRoot,
      isProjectTrusted: () => true,
      sessionManager: { getSessionId: () => "pi-gh" },
    };
    const pi = (command: string) =>
      enforceToolPolicy({ toolName: "bash", input: { command } } as never, ctx as never);
    expect(pi(ready)).toEqual({
      block: true,
      reason: expect.stringContaining("workit pr ready --pr 6"),
    });
    expect(pi(ref)).toEqual({ block: true, reason: expect.stringContaining("workit release tag") });
  });
});

test("Given a raw git push origin main to a remote with no main as last fetched, When the hook runs, Then the deny names workit git push for that first push; a fetched main gets no such line", async () => {
  await withProtectedMain(() => {
    const bare = tempRoot("workit-raw-gh-bare-");
    roots.push(bare);
    git(bare, "init", "-q", "--bare", "-b", "main");
    const root = workspace({ origin: bare });
    git(root, "checkout", "-q", "main");
    const out = claude(root, "git push origin main");
    expect(out.decision).toBe("deny");
    expect(out.reason).toContain(
      "new, empty remote, `workit git push` from main makes that first push",
    );
    git(root, "push", "-q", "origin", "main");
    git(root, "fetch", "-q", "origin");
    const fetched = claude(root, "git push origin main");
    expect(fetched.decision).toBe("deny");
    expect(fetched.reason).not.toContain("first push");
  });
});

test("Given a raw git commit on protected main in a repository with no commit yet, When the hook runs, Then the deny names workit git commit for the root commit", async () => {
  await withProtectedMain(() => {
    const empty = workspace({ commit: false, origin: null });
    const out = claude(empty, "git commit -m 'chore: init'");
    expect(out.decision).toBe("deny");
    expect(out.reason).toContain("no commit yet");
    expect(out.reason).toContain("workit git commit -m '<msg>'");
    expect(out.reason).not.toContain("Branch first");
    const made = workspace({ branch: "feature/y" });
    git(made, "checkout", "-q", "main");
    expect(claude(made, "git commit -m x").reason).toContain("Branch first");
  });
});

test("shellWord keeps a shell variable expandable and quotes everything else literally", () => {
  expect(shellWord("plain/path-1.2")).toBe("plain/path-1.2");
  expect(shellWord("$n")).toBe('"$n"');
  expect(shellWord("${org}/r")).toBe('"${org}/r"');
  expect(shellWord('$A "b"')).toBe('"$A \\"b\\""');
  expect(shellWord("it's")).toBe("'it'\\''s'");
  expect(shellWord("costs $5")).toBe("'costs $5'");
});

test("Given a chain with a heavy part that names a variable, When planned, Then the lease command keeps the variable expandable", () => {
  const root = workspace();
  const result = heavyPlan("bun test $FILE && echo done", { cwd: root, env: {}, rules: null });
  expect(result.kind).toBe("split");
  if (result.kind === "split")
    expect(result.unblock).toBe('workit check --heavy -- bun test "$FILE"');
});

test("Given a ytrack write that is not plain and names a variable, When denied, Then the rerun keeps the variable expandable", () => {
  const out = ytrackGate(
    workspace(),
    'cd . && ytrack issue comment X-1 --body "$T"',
    "posix",
    false,
  );
  expect(out?.kind).toBe("deny");
  const reason = out?.kind === "deny" ? out.reason : "";
  expect(reason).toContain('--body "$T"');
  expect(reason).not.toContain("'$T'");
});
