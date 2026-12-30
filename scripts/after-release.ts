#!/usr/bin/env bun
// After a release, `main` still lists the shipped entries under [Unreleased]
// and its manifests keep the older version, because a release writes nothing
// back (docs/agents/release.md). This one command brings both to main by PR:
//
//   bun run after-release             # roll, manifests, lockfile, budget, check, commit, push, PR
//   bun run after-release --dry-run   # what it would change; nothing is kept or sent
//   bun run after-release --check     # one warning when main is behind; always exit 0 (CI)
//   bun run after-release --summary   # the same into the release's job summary
//
// It works in its own worktree on the freshly fetched main, never in this
// checkout. Run it again when main moved on: it makes the branch again from the
// new main, so the PR cannot get old. It never replaces a commit that someone
// else put on that branch.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { TAG_PREFIX } from "../packages/workit-core/scripts/analyze-release-scope";
import { syncManifests } from "../packages/workit-core/scripts/sync-release-manifests";
import { findingLine, runChangelogCheck } from "../packages/workit-core/src/core/changelog-check";
import { compareVersions, runChangelogRoll } from "../packages/workit-core/src/core/changelog-roll";
import { worktreeRoot } from "../packages/workit-core/src/fanout";

const REPO = path.resolve(import.meta.dir, "..");
const COMMAND = "bun run after-release";
const TAGS = `+refs/tags/${TAG_PREFIX}*:refs/tags/${TAG_PREFIX}*`;

const subjectOf = (version: string): string =>
  `chore(release): bring main up to date with ${version}`;

/** Runs a command, its stderr shown; throws with what failed on a non-zero exit. */
const run = (cwd: string, cmd: string, args: string[], input?: string): string => {
  const done = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    input,
    maxBuffer: 64 * 1024 * 1024,
    // The push runs the repository's hooks.
    timeout: 600_000,
    killSignal: "SIGKILL",
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (done.status !== 0)
    throw new Error(
      `${cmd} ${args.slice(0, 4).join(" ")} failed: ${(done.stderr || done.stdout || String(done.error ?? "")).trim()}`,
    );
  return done.stdout;
};
const git = (cwd: string, ...args: string[]): string => run(cwd, "git", args).trim();

const newestRelease = (root: string): string | null =>
  git(root, "tag", "--list", `${TAG_PREFIX}*`)
    .split("\n")
    .map((tag) => tag.slice(TAG_PREFIX.length))
    .filter((version) => /^\d+\.\d+\.\d+$/u.test(version))
    .toSorted((a, b) => compareVersions(b, a))[0] ?? null;

export type Behind = { version: string; entries: number; manifests: boolean };

/** What the checkout at `root` lacks of the newest release here; null when nothing (or no tag). */
export function behindRelease(root: string): Behind | null {
  const version = newestRelease(root);
  if (version === null) return null;
  const roll = runChangelogRoll({ cwd: root, tagPrefix: TAG_PREFIX, write: false });
  const entries = roll.ok ? roll.moved.reduce((sum, one) => sum + one.entries, 0) : 0;
  const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
    version?: string;
  };
  const manifests = manifest.version !== version;
  return entries > 0 || manifests ? { version, entries, manifests } : null;
}

const behindLine = ({ version, entries, manifests }: Behind): string => {
  const parts = [
    ...(entries ? [`${entries} released changelog entries are still under [Unreleased]`] : []),
    ...(manifests ? ["the manifests have an older version"] : []),
  ];
  return `main is behind release ${version}: ${parts.join(", and ")}. Run: ${COMMAND}`;
};

/** Rolls, syncs and checks the checkout at `dir`; returns the files it changed. */
export function bringUpToDate(dir: string, version: string): string[] {
  const roll = runChangelogRoll({ cwd: dir, tagPrefix: TAG_PREFIX, write: true });
  if (!roll.ok) throw new Error([roll.error, ...roll.lines].join("\n"));
  syncManifests(dir, version);
  const check = runChangelogCheck({ cwd: dir, tagPrefix: TAG_PREFIX });
  if (!check.ok) throw new Error(check.error);
  if (check.findings.length)
    throw new Error(check.findings.map((one) => findingLine(check.path, one)).join("\n"));
  return git(dir, "diff", "--name-only").split("\n").filter(Boolean);
}

/**
 * The tip of `branch` on origin, or null; throws when the branch, there or
 * here, holds a commit this command did not make.
 */
export function ownRemoteTip(root: string, branch: string, subject: string): string | null {
  const tip = git(root, "ls-remote", "origin", `refs/heads/${branch}`).split(/\s/u)[0] || null;
  if (tip) git(root, "fetch", "--quiet", "origin", `refs/heads/${branch}`);
  const local = git(root, "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`);
  const others = [tip, local].flatMap((at) =>
    at
      ? git(root, "log", "--format=%h %s", `origin/main..${at}`)
          .split("\n")
          .filter((line) => line && !line.endsWith(` ${subject}`))
      : [],
  );
  if (others.length)
    throw new Error(
      `${branch} has commits that are not from this command (${[...new Set(others)].join("; ")}). Nothing was changed. Bring that branch up to date with: workit git rebase --onto origin/main`,
    );
  return tip;
}

/** The text of the PR; `pr create` holds it to this repository's template. */
export const bodyOf = (
  version: string,
): string => `Release ${version} is out, and a release writes nothing back to \`main\`: its changelog entries still stood under \`[Unreleased]\` or its manifests had an older version. This moves the entries to \`[${version}]\` and gives the manifests that version.

## Proof

\`${COMMAND}\` made this change on a fresh \`main\`. Before the commit it ran the changelog check against the release tags, which found nothing wrong, then \`bun install\` and \`bun run write:budget\`.

## Not tried

The command runs no test, build or package; CI does. Nobody read the moved entries one by one. If \`main\` moved on, run the command again.
`;

/** This checkout's own CLI on the worktree, so grants, hooks and the lease check apply. */
const workit = (dir: string, args: string[], input?: string): void => {
  const cli = path.join(REPO, "packages/workit-cli/src/main.ts");
  process.stdout.write(run(dir, "bun", [cli, "--cwd", dir, ...args], input));
};

function openPr(dryRun: boolean): void {
  git(REPO, "fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main", TAGS);
  const version = newestRelease(REPO);
  if (version === null) throw new Error(`no ${TAG_PREFIX}* release tag on origin`);
  const branch = `chore/after-${version}`;
  const subject = subjectOf(version);
  const dir = path.join(worktreeRoot(REPO), `after-${version}`);
  if (dryRun) return tryOut(REPO, version);
  const tip = ownRemoteTip(REPO, branch, subject);
  const before = git(REPO, "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`);
  // Without --force: a worktree with changes in it stays, and the command stops.
  if (existsSync(dir)) git(REPO, "worktree", "remove", dir);
  git(REPO, "worktree", "add", "--quiet", "--no-track", "-B", branch, dir, "origin/main");
  let committed = false;
  try {
    const files = changeAll(dir, version);
    if (files.length) workit(dir, ["git", "commit", "--message", subject, "--", ...files]);
    committed = files.length > 0;
  } finally {
    // Until the commit there is only this command's own work in it.
    if (!committed) {
      git(REPO, "worktree", "remove", "--force", dir);
      if (before) git(REPO, "branch", "--force", branch, before);
      else git(REPO, "branch", "-D", branch);
    }
  }
  if (!committed) return;
  workit(
    dir,
    tip
      ? ["git", "push", "--force-with-lease", "--expect", tip]
      : ["git", "push", "--set-upstream"],
  );
  workit(dir, ["pr", "create", "--title", subject, "--body-file", "-"], bodyOf(version));
  console.log(
    `next: workit ci wait --cwd ${dir}, then workit pr merge --cwd ${dir}. If main moved on before that: ${COMMAND}`,
  );
}

/** What the command would change, tried in a throwaway checkout: no branch or worktree of yours is touched. */
export function tryOut(
  root: string,
  version: string,
  change: (dir: string, version: string) => string[] = changeAll,
): void {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "workit-after-release-"));
  const dir = path.join(scratch, "main");
  try {
    git(root, "worktree", "add", "--quiet", "--detach", dir, "origin/main");
    const files = change(dir, version);
    if (files.length)
      console.log(`would change ${files.length} files on main:\n${git(dir, "diff", "--stat")}`);
  } finally {
    if (existsSync(dir)) git(root, "worktree", "remove", "--force", dir);
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Makes every change in `dir`; the files changed, none when there is nothing to do. */
function changeAll(dir: string, version: string): string[] {
  if (!behindRelease(dir)) {
    console.log(`main is up to date with release ${version}; nothing to do`);
    return [];
  }
  bringUpToDate(dir, version);
  // The lockfile names the workspace versions, and the hooks need the install.
  run(dir, "bun", ["install"]);
  run(dir, "bun", ["run", "write:budget"]);
  return git(dir, "diff", "--name-only").split("\n").filter(Boolean);
}

if (import.meta.main) {
  const [flag, ...extra] = process.argv.slice(2);
  const known = [undefined, "--dry-run", "--check", "--summary"];
  if (!known.includes(flag) || extra.length) {
    console.error(`usage: ${COMMAND} [--dry-run | --check | --summary]`);
    process.exit(2);
  }
  if (flag === "--check") {
    const behind = behindRelease(REPO);
    if (behind)
      console.log(`${process.env.GITHUB_ACTIONS ? "::warning::" : ""}${behindLine(behind)}`);
  } else if (flag === "--summary") {
    // Never fails a release that is already out. Its checkout is rolled and
    // bumped, so it says what main needs instead of reading it.
    const line = `Release ${newestRelease(REPO) ?? ""} is out. \`main\` still needs its changelog roll and manifests. Run: \`${COMMAND}\``;
    console.log(line);
    const file = process.env.GITHUB_STEP_SUMMARY;
    if (file) appendFileSync(file, `### Next step\n\n${line}\n`);
  } else
    try {
      openPr(flag === "--dry-run");
    } catch (error) {
      console.error(`after-release: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
}
