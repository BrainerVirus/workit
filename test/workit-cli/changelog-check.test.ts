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

test("Given text of a release that is still in Unreleased word for word, When it is checked, Then it fails naming it, and --fix leaves it to a person", async () => {
  releases();
  const intro = "Read this first.\n\n";
  write(file(intro, ["- beta", "- delta"]).replace("### Added", `${intro}### Added`));
  git("commit", "-q", "-am", "rolled, wrong");
  git("tag", "-f", "v1.1.0");
  const red = await check();
  expect(red.code).toBe(1);
  expect(red.stderr).toContain('CHANGELOG.md:5 "Read this first." is under [Unreleased]');
  const before = read();
  expect((await check("--fix")).code).toBe(1);
  expect(read()).toBe(before);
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

/** Fails without the accepting line, passes with it and names the release, and --fix moves nothing. */
const needsAccepting = async (text: string, counts: string) => {
  write(text);
  const red = await check("--fix");
  expect(red.code).toBe(1);
  expect(read()).toBe(text);
  // The guide has the line; the output offers no way round the real fix.
  expect(red.stdout + red.stderr).not.toContain("<!--");
  const line = `<!-- corrected 1.1.0: ${counts} -->`;
  const heading = "## [1.1.0] - 2026-02-01\n";
  const accepted = text.replace(heading, `${heading}\n${line}\n`);
  write(accepted);
  const green = await check();
  expect(green).toMatchObject({ code: 0, stderr: "" });
  expect(green.stdout).toContain(`accepted as corrected: [1.1.0] (${counts})`);
  return { red, accepted };
};

test.each([
  ["an entry split in two", file("", ["- beta one", "- beta two", "- delta"]), "2 new, 1 gone"],
  [
    "an introduction written later",
    file("", ["- beta", "- delta"]).replace("### Added", "Read this.\n\n### Added"),
    "1 new, 0 gone",
  ],
  [
    "a corrected entry in another group",
    file("", ["- beta"], ["- alpha", "- delta, better"]),
    "1 new, 1 gone",
  ],
])(
  "Given %s, When it is checked, Then --fix moves nothing and the line of the guide accepts it",
  async (_name, text, counts) => {
    releases();
    await needsAccepting(text, counts);
  },
);

test("Given a released entry that was deleted and accepted, When a new entry lands in its group, Then the check still finds it", async () => {
  releases();
  const { red, accepted } = await needsAccepting(file("", ["- beta"]), "0 new, 1 gone");
  expect(red.stderr).toContain('"delta" (Fixed) was shipped in 1.1.0 and is no longer in the file');
  write(accepted.replace("- beta\n", "- beta\n- brand new\n"));
  const again = await check();
  expect(again.code).toBe(1);
  expect(again.stderr).toContain('"brand new" is under [1.1.0]');
});

test("Given an entry of an older release under a newer one, When it is checked, Then it fails naming the older one, and --fix moves it there", async () => {
  releases();
  write(
    file("", ["- beta", "- delta", "- first"]).replace(
      "### Fixed\n\n- first\n",
      "### Added\n\n- zero\n",
    ),
  );
  // 1.0.0 shipped both.
  const both = "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- zero\n\n### Fixed\n\n- first\n";
  const now = read();
  write(both);
  git("commit", "-q", "-am", "1.0.0 again");
  git("tag", "-f", "v1.0.0");
  write(`${both.replace("### Added", "### Added\n\n- alpha")}- beta\n- delta\n`);
  git("commit", "-q", "-am", "1.1.0 again");
  git("tag", "-f", "v1.1.0");
  write(now);
  const red = await check();
  expect(red.code).toBe(1);
  expect(red.stderr).toContain(
    '"first" is under [1.1.0], but release 1.0.0 shipped it. It belongs under [1.0.0], Fixed',
  );
  expect((await check("--fix")).code).toBe(0);
  expect(read()).toEndWith("### Added\n\n- zero\n\n### Fixed\n\n- first\n");
});

test("Given a release whose tag has no changelog, When it is checked, Then one clear line says so", async () => {
  releases();
  git("rm", "-q", "--cached", "CHANGELOG.md");
  git("commit", "-q", "-m", "no changelog");
  git("tag", "-f", "v1.1.0");
  const { red } = await needsAccepting(file("", ["- beta", "- delta"]), "3 new, 0 gone");
  expect(red.stderr).toContain(
    "the tag of release 1.1.0 has no CHANGELOG.md, so its entries cannot be compared",
  );
});

test("Given headings without brackets, When checked, Then they are read; and one in another form is named as unreadable", async () => {
  releases();
  const bare = (text: string) => text.replace(/^## \[(\d.*?)\]/gmu, "## $1");
  write(bare(file("", ["- beta", "- delta"])));
  expect((await check("--tag-prefix", "v")).code).toBe(0);
  write(bare(file("", ["- beta", "- brand new", "- delta"])));
  expect((await check("--tag-prefix", "v")).stderr).toContain('"brand new" is under [1.1.0]');
  write(file("", ["- beta"]).replace("## [1.1.0]", "## v1.1.0"));
  const odd = await check("--tag-prefix", "v");
  expect(odd.code).toBe(1);
  expect(odd.stderr).toContain("CHANGELOG.md:5: not checked: this release heading cannot be read");
  for (const heading of [
    "## Version 1.1.0",
    "## Release v1.1.0",
    "# pkg@1.1.0",
    "## [Version 1.1.0]",
  ]) {
    write(file("", ["- beta"]).replace("## [1.1.0]", heading));
    expect((await check("--tag-prefix", "v")).stderr).toContain("CHANGELOG.md:5: not checked");
  }
});
