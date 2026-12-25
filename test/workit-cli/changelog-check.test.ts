// `workit changelog check` against a temp repo with real tags (#1398): a new
// entry under a shipped release is an error that names it, a corrected or
// moved-back entry is none, and a checkout without the tags never passes.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Io } from "@/packages/workit-cli/src/output";
import { run } from "@/packages/workit-cli/src/verbs/changelog";

let root = "";
const saved = { ...process.env };
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "wk-clcheck-"));
  writeFileSync(path.join(root, ".gitconfig"), "[user]\n\tname = t\n\temail = t@t\n");
  process.env.WORKIT_CONFIG = root;
  process.env.GIT_CONFIG_GLOBAL = path.join(root, ".gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});
afterEach(() => {
  for (const key of ["WORKIT_CONFIG", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"])
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  rmSync(root, { recursive: true, force: true });
});

const git = (...args: string[]) => {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
};
const write = (text: string) => writeFileSync(path.join(root, "CHANGELOG.md"), text);
const read = () => readFileSync(path.join(root, "CHANGELOG.md"), "utf8");

const OLD = "## [1.0.0] - 2026-01-01\n\n### Fixed\n\n- first\n";
const file = (unreleased: string, fixed: string[], added: string[] = ["- alpha"]) =>
  `# Changelog\n\n## [Unreleased]\n\n${unreleased}## [1.1.0] - 2026-02-01\n\n### Added\n\n${added.join("\n")}\n\n### Fixed\n\n${fixed.join("\n")}\n\n${OLD}`;

/** 1.0.0 and 1.1.0 are out; 1.1.0's tag still lists its entries under Unreleased, as Workit's do. */
const releases = () => {
  git("init", "-q", "-b", "main");
  git("config", "core.hooksPath", path.join(root, "none"));
  for (const [tag, text] of [
    ["v1.0.0", `# Changelog\n\n## [Unreleased]\n\n${OLD}`],
    [
      "v1.1.0",
      `# Changelog\n\n## [Unreleased]\n\n### Added\n\n- alpha\n\n### Fixed\n\n- beta\n- delta\n\n${OLD}`,
    ],
  ]) {
    write(text);
    git("add", "CHANGELOG.md");
    git("commit", "-q", "-m", tag);
    git("tag", tag);
  }
};

const check = async (...argv: string[]) => {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    cwd: root,
    env: process.env,
    json: false,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await run(["check", ...argv], io);
  return { code, stdout, stderr };
};

test("Given a new entry under a release whose tag does not have it, When it is checked, Then it fails naming the entry, its place and the command, and --fix moves it to its group in Unreleased", async () => {
  releases();
  write(file("", ["- beta", "- brand new", "- delta"]));
  const red = await check();
  expect(red.code).toBe(1);
  expect(red.stderr).toContain(
    'CHANGELOG.md:14 "brand new" is under [1.1.0], but release 1.1.0 does not have it. It belongs under [Unreleased], Fixed. Fix: workit changelog check --fix',
  );
  const fixed = await check("--fix");
  expect(fixed.code).toBe(0);
  expect(fixed.stdout).toBe('CHANGELOG.md: moved "brand new" from [1.1.0] to [Unreleased]\n');
  expect(read()).toBe(file("### Fixed\n\n- brand new\n\n", ["- beta", "- delta"]));
  expect((await check()).code).toBe(0);
});

test.each([
  ["a corrected first line", file("", ["- beta, in better words", "- delta"])],
  ["every entry corrected", file("", ["- beta!", "- delta!"], ["- alpha!"])],
  ["an entry moved back to Unreleased", file("### Fixed\n\n- delta\n\n", ["- beta"])],
  ["an entry moved to another group", file("", ["- beta"], ["- alpha", "- delta"])],
  ["a released entry taken out", file("", ["- beta"])],
  ["a new entry under Unreleased", file("### Fixed\n\n- new\n\n", ["- beta", "- delta"])],
])("Given %s, When it is checked, Then it passes", async (_name, text) => {
  releases();
  write(text);
  const result = await check();
  expect([result.code, result.stderr]).toEqual([0, ""]);
});

test("Given a correction and a new entry in one group, When it is checked, Then it fails naming both, and --fix leaves the choice to a person", async () => {
  releases();
  const text = file("", ["- beta, in better words", "- brand new", "- delta"]);
  write(text);
  const red = await check("--fix");
  expect(red.code).toBe(1);
  expect(red.stderr).toContain('"beta, in better words"');
  expect(red.stderr).toContain('"brand new"');
  expect(red.stderr).toContain("by hand");
  expect(read()).toBe(text);
});

test("Given text of a release that is still in Unreleased word for word, When it is checked, Then it fails, and --fix takes it out there", async () => {
  releases();
  const intro = "Read this first.\n\n";
  write(file(intro, ["- beta", "- delta"]).replace("### Added", `${intro}### Added`));
  git("commit", "-q", "-am", "rolled, wrong");
  git("tag", "-f", "v1.1.0");
  const red = await check();
  expect(red.code).toBe(1);
  expect(red.stderr).toContain('CHANGELOG.md:5 "Read this first." is under [Unreleased]');
  expect((await check("--fix")).code).toBe(0);
  expect(read().match(/Read this first/gu)).toHaveLength(1);
  expect(read()).toContain("## [1.1.0] - 2026-02-01\n\nRead this first.\n");
});

test("Given a checkout without the release tags, When it is checked, Then it fails and says how to get them", async () => {
  releases();
  write(file("", ["- beta", "- delta"]));
  git("tag", "-d", "v1.0.0", "v1.1.0");
  const result = await check("--tag-prefix", "v");
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("not checked");
  expect(result.stderr).toContain("git fetch origin 'refs/tags/v*:refs/tags/v*'");
});

test("Given a checkout that lacks only the newest release's tag, When it is checked, Then it fails naming that version", async () => {
  releases();
  write(file("", ["- beta", "- delta"]));
  git("tag", "-d", "v1.1.0");
  const result = await check("--tag-prefix", "v");
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("CHANGELOG.md:5 [1.1.0] has no release tag");
});

test("Given a changelog without any release, When it is checked, Then it passes without tags", async () => {
  git("init", "-q", "-b", "main");
  write("# Changelog\n\n## [Unreleased]\n\n### Added\n\n- alpha\n");
  expect((await check()).code).toBe(0);
});
