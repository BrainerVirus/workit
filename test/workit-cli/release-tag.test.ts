import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { readLedger } from "@/packages/workit-core/src/ledger";
import { fixture, replayRunner, type Call, type Reply } from "@/test/shared/helpers/forge-replay";
import {
  makeRemoteRepo,
  sshForgeRemote,
  withHome,
  type RemoteRepo,
} from "@/test/shared/helpers/git-remote";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

// Tag-driven releases (#895): `workit release tag <vX.Y.Z>` cuts the tag on
// the fetched remote trunk once CI is green and the changelog has the
// section, pushes it and (with --wait) watches the release workflow; `workit
// release notes edit <tag> --from-changelog` backfills a published release's
// body. A real checkout whose origin is a local bare repository behind a fake
// ssh, and a replayed gh: never the real forge.

setDefaultTimeout(60_000);

let configDir = "";
let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-release-tag-config-");
  configDir = configHome.configDir;
});
afterAll(() => configHome.restore());

const repos: RemoteRepo[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  for (const name of ["workspaces.json", "config.json", "vcs.json"])
    rmSync(path.join(configDir, name), { force: true });
  for (const repo of repos.splice(0)) repo.cleanup();
});

const run = async (argv: string[], cwd: string, env: NodeJS.ProcessEnv = {}) => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "author-1", ...env },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await withHome(configHome.home, () => main(argv, io));
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

const SECTION = "### Added\n\n- the widget";
const changelog = (version: string) =>
  `# Changelog\n\n## [Unreleased]\n\n## [${version}] - 2026-11-18\n\n${SECTION}\n\n## [1.0.0] - 2026-09-01\n\n- older\n`;

/**
 * github-flow on a goreleaser-style repo: origin/main carries the changelog
 * and one more commit pushed from elsewhere, so the local main is behind.
 */
const RELEASE_WORKFLOW = "name: release\non:\n  push:\n    tags:\n      - 'v*'\njobs: {}\n";

const tagRepo = (
  autonomy: Record<string, unknown>,
  version = "1.2.3",
  options: {
    /** The release workflow's text; null for a repo with none. */
    workflow?: string | null;
    /** Extra keys on the workspace entry. */
    workspace?: Record<string, unknown>;
  } = {},
) => {
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const repo = makeRemoteRepo();
  repos.push(repo);
  repo.write("CHANGELOG.md", changelog(version));
  const workflow = options.workflow === undefined ? RELEASE_WORKFLOW : options.workflow;
  if (workflow !== null) repo.write(".github/workflows/release.yml", workflow);
  repo.git("add", "-A");
  repo.git("commit", "-qm", `chore(release): ${version}`);
  repo.git("push", "-q", "origin", "main");
  const head = repo.pushFromElsewhere("main");
  sshForgeRemote(repo, "git@github.com:o/r.git");
  writeFileSync(
    path.join(configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${repo.root.replaceAll("\\", "/")}/**`,
          autonomy,
          vcs: { provider: "github", account: "octo" },
          ...options.workspace,
        },
      ],
    }),
  );
  return { repo, head, local: repo.git("rev-parse", "main") };
};

type Node = Record<string, unknown>;
const checkRun = (conclusion: string | null, status = "COMPLETED"): Node => ({
  __typename: "CheckRun",
  name: "test",
  status,
  conclusion,
  detailsUrl: "https://github.com/o/r/actions/runs/777",
  databaseId: 1,
  checkSuite: { workflowRun: { databaseId: 777, workflow: { name: "CI" } } },
});
const trunkChecks = (oid: string, nodes: Node[]) =>
  JSON.stringify({
    data: {
      repository: {
        object: {
          oid,
          statusCheckRollup: {
            contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes },
          },
        },
      },
    },
  });

const RUNS = "GET repos/o/r/actions/runs?branch=v1.2.3&event=push&per_page=20";
const RELEASE = "GET repos/o/r/releases/tags/v1.2.3";

/** Replayed gh; each JSON body sent is kept with its call. */
const forge = (extra: Record<string, Reply>) => {
  const inputs: Array<{ call: Call; body: Record<string, string> }> = [];
  const replay = replayRunner({
    "GET user": fixture("github/user.json"),
    "GET repos/o/r": fixture("github/repo.json"),
    "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
    "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
    "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
    ...extra,
  });
  const runner = Object.assign(
    (...args: Parameters<typeof replay>) => {
      const result = replay(...args);
      const input = (args[2] as { input?: string }).input;
      if (input) inputs.push({ call: replay.calls.at(-1) as Call, body: JSON.parse(input) });
      return result;
    },
    { calls: replay.calls },
  );
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });
  return { calls: replay.calls, inputs };
};

const bareTag = (repo: RemoteRepo, tag: string) => ({
  type: repo.git("--git-dir", repo.bare, "cat-file", "-t", `refs/tags/${tag}`),
  commit: repo.git("--git-dir", repo.bare, "rev-parse", `refs/tags/${tag}^{commit}`),
});

const remoteHasTag = (repo: RemoteRepo, tag: string) =>
  repo.git("ls-remote", repo.bare, `refs/tags/${tag}`) !== "";

const rows = (cwd: string, type: string) => {
  const ledger = readLedger(cwd);
  if (!ledger.ok) throw new Error(ledger.error);
  return ledger.value.rows.filter((row) => row.type === type);
};

test.skipIf(process.platform === "win32")(
  "Given release: true, green CI on origin/main and a ## [1.2.3] section, When workit release tag v1.2.3 --wait runs, Then an annotated tag on origin/main's head is pushed and verified, the release workflow's release is found and the local branch is untouched",
  async () => {
    const { repo, head, local } = tagRepo({ release: true });
    const replay = forge({
      "graphql branch-checks": () => trunkChecks(head, [checkRun("SUCCESS")]),
      [RUNS]: JSON.stringify({
        workflow_runs: [
          {
            id: 9,
            name: "release",
            head_branch: "v1.2.3",
            status: "completed",
            conclusion: "success",
            html_url: "https://github.com/o/r/actions/runs/9",
          },
        ],
      }),
      [RELEASE]: JSON.stringify({
        id: 5,
        tag_name: "v1.2.3",
        html_url: "https://github.com/o/r/releases/tag/v1.2.3",
      }),
    });
    const done = await run(["release", "tag", "v1.2.3", "--wait", "--json"], repo.cwd);
    expect(done.code, done.stdout + done.stderr).toBe(0);
    expect(bareTag(repo, "v1.2.3")).toEqual({ type: "tag", commit: head });
    expect(repo.git("rev-parse", "main")).toBe(local);
    expect(repo.git("status", "--porcelain")).toBe("");
    expect(done.json().data.forgeRelease.url).toBe("https://github.com/o/r/releases/tag/v1.2.3");
    expect(repo.git("tag", "-l", "--format=%(contents)", "v1.2.3")).toContain("- the widget");
    // Workit never creates the forge release: the release workflow does.
    expect(replay.calls.some((call) => call.method === "POST")).toBe(false);
    expect(rows(repo.cwd, "release.tagged")).toEqual([
      expect.objectContaining({ tag: "v1.2.3", head }),
    ]);
    // CI published it and the forge answer named it: one row.
    expect(rows(repo.cwd, "released")).toEqual([
      expect.objectContaining({ tag: "v1.2.3", version: "1.2.3", head, kind: "release" }),
    ]);
  },
);

test.skipIf(process.platform === "win32")(
  "Given release tag --wait and a release workflow run that fails, When it ends, Then it exits non-zero and the unblock names workit ci rerun --run <id> --reason flake",
  async () => {
    const { repo, head } = tagRepo({ release: true });
    forge({
      "graphql branch-checks": () => trunkChecks(head, [checkRun("SUCCESS")]),
      [RUNS]: JSON.stringify({
        workflow_runs: [
          {
            id: 9,
            name: "release",
            head_branch: "v1.2.3",
            status: "completed",
            conclusion: "failure",
            html_url: "https://github.com/o/r/actions/runs/9",
          },
        ],
      }),
    });
    const done = await run(["release", "tag", "v1.2.3", "--wait", "--json"], repo.cwd);
    expect(done.code).not.toBe(0);
    expect(done.json().error).toContain("release_workflow_failed");
    expect(done.json().error).toContain("the tag is pushed");
    expect(done.json().unblock).toContain("workit ci rerun --run 9 --reason flake");
  },
);

test.skipIf(process.platform === "win32")(
  "Given no release grant, When workit release tag runs, Then it is refused naming the release grant before anything is fetched or tagged",
  async () => {
    const { repo } = tagRepo({});
    const replay = forge({});
    const refused = await run(["release", "tag", "v1.2.3", "--json"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json().error).toContain("release");
    expect(refused.json().unblock).toContain("release");
    expect(replay.calls).toEqual([]);
    expect(repo.git("tag", "-l")).toBe("");
  },
);

test.skipIf(process.platform === "win32")(
  "Given red CI on origin/main, When workit release tag runs, Then it is refused ci_red with the rerun fix and nothing is tagged",
  async () => {
    const { repo, head } = tagRepo({ release: true });
    forge({ "graphql branch-checks": () => trunkChecks(head, [checkRun("FAILURE")]) });
    const refused = await run(["release", "tag", "v1.2.3", "--json"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json().error).toContain("ci_red");
    expect(refused.json().unblock).toContain("workit ci rerun --ref main");
    expect(repo.git("tag", "-l")).toBe("");
    expect(remoteHasTag(repo, "v1.2.3")).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "Given CI still running on origin/main, When workit release tag runs, Then it is refused ci_pending",
  async () => {
    const { repo, head } = tagRepo({ release: true });
    forge({ "graphql branch-checks": () => trunkChecks(head, [checkRun(null, "IN_PROGRESS")]) });
    const refused = await run(["release", "tag", "v1.2.3", "--json"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json().error).toContain("ci_pending");
    // #912: the refusal names the call that waits for CI itself.
    expect(refused.json().unblock).toStartWith("Retry as: workit release tag v1.2.3 --wait");
    expect(repo.git("tag", "-l")).toBe("");
  },
);

test.skipIf(process.platform === "win32")(
  "Given trunk CI running on the tip right after a merge, When workit release tag v1.2.3 --wait runs, Then it waits, tags on green and verifies the release",
  async () => {
    const { repo, head } = tagRepo({ release: true });
    let polls = 0;
    forge({
      "graphql branch-checks": () =>
        trunkChecks(head, [polls++ < 2 ? checkRun(null, "IN_PROGRESS") : checkRun("SUCCESS")]),
      [RUNS]: JSON.stringify({
        workflow_runs: [
          {
            id: 9,
            name: "release",
            head_branch: "v1.2.3",
            status: "completed",
            conclusion: "success",
            html_url: "https://github.com/o/r/actions/runs/9",
          },
        ],
      }),
      [RELEASE]: JSON.stringify({
        id: 5,
        tag_name: "v1.2.3",
        html_url: "https://github.com/o/r/releases/tag/v1.2.3",
      }),
    });
    const done = await run(["release", "tag", "v1.2.3", "--wait", "--json"], repo.cwd);
    expect(done.code, done.stdout + done.stderr).toBe(0);
    expect(polls).toBe(3);
    expect(bareTag(repo, "v1.2.3")).toEqual({ type: "tag", commit: head });
    expect(done.json().data.forgeRelease.url).toBe("https://github.com/o/r/releases/tag/v1.2.3");
  },
);

test.skipIf(process.platform === "win32")(
  "Given trunk CI running and then red, When workit release tag v1.2.3 --wait runs, Then it waits and refuses ci_red with nothing tagged",
  async () => {
    const { repo, head } = tagRepo({ release: true });
    let polls = 0;
    forge({
      "graphql branch-checks": () =>
        trunkChecks(head, [polls++ < 1 ? checkRun(null, "IN_PROGRESS") : checkRun("FAILURE")]),
    });
    const refused = await run(["release", "tag", "v1.2.3", "--wait", "--json"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json().error).toContain("ci_red");
    expect(polls).toBe(2);
    expect(repo.git("tag", "-l")).toBe("");
    expect(remoteHasTag(repo, "v1.2.3")).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "Given the tag already on the remote, When workit release tag runs, Then it is refused tag_exists naming the next version",
  async () => {
    const { repo, head } = tagRepo({ release: true });
    repo.git("--git-dir", repo.bare, "tag", "v1.2.3", head);
    forge({});
    const refused = await run(["release", "tag", "v1.2.3", "--json"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json().error).toContain("tag_exists");
    expect(refused.json().unblock).toContain("workit release tag v<next version>");
  },
);

test.skipIf(process.platform === "win32")(
  "Given a CHANGELOG.md without a ## [1.2.4] section, When workit release tag v1.2.4 runs, Then it is refused changelog_section_missing naming the roll of the Unreleased entries",
  async () => {
    const { repo } = tagRepo({ release: true });
    forge({});
    const refused = await run(["release", "tag", "v1.2.4", "--json"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json().error).toContain(
      "changelog_section_missing: CHANGELOG.md at origin/main",
    );
    // #1010: it names the heading it looked for and how the tag maps to it.
    expect(refused.json().error).toContain('looked for the heading "## [1.2.4]"');
    expect(refused.json().error).toContain('tag v1.2.4 minus the release tag prefix "v"');
    expect(refused.json().unblock).toContain("roll the Unreleased entries");
    expect(repo.git("tag", "-l")).toBe("");
  },
);

test.skipIf(process.platform === "win32")(
  "Given a tag that is not on the release line, When workit release tag runs, Then it is a usage error",
  async () => {
    const { repo } = tagRepo({ release: true });
    const refused = await run(["release", "tag", "1.2.3", "--json"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(2);
    expect(refused.json().error).toContain("v<version>");
  },
);

test.skipIf(process.platform === "win32")(
  "Given a published release, When workit release notes edit v1.2.3 --from-changelog runs twice, Then the body starts with the section once and the second run writes nothing",
  async () => {
    const { repo, head } = tagRepo({ release: true });
    repo.git("--git-dir", repo.bare, "tag", "v1.2.3", head);
    let body = "## Changelog\n\n* abc123 feat: the widget";
    const replay = forge({
      [RELEASE]: () =>
        JSON.stringify({
          id: 5,
          tag_name: "v1.2.3",
          body,
          html_url: "https://github.com/o/r/releases/tag/v1.2.3",
        }),
      "PATCH repos/o/r/releases/5": () => JSON.stringify({ id: 5 }),
    });
    const first = await run(
      ["release", "notes", "edit", "v1.2.3", "--from-changelog", "--json"],
      repo.cwd,
    );
    expect(first.code, first.stdout + first.stderr).toBe(0);
    expect(first.json().data.changed).toBe(true);
    expect(replay.inputs).toHaveLength(1);
    body = replay.inputs[0].body.body;
    expect(body).toStartWith(
      "<!-- workit:changelog v1.2.3 -->\n### Added\n\n- the widget\n<!-- /workit:changelog -->",
    );
    expect(body).toEndWith("## Changelog\n\n* abc123 feat: the widget");
    const second = await run(
      ["release", "notes", "edit", "v1.2.3", "--from-changelog", "--json"],
      repo.cwd,
    );
    expect(second.code, second.stdout + second.stderr).toBe(0);
    expect(second.json().data.changed).toBe(false);
    expect(replay.inputs).toHaveLength(1);
    expect(body.split("<!-- workit:changelog v1.2.3 -->")).toHaveLength(2);
  },
);

test.skipIf(process.platform === "win32")(
  "Given a release body with a legacy workit:changelog:start block, When workit release notes edit --from-changelog runs twice, Then the body holds exactly one block in its place and the second run writes nothing",
  async () => {
    const { repo, head } = tagRepo({ release: true });
    repo.git("--git-dir", repo.bare, "tag", "v1.2.3", head);
    let body =
      "<!-- workit:changelog:start -->\n### Added\n\n- the old widget\n<!-- workit:changelog:end -->\n\n## Changelog\n\n* abc123 feat: the widget";
    const replay = forge({
      [RELEASE]: () =>
        JSON.stringify({
          id: 5,
          tag_name: "v1.2.3",
          body,
          html_url: "https://github.com/o/r/releases/tag/v1.2.3",
        }),
      "PATCH repos/o/r/releases/5": () => JSON.stringify({ id: 5 }),
    });
    const edit = () =>
      run(["release", "notes", "edit", "v1.2.3", "--from-changelog", "--json"], repo.cwd);
    const first = await edit();
    expect(first.code, first.stdout + first.stderr).toBe(0);
    expect(first.json().data.changed).toBe(true);
    body = replay.inputs[0].body.body;
    expect(body).toBe(
      "<!-- workit:changelog v1.2.3 -->\n### Added\n\n- the widget\n<!-- /workit:changelog -->\n\n## Changelog\n\n* abc123 feat: the widget",
    );
    const second = await edit();
    expect(second.code, second.stdout + second.stderr).toBe(0);
    expect(second.json().data.changed).toBe(false);
    expect(replay.inputs).toHaveLength(1);
  },
);

test.skipIf(process.platform === "win32")(
  "Given no changelog section for the tag, When workit release notes edit runs, Then it is refused and the forge is never written",
  async () => {
    const { repo, head } = tagRepo({ release: true });
    repo.git("--git-dir", repo.bare, "tag", "v2.0.0", head);
    const replay = forge({});
    const refused = await run(
      ["release", "notes", "edit", "v2.0.0", "--from-changelog", "--json"],
      repo.cwd,
    );
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json().error).toContain("changelog_section_missing");
    expect(replay.inputs).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "Given the current branch tracks a second remote, When workit release tag runs, Then the tag lands on the trunk's remote, whose CI was read, and never on the branch's",
  async () => {
    const { repo, head } = tagRepo({ release: true });
    const fork = path.join(repo.root, "fork.git");
    repo.git("init", "-q", "--bare", fork);
    repo.git("remote", "add", "fork", fork);
    repo.git("push", "-q", "fork", "main");
    repo.git("switch", "-q", "-c", "feature");
    repo.git("config", "branch.feature.remote", "fork");
    forge({ "graphql branch-checks": () => trunkChecks(head, [checkRun("SUCCESS")]) });
    const done = await run(["release", "tag", "v1.2.3", "--json"], repo.cwd);
    expect(done.code, done.stdout + done.stderr).toBe(0);
    expect(done.json().data.remote).toBe("origin");
    expect(bareTag(repo, "v1.2.3")).toEqual({ type: "tag", commit: head });
    expect(repo.git("ls-remote", fork, "refs/tags/v1.2.3")).toBe("");
    expect(repo.git("branch", "--show-current")).toBe("feature");
  },
);

test.skipIf(process.platform === "win32")(
  "Given --at on a trunk commit behind the tip of a forge remote, When workit release tag runs, Then it is refused at_not_tip before CI is read, since CI is known only for the tip",
  async () => {
    const { repo, local } = tagRepo({ release: true });
    const replay = forge({});
    const refused = await run(["release", "tag", "v1.2.3", "--at", local, "--json"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json().error).toContain("at_not_tip");
    expect(refused.json().unblock).toContain("workit release tag v1.2.3");
    expect(replay.calls).toEqual([]);
    expect(repo.git("tag", "-l")).toBe("");
  },
);

test.skipIf(process.platform === "win32")(
  "Given a local tag on another commit than the remote's, When workit release notes edit runs, Then it is refused tag_differs, the local tag stays and the forge is never written",
  async () => {
    const { repo, head, local } = tagRepo({ release: true });
    repo.git("--git-dir", repo.bare, "tag", "v1.2.3", head);
    repo.git("tag", "v1.2.3", local);
    const replay = forge({});
    const refused = await run(
      ["release", "notes", "edit", "v1.2.3", "--from-changelog", "--json"],
      repo.cwd,
    );
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json().error).toContain("tag_differs");
    expect(refused.json().unblock).toContain("git tag -d v1.2.3");
    expect(repo.git("rev-parse", "v1.2.3^{commit}")).toBe(local);
    expect(repo.git("for-each-ref", "refs/workit")).toBe("");
    expect(replay.inputs).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "Given the remote lacks the tag, When workit release notes edit runs, Then the failed fetch is refused naming the check, not read from a stale local tag",
  async () => {
    const { repo, local } = tagRepo({ release: true });
    repo.git("tag", "v1.2.3", local);
    const replay = forge({});
    const refused = await run(
      ["release", "notes", "edit", "v1.2.3", "--from-changelog", "--json"],
      repo.cwd,
    );
    expect(refused.code, refused.stdout).not.toBe(0);
    expect(refused.json().error).toContain("could not fetch v1.2.3");
    expect(refused.json().unblock).toContain("git ls-remote origin refs/tags/v1.2.3");
    expect(replay.inputs).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "Given a release body with Workit's start marker but no end marker, When workit release notes edit runs, Then it is refused naming the fix and nothing is prepended",
  async () => {
    const { repo, head } = tagRepo({ release: true });
    repo.git("--git-dir", repo.bare, "tag", "v1.2.3", head);
    const replay = forge({
      [RELEASE]: () =>
        JSON.stringify({
          id: 5,
          tag_name: "v1.2.3",
          body: "<!-- workit:changelog v1.2.3 -->\nold notes, end marker lost",
          html_url: "https://github.com/o/r/releases/tag/v1.2.3",
        }),
    });
    const refused = await run(
      ["release", "notes", "edit", "v1.2.3", "--from-changelog", "--json"],
      repo.cwd,
    );
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json().error).toContain("release_body_unterminated");
    expect(refused.json().unblock).toContain("<!-- /workit:changelog -->");
    expect(replay.inputs).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "Given releaseTagPrefix '' and version 8.4.28-1, When workit release tag 8.4.28-1 runs on a trunk with green CI, Then it tags 8.4.28-1",
  async () => {
    const { repo, head } = tagRepo({ release: true }, "8.4.28-1", {
      workflow: "on:\n  push:\n    tags: ['*']\njobs: {}\n",
      workspace: { releaseTagPrefix: "" },
    });
    forge({ "graphql branch-checks": () => trunkChecks(head, [checkRun("SUCCESS")]) });
    const done = await run(["release", "tag", "8.4.28-1", "--json"], repo.cwd);
    expect(done.code, done.stdout + done.stderr).toBe(0);
    expect(done.json().data.tagPrefix).toBe("");
    expect(bareTag(repo, "8.4.28-1")).toEqual({ type: "tag", commit: head });
  },
);

test.skipIf(process.platform === "win32")(
  "Given an unknown trunkCi value, When workspace set runs, Then it is refused naming the modes",
  async () => {
    const { repo } = tagRepo({ release: true });
    const refused = await run(["workspace", "set", "w", "trunkCi=sometimes", "--json"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(2);
    expect(refused.json().error).toContain("required, if-present");
  },
);

const NO_RUNS = (sha: string) => `GET repos/o/r/actions/runs?head_sha=${sha}&per_page=100`;
const ACTIVITY = "GET repos/o/r/activity?ref=refs/heads/main&per_page=1";
/** The trunk's latest push as GitHub's activity feed reports it. */
const pushed = (after: string, at: number) =>
  JSON.stringify([
    { after, timestamp: new Date(at).toISOString(), ref: "refs/heads/main", activity_type: "push" },
  ]);
const LATER = 10 * 60_000;

test.skipIf(process.platform === "win32")(
  "Given trunkCi if-present and a settled trunk tip no CI runs on, When workit release tag runs, Then it tags and says the tag's workflow is the gate",
  async () => {
    const { repo, head } = tagRepo({ release: true }, "1.2.3", {
      workspace: { trunkCi: "if-present" },
    });
    forge({
      "graphql branch-checks": () => trunkChecks(head, []),
      [ACTIVITY]: pushed(head, Date.now()),
      [NO_RUNS(head)]: JSON.stringify({ workflow_runs: [] }),
    });
    forgeDeps.now = () => Date.now() + LATER;
    const done = await run(["release", "tag", "v1.2.3", "--json"], repo.cwd);
    expect(done.code, done.stdout + done.stderr).toBe(0);
    expect(done.json().data.notes.join("\n")).toContain("the tag's own workflow is the gate");
    expect(bareTag(repo, "v1.2.3")).toEqual({ type: "tag", commit: head });
  },
);

test.skipIf(process.platform === "win32")(
  "Given trunkCi required (the default) and a trunk tip with no CI, When workit release tag runs, Then it is refused ci_unknown naming trunkCi if-present",
  async () => {
    const { repo, head } = tagRepo({ release: true });
    forge({ "graphql branch-checks": () => trunkChecks(head, []) });
    forgeDeps.now = () => Date.now() + 10 * 60_000;
    const refused = await run(["release", "tag", "v1.2.3", "--json"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json().error).toContain("ci_unknown");
    expect(refused.json().error).toContain("trunkCi=if-present");
    expect(repo.git("tag", "-l")).toBe("");
  },
);

test.skipIf(process.platform === "win32")(
  "Given trunkCi if-present and red or pending trunk CI, When workit release tag runs, Then it is still refused",
  async () => {
    for (const [node, reason] of [
      [checkRun("FAILURE"), "ci_red"],
      [checkRun(null, "IN_PROGRESS"), "ci_pending"],
    ] as const) {
      const { repo, head } = tagRepo({ release: true }, "1.2.3", {
        workspace: { trunkCi: "if-present" },
      });
      forge({ "graphql branch-checks": () => trunkChecks(head, [node]) });
      forgeDeps.now = () => Date.now() + 10 * 60_000;
      const refused = await run(["release", "tag", "v1.2.3", "--json"], repo.cwd);
      expect(refused.code, refused.stdout).toBe(3);
      expect(refused.json().error).toContain(reason);
      expect(repo.git("tag", "-l")).toBe("");
    }
  },
);

test.skipIf(process.platform === "win32")(
  "Given trunkCi if-present and a tip committed long ago but pushed to the trunk seconds ago, When workit release tag runs once, Then it is refused: its CI may not have registered",
  async () => {
    const { repo, head } = tagRepo({ release: true }, "1.2.3", {
      workspace: { trunkCi: "if-present" },
    });
    // The commit is minutes old by the clock; the forge says it reached main 30s ago.
    const now = Date.now() + LATER;
    forge({
      "graphql branch-checks": () => trunkChecks(head, []),
      [ACTIVITY]: pushed(head, now - 30_000),
      [NO_RUNS(head)]: JSON.stringify({ workflow_runs: [] }),
    });
    forgeDeps.now = () => now;
    const refused = await run(["release", "tag", "v1.2.3", "--json"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json().error).toContain("was pushed to main 30s ago");
    expect(refused.json().error).toContain("an empty check set settles after 120s");
    expect(remoteHasTag(repo, "v1.2.3")).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "Given trunkCi if-present and a push time that is not the tip's or cannot be read, When workit release tag runs once, Then it is refused ci_unknown",
  async () => {
    for (const activity of [pushed("b".repeat(40), 0), null]) {
      const { repo, head } = tagRepo({ release: true }, "1.2.3", {
        workspace: { trunkCi: "if-present" },
      });
      forge({
        "graphql branch-checks": () => trunkChecks(head, []),
        ...(activity ? { [ACTIVITY]: activity } : {}),
        [NO_RUNS(head)]: JSON.stringify({ workflow_runs: [] }),
      });
      forgeDeps.now = () => Date.now() + LATER;
      const refused = await run(["release", "tag", "v1.2.3", "--json"], repo.cwd);
      expect(refused.code, refused.stdout).toBe(3);
      expect(refused.json().error).toContain("ci_unknown");
      expect(refused.json().error).toContain(
        activity ? "the latest push to main the forge reports is not" : "could not be read",
      );
      expect(remoteHasTag(repo, "v1.2.3")).toBe(false);
    }
  },
);

test.skipIf(process.platform === "win32")(
  "Given trunkCi if-present only on an enclosing workspace, When workit release tag runs in a repo whose own entry leaves it unset, Then the trunk CI gate stays required",
  async () => {
    const { repo, head } = tagRepo({ release: true });
    const root = repo.root.replaceAll("\\", "/");
    writeFileSync(
      path.join(configDir, "workspaces.json"),
      JSON.stringify({
        workspaces: [
          { name: "outer", glob: `${path.posix.dirname(root)}/**`, trunkCi: "if-present" },
          {
            name: "w",
            glob: `${root}/**`,
            autonomy: { release: true },
            vcs: { provider: "github", account: "octo" },
          },
        ],
      }),
    );
    forge({
      "graphql branch-checks": () => trunkChecks(head, []),
      [ACTIVITY]: pushed(head, Date.now()),
      [NO_RUNS(head)]: JSON.stringify({ workflow_runs: [] }),
    });
    forgeDeps.now = () => Date.now() + LATER;
    const refused = await run(["release", "tag", "v1.2.3", "--json"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json().error).toContain("trunkCi=if-present");
    expect(remoteHasTag(repo, "v1.2.3")).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "Given no workflow runs on a tag push, When workit release tag --wait runs, Then it exits at once naming the missing release workflow, before CI is read or anything is tagged",
  async () => {
    const { repo } = tagRepo({ release: true }, "1.2.3", { workflow: null });
    const replay = forge({});
    const refused = await run(["release", "tag", "v1.2.3", "--wait", "--json"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json().error).toContain("no_release_workflow");
    expect(refused.json().unblock).toContain("workit git push --release v1.2.3");
    expect(replay.calls.some((call) => call.op === "branch-checks")).toBe(false);
    expect(repo.git("tag", "-l")).toBe("");
    expect(remoteHasTag(repo, "v1.2.3")).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "Given a release workflow for v* tags only and a bare-version tag scheme, When workit release tag --wait runs, Then it exits at once: no workflow runs on that tag",
  async () => {
    const { repo } = tagRepo({ release: true }, "2.0.0", {
      workspace: { releaseTagPrefix: "" },
    });
    forge({});
    const refused = await run(["release", "tag", "2.0.0", "--wait", "--json"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json().error).toContain("runs on the push of 2.0.0");
  },
);

test.skipIf(process.platform === "win32")(
  "Given changelog off and no CHANGELOG.md, When workit release tag runs, Then it tags without a section; with changelog create it is refused changelog_missing naming the file",
  async () => {
    for (const mode of ["off", "create"] as const) {
      const { repo } = tagRepo({ release: true }, "1.2.3", { workspace: { changelog: mode } });
      repo.git("pull", "-q", "--ff-only", "origin", "main");
      repo.git("rm", "-q", "CHANGELOG.md");
      repo.git("commit", "-qm", "chore: drop the changelog");
      repo.git("push", "-q", "origin", "main");
      const head = repo.git("rev-parse", "HEAD");
      forge({ "graphql branch-checks": () => trunkChecks(head, [checkRun("SUCCESS")]) });
      const result = await run(["release", "tag", "v1.2.3", "--dry-run", "--json"], repo.cwd);
      if (mode === "off") expect(result.code, result.stdout + result.stderr).toBe(0);
      else {
        expect(result.code, result.stdout).toBe(3);
        expect(result.json().error).toContain("changelog_missing: no CHANGELOG.md at origin/main");
      }
    }
  },
);

test.skipIf(process.platform === "win32")(
  "Given an unrelated workflow with a multi-line flow tags list, When workit release tag runs (dry run and real), Then the workflow read never crashes it",
  async () => {
    const ci = "on:\n  push:\n    tags-ignore: [\n      'v*'\n    ]\n  pull_request:\njobs: {}\n";
    for (const argv of [["--dry-run"], []]) {
      const { repo, head } = tagRepo({ release: true });
      repo.git("pull", "-q", "--ff-only", "origin", "main");
      repo.write(".github/workflows/ci.yml", ci);
      repo.git("add", "-A");
      repo.git("commit", "-qm", "ci: a flow list");
      repo.git("push", "-q", "origin", "main");
      const tip = repo.git("rev-parse", "HEAD");
      expect(tip).not.toBe(head);
      forge({ "graphql branch-checks": () => trunkChecks(tip, [checkRun("SUCCESS")]) });
      const done = await run(["release", "tag", "v1.2.3", ...argv, "--json"], repo.cwd);
      expect(done.code, done.stdout + done.stderr).toBe(0);
    }
  },
);

test.skipIf(process.platform === "win32")(
  "Given changelogPath names a file the trunk lacks while CHANGELOG.md is there, When workit release tag runs, Then it is refused changelog_missing naming both unless changelog is explicitly off",
  async () => {
    for (const mode of [undefined, "update", "off"] as const) {
      const { repo, head } = tagRepo({ release: true }, "1.2.3", {
        workspace: { changelogPath: "docs/CHANGELOG.md", ...(mode ? { changelog: mode } : {}) },
      });
      forge({ "graphql branch-checks": () => trunkChecks(head, [checkRun("SUCCESS")]) });
      const result = await run(["release", "tag", "v1.2.3", "--dry-run", "--json"], repo.cwd);
      if (mode === "off") {
        expect(result.code, result.stdout + result.stderr).toBe(0);
        expect(result.json().data.changelog).toBeNull();
        continue;
      }
      expect(result.code, result.stdout).toBe(3);
      const { error, unblock } = result.json();
      expect(error).toContain("changelog_missing: the configured changelogPath docs/CHANGELOG.md");
      expect(error).toContain("while CHANGELOG.md is there");
      expect(unblock).toContain("workit workspace set w changelogPath=CHANGELOG.md");
      expect(unblock).not.toContain("ask the user");
    }
  },
);

test.skipIf(process.platform === "win32")(
  "Given a release tag prefix starting with -, When workit release tag runs, Then it is refused before git sees the tag",
  async () => {
    const { repo, head } = tagRepo({ release: true }, "1.2.3", {
      workspace: { releaseTagPrefix: "-m" },
    });
    forge({ "graphql branch-checks": () => trunkChecks(head, [checkRun("SUCCESS")]) });
    const refused = await run(["release", "tag", "--json", "--", "-m1.2.3"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(2);
    expect(refused.json().error).toContain('starts with "-"');
    expect(repo.git("tag", "-l")).toBe("");
  },
);

test.skipIf(process.platform === "win32")(
  "Given the empty release tag prefix, When the tag starts with dotted numbers, Then it is a release tag",
  async () => {
    for (const tag of ["1.2.3.RELEASE", "1.2.3rc1", "1.0.post1", "8.4.28-1", "2026.12.02"]) {
      const { repo, head } = tagRepo({ release: true }, tag, {
        workspace: { releaseTagPrefix: "" },
      });
      forge({ "graphql branch-checks": () => trunkChecks(head, [checkRun("SUCCESS")]) });
      const done = await run(["release", "tag", tag, "--dry-run", "--json"], repo.cwd);
      expect(done.code, `${tag}: ${done.stdout}${done.stderr}`).toBe(0);
      expect(done.json().data.version).toBe(tag);
    }
  },
);

test.skipIf(process.platform === "win32")(
  "Given the empty release tag prefix, When the tag is a commit id or a date, Then it is no release tag",
  async () => {
    for (const tag of ["0deadbeef0deadbeef0deadbeef0deadbeef0000", "2026-12-02", "7", "20261202"]) {
      const { repo, head } = tagRepo({ release: true }, tag, {
        workspace: { releaseTagPrefix: "" },
      });
      forge({ "graphql branch-checks": () => trunkChecks(head, [checkRun("SUCCESS")]) });
      const refused = await run(["release", "tag", tag, "--dry-run", "--json"], repo.cwd);
      expect(refused.code, refused.stdout).toBe(2);
      expect(refused.json().error).toContain("is not a release tag of this repository");
      expect(refused.json().error).toContain("dotted numbers");
    }
  },
);

test.skipIf(process.platform === "win32")(
  "Given an agent on a trunk repo with bare tags and no CI (#1010), When it follows each unblock, Then workspace set clears the prefix and trunkCi, and the dry run passes with the no-CI note",
  async () => {
    const agent = { CLAUDECODE: "1" };
    const { repo, head } = tagRepo({ release: true }, "8.4.28-1", { workflow: null });
    const now = Date.now();
    forge({
      "graphql branch-checks": () => trunkChecks(head, []),
      [ACTIVITY]: pushed(head, now - 60 * 60_000),
      [NO_RUNS(head)]: JSON.stringify({ workflow_runs: [] }),
    });
    forgeDeps.now = () => now;
    const dryRun = () =>
      run(["release", "tag", "8.4.28-1", "--dry-run", "--json"], repo.cwd, agent);
    const notTag = await dryRun();
    expect(notTag.code, notTag.stdout).toBe(2);
    expect(notTag.json().unblock).toContain("workit workspace set w releaseTagPrefix=");
    const prefix = await run(
      ["workspace", "set", "w", "releaseTagPrefix=", "--json"],
      repo.cwd,
      agent,
    );
    expect(prefix.code, prefix.stdout + prefix.stderr).toBe(0);
    const unknown = await dryRun();
    expect(unknown.code, unknown.stdout).toBe(3);
    expect(unknown.json().error).toContain("ci_unknown");
    expect(unknown.json().error).toContain("workit workspace set w trunkCi=if-present");
    const trunkCi = await run(
      ["workspace", "set", "w", "trunkCi=if-present", "--json"],
      repo.cwd,
      agent,
    );
    expect(trunkCi.code, trunkCi.stdout + trunkCi.stderr).toBe(0);
    const done = await dryRun();
    expect(done.code, done.stdout + done.stderr).toBe(0);
    expect(done.json().data.notes.join("\n")).toContain("no CI on main");
    expect(remoteHasTag(repo, "8.4.28-1")).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "Given trunkCi if-present and a push time that is no ISO timestamp, When workit release tag runs, Then it is refused ci_unknown and nothing is tagged",
  async () => {
    const { repo, head } = tagRepo({ release: true }, "1.2.3", {
      workspace: { trunkCi: "if-present" },
    });
    forge({
      "graphql branch-checks": () => trunkChecks(head, []),
      [ACTIVITY]: JSON.stringify([{ after: head, timestamp: "0" }]),
      [NO_RUNS(head)]: JSON.stringify({ workflow_runs: [] }),
    });
    forgeDeps.now = () => Date.now() + LATER;
    const refused = await run(["release", "tag", "v1.2.3", "--json"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json().error).toContain("ci_unknown");
    expect(refused.json().error).toContain("gave no time");
    expect(remoteHasTag(repo, "v1.2.3")).toBe(false);
  },
);
