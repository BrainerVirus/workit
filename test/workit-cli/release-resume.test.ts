import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { grantsHome } from "@/packages/workit-core/src/autonomy";
import { branchHold, readLedger } from "@/packages/workit-core/src/ledger";
import { fixture, replayRunner, replyError, type Reply } from "@/test/shared/helpers/forge-replay";
import {
  makeRemoteRepo,
  sshForgeRemote,
  withHome,
  type RemoteRepo,
} from "@/test/shared/helpers/git-remote";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

// A release verb that stopped anywhere finishes when it is run again: a push
// refused because a base moved, a process killed between two steps (a real
// child, killed by a git hook as the ref it names is written) and a forge
// write whose answer never came. Real checkouts on a local bare remote.

setDefaultTimeout(120_000);

const ROOT = path.resolve(import.meta.dir, "../..");
const posix = test.skipIf(process.platform === "win32");

let configDir = "";
let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-release-resume-");
  configDir = configHome.configDir;
});
afterAll(() => configHome.restore());

const repos: RemoteRepo[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  for (const name of ["workspaces.json", "config.json"])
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
  const code = await withHome(configHome.home, () => main([...argv, "--json"], io));
  return { code, text: stdout + stderr, json: () => JSON.parse(stdout) };
};

const setup = (preset: "gitflow" | "github-flow", entry: Record<string, unknown> = {}) => {
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ branchPolicy: { preset } }));
  const repo = makeRemoteRepo();
  repos.push(repo);
  writeFileSync(
    path.join(configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${repo.root.replaceAll("\\", "/")}/**`,
          autonomy: { release: true },
          ...entry,
        },
      ],
    }),
  );
  return repo;
};

const commit = (repo: RemoteRepo, file: string, text: string) => {
  repo.write(file, text);
  repo.git("add", "-A");
  repo.git("commit", "-qm", `chore: ${file}`);
  return repo.git("rev-parse", "HEAD");
};

/** git-flow: main plus a develop one commit ahead, both on origin. */
const flowRepo = (entry: Record<string, unknown> = {}) => {
  const repo = setup("gitflow", entry);
  repo.git("switch", "-q", "-c", "develop");
  commit(repo, "develop.txt", "develop\n");
  repo.git("push", "-q", "origin", "develop");
  return repo;
};

/** git-flow with release/1.0.0 started and bumped. */
const releaseRepo = async (entry: Record<string, unknown> = {}) => {
  const repo = flowRepo(entry);
  const started = await run(["release", "start", "1.0.0"], repo.cwd);
  expect(started.code, started.text).toBe(0);
  commit(repo, "CHANGELOG.md", "# Changelog\n\n## [1.0.0] - 2026-10-14\n\n- the widget\n");
  return repo;
};

const rows = (cwd: string, type: string) => {
  const ledger = readLedger(cwd);
  if (!ledger.ok) throw new Error(ledger.error);
  return ledger.value.rows.filter((row) => row.type === type);
};

const remoteTag = (repo: RemoteRepo, tag: string) =>
  repo.git("ls-remote", repo.bare, `refs/tags/${tag}^{}`).split("\t")[0] || null;

const has = (repo: RemoteRepo, ancestor: string, tip: string) =>
  repo.git("rev-list", "-n", "1", ancestor, `^${tip}`) === "";

/** A push that never reaches the remote, with `then` done elsewhere before the rerun. */
const refusedOnce = (repo: RemoteRepo, moved: () => void) => {
  // The pre-push hook runs after the verb's own checks: the base moves right there.
  const hook = path.join(repo.root, "hooks", "pre-push");
  writeFileSync(hook, "#!/bin/sh\necho 'the remote moved' >&2\nexit 1\n", { mode: 0o755 });
  return () => {
    rmSync(hook);
    moved();
  };
};

// ---------------------------------------------------------------------------
// a base that moved before the finish push

const moves: Array<[string, string[]]> = [
  ["develop", ["develop"]],
  ["main", ["main"]],
  ["both", ["develop", "main"]],
];
for (const [name, branches] of moves)
  posix(
    `Given a finish whose push was refused and ${name} moved on origin, When finish runs again, Then it merges the new commits in and finishes on a tag that holds production`,
    async () => {
      const repo = await releaseRepo();
      const elsewhere: Record<string, string> = {};
      const move = refusedOnce(repo, () => {
        for (const branch of branches)
          elsewhere[branch] = repo.pushFromElsewhere(branch, `${branch}-elsewhere.txt`);
      });
      const first = await run(["release", "finish"], repo.cwd);
      expect(first.code).not.toBe(0);
      expect(first.json().data).toMatchObject({ step: "push" });
      move();
      // Dry run: the plan says what it will merge and moves nothing.
      const before = repo.git("rev-parse", "main", "develop", "v1.0.0");
      const dry = await run(["release", "finish", "1.0.0", "--dry-run"], repo.cwd);
      expect(dry.code, dry.text).toBe(0);
      for (const branch of branches)
        expect(dry.json().data.steps).toContainEqual({
          step: `merge origin/${branch} into ${branch} (it moved on the remote)`,
          done: false,
        });
      expect(repo.git("rev-parse", "main", "develop", "v1.0.0")).toBe(before);

      const second = await run(["release", "finish", "1.0.0"], repo.cwd);
      expect(second.code, second.text).toBe(0);
      for (const [branch, sha] of Object.entries(elsewhere))
        expect(has(repo, sha, `refs/heads/${branch}`), branch).toBe(true);
      expect(repo.remoteTip("main")).toBe(repo.git("rev-parse", "main"));
      expect(repo.remoteTip("develop")).toBe(repo.git("rev-parse", "develop"));
      const tag = repo.git("rev-parse", "v1.0.0^{commit}");
      expect(remoteTag(repo, "v1.0.0")).toBe(tag);
      // What ships is production: never a tag without a commit production already had.
      expect(tag).toBe(repo.git("rev-parse", "main"));
      expect(has(repo, tag, "develop")).toBe(true);
      expect(rows(repo.cwd, "release.finished")).toHaveLength(1);
    },
  );

posix(
  "Given origin/develop that moves between the finish's read and its push, When the push is refused, Then the unblock is a command that finishes the release",
  async () => {
    const repo = await releaseRepo();
    // As the tag is written, somebody else's push lands on develop.
    const other = path.join(repo.root, "elsewhere.sh");
    repo.git("clone", "-q", repo.bare, path.join(repo.root, "racer"));
    writeFileSync(
      other,
      `#!/bin/sh\nset -e\n[ "$1" = committed ] || exit 0\ngrep -q refs/tags/v1.0.0 || exit 0\nrm -f "$0"\nunset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE\nR='${repo.root}/racer'\ngit -C "$R" switch -q develop\ngit -C "$R" -c user.name=t -c user.email=t@t -c core.hooksPath=/dev/null commit -q --allow-empty -m 'chore: raced'\ngit -C "$R" -c core.hooksPath=/dev/null push -q origin develop\n`,
      { mode: 0o755 },
    );
    repo.git("config", "core.hooksPath", path.join(repo.root, "race-hooks"));
    mkdirSync(path.join(repo.root, "race-hooks"));
    writeFileSync(
      path.join(repo.root, "race-hooks", "reference-transaction"),
      `#!/bin/sh\n[ -x '${other}' ] || exit 0\nexec '${other}' "$@"\n`,
      { mode: 0o755 },
    );
    const first = await run(["release", "finish"], repo.cwd);
    expect(first.code).not.toBe(0);
    expect(first.json().error).toContain("non_fast_forward: origin/develop");
    expect(first.json().unblock).toStartWith("workit release finish 1.0.0");
    const second = await run(["release", "finish", "1.0.0"], repo.cwd);
    expect(second.code, second.text).toBe(0);
    expect(repo.remoteTip("develop")).toBe(repo.git("rev-parse", "develop"));
  },
);

posix(
  "Given a stopped finish and a commit of the user's own on a diverged develop, When finish runs, Then it is refused, and the printed command makes the next finish work",
  async () => {
    const repo = await releaseRepo();
    const move = refusedOnce(repo, () => void repo.pushFromElsewhere("develop"));
    await run(["release", "finish"], repo.cwd);
    move();
    repo.git("switch", "-q", "develop");
    commit(repo, "own.txt", "own\n");
    const refused = await run(["release", "finish", "1.0.0"], repo.cwd);
    expect(refused.code).toBe(3);
    expect(refused.json().error).toContain("branch_behind: local develop");
    const unblock = String(refused.json().unblock);
    expect(unblock).not.toContain("--ff-only");
    expect(unblock).toContain("git switch develop && git reset --keep origin/develop");
    repo.git("switch", "-q", "develop");
    repo.git("reset", "--keep", "origin/develop");
    const done = await run(["release", "finish", "1.0.0"], repo.cwd);
    expect(done.code, done.text).toBe(0);
    expect(has(repo, "v1.0.0", "develop")).toBe(true);
  },
);

posix(
  "Given main reset to origin after a refused finish push, When finish runs again, Then its own unpublished tag is made again on the new merge; a tag somebody else made is still refused",
  async () => {
    const repo = await releaseRepo();
    const move = refusedOnce(repo, () => void repo.pushFromElsewhere("main"));
    await run(["release", "finish"], repo.cwd);
    move();
    repo.git("fetch", "-q", "origin");
    repo.git("switch", "-q", "main");
    repo.git("reset", "--keep", "origin/main");
    const mine = repo.git("rev-parse", "v1.0.0");
    repo.git("tag", "-f", "v1.0.0", "origin/main");
    const foreign = await run(["release", "finish", "1.0.0"], repo.cwd);
    expect(foreign.code).toBe(3);
    expect(foreign.json().error).toContain("tag_exists: v1.0.0");
    repo.git("update-ref", "refs/tags/v1.0.0", mine);
    const done = await run(["release", "finish", "1.0.0"], repo.cwd);
    expect(done.code, done.text).toBe(0);
    expect(remoteTag(repo, "v1.0.0")).toBe(repo.git("rev-parse", "main"));
    expect(repo.remoteTip("main")).toBe(repo.git("rev-parse", "main"));
  },
);

// ---------------------------------------------------------------------------
// a kill between two steps

/**
 * Run the verb in a real process and SIGKILL it as `ref` is written, in the
 * checkout or on the remote. Resolves once every git it started has ended.
 */
const killedAt = async (
  argv: string[],
  repo: RemoteRepo,
  ref: string,
  where: "local" | "remote" = "local",
) => {
  const hooks = path.join(repo.root, where === "local" ? "hooks" : "remote-hooks");
  mkdirSync(hooks, { recursive: true });
  if (where === "remote") repo.git("--git-dir", repo.bare, "config", "core.hooksPath", hooks);
  const pidFile = path.join(repo.root, "victim.pid");
  const hit = path.join(repo.root, "killed");
  rmSync(hit, { force: true });
  const hook = path.join(hooks, "reference-transaction");
  writeFileSync(
    hook,
    `#!/bin/sh\n[ "$1" = committed ] || exit 0\nwhile read -r old new ref; do\n  if [ "$ref" = '${ref}' ]; then\n    : > '${hit}'\n    kill -9 "$(cat '${pidFile}')"\n    exit 0\n  fi\ndone\n`,
    { mode: 0o755 },
  );
  grantsHome.resolve(); // seals the config the child reads
  const script = `
    const { writeFileSync } = await import("node:fs");
    const { grantsHome } = await import(${JSON.stringify(path.join(ROOT, "packages/workit-core/src/autonomy.ts"))});
    grantsHome.resolve = () => ${JSON.stringify(configHome.home)};
    const { main } = await import(${JSON.stringify(path.join(ROOT, "packages/workit-cli/src/main.ts"))});
    writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    process.exit(await main(${JSON.stringify([...argv, "--json"])}, { cwd: ${JSON.stringify(repo.cwd)} }));
  `;
  const child = spawn(process.execPath, ["-e", script], {
    cwd: ROOT,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME: configHome.home, WORKIT_SESSION_ID: "author-1" },
  });
  let out = "";
  child.stdout.on("data", (chunk) => void (out += chunk));
  child.stderr.on("data", (chunk) => void (out += chunk));
  const signal = await new Promise((resolve) => child.on("exit", (_code, by) => resolve(by)));
  const group = -(child.pid as number);
  for (let alive = true; alive;) {
    try {
      process.kill(group, 0);
      await Bun.sleep(20);
    } catch {
      alive = false;
    }
  }
  rmSync(hook);
  expect(signal, out).toBe("SIGKILL");
  expect(existsSync(hit)).toBe(true);
};

const FINISH_KILLS: Array<[string, "local" | "remote"]> = [
  ["refs/heads/main", "local"],
  ["refs/tags/v1.0.0", "local"],
  ["refs/heads/develop", "local"],
  ["refs/heads/release/1.0.0", "local"],
  ["refs/tags/v1.0.0", "remote"],
];
for (const [ref, where] of FINISH_KILLS)
  posix(
    `Given a finish killed as ${ref} was written (${where}), When finish runs again, Then it completes without repeating a merge or the tag`,
    async () => {
      const repo = await releaseRepo();
      await killedAt(["release", "finish"], repo, ref, where);
      const again = await run(["release", "finish", "1.0.0"], repo.cwd);
      expect(again.code, again.text).toBe(0);
      expect(repo.git("rev-list", "--count", "--merges", "main")).toBe("1");
      expect(remoteTag(repo, "v1.0.0")).toBe(repo.git("rev-parse", "main"));
      expect(repo.remoteTip("develop")).toBe(repo.git("rev-parse", "develop"));
      expect(repo.git("branch", "--list", "release/*")).toBe("");
    },
  );

posix(
  "Given a release branch no start recorded and a finish killed as it deleted it, When finish runs again, Then it completes",
  async () => {
    const repo = flowRepo();
    repo.git("switch", "-q", "-c", "release/1.0.0");
    commit(repo, "VERSION", "1.0.0\n");
    await killedAt(["release", "finish"], repo, "refs/heads/release/1.0.0");
    const again = await run(["release", "finish", "1.0.0"], repo.cwd);
    expect(again.code, again.text).toBe(0);
    expect(remoteTag(repo, "v1.0.0")).toBe(repo.git("rev-parse", "main"));
  },
);

posix(
  "Given a start killed as the release branch was written, When the same start runs again, Then it goes on: recorded and held; a finished start is still refused",
  async () => {
    const repo = flowRepo();
    await killedAt(["release", "start", "1.0.0"], repo, "refs/heads/release/1.0.0");
    const other = await run(["release", "start", "1.1.0"], repo.cwd);
    expect(other.json().error).toContain("release_exists: release/1.0.0");
    const again = await run(["release", "start", "1.0.0"], repo.cwd);
    expect(again.code, again.text).toBe(0);
    expect(again.json().data).toMatchObject({
      branch: "release/1.0.0",
      base: "develop",
      baseSha: repo.git("rev-parse", "develop"),
    });
    expect(repo.git("branch", "--show-current")).toBe("release/1.0.0");
    expect(rows(repo.cwd, "release.started")).toHaveLength(1);
    const ledger = readLedger(repo.cwd);
    if (!ledger.ok) throw new Error(ledger.error);
    expect(branchHold(ledger.value.rows, "release/1.0.0")).not.toBeNull();
    const third = await run(["release", "start", "1.0.0"], repo.cwd);
    expect(third.json().error).toContain("release_exists: release/1.0.0");
  },
);

posix(
  "Given a publish killed as the remote took the release branch, When publish runs again, Then it records the publish",
  async () => {
    const repo = await releaseRepo();
    await killedAt(["release", "publish"], repo, "refs/heads/release/1.0.0", "remote");
    const again = await run(["release", "publish"], repo.cwd);
    expect(again.code, again.text).toBe(0);
    expect(rows(repo.cwd, "release.published")).toHaveLength(1);
  },
);

for (const where of ["local", "remote"] as const) {
  posix(
    `Given a release tag killed as the tag was written (${where}), When the same call runs again, Then it finishes on the same commit even after the trunk moved; once finished the tag never moves`,
    async () => {
      const repo = setup("github-flow");
      const tagged = commit(repo, "CHANGELOG.md", "# Changelog\n\n## [1.2.3]\n\n- the widget\n");
      repo.git("push", "-q", "origin", "main");
      await killedAt(["release", "tag", "v1.2.3"], repo, "refs/tags/v1.2.3", where);
      repo.pushFromElsewhere("main");
      const again = await run(["release", "tag", "v1.2.3"], repo.cwd);
      expect(again.code, again.text).toBe(0);
      expect(again.json().data.target).toBe(tagged);
      expect(remoteTag(repo, "v1.2.3")).toBe(tagged);
      const third = await run(["release", "tag", "v1.2.3"], repo.cwd);
      expect(third.code).toBe(3);
      expect(third.json().error).toContain("tag_exists: v1.2.3");
    },
  );

  posix(
    `Given a release package killed as its tag was written (${where}), When the same call runs again after the trunk moved, Then it finishes on the same commit`,
    async () => {
      const repo = await releaseRepo({ releasePackages: { "pkg-a": {} } });
      const finished = await run(["release", "finish"], repo.cwd);
      expect(finished.code, finished.text).toBe(0);
      const release = repo.git("rev-parse", "main");
      const argv = ["release", "package", "pkg-a", "0.1.0"];
      await killedAt(argv, repo, "refs/tags/pkg-a@0.1.0", where);
      repo.pushFromElsewhere("main");
      const again = await run(argv, repo.cwd);
      expect(again.code, again.text).toBe(0);
      expect(remoteTag(repo, "pkg-a@0.1.0")).toBe(release);
      const third = await run(argv, repo.cwd);
      expect(third.json().error).toContain("tag_exists: pkg-a@0.1.0");
    },
  );
}

// ---------------------------------------------------------------------------
// a version tag names one commit for ever

/** github-flow with a changelog section for 1.2.3 on the trunk. */
const tagRepo = (entry: Record<string, unknown> = {}) => {
  const repo = setup("github-flow", entry);
  repo.write(".github/workflows/release.yml", "on:\n  push:\n    tags:\n      - 'v*'\n");
  const at = commit(repo, "CHANGELOG.md", "# Changelog\n\n## [1.2.3]\n\n- the widget\n");
  repo.git("push", "-q", "origin", "main");
  return { repo, at };
};

const withdraw = (repo: RemoteRepo, tag: string) =>
  repo.git("--git-dir", repo.bare, "update-ref", "-d", `refs/tags/${tag}`);

posix(
  "Given a stopped release tag, When it is run --at another commit, Then it is refused tag_exists and nothing is pushed",
  async () => {
    const { repo } = tagRepo();
    await killedAt(["release", "tag", "v1.2.3"], repo, "refs/tags/v1.2.3");
    const other = await run(["release", "tag", "v1.2.3", "--at", "main^"], repo.cwd);
    expect(other.json().error).toContain("tag_exists: v1.2.3");
    expect(remoteTag(repo, "v1.2.3")).toBeNull();
  },
);

for (const branch of ["main", null])
  posix(
    `Given a refused finish whose merge ${branch ? "was then pushed alone" : "a stopped run did not record, pushed alone"} and a later commit on production, When finish runs again, Then the tag names the release merge, not what landed after it`,
    async () => {
      const repo = await releaseRepo();
      if (branch) {
        const move = refusedOnce(repo, () => {});
        await run(["release", "finish"], repo.cwd);
        move();
      } else await killedAt(["release", "finish"], repo, "refs/heads/main");
      const merge = repo.git("rev-parse", "main");
      repo.git("push", "-q", "origin", "main");
      const later = repo.pushFromElsewhere("main", "later.txt");
      const again = await run(["release", "finish", "1.0.0"], repo.cwd);
      expect(again.code, again.text).toBe(0);
      expect(remoteTag(repo, "v1.0.0")).toBe(merge);
      expect(has(repo, later, "refs/remotes/origin/main")).toBe(true);
    },
  );

posix(
  "Given a release merge on origin/main that local main lacks, When finish runs again, Then the tag names that merge",
  async () => {
    const repo = await releaseRepo();
    await killedAt(["release", "finish"], repo, "refs/heads/main");
    const merge = repo.git("rev-parse", "main");
    repo.git("push", "-q", "origin", "main");
    repo.pushFromElsewhere("main", "later.txt");
    repo.git("switch", "-q", "main");
    repo.git("reset", "-q", "--hard", "main^");
    const again = await run(["release", "finish", "1.0.0"], repo.cwd);
    expect(again.code, again.text).toBe(0);
    expect(remoteTag(repo, "v1.0.0")).toBe(merge);
  },
);

posix(
  "Given a finish whose tag reached the remote and was deleted there, When finish runs again, Then it is refused tag_withdrawn, names each way on and moves nothing",
  async () => {
    const repo = await releaseRepo();
    await killedAt(["release", "finish"], repo, "refs/tags/v1.0.0", "remote");
    const published = remoteTag(repo, "v1.0.0") as string;
    withdraw(repo, "v1.0.0");
    const later = repo.pushFromElsewhere("main", "later.txt");
    const again = await run(["release", "finish", "1.0.0"], repo.cwd);
    expect(again.code).toBe(3);
    expect(again.json().error).toContain("tag_withdrawn: origin");
    expect(again.json().error).toContain(published.slice(0, 12));
    expect(again.json().unblock).toContain("workit git push --release v1.0.0");
    expect(again.json().unblock).toContain("workit release start <next version>");
    expect(remoteTag(repo, "v1.0.0")).toBeNull();
    expect(repo.remoteTip("main")).toBe(later);
    expect(repo.git("rev-parse", "v1.0.0^{commit}")).toBe(published);
  },
);

posix(
  "Given a release tag whose workflow failed and that was deleted on the forge, When a fix landed and the same call runs again, Then it is refused tag_withdrawn, with or without the local tag",
  async () => {
    const { repo, at } = tagRepo({ vcs: { provider: "github", account: "octo" } });
    sshForgeRemote(repo, "git@github.com:o/r.git");
    let head = at;
    const check = {
      __typename: "CheckRun",
      name: "test",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      detailsUrl: "https://github.com/o/r/actions/runs/777",
      databaseId: 1,
      checkSuite: { workflowRun: { databaseId: 777, workflow: { name: "CI" } } },
    };
    const runner = replayRunner({
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
      "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
      "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
      "graphql branch-checks": () =>
        JSON.stringify({
          data: {
            repository: {
              object: {
                oid: head,
                statusCheckRollup: {
                  contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [check] },
                },
              },
            },
          },
        }),
      "GET repos/o/r/actions/runs?branch=v1.2.3&event=push&per_page=20": JSON.stringify({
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
    } satisfies Record<string, Reply>);
    Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });
    const first = await run(["release", "tag", "v1.2.3", "--wait"], repo.cwd);
    expect(first.json().error).toContain("release_workflow_failed");
    withdraw(repo, "v1.2.3");
    head = repo.pushFromElsewhere("main");
    for (const local of [true, false]) {
      if (!local) repo.git("tag", "-d", "v1.2.3");
      const again = await run(["release", "tag", "v1.2.3"], repo.cwd);
      expect(again.code, again.text).toBe(3);
      expect(again.json().error).toContain("tag_withdrawn: origin");
      expect(again.json().error).toContain(at.slice(0, 12));
      expect(again.json().unblock).toContain("workit release tag <next version>");
      expect(again.json().unblock).toContain("workit git push --release v1.2.3");
      expect(remoteTag(repo, "v1.2.3")).toBeNull();
    }
  },
);

posix(
  "Given a release tag killed as the remote took it and then deleted there, When the same call runs again, Then it is refused: the remote may have had it",
  async () => {
    const { repo } = tagRepo();
    await killedAt(["release", "tag", "v1.2.3"], repo, "refs/tags/v1.2.3", "remote");
    withdraw(repo, "v1.2.3");
    repo.pushFromElsewhere("main");
    const again = await run(["release", "tag", "v1.2.3"], repo.cwd);
    expect(again.json().error).toContain("tag_withdrawn: origin");
    expect(remoteTag(repo, "v1.2.3")).toBeNull();
    // The printed way to put it back works, and the stopped run then ends.
    const back = await run(["git", "push", "--release", "v1.2.3"], repo.cwd);
    expect(back.code, back.text).toBe(0);
    const done = await run(["release", "tag", "v1.2.3"], repo.cwd);
    expect(done.code, done.text).toBe(0);
  },
);

posix(
  "Given a remote that could not be reached at the push, When the release tag runs again, Then it goes on: nothing was sent",
  async () => {
    const { repo, at } = tagRepo();
    // The remote goes away as the tag is written, and comes back for the rerun.
    const hook = path.join(repo.root, "hooks", "reference-transaction");
    writeFileSync(
      hook,
      `#!/bin/sh\n[ "$1" = committed ] || exit 0\ngrep -q refs/tags/v1.2.3 || exit 0\nmv '${repo.bare}' '${repo.bare}.away'\n`,
      { mode: 0o755 },
    );
    const first = await run(["release", "tag", "v1.2.3"], repo.cwd);
    rmSync(hook);
    expect(first.code).not.toBe(0);
    renameSync(`${repo.bare}.away`, repo.bare);
    const again = await run(["release", "tag", "v1.2.3"], repo.cwd);
    expect(again.code, again.text).toBe(0);
    expect(remoteTag(repo, "v1.2.3")).toBe(at);
  },
);

posix(
  "Given a stopped release tag whose commit the trunk no longer has, When it runs twice, Then both are refused, the tag stays and the new tip is never tagged",
  async () => {
    const { repo, at } = tagRepo();
    await killedAt(["release", "tag", "v1.2.3"], repo, "refs/tags/v1.2.3");
    repo.git("push", "-q", "-f", "origin", "main~1:refs/heads/main");
    repo.pushFromElsewhere("main");
    for (let count = 0; count < 2; count += 1) {
      const again = await run(["release", "tag", "v1.2.3"], repo.cwd);
      expect(again.code, again.text).toBe(3);
      expect(again.json().unblock).toContain("git tag -d v1.2.3");
      expect(repo.git("rev-parse", "v1.2.3^{commit}")).toBe(at);
      expect(remoteTag(repo, "v1.2.3")).toBeNull();
    }
  },
);

posix(
  "Given a tag the user made by hand on the release merge and a production that moved, When finish runs again, Then it is refused and the user's tag stays",
  async () => {
    const repo = await releaseRepo();
    const move = refusedOnce(repo, () => void repo.pushFromElsewhere("main"));
    await run(["release", "finish"], repo.cwd);
    move();
    repo.git("tag", "-f", "-a", "v1.0.0", "-m", "MY OWN TAG", "v1.0.0^{commit}");
    const mine = repo.git("rev-parse", "v1.0.0");
    const refused = await run(["release", "finish", "1.0.0"], repo.cwd);
    expect(refused.code, refused.text).toBe(3);
    expect(refused.json().error).toContain("tag_exists: v1.0.0");
    expect(refused.json().unblock).toContain("git tag -d v1.0.0");
    expect(repo.git("rev-parse", "v1.0.0")).toBe(mine);
    expect(remoteTag(repo, "v1.0.0")).toBeNull();
    repo.git("tag", "-d", "v1.0.0");
    const done = await run(["release", "finish", "1.0.0"], repo.cwd);
    expect(done.code, done.text).toBe(0);
  },
);

posix(
  "Given a stopped release tag the user replaced by their own on the same commit, When it runs again, Then theirs is neither pushed nor overwritten",
  async () => {
    const { repo } = tagRepo();
    await killedAt(["release", "tag", "v1.2.3"], repo, "refs/tags/v1.2.3");
    repo.git("tag", "-f", "-a", "v1.2.3", "-m", "MY OWN TAG", "v1.2.3^{commit}");
    const mine = repo.git("rev-parse", "v1.2.3");
    const refused = await run(["release", "tag", "v1.2.3"], repo.cwd);
    expect(refused.json().error).toContain("tag_exists: v1.2.3");
    expect(repo.git("rev-parse", "v1.2.3")).toBe(mine);
    expect(remoteTag(repo, "v1.2.3")).toBeNull();
  },
);

posix(
  "Given a lock file a killed git left on the tag, When finish runs again, Then the error names the file",
  async () => {
    const repo = await releaseRepo();
    mkdirSync(path.join(repo.cwd, ".git/refs/tags"), { recursive: true });
    writeFileSync(path.join(repo.cwd, ".git/refs/tags/v1.0.0.lock"), "");
    const failed = await run(["release", "finish"], repo.cwd);
    expect(failed.json().error).toContain("refs/tags/v1.0.0.lock");
  },
);

posix(
  "Given github-flow and a release PR the forge opened but whose answer was lost, When finish runs, Then it finds that PR and opens no second one",
  async () => {
    const repo = setup("github-flow", { vcs: { provider: "github", account: "octo" } });
    await run(["release", "start", "1.0.0"], repo.cwd);
    commit(repo, "VERSION", "1.0.0\n");
    sshForgeRemote(repo, "git@github.com:o/r.git");
    let made = 0;
    const found = () => {
      const page = JSON.parse(fixture("github/find-pr.json"));
      for (const node of page.data.repository.pullRequests.nodes)
        Object.assign(node, {
          headRefName: "release/1.0.0",
          headRefOid: repo.git("rev-parse", "release/1.0.0"),
          baseRefName: "main",
          state: "OPEN",
        });
      return JSON.stringify(page);
    };
    const runner = replayRunner({
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
      "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
      "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
      "graphql find": () => (made ? found() : fixture("github/find-none.json")),
      "POST repos/o/r/pulls": () => {
        made += 1;
        return replyError(
          made === 1
            ? "gh: Gateway Timeout (HTTP 504)"
            : "gh: Validation Failed (HTTP 422) A pull request already exists for o:release/1.0.0.",
        );
      },
    } satisfies Record<string, Reply>);
    Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });
    const done = await run(["release", "finish"], repo.cwd);
    expect(done.code, done.text).toBe(0);
    expect(made).toBe(1);
    expect(rows(repo.cwd, "release.pr_opened")).toHaveLength(1);
  },
);

posix(
  "Given review release notes and a release tag killed after the tag, When the draft changed since the user's yes, Then the rerun waits for a new approval and pushes nothing",
  async () => {
    const repo = setup("github-flow");
    commit(repo, "CHANGELOG.md", "# Changelog\n\n## [1.2.3]\n\n- the widget\n");
    repo.git("push", "-q", "origin", "main");
    await killedAt(["release", "tag", "v1.2.3"], repo, "refs/tags/v1.2.3");
    writeFileSync(
      path.join(configDir, "workspaces.json"),
      JSON.stringify({
        workspaces: [
          {
            name: "w",
            glob: `${repo.root}/**`,
            autonomy: { release: true },
            releaseNotes: "review",
          },
        ],
      }),
    );
    const again = await run(["release", "tag", "v1.2.3"], repo.cwd);
    expect(again.code).toBe(3);
    expect(again.json().error).toContain("release_notes_unapproved");
    expect(remoteTag(repo, "v1.2.3")).toBeNull();
  },
);

// ---------------------------------------------------------------------------
// a forge write whose answer never came

posix(
  "Given a draft publish the forge did but whose answer was lost, When release publish --draft runs again, Then it records the publish once and writes nothing more; after that it is not_a_draft",
  async () => {
    const repo = setup("github-flow", { vcs: { provider: "github", account: "octo" } });
    repo.git("tag", "-a", "v1.2.0", "-m", "Release v1.2.0");
    repo.git("push", "-q", "origin", "v1.2.0");
    sshForgeRemote(repo, "git@github.com:o/r.git");
    let published = false;
    const url = "https://github.com/o/r/releases/tag/v1.2.0";
    const release = () => ({ id: 55, tag_name: "v1.2.0", draft: !published, html_url: url });
    const runner = replayRunner({
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
      "GET repos/o/r/releases?per_page=100": () => JSON.stringify([release()]),
      "GET repos/o/r/releases/tags/v1.2.0": () => JSON.stringify(release()),
      "PATCH repos/o/r/releases/55": () => {
        published = true;
        return replyError("gh: Gateway Timeout (HTTP 504)");
      },
    } satisfies Record<string, Reply>);
    Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });
    const argv = ["release", "publish", "--draft", "v1.2.0"];
    expect((await run(argv, repo.cwd)).code).not.toBe(0);
    const latest = await run([...argv, "--latest"], repo.cwd);
    expect(latest.json().error).toContain("not_a_draft");
    const again = await run(argv, repo.cwd);
    expect(again.code, again.text).toBe(0);
    expect(again.json().data).toMatchObject({ tag: "v1.2.0", url });
    expect(runner.calls.filter((call) => call.method === "PATCH")).toHaveLength(1);
    expect(rows(repo.cwd, "release.draft_published")).toHaveLength(1);
    const third = await run(argv, repo.cwd);
    expect(third.json().error).toContain("not_a_draft");
  },
);

posix(
  "Given a published draft whose --wait stopped, When the same call runs again, Then it waits for the workflow and records the publish once",
  async () => {
    const repo = setup("github-flow", { vcs: { provider: "github", account: "octo" } });
    repo.git("tag", "-a", "v1.2.0", "-m", "Release v1.2.0");
    repo.git("push", "-q", "origin", "v1.2.0");
    sshForgeRemote(repo, "git@github.com:o/r.git");
    let published = false;
    let reads = 0;
    const release = () => ({
      id: 55,
      tag_name: "v1.2.0",
      draft: !published,
      html_url: "https://github.com/o/r/releases/tag/v1.2.0",
    });
    const runner = replayRunner({
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
      "GET repos/o/r/releases?per_page=100": () => JSON.stringify([release()]),
      "GET repos/o/r/releases/tags/v1.2.0": () => JSON.stringify(release()),
      "PATCH repos/o/r/releases/55": () => {
        published = true;
        return JSON.stringify(release());
      },
      "GET repos/o/r/actions/runs?branch=v1.2.0&event=release&per_page=20": () =>
        JSON.stringify({
          workflow_runs: [
            {
              id: 9,
              name: "upload",
              head_branch: "v1.2.0",
              status: "completed",
              conclusion: reads++ === 0 ? "failure" : "success",
              html_url: "https://github.com/o/r/actions/runs/9",
            },
          ],
        }),
    } satisfies Record<string, Reply>);
    Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });
    const argv = ["release", "publish", "--draft", "v1.2.0", "--wait"];
    expect((await run(argv, repo.cwd)).code).not.toBe(0);
    const again = await run(argv, repo.cwd);
    expect(again.code, again.text).toBe(0);
    expect(again.json().data.runs).toHaveLength(1);
    expect(runner.calls.filter((call) => call.method === "PATCH")).toHaveLength(1);
    expect(rows(repo.cwd, "release.draft_published")).toHaveLength(1);
  },
);
