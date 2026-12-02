// #1014: a raw `gh pr ready|merge|edit` (or `glab mr merge|update`) in a
// Workit workspace is denied with the `workit pr …` call that does the same,
// as `Retry as:`. #1027: a `gh api`/`glab api` call that writes a ref is
// denied like a raw push of it. Raw-git hints name `workit git push` for a
// first push and `workit git commit` for a root commit. A retry built from
// the agent's words keeps a `$VAR` expandable (heavy gate, ytrack guard too).
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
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
  const root = realpathSync(tempRoot("workit-raw-gh-"));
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

/** A backslash escape in a JSON body (`esc("u0052")`), spelled so no tool decodes it first. */
const esc = (code: string) => `${String.fromCharCode(92)}${code}`;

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

test("Given a loop or chain around a raw gh pr write, When the hook runs, Then it names each workit call as its own call and gives no Retry as", async () => {
  await withProtectedMain(() => {
    const root = workspace();
    const loop = claude(root, "for n in 7 8; do gh pr ready $n -R o/r; done");
    expect(loop.decision).toBe("deny");
    expect(loop.reason).toContain("`workit pr ready --pr 7`, `workit pr ready --pr 8`");
    expect(retryOf(loop.reason)).toBeNull();
    const chain = claude(root, "gh pr ready 6 && rm -rf build");
    expect(chain.decision).toBe("deny");
    expect(chain.reason).toContain("Run `workit pr ready --pr 6` as its own call");
    expect(chain.reason).not.toContain("rm -rf");
    expect(retryOf(chain.reason)).toBeNull();
    const merge = claude(root, "gh pr merge 3 --squash; echo merged");
    expect(merge.decision).toBe("deny");
    expect(merge.reason).toContain("Run `workit pr merge --pr 3 --squash` as its own call");
    expect(retryOf(merge.reason)).toBeNull();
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
      "glab mr update 5 --draft --ready",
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
  // Several refs, a branch and a tag: both, and no one ref named.
  const several = action(
    `gh api graphql -f query='mutation { updateRefs(input: {refUpdates: [{name: "refs/heads/x"}, {name: "refs/tags/v1"}]}) { clientMutationId } }'`,
  );
  expect(several).toMatchObject({ kind: "ref-write", tag: true, branch: true });
  expect(several).not.toHaveProperty("ref");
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

test("classification: ref writes through repositories/<id>, a graphql endpoint with a query or fragment, and GitLab mutations are ref writes; comments mentioning them are not", () => {
  const action = (command: string) => rawInvocations(command).map(rawAction)[0] ?? null;
  for (const command of [
    "gh api -X POST repositories/123/git/refs -f ref=refs/heads/x -f sha=abc",
    "gh api -X PATCH repositories/123/git/refs/heads/main -f sha=abc",
    "gh api -X DELETE /repositories/123/git/refs/tags/v1",
    "gh api -X PUT repositories/123/contents/a.md -f message=m -f content=eA==",
    "gh api -X POST 'repos/o/r/git/refs?x=1' -f ref=refs/heads/main -f sha=abc",
    "gh api -X POST 'repos/o/r/git/r%65fs' -f ref=refs/heads/main -f sha=abc",
    `gh api 'graphql?x=1' -f query='mutation { deleteRef(input: {refId: "x"}) { clientMutationId } }'`,
    `gh api 'graphql#f' -f query='mutation { createRef(input: {name: "refs/heads/x"}) { ref { id } } }'`,
    `gh api 'https://api.github.com/graphql?a=b' -f query='mutation { deleteRef(input: {refId: "x"}) { clientMutationId } }'`,
    `glab api graphql -f query='mutation { createBranch(input: {projectPath: "o/r", name: "x", ref: "main"}) { errors } }'`,
    `glab api graphql -f query='mutation { commitCreate(input: {projectPath: "o/r", branch: "main", message: "m", actions: []}) { errors } }'`,
    `glab api graphql -f query='mutation { tagCreate(input: {projectPath: "o/r", name: "v1", ref: "main"}) { errors } }'`,
    `glab api graphql -f query='mutation { branchDelete(input: {projectPath: "o/r", name: "x"}) { errors } }'`,
    "glab api -X POST projects/7/repository/commits/abc/cherry_pick -f branch=main",
    "glab api -X POST projects/7/repository/commits -f branch=main -f commit_message=m",
    "glab api -X DELETE projects/7/repository/merged_branches",
    "glab api -X PUT projects/7/repository/submodules/lib -f branch=main -f commit_sha=abc",
    // GraphQL ignores commas and comments between a field and its arguments.
    `gh api graphql -f query=$'mutation { deleteRef , # note\n (input: {refId: "x"}) { clientMutationId } }'`,
  ])
    expect(action(command), command).toMatchObject({ kind: "ref-write" });
  expect(
    action("gh api -X POST repositories/123/git/refs -f ref=refs/heads/x -f sha=abc"),
  ).toMatchObject({ repo: "?", branch: true, tag: false });
  expect(
    action(
      `glab api graphql -f query='mutation { tagCreate(input: {projectPath: "o/r", name: "v1", ref: "main"}) { errors } }'`,
    ),
  ).toMatchObject({ tag: true, branch: false });
  // A long run of comment marks with no arguments after them is no call (and no backtracking blow-up).
  expect(action(`gh api graphql -f query='mutation { deleteRef ${"#".repeat(5000)} }'`)).toBeNull();
  for (const command of [
    "gh api repositories/123/git/refs/heads/main",
    "gh api 'graphql?x=1' -f query='query { viewer { login } }'",
    "glab api -X POST projects/7/repository/commits/abc/comments -f note=hi",
    `gh api graphql -f query='mutation { addComment(input: {subjectId: "x", body: "createRef is a mutation"}) { clientMutationId } }'`,
    "gh api -X PUT repos/o/r/pulls/3/update-branch",
    "gh api -X PATCH repos/o/r -f description=x",
  ])
    expect(action(command), command).toBeNull();
});

test("classification: a ref write whose ref is not read with certainty needs both grants; one literal ref= or path names it", () => {
  const action = (command: string) => rawInvocations(command).map(rawAction)[0] ?? null;
  const both = { kind: "ref-write", tag: true, branch: true };
  for (const command of [
    "gh api -X POST repos/o/r/git/refs -F ref=@ref.txt -f sha=abc -f note=refs/heads/decoy",
    "gh api -X POST repos/o/r/git/refs -f ref=refs/heads/x -f note=refs/heads/y -f sha=abc",
    "gh api -X POST repos/o/r/git/refs -f ref=$R -f sha=abc",
    "gh api -X PATCH 'repos/o/r/git/refs/$K/v1' -f x=refs/heads/y",
    "gh api -X POST repos/o/r/git/refs -f ref=refs/heads/x --input body.json",
    "gh api -X POST repos/o/r/git/refs -f ref=refs/notes/x -f sha=abc",
    `gh api graphql -f query='mutation { createRef(input: {name: "refs\\u002ftags/v1", oid: "y"}) { ref { id } } } # refs/heads/d'`,
    `gh api graphql -f query='mutation($n: String!) { createRef(input: {name: $n}) { ref { id } } }' -f n=refs/heads/x`,
  ]) {
    const found = action(command);
    expect(found, command).toMatchObject(both);
    expect(found, command).not.toHaveProperty("ref");
  }
  expect(action("gh api -X POST repos/o/r/git/refs -f ref=refs/tags/v1 -f sha=abc")).toMatchObject({
    tag: true,
    branch: false,
    ref: "refs/tags/v1",
  });
  expect(action("gh api -X DELETE repos/o/r/git/refs/heads/x")).toMatchObject({
    tag: false,
    branch: true,
  });
});

test("classification: deleteRef and updateRef take an id, so they write a branch or a tag whatever else the call names; only createRef's own name: narrows it", () => {
  const action = (command: string) => rawInvocations(command).map(rawAction)[0] ?? null;
  const both = { kind: "ref-write", tag: true, branch: true };
  for (const command of [
    `gh api graphql -f query='mutation { deleteRef(input: {refId: "X"}) { clientMutationId } }'`,
    `gh api graphql -f query='mutation { deleteRef(input: {refId: "B"}) { clientMutationId } } # refs/tags/v1'`,
    `gh api graphql -f query='mutation { deleteRef(input: {refId: "B"}) { clientMutationId } }' -f note=refs/tags/v1`,
    `gh api graphql -f query='mutation { updateRef(input: {refId: "B", oid: "a", force: true}) { clientMutationId } } # refs/tags/v1'`,
    `gh api graphql -f query='mutation { a: createRef(input: {name: "refs/tags/v1", oid: "a", repositoryId: "r"}) { clientMutationId } b: deleteRef(input: {refId: "B"}) { clientMutationId } }'`,
    `gh api graphql -f query='mutation($v: String = "refs/tags/v1") { updateRef(input: {refId: "B", oid: "a"}) { clientMutationId } }'`,
  ]) {
    const found = action(command);
    expect(found, command).toMatchObject(both);
    expect(found, command).not.toHaveProperty("ref");
  }
  // createRef's own argument names it; a comment inside the call, another field or a sibling alias never does.
  expect(
    action(
      `gh api graphql -f query=$'mutation { createRef(input: { # name: "refs/tags/v1"\n name: "refs/heads/x", oid: "a", repositoryId: "r"}) { ref { id } } }' -f note=refs/tags/v2`,
    ),
  ).toMatchObject({ tag: false, branch: true, ref: "refs/heads/x" });
  expect(
    action(
      `gh api graphql -f query='mutation { a: createRef(input: {name: "refs/tags/v1", oid: "a", repositoryId: "r"}) { clientMutationId } b: createRef(input: {name: "refs/heads/x", oid: "a", repositoryId: "r"}) { clientMutationId } }'`,
    ),
  ).toMatchObject(both);
  expect(
    action(
      `gh api graphql -f query='mutation { createRef(input: {name: "refs/tags/v1", name: "refs/heads/x", oid: "a"}) { clientMutationId } }'`,
    ),
  ).toMatchObject(both);
});

test("classification: default_branch in the endpoint's query parameters is a setting write", () => {
  const action = (command: string) => rawInvocations(command).map(rawAction)[0] ?? null;
  for (const command of [
    "gh api -X PATCH 'repos/o/r?default_branch=dev'",
    "gh api -X PATCH 'repos/o/r?x=1&default%5Fbranch=dev'",
    "glab api -X PUT 'projects/7?default_branch=dev'",
    "glab api -X PUT 'projects/o%2Fr?default_branch=dev'",
  ])
    expect(action(command), command).toMatchObject({ kind: "ref-write", setting: true });
  expect(action("gh api 'repos/o/r?default_branch=dev'")).toBeNull();
  expect(action("gh api -X PATCH 'repos/o/r?x=1' -f description=d")).toBeNull();
});

test("classification: a stdin body is read as JSON, escapes decoded; one the hook cannot parse is unread", () => {
  const action = (command: string) => rawInvocations(command).map(rawAction)[0] ?? null;
  const ref = { kind: "ref-write", tag: true, branch: true };
  for (const command of [
    String.raw`gh api graphql --input - <<< '{"query":"mutation { delete${esc("u0052")}ef(input:{refId:\"X\"}) { clientMutationId } }"}'`,
    String.raw`gh api graphql --input - <<< '{"query":"mutation {\n deleteRef(input:{refId:\"X\"}) { clientMutationId } }"}'`,
    String.raw`printf '%s' '{"query":"mutation { deleteRef(input:{refId:\"X\"}) { clientMutationId } }"}' | gh api graphql --input -`,
  ]) {
    const found = action(command);
    expect(found, command).toMatchObject(ref);
    expect(found, command).not.toHaveProperty("unread");
  }
  expect(
    action(
      String.raw`echo '{"query":"mutation { createRef(input:{name:\"refs/heads/x\",oid:\"a\"}) { clientMutationId } }"}' | gh api graphql --input -`,
    ),
  ).toEqual({ kind: "ref-write", forge: "gh", tag: false, branch: true, ref: "refs/heads/x" });
  for (const command of [
    `gh api graphql --input - <<'EOF'\n${String.raw`{"query":"mutation { updateBranchProtectionRule(input:{branchProtectionRuleId:\"x\"}) { clientMutationId } }"}`}\nEOF`,
    String.raw`gh api graphql --input - <<< '{"query":"mutation { update${esc("u0042")}ranchProtectionRule(input:{branchProtectionRuleId:\"x\"}) { clientMutationId } }"}'`,
    String.raw`gh api -X PATCH repos/o/r --input - <<< '{"default_${esc("u0062")}ranch":"dev"}'`,
    `gh api -X PATCH repos/o/r --input - <<< '{"default_branch":"dev"}'`,
    `gh api -X PATCH repos/o/r --input - <<< 'not json'`,
  ])
    expect(action(command), command).toMatchObject({ kind: "ref-write", setting: true });
  expect(action(`gh api graphql --input - <<< 'not json'`)).toMatchObject({ ...ref, unread: true });
  expect(action(`gh api -X PATCH repos/o/r --input - <<< '{"description":"x"}'`)).toBeNull();
  expect(action(`gh api graphql --input - <<< '{"query":"{ viewer { login } }"}'`)).toBeNull();
});

test("classification: a GraphQL document the hook cannot read is an unread write; one that provably reads is not", () => {
  const action = (command: string) => rawInvocations(command).map(rawAction)[0] ?? null;
  const unread = { kind: "ref-write", tag: true, branch: true, unread: true };
  for (const command of [
    "gh api graphql --input q.json",
    "gh api graphql -F query=@q.graphql",
    `gh api graphql -f query="$Q"`,
    `gh api graphql -f query="$(cat q)"`,
    "gh api graphql -f query=`cat q`",
    `gh api graphql -f query="query q { viewer { login } } $X"`,
    `gh api graphql -f query="query $N { viewer { login } }"`,
    `gh api graphql -f query="mutation { addComment(input: {body: \\"$B\\"}) { clientMutationId } }"`,
    `gh api "graphql?query=$Q"`,
    `glab api graphql -f query="$Q"`,
    "gh api graphql --input -",
    `xargs -I{} gh api graphql -f query={}`,
  ])
    expect(action(command), command).toMatchObject(unread);
  for (const command of [
    `gh api graphql -f query='{ viewer { login } }'`,
    `gh api graphql -f query="query { repository(owner: \\"$O\\", name: \\"r\\") { id } }"`,
    `gh api graphql -f query="{ repository(owner: \\"$O\\", name: \\"$R\\") { id } }"`,
    `gh api graphql -f query='query($o: String!) { repository(owner: $o, name: "r") { id } }' -f o="$O"`,
    `Q='{ viewer { login } }'; gh api graphql -f query="$Q"`,
    `gh api graphql -f query='mutation($b: String!) { addComment(input: {subjectId: "x", body: $b}) { clientMutationId } }'`,
  ])
    expect(action(command), command).toBeNull();
});

test("classification: a singular git/ref path, tag protection, deployment branch policies, group protected branches and the push rule", () => {
  const action = (command: string) => rawInvocations(command).map(rawAction)[0] ?? null;
  expect(action("gh api -X DELETE repos/o/r/git/ref/heads/main")).toMatchObject({
    kind: "ref-write",
    branch: true,
    tag: false,
    ref: "refs/heads/main",
  });
  expect(action("gh api -X PATCH repos/o/r/git/ref/tags/v1 -f sha=a")).toMatchObject({
    tag: true,
    branch: false,
  });
  expect(action("gh api repos/o/r/git/ref/heads/main")).toBeNull();
  for (const command of [
    "gh api -X POST repos/o/r/tags/protection -f pattern=v*",
    "gh api -X DELETE repos/o/r/tags/protection/3",
    "gh api -X POST repos/o/r/environments/prod/deployment-branch-policies -f name=main",
    "glab api -X POST groups/g/protected_branches -f name=main",
    "glab api -X PUT projects/7/push_rule -f deny_delete_tag=false",
  ])
    expect(action(command), command).toMatchObject({ kind: "ref-write", setting: true });
  expect(action("gh api repos/o/r/tags/protection")).toBeNull();
});

test("classification and hook: branch protection, rulesets and default-branch writes are setting writes, denied in a workspace; update-branch runs", async () => {
  const action = (command: string) => rawInvocations(command).map(rawAction)[0] ?? null;
  for (const command of [
    "gh api -X PUT repos/o/r/branches/main/protection --input p.json",
    "gh api -X DELETE repos/o/r/branches/main/protection",
    "gh api -X POST repos/o/r/branches/main/protection/required_signatures",
    "gh api -X DELETE repositories/1/branches/main/protection/enforce_admins",
    "gh api -X PATCH repos/o/r -f default_branch=dev",
    "gh api -X PATCH repos/o/r --input settings.json",
    "gh api -X POST repos/o/r/rulesets -f name=x",
    "gh api -X PUT repos/o/r/rulesets/5 -f name=x",
    "gh api -X DELETE repos/o/r/rulesets/5",
    "gh api -X POST orgs/o/rulesets -f name=x",
    `gh api graphql -f query='mutation { createBranchProtectionRule(input: {repositoryId: "x", pattern: "main"}) { clientMutationId } }'`,
    `gh api graphql -f query='mutation { deleteBranchProtectionRule(input: {branchProtectionRuleId: "x"}) { clientMutationId } }'`,
    "glab api -X POST projects/7/protected_branches -f name=main",
    "glab api -X DELETE projects/o%2Fr/protected_branches/main",
    "glab api -X PUT projects/7 -f default_branch=dev",
  ])
    expect(action(command), command).toMatchObject({
      kind: "ref-write",
      setting: true,
      branch: true,
    });
  expect(action("gh api repos/o/r/branches/main/protection")).toBeNull();
  await withProtectedMain(() => {
    const root = workspace();
    const out = claude(root, "gh api -X PUT repos/o/r/branches/main/protection --input p.json");
    expect(out.decision).toBe("deny");
    expect(out.reason).toContain("branch protection, a ruleset or the default branch");
    expect(out.reason).toContain("Ask the user");
    expect(claude(root, "gh api -X PATCH repos/o/r -f default_branch=dev").decision).toBe("deny");
    expect(claude(root, "gh api -X PUT repos/o/r/pulls/3/update-branch").decision).toBeUndefined();
  });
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
    // By id, no text says which: both verbs, no guess.
    const byId = claude(
      root,
      `gh api graphql -f query='mutation { deleteRef(input: {refId: "B"}) { clientMutationId } } # refs/tags/v1'`,
    );
    expect(byId.decision).toBe("deny");
    expect(byId.reason).toContain("writes a ref");
    expect(byId.reason).toContain("workit git push");
    expect(byId.reason).toContain("workit release tag");
    for (const command of [
      "gh api graphql -F query=@q.graphql",
      `gh api graphql -f query="$Q"`,
      "gh api graphql --input q.json",
    ]) {
      const out = claude(root, command);
      expect(out.decision, command).toBe("deny");
      expect(out.reason, command).toContain("cannot read");
      expect(out.reason, command).toContain("ask the user");
    }
    for (const command of [
      `gh api graphql -f query="query { repository(owner: \\"$O\\", name: \\"r\\") { id } }"`,
      `gh api graphql --input - <<< '{"query":"{ viewer { login } }"}'`,
    ])
      expect(claude(root, command).decision, command).toBeUndefined();
  });
});

test("host parity: Codex, Cursor, OpenCode and Pi deny a raw gh pr ready, gh api ref writes and a branch-protection write with the same reason", async () => {
  await withProtectedMain(() => {
    const cases: Array<[string, string]> = [
      ["gh pr ready 6", "Retry as: workit pr ready --pr 6"],
      ["gh api -X POST repos/o/r/git/refs -f ref=refs/tags/v1 -f sha=abc", "workit release tag"],
      ["gh api -X DELETE repositories/1/git/refs/heads/main", "workit git push"],
      [
        `gh api 'graphql?x=1' -f query='mutation { deleteRef(input: {refId: "x"}) { clientMutationId } }'`,
        "workit git push",
      ],
      ["gh api -X PUT repositories/1/branches/main/protection --input p.json", "branch protection"],
      ["gh api -X PATCH 'repos/o/r?default_branch=dev'", "branch protection"],
      ["glab api -X PUT 'projects/7?default_branch=dev'", "branch protection"],
      [
        String.raw`gh api graphql --input - <<< '{"query":"mutation { delete${esc("u0052")}ef(input:{refId:\"X\"}) { clientMutationId } }"}'`,
        "workit release tag",
      ],
      ["gh api graphql -F query=@q.graphql", "cannot read"],
      [`gh api graphql -f query="$(cat q)"`, "cannot read"],
    ];
    const codexRoot = workspace();
    const codex = (command: string) =>
      (
        dispatchHook(
          codexAdapter,
          fixture("codex", "pre-tool-use-bash", codexRoot, { tool_input: { command } }),
          {},
        ).json as { hookSpecificOutput?: { permissionDecisionReason?: string } }
      ).hookSpecificOutput?.permissionDecisionReason ?? "";
    const cursorRoot = workspace();
    const cursor = (command: string) =>
      dispatchHook(
        cursorAdapter,
        fixture("cursor", "before-shell-execution", cursorRoot, { command }),
      );
    const opencodeRoot = workspace();
    const opencode = (command: string) => {
      const event = { sessionID: "ses_gh", action: "shell", resources: [command], effect: "allow" };
      evaluateShellPermission(opencodeRoot, event);
      return event as typeof event & { message?: string };
    };
    const piRoot = workspace();
    const ctx = {
      cwd: piRoot,
      isProjectTrusted: () => true,
      sessionManager: { getSessionId: () => "pi-gh" },
    };
    const pi = (command: string) =>
      enforceToolPolicy({ toolName: "bash", input: { command } } as never, ctx as never);
    for (const [command, text] of cases) {
      expect(codex(command), command).toContain(text);
      const out = cursor(command);
      expect(out.exitCode, command).toBe(2);
      expect(out.json, command).toMatchObject({
        permission: "deny",
        agent_message: expect.stringContaining(text),
      });
      expect(opencode(command), command).toMatchObject({
        effect: "deny",
        message: expect.stringContaining(text),
      });
      expect(pi(command), command).toEqual({
        block: true,
        reason: expect.stringContaining(text),
      });
    }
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

test("shellWord keeps a plain shell variable the shell expanded expandable and prints everything else literally", () => {
  expect(shellWord("plain/path-1.2")).toBe("plain/path-1.2");
  expect(shellWord("$n", true)).toBe('"$n"');
  expect(shellWord("${org}/r", true)).toBe('"${org}/r"');
  expect(shellWord('$A "b"', true)).toBe('"$A \\"b\\""');
  expect(shellWord("it's")).toBe("'it'\\''s'");
  expect(shellWord("costs $5", true)).toBe("'costs $5'");
  // Written single-quoted: a literal, whatever it holds.
  expect(shellWord("$n")).toBe("'$n'");
  // Anything that runs or computes stays literal even when the shell expanded it.
  for (const text of ["a $(id) b", "a `id` b", "${x:-$(id)}", "${#x}", "${x/a/b}", "$1", "$$"])
    expect(shellWord(text, true), text).toBe(`'${text}'`);
});

/** Runs `line` in bash with workit/ytrack stubbed; whether `marker` came to exist. */
const replayRuns = (line: string, marker: string): boolean => {
  const cwd = path.dirname(marker);
  const run = spawnSync("bash", ["-c", `workit() { :; }; ytrack() { :; }; ${line}`], {
    cwd,
    encoding: "utf8",
  });
  expect(run.status, `${line}: ${run.stderr}`).toBe(0);
  return existsSync(marker);
};

test("Given a raw call whose words hold a literal or expanded command substitution, When a hook prints its retry, Then replaying the retry in bash runs nothing", async () => {
  await withProtectedMain(() => {
    const root = workspace();
    const pwn = path.join(tempRoot("workit-raw-gh-pwn-"), "pwn");
    roots.push(path.dirname(pwn));
    const retries: string[] = [];
    for (const command of [
      `gh pr merge 3 --squash -b 'literal $(touch ${pwn}) text'`,
      `gh pr edit 4 --title 'safe $(touch ${pwn}) title'`,
      `gh pr edit 4 --title 'tick \`touch ${pwn}\` title'`,
    ]) {
      const retry = retryOf(claude(root, command).reason);
      expect(retry, command).not.toBeNull();
      retries.push(retry ?? "");
    }
    // A live substitution is no one call: no Retry as, and the call it names prints it literally.
    const live = claude(root, `gh pr edit 4 --title "live $(touch ${pwn}) title"`).reason;
    expect(retryOf(live)).toBeNull();
    retries.push(/Run `(workit pr [^`]+)`/.exec(live)?.[1] ?? "missing");
    expect(retries[0]).toContain(`--body 'literal $(touch ${pwn}) text'`);
    const heavy = heavyPlan(`bun test 'lit$(touch ${pwn}).test.ts' && echo done`, {
      cwd: root,
      env: {},
      rules: null,
    });
    expect(heavy.kind).toBe("split");
    retries.push(heavy.kind === "split" ? (heavy.unblock ?? "") : "");
    const ytrack = ytrackGate(
      root,
      `cd . && ytrack issue comment X-1 --body 'see $(touch ${pwn}) and \${HOME}'`,
      "posix",
      false,
    );
    const call = /`(ytrack [^`]+)`/.exec(ytrack?.kind === "deny" ? ytrack.reason : "")?.[1];
    expect(call).toContain("'see $(touch");
    expect(call).toContain("and ${HOME}'");
    retries.push(call ?? "");
    for (const retry of retries) expect(replayRuns(retry, pwn), retry).toBe(false);
    // A word written single-quoted stays a literal; an unquoted plain variable still expands.
    expect(retryOf(claude(root, "gh pr edit 4 --title '$HOME'").reason)).toBe(
      "workit pr edit --pr 4 --title '$HOME'",
    );
    expect(retryOf(claude(root, 'gh pr edit 4 --title "$T"').reason)).toBe(
      'workit pr edit --pr 4 --title "$T"',
    );
  });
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
