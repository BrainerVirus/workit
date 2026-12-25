// #1412: OpenCode waits for a hook's git 3 s a turn; a tool call is what the
// agent asked for and has git's normal limits.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { forgetGitDirs } from "@/packages/workit-core/src/git/facts";
import { callGit, gitStops } from "@/packages/workit-core/src/git/run";
import { hangGit, killGit, restoreGit, slowGit } from "@/test/shared/helpers/hung-git";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import { fakeHost } from "./fake-host";

setDefaultTimeout(spawnHeavyTimeout());
let host: Awaited<ReturnType<typeof fakeHost>>;
beforeEach(async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-oc-stopped-")));
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
      cwd: root,
      timeout: 60_000,
    });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "one");
  host = await fakeHost(root, "ses_lead", { providerID: "openai", id: "gpt-6" });
  forgetGitDirs();
});
afterEach(async () => {
  restoreGit();
  await host.stop();
  gitStops.clear();
});

test("Given a git that takes 2 s for each call, When the agent calls workit_context, Then all its calls are answered, though a hook in the same process has 3 s", async () => {
  const git = slowGit(2_000);
  expect(await host.tool("workit_context", { kind: "git" })).toMatchObject({
    ok: true,
    data: { context: { branch: "main" } },
  });
  expect(git.spent()).toBeGreaterThan(3_000);
  callGit("/", ["--version"]);
  callGit("/", ["--version"]);
  expect(callGit("/", ["--version"]).stopped).toBe(true);
});

test("Given a hook that spent its bound, When a tool call runs in the same turn, Then the call still has git's normal limits", async () => {
  hangGit();
  callGit("/", ["status"]);
  const git = slowGit(2_000);
  const answer = host.tool("workit_context", { kind: "git" });
  expect(await answer).toMatchObject({ ok: true });
  expect(git.spent()).toBeGreaterThan(3_000);
});

test("Given a git that never answers or is killed, When the agent calls workit_context, Then it is told busy and to call it again", async () => {
  const git = hangGit();
  const hung = await host.tool("workit_context", { kind: "git" });
  expect(hung).toMatchObject({ ok: false, code: "busy" });
  expect(hung.error).toContain("was stopped after 20 s");
  expect(hung.error).toContain("call it again");
  expect(git.calls).toHaveLength(1);
  killGit("SIGTERM");
  expect(await host.tool("workit_context", { kind: "git" })).toMatchObject({
    ok: false,
    code: "busy",
  });
});
