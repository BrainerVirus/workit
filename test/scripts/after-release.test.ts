// `bun run after-release` (#1398): what main lacks of the newest release, the
// roll with the manifests, and the branch it may replace. Temp repos with a
// bare origin; the push and the PR are the CLI's own verbs, tested there.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { SYNC_MANIFEST_PATHS } from "@/packages/workit-core/scripts/sync-release-manifests";
import { checkPrBody, resolvePrTemplate } from "@/packages/workit-core/src/core/pr-template";
import {
  behindRelease,
  bodyOf,
  bringUpToDate,
  ownRemoteTip,
  tryOut,
} from "@/scripts/after-release";
import { REPO_ROOT } from "@/test/shared/helpers/packages";

setDefaultTimeout(60_000);

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string => {
  const run = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
};
const changelog = (...entries: string[]) =>
  `# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n${entries.map((one) => `- ${one}\n`).join("")}`;

/** main at release 1.1.0, unrolled, its manifests at 1.0.0. */
const released = () => {
  const base = mkdtempSync(path.join(os.tmpdir(), "wk-after-release-"));
  roots.push(base);
  const root = path.join(base, "repo");
  mkdirSync(root);
  git(base, "init", "-q", "--bare", "origin.git");
  git(root, "init", "-q", "-b", "main");
  for (const [key, value] of [
    ["user.name", "t"],
    ["user.email", "t@t"],
    ["commit.gpgsign", "false"],
    ["core.hooksPath", path.join(base, "none")],
  ])
    git(root, "config", key, value);
  git(root, "remote", "add", "origin", path.join(base, "origin.git"));
  for (const file of SYNC_MANIFEST_PATHS) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), '{\n  "version": "1.0.0"\n}\n');
  }
  writeFileSync(path.join(root, "CHANGELOG.md"), changelog("shipped"));
  commit(root, "feat: shipped");
  git(root, "tag", "workit-dev-v1.1.0");
  git(root, "push", "-q", "origin", "main");
  git(root, "fetch", "-q", "origin");
  return root;
};
const commit = (root: string, subject: string) => {
  git(root, "add", "-A");
  git(root, "commit", "-q", "--allow-empty", "-m", subject);
};

test("Given main after a release and a newer entry, When it is brought up to date, Then the shipped entry is in the release, the newer one stays, the manifests follow, and a second look finds nothing", () => {
  const root = released();
  writeFileSync(path.join(root, "CHANGELOG.md"), changelog("newer", "shipped"));
  commit(root, "fix: newer");
  expect(behindRelease(root)).toEqual({ version: "1.1.0", entries: 1, manifests: true });

  expect(bringUpToDate(root, "1.1.0").toSorted()).toEqual(
    ["CHANGELOG.md", ...SYNC_MANIFEST_PATHS].toSorted(),
  );
  const [, unreleased, release] = readFileSync(path.join(root, "CHANGELOG.md"), "utf8").split(
    /^(?=## \[)/mu,
  );
  expect(unreleased).toBe("## [Unreleased]\n\n### Fixed\n\n- newer\n\n");
  expect(release).toMatch(/^## \[1\.1\.0\] - \d{4}-\d\d-\d\d\n\n### Fixed\n\n- shipped\n$/u);
  expect(behindRelease(root)).toBeNull();
});

test("Given a branch with only this command's commit, When it runs again, Then it may replace it; with anyone else's commit it refuses", () => {
  const root = released();
  const subject = "chore(release): bring main up to date with 1.1.0";
  expect(ownRemoteTip(root, "chore/after-1.1.0", subject)).toBeNull();
  git(root, "switch", "-q", "-c", "chore/after-1.1.0");
  commit(root, subject);
  git(root, "push", "-q", "origin", "HEAD");
  expect(ownRemoteTip(root, "chore/after-1.1.0", subject)).toBe(git(root, "rev-parse", "HEAD"));
  // Not pushed yet: still someone's work.
  commit(root, "test: follow the new version");
  expect(() => ownRemoteTip(root, "chore/after-1.1.0", subject)).toThrow(
    "test: follow the new version",
  );
});

test("Given an open branch and worktree for the release, When it is tried with --dry-run, Then neither is touched and nothing of the trial is left", () => {
  const root = released();
  const dir = path.join(path.dirname(root), "open");
  git(root, "worktree", "add", "-q", "-b", "chore/after-1.1.0", dir, "main");
  writeFileSync(path.join(dir, "mine.txt"), "not committed\n");
  const state = () => [
    git(root, "worktree", "list"),
    git(root, "for-each-ref"),
    git(dir, "status", "--porcelain"),
  ];
  const before = state();
  const seen: string[] = [];
  tryOut(root, "1.1.0", (at) => {
    seen.push(at);
    return bringUpToDate(at, "1.1.0");
  });
  expect(seen).toHaveLength(1);
  expect(seen[0]).not.toBe(dir);
  expect(state()).toEqual(before);
});

test("Given the release's own commands and scripts, Then its last step names the command, which exists", () => {
  const config = createRequire(import.meta.url)(path.join(REPO_ROOT, "release.config.cjs")) as {
    plugins: Array<string | [string, Record<string, unknown>]>;
  };
  const success = config.plugins.flatMap((one) =>
    Array.isArray(one) && one[1].successCmd ? [one[1].successCmd] : [],
  );
  expect(success).toEqual(["bun scripts/after-release.ts --summary"]);
  const summary = path.join(mkdtempSync(path.join(os.tmpdir(), "wk-summary-")), "summary.md");
  roots.push(path.dirname(summary));
  const run = spawnSync("bun", [path.join(REPO_ROOT, "scripts/after-release.ts"), "--summary"], {
    timeout: 60_000,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    env: { ...process.env, PATH: process.env.PATH ?? "", GITHUB_STEP_SUMMARY: summary },
  });
  expect(run.status).toBe(0);
  expect(readFileSync(summary, "utf8")).toContain("Run: `bun run after-release`");
  const { scripts } = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  expect(scripts["after-release"]).toBe("bun scripts/after-release.ts");
});

test("Given the PR text this command sends, When pr create holds it to this repository's template, Then nothing is unfilled", () => {
  const found = resolvePrTemplate(REPO_ROOT, "repo");
  if (!found.ok) throw new Error(found.reason);
  expect(found.template.enforced).toBe(true);
  expect(checkPrBody(bodyOf("1.1.0"), found.template)).toEqual({
    missingHeadings: [],
    leftComments: [],
  });
});
