// #1229: `workit git push` sends one branch, never a tag nobody named: not
// through a flag, and not through the user's push.followTags.
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { makeRemoteRepo, type RemoteRepo } from "@/test/shared/helpers/git-remote";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

setDefaultTimeout(60_000);

let configHome: ConfigHome;
let repo: RemoteRepo;
beforeAll(() => {
  configHome = useConfigHome("wk-push-tags-config-");
});
afterAll(() => configHome.restore());
afterEach(() => {
  rmSync(path.join(configHome.configDir, "config.json"), { force: true });
  repo.cleanup();
});

/** A clone on feature/x, one commit ahead, with an annotated tag the remote lacks. */
const setup = () => {
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  repo = makeRemoteRepo();
  repo.git("switch", "-q", "-c", "feature/x");
  repo.git("commit", "-q", "--allow-empty", "-m", "feat: x");
  repo.git("tag", "-a", "nightly", "-m", "x");
};

const push = async (...flags: string[]) => {
  let out = "";
  const code = await main(["git", "push", ...flags], {
    cwd: repo.cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "author-1" },
    stdout: (text) => void (out += text),
    stderr: (text) => void (out += text),
  });
  return { code, out };
};

test("Given push.followTags=true and an annotated tag on the branch, When workit git push runs, Then the branch is pushed and the tag is not", async () => {
  setup();
  repo.git("config", "push.followTags", "true");
  const { code, out } = await push();
  expect(code, out).toBe(0);
  expect(repo.git("ls-remote", "--heads", "origin", "feature/x")).toContain("refs/heads/feature/x");
  expect(repo.git("ls-remote", "--tags", "origin")).toBe("");
});

test("Given --tags, --tag, --mirror or --follow-tags, When workit git push runs, Then it pushes nothing and names the push of one tag", async () => {
  setup();
  for (const flag of ["--tags", "--tag", "--mirror", "--follow-tags"]) {
    const { code, out } = await push(flag);
    expect(code, flag).not.toBe(0);
    expect(out, flag).toContain("workit git push --release <tag>");
  }
  expect(repo.git("ls-remote", "origin", "feature/x", "nightly")).toBe("");
});
