import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { runRelease } from "@/packages/workit-cli/src/verbs/release";
import { appendObserved, readLedger } from "@/packages/workit-core/src/ledger";
import { unfinishedStep } from "@/packages/workit-core/src/git/release";
import { publishedTag } from "@/packages/workit-core/src/ledger-queries";
import { fixture, replayRunner, type Call, type Reply } from "@/test/shared/helpers/forge-replay";
import {
  makeRemoteRepo,
  sshForgeRemote,
  withHome,
  type RemoteRepo,
} from "@/test/shared/helpers/git-remote";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

// #1197: `workit release retag <tag> <sha>|--head` moves a published release
// tag that went out on the wrong commit, only on the user's own yes at a
// terminal: the remote tag moves (leased, verified), the GitHub release is
// re-pointed and the ledger records the old and new commit. A real checkout
// whose origin is a local bare repository behind a fake ssh; replayed gh.

setDefaultTimeout(60_000);

let configDir = "";
let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-release-retag-config-");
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

const AGENT_VARS = new Set([
  "CLAUDECODE",
  "OPENCODE",
  "CURSOR_AGENT",
  "PI_CODING_AGENT",
  "AI_AGENT",
  "AGENT",
]);

const userEnv = () => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !AGENT_VARS.has(name) && !name.startsWith("CODEX_"),
    ),
  ),
  WORKIT_SESSION_ID: "user-1",
});

/** The user at their own terminal, typing `answer` at the prompt. */
const asUser = async (argv: string[], cwd: string, answer: string) => {
  let stdout = "";
  const io: Io = {
    json: true,
    cwd,
    env: userEnv(),
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  };
  const code = await withHome(configHome.home, () =>
    runRelease(["retag", ...argv], io, { interactive: () => true, ask: async () => answer }),
  );
  return { code, json: () => JSON.parse(stdout) };
};

/** An agent's shell (CLAUDECODE set). */
const asAgent = async (argv: string[], cwd: string) => {
  let stdout = "";
  const io: Partial<Io> = {
    cwd,
    env: { ...process.env, CLAUDECODE: "1", WORKIT_SESSION_ID: "author-1" },
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  };
  const code = await withHome(configHome.home, () =>
    main(["release", "retag", ...argv, "--json"], io),
  );
  return { code, json: () => JSON.parse(stdout) };
};

/**
 * github-flow, bare release tags: 1.1.0, then 1.2.0 published (annotated) on
 * the wrong commit; the right one landed on main after it.
 */
const wrongTag = () => {
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const repo = makeRemoteRepo();
  repos.push(repo);
  repo.git("tag", "1.1.0", "main");
  repo.write("wrong.txt", "wrong\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "chore: wrong");
  const wrong = repo.git("rev-parse", "HEAD");
  repo.git("tag", "-a", "1.2.0", "-m", "Release 1.2.0");
  repo.write("right.txt", "right\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "fix: right");
  const right = repo.git("rev-parse", "HEAD");
  repo.git("push", "-q", "origin", "main", "1.1.0", "1.2.0");
  sshForgeRemote(repo, "git@github.com:o/r.git");
  writeFileSync(
    path.join(configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${repo.root.replaceAll("\\", "/")}/**`,
          vcs: { provider: "github", account: "octo" },
        },
      ],
    }),
  );
  return { repo, wrong, right };
};

/** Replayed gh: identity, the release of 1.2.0 and its update; each body sent is kept. */
const forge = () => {
  const inputs: Array<{ endpoint: string; body: Record<string, string> }> = [];
  const routes: Record<string, Reply> = {
    "GET user": fixture("github/user.json"),
    "GET repos/o/r": fixture("github/repo.json"),
    "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
    "GET repos/o/r/releases/tags/1.2.0": JSON.stringify({
      id: 42,
      tag_name: "1.2.0",
      html_url: "https://github.com/o/r/releases/tag/1.2.0",
    }),
    "PATCH repos/o/r/releases/42": JSON.stringify({
      id: 42,
      html_url: "https://github.com/o/r/releases/tag/1.2.0",
    }),
  };
  const replay = replayRunner(routes);
  const runner = Object.assign(
    (...args: Parameters<typeof replay>) => {
      const result = replay(...args);
      const call = replay.calls.at(-1) as Call;
      if (args[2].input) inputs.push({ endpoint: call.endpoint, body: JSON.parse(args[2].input) });
      return result;
    },
    { calls: replay.calls },
  );
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });
  return { inputs };
};

const remoteCommit = (repo: RemoteRepo, tag: string) =>
  repo.git("ls-remote", "origin", `refs/tags/${tag}^{}`).split(/\s+/u)[0];

const retagRows = (cwd: string) => {
  const ledger = readLedger(cwd);
  if (!ledger.ok) throw new Error(ledger.error);
  return ledger.value.rows.filter((row) => row.type === "release.retagged");
};

test.skipIf(process.platform === "win32")(
  "Given a published release tag 1.2.0 on the wrong commit, When the user approves workit release retag 1.2.0 <sha>, Then the remote tag and the forge release point at it and the ledger records old and new",
  async () => {
    const { repo, wrong, right } = wrongTag();
    const replay = forge();
    const moved = await asUser(["1.2.0", right], repo.cwd, "1.2.0");
    expect(moved.code, JSON.stringify(moved.json())).toBe(0);
    expect(moved.json().data).toMatchObject({
      tag: "1.2.0",
      from: wrong,
      to: right,
      moved: true,
      annotated: true,
      forge: { repointed: true },
    });
    expect(remoteCommit(repo, "1.2.0")).toBe(right);
    // Still annotated, with its message.
    expect(repo.git("cat-file", "-t", "1.2.0")).toBe("tag");
    expect(repo.git("tag", "-l", "--format=%(contents:subject)", "1.2.0")).toBe("Release 1.2.0");
    expect(replay.inputs).toEqual([
      {
        endpoint: "repos/o/r/releases/42",
        body: { tag_name: "1.2.0", target_commitish: right },
      },
    ]);
    expect(retagRows(repo.cwd)).toEqual([
      expect.objectContaining({
        tag: "1.2.0",
        url: "git@github.com:o/r.git",
        from: wrong,
        to: right,
        forgeRepointed: true,
      }),
    ]);
    // Again: nothing to move.
    const again = await asUser(["1.2.0", "--head"], repo.cwd, "1.2.0");
    expect(again.code).toBe(0);
    expect(again.json().data.moved).toBe(false);
    const released = () => {
      const ledger = readLedger(repo.cwd);
      if (!ledger.ok) throw new Error(ledger.error);
      return ledger.value.rows.filter((row) => row.type === "released");
    };
    expect(released().at(-1)).toMatchObject({ tag: "1.2.0", version: "1.2.0", head: right });
  },
);

test.skipIf(process.platform === "win32")(
  "Given that tag, When an agent runs retag or the user does not type the tag, Then nothing moves and the agent is told the exact command to ask for",
  async () => {
    const { repo, wrong, right } = wrongTag();
    const replay = forge();
    const agent = await asAgent(["1.2.0", "--head"], repo.cwd);
    expect(agent.code).toBe(3);
    expect(agent.json().error).toContain("approval_refused: nothing moved");
    expect(agent.json().unblock).toBe(
      `ask the user to run in a terminal outside the agent host: workit release retag --cwd ${repo.cwd} 1.2.0 ${right}`,
    );
    const declined = await asUser(["1.2.0", right], repo.cwd, "no");
    expect(declined.code).toBe(3);
    expect(declined.json().error).toContain("retag not approved");
    expect(remoteCommit(repo, "1.2.0")).toBe(wrong);
    expect(repo.git("rev-parse", "1.2.0^{commit}")).toBe(wrong);
    expect(replay.inputs).toEqual([]);
    expect(retagRows(repo.cwd)).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "Given that repo, When retag names an alias tag, an unpublished tag or a commit off the release branch, Then each is refused before asking",
  async () => {
    const { repo, wrong } = wrongTag();
    forge();
    repo.git("tag", "1.2", "main");
    repo.git("push", "-q", "origin", "1.2");
    const alias = await asUser(["1.2", "--head"], repo.cwd, "1.2");
    expect(alias.code).toBe(3);
    expect(alias.json().error).toContain("alias_tag");
    expect(alias.json().unblock).toContain("workit release tag 1.<minor>.<patch> --float-major");
    const unpublished = await asUser(["1.3.0", "--head"], repo.cwd, "1.3.0");
    expect(unpublished.json().error).toContain("not_published");
    repo.git("switch", "-q", "-c", "feature/x");
    repo.write("x.txt", "x\n");
    repo.git("add", "-A");
    repo.git("commit", "-qm", "feat: x");
    const off = await asUser(["1.2.0", "--head"], repo.cwd, "1.2.0");
    expect(off.code).toBe(3);
    expect(off.json().error).toContain("not_on_release_branch");
    expect(remoteCommit(repo, "1.2.0")).toBe(wrong);
    const missing = await asUser(["1.2.0"], repo.cwd, "1.2.0");
    expect(missing.code).toBe(2);
  },
);

test.skipIf(process.platform === "win32")(
  "Given an approved retag whose push the remote took but whose answer was lost, When the same retag runs again, Then the forge release is re-pointed and the move recorded, without a second question; after that nothing moves",
  async () => {
    const { repo, wrong, right } = wrongTag();
    const replay = forge();
    // The transport delivers the push, then fails: the verb cannot tell it landed.
    const ssh = path.join(repo.root, "fake-ssh");
    const good = readFileSync(ssh, "utf8");
    writeFileSync(ssh, good.replace(/exec (git receive-pack '[^']+')/u, "$1; exit 1"));
    const lost = await asUser(["1.2.0", right], repo.cwd, "1.2.0");
    expect(lost.code).not.toBe(0);
    writeFileSync(ssh, good);
    expect(remoteCommit(repo, "1.2.0")).toBe(right);
    expect(unfinishedStep(repo.cwd, "retag", { tag: "1.2.0" })?.head).toBe(right);
    expect(replay.inputs).toEqual([]);
    const again = await asUser(["1.2.0", right], repo.cwd, "not asked");
    expect(again.code, JSON.stringify(again.json())).toBe(0);
    expect(again.json().data).toMatchObject({ from: wrong, to: right, forge: { repointed: true } });
    expect(replay.inputs).toHaveLength(1);
    expect(retagRows(repo.cwd)).toEqual([
      expect.objectContaining({ from: wrong, to: right, forgeRepointed: true }),
    ]);
    expect(repo.git("rev-parse", "1.2.0^{commit}")).toBe(right);
    const third = await asUser(["1.2.0", right], repo.cwd, "not asked");
    expect(third.json().data.moved).toBe(false);
    expect(replay.inputs).toHaveLength(1);
  },
);

test.skipIf(process.platform === "win32")(
  "Given that lost answer and a local tag the user moved since, When the retag runs again, Then it finishes and the user's local tag stays",
  async () => {
    const { repo, right } = wrongTag();
    forge();
    const ssh = path.join(repo.root, "fake-ssh");
    const good = readFileSync(ssh, "utf8");
    writeFileSync(ssh, good.replace(/exec (git receive-pack '[^']+')/u, "$1; exit 1"));
    expect((await asUser(["1.2.0", right], repo.cwd, "1.2.0")).code).not.toBe(0);
    writeFileSync(ssh, good);
    repo.git("tag", "-f", "-a", "1.2.0", "-m", "MY OWN TAG", "1.1.0");
    const mine = repo.git("rev-parse", "1.2.0");
    const again = await asUser(["1.2.0", right], repo.cwd, "not asked");
    expect(again.code, JSON.stringify(again.json())).toBe(0);
    expect(repo.git("rev-parse", "1.2.0")).toBe(mine);
  },
);

for (const [why, args] of [
  ["the remote refuses the push", null],
  ["the local tag cannot be written", "lock"],
] as const)
  test.skipIf(process.platform === "win32")(
    `Given an approved retag that fails because ${why}, When the tag is withdrawn later, Then its commit is still known, and the retag can run again`,
    async () => {
      const { repo, wrong, right } = wrongTag();
      forge();
      const url = "git@github.com:o/r.git";
      appendObserved(repo.cwd, {
        type: "release.pushed",
        actor: { session: "user-1", host: null, source: "test" } as never,
        remote: "origin",
        url,
        refs: [{ ref: "refs/tags/1.2.0", sha: wrong, previous: null, pushed: true }],
      });
      const lock = path.join(repo.cwd, ".git/refs/tags/1.2.0.lock");
      const hook = path.join(repo.bare, "hooks", "pre-receive");
      if (args === "lock") writeFileSync(lock, "");
      else {
        mkdirSync(path.dirname(hook), { recursive: true });
        writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      }
      expect((await asUser(["1.2.0", right], repo.cwd, "1.2.0")).code).not.toBe(0);
      expect(remoteCommit(repo, "1.2.0")).toBe(wrong);
      expect(publishedTag(repo.cwd, "1.2.0", url)).toEqual({ commit: wrong });
      rmSync(args === "lock" ? lock : hook);
      const again = await asUser(["1.2.0", right], repo.cwd, "1.2.0");
      expect(again.code, JSON.stringify(again.json())).toBe(0);
      expect(publishedTag(repo.cwd, "1.2.0", url)).toEqual({ commit: right });
    },
  );

test.skipIf(process.platform === "win32")(
  "Given a connection that drops while the server still works on the push, When the tag moves after that, Then the retag is unfinished, not failed, and a rerun re-points the forge release",
  async () => {
    const { repo, right } = wrongTag();
    const replay = forge();
    const ssh = path.join(repo.root, "fake-ssh");
    const good = readFileSync(ssh, "utf8");
    // The answer never comes and the tag moves only after the client gave up.
    const later = path.join(repo.root, "later");
    writeFileSync(
      ssh,
      good.replace(/exec (git receive-pack '[^']+')/u, `touch '${later}'; exit 128`),
    );
    expect((await asUser(["1.2.0", right], repo.cwd, "1.2.0")).code).not.toBe(0);
    writeFileSync(ssh, good);
    expect(existsSync(later)).toBe(true);
    expect(unfinishedStep(repo.cwd, "retag", { tag: "1.2.0" })?.head).toBe(right);
    repo.git("push", "-q", "-f", repo.bare, `${right}:refs/tags/1.2.0`);
    const again = await asUser(["1.2.0", right], repo.cwd, "not asked");
    expect(again.code, JSON.stringify(again.json())).toBe(0);
    expect(again.json().data).toMatchObject({ to: right, moved: true });
    expect(replay.inputs).toHaveLength(1);
  },
);

test.skipIf(process.platform === "win32")(
  "Given a tag that somebody moves between the plan and the push, When the lease refuses the retag, Then it is recorded as failed",
  async () => {
    const { repo, right } = wrongTag();
    forge();
    const hook = path.join(repo.root, "hooks", "pre-push");
    mkdirSync(path.dirname(hook), { recursive: true });
    const base = repo.git("rev-parse", "1.1.0");
    writeFileSync(hook, `#!/bin/sh\ngit -C '${repo.bare}' update-ref refs/tags/1.2.0 ${base}\n`, {
      mode: 0o755,
    });
    const hooks = repo.git("rev-parse", "--git-path", "hooks");
    const own = path.resolve(repo.cwd, hooks, "pre-push");
    if (own !== hook) {
      mkdirSync(path.dirname(own), { recursive: true });
      writeFileSync(own, readFileSync(hook), { mode: 0o755 });
    }
    const out = await asUser(["1.2.0", right], repo.cwd, "1.2.0");
    expect(out.code).not.toBe(0);
    expect(unfinishedStep(repo.cwd, "retag", { tag: "1.2.0" })).toBeNull();
  },
);
