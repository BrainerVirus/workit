// #1018: a checkout no workspace glob covers (an agent's scratch clone, a
// moved repo) resolves to the workspace whose `remotes` claim its origin, and
// only to one that lists that repository or owner. A glob match still wins.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { remoteFindings, requireGrant, resolveAutonomy } from "@/packages/workit-core/src/autonomy";
import { sshSeam } from "@/packages/workit-core/src/core/remotes";
import {
  isRemotePattern,
  matchWorkspaceFromEntries,
  readWorkspacesResult,
  resolveRuntimeWorkspaceVcs,
} from "@/packages/workit-core/src/core/workspaces";
import type { Io } from "@/packages/workit-cli/src/output";
import { runGrant } from "@/packages/workit-cli/src/verbs/grant";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

let configHome: ConfigHome;
let root = "";
const git = (cwd: string, ...args: string[]) => {
  const run = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
};
const checkout = (at: string, origin?: string) => {
  mkdirSync(at, { recursive: true });
  git(at, "init", "-q");
  if (origin) git(at, "remote", "add", "origin", origin);
  return at;
};
const savedSsh = sshSeam.read;
beforeAll(() => {
  sshSeam.read = () => ({ text: "", home: os.tmpdir() });
  configHome = useConfigHome("wk-origin-match-config-");
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-origin-match-"))).replaceAll(
    "\\",
    "/",
  );
});
afterAll(() => {
  sshSeam.read = savedSsh;
  configHome.restore();
  rmSync(root, { recursive: true, force: true });
});
afterEach(() => {
  delete process.env.WORKIT_WORKSPACE_NAME;
  rmSync(path.join(configHome.configDir, "workspaces.json"), { force: true });
});

const workspaces = (...entries: Record<string, unknown>[]) =>
  writeFileSync(
    path.join(configHome.configDir, "workspaces.json"),
    JSON.stringify({ workspaces: entries }),
  );
const work = (extra: Record<string, unknown> = {}) => ({
  name: "work",
  glob: `${root}/work/**`,
  vcs: { provider: "github", account: "me" },
  autonomy: { push: true, pr: true, merge: "verified" },
  ...extra,
});

const show = async (cwd: string) => {
  let stdout = "";
  const io: Io = {
    json: false,
    cwd,
    env: {},
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  };
  const code = await runGrant(["show"], io, { interactive: () => false, ask: async () => "" });
  return { code, stdout };
};

test("Given work lists remotes acme/* and a clone outside every glob with origin git@github.com:acme/repo.git, When grants resolve, Then it gets work's grants and grant show says matched by remote acme/repo", async () => {
  workspaces(work({ remotes: ["acme/*"] }));
  const clone = checkout(`${root}/x`, "git@github.com:acme/repo.git");
  const autonomy = resolveAutonomy(clone);
  expect(autonomy.workspace).toBe("work");
  expect(autonomy.grants.merge).toBe("verified");
  expect(autonomy.matchedBy).toEqual({
    rule: "remote",
    remote: "origin",
    url: "git@github.com:acme/repo.git",
    repo: "acme/repo",
    pattern: "acme/*",
  });
  expect(requireGrant(clone, "push").allowed).toBe(true);
  expect(requireGrant(clone, "merge").allowed).toBe(true);
  // The runtime entry (vcs.account for the forge) is the same one.
  expect(resolveRuntimeWorkspaceVcs(clone)?.name).toBe("work");
  const shown = await show(clone);
  expect(shown.code).toBe(0);
  expect(shown.stdout).toContain("matched by remote acme/repo");
  // Doctor reads the same note.
  expect(remoteFindings(clone).notes.join("\n")).toContain("work matched by remote acme/repo");
});

test("Given a workspace without remotes, When a clone of the same owner is outside every glob, Then it matches no workspace", async () => {
  workspaces(work());
  const clone = checkout(`${root}/plain`, "git@github.com:acme/repo.git");
  const autonomy = resolveAutonomy(clone);
  expect(autonomy.workspace).toBeNull();
  expect(autonomy.matchedBy).toBeUndefined();
  expect(requireGrant(clone, "merge").allowed).toBe(false);
  expect((await show(clone)).stdout).toContain("no workspace matches this checkout");
});

test("Given remotes that only look similar, When a clone outside every glob resolves, Then none matches", () => {
  workspaces(work({ remotes: ["acme/*", "other/repo"] }));
  const lookalikes = {
    evilOwner: "git@github.com:acme-evil/repo.git",
    evilRepo: "https://github.com/other/repo.evil",
    otherHost: "git@gitlab.com:acme/repo.git",
    prefixHost: "https://github.com.evil.example/acme/repo",
  };
  for (const [name, url] of Object.entries(lookalikes)) {
    const clone = checkout(`${root}/look-${name}`, url);
    expect(resolveAutonomy(clone).workspace, url).toBeNull();
    expect(requireGrant(clone, "merge").allowed, url).toBe(false);
  }
  // A claimed URL on a remote that is not origin does not pick the workspace.
  const origin2 = checkout(`${root}/look-origin2`);
  git(origin2, "remote", "add", "origin2", "git@github.com:acme/repo.git");
  expect(resolveAutonomy(origin2).workspace).toBeNull();
  // An origin whose push URL leaves the claim matches nothing either.
  const pushurl = checkout(`${root}/look-pushurl`, "git@github.com:acme/repo.git");
  git(pushurl, "remote", "set-url", "--push", "origin", "git@github.com:me/fork.git");
  expect(resolveAutonomy(pushurl).workspace).toBeNull();
});

test("Given a checkout in A's glob whose origin B's remotes claim, When grants resolve, Then it resolves to A (capped at B)", () => {
  workspaces(
    {
      name: "a",
      glob: `${root}/a/**`,
      vcs: { provider: "github", account: "me" },
      autonomy: { merge: "verified" },
    },
    {
      name: "b",
      glob: `${root}/b/**`,
      vcs: { provider: "github", account: "me" },
      remotes: ["acme/*"],
    },
  );
  const inA = checkout(`${root}/a/repo`, "git@github.com:acme/repo.git");
  const autonomy = resolveAutonomy(inA);
  expect(autonomy.workspace).toBe("a");
  expect(autonomy.matchedBy).toEqual({ rule: "glob", glob: `${root}/a/**` });
  // b claims the remote and grants no merge: the cap still applies.
  expect(autonomy.grants.merge).toBe(false);
});

test("Given an exact claim and an owner claim, When a clone resolves, Then the exact repository wins; equal claims match none", () => {
  const entries = [
    { name: "owner", glob: `${root}/o/**`, remotes: ["acme/*"] },
    { name: "exact", glob: `${root}/e/**`, remotes: ["github.com/acme/repo"] },
  ];
  const clone = checkout(`${root}/rank`, "https://github.com/acme/repo.git");
  expect(matchWorkspaceFromEntries(clone, entries)?.entry.name).toBe("exact");
  const tie = [entries[0], { name: "twin", glob: `${root}/t/**`, remotes: ["acme/*"] }];
  expect(matchWorkspaceFromEntries(clone, tie)).toBeNull();
  // WORKIT_WORKSPACE_NAME picks among the remote matches, never outside them.
  expect(matchWorkspaceFromEntries(clone, tie, "twin")?.entry.name).toBe("twin");
  expect(() => matchWorkspaceFromEntries(clone, tie, "exact")).toThrow("does not match");
});

test("Given a host-less pattern, When the workspace's forge is GitLab or a vcs.host, Then it names that host", () => {
  const gitlab = checkout(`${root}/gl`, "git@gitlab.com:group/sub/repo.git");
  const own = checkout(`${root}/own`, "https://git.example.com/group/repo.git");
  const entries = [
    { name: "gl", glob: `${root}/n1/**`, vcs: { provider: "gitlab" }, remotes: ["group/*"] },
    {
      name: "own",
      glob: `${root}/n2/**`,
      vcs: { provider: "gitlab", host: "https://git.example.com:8443/" },
      remotes: ["group/repo"],
    },
  ];
  expect(matchWorkspaceFromEntries(gitlab, entries)?.entry.name).toBe("gl");
  expect(matchWorkspaceFromEntries(own, entries)?.entry.name).toBe("own");
});

test("Given remotes patterns, When workspaces.json is validated, Then host-less owner/repo and owner/* are accepted and junk is refused", () => {
  for (const ok of ["acme/*", "acme/repo", "group/sub/repo", "github.com/acme/*"])
    expect(isRemotePattern(ok), ok).toBe(true);
  for (const bad of ["acme", "*", "acme/..", "ext::sh -c x"])
    expect(isRemotePattern(bad), bad).toBe(false);
  workspaces(work({ remotes: ["acme/*"] }));
  expect(readWorkspacesResult(configHome.configDir).status).toBe("valid");
});
