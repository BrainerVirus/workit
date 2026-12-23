// #1174: a repository whose release tags are bare versions (1.14.4, 2.0.0)
// and that configures no releaseTagPrefix. A raw push of a release tag, made
// or not yet made, is judged as a tag push with the repo's own tag shape,
// never by the branch allowed-pattern rule.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { detectedTagPrefix } from "@/packages/workit-core/src/core/branch-policy";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { tempRoot, withProtectedMain } from "./hook-fixtures";

setDefaultTimeout(process.platform === "win32" ? 60_000 : 30_000);

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => {
  const run = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 20_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
};

/** A Workit workspace on feature/x, tagged `tags`, with a bare local origin. */
const workspace = (tags: string[]) => {
  const root = tempRoot("workit-raw-git-tags-");
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-q", "--allow-empty", "-m", "init");
  git(root, "checkout", "-q", "-b", "feature/x");
  mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  for (const tag of tags) git(root, "tag", tag);
  const origin = path.join(root, "origin.git");
  git(root, "init", "-q", "--bare", origin);
  git(root, "remote", "add", "origin", origin);
  return root;
};

let sessions = 0;
const decision = (cwd: string, command: string) =>
  (
    dispatchHook(claudeCodeAdapter, {
      hook_event_name: "PreToolUse",
      session_id: `s-${++sessions}`,
      cwd,
      tool_name: "Bash",
      tool_input: { command },
    }).json as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    }
  ).hookSpecificOutput;
const denial = (cwd: string, command: string): string => {
  const out = decision(cwd, command);
  expect(out?.permissionDecision, command).toBe("deny");
  return String(out?.permissionDecisionReason);
};
const allowed = (cwd: string, command: string) =>
  expect(decision(cwd, command)?.permissionDecision, command).toBeUndefined();

test("Given tags 1.14.4 and 2.0.0, When the prefix is detected, Then it is empty; v tags or none give v", () => {
  expect(detectedTagPrefix(workspace(["1.14.4", "2.0.0"]))).toBe("");
  expect(detectedTagPrefix(workspace(["v1.0.0", "v1"]))).toBe("v");
  // The newest release-shaped tag decides: a repo that moved to bare tags.
  expect(detectedTagPrefix(workspace(["v1.9.0", "2.0.0"]))).toBe("");
  expect(detectedTagPrefix(workspace(["1.0.0", "v1.0.0"]))).toBe("v");
  expect(detectedTagPrefix(workspace(["nightly", "build-7"]))).toBeNull();
});

test("Given bare release tags and no releaseTagPrefix, When a raw push of a release tag runs, Then it is refused as a tag push naming the bare shape, never by the branch pattern", async () => {
  await withProtectedMain(() => {
    const root = workspace(["1.14.4", "2.0.0"]);
    git(root, "tag", "2.1.0");
    for (const command of [
      "git push origin 2.1.0",
      "git push origin refs/tags/2.1.0",
      // Not made yet: still a tag push, with the command that makes it.
      "git push origin 2.2.0",
    ]) {
      const reason = denial(root, command);
      expect(reason, command).toContain("bypasses the release grant");
      expect(reason, command).toContain(
        `workit git push --release ${command.split(" ").at(-1)?.replace("refs/tags/", "")}`,
      );
      expect(reason, command).toContain("(<version>");
      expect(reason, command).not.toContain("v<version>");
      expect(reason, command).not.toContain("allowed_pattern");
    }
    expect(denial(root, "git push origin 2.2.0")).toContain("git tag -a 2.2.0");
    expect(denial(root, "git push --tags")).toContain("workit git push --release <version>");
    // A branch name off the policy is still judged by it.
    expect(denial(root, "git push -u origin chore/x")).toContain(
      'allowed_pattern: branch "chore/x"',
    );
  });
});

test("Given a configured releaseTagPrefix, When a raw push of a tag runs, Then the configured shape wins over the detected one", async () => {
  await withProtectedMain((configDir) => {
    const root = workspace(["1.14.4", "2.0.0"]);
    writeFileSync(
      path.join(configDir, "workspaces.json"),
      JSON.stringify({
        workspaces: [
          { name: "w", glob: `${root.replaceAll("\\", "/")}/**`, releaseTagPrefix: "rel-" },
        ],
      }),
    );
    const reason = denial(root, "git push --tags");
    expect(reason).toContain("workit git push --release rel-<version>");
  });
});

// #1229: a fixture script ran `git push -q origin main --tags` in the real
// checkout and four test tags reached the real origin.
const SINGLE = "workit git push --release v<version>";

test("Given local tags, When a raw push would send all of them, Then it is refused and names the push of one tag, whatever else it is refused for", async () => {
  await withProtectedMain(() => {
    const root = workspace(["v1.0.0", "nightly"]);
    for (const command of [
      "git push --tags",
      "git push origin --tags",
      "git push --tag origin",
      "git push -q origin main --tags",
      "git push --mirror",
      "git push --mirror origin",
    ]) {
      const reason = denial(root, command);
      expect(reason, command).toContain(SINGLE);
      expect(reason, command).toContain("every local tag");
    }
  });
});

test("Given --follow-tags, When an annotated tag the push reaches is missing on the remote, Then it is refused naming the tag; once the remote has it, or it is out of reach, the push runs", async () => {
  await withProtectedMain(() => {
    const root = workspace(["light"]);
    const follow = "git push --follow-tags origin feature/x";
    // A lightweight tag never follows.
    allowed(root, follow);
    git(root, "tag", "-a", "nightly", "-m", "x");
    for (const command of [
      follow,
      "git push --follow-tags",
      "git push --follow-tags origin HEAD:feature/x",
    ]) {
      const reason = denial(root, command);
      expect(reason, command).toContain("nightly");
      expect(reason, command).toContain(SINGLE);
      expect(reason, command).not.toContain("light,");
    }
    allowed(root, `${follow} --no-follow-tags`);
    allowed(root, `${follow} --dry-run`);
    allowed(root, "git push origin feature/x");
    git(root, "push", "-q", "origin", "refs/tags/nightly");
    allowed(root, follow);
    // A tag on another branch is not reached by this push.
    git(root, "checkout", "-q", "-b", "feature/other");
    git(root, "commit", "-q", "--allow-empty", "-m", "other");
    git(root, "tag", "-a", "elsewhere", "-m", "x");
    git(root, "checkout", "-q", "feature/x");
    allowed(root, follow);
    expect(denial(root, "git push --follow-tags origin feature/other")).toContain("elsewhere");
  });
});
