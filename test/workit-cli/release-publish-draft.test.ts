import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { readLedger } from "@/packages/workit-core/src/ledger";
import {
  fixture,
  replayRunner,
  replyError,
  type Call,
  type Reply,
} from "@/test/shared/helpers/forge-replay";
import {
  makeRemoteRepo,
  sshForgeRemote,
  withHome,
  type RemoteRepo,
} from "@/test/shared/helpers/git-remote";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

// Two-step releases (#1011): a tag's CI build makes a draft forge release,
// the draft is tested, then `workit release publish --draft <tag>` publishes
// that same draft under the release grant, refusing unless it is a draft
// whose tag is on the remote trunk; --wait watches the workflow that
// `release: published` starts. A real checkout whose origin is a local bare
// repository behind a fake ssh, and a replayed gh/glab: never the real forge.

setDefaultTimeout(60_000);

let configDir = "";
let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-release-draft-config-");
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

const run = async (argv: string[], cwd: string) => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "author-1" },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await withHome(configHome.home, () => main(argv, io));
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

type Kind = "github" | "gitlab";

/**
 * github-flow: v1.2.0 (annotated) on the trunk tip and v1.1.9 on a side
 * commit off the trunk, both on origin; a forge push URL behind a fake ssh.
 */
const draftRepo = (autonomy: Record<string, unknown>, kind: Kind = "github") => {
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const repo = makeRemoteRepo();
  repos.push(repo);
  repo.git("switch", "-qc", "side");
  repo.write("side.txt", "off the trunk\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "feat: side");
  repo.git("tag", "-a", "v1.1.9", "-m", "Release v1.1.9");
  repo.git("switch", "-q", "main");
  repo.write("feature.txt", "more\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "feat: more");
  const head = repo.git("rev-parse", "HEAD");
  repo.git("tag", "-a", "v1.2.0", "-m", "Release v1.2.0", head);
  repo.git("push", "-q", repo.bare, "main", "v1.2.0", "v1.1.9");
  repo.git("fetch", "-q", "origin");
  sshForgeRemote(
    repo,
    kind === "github" ? "git@github.com:o/r.git" : "git@gitlab.com:group/project.git",
  );
  writeFileSync(
    path.join(configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${repo.root.replaceAll("\\", "/")}/**`,
          autonomy,
          vcs: { provider: kind, account: "octo" },
        },
      ],
    }),
  );
  return { repo, head };
};

// GitHub's by-tag endpoint never returns a draft, so the verb lists releases.
const LIST = "GET repos/o/r/releases?per_page=100";
const PATCH = "PATCH repos/o/r/releases/55";
const BY_TAG = "GET repos/o/r/releases/tags/v1.2.0";
const RUNS = "GET repos/o/r/actions/runs?branch=v1.2.0&event=release&per_page=20";

/** As GitHub lists them: a draft's html_url is an untagged-… placeholder until it is published. */
const draft = (tag: string, id = 55) => ({
  id,
  tag_name: tag,
  draft: true,
  prerelease: false,
  html_url: `https://github.com/o/r/releases/tag/untagged-${id}abc`,
});
const PUBLISHED_URL = "https://github.com/o/r/releases/tag/v1.2.0";

/** Replayed gh; each JSON body sent is kept with its call. */
const github = (extra: Record<string, Reply>) => {
  const inputs: Array<{ call: Call; body: Record<string, unknown> }> = [];
  const replay = replayRunner({
    "GET user": fixture("github/user.json"),
    "GET repos/o/r": fixture("github/repo.json"),
    "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
    "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
    "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
    [PATCH]: JSON.stringify({ id: 55, tag_name: "v1.2.0", draft: false, html_url: PUBLISHED_URL }),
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

const rows = (cwd: string, type: string) => {
  const ledger = readLedger(cwd);
  if (!ledger.ok) throw new Error(ledger.error);
  return ledger.value.rows.filter((row) => row.type === type);
};

const writes = (calls: Call[]) =>
  calls.filter((call) => call.method !== "GET" && call.method !== "CLI");

test.skipIf(process.platform === "win32")(
  "Given a draft GitHub release for v1.2.0 whose tag is on the trunk, When workit release publish --draft v1.2.0 runs with the release grant, Then the release is no longer a draft, not marked Latest, and one ledger row records it",
  async () => {
    const { repo, head } = draftRepo({ release: true });
    const forge = github({ [LIST]: JSON.stringify([draft("v1.3.0", 60), draft("v1.2.0")]) });
    const done = await run(["release", "publish", "--draft", "v1.2.0", "--json"], repo.cwd);
    expect(done.code, done.stdout + done.stderr).toBe(0);
    expect(forge.inputs).toEqual([
      {
        call: expect.objectContaining({ method: "PATCH", endpoint: "repos/o/r/releases/55" }),
        body: { draft: false, make_latest: "false" },
      },
    ]);
    expect(done.json().data).toMatchObject({
      tag: "v1.2.0",
      sha: head,
      url: PUBLISHED_URL,
      latest: false,
      next: "workit verify-delivery release --tag v1.2.0 --published",
    });
    expect(rows(repo.cwd, "release.draft_published")).toEqual([
      expect.objectContaining({ tag: "v1.2.0", version: "1.2.0", sha: head, url: PUBLISHED_URL }),
    ]);
    expect(rows(repo.cwd, "released")).toEqual([
      expect.objectContaining({ tag: "v1.2.0", version: "1.2.0", head, kind: "release" }),
    ]);
  },
);

test.skipIf(process.platform === "win32")(
  "Given --latest, When the draft is published, Then GitHub is asked to mark it Latest",
  async () => {
    const { repo } = draftRepo({ release: true });
    const forge = github({ [LIST]: JSON.stringify([draft("v1.2.0")]) });
    const done = await run(
      ["release", "publish", "--draft", "v1.2.0", "--latest", "--json"],
      repo.cwd,
    );
    expect(done.code, done.stdout + done.stderr).toBe(0);
    expect(forge.inputs.map((input) => input.body)).toEqual([
      { draft: false, make_latest: "true" },
    ]);
  },
);

for (const { name, list, reason } of [
  {
    name: "a release already published",
    list: [{ ...draft("v1.2.0"), draft: false, html_url: PUBLISHED_URL }],
    reason: "not_a_draft",
  },
  { name: "no release", list: [draft("v1.3.0", 60)], reason: "no_draft_release" },
])
  test.skipIf(process.platform === "win32")(
    `Given ${name} for v1.2.0, When release publish --draft v1.2.0 runs, Then it refuses naming why and writes nothing`,
    async () => {
      const { repo } = draftRepo({ release: true });
      const forge = github({ [LIST]: JSON.stringify(list) });
      const done = await run(["release", "publish", "--draft", "v1.2.0", "--json"], repo.cwd);
      expect(done.code).not.toBe(0);
      const out = done.json();
      expect(out.error).toContain(reason);
      expect(out.error).toContain("v1.2.0");
      expect(writes(forge.calls)).toEqual([]);
      expect(rows(repo.cwd, "release.draft_published")).toEqual([]);
    },
  );

test.skipIf(process.platform === "win32")(
  "Given a draft whose tag is off the trunk, When release publish --draft runs, Then it refuses naming the trunk and writes nothing",
  async () => {
    const { repo } = draftRepo({ release: true });
    const forge = github({ [LIST]: JSON.stringify([draft("v1.1.9")]) });
    const done = await run(["release", "publish", "--draft", "v1.1.9", "--json"], repo.cwd);
    expect(done.code).not.toBe(0);
    expect(done.json().error).toContain("not_on_trunk");
    expect(done.json().error).toContain("origin/main");
    expect(writes(forge.calls)).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "Given a draft for a tag origin does not have, When release publish --draft runs, Then it refuses naming the missing tag",
  async () => {
    const { repo } = draftRepo({ release: true });
    const forge = github({ [LIST]: JSON.stringify([draft("v1.2.1")]) });
    const done = await run(["release", "publish", "--draft", "v1.2.1", "--json"], repo.cwd);
    expect(done.code).not.toBe(0);
    expect(done.json().error).toContain("not_tagged");
    expect(writes(forge.calls)).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "Given no release grant, When release publish --draft runs, Then it is blocked before any forge call",
  async () => {
    const { repo } = draftRepo({ release: false });
    const forge = github({});
    const done = await run(["release", "publish", "--draft", "v1.2.0", "--json"], repo.cwd);
    expect(done.code).not.toBe(0);
    expect(done.json().code).toBe("blocked");
    expect(forge.calls).toEqual([]);
  },
);

/** The release-event runs GitHub reports, one reply per poll (the last repeats). */
const polled = (...replies: unknown[]): Reply => {
  let at = 0;
  return () => JSON.stringify(replies[Math.min(at++, replies.length - 1)]);
};
const releaseRun = (status: string, conclusion: string | null) => ({
  workflow_runs: [
    {
      id: 41,
      name: "publish",
      head_branch: "v1.2.0",
      event: "release",
      status,
      conclusion,
      html_url: "https://github.com/o/r/actions/runs/41",
    },
  ],
});

test.skipIf(process.platform === "win32")(
  "Given --wait and a workflow on release: published, When the draft is published, Then it waits for that run and exits 0 once it passed",
  async () => {
    const { repo } = draftRepo({ release: true });
    const forge = github({
      [LIST]: JSON.stringify([draft("v1.2.0")]),
      [RUNS]: polled(
        { workflow_runs: [] },
        releaseRun("in_progress", null),
        releaseRun("completed", "success"),
      ),
      [BY_TAG]: JSON.stringify({ id: 55, tag_name: "v1.2.0", html_url: PUBLISHED_URL }),
    });
    const done = await run(
      ["release", "publish", "--draft", "v1.2.0", "--wait", "--json"],
      repo.cwd,
    );
    expect(done.code, done.stdout + done.stderr).toBe(0);
    expect(forge.calls.filter((call) => `GET ${call.endpoint}` === RUNS)).toHaveLength(3);
    expect(done.json().data.runs).toEqual([
      expect.objectContaining({ id: 41, name: "publish", state: "passing" }),
    ]);
    expect(rows(repo.cwd, "release.draft_published")).toHaveLength(1);
  },
);

test.skipIf(process.platform === "win32")(
  "Given --wait and a release: published run that fails, When the draft is published, Then it exits non-zero and the unblock names workit ci rerun --run <id> --reason flake",
  async () => {
    const { repo } = draftRepo({ release: true });
    github({
      [LIST]: JSON.stringify([draft("v1.2.0")]),
      [RUNS]: polled(releaseRun("completed", "failure")),
      [BY_TAG]: JSON.stringify({ id: 55, tag_name: "v1.2.0", html_url: PUBLISHED_URL }),
    });
    const done = await run(
      ["release", "publish", "--draft", "v1.2.0", "--wait", "--json"],
      repo.cwd,
    );
    expect(done.code).not.toBe(0);
    const out = done.json();
    expect(out.error).toContain("release_workflow_failed");
    expect(out.unblock).toContain("workit ci rerun --run 41 --reason flake");
    // The publish itself happened and is recorded.
    expect(rows(repo.cwd, "release.draft_published")).toHaveLength(1);
  },
);

test.skipIf(process.platform === "win32")(
  "Given --wait and no run on the release event within the grace, When the draft is published, Then it fails pending saying no workflow ran",
  async () => {
    const { repo } = draftRepo({ release: true });
    let now = 0;
    github({
      [LIST]: JSON.stringify([draft("v1.2.0")]),
      [RUNS]: JSON.stringify({ workflow_runs: [] }),
      [BY_TAG]: JSON.stringify({ id: 55, tag_name: "v1.2.0", html_url: PUBLISHED_URL }),
    });
    Object.assign(forgeDeps, {
      now: () => now,
      sleep: async (ms: number) => void (now += ms),
    });
    const done = await run(
      ["release", "publish", "--draft", "v1.2.0", "--wait", "--json"],
      repo.cwd,
    );
    expect(done.code).not.toBe(0);
    expect(done.json().code).toBe("pending");
    expect(done.json().error).toContain("no workflow run on the release event");
    expect(now).toBeLessThan(30 * 60_000);
  },
);

test.skipIf(process.platform === "win32")(
  "Given a GitLab repository, When release publish --draft runs, Then it refuses: GitLab has no draft releases",
  async () => {
    const { repo } = draftRepo({ release: true }, "gitlab");
    const replay = replayRunner({
      "GET user": fixture("gitlab/user.json"),
      "GET projects/group%2Fproject": fixture("gitlab/project.json"),
      "GET projects/group%2Fproject/releases/v1.2.0": () => replyError("glab: 404 Not Found"),
    });
    Object.assign(forgeDeps, { runner: replay, sleep: async () => {}, now: () => 0 });
    const done = await run(["release", "publish", "--draft", "v1.2.0", "--json"], repo.cwd);
    expect(done.code).not.toBe(0);
    expect(done.json().error).toContain("GitLab has no draft releases");
    expect(writes(replay.calls)).toEqual([]);
  },
);

// `workit verify-delivery release --tag <t> --published` (#1011): the forge's
// by-tag read, which never returns a draft, confirms the publish.
const VERIFY = ["verify-delivery", "release", "--tag", "v1.2.0", "--published", "--json"];
const forgeRelease = (out: { data: { observations: Array<{ kind: string }> } }) =>
  out.data.observations.find((entry) => entry.kind === "forge_release");

test.skipIf(process.platform === "win32")(
  "Given the release v1.2.0 is published, When verify-delivery release --tag v1.2.0 --published runs, Then the forge_release observation holds and it exits 0",
  async () => {
    const { repo, head } = draftRepo({ release: true });
    github({
      [BY_TAG]: JSON.stringify({
        id: 55,
        tag_name: "v1.2.0",
        draft: false,
        html_url: PUBLISHED_URL,
      }),
    });
    const done = await run(VERIFY, repo.cwd);
    expect(done.code, done.stdout + done.stderr).toBe(0);
    expect(forgeRelease(done.json())).toMatchObject({ ok: true, observed: PUBLISHED_URL });
    // CI made this release: the first look records it, a second one does not.
    await run(VERIFY, repo.cwd);
    expect(rows(repo.cwd, "released")).toEqual([
      expect.objectContaining({ tag: "v1.2.0", version: "1.2.0", head, kind: "release" }),
    ]);
  },
);

test.skipIf(process.platform === "win32")(
  "Given v1.2.0 is still a draft (the by-tag read 404s), When verify-delivery --published runs, Then it exits 1 noting that a draft does not count",
  async () => {
    const { repo } = draftRepo({ release: true });
    github({ [BY_TAG]: () => replyError("gh: Not Found (HTTP 404)") });
    const done = await run(VERIFY, repo.cwd);
    expect(done.code).toBe(1);
    const out = done.json();
    expect(forgeRelease(out)).toMatchObject({
      ok: false,
      note: "no published release v1.2.0 (a draft does not count)",
    });
    expect(out.error).toContain("a draft does not count");
    expect(rows(repo.cwd, "released")).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "Given the forge fails the release read, When verify-delivery --published runs, Then it answers unavailable, not a failed observation",
  async () => {
    const { repo } = draftRepo({ release: true });
    github({ [BY_TAG]: () => replyError("gh: HTTP 502: Bad Gateway") });
    const done = await run(VERIFY, repo.cwd);
    expect(done.code).not.toBe(0);
    expect(done.json().code).toBe("unavailable");
  },
);

test.skipIf(process.platform === "win32")(
  "Given --published without --tag, When verify-delivery release runs, Then it is invalid_input before any forge call",
  async () => {
    const { repo } = draftRepo({ release: true });
    const forge = github({});
    const done = await run(["verify-delivery", "release", "--published", "--json"], repo.cwd);
    expect(done.json().code).toBe("invalid_input");
    expect(done.json().error).toContain("--tag");
    expect(forge.calls).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "Given no --published, When verify-delivery release --tag runs, Then it observes only the tag and calls no forge",
  async () => {
    const { repo } = draftRepo({ release: true });
    const forge = github({});
    const done = await run(["verify-delivery", "release", "--tag", "v1.2.0", "--json"], repo.cwd);
    expect(done.code, done.stdout + done.stderr).toBe(0);
    expect(forgeRelease(done.json())).toBeUndefined();
    expect(forge.calls).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "Given --latest without --draft, When release publish runs, Then usage names --draft",
  async () => {
    const { repo } = draftRepo({ release: true });
    const forge = github({});
    const done = await run(["release", "publish", "--latest", "--json"], repo.cwd);
    expect(forge.calls).toEqual([]);
    expect(done.code).not.toBe(0);
    expect(done.json().error).toContain("--draft");
  },
);
