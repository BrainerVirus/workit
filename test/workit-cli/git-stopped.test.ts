// #1412: with a git that never answers a verb ends at the first stopped call
// and says so, with no advice about a repository that nobody has read.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { forgetGitDirs } from "@/packages/workit-core/src/git/facts";
import { gitStops } from "@/packages/workit-core/src/git/run";
import { hangGit, killGit, restoreGit } from "@/test/shared/helpers/hung-git";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

setDefaultTimeout(spawnHeavyTimeout());
afterEach(() => {
  restoreGit();
  gitStops.clear();
});

const root = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-cli-stopped-"));
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: dir, timeout: 60_000 });
  forgetGitDirs();
  return dir;
};
const run = async (cwd: string, argv: string[]) => {
  let out = "";
  let err = "";
  const code = await main(argv, {
    cwd,
    stdout: (text) => void (out += text),
    stderr: (text) => void (err += text),
  });
  return { code, out, err };
};

test.each([
  [["git", "branch", "--kind", "feature", "--slug", "z"]],
  [["git", "commit", "-m", "feat: x", "--all"]],
  [["git", "push"]],
  [["pr", "status"]],
])(
  "Given a git that never answers, When workit %p runs, Then it ends after one call and says why",
  async (argv) => {
    const cwd = root();
    const git = hangGit();
    const { code, err } = await run(cwd, argv);
    expect(code).toBe(5);
    expect(git.calls).toHaveLength(1);
    expect(err).toContain("git did not answer in time");
    expect(err).toContain("the computer or the disk may be busy");
    expect(err).toContain("run the same command again");
    expect(err).not.toMatch(
      /not inside a git repository|HEAD is detached|add a remote|no remote/iu,
    );
  },
);

test("Given a git that something kills, When workit pr status runs, Then it ends there and gives no advice about remotes or time", async () => {
  const cwd = root();
  const git = killGit("SIGTERM");
  const { code, err } = await run(cwd, ["pr", "status"]);
  expect(code).toBe(5);
  expect(git.calls).toHaveLength(1);
  expect(err).toContain("was killed by SIGTERM");
  expect(err).not.toMatch(/in time|busy|add a remote|no remote/iu);
});

test("Given --json, When git never answers, Then stdout is one document that says it is unavailable", async () => {
  const cwd = root();
  hangGit();
  const { out } = await run(cwd, ["git", "branch", "feature/x", "--json"]);
  expect(JSON.parse(out)).toMatchObject({ ok: false, code: "unavailable" });
});

test("Given a git that never answers, When doctor runs, Then one row says so and the rest of the report is there", async () => {
  const cwd = root();
  const git = hangGit();
  const { out } = await run(cwd, ["doctor", "--json"]);
  const { checks } = JSON.parse(out) as { checks: Array<{ id: string; status: string }> };
  expect(checks.filter(({ id }) => id === "git_answers")).toHaveLength(1);
  expect(checks.length).toBeGreaterThan(5);
  expect(git.calls.length).toBeLessThanOrEqual(1);
});

test("Given WORKIT_WORKSPACE_NAME is set and git hangs during checkout probing, When workit git push runs, Then it exits 5 saying git did not answer instead of could not tell what checkout or grant_required", async () => {
  const cwd = root();
  hangGit();
  let out = "";
  let err = "";
  const code = await main(["git", "push"], {
    cwd,
    env: {
      ...process.env,
      PATH: process.env.PATH ?? "",
      WORKIT_WORKSPACE_NAME: "acme",
    },
    stdout: (text) => void (out += text),
    stderr: (text) => void (err += text),
  });
  expect(code).toBe(5);
  expect(err).toContain("git did not answer in time");
  expect(err).not.toContain("could not tell what checkout");
  expect(err).not.toContain("grant_required");
  expect(out).toBe("");
});
