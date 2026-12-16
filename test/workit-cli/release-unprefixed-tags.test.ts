import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { makeRemoteRepo, type RemoteRepo } from "@/test/shared/helpers/git-remote";

// #1174: a git-flow repository whose release tags are bare versions (1.14.4,
// 2.0.0) and that configures no releaseTagPrefix: the prefix is detected from
// its tags, so the release flow takes 2.1.0 and its refusals name <version>,
// never v<version>.

setDefaultTimeout(60_000);

let configDir = "";
let configHome: ConfigHome;
beforeAll(() => {
  configHome = useConfigHome("wk-unprefixed-config-");
  configDir = configHome.configDir;
});
afterAll(() => configHome.restore());

const repos: RemoteRepo[] = [];
afterEach(() => {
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
  const code = await main(argv, io);
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

/** git-flow, main tagged 1.14.4 and 2.0.0, develop ahead; the release grant on. */
const bareRepo = (): RemoteRepo => {
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "gitflow" } }),
  );
  const repo = makeRemoteRepo();
  repos.push(repo);
  repo.git("tag", "-a", "1.14.4", "-m", "1.14.4");
  repo.write("two.txt", "2\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "chore: 2.0.0");
  repo.git("tag", "-a", "2.0.0", "-m", "2.0.0");
  repo.git("push", "-q", "origin", "main", "1.14.4", "2.0.0");
  repo.git("switch", "-q", "-c", "develop");
  repo.write("develop.txt", "develop\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "chore: develop");
  repo.git("push", "-q", "origin", "develop");
  repo.git("switch", "-q", "main");
  writeFileSync(
    path.join(configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${repo.root.replaceAll("\\", "/")}/**`,
          autonomy: { release: true },
        },
      ],
    }),
  );
  return repo;
};

test("Given tags 1.14.4 and 2.0.0 and no releaseTagPrefix, When git push --release main --release 2.1.0 runs, Then it lands; a refusal names <version> without a v", async () => {
  const repo = bareRepo();
  repo.git("merge", "-q", "--no-ff", "-m", "chore: release 2.1.0", "develop");
  repo.git("tag", "-a", "2.1.0", "-m", "2.1.0");
  const head = repo.git("rev-parse", "HEAD");
  const pushed = await run(
    ["git", "push", "--release", "main", "--release", "2.1.0", "--json"],
    repo.cwd,
  );
  expect(pushed.code, pushed.stdout + pushed.stderr).toBe(0);
  expect(pushed.json().data.refs).toMatchObject([
    { kind: "branch", name: "main", sha: head, pushed: true },
    { kind: "tag", name: "2.1.0", ref: "refs/tags/2.1.0", sha: head, pushed: true },
  ]);
  expect(repo.git("ls-remote", "origin", "refs/tags/2.1.0")).not.toBe("");
  // A non-release tag is refused with the repo's own shape.
  repo.git("tag", "build-7");
  const refused = await run(["git", "push", "--release", "build-7", "--json"], repo.cwd);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain("is not a release tag (<version>)");
  expect(refused.json().unblock).toContain("workit git push --release <version>");
  expect(`${refused.json().error} ${refused.json().unblock}`).not.toContain("v<version>");
});

test("Given tags 1.14.4 and 2.0.0, When release start 2.0.0 runs, Then tag_exists names the bare tag", async () => {
  const repo = bareRepo();
  const started = await run(["release", "start", "2.0.0", "--json"], repo.cwd);
  expect(started.code, started.stdout).toBe(3);
  expect(started.json().error).toBe("tag_exists: 2.0.0 already exists");
});
