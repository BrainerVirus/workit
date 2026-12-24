import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { grantsHome } from "@/packages/workit-core/src/autonomy";
import { appendObserved, branchHold, readLedger } from "@/packages/workit-core/src/ledger";
import { publishedTag } from "@/packages/workit-core/src/ledger-queries";
import { fixture, replayRunner, replyError, type Reply } from "@/test/shared/helpers/forge-replay";
import {
  makeRemoteRepo,
  sshForgeRemote,
  withHome,
  type RemoteRepo,
} from "@/test/shared/helpers/git-remote";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

// A release verb that stopped goes on when it is run again: a push refused
// because a base moved, a process killed between two steps (a real child,
// killed by a git hook) and a forge write whose answer never came. A release
// tag never moves: one that stands in the way is refused with the command that
// clears it. Real checkouts on a local bare remote.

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
    `Given a finish whose push was refused and ${name} moved on origin, When finish runs again, Then it merges the new commits in and finishes, with the tag still on the first merge`,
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
      const merge = repo.git("rev-parse", "main");
      const tagObject = repo.git("rev-parse", "v1.0.0");

      const second = await run(["release", "finish", "1.0.0"], repo.cwd);
      expect(second.code, second.text).toBe(0);
      for (const [branch, sha] of Object.entries(elsewhere))
        expect(has(repo, sha, `refs/heads/${branch}`), branch).toBe(true);
      expect(repo.remoteTip("main")).toBe(repo.git("rev-parse", "main"));
      expect(repo.remoteTip("develop")).toBe(repo.git("rev-parse", "develop"));
      // A release tag never moves: it stays on the merge the first run made.
      expect(repo.git("rev-parse", "v1.0.0")).toBe(tagObject);
      expect(remoteTag(repo, "v1.0.0")).toBe(merge);
      expect(has(repo, merge, "refs/remotes/origin/main")).toBe(true);
      expect(has(repo, merge, "develop")).toBe(true);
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
    expect(first.json().unblock).toBe(`workit release finish --cwd ${repo.cwd} 1.0.0`);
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

// ---------------------------------------------------------------------------
// a kill between two steps

/** A module that runs the CLI in `cwd` on `argv` (an expression) with this file's config. */
const cliScript = (cwd: string | null, argv: string, before = "") => {
  grantsHome.resolve(); // seals the config the child reads
  return `
    const { writeFileSync } = await import("node:fs");
    const { grantsHome } = await import(${JSON.stringify(path.join(ROOT, "packages/workit-core/src/autonomy.ts"))});
    grantsHome.resolve = () => ${JSON.stringify(configHome.home)};
    const { main } = await import(${JSON.stringify(path.join(ROOT, "packages/workit-cli/src/main.ts"))});
    ${before}
    process.exit(await main(${argv}, { cwd: ${cwd === null ? "process.cwd()" : JSON.stringify(cwd)} }));
  `;
};

const childEnv = () => ({
  ...process.env,
  HOME: configHome.home,
  WORKIT_SESSION_ID: "author-1",
});

/**
 * Run the verb in a real process and SIGKILL it as `ref` is written, in the
 * checkout or on the remote, or in the pre-push hook (`push`, which then
 * sends nothing). Resolves once every git it started has ended.
 */
const killedAt = async (
  argv: string[],
  repo: RemoteRepo,
  ref: string,
  where: "local" | "remote" | "push" = "local",
) => {
  const hooks = path.join(repo.root, where === "remote" ? "remote-hooks" : "hooks");
  mkdirSync(hooks, { recursive: true });
  if (where === "remote") repo.git("--git-dir", repo.bare, "config", "core.hooksPath", hooks);
  const pidFile = path.join(repo.root, "victim.pid");
  const hit = path.join(repo.root, "killed");
  rmSync(hit, { force: true });
  const kill = `: > '${hit}'\nkill -9 "$(cat '${pidFile}')"\n`;
  const hook = path.join(hooks, where === "push" ? "pre-push" : "reference-transaction");
  writeFileSync(
    hook,
    where === "push"
      ? `#!/bin/sh\n${kill}exit 1\n`
      : `#!/bin/sh\n[ "$1" = committed ] || exit 0\nwhile read -r old new ref; do\nif [ "$ref" = '${ref}' ]; then\n${kill}exit 0\nfi\ndone\n`,
    { mode: 0o755 },
  );
  const script = cliScript(
    repo.cwd,
    JSON.stringify([...argv, "--json"]),
    `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
  );
  const child = spawn(process.execPath, ["-e", script], {
    cwd: ROOT,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: childEnv(),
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

/**
 * Paste a printed command in a shell where `workit` is this checkout's CLI, in
 * a process of its own, standing in another repository with the same tags,
 * which it must leave alone.
 */
const paste = (repo: RemoteRepo, command: string) => {
  const bin = path.join(repo.root, "bin");
  mkdirSync(bin, { recursive: true });
  const decoy = path.join(repo.root, "decoy");
  if (!existsSync(decoy)) {
    repo.git("clone", "-q", repo.cwd, decoy);
    for (const tag of ["v1.0.0", "v1.2.3", "pkg-a@0.1.0"])
      repo.git("-C", decoy, "tag", "-f", tag, "origin/HEAD");
  }
  const untouched = repo.git("-C", decoy, "show-ref");
  writeFileSync(path.join(bin, "cli.mjs"), cliScript(null, "process.argv.slice(2)"));
  writeFileSync(
    path.join(bin, "workit"),
    `#!/bin/sh\nexec '${process.execPath}' '${path.join(bin, "cli.mjs")}' "$@"\n`,
    { mode: 0o755 },
  );
  const typed = spawnSync("sh", ["-c", command], {
    cwd: decoy,
    encoding: "utf8",
    timeout: 60_000,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...childEnv(), PATH: `${bin}${path.delimiter}${process.env.PATH}` },
  });
  expect(typed.status, typed.stdout + typed.stderr).toBe(0);
  expect(repo.git("-C", decoy, "show-ref")).toBe(untouched);
};

const FINISH_KILLS: Array<[string, "local" | "remote" | "push"]> = [
  ["refs/heads/main", "local"],
  ["refs/tags/v1.0.0", "local"],
  ["refs/heads/develop", "local"],
  ["refs/heads/release/1.0.0", "local"],
  ["refs/heads/main", "push"],
  ["refs/heads/main", "remote"],
  ["refs/heads/develop", "remote"],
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

// ---------------------------------------------------------------------------
// a release tag never moves

posix(
  "Given a release tag killed in a pre-push hook and a trunk that moved, When it runs again, Then it is refused, and the printed command alone ends with the tag pushed at the trunk's tip",
  async () => {
    const repo = setup("github-flow");
    const at = commit(repo, "CHANGELOG.md", "# Changelog\n\n## [1.2.3]\n\n- the widget\n");
    repo.git("push", "-q", "origin", "main");
    await killedAt(["release", "tag", "v1.2.3"], repo, "refs/tags/v1.2.3", "push");
    const tip = repo.pushFromElsewhere("main");
    const refused = await run(["release", "tag", "v1.2.3"], repo.cwd);
    expect(refused.code).toBe(3);
    expect(refused.json().error).toBe(
      `tag_exists: v1.2.3 is here at ${at.slice(0, 12)} and origin does not have it (a run stopped before its push, or it was made by hand); a release tag never moves, so nothing was tagged or pushed`,
    );
    const unblock = refused.json().unblock;
    expect(unblock).toBe(
      `git -C ${repo.cwd} tag -d v1.2.3 && workit release tag --cwd ${repo.cwd} v1.2.3`,
    );
    expect(repo.git("rev-parse", "v1.2.3^{commit}")).toBe(at);
    expect(remoteTag(repo, "v1.2.3")).toBeNull();

    paste(repo, unblock);
    expect(remoteTag(repo, "v1.2.3")).toBe(tip);
  },
);

posix(
  "Given a finished 1.0.0 whose tag was deleted here and on the remote, When 1.0.0 is started, or finished from a branch made by hand, Then both are refused, and the printed commands go on with 1.0.1",
  async () => {
    const repo = await releaseRepo();
    const first = await run(["release", "finish"], repo.cwd);
    expect(first.code, first.text).toBe(0);
    repo.git("push", "-q", "origin", ":refs/tags/v1.0.0");
    repo.git("tag", "-d", "v1.0.0");
    const started = await run(["release", "start", "1.0.0"], repo.cwd);
    expect(started.code).toBe(3);
    expect(started.json().error).toContain("tag_exists: v1.0.0 was published at");
    expect(started.json().unblock).toBe(`workit release start --cwd ${repo.cwd} 1.0.1`);
    repo.git("switch", "-q", "-c", "release/1.0.0", "develop");
    commit(repo, "fix.txt", "fix\n");
    const second = await run(["release", "finish"], repo.cwd);
    expect(second.code).toBe(3);
    expect(second.json().error).toContain("tag_withdrawn: origin had v1.0.0");
    paste(repo, second.json().unblock);
    expect(remoteTag(repo, "v1.0.0")).toBeNull();
    expect(remoteTag(repo, "v1.0.1")).toBe(repo.remoteTip("main"));
  },
);

/** Take a tag off the remote, as somebody who withdraws a release does. */
const withdraw = (repo: RemoteRepo, tag: string) =>
  repo.git("push", "-q", repo.bare, `:refs/tags/${tag}`);

/** github-flow with a dated 1.2.3 on origin/main; its commit. */
const trunkRepo = () => {
  const repo = setup("github-flow");
  const at = commit(repo, "CHANGELOG.md", "# Changelog\n\n## [1.2.3]\n\n- the widget\n");
  repo.git("push", "-q", "origin", "main");
  return { repo, at };
};

/** git-flow with 1.0.0 released and pkg-a dated 0.1.0. */
const packageRepo = async () => {
  const repo = await releaseRepo({ releasePackages: { "pkg-a": {} } });
  commit(repo, "packages/pkg-a/CHANGELOG.md", "# Changelog\n\n## [0.1.0]\n\n- the gadget\n");
  const done = await run(["release", "finish"], repo.cwd);
  expect(done.code, done.text).toBe(0);
  return { repo, at: repo.git("rev-parse", "v1.0.0^{commit}") };
};

const TAG_VERBS: Array<{
  verb: string;
  argv: string[];
  tag: string;
  made: () => Promise<{ repo: RemoteRepo; at: string }>;
}> = [
  {
    verb: "release tag",
    argv: ["release", "tag", "v1.2.3"],
    tag: "v1.2.3",
    made: async () => trunkRepo(),
  },
  {
    verb: "release package",
    argv: ["release", "package", "pkg-a", "0.1.0"],
    tag: "pkg-a@0.1.0",
    made: packageRepo,
  },
];
for (const { verb, argv, tag, made } of TAG_VERBS) {
  posix(
    `Given a ${verb} killed as the remote took its tag, When it runs again, Then it finishes with that very tag, and a third run is refused`,
    async () => {
      const { repo, at } = await made();
      await killedAt(argv, repo, `refs/tags/${tag}`, "remote");
      const object = repo.git("rev-parse", `refs/tags/${tag}`);
      const again = await run(argv, repo.cwd);
      expect(again.code, again.text).toBe(0);
      expect(repo.git("rev-parse", `refs/tags/${tag}`)).toBe(object);
      expect(remoteTag(repo, tag)).toBe(at);
      const third = await run(argv, repo.cwd);
      expect(third.code).toBe(3);
      expect(third.json().error).toContain(`tag_exists: origin already has ${tag}`);
    },
  );

  for (const [state, where, then] of [
    ["killed as its tag was made", "local", () => {}],
    ["killed as its push began", "push", () => {}],
    [
      "killed as its tag was made, then pushed with plain git and withdrawn",
      "local",
      (repo: RemoteRepo) => {
        repo.git("push", "-q", "origin", `refs/tags/${tag}`);
        withdraw(repo, tag);
      },
    ],
    [
      "killed as its tag was made, and a lightweight tag put over it",
      "local",
      (repo: RemoteRepo) => repo.git("tag", "-f", tag, `${tag}^{commit}`),
    ],
  ] as const)
    posix(
      `Given a ${verb} ${state}, When it runs again, Then it is refused (the remote may have had the tag), and the printed command alone ends with its own tag pushed`,
      async () => {
        const { repo, at } = await made();
        await killedAt(argv, repo, `refs/tags/${tag}`, where);
        then(repo);
        const again = await run(argv, repo.cwd);
        expect(again.code).toBe(3);
        expect(again.json().error).toContain(`tag_exists: ${tag} is here at ${at.slice(0, 12)}`);
        expect(remoteTag(repo, tag)).toBeNull();
        paste(repo, again.json().unblock);
        // remoteTag reads the peeled value, which only an annotated tag has.
        expect(remoteTag(repo, tag)).toBe(at);
      },
    );

  for (const moved of [false, true])
    posix(
      `Given a ${verb} whose tag was withdrawn on the remote and pruned here${moved ? ", and another commit to tag" : ""}, When it runs again, Then it makes no tag, and the printed command puts it back on its own commit`,
      async () => {
        const { repo, at } = await made();
        const first = await run(argv, repo.cwd);
        expect(first.code, first.text).toBe(0);
        withdraw(repo, tag);
        repo.git("tag", "-d", tag);
        if (moved) {
          repo.pushFromElsewhere("main");
          repo.git("fetch", "-q", "origin");
        }
        const again = await run([...argv, ...(moved ? ["--at", "origin/main"] : [])], repo.cwd);
        expect(again.code).toBe(3);
        expect(again.json().error).toContain(
          `tag_withdrawn: origin had ${tag} at ${at.slice(0, 12)}`,
        );
        expect(remoteTag(repo, tag)).toBeNull();
        expect(repo.git("tag", "-l", tag)).toBe("");
        let { unblock } = again.json();
        // A tag made by hand on another commit is not pushed either.
        if (moved) {
          repo.git("tag", "-a", tag, "-m", "by hand", "origin/main");
          const pushed = await run(["git", "push", "--release", tag], repo.cwd);
          expect(pushed.code).toBe(3);
          expect(pushed.json().error).toContain("tag_withdrawn: origin had");
          ({ unblock } = pushed.json());
        }
        paste(repo, unblock);
        expect(remoteTag(repo, tag)).toBe(at);
      },
    );

  posix(
    `Given a ${verb} whose tag was then withdrawn on the remote, When it runs again, Then it publishes nothing, and only the printed command puts the tag back, on the same commit`,
    async () => {
      const { repo, at } = await made();
      const first = await run(argv, repo.cwd);
      expect(first.code, first.text).toBe(0);
      withdraw(repo, tag);
      const again = await run(argv, repo.cwd);
      expect(again.code).toBe(3);
      expect(again.json().error).toContain(`tag_withdrawn: origin had ${tag}`);
      expect(remoteTag(repo, tag)).toBeNull();
      paste(repo, again.json().unblock);
      expect(remoteTag(repo, tag)).toBe(at);
    },
  );
}

posix(
  "Given a release tag killed before its push and a trunk that moved since, When it runs again, Then the tag is neither pushed nor moved",
  async () => {
    const { repo, at } = trunkRepo();
    await killedAt(["release", "tag", "v1.2.3"], repo, "refs/tags/v1.2.3");
    repo.pushFromElsewhere("main");
    const again = await run(["release", "tag", "v1.2.3"], repo.cwd);
    expect(again.code).toBe(3);
    expect(again.json().unblock).toBe(
      `git -C ${repo.cwd} tag -d v1.2.3 && workit release tag --cwd ${repo.cwd} v1.2.3`,
    );
    expect(repo.git("rev-parse", "v1.2.3^{commit}")).toBe(at);
    expect(remoteTag(repo, "v1.2.3")).toBeNull();
  },
);

posix(
  "Given a release tag whose push landed and a trunk that moved since, When it runs again, Then it finishes on the commit it published",
  async () => {
    const { repo, at } = trunkRepo();
    await killedAt(["release", "tag", "v1.2.3"], repo, "refs/tags/v1.2.3", "remote");
    repo.pushFromElsewhere("main");
    const again = await run(["release", "tag", "v1.2.3"], repo.cwd);
    expect(again.code, again.text).toBe(0);
    expect(again.json().data.target).toBe(at);
    expect(remoteTag(repo, "v1.2.3")).toBe(at);
  },
);

posix(
  "Given a release tag --at an older commit killed as its push began, When it runs again, Then the printed command keeps --at and tags that commit",
  async () => {
    const { repo, at } = trunkRepo();
    commit(repo, "later.txt", "later\n");
    repo.git("push", "-q", "origin", "main");
    const argv = ["release", "tag", "v1.2.3", "--at", at];
    await killedAt(argv, repo, "refs/tags/v1.2.3", "push");
    const again = await run(argv, repo.cwd);
    expect(again.code).toBe(3);
    paste(repo, again.json().unblock);
    expect(remoteTag(repo, "v1.2.3")).toBe(at);
  },
);

posix(
  "Given a stopped finish whose tag was withdrawn on the remote, When finish runs again, Then it publishes nothing, and the printed command puts the tag back on the same commit",
  async () => {
    const repo = await releaseRepo();
    await killedAt(["release", "finish"], repo, "refs/tags/v1.0.0", "remote");
    const merge = remoteTag(repo, "v1.0.0");
    expect(merge).toBe(repo.git("rev-parse", "main"));
    withdraw(repo, "v1.0.0");
    const again = await run(["release", "finish", "1.0.0"], repo.cwd);
    expect(again.code).toBe(3);
    expect(again.json().error).toContain("tag_withdrawn: origin");
    expect(remoteTag(repo, "v1.0.0")).toBeNull();
    paste(repo, again.json().unblock);
    expect(remoteTag(repo, "v1.0.0")).toBe(merge);
    // Finished now: withdrawn once more, a finish finds nothing left to do.
    withdraw(repo, "v1.0.0");
    const after = await run(["release", "finish", "1.0.0"], repo.cwd);
    expect(after.json().error).toContain("no release or hotfix branch for 1.0.0");
    expect(remoteTag(repo, "v1.0.0")).toBeNull();
  },
);

/** A ledger row that says `tag` was pushed on `sha`, to `url` when there is one. */
const pushedRow = (repo: RemoteRepo, tag: string, sha: string, url?: string) => {
  const row = appendObserved(repo.cwd, {
    type: "release.pushed",
    actor: { session: "author-1", host: null, source: "test" } as never,
    remote: "origin",
    ...(url ? { url } : {}),
    refs: [{ ref: `refs/tags/${tag}`, sha, previous: null, pushed: true }],
  });
  expect(row.ok).toBe(true);
};

const TAG = ["release", "tag", "v1.2.3"];
const UNKNOWN = "1".repeat(40);

posix(
  "Given a tag pushed to one remote and gone here, When origin points at a new one, Then release tag and release start go on there, also once the old remote is gone",
  async () => {
    const { repo, at } = trunkRepo();
    expect((await run(TAG, repo.cwd)).code).toBe(0);
    repo.git("tag", "-d", "v1.2.3");
    const fresh = path.join(repo.root, "fresh.git");
    repo.git("init", "-q", "--bare", "-b", "main", fresh);
    repo.git("remote", "set-url", "origin", fresh);
    repo.git("push", "-q", "origin", "main");
    const started = await run(["release", "start", "1.2.3"], repo.cwd);
    expect(started.code, started.text).toBe(0);
    const tagged = await run(TAG, repo.cwd);
    expect(tagged.code, tagged.text).toBe(0);
    expect(repo.git("ls-remote", fresh, "refs/tags/v1.2.3^{}")).toStartWith(at);
    // A path is still known as itself, and as no other, after its repository went.
    rmSync(repo.bare, { recursive: true });
    commit(repo, "later.txt", "later\n");
    pushedRow(repo, "v9.0.0", at, repo.bare);
    expect(publishedTag(repo.cwd, "v9.0.0", repo.bare)).toEqual({ commit: at });
    expect(publishedTag(repo.cwd, "v9.0.0", fresh)).toBeNull();
    expect(publishedTag(repo.cwd, "v9.0.0", null)).toBeNull();
  },
);

posix(
  "Given a tag pushed over https and withdrawn, When release tag runs with the ssh form of that repository, Then it is tag_withdrawn; another repository there is not",
  async () => {
    const { repo, at } = trunkRepo();
    sshForgeRemote(repo, "git@github.com:o/r.git");
    pushedRow(repo, "v1.2.3", at, "https://github.com/o/other.git");
    expect((await run(TAG, repo.cwd)).text).not.toContain("tag_withdrawn");
    pushedRow(repo, "v1.2.3", at, "https://github.com/o/r.git");
    const refused = await run(TAG, repo.cwd);
    expect(refused.code).toBe(3);
    expect(refused.json().error).toContain("tag_withdrawn: origin had v1.2.3");
  },
);

for (const row of ["released", "a push without its URL"])
  posix(`Given only a row of ${row} for a tag, When release tag runs, Then it tags`, async () => {
    const { repo, at } = trunkRepo();
    if (row === "released")
      appendObserved(repo.cwd, {
        type: "released",
        actor: { session: "author-1", host: null, source: "test" } as never,
        version: "1.2.3",
        tag: "v1.2.3",
        head: UNKNOWN,
        kind: "release",
      });
    else pushedRow(repo, "v1.2.3", UNKNOWN);
    const done = await run(TAG, repo.cwd);
    expect(done.code, done.text).toBe(0);
    expect(remoteTag(repo, "v1.2.3")).toBe(at);
  });

posix(
  "Given a tag published on this remote at a commit this checkout lacks, When release tag, finish or git push --release runs, Then each is refused without a command to put it back",
  async () => {
    const { repo } = trunkRepo();
    pushedRow(repo, "v1.2.3", UNKNOWN, repo.bare);
    const refusals = [await run(TAG, repo.cwd)];
    repo.git("tag", "-a", "v1.2.3", "-m", "by hand");
    refusals.push(await run(["git", "push", "--release", "v1.2.3"], repo.cwd));
    const flow = await releaseRepo();
    pushedRow(flow, "v1.0.0", UNKNOWN, flow.bare);
    refusals.push(await run(["release", "finish"], flow.cwd));
    for (const refused of refusals) {
      expect(refused.code, refused.text).toBe(3);
      expect(refused.json().error).toContain("tag_withdrawn: origin had");
      expect(refused.json().unblock).not.toContain("git push");
      expect(refused.json().unblock).not.toContain("tag -a");
    }
    expect(refusals[1].json().unblock).toStartWith("release the next version");
    expect(remoteTag(repo, "v1.2.3")).toBeNull();
  },
);

posix(
  "Given a published tag that release retag moved, When it is withdrawn, Then the commit it moved to is the one that counts",
  async () => {
    const { repo, at } = trunkRepo();
    pushedRow(repo, "v1.2.3", UNKNOWN, repo.bare);
    appendObserved(repo.cwd, {
      type: "release.retagged",
      actor: { session: "author-1", host: null, source: "test" } as never,
      tag: "v1.2.3",
      url: repo.bare,
      from: UNKNOWN,
      to: at,
    });
    const refused = await run(TAG, repo.cwd);
    expect(refused.json().error).toContain(`had v1.2.3 at ${at.slice(0, 12)}`);
  },
);

for (const trace of ["retagged without a URL", "retag_started and nothing after"])
  posix(
    `Given a tag pushed at A, moved to B with only a row ${trace}, and withdrawn, When a release verb runs, Then none names a commit or a way back; git push --release takes it on B only`,
    async () => {
      const { repo, at: a } = trunkRepo();
      expect((await run(TAG, repo.cwd)).code).toBe(0);
      const b = commit(repo, "right.txt", "right\n");
      repo.git("push", "-q", "origin", "main");
      const actor = { session: "author-1", host: null, source: "test" } as never;
      const moved = { actor, tag: "v1.2.3", from: a };
      appendObserved(repo.cwd, { type: "release.retag_started", ...moved, head: b });
      if (trace === "retagged without a URL")
        appendObserved(repo.cwd, { type: "release.retagged", ...moved, to: b });
      withdraw(repo, "v1.2.3");
      const refusals = [await run(TAG, repo.cwd)];
      const raw = await run(["git", "push", "--release", "v1.2.3"], repo.cwd);
      refusals.push(raw);
      repo.git("tag", "-d", "v1.2.3");
      refusals.push(await run(TAG, repo.cwd), await run([...TAG, "--at", a], repo.cwd));
      refusals.push(await run(["release", "start", "1.2.3"], repo.cwd));
      for (const refused of refusals) {
        expect(refused.code, refused.text).toBe(3);
        const said = `${refused.json().error} ${refused.json().unblock}`;
        for (const sha of [a, b]) expect(said).not.toContain(sha.slice(0, 12));
        expect(said).not.toMatch(/git push|tag -a|tag -d/u);
      }
      for (const refused of refusals.slice(0, 4))
        expect(refused.json().unblock).toStartWith("release the next version");
      expect(remoteTag(repo, "v1.2.3")).toBeNull();

      repo.git("tag", "-a", "v1.2.3", "-m", "Release v1.2.3", b);
      const back = await run(["git", "push", "--release", "v1.2.3"], repo.cwd);
      expect(back.code, back.text).toBe(0);
      expect(remoteTag(repo, "v1.2.3")).toBe(b);
      // That push is newer than the trace: withdrawn again, B is known.
      withdraw(repo, "v1.2.3");
      expect((await run(TAG, repo.cwd)).json().error).toContain(`at ${b.slice(0, 12)}`);
    },
  );

posix(
  "Given a stopped finish whose tag was then moved without a URL and withdrawn, When finish runs again, Then it names no commit and no way back",
  async () => {
    const repo = await releaseRepo();
    const a = repo.git("rev-parse", "main");
    pushedRow(repo, "v1.0.0", a, repo.bare);
    appendObserved(repo.cwd, {
      type: "release.retag_started",
      actor: { session: "author-1", host: null, source: "test" } as never,
      tag: "v1.0.0",
      from: a,
      head: repo.git("rev-parse", "develop"),
    });
    const refused = await run(["release", "finish"], repo.cwd);
    expect(refused.code).toBe(3);
    expect(refused.json().error).toContain("tag_withdrawn: origin had v1.0.0");
    expect(refused.json().error).not.toContain(a.slice(0, 12));
    expect(refused.json().unblock).not.toMatch(/git push|tag -a/u);
  },
);

posix(
  "Given two push URLs, When release package runs, Then it is refused with the command that lists them",
  async () => {
    const { repo } = await packageRepo();
    repo.git("remote", "set-url", "--add", "--push", "origin", repo.bare);
    repo.git("remote", "set-url", "--add", "--push", "origin", path.join(repo.root, "two.git"));
    const refused = await run(["release", "package", "pkg-a", "0.1.0"], repo.cwd);
    expect(refused.code).toBe(3);
    paste(repo, refused.json().unblock);
    expect(refused.json().unblock).toContain("remote get-url --push --all origin");
  },
);

for (const where of ["here", "published"])
  posix(
    `Given a published 1.0.0 and a v1.0.1 that is ${where}, When 1.0.0 is started, Then the refusal does not name 1.0.1`,
    async () => {
      const repo = flowRepo();
      const at = repo.git("rev-parse", "main");
      pushedRow(repo, "v1.0.0", at, repo.bare);
      if (where === "here") repo.git("tag", "v1.0.1");
      else pushedRow(repo, "v1.0.1", at, repo.bare);
      const refused = await run(["release", "start", "1.0.0"], repo.cwd);
      expect(refused.code).toBe(3);
      expect(refused.json().unblock).toBe("start the next version instead");
    },
  );

posix(
  "Given a finish whose push fails, When it stops, Then the command that goes on names its checkout",
  async () => {
    const repo = await releaseRepo();
    const allow = refusedOnce(repo, () => {});
    const failed = await run(["release", "finish"], repo.cwd);
    allow();
    expect(failed.json().data.resume).toBe(`workit release finish --cwd ${repo.cwd} 1.0.0`);
    paste(repo, failed.json().data.resume);
    expect(remoteTag(repo, "v1.0.0")).toBe(repo.remoteTip("main"));
  },
);

posix(
  "Given a withdrawn tag and one read of the remote that fails, whichever it is, When finish runs again, Then it never publishes the tag",
  async () => {
    const repo = await releaseRepo();
    await killedAt(["release", "finish"], repo, "refs/tags/v1.0.0", "remote");
    withdraw(repo, "v1.0.0");
    const reads = path.join(repo.root, "reads");
    const broken = path.join(repo.root, "broken");
    const serve = path.join(repo.root, "upload-pack");
    writeFileSync(
      serve,
      `#!/bin/sh\nset -e\necho x >> '${reads}'\n[ "$(wc -l < '${reads}')" -ne "$(cat '${broken}')" ] || exit 1\nexec git upload-pack "$@"\n`,
      { mode: 0o755 },
    );
    repo.git("config", "remote.origin.uploadpack", serve);
    let unknown = 0;
    for (let at = 1; ; at += 1) {
      writeFileSync(reads, "");
      writeFileSync(broken, String(at));
      const again = await run(["release", "finish", "1.0.0"], repo.cwd);
      expect(again.code, `read ${at}: ${again.text}`).not.toBe(0);
      expect(repo.git("ls-remote", repo.bare, "refs/tags/v1.0.0"), `read ${at}`).toBe("");
      if (again.json().error.includes("whether origin has v1.0.0 is unknown")) unknown += 1;
      if (readFileSync(reads, "utf8").length / 2 < at) break;
    }
    expect(unknown).toBe(1);
  },
);

posix(
  "Given a release merged into main on the remote only, When finish runs, Then it tags that merge and makes no second one",
  async () => {
    const repo = await releaseRepo();
    repo.git("push", "-q", "origin", "release/1.0.0");
    const other = path.join(repo.root, "forge");
    repo.git("clone", "-q", repo.bare, other);
    const elsewhere = (...args: string[]) =>
      repo.git("-C", other, "-c", "user.name=t", "-c", "user.email=t@t", ...args);
    elsewhere("merge", "-q", "--no-ff", "-m", "chore: merge 1.0.0", "origin/release/1.0.0");
    elsewhere("push", "-q", "origin", "main");
    const merge = repo.remoteTip("main");
    repo.pushFromElsewhere("main");
    const done = await run(["release", "finish", "1.0.0"], repo.cwd);
    expect(done.code, done.text).toBe(0);
    expect(remoteTag(repo, "v1.0.0")).toBe(merge);
    expect(repo.git("rev-list", "--count", "--merges", "main")).toBe("1");
    expect(has(repo, "v1.0.0", "develop")).toBe(true);
  },
);

for (const [at, ref] of [
  ["the merge", "refs/heads/main"],
  ["the tag", "refs/tags/v1.0.0"],
  ["the merge-back", "refs/heads/develop"],
  ["the branch's deletion", "refs/heads/release/1.0.0"],
])
  posix(
    `Given a finish killed at ${at} and main then reset to origin/main, When finish runs again, Then it completes and a tag already made is not made again`,
    async () => {
      const repo = await releaseRepo();
      await killedAt(["release", "finish"], repo, ref);
      const tags = repo.git("show-ref", "--tags", "-s", "-d", "--head");
      repo.git("switch", "-q", "main");
      repo.git("reset", "-q", "--hard", "origin/main");
      const again = await run(["release", "finish", "1.0.0"], repo.cwd);
      expect(again.code, again.text).toBe(0);
      if (ref !== "refs/heads/main") expect(tags).toContain(repo.git("rev-parse", "v1.0.0"));
      expect(remoteTag(repo, "v1.0.0")).toBe(repo.git("rev-parse", "v1.0.0^{commit}"));
      expect(has(repo, "v1.0.0", "origin/main")).toBe(true);
      expect(has(repo, "v1.0.0", "origin/develop")).toBe(true);
    },
  );

posix(
  "Given a finish whose push landed and a local tag that is gone, When finish runs again, Then it takes the published tag instead of making another",
  async () => {
    const repo = await releaseRepo();
    await killedAt(["release", "finish"], repo, "refs/tags/v1.0.0", "remote");
    const object = repo.git("rev-parse", "v1.0.0");
    repo.git("tag", "-d", "v1.0.0");
    const again = await run(["release", "finish", "1.0.0"], repo.cwd);
    expect(again.code, again.text).toBe(0);
    expect(repo.git("rev-parse", "v1.0.0")).toBe(object);
  },
);

posix(
  "Given another commit already published as v1.0.0, When finish runs, Then it is refused, and the printed command releases the next version",
  async () => {
    const repo = await releaseRepo();
    const taken = repo.git("rev-parse", "origin/main");
    repo.git("push", "-q", "origin", "origin/main:refs/tags/v1.0.0");
    const refused = await run(["release", "finish"], repo.cwd);
    expect(refused.code).toBe(3);
    expect(refused.json().error).toContain("tag_exists: origin already has v1.0.0");
    paste(repo, refused.json().unblock);
    expect(repo.git("ls-remote", repo.bare, "refs/tags/v1.0.0")).toStartWith(taken);
    expect(remoteTag(repo, "v1.0.1")).toBe(repo.remoteTip("main"));
  },
);

posix(
  "Given tags signed with an SSH key, When finish and release package make theirs, Then git finds and accepts both signatures",
  async () => {
    const repo = await releaseRepo({ releasePackages: { "pkg-a": {} } });
    const key = path.join(repo.root, "key");
    const made = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], {
      timeout: 30_000,
    });
    expect(made.status).toBe(0);
    writeFileSync(path.join(repo.root, "signers"), `t@t ${readFileSync(`${key}.pub`, "utf8")}`);
    repo.git("config", "gpg.format", "ssh");
    repo.git("config", "user.signingkey", `${key}.pub`);
    repo.git("config", "gpg.ssh.allowedSignersFile", path.join(repo.root, "signers"));
    repo.git("config", "tag.gpgsign", "true");
    const done = await run(["release", "finish"], repo.cwd);
    expect(done.code, done.text).toBe(0);
    const pkg = await run(["release", "package", "pkg-a", "0.1.0"], repo.cwd);
    expect(pkg.code, pkg.text).toBe(0);
    // verify-tag exits non-zero, and git() throws, without a good signature.
    repo.git("verify-tag", "v1.0.0");
    repo.git("verify-tag", "pkg-a@0.1.0");
    commit(repo, "next.txt", "next\n");
    repo.git("switch", "-q", "main");
    repo.git("merge", "-q", "develop");
    repo.git("push", "-q", "origin", "main");
    writeFileSync(path.join(repo.cwd, "CHANGELOG.md"), "# Changelog\n\n## [1.0.1]\n\n- next\n");
    repo.git("commit", "-qam", "chore: 1.0.1");
    repo.git("push", "-q", "origin", "main");
    const tagged = await run(["release", "tag", "v1.0.1"], repo.cwd);
    expect(tagged.code, tagged.text).toBe(0);
    repo.git("verify-tag", "v1.0.1");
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

for (const [ref, where] of [
  ["refs/heads/release/1.0.0", "push"],
  ["refs/heads/release/1.0.0", "remote"],
] as const)
  posix(
    `Given a github-flow finish killed as it pushed the release branch (${where}), When finish runs again, Then it opens the one release PR`,
    async () => {
      const repo = setup("github-flow", { vcs: { provider: "github", account: "octo" } });
      await run(["release", "start", "1.0.0"], repo.cwd);
      const tip = commit(repo, "VERSION", "1.0.0\n");
      await killedAt(["release", "finish"], repo, ref, where);
      expect(repo.remoteTip("release/1.0.0")).toBe(where === "remote" ? tip : null);
      sshForgeRemote(repo, "git@github.com:o/r.git");
      const runner = replayRunner({
        "GET user": fixture("github/user.json"),
        "GET repos/o/r": fixture("github/repo.json"),
        "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
        "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
        "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
        "graphql find": fixture("github/find-none.json"),
        "POST repos/o/r/pulls": JSON.stringify({
          number: 7,
          html_url: "https://github.com/o/r/pull/7",
          head: { ref: "release/1.0.0", sha: tip },
          base: { ref: "main" },
        }),
      } satisfies Record<string, Reply>);
      Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });
      const done = await run(["release", "finish"], repo.cwd);
      expect(done.code, done.text).toBe(0);
      expect(repo.remoteTip("release/1.0.0")).toBe(tip);
      expect(
        runner.calls.filter((call) => call.method === "POST" && call.endpoint.endsWith("/pulls")),
      ).toHaveLength(1);
      expect(rows(repo.cwd, "release.pr_opened")).toHaveLength(1);
    },
  );

for (const gone of [false, true])
  posix(
    `Given a github-flow release whose PR merged${gone ? " and whose branch is gone" : ""}, When finish runs again, Then it pushes nothing and names the command that tags the release`,
    async () => {
      const repo = setup("github-flow");
      await run(["release", "start", "1.0.0"], repo.cwd);
      commit(repo, "CHANGELOG.md", "# Changelog\n\n## [1.0.0]\n\n- the widget\n");
      repo.git("switch", "-q", "main");
      repo.git("merge", "-q", "--no-ff", "-m", "chore: merge", "release/1.0.0");
      repo.git("push", "-q", "origin", "main");
      if (gone) repo.git("branch", "-D", "release/1.0.0");
      const again = await run(["release", "finish", "1.0.0"], repo.cwd);
      expect(again.code).not.toBe(0);
      expect(repo.remoteTip("release/1.0.0")).toBeNull();
      paste(repo, again.json().unblock);
      expect(remoteTag(repo, "v1.0.0")).toBe(repo.remoteTip("main"));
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
