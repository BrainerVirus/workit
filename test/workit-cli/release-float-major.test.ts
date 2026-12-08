import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { moveAliasTag } from "@/packages/workit-core/src/git/ops";
import { readLedger } from "@/packages/workit-core/src/ledger";
import { replayRunner } from "@/test/shared/helpers/forge-replay";
import {
  makeRemoteRepo,
  sshForgeRemote,
  withHome,
  type RemoteRepo,
} from "@/test/shared/helpers/git-remote";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

// A floating major tag (#1015, #650): `workit release tag v1.4.2
// --float-major` moves only refs/tags/v1 to the released v1.4.2 (with a
// lease on its old value) and never creates a forge release, and `workit git
// push --release v1` refuses an alias tag. A real checkout whose origin is a
// local bare repository behind a fake ssh; a replayed gh that must stay unused.

setDefaultTimeout(60_000);

let configDir = "";
let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-release-float-config-");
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

/**
 * github-flow: v1.3.0 and v1 on an older trunk commit, v1.4.2 on the trunk
 * tip, all on origin; a forge push URL behind a fake ssh.
 */
const floatRepo = (autonomy: Record<string, unknown>) => {
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const repo = makeRemoteRepo();
  repos.push(repo);
  const old = repo.git("rev-parse", "main");
  repo.git("tag", "-a", "v1.3.0", "-m", "Release v1.3.0", old);
  repo.git("tag", "-a", "v1", "-m", "v1", old);
  repo.write("feature.txt", "more\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "feat: more");
  const head = repo.git("rev-parse", "HEAD");
  repo.git("tag", "-a", "v1.4.2", "-m", "Release v1.4.2", head);
  repo.git("push", "-q", repo.bare, "main", "v1.3.0", "v1", "v1.4.2");
  repo.git("fetch", "-q", "origin");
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
        },
      ],
    }),
  );
  return { repo, old, head };
};

/** A replayed gh with no routes: any forge call is recorded and fails. */
const noForge = () => {
  const replay = replayRunner({});
  Object.assign(forgeDeps, { runner: replay, sleep: async () => {}, now: () => 0 });
  return replay.calls;
};

const remoteCommit = (repo: RemoteRepo, tag: string): string | null => {
  const exists = repo.git("--git-dir", repo.bare, "tag", "-l", tag);
  return exists ? repo.git("--git-dir", repo.bare, "rev-parse", `refs/tags/${tag}^{commit}`) : null;
};

const rows = (cwd: string, type: string) => {
  const ledger = readLedger(cwd);
  if (!ledger.ok) throw new Error(ledger.error);
  return ledger.value.rows.filter((row) => row.type === type);
};

test.skipIf(process.platform === "win32")(
  "Given v1.4.2 released on the trunk and v1 at v1.3.0, When workit release tag v1.4.2 --float-major runs with the release grant, Then origin's v1 points at v1.4.2, no forge release is created and one ledger row records from and to",
  async () => {
    const { repo, old, head } = floatRepo({ release: true });
    const calls = noForge();
    const done = await run(["release", "tag", "v1.4.2", "--float-major", "--json"], repo.cwd);
    expect(done.code, done.stdout + done.stderr).toBe(0);
    expect(remoteCommit(repo, "v1")).toBe(head);
    expect(remoteCommit(repo, "v1.4.2")).toBe(head);
    expect(remoteCommit(repo, "v1.3.0")).toBe(old);
    expect(calls).toEqual([]);
    expect(done.json().data).toMatchObject({ alias: "v1", tag: "v1.4.2", from: old, to: head });
    expect(rows(repo.cwd, "release.float_major")).toEqual([
      expect.objectContaining({ tag: "v1", release: "v1.4.2", from: old, to: head }),
    ]);
    expect(rows(repo.cwd, "release.forge_released")).toEqual([]);
    // Run again: v1 is already there, nothing is pushed or recorded.
    const again = await run(["release", "tag", "v1.4.2", "--float-major", "--json"], repo.cwd);
    expect(again.code, again.stdout + again.stderr).toBe(0);
    expect(again.json().data.moved).toBe(false);
    expect(rows(repo.cwd, "release.float_major")).toHaveLength(1);
  },
);

test.skipIf(process.platform === "win32")(
  "Given no v1 on origin yet, When --float-major runs, Then it creates v1 at the release",
  async () => {
    const { repo, head } = floatRepo({ release: true });
    repo.git("push", "-q", repo.bare, ":refs/tags/v1");
    noForge();
    const done = await run(["release", "tag", "v1.4.2", "--float-major", "--json"], repo.cwd);
    expect(done.code, done.stdout + done.stderr).toBe(0);
    expect(remoteCommit(repo, "v1")).toBe(head);
    expect(done.json().data.from).toBeNull();
  },
);

test.skipIf(process.platform === "win32")(
  "Given v1.5.0 tagged locally but not on origin, When --float-major runs, Then it refuses and v1 stays",
  async () => {
    const { repo, old } = floatRepo({ release: true });
    repo.git("tag", "-a", "v1.5.0", "-m", "Release v1.5.0", "HEAD");
    noForge();
    const refused = await run(["release", "tag", "v1.5.0", "--float-major", "--json"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json().error).toContain("not_released");
    expect(refused.json().unblock).toContain("workit release tag v1.5.0");
    expect(remoteCommit(repo, "v1")).toBe(old);
    expect(rows(repo.cwd, "release.float_major")).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "Given v1.5.0 on origin on a commit the trunk lacks, When --float-major runs, Then it refuses not_on_trunk and v1 stays",
  async () => {
    const { repo, old } = floatRepo({ release: true });
    repo.git("switch", "-qc", "side");
    repo.write("side.txt", "side\n");
    repo.git("add", "-A");
    repo.git("commit", "-qm", "feat: side");
    repo.git("tag", "-a", "v1.5.0", "-m", "Release v1.5.0", "HEAD");
    repo.git("push", "-q", repo.bare, "v1.5.0");
    noForge();
    const refused = await run(["release", "tag", "v1.5.0", "--float-major", "--json"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json().error).toContain("not_on_trunk");
    expect(remoteCommit(repo, "v1")).toBe(old);
  },
);

test.skipIf(process.platform === "win32")(
  "Given a prerelease v1.5.0-rc.1, When --float-major runs, Then it refuses: a floating major points at a full release",
  async () => {
    const { repo } = floatRepo({ release: true });
    noForge();
    const refused = await run(
      ["release", "tag", "v1.5.0-rc.1", "--float-major", "--json"],
      repo.cwd,
    );
    expect(refused.code, refused.stdout).toBe(2);
    expect(refused.json().error).toContain("--float-major");
  },
);

test.skipIf(process.platform === "win32")(
  "Given no release grant, When --float-major runs, Then it is refused naming the release grant and v1 stays",
  async () => {
    const { repo, old } = floatRepo({});
    const calls = noForge();
    const refused = await run(["release", "tag", "v1.4.2", "--float-major", "--json"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json().error).toContain("release");
    expect(refused.json().unblock).toContain("release");
    expect(calls).toEqual([]);
    expect(remoteCommit(repo, "v1")).toBe(old);
  },
);

test.skipIf(process.platform === "win32")(
  "Given --float-major with --wait or --at, When it runs, Then it is a usage error",
  async () => {
    const { repo } = floatRepo({ release: true });
    noForge();
    for (const extra of [["--wait"], ["--at", "HEAD"]]) {
      const refused = await run(
        ["release", "tag", "v1.4.2", "--float-major", ...extra, "--json"],
        repo.cwd,
      );
      expect(refused.code, refused.stdout).toBe(2);
    }
  },
);

for (const alias of ["v1", "v1.4"])
  test.skipIf(process.platform === "win32")(
    `Given a local alias tag ${alias}, When workit git push --release ${alias} runs, Then it refuses naming release tag --float-major and pushes nothing`,
    async () => {
      const { repo, old } = floatRepo({ release: true, pr: true });
      repo.git("tag", "-f", "-a", alias, "-m", alias, "HEAD");
      const calls = noForge();
      const refused = await run(["git", "push", "--release", alias, "--json"], repo.cwd);
      expect(refused.code, refused.stdout).toBe(3);
      expect(refused.json().error).toContain("alias_tag");
      expect(refused.json().unblock).toContain("workit release tag");
      expect(refused.json().unblock).toContain("--float-major");
      expect(calls).toEqual([]);
      expect(remoteCommit(repo, "v1")).toBe(old);
    },
  );

test.skipIf(process.platform === "win32")(
  "Given v1 moved on origin after it was read, When moveAliasTag pushes with the stale lease, Then it refuses alias_moved and v1 stays",
  () => {
    const { repo, old, head } = floatRepo({ release: true });
    const url = repo.git("remote", "get-url", "--push", "origin");
    for (const previous of [head, null]) {
      const moved = moveAliasTag(repo.cwd, {
        remote: "origin",
        rawUrl: url,
        alias: "v1",
        target: head,
        previous,
      });
      expect(moved.ok).toBe(false);
      if (!moved.ok) expect(moved.error).toContain("alias_moved");
      expect(remoteCommit(repo, "v1")).toBe(old);
    }
  },
);

test.skipIf(process.platform === "win32")(
  "Given workit release tag v1 without --float-major, When it runs, Then it refuses alias_tag naming --float-major and tags nothing",
  async () => {
    const { repo, old } = floatRepo({ release: true });
    repo.git("tag", "-d", "v1");
    noForge();
    const refused = await run(["release", "tag", "v1", "--json"], repo.cwd);
    expect(refused.code, refused.stdout).toBe(2);
    expect(refused.json().error).toContain("alias_tag");
    expect(refused.json().unblock).toBe("workit release tag v1.<minor>.<patch> --float-major");
    expect(repo.git("tag", "-l", "v1")).toBe("");
    expect(remoteCommit(repo, "v1")).toBe(old);
  },
);
