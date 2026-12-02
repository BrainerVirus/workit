// #1030: `workit release tag` waits for approved release notes under
// releaseNotes review, as `workit git push --release` and `release finish`
// do: the tag string decides (a review track's namespace holds it whatever
// line it resolves to), and nothing is tagged here or on the remote until the
// user approved the current draft. auto and off tag as before. A real
// checkout whose origin is a local bare repository (no forge, so no CI read).
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { runRelease } from "@/packages/workit-cli/src/verbs/release";
import { makeRemoteRepo, withHome, type RemoteRepo } from "@/test/shared/helpers/git-remote";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

setDefaultTimeout(60_000);

let configDir = "";
let configHome: ConfigHome;
beforeAll(() => {
  configHome = useConfigHome("wk-release-tag-notes-config-");
  configDir = configHome.configDir;
});
afterAll(() => configHome.restore());

const repos: RemoteRepo[] = [];
afterEach(() => {
  for (const name of ["workspaces.json", "config.json"])
    rmSync(path.join(configDir, name), { force: true });
  for (const repo of repos.splice(0)) repo.cleanup();
});

const AGENT_VARS = new Set([
  "CLAUDECODE",
  "OPENCODE",
  "CURSOR_AGENT",
  "PI_CODING_AGENT",
  "AI_AGENT",
  "AGENT",
]);

const run = async (argv: string[], cwd: string) => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd,
    env: { ...process.env, CLAUDECODE: "1", WORKIT_SESSION_ID: "author-1" },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await withHome(configHome.home, () => main(argv, io));
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

/** The user approves the draft at their own terminal. */
const approve = (cwd: string, version: string) =>
  withHome(configHome.home, () =>
    runRelease(
      ["notes", "approve", version],
      {
        json: true,
        cwd,
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(
              ([name]) => !AGENT_VARS.has(name) && !name.startsWith("CODEX_"),
            ),
          ),
          WORKIT_SESSION_ID: "user-1",
        },
        stdout: () => {},
        stderr: () => {},
      },
      { interactive: () => true, ask: async () => version },
    ),
  );

/** github-flow, origin a local bare repository, main pushed with the 1.2.3 changelog section. */
const tagRepo = (entry: Record<string, unknown>) => {
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const repo = makeRemoteRepo();
  repos.push(repo);
  repo.write(
    "CHANGELOG.md",
    "# Changelog\n\n## [Unreleased]\n\n## [1.2.3] - 2026-11-18\n\n### Added\n\n- the widget\n",
  );
  repo.git("add", "-A");
  repo.git("commit", "-qm", "chore(release): 1.2.3");
  repo.git("push", "-q", "origin", "main");
  writeFileSync(
    path.join(configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${repo.root.replaceAll("\\", "/")}/**`,
          autonomy: { push: true, release: true },
          vcs: { provider: "github", account: "octo" },
          ...entry,
        },
      ],
    }),
  );
  return repo;
};

const draftPath = (repo: RemoteRepo) =>
  path.join(
    repo.git("rev-parse", "--path-format=absolute", "--git-common-dir"),
    "workit",
    "release-notes",
    "1.2.3.md",
  );

const tagged = (repo: RemoteRepo, tag: string) => ({
  local: repo.git("tag", "-l", tag) === tag,
  remote: repo.git("ls-remote", repo.bare, `refs/tags/${tag}`) !== "",
});

const NUN = { productionBranch: "main", integrationBranch: "main", tagNamespace: "nun/" };

test.skipIf(process.platform === "win32")(
  "Given workspace releaseNotes review and no approved draft, When release tag v1.2.3 runs (and --dry-run), Then it is refused release_notes_unapproved with the draft-then-approve unblock and nothing is tagged here or on the remote; after the user approves, it tags and pushes",
  async () => {
    const repo = tagRepo({ releaseNotes: "review" });
    for (const argv of [
      ["release", "tag", "v1.2.3", "--dry-run", "--json"],
      ["release", "tag", "v1.2.3", "--json"],
    ]) {
      const refused = await run(argv, repo.cwd);
      expect(refused.code, refused.stdout + refused.stderr).toBe(3);
      expect(refused.json().error).toContain("release_notes_unapproved");
      expect(refused.json().error).toContain("nothing was tagged or pushed");
      expect(refused.json().unblock).toStartWith("workit release notes draft 1.2.3");
      expect(refused.json().unblock).toContain("workit release notes approve 1.2.3");
      expect(refused.json().data.reason).toBe("release_notes_unapproved");
      expect(tagged(repo, "v1.2.3")).toEqual({ local: false, remote: false });
    }
    expect((await run(["release", "notes", "draft", "1.2.3"], repo.cwd)).code).toBe(0);
    // A draft the user has not approved: the plain approve call is the unblock.
    const unapproved = await run(["release", "tag", "v1.2.3", "--json"], repo.cwd);
    expect(unapproved.code, unapproved.stdout).toBe(3);
    expect(unapproved.json().error).toContain("is not approved");
    expect(unapproved.json().unblock).toStartWith("workit release notes approve 1.2.3");
    expect(unapproved.json().unblock).toContain("the host asks them on this call");
    expect(tagged(repo, "v1.2.3")).toEqual({ local: false, remote: false });

    expect(await approve(repo.cwd, "1.2.3")).toBe(0);
    const dry = await run(["release", "tag", "v1.2.3", "--dry-run", "--json"], repo.cwd);
    expect(dry.code, dry.stdout).toBe(0);
    expect(dry.json().data.releaseNotes).toBe("review");
    expect(dry.json().data.steps[0]).toContain("the user approved the current draft");
    const done = await run(["release", "tag", "v1.2.3", "--json"], repo.cwd);
    expect(done.code, done.stdout + done.stderr).toBe(0);
    expect(tagged(repo, "v1.2.3")).toEqual({ local: true, remote: true });

    // A draft edited after the approval: the next tag waits again.
    writeFileSync(
      draftPath(repo),
      `## Highlights\n\n- edited\n\n${readFileSync(draftPath(repo), "utf8")}`,
    );
    repo.git("push", "-q", "origin", ":refs/tags/v1.2.3");
    repo.git("tag", "-d", "v1.2.3");
    const edited = await run(["release", "tag", "v1.2.3", "--json"], repo.cwd);
    expect(edited.code, edited.stdout).toBe(3);
    expect(edited.json().error).toContain("changed after the user approved it");
    expect(tagged(repo, "v1.2.3")).toEqual({ local: false, remote: false });
  },
);

test.skipIf(process.platform === "win32")(
  "Given a review track nun/ and gitflow.prefix.versiontag nun/v, When release tag nun/v1.2.3 runs on the workspace line, Then the tag string holds it at review and nothing is tagged",
  async () => {
    const repo = tagRepo({ releaseTracks: { nun: { ...NUN, releaseNotes: "review" } } });
    repo.git("config", "gitflow.prefix.versiontag", "nun/v");
    const refused = await run(["release", "tag", "nun/v1.2.3", "--json"], repo.cwd);
    expect(refused.code, refused.stdout + refused.stderr).toBe(3);
    expect(refused.json().error).toContain("release_notes_unapproved");
    expect(tagged(repo, "nun/v1.2.3")).toEqual({ local: false, remote: false });
  },
);

test.skipIf(process.platform === "win32")(
  "Given a review track with no tag namespace, When release tag v1.2.3 runs on an auto workspace line it ties, Then the stricter review holds it",
  async () => {
    const repo = tagRepo({
      releaseNotes: "auto",
      releaseTracks: {
        lts: { productionBranch: "main", integrationBranch: "main", releaseNotes: "review" },
      },
    });
    const refused = await run(["release", "tag", "v1.2.3", "--json"], repo.cwd);
    expect(refused.code, refused.stdout + refused.stderr).toBe(3);
    expect(refused.json().error).toContain("release_notes_unapproved");
    expect(tagged(repo, "v1.2.3")).toEqual({ local: false, remote: false });
  },
);

test.skipIf(process.platform === "win32")(
  "Given releaseNotes auto or off (a review track nun/ elsewhere), When release tag v1.2.3 runs, Then it tags and pushes as before with no draft",
  async () => {
    for (const mode of ["auto", "off"]) {
      const repo = tagRepo({
        releaseNotes: mode,
        releaseTracks: { nun: { ...NUN, releaseNotes: "review" } },
      });
      const dry = await run(["release", "tag", "v1.2.3", "--dry-run", "--json"], repo.cwd);
      expect(dry.code, dry.stdout).toBe(0);
      expect(dry.json().data.releaseNotes).toBe(mode);
      expect(dry.json().data.steps[0]).toStartWith("tag v1.2.3 (annotated)");
      const done = await run(["release", "tag", "v1.2.3", "--json"], repo.cwd);
      expect(done.code, done.stdout + done.stderr).toBe(0);
      expect(tagged(repo, "v1.2.3")).toEqual({ local: true, remote: true });
    }
  },
);
