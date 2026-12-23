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
import {
  forgeTarget,
  pushTarget,
  sshSeam,
  type LazyTarget,
} from "@/packages/workit-core/src/core/remotes";
import {
  isRemotePattern,
  resolveWorkspaceFromEntries,
  readWorkspacesResult,
  resolveRuntimeWorkspaceVcs,
} from "@/packages/workit-core/src/core/workspaces";
import type { Io } from "@/packages/workit-cli/src/output";
import { runGrant } from "@/packages/workit-cli/src/verbs/grant";
import { run as runRelease } from "@/packages/workit-cli/src/verbs/release";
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

test("Given two workspaces whose remotes claim the origin, When a clone resolves, Then a whole-repository claim beats owner/*, equal claims match neither, and WORKIT_WORKSPACE_NAME picks one", () => {
  const entries = [
    { name: "owner", glob: `${root}/o/**`, remotes: ["acme/*"] },
    { name: "exact", glob: `${root}/e/**`, remotes: ["github.com/acme/repo"] },
    { name: "other", glob: `${root}/x/**`, remotes: ["other/*"] },
    { name: "owner2", glob: `${root}/o2/**`, remotes: ["https://github.com/acme/*"] },
    { name: "exact2", glob: `${root}/e2/**`, remotes: ["git@github.com:acme/repo.git"] },
  ];
  const [owner, exact, other, owner2, exact2] = entries;
  const clone = checkout(`${root}/rank`, "https://github.com/acme/repo.git");
  const resolve = (list: typeof entries, name?: string) =>
    resolveWorkspaceFromEntries(clone, list, name, true)?.name ?? null;
  expect(resolve([owner, other])).toBe("owner");
  expect(resolve([owner, exact, other])).toBe("exact");
  expect(resolve([exact, owner])).toBe("exact");
  // An entry listing both counts as a whole-repository claim.
  expect(resolve([owner, { ...owner2, remotes: ["acme/*", "github.com/acme/repo"] }])).toBe(
    "owner2",
  );
  expect(resolve([owner, owner2])).toBeNull();
  expect(resolve([owner, exact, exact2])).toBeNull();
  expect(resolve([owner, exact], "owner")).toBe("owner");
  expect(resolve([owner, exact, exact2], "exact2")).toBe("exact2");
  expect(() => resolve(entries, "other")).toThrow("does not match");
});

test("Given a host-less owner/* pattern, When the workspace names vcs.host or provider gitlab, Then it names that host, and owner/repo or three segments keep naming the host first", () => {
  const gitlab = checkout(`${root}/gl`, "git@gitlab.com:group/sub/repo.git");
  const own = checkout(`${root}/own`, "https://git.example.com/group/repo.git");
  const resolve = (cwd: string, entry: Record<string, unknown>) =>
    resolveWorkspaceFromEntries(
      cwd,
      [{ name: "w", glob: `${root}/n/**`, ...entry }],
      undefined,
      true,
    )?.name ?? null;
  expect(resolve(gitlab, { vcs: { provider: "gitlab" }, remotes: ["group/*"] })).toBe("w");
  expect(resolve(own, { vcs: { provider: "gitlab" }, remotes: ["group/*"] })).toBeNull();
  for (const host of ["git.example.com", "https://git.example.com/", "GIT.example.com"])
    expect(resolve(own, { vcs: { provider: "gitlab", host }, remotes: ["group/*"] }), host).toBe(
      "w",
    );
  // group/repo names host "group", path "repo" (as before #1018), never the forge's group/repo.
  expect(
    resolve(own, { vcs: { provider: "gitlab", host: "git.example.com" }, remotes: ["group/repo"] }),
  ).toBeNull();
  const single = checkout(`${root}/single`, "git@gitserver:repo.git");
  expect(resolve(single, { remotes: ["gitserver/repo"] })).toBe("w");
  expect(
    resolve(gitlab, { vcs: { provider: "gitlab", host: "git.example.com" }, remotes: ["group/*"] }),
  ).toBeNull();
  expect(resolve(own, { remotes: ["git.example.com/group/repo"] })).toBe("w");
  // group/sub/repo names host "group" (as before #1018), never gitlab.com.
  expect(resolve(gitlab, { vcs: { provider: "gitlab" }, remotes: ["group/sub/repo"] })).toBeNull();
  // Without the flag (draft previews, setup writers) only globs match.
  expect(
    resolveWorkspaceFromEntries(own, [
      { name: "w", glob: `${root}/n/**`, remotes: ["git.example.com/group/repo"] },
    ]),
  ).toBeNull();
});

test("Given a bare host/owner/repo pattern with a single-label host, When a checkout in another workspace's glob has that remote, Then the strict workspace still caps it (as before #1018)", () => {
  workspaces(work({ autonomy: { push: true, pr: true, merge: "verified", release: true } }), {
    name: "strict",
    glob: `${root}/strict/**`,
    vcs: { provider: "gitlab", account: "me" },
    remotes: ["gitlab/team/*", "localhost/owner/repo"],
  });
  const team = checkout(`${root}/work/team-app`, "https://gitlab/team/app");
  expect(resolveAutonomy(team).workspace).toBe("work");
  expect(resolveAutonomy(team).grants.merge).toBe(false);
  expect(resolveAutonomy(team).grants.release).toBe(false);
  const local = checkout(`${root}/work/local-app`, "http://localhost/owner/repo.git");
  expect(resolveAutonomy(local).grants.merge).toBe(false);
  // The same path on gitlab.com is another repository.
  const onGitlabCom = checkout(`${root}/work/gitlab-com`, "https://gitlab.com/gitlab/team/app");
  expect(resolveAutonomy(onGitlabCom).grants.merge).toBe("verified");
  // And acme/* still means github.com/acme/*.
  workspaces(work({ remotes: ["acme/*"] }));
  expect(resolveAutonomy(checkout(`${root}/gh-acme`, "git@github.com:acme/r.git")).workspace).toBe(
    "work",
  );
  expect(
    resolveAutonomy(checkout(`${root}/gl-acme`, "git@gitlab.com:acme/r.git")).workspace,
  ).toBeNull();
});

test("Given a checkout matched by its origin, When an action targets a repository the workspace's remotes do not list, Then merge and release fall to the defaults, and a listed target keeps the grant", () => {
  workspaces(
    work({
      autonomy: { push: true, pr: true, merge: "verified", release: true },
      remotes: ["acme/*"],
    }),
  );
  const clone = checkout(`${root}/push-elsewhere`, "git@github.com:acme/x.git");
  git(clone, "remote", "add", "mine", "git@github.com:someone/private.git");
  git(clone, "remote", "add", "fork", "git@github.com:acme/fork.git");
  const refused = (target: LazyTarget, label: string) => {
    for (const kind of ["merge", "release"] as const) {
      const decision = requireGrant(clone, kind, { target });
      expect(decision.allowed, `${label} ${kind}`).toBe(false);
      expect(decision.allowed ? "" : decision.error, label).toContain(
        "not in workspace work's remotes",
      );
    }
  };
  git(clone, "config", "remote.pushDefault", "mine");
  refused(() => pushTarget(clone, "mine"), "remote.pushDefault=mine");
  git(clone, "config", "--unset", "remote.pushDefault");
  git(clone, "config", "branch.main.pushRemote", "mine");
  refused(() => pushTarget(clone, "mine"), "branch.main.pushRemote=mine");
  refused(forgeTarget("github.com", "someone/private"), "forge someone/private");
  // Without a target the remote a push from here uses is judged: pushRemote mine.
  git(clone, "symbolic-ref", "HEAD", "refs/heads/main");
  expect(resolveAutonomy(clone).grants.merge).toBe(false);
  // Targets the workspace lists keep its grants.
  for (const [label, target] of [
    ["origin", () => pushTarget(clone, "origin")],
    ["fork", () => pushTarget(clone, "fork")],
    ["forge acme/x", forgeTarget("github.com", "acme/x")],
  ] as const) {
    expect(requireGrant(clone, "merge", { target }).allowed, label).toBe(true);
    expect(requireGrant(clone, "release", { target }).allowed, label).toBe(true);
  }
  // A glob match is unchanged: its grants reach an unlisted target as before.
  const inside = checkout(`${root}/work/push-elsewhere`, "git@github.com:acme/x.git");
  expect(
    requireGrant(inside, "merge", { target: forgeTarget("github.com", "someone/private") }).allowed,
  ).toBe(true);
});

const release = async (cwd: string, argv: string[]) => {
  let out = "";
  const io: Io = {
    json: true,
    cwd,
    env: {},
    stdout: (text) => void (out += text),
    stderr: (text) => void (out += text),
  };
  const code = await runRelease(argv, io);
  return { code, out };
};

test("Given a fork matched by its origin with an unlisted upstream, When an action names no target, Then the remote a push uses is judged: full grants and endpoint merged, and an unlisted pushDefault, pushRemote or merge target still caps", async () => {
  workspaces(
    work({
      autonomy: { push: true, pr: true, merge: "verified", release: true },
      defaultEndpoint: "merged",
      verification: "self",
      remotes: ["me/*"],
    }),
  );
  const fork = checkout(`${root}/fork-flow`, "git@github.com:me/repo.git");
  git(fork, "symbolic-ref", "HEAD", "refs/heads/main");
  git(
    fork,
    "-c",
    "user.email=a@b.c",
    "-c",
    "user.name=a",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "x",
  );
  git(fork, "remote", "add", "upstream", "https://github.com/canonical/repo.git");
  const autonomy = resolveAutonomy(fork);
  expect(autonomy.workspace).toBe("work");
  expect(autonomy.grants.merge).toBe("verified");
  expect(autonomy.grants.release).toBe(true);
  // The Stop hook and pr createNext read the endpoint without a target.
  expect(autonomy.effectiveEndpoint).toBe("merged");
  expect(requireGrant(fork, "release").allowed).toBe(true);
  // release tag's first, un-targeted check passes: the dry run stops later (no trunk to fetch), never at the grant.
  const tag = await release(fork, ["tag", "v1.2.3", "--dry-run"]);
  expect(tag.out).not.toContain("grant_required");
  // A merge on the canonical repository is not this workspace's.
  const upstream = forgeTarget("github.com", "canonical/repo");
  expect(requireGrant(fork, "merge", { target: upstream }).allowed).toBe(false);
  // The remote a push uses is the one judged: an unlisted pushDefault or pushRemote caps.
  git(fork, "remote", "add", "mine", "git@github.com:someone/private.git");
  for (const key of ["remote.pushDefault", "branch.main.pushRemote", "branch.main.remote"]) {
    git(fork, "config", key, "mine");
    const capped = resolveAutonomy(fork);
    expect(capped.grants.merge, key).toBe(false);
    expect(capped.grants.release, key).toBe(false);
    expect(capped.effectiveEndpoint, key).not.toBe("merged");
    expect(capped.note, key).toContain("remote mine git@github.com:someone/private.git");
    expect(requireGrant(fork, "release").allowed, key).toBe(false);
    git(fork, "config", "--unset", key);
  }
  expect(resolveAutonomy(fork).grants.merge).toBe("verified");
});

test("Given a checkout matched by its origin, When an action names an empty target list, Then grants fail closed to the defaults", () => {
  workspaces(
    work({
      autonomy: { push: true, pr: true, merge: "verified", release: true },
      remotes: ["acme/*"],
    }),
  );
  const clone = checkout(`${root}/empty-target`, "git@github.com:acme/repo.git");
  expect(resolveAutonomy(clone).grants.merge).toBe("verified");
  for (const target of [{ remotes: [] }, [] as unknown as LazyTarget]) {
    const autonomy = resolveAutonomy(clone, target);
    expect(autonomy.grants.merge).toBe(false);
    expect(autonomy.grants.release).toBe(false);
    expect(requireGrant(clone, "merge", { target }).allowed).toBe(false);
  }
});

test("Given a strict workspace listing the two-part pattern gitserver/repo, When a checkout in work's glob has origin git@gitserver:repo.git, Then it is capped as on main (host gitserver, path repo)", () => {
  workspaces(work({ autonomy: { push: true, pr: true, merge: "verified", release: true } }), {
    name: "strict",
    glob: `${root}/strict/**`,
    vcs: { provider: "github", account: "me" },
    remotes: ["gitserver/repo"],
  });
  for (const [index, url] of ["git@gitserver:repo.git", "https://gitserver/repo"].entries()) {
    const capped = resolveAutonomy(checkout(`${root}/work/gitserver-${index}`, url));
    expect(capped.workspace, url).toBe("work");
    expect(capped.grants.merge, url).toBe(false);
    expect(capped.grants.release, url).toBe(false);
  }
  // github.com/gitserver/repo is another repository.
  const other = resolveAutonomy(
    checkout(`${root}/work/gh-gitserver`, "git@github.com:gitserver/repo.git"),
  );
  expect(other.grants.merge).toBe("verified");
});

test("Given remotes patterns, When workspaces.json is validated, Then host-less owner/repo and owner/* are accepted and junk is refused", () => {
  for (const ok of ["acme/*", "acme/repo", "group/sub/repo", "github.com/acme/*", "gitlab/team/*"])
    expect(isRemotePattern(ok), ok).toBe(true);
  for (const bad of ["acme", "*", "acme/..", "ext::sh -c x"])
    expect(isRemotePattern(bad), bad).toBe(false);
  workspaces(work({ remotes: ["acme/*"] }));
  expect(readWorkspacesResult(configHome.configDir).status).toBe("valid");
});

test("Given remotes whose URLs carry credentials, When the remotes command is suggested, Then no text has them and the workspace's patterns stay", async () => {
  const secret = /alice|s3cret/u;
  workspaces(work({ remotes: ["acme/*", "git@github.com:other/repo.git"] }));
  const clone = checkout(`${root}/creds`, "https://alice:s3cret@github.com/acme/repo.git");
  git(clone, "remote", "add", "fork", "https://alice:s3cret@github.com/fork/x.git");
  git(clone, "config", "remote.pushDefault", "fork");
  const refused = requireGrant(clone, "merge");
  if (refused.allowed) throw new Error("a push target no pattern claims was granted");
  expect(refused.unblock).toEndWith(
    `workit workspace set work 'remotes=["acme/*","git@github.com:other/repo.git","https://github.com/fork/x.git"]'`,
  );
  expect(JSON.stringify(refused)).not.toMatch(secret);
  expect((await show(clone)).stdout).not.toMatch(secret);

  // A workspace that claims nothing yet: the note suggests its origin.
  workspaces(work());
  const inside = checkout(`${root}/work/creds`, "https://alice:s3cret@github.com/acme/repo.git");
  const notes = remoteFindings(inside).notes.join("\n");
  expect(notes).toEndWith(
    `workit workspace set work 'remotes=["https://github.com/acme/repo.git"]'`,
  );
  expect(notes).not.toMatch(secret);

  // An error that quotes the URL.
  const odd = checkout(`${root}/odd`, "https://alice:s3cret@github.com/a/../b");
  expect(String(pushTarget(odd, "origin"))).not.toMatch(secret);
});

test("Given a push remote and a listed path with a comma, When the remotes command is suggested, Then each stays one claim", () => {
  workspaces(work({ remotes: ["acme/*", "/srv/a,b/x"] }));
  const clone = checkout(`${root}/comma`, "git@github.com:acme/repo.git");
  git(clone, "remote", "add", "fork", "https://github.com/fork/x,evil/*");
  git(clone, "config", "remote.pushDefault", "fork");
  const refused = requireGrant(clone, "merge");
  if (refused.allowed) throw new Error("a push target no pattern claims was granted");
  const value = /'remotes=(.*)'$/u.exec(refused.unblock)?.[1] ?? "";
  expect(JSON.parse(value)).toEqual(["acme/*", "/srv/a,b/x", "https://github.com/fork/x,evil/*"]);
});
