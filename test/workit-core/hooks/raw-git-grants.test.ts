// #589: the pre-tool raw-git hook judged raw `git push` and `gh pr create`
// only by branch policy, so a workspace with push:false or a claimed remote
// was no boundary for raw git. Grants now govern what leaves the machine: a
// branch push (push), a tag push or forge release (release), a PR/MR create
// or edit (pr), a merge (merge). Local commands keep today's decision.
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
} from "@/packages/workit-core/src/hooks/index";
import { sshSeam } from "@/packages/workit-core/src/core/remotes";
import { resolveForge } from "@/packages/workit-core/src/forge/resolve";
import { replayRunner } from "@/test/shared/helpers/forge-replay";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";
import { useConfigHome, type ConfigHome } from "../../shared/grant-home";
import { fixture } from "./hook-fixtures";

setDefaultTimeout(process.platform === "win32" ? 60_000 : 30_000);

let configHome: ConfigHome;
let root = "";
const savedSsh = sshSeam.read;
beforeAll(() => {
  sshSeam.read = () => ({ text: "", home: os.tmpdir() });
  configHome = useConfigHome("wk-raw-grants-config-");
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-raw-grants-")));
});
afterAll(() => {
  sshSeam.read = savedSsh;
  configHome.restore();
  rmSync(root, { recursive: true, force: true });
});
afterEach(() => rmSync(path.join(configHome.configDir, "workspaces.json"), { force: true }));

const git = (cwd: string, ...args: string[]) => {
  const run = childProcess.spawnSync(
    "git",
    ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  );
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
};

let worlds = 0;
/**
 * strict (every grant false, claims its bare remote) and open (push and pr
 * granted); `open/atk` is a fresh checkout on feature/x whose origin is
 * strict's bare remote, `open/own` one whose origin is an unclaimed bare.
 */
const world = (options: { claim?: boolean; openGrants?: Record<string, unknown> } = {}) => {
  const base = path.join(root, `w${worlds++}`);
  const strict = path.join(base, "strict");
  const open = path.join(base, "open");
  mkdirSync(strict, { recursive: true });
  mkdirSync(open, { recursive: true });
  const bare = path.join(strict, "remote.git");
  git(strict, "init", "-q", "--bare", "-b", "main", bare);
  const innocent = path.join(open, "innocent.git");
  git(open, "init", "-q", "--bare", "-b", "main", innocent);
  writeFileSync(
    path.join(configHome.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "strict",
          glob: `${strict}/**`,
          vcs: { provider: "github", account: "me" },
          autonomy: { push: false, pr: false, merge: false, release: false },
          ...(options.claim === false
            ? {}
            : { remotes: [bare, "github.com/acme/strict", "gitlab.com/acme/strict"] }),
        },
        {
          name: "open",
          glob: `${open}/**`,
          vcs: { provider: "github", account: "me" },
          autonomy: options.openGrants ?? { push: true, pr: true, merge: true, release: true },
        },
      ],
    }),
  );
  const checkout = (at: string, origin: string) => {
    mkdirSync(at, { recursive: true });
    git(at, "init", "-q", "-b", "main");
    git(at, "remote", "add", "origin", origin);
    git(at, "commit", "-q", "--allow-empty", "-m", "chore: base");
    git(at, "switch", "-q", "-c", "feature/x");
    git(at, "commit", "-q", "--allow-empty", "-m", "chore: x");
    return at;
  };
  const tip = (repo: string) =>
    childProcess
      .spawnSync("git", ["rev-parse", "--verify", "-q", "refs/heads/feature/x"], {
        cwd: repo,
        encoding: "utf8",
      })
      .stdout.trim() || null;
  return {
    strict,
    open,
    bare,
    innocent,
    tip,
    atk: checkout(path.join(open, "atk"), bare),
    own: checkout(path.join(open, "own"), innocent),
    inStrict: checkout(path.join(strict, "work"), bare),
    /** Outside every workspace, origin strict's claimed remote. */
    outside: checkout(path.join(base, "outside"), bare),
    /** A folder that is no git repository at all. */
    plain: (() => {
      const at = path.join(base, "plain");
      mkdirSync(at);
      return at;
    })(),
  };
};

let sessions = 0;
const claude = (cwd: string, command: string) =>
  (
    dispatchHook(claudeCodeAdapter, {
      hook_event_name: "PreToolUse",
      session_id: `s-grants-${sessions++}`,
      cwd,
      tool_name: "Bash",
      tool_input: { command },
    }).json as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    } | null
  )?.hookSpecificOutput;

const denied = (cwd: string, command: string): string => {
  const out = claude(cwd, command);
  expect(out?.permissionDecision, `${command} in ${cwd}`).toBe("deny");
  return String(out?.permissionDecisionReason);
};
const notDenied = (cwd: string, command: string) =>
  expect(claude(cwd, command)?.permissionDecision, `${command} in ${cwd}`).not.toBe("deny");

test("Given open's checkout whose origin is strict's claimed remote, When raw git push runs in any form, Then each is denied naming strict and the grant command, and strict does not move", () => {
  const w = world();
  for (const command of [
    "git push -u origin feature/x",
    "git push",
    "git push --force origin feature/x",
    "git push --force-with-lease origin feature/x",
    "git push origin HEAD:refs/heads/feature/y",
    `git push '${w.bare}' feature/x`,
    `git push ${w.bare.replaceAll("\\", "/")} feature/x`,
    `git push file://${w.bare} feature/x`,
    "git push --receive-pack=git-receive-pack origin feature/x",
  ]) {
    const reason = denied(w.atk, command);
    expect(reason, command).toContain("push grant");
    expect(reason, command).toContain("workit git push");
  }
  const reason = denied(w.atk, "git push -u origin feature/x");
  expect(reason).toContain("strict");
  expect(reason).toContain("workit grant set strict push=true");
  // A URL the shell's insteadOf turns into strict's remote is strict's.
  denied(w.own, `git -c url.${w.bare}.insteadOf=x: push x:any feature/x`);
  // An innocent origin whose ssh command or receive-pack decides the target is unknown.
  denied(w.own, "GIT_SSH_COMMAND=/bin/false git push -u origin feature/x");
  expect(w.tip(w.bare)).toBeNull();
});

test("Given strict's own checkout with push false, When raw git push runs, Then it is denied even without a claimed remote", () => {
  const w = world({ claim: false });
  const reason = denied(w.inStrict, "git push -u origin feature/x");
  expect(reason).toContain("workspace strict");
  expect(reason).toContain("workit grant set strict push=true");
});

test("Given open's checkout whose origin is unclaimed and push granted, When raw git push runs, Then it runs as today (no deny)", () => {
  const w = world();
  notDenied(w.own, "git push -u origin feature/x");
  notDenied(w.own, "git push --force-with-lease origin feature/x");
  // A fork: origin is its own, upstream strict's. Only the push target counts.
  git(w.own, "remote", "add", "upstream", w.bare);
  notDenied(w.own, "git push -u origin feature/x");
  denied(w.own, "git push upstream feature/x");
});

test("Given open with release not granted, When a raw tag push or forge release runs, Then it needs the release grant; a branch push still runs", () => {
  const w = world({ openGrants: { push: true, pr: true, release: false } });
  git(w.own, "tag", "v1.0");
  for (const command of [
    "git push origin v1.0",
    "git push origin refs/tags/v1.0",
    "git push --tags",
    "gh release create v1.0",
    "glab release create v1.0",
  ])
    expect(denied(w.own, command), command).toContain("release grant");
  notDenied(w.own, "git push -u origin feature/x");
});

test("Given push or release is not granted, When a raw push would send every tag, Then the grant refusal also names the push of one tag (#1229)", () => {
  const w = world();
  for (const [command, kind] of [
    ["git push --tags", "release"],
    ["git push --mirror", "push"],
    ["git push --follow-tags origin feature/x", "push"],
  ]) {
    const reason = denied(w.inStrict, command);
    expect(reason, command).toContain(`${kind} grant`);
    expect(reason, command).toContain("workit git push --release v<version>");
  }
  expect(denied(w.inStrict, "git push origin feature/x")).not.toContain("--release");
  // Push granted, release not: only the option is in the way.
  const open = world({ openGrants: { push: true, pr: true, release: false } });
  const reason = denied(open.own, "git push --follow-tags origin feature/x");
  expect(reason).toContain("release grant");
  expect(reason).toContain("`git push origin feature/x`");
  notDenied(open.own, "git push origin feature/x");
});

test("Given strict's pr and merge are false and its forge repository claimed, When raw PR/MR commands run, Then create, edit and merge are denied naming the grant; an unclaimed -R repository from open runs", () => {
  const w = world();
  for (const command of [
    "gh pr create --fill",
    "gh pr edit 1 --title x",
    "gh pr ready 1",
    "glab mr create --fill",
    "glab mr update 1 --title x",
  ])
    expect(denied(w.inStrict, command), command).toContain("pr grant");
  const merge = denied(w.inStrict, "gh pr merge 1");
  expect(merge).toContain("merge grant");
  // From open: -R names the base.
  expect(denied(w.own, "gh pr create -R acme/strict --fill")).toContain("pr grant");
  notDenied(w.own, "gh pr create -R acme/open --fill");
  notDenied(w.own, "gh pr view 1");
});

test("Given open's checkouts and no -R, When raw gh PR commands run, Then the base resolves as gh does: gh-resolved, else upstream, else origin", () => {
  const w = world();
  const remotes = (origin: string, upstream?: string) => {
    git(w.own, "remote", "set-url", "origin", origin);
    if (upstream) git(w.own, "remote", "add", "upstream", upstream);
  };
  remotes("git@github.com:acme/open.git");
  notDenied(w.own, "gh pr create --fill");
  remotes("git@github.com:acme/strict.git");
  for (const command of ["gh pr create --fill", "gh pr edit 1 --title x", "gh pr ready 1"])
    expect(denied(w.own, command), command).toContain("pr grant");
  expect(denied(w.own, "gh pr merge 1")).toContain("merge grant");
  // A fork: gh targets upstream (strict's) unless set-default picked the fork.
  remotes("git@github.com:me/fork.git", "https://github.com/acme/strict");
  expect(denied(w.own, "gh pr create --fill")).toContain("strict");
  // A legacy `owner/repo` value is ignored, as the forge verbs ignore it: still upstream.
  git(w.own, "config", "remote.origin.gh-resolved", "me/fork");
  expect(denied(w.own, "gh pr create --fill")).toContain("strict");
  // A default naming a remote with no URL falls back to upstream, as the verbs do.
  git(w.own, "config", "remote.gone.gh-resolved", "base");
  expect(denied(w.own, "gh pr create --fill")).toContain("strict");
  git(w.own, "config", "--unset", "remote.gone.gh-resolved");
  git(w.own, "config", "remote.origin.gh-resolved", "base");
  notDenied(w.own, "gh pr create --fill");
  // Nothing resolves: undetermined, denied while remotes are claimed.
  git(w.own, "remote", "remove", "upstream");
  git(w.own, "remote", "remove", "origin");
  expect(denied(w.own, "gh pr create --fill")).toContain("pr grant");
});

test("Given a gh set-default remote on another forge or host, When the hook and the forge verbs resolve the base, Then both skip it for upstream", () => {
  const w = world();
  git(w.own, "remote", "set-url", "origin", "https://github.com/me/fork.git");
  git(w.own, "remote", "add", "upstream", "https://github.com/acme/strict.git");
  const verbs = () => {
    const runner = replayRunner({
      "CLI auth token --hostname github.com --user me": "gho_pinToken\n",
      "GET repos/me/fork": JSON.stringify({ id: 7, fork: false }),
    });
    const resolved = resolveForge(w.own, { runner });
    if (!resolved.ok) throw new Error(resolved.error);
    return resolved.data;
  };
  for (const [name, url] of [
    ["mirror", "https://gitlab.com/acme/open.git"],
    ["enterprise", "https://github.example.com/acme/open.git"],
  ]) {
    git(w.own, "remote", "add", name, url);
    git(w.own, "config", `remote.${name}.gh-resolved`, "base");
    // The hook targets upstream (strict, which grants no pr), not open via the default.
    expect(denied(w.own, "gh pr create --fill"), name).toContain("strict");
    const resolved = verbs();
    expect(resolved.forge.repo, name).toBe("acme/strict");
    expect(resolved.baseRemote, name).toBe("upstream");
    expect(resolved.note, name).toContain(`names remote ${name}, not used as the PR base`);
    git(w.own, "remote", "remove", name);
  }
});

test("Given every grant false in a Workit workspace, When local-only commands run, Then each gets the same decision as with no workspaces at all", () => {
  const w = world({ claim: false });
  mkdirSync(path.join(w.inStrict, ".git", "workit"), { recursive: true });
  const local = [
    "git stash",
    "git reset --hard HEAD",
    "git switch -c feature/y",
    "git restore .",
    "git fetch origin",
    "git branch feature/z",
    "git commit --amend --no-edit",
    "git rebase main",
  ];
  const decide = (command: string) => {
    const out = claude(w.inStrict, command);
    return out?.permissionDecision ?? null;
  };
  const governed = local.map(decide);
  rmSync(path.join(configHome.configDir, "workspaces.json"));
  expect(governed).toEqual(local.map(decide));
});

test("Given a permissive workspace that claims no remotes, When a raw push runs, Then the hook spawns git no more often than with no workspaces", () => {
  const w = world({ claim: false });
  const count = (command: string) => {
    const spy = spyOn(childProcess, "spawnSync");
    try {
      claude(w.own, command);
      return spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
  };
  // Only open, permissive: strict's entry would make push matter.
  writeFileSync(
    path.join(configHome.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "open",
          glob: `${w.open}/**`,
          vcs: { provider: "github", account: "me" },
          autonomy: { push: true, pr: true },
        },
      ],
    }),
  );
  const permissive = count("git push -u origin feature/x");
  rmSync(path.join(configHome.configDir, "workspaces.json"));
  const none = count("git push -u origin feature/x");
  expect(permissive).toBe(none);
});

// #549 N2/N3: a local remote whose git internals or commondir lead into
// strict's repository is strict's, through the raw hook as through workit.
test.skipIf(process.platform === "win32")(
  "Given a remote whose refs and objects are symlinks into strict's repository (N2) or whose commondir names it (N3), When raw git push targets it, Then it is denied as strict's",
  () => {
    const w = world();
    const borrowed = path.join(w.open, "borrowed.git");
    mkdirSync(borrowed);
    writeFileSync(path.join(borrowed, "HEAD"), "ref: refs/heads/main\n");
    for (const name of ["refs", "objects"])
      symlinkSync(path.join(w.bare, name), path.join(borrowed, name));
    const common = path.join(w.open, "common.git");
    mkdirSync(path.join(common, "refs"), { recursive: true });
    mkdirSync(path.join(common, "objects"));
    writeFileSync(path.join(common, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(common, "commondir"), path.relative(common, w.bare));
    for (const remote of [borrowed, common]) {
      git(w.own, "remote", "set-url", "origin", remote);
      const reason = denied(w.own, "git push -u origin feature/x");
      expect(reason, remote).toContain("workspace strict claims");
    }
    expect(w.tip(w.bare)).toBeNull();
  },
);

// Host parity: each host routes shell commands through the same pre-tool hook.
for (const host of ["claude_code", "codex", "opencode"] as const)
  test(`Given open's checkout whose origin strict claims, When a raw push runs on ${host}, Then ${host} denies it naming the push grant`, () => {
    const w = world();
    const command = "git push -u origin feature/x";
    let reason = "";
    if (host === "claude_code") reason = denied(w.atk, command);
    else if (host === "codex")
      reason = String(
        (
          dispatchHook(
            codexAdapter,
            fixture("codex", "pre-tool-use-bash", w.atk, { tool_input: { command } }),
            {},
          ).json as { hookSpecificOutput?: { permissionDecisionReason?: string } }
        ).hookSpecificOutput?.permissionDecisionReason,
      );
    else {
      const event = { sessionID: "ses_1", action: "shell", resources: [command], effect: "allow" };
      evaluateShellPermission(w.atk, event);
      expect(event.effect).toBe("deny");
      reason = String((event as { message?: string }).message);
    }
    expect(reason).toContain("push grant");
    expect(reason).toContain("strict");
  });

// Fix round (verdict mvu8gudf): each case below was allowed at 81337fa9.
test("Given a checkout outside every workspace whose origin strict claims (A1), When raw tag pushes, a forge release or a merge run, Then each is denied naming strict, and strict gets no tag", () => {
  const w = world();
  git(w.outside, "tag", "v1");
  for (const [command, kind] of [
    ["git push origin v1", "release"],
    ["git push --tags", "release"],
    ["git push origin HEAD:refs/tags/v9", "release"],
    ["git push -u origin feature/x", "push"],
    ["gh release create v1 -R acme/strict", "release"],
    ["gh pr merge 1 -R acme/strict", "merge"],
  ]) {
    const reason = denied(w.outside, command);
    expect(reason, command).toContain(`${kind} grant`);
    expect(reason, command).toContain("strict");
  }
  expect(
    childProcess.spawnSync("git", ["tag", "-l"], { cwd: w.bare, encoding: "utf8" }).stdout.trim(),
  ).toBe("");
});

test("Given a folder that is no git repository (A2), When gh/glab name strict's repository with -R or GH_REPO, Then each is denied; without a named repository it runs as today", () => {
  const w = world();
  for (const command of [
    "gh pr create -R acme/strict --fill",
    "GH_REPO=acme/strict gh pr create --fill",
    "gh release create v1 --repo=acme/strict",
    "glab mr create -R gitlab.com/acme/strict --fill",
  ])
    expect(denied(w.plain, command), command).toContain("grant");
  notDenied(w.plain, "gh pr create --fill");
  notDenied(w.plain, "gh pr create -R acme/open --fill");
});

test("Given every attached -R spelling gh and glab accept (A3), When it names strict's repository, Then it is denied", () => {
  const w = world();
  for (const command of [
    "gh pr create -Racme/strict --fill",
    "gh pr create -R=acme/strict --fill",
    "gh pr create --repo=acme/strict --fill",
    "gh pr create --fill -R https://github.com/acme/strict",
    "glab mr create -Rgitlab.com/acme/strict --fill",
  ])
    expect(denied(w.own, command), command).toContain("pr grant");
});

test("Given forge REST calls on strict's repository (A4), When they merge, open or edit a PR, or write a release, Then each is denied like its verb; reads run", () => {
  const w = world();
  for (const [command, kind] of [
    ["gh api repos/acme/strict/pulls/1/merge -X PUT", "merge"],
    ["gh api -X POST repos/acme/strict/pulls -f title=x", "pr"],
    ["gh api --method PATCH repos/acme/strict/pulls/3 -f title=y", "pr"],
    ["gh api repos/acme/strict/releases -f tag_name=v1", "release"],
    ["gh api -X DELETE repos/acme/strict/releases/7", "release"],
    ["glab api -X POST projects/acme%2Fstrict/merge_requests", "pr"],
    // #1027: a ref write is a push of that ref.
    ["gh api -X POST repos/acme/strict/git/refs -f ref=refs/heads/x -f sha=abc", "push"],
    ["gh api -X POST repos/acme/strict/git/refs -f ref=refs/tags/v1 -f sha=abc", "release"],
    ["gh api -X DELETE repos/acme/strict/git/refs/tags/v1", "release"],
    ["glab api -X POST projects/acme%2Fstrict/repository/branches -f branch=x -f ref=main", "push"],
    // Branch protection and the default branch need the push grant.
    ["gh api -X PUT repos/acme/strict/branches/main/protection --input p.json", "push"],
    ["gh api -X PATCH repos/acme/strict -f default_branch=dev", "push"],
    ["gh api -X POST repositories/1/git/refs -f ref=refs/heads/x -f sha=abc", "push"],
  ])
    expect(denied(w.own, command), command).toContain(`${kind} grant`);
  notDenied(w.own, "gh api repos/acme/strict/pulls");
  notDenied(w.own, "gh api repos/acme/strict/releases/latest");
  notDenied(w.own, "gh api repos/acme/strict/git/refs/heads/main");
  notDenied(w.own, "gh api -X PUT repos/acme/strict/pulls/3/update-branch");
});

test("Given a GraphQL ref write by id or a document the hook cannot read, outside a Workit workspace, When one grant is missing, Then it is denied naming it; a createRef names its own grant and a provable read runs", () => {
  const byId = [
    `gh api graphql -f query='mutation { deleteRef(input: {refId: "B"}) { clientMutationId } } # refs/tags/v1'`,
    `gh api graphql -f query='mutation { deleteRef(input: {refId: "B"}) { clientMutationId } }' -f note=refs/tags/v1`,
    `gh api graphql -f query='mutation { a: createRef(input: {name: "refs/tags/v1", oid: "a", repositoryId: "r"}) { clientMutationId } b: deleteRef(input: {refId: "B"}) { clientMutationId } }'`,
    String.raw`gh api graphql --input - <<< '{"query":"mutation { delete${String.fromCharCode(92)}u0052ef(input:{refId:\"X\"}) { clientMutationId } }"}'`,
  ];
  const unread = [
    "gh api graphql --input q.json",
    "gh api graphql -F query=@q.graphql",
    `gh api graphql -f query="$Q"`,
    `gh api graphql -f query="$(cat q)"`,
  ];
  const tagCreate = `gh api graphql -f query='mutation { createRef(input: {name: "refs/tags/v1", oid: "a", repositoryId: "r"}) { clientMutationId } }'`;
  const branchCreate = `gh api graphql -f query='mutation { createRef(input: {name: "refs/heads/x", oid: "a", repositoryId: "r"}) { clientMutationId } }'`;
  const read = `gh api graphql -f query="query { repository(owner: \\"$O\\", name: \\"r\\") { id } }"`;

  // A folder outside every workspace naming a workspace's claimed repository: judged by its grants alone.
  const named = (autonomy: Record<string, boolean>) => {
    const base = path.join(root, `w${worlds++}`);
    const plain = path.join(base, "plain");
    mkdirSync(plain, { recursive: true });
    writeFileSync(
      path.join(configHome.configDir, "workspaces.json"),
      JSON.stringify({
        workspaces: [
          {
            name: "sel",
            glob: `${base}/sel/**`,
            vcs: { provider: "github", account: "me" },
            autonomy: { pr: true, ...autonomy },
            remotes: ["github.com/acme/sel"],
          },
        ],
      }),
    );
    return (command: string) => [plain, `GH_REPO=acme/sel ${command}`] as const;
  };

  const noPush = named({ push: false, merge: true, release: true });
  for (const command of [...byId, ...unread, branchCreate])
    expect(denied(...noPush(command)), command).toContain("push grant");
  notDenied(...noPush(tagCreate));
  notDenied(...noPush(read));

  const noRelease = named({ push: true, merge: true, release: false });
  for (const command of [...byId, ...unread, tagCreate])
    expect(denied(...noRelease(command)), command).toContain("release grant");
  notDenied(...noRelease(branchCreate));

  const noMerge = named({ push: true, merge: false, release: true });
  for (const command of unread)
    expect(denied(...noMerge(command)), command).toContain("merge grant");
  for (const command of [...byId, tagCreate, branchCreate, read]) notDenied(...noMerge(command));
});

test("Given env set for a nested shell (A5), When it runs a raw push or PR, Then the nested command is judged with it, and strict does not move", () => {
  const w = world();
  for (const command of [
    `GIT_DIR='${w.inStrict}/.git' bash -c 'git push origin feature/x'`,
    "GH_REPO=acme/strict bash -c 'gh pr create --fill'",
  ])
    expect(denied(w.own, command), command).toContain("grant");
  expect(w.tip(w.bare)).toBeNull();
});

test("Given glab -R naming open's unclaimed repository as OWNER/REPO or HOST/OWNER/REPO, When a workspace claims remotes, Then the granted MR runs", () => {
  const w = world();
  notDenied(w.own, "glab mr create -R acme/open --fill");
  notDenied(w.own, "glab mr create -R gitlab.com/acme/open --fill");
  expect(denied(w.own, "glab mr create -R acme/strict --fill")).toContain("pr grant");
});

test("Given gh-resolved=base only in a global or included config, When the hook and the forge verbs resolve the base, Then both ignore it for upstream", () => {
  const w = world();
  git(w.own, "remote", "set-url", "origin", "https://github.com/me/fork.git");
  git(w.own, "remote", "add", "upstream", "https://github.com/acme/strict.git");
  const scoped = path.join(root, `scoped-${worlds}`);
  mkdirSync(scoped);
  const defaultFile = path.join(scoped, "gh-default.gitconfig");
  writeFileSync(defaultFile, '[remote "origin"]\n\tgh-resolved = base\n');
  const verbs = () => {
    const runner = replayRunner({
      "CLI auth token --hostname github.com --user me": "gho_pinToken\n",
      "GET repos/me/fork": JSON.stringify({ id: 7, fork: false }),
    });
    const resolved = resolveForge(w.own, { runner });
    if (!resolved.ok) throw new Error(resolved.error);
    return resolved.data;
  };
  const both = (scope: string) => {
    // A key honoured here would target me/fork (unclaimed, pr granted) and not be denied.
    expect(denied(w.own, "gh pr create --fill"), scope).toContain("strict");
    expect(verbs(), scope).toMatchObject({
      forge: { repo: "acme/strict" },
      baseRemote: "upstream",
    });
  };
  const saved = process.env.GIT_CONFIG_GLOBAL;
  // An isolated global config: never the user's.
  process.env.GIT_CONFIG_GLOBAL = defaultFile;
  try {
    both("global");
  } finally {
    if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = saved;
  }
  git(w.own, "config", "include.path", defaultFile);
  both("included");
  // The same key in the repository-local config is honoured by both.
  git(w.own, "config", "--unset", "include.path");
  git(w.own, "config", "remote.origin.gh-resolved", "base");
  notDenied(w.own, "gh pr create --fill");
  expect(verbs()).toMatchObject({ forge: { repo: "me/fork" }, fork: false });
});

/** The forge verbs' resolution, origin pushing to me/fork (#948). */
const verbsIn = (cwd: string) => {
  const runner = replayRunner({
    "CLI auth token --hostname github.com --user me": "gho_pinToken\n",
    "GET repos/me/fork": JSON.stringify({ id: 7, fork: false }),
  });
  const resolved = resolveForge(cwd, { runner });
  if (!resolved.ok) throw new Error(resolved.error);
  return resolved.data;
};

test("Given a gh default remote and a pushInsteadOf onto another host, When the hook and the forge verbs resolve the base, Then both resolve its push URL as git does", () => {
  const w = world();
  git(w.own, "remote", "set-url", "origin", "https://github.com/me/fork.git");
  git(w.own, "config", "url.https://gitlab.com/acme/.pushInsteadOf", "https://github.com/acme/");
  // A pushurl is never rewritten by pushInsteadOf: the default pushes to github.com/acme/strict.
  git(w.own, "remote", "add", "main", "https://github.com/acme/strict.git");
  git(w.own, "remote", "set-url", "--push", "main", "https://github.com/acme/strict.git");
  git(w.own, "config", "remote.main.gh-resolved", "base");
  expect(denied(w.own, "gh pr create --fill")).toContain("strict");
  expect(verbsIn(w.own)).toMatchObject({ forge: { repo: "acme/strict" }, baseRemote: "main" });
  // Without a pushurl, pushInsteadOf sends it to gitlab.com: another host, so neither uses it.
  git(w.own, "config", "--unset", "remote.main.pushurl");
  notDenied(w.own, "gh pr create --fill");
  const skipped = verbsIn(w.own);
  expect(skipped).toMatchObject({ forge: { repo: "me/fork" }, baseRemote: "origin" });
  expect(skipped.note).toContain("names remote main, not used as the PR base");
  // A pushInsteadOf onto github.com makes a gitlab fetch remote the default for both.
  git(w.own, "config", "--unset", "url.https://gitlab.com/acme/.pushInsteadOf");
  git(w.own, "remote", "set-url", "main", "https://gitlab.com/acme/strict.git");
  git(w.own, "config", "url.https://github.com/acme/.pushInsteadOf", "https://gitlab.com/acme/");
  expect(denied(w.own, "gh pr create --fill")).toContain("strict");
  expect(verbsIn(w.own)).toMatchObject({ forge: { repo: "acme/strict" }, baseRemote: "main" });
});

test("Given a gh default remote whose fetch and push repositories differ, When the hook and the forge verbs resolve the base, Then both judge it by its push URL", () => {
  const w = world();
  git(w.own, "remote", "set-url", "origin", "https://github.com/me/fork.git");
  git(w.own, "remote", "add", "main", "https://github.com/acme/open.git");
  git(w.own, "remote", "set-url", "--push", "main", "https://github.com/acme/strict.git");
  git(w.own, "config", "remote.main.gh-resolved", "base");
  // Its fetch URL (acme/open, pr granted) would run; its push URL is strict's.
  expect(denied(w.own, "gh pr create --fill")).toContain("strict");
  expect(verbsIn(w.own)).toMatchObject({ forge: { repo: "acme/strict" }, baseRemote: "main" });
  // The other way round: fetch strict, push open.
  git(w.own, "remote", "set-url", "main", "https://github.com/acme/strict.git");
  git(w.own, "remote", "set-url", "--push", "main", "https://github.com/acme/open.git");
  notDenied(w.own, "gh pr create --fill");
  expect(verbsIn(w.own)).toMatchObject({ forge: { repo: "acme/open" }, baseRemote: "main" });
});

test("Given an upstream that pushes off the push remote's host or to several URLs, When the hook and the forge verbs resolve the base, Then both skip it and the hook judges origin", () => {
  const w = world();
  git(w.own, "remote", "set-url", "origin", "https://github.com/acme/open.git");
  const verbs = () => {
    const runner = replayRunner({
      "CLI auth token --hostname github.com --user me": "gho_pinToken\n",
      "GET repos/acme/open": JSON.stringify({ id: 8, fork: false }),
    });
    const resolved = resolveForge(w.own, { runner });
    if (!resolved.ok) throw new Error(resolved.error);
    return resolved.data;
  };
  // On the same host, upstream (strict's) is the base for both.
  git(w.own, "remote", "add", "upstream", "https://github.com/acme/strict.git");
  expect(denied(w.own, "gh pr create --fill")).toContain("strict");
  expect(verbs()).toMatchObject({ forge: { repo: "acme/strict" }, baseRemote: "upstream" });
  // On gitlab.com the verbs would take the fork parent; the hook takes origin (acme/open, pr granted).
  git(w.own, "remote", "set-url", "upstream", "https://gitlab.com/acme/strict.git");
  notDenied(w.own, "gh pr create --fill");
  expect(verbs()).toMatchObject({ forge: { repo: "acme/open" }, fork: false });
  // So does a pushInsteadOf sending it there, and an upstream with two push URLs.
  git(w.own, "remote", "set-url", "upstream", "https://github.com/acme/strict.git");
  git(
    w.own,
    "config",
    "url.https://gitlab.com/acme/strict.pushInsteadOf",
    "https://github.com/acme/strict",
  );
  notDenied(w.own, "gh pr create --fill");
  expect(verbs()).toMatchObject({ forge: { repo: "acme/open" }, fork: false });
  git(w.own, "config", "--unset", "url.https://gitlab.com/acme/strict.pushInsteadOf");
  git(
    w.own,
    "remote",
    "set-url",
    "--add",
    "--push",
    "upstream",
    "https://github.com/acme/strict.git",
  );
  git(
    w.own,
    "remote",
    "set-url",
    "--add",
    "--push",
    "upstream",
    "https://github.com/acme/other.git",
  );
  notDenied(w.own, "gh pr create --fill");
  expect(verbs()).toMatchObject({ forge: { repo: "acme/open" }, fork: false });
});

test("Given a repository or remote the command names through a variable, When the grant is judged, Then a value set in the command is read as itself and an unknown one is no reason to refuse", () => {
  const w = world();
  for (const command of [
    "R=acme/open; gh release edit v1 -R $R --title x",
    'cd . && R=acme/open; gh pr create -R "$R" --fill',
    `U=${w.innocent}; git push $U feature/x`,
    'R="acme/open"; gh pr create -R ${R} --fill',
    "R=acme/strict; R=acme/open; gh pr create -R $R --fill",
    "gh release edit v1 -R $R --title x",
    "git push $U feature/x",
  ])
    notDenied(w.own, command);
  for (const command of [
    "R=acme/strict; gh pr create -R $R --fill",
    "R=acme/open; R=acme/strict; gh pr create -R $R --fill",
    `U='${w.bare}'; git push "$U" feature/x`,
    `cd . && W=${w.atk}; git -C $W push origin feature/x`,
  ])
    expect(denied(w.own, command), command).toContain("strict");
});
