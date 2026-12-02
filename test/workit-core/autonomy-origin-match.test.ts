// #1018: a checkout no workspace glob covers (an agent's scratch clone, a
// moved repo) resolves to the workspace whose `remotes` claim its origin, and
// only to one that lists that repository or owner. A glob match still wins.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  matchedByRemote,
  remoteFindings,
  requireGrant,
  resolveAutonomy,
} from "@/packages/workit-core/src/autonomy";
import { sshSeam } from "@/packages/workit-core/src/core/remotes";
import {
  isRemotePattern,
  resolveWorkspaceFromEntries,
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
  expect(matchedByRemote(clone)).toEqual({
    workspace: "work",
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
  // A glob match says so too.
  const inside = checkout(`${root}/work/repo`, "git@github.com:acme/repo.git");
  expect((await show(inside)).stdout).toContain(`matched by glob ${root}/work/**`);
  // Doctor reads the same note.
  expect(remoteFindings(clone).notes.join("\n")).toContain("work matched by remote acme/repo");
});

test("Given a workspace without remotes, When a clone of the same owner is outside every glob, Then it matches no workspace", async () => {
  workspaces(work());
  const clone = checkout(`${root}/plain`, "git@github.com:acme/repo.git");
  const autonomy = resolveAutonomy(clone);
  expect(autonomy.workspace).toBeNull();
  expect(matchedByRemote(clone)).toBeNull();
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
  expect(matchedByRemote(inA)).toBeNull();
  // b claims the remote and grants no merge: the cap still applies.
  expect(autonomy.grants.merge).toBe(false);
});

test("Given two workspaces whose remotes claim the origin, When a clone resolves, Then it matches neither unless WORKIT_WORKSPACE_NAME picks one of them", () => {
  const entries = [
    { name: "owner", glob: `${root}/o/**`, remotes: ["acme/*"] },
    { name: "exact", glob: `${root}/e/**`, remotes: ["github.com/acme/repo"] },
    { name: "other", glob: `${root}/x/**`, remotes: ["other/*"] },
  ];
  const clone = checkout(`${root}/rank`, "https://github.com/acme/repo.git");
  expect(resolveWorkspaceFromEntries(clone, [entries[0], entries[2]], undefined, true)?.name).toBe(
    "owner",
  );
  expect(resolveWorkspaceFromEntries(clone, entries, undefined, true)).toBeNull();
  expect(resolveWorkspaceFromEntries(clone, entries, "exact", true)?.name).toBe("exact");
  expect(() => resolveWorkspaceFromEntries(clone, entries, "other", true)).toThrow(
    "does not match",
  );
});

test("Given a host-less pattern, When the workspace's forge is GitLab or self-hosted, Then it names gitlab.com, and a self-hosted forge needs its host written", () => {
  const gitlab = checkout(`${root}/gl`, "git@gitlab.com:group/sub/repo.git");
  const own = checkout(`${root}/own`, "https://git.example.com/group/repo.git");
  const hostless = [
    { name: "gl", glob: `${root}/n1/**`, vcs: { provider: "gitlab" }, remotes: ["group/*"] },
  ];
  expect(resolveWorkspaceFromEntries(gitlab, hostless, undefined, true)?.name).toBe("gl");
  expect(resolveWorkspaceFromEntries(own, hostless, undefined, true)).toBeNull();
  const hosted = [{ name: "own", glob: `${root}/n2/**`, remotes: ["git.example.com/group/repo"] }];
  expect(resolveWorkspaceFromEntries(own, hosted, undefined, true)?.name).toBe("own");
  // Without the flag (draft previews, setup writers) only globs match.
  expect(resolveWorkspaceFromEntries(own, hosted)).toBeNull();
});

test("Given remotes patterns, When workspaces.json is validated, Then host-less owner/repo and owner/* are accepted and junk is refused", () => {
  for (const ok of ["acme/*", "acme/repo", "group/sub/repo", "github.com/acme/*"])
    expect(isRemotePattern(ok), ok).toBe(true);
  for (const bad of ["acme", "*", "acme/..", "ext::sh -c x"])
    expect(isRemotePattern(bad), bad).toBe(false);
  workspaces(work({ remotes: ["acme/*"] }));
  expect(readWorkspacesResult(configHome.configDir).status).toBe("valid");
});
