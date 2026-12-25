// The changelog roll in core (`workit changelog roll|release`): entries move
// to the first tag whose changelog holds them, a release takes the rest, and a
// result that would double or drop text is never written. Temp repos with real
// tags and an empty global git config.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type Exec,
  gitExec,
  inferTagPrefix,
  parseGroups,
  releaseBlock,
  rollChangelog,
  runChangelogRoll,
  tagSnapshots,
  versionNotes,
} from "@/packages/workit-core/src/core/changelog-roll";
import { mergeReleaseBody } from "@/packages/workit-core/src/core/release-tag";

const HEAD = `# Changelog

Intro.

## [Unreleased]
`;
const TAIL = `## [0.1.0] - 2026-01-01

### Added

- Origin.

[Unreleased]: https://github.com/acme/widget/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/acme/widget/releases/tag/v0.1.0
`;
const ALPHA = "- Alpha: added before 2.10.0, rewrapped after it shipped.";
const ALPHA_REWRAPPED = "- Alpha: added before 2.10.0, rewrapped\n  after it shipped.";
const BETA = "- Beta: fixed before 2.11.0.";
const GAMMA = "- Gamma: added after 2.11.0.";

const changelog = (added: string[], fixed: string[]): string =>
  [
    HEAD,
    ...(added.length ? [`### Added\n\n${added.join("\n")}\n`] : []),
    ...(fixed.length ? [`### Fixed\n\n${fixed.join("\n")}\n`] : []),
    TAIL,
  ].join("\n");

/** Alpha ships in 2.10.0, Beta in 2.11.0; Alpha is rewrapped and Gamma added after. */
const HISTORY = [
  { text: changelog([ALPHA], []), tag: "v2.10.0", date: "2026-02-01" },
  { text: changelog([ALPHA], [BETA]), tag: "v2.11.0", date: "2026-03-01" },
  { text: changelog([GAMMA, ALPHA_REWRAPPED], [BETA]), date: "2026-03-05" },
];

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** One commit: `text` (null deletes the file), tagged `tag` (annotated when asked). */
interface Step {
  text: string | Buffer | null;
  tag?: string;
  annotated?: boolean;
  date: string;
}

function makeRepo(history: Step[], file = "CHANGELOG.md") {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-clroll-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const globalConfig = path.join(root, ".gitconfig");
  writeFileSync(globalConfig, "");
  const cwd = path.join(root, "repo");
  const git = (args: string[], date = "2026-01-01"): void => {
    const run = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: globalConfig,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_DATE: `${date}T12:00:00Z`,
        GIT_COMMITTER_DATE: `${date}T12:00:00Z`,
      },
    });
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  };
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  git(["init", "-q", "-b", "main"]);
  for (const [key, value] of [
    ["user.name", "t"],
    ["user.email", "t@t"],
    ["commit.gpgsign", "false"],
    ["tag.gpgsign", "false"],
    ["core.hooksPath", path.join(root, "no-hooks")],
  ])
    git(["config", key, value]);
  for (const step of history) {
    if (step.text === null) rmSync(path.join(cwd, file), { force: true });
    else writeFileSync(path.join(cwd, file), step.text);
    git(["add", "-A", "--", file]);
    git(["commit", "-q", "--allow-empty", "-m", "docs: changelog"], step.date);
    if (step.tag)
      git(step.annotated ? ["tag", "-a", "-m", step.tag, step.tag] : ["tag", step.tag], step.date);
  }
  const read = () => readFileSync(path.join(cwd, file), "utf8");
  return { cwd, read };
}

const ROLLED = `# Changelog

Intro.

## [Unreleased]

### Added

- Gamma: added after 2.11.0.

## [2.11.0] - 2026-03-01

### Fixed

- Beta: fixed before 2.11.0.

## [2.10.0] - 2026-02-01

### Added

- Alpha: added before 2.10.0, rewrapped
  after it shipped.

## [0.1.0] - 2026-01-01

### Added

- Origin.

[Unreleased]: https://github.com/acme/widget/compare/v2.11.0...HEAD
[2.11.0]: https://github.com/acme/widget/compare/v2.10.0...v2.11.0
[2.10.0]: https://github.com/acme/widget/releases/tag/v2.10.0
[0.1.0]: https://github.com/acme/widget/releases/tag/v0.1.0
`;

test("Given entries added before 2.10.0, before 2.11.0 and after, When rolled, Then each lands under the first tag holding it, the later one stays, and a second roll changes nothing", () => {
  const repo = makeRepo(HISTORY);
  const first = runChangelogRoll({ cwd: repo.cwd, tagPrefix: "v", write: true });
  expect(first.ok && first.moved).toEqual([
    { version: "2.11.0", entries: 1 },
    { version: "2.10.0", entries: 1 },
  ]);
  expect(repo.read()).toBe(ROLLED);
  const second = runChangelogRoll({ cwd: repo.cwd, tagPrefix: "v", write: true });
  expect(second.ok && second.changed).toBe(false);
  expect(repo.read()).toBe(ROLLED);
});

test("Given tags under another prefix, When rolled with the repo's prefix, Then their links use it and tags of other prefixes are ignored", () => {
  const repo = makeRepo([
    { text: changelog([ALPHA], []), tag: "pkg-v1.0.0", date: "2026-02-01" },
    { text: changelog([ALPHA, GAMMA], []), tag: "v9.0.0", date: "2026-02-02" },
    { text: changelog([ALPHA, GAMMA, BETA], []), date: "2026-02-03" },
  ]);
  runChangelogRoll({ cwd: repo.cwd, tagPrefix: "pkg-v", write: true });
  const text = repo.read();
  expect(text).toContain(
    `## [Unreleased]\n\n### Added\n\n${GAMMA}\n${BETA}\n\n## [1.0.0] - 2026-02-01\n\n### Added\n\n${ALPHA}\n`,
  );
  expect(text).toContain(
    "[Unreleased]: https://github.com/acme/widget/compare/pkg-v1.0.0...HEAD\n[1.0.0]: https://github.com/acme/widget/releases/tag/pkg-v1.0.0\n",
  );
});

test("Given two [Unreleased] entries that start alike, Then each is matched on its whole text", () => {
  const shared = `- ${"Same start ".repeat(10)}`;
  const repo = makeRepo([
    { text: changelog([`${shared}shipped.`], []), tag: "v2.10.0", date: "2026-02-01" },
    { text: changelog([`${shared}shipped.`, `${shared}not yet.`], []), date: "2026-02-02" },
  ]);
  runChangelogRoll({ cwd: repo.cwd, tagPrefix: "v", write: true });
  const [unreleased = "", released = ""] = repo.read().split("## [2.10.0]");
  expect(unreleased).toContain("not yet.");
  expect(unreleased).not.toContain("shipped.");
  expect(released).toContain("shipped.");
});

test("Given a shipped introduction and the next one beside it in either order, When rolled, Then only the shipped one goes to its release and both keep their paragraphs", () => {
  const old = "Read this.\n\n![A picture](a.webp)";
  const file = (intro: string) => `# C\n\n## [Unreleased]\n\n${intro}\n\n### Added\n\n- alpha\n`;
  const shipped = file(old);
  const exec: Exec = (_cmd, args) => (args[0] === "for-each-ref" ? "v1.0.0\t2026-01-01" : shipped);
  const snapshots = tagSnapshots(exec, "v");
  for (const intro of [`${old}\n\nNext, read that.`, `Next, read that.\n\n${old}`])
    expect(rollChangelog(file(intro), { snapshots, tagPrefix: "v" }).text).toBe(
      `# C\n\n## [Unreleased]\n\nNext, read that.\n\n## [1.0.0] - 2026-01-01\n\n${old}\n\n### Added\n\n- alpha\n`,
    );
});

test("Given a release of the rest, Then the new section holds them, the notes are its groups, and without write nothing changes on disk", () => {
  const repo = makeRepo(HISTORY);
  const before = repo.read();
  const dry = runChangelogRoll({
    cwd: repo.cwd,
    tagPrefix: "v",
    write: false,
    release: { version: "2.12.0", date: "2026-04-01" },
  });
  expect(dry.ok && dry.written).toBe(false);
  expect(repo.read()).toBe(before);
  expect(dry.ok && dry.notes).toBe(`### Added\n\n${GAMMA}\n`);

  const done = runChangelogRoll({
    cwd: repo.cwd,
    tagPrefix: "v",
    write: true,
    release: { version: "2.12.0", date: "2026-04-01" },
  });
  expect(done.ok && done.written).toBe(true);
  const text = repo.read();
  expect(text).toContain(
    `## [Unreleased]\n\n## [2.12.0] - 2026-04-01\n\n### Added\n\n${GAMMA}\n\n## [2.11.0] - 2026-03-01`,
  );
  expect(text).toContain(
    "[Unreleased]: https://github.com/acme/widget/compare/v2.12.0...HEAD\n[2.12.0]: https://github.com/acme/widget/compare/v2.11.0...v2.12.0\n",
  );
  expect(versionNotes(text, "2.10.0")).toBe(`### Added\n\n${ALPHA_REWRAPPED}\n`);
  expect(versionNotes(text, "9.9.9")).toBe("");
});

test("Given an [Unreleased] entry its release's section already holds, When rolled, Then it is refused with the line named and nothing is written", () => {
  const released = changelog([], [BETA]).replace(
    TAIL,
    `## [2.11.0] - 2026-03-01\n\n### Fixed\n\n${BETA}\n\n${TAIL}`,
  );
  const repo = makeRepo([
    { text: changelog([], [BETA]), tag: "v2.11.0", date: "2026-03-01" },
    { text: released, date: "2026-03-02" },
  ]);
  const run = runChangelogRoll({ cwd: repo.cwd, tagPrefix: "v", write: true });
  expect(run.ok).toBe(false);
  expect(!run.ok && run.lines).toEqual(["  CHANGELOG.md:9 is already under [2.11.0]"]);
  expect(repo.read()).toBe(released);
});

test("Given a changelog below the repo root, When rolled from the root with its path, Then the tags' copies of that path decide", () => {
  const file = path.join("packages", "a", "CHANGELOG.md");
  const repo = makeRepo(HISTORY, file);
  const run = runChangelogRoll({ cwd: repo.cwd, path: file, tagPrefix: "v", write: true });
  expect(run.ok && run.tags).toBe(2);
  expect(repo.read()).toBe(ROLLED);
});

test("Given a CRLF changelog, When rolled, Then the written file keeps CRLF line endings", () => {
  const crlf = (text: string) => text.replace(/\n/g, "\r\n");
  const repo = makeRepo(HISTORY.map((step) => ({ ...step, text: crlf(step.text) })));
  runChangelogRoll({ cwd: repo.cwd, tagPrefix: "v", write: true });
  expect(repo.read()).toBe(crlf(ROLLED));
});

test("Given no changelog file, Then the run fails as not found", () => {
  const repo = makeRepo([]);
  const run = runChangelogRoll({ cwd: repo.cwd, tagPrefix: "v", write: true });
  expect(run).toMatchObject({ ok: false, code: "not_found", path: "CHANGELOG.md" });
});

test.skipIf(process.platform === "win32")(
  "Given a CRLF changelog with mode 0640, When rolled, Then it is replaced by a rename that keeps the mode and CRLF and leaves no temp file",
  () => {
    const crlf = (text: string) => text.replace(/\n/g, "\r\n");
    const repo = makeRepo(HISTORY.map((step) => ({ ...step, text: crlf(step.text) })));
    const file = path.join(repo.cwd, "CHANGELOG.md");
    chmodSync(file, 0o640);
    const inode = statSync(file).ino;
    runChangelogRoll({ cwd: repo.cwd, tagPrefix: "v", write: true });
    expect(repo.read()).toBe(crlf(ROLLED));
    expect(statSync(file).mode & 0o777).toBe(0o640);
    // A new inode: the file was renamed into place, never truncated and rewritten.
    expect(statSync(file).ino).not.toBe(inode);
    expect(readdirSync(repo.cwd).filter((name) => name.includes(".tmp"))).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "Given CHANGELOG.md is a symlink, When rolled, Then the file it points at is rewritten and the link stays",
  () => {
    const repo = makeRepo(HISTORY);
    const real = path.join(repo.cwd, "docs-CHANGELOG.md");
    writeFileSync(real, repo.read());
    rmSync(path.join(repo.cwd, "CHANGELOG.md"));
    symlinkSync("docs-CHANGELOG.md", path.join(repo.cwd, "CHANGELOG.md"));
    const run = runChangelogRoll({ cwd: repo.cwd, tagPrefix: "v", write: true });
    expect(run.ok && run.written).toBe(true);
    expect(readFileSync(real, "utf8")).toBe(ROLLED);
  },
);

test("Given a changelog with no [Unreleased] section, Then the run reports it missing and writes nothing", () => {
  const text = TAIL;
  const repo = makeRepo([{ text, tag: "v0.1.0", date: "2026-01-01" }]);
  const run = runChangelogRoll({
    cwd: repo.cwd,
    tagPrefix: "v",
    write: true,
    release: { version: "0.2.0", date: "2026-02-01" },
  });
  expect(run).toMatchObject({ ok: true, unreleased: false, changed: false, written: false });
  expect(repo.read()).toBe(text);
});

test("Given a tag prefix with glob characters, Then for-each-ref gets them escaped and only that literal prefix's tags count", () => {
  const seen: string[][] = [];
  const exec: Exec = (_cmd, args) => {
    seen.push(args);
    return args[0] === "for-each-ref"
      ? "rel*v1.0.0\t2026-01-01\nrelXv1.1.0\t2026-01-02\n"
      : "# Changelog\n";
  };
  const snapshots = tagSnapshots(exec, "rel*v");
  expect(seen[0]?.at(-1)).toBe("refs/tags/rel\\*v*");
  expect(snapshots.map((s) => s.tag)).toEqual(["rel*v1.0.0"]);
  tagSnapshots(exec, "a?b[c]\\");
  expect(seen.at(-1)?.at(-1)).toBe("refs/tags/a\\?b\\[c]\\\\*");
});

test("Given --notes-format github, Then the notes are the release's groups between its tag's markers", () => {
  const repo = makeRepo(HISTORY);
  const run = runChangelogRoll({
    cwd: repo.cwd,
    tagPrefix: "v",
    write: false,
    release: { version: "2.12.0", date: "2026-03-06" },
    notesFormat: "github",
  });
  expect(run.ok && run.notes).toBe(
    `<!-- workit:changelog v2.12.0 -->\n### Added\n\n${GAMMA}\n<!-- /workit:changelog -->\n`,
  );
});

test("Given entries longer than the cap, Then the release block keeps those that fit and ends with the compare link", () => {
  const entries = Array.from({ length: 50 }, (_, i) => `- Entry ${i} ${"x".repeat(90)}`);
  const groups = parseGroups(["### Added", "", ...entries]);
  const more = "the full comparison [a...b](https://github.com/acme/widget/compare/a...b)";
  const block = releaseBlock(groups, { tag: "v1.0.0", cap: 1000, more });
  expect(block.length).toBeLessThanOrEqual(1000);
  expect(block).toStartWith("<!-- workit:changelog v1.0.0 -->\n### Added\n\n- Entry 0 ");
  expect(block).not.toContain("- Entry 49 ");
  expect(block).toEndWith(`not listed here; see ${more}._\n<!-- /workit:changelog -->`);
  // No room even for the closing line: no block rather than an oversized body.
  expect(releaseBlock(groups, { tag: "v1.0.0", cap: 100, more })).toBe("");
});

// --- release bodies: one block, legacy markers included ------------------------------

const NEW = "<!-- workit:changelog v1.2.3 -->\n- new\n<!-- /workit:changelog -->";
const LEGACY = "<!-- workit:changelog:start -->\n- old\n<!-- workit:changelog:end -->";
const merged = (body: string, block = NEW): string => {
  const result = mergeReleaseBody(body, "v1.2.3", block);
  if (!result.ok) throw new Error(result.error);
  return result.data;
};

test("Given a body with a legacy block, When merged, Then the new block takes its place and a second merge changes nothing", () => {
  const body = `${LEGACY}\n\n## [1.2.3]\n\n* a`;
  const once = merged(body);
  expect(once).toBe(`${NEW}\n\n## [1.2.3]\n\n* a`);
  expect(merged(once)).toBe(once);
});

test("Given a body with both a legacy and a current block, When merged, Then exactly one block is left, at the first one's place", () => {
  const once = merged(`${LEGACY}\n\n## [1.2.3]\n\n${NEW.replace("new", "older")}\n\n* a`);
  expect(once).toBe(`${NEW}\n\n## [1.2.3]\n\n* a`);
  expect(once.split("workit:changelog").length - 1).toBe(2);
  expect(merged(once)).toBe(once);
});

test("Given an empty block, When merged, Then every old block is removed", () => {
  expect(merged(`${LEGACY}\n\n## [1.2.3]\n\n* a\n`, "")).toBe("## [1.2.3]\n\n* a");
});

test("Given a legacy start marker without its end, When merged, Then it is refused naming the legacy end marker", () => {
  const result = mergeReleaseBody("<!-- workit:changelog:start -->\n- old\n\n* a", "v1.2.3", NEW);
  expect(result.ok).toBe(false);
  expect(!result.ok && result.error).toContain("release_body_unterminated");
  expect(!result.ok && result.unblock).toContain("<!-- workit:changelog:end -->");
});

// --- the tag prefix when none is configured ------------------------------------------

const tagsExec =
  (tags: string[]): Exec =>
  (_cmd, args) => {
    if (args[0] !== "for-each-ref") throw new Error(`unexpected git ${args.join(" ")}`);
    return `${tags.join("\n")}\n`;
  };
const headings = (...versions: string[]) =>
  `# Changelog\n\n## [Unreleased]\n\n${versions.map((v) => `## [${v}] - 2026-01-01\n\n- x ${v}\n`).join("\n")}`;

test("Given old v14 tags (v2.x among them) beside workit-dev-v2 tags and 2.x headings, Then the inferred prefix is workit-dev-v", () => {
  const exec = tagsExec([
    "v2.0.0",
    "v2.1.0",
    "v14.6.1",
    "workit-dev-v2.0.0",
    "workit-dev-v2.1.0",
    "workit-dev-v2.2.0",
  ]);
  expect(inferTagPrefix(exec, headings("2.2.0", "2.1.0", "2.0.0"))).toBe("workit-dev-v");
});

test("Given a plain v repo, Then the inferred prefix stays v; with no heading a tag holds, or no headings, it falls back to v", () => {
  expect(inferTagPrefix(tagsExec(["v1.0.0", "v1.1.0"]), headings("1.1.0", "1.0.0"))).toBe("v");
  expect(inferTagPrefix(tagsExec(["app-v1.0.0"]), headings("3.0.0"))).toBe("v");
  expect(inferTagPrefix(tagsExec(["app-v1.0.0"]), headings())).toBe("v");
  // Bare x.y.z tags are a family too.
  expect(inferTagPrefix(tagsExec(["1.0.0", "v0.9.0"]), headings("1.0.0"))).toBe("");
});

// tagSnapshots reads every tag's changelog through two batched `git cat-file`
// calls and parses a section once across tags. Property: over seeded random
// histories it returns what reading each tag alone with `git show` returns.

/** mulberry32: a seeded generator, so a failing history replays from its seed. */
const seeded = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const WORDS = [
  "retry",
  "Logs",
  "timeout",
  "zürich",
  "naïve",
  "日本語",
  "emoji 🎉",
  "step",
  "cache",
];

/**
 * `tags` commits that add, rewrap, drop and release entries, some CRLF, some
 * untagged, annotated or with the file deleted; `notUtf8` makes one tag's
 * changelog Latin-1.
 */
function randomHistory(seed: number, tags: number, notUtf8 = false): Step[] {
  const next = seeded(seed);
  const pick = <T>(items: T[]): T => items[Math.floor(next() * items.length)];
  const sentence = () =>
    Array.from({ length: 3 + Math.floor(next() * 12) }, () => pick(WORDS)).join(" ");
  let unreleased: string[] = [];
  const released: string[] = [];
  const steps: Step[] = [];
  for (let i = 0; i < tags; i++) {
    for (let n = Math.floor(next() * 3); n >= 0; n--)
      unreleased.push(next() < 0.2 ? `- ${sentence()}\n  ${sentence()}` : `* ${sentence()}`);
    if (unreleased.length > 1 && next() < 0.2) {
      const at = Math.floor(next() * unreleased.length);
      unreleased[at] = (unreleased[at] ?? "").replace(/ /, "\n  ");
    }
    if (unreleased.length > 1 && next() < 0.1) unreleased.splice(0, 1);
    const version = `1.${i}.0`;
    if (next() < 0.3) {
      released.unshift(
        `## [${version}] - 2026-01-01\n\n### ${pick(["Added", "Fixed"])}\n\n${unreleased.join("\n")}\n`,
      );
      unreleased = [];
    }
    let text: string | Buffer | null =
      `# Changelog\n\n## [Unreleased]\n\n### Added\n\n${unreleased.join("\n")}\n\n${released.join("\n")}`;
    if (next() < 0.2) text = text.replace(/\n/g, "\r\n");
    if (next() < 0.05) text = null;
    if (notUtf8 && i === Math.floor(tags / 2))
      text = Buffer.from(`${text ?? ""}- caf\u00e9\n`, "latin1");
    const day = String(1 + (i % 28)).padStart(2, "0");
    steps.push({
      text,
      date: `2026-${String(1 + Math.floor(i / 28)).padStart(2, "0")}-${day}`,
      ...(next() < 0.85 || text instanceof Buffer
        ? { tag: `v${version}`, annotated: next() < 0.3 }
        : {}),
    });
  }
  return steps;
}

/**
 * `history` as one `git fast-import` stream: two git processes per repo, not
 * one per commit and tag, so a long history stays fast on Windows. `committed`
 * is each tag's changelog as `git show` decodes it (null: the file is gone).
 */
function importRepo(history: Step[], file = "CHANGELOG.md") {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-clroll-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const globalConfig = path.join(root, ".gitconfig");
  writeFileSync(globalConfig, "");
  const cwd = path.join(root, "repo");
  mkdirSync(cwd);
  const git = (args: string[], input?: Buffer): void => {
    const run = spawnSync("git", args, {
      cwd,
      input,
      timeout: 30_000,
      env: { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" },
    });
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${String(run.stderr)}`);
  };
  // fast-import's `data` counts bytes, so the stream is built as bytes.
  const data = (bytes: Buffer): Buffer[] => [Buffer.from(`data ${bytes.length}\n`), bytes];
  const stream: Buffer[] = [];
  const committed = new Map<string, string | null>();
  history.forEach((step, index) => {
    const mark = index + 1;
    const who = `t <t@t> ${Date.parse(`${step.date}T12:00:00Z`) / 1000} +0000`;
    stream.push(
      Buffer.from(`commit refs/heads/main\nmark :${mark}\ncommitter ${who}\n`),
      ...data(Buffer.from("docs: changelog")),
      Buffer.from(step.text === null ? `\nD ${file}\n` : `\nM 100644 inline ${file}\n`),
      ...(step.text === null ? [] : [...data(Buffer.from(step.text)), Buffer.from("\n")]),
      Buffer.from("\n"),
    );
    if (!step.tag) return;
    stream.push(
      ...(step.annotated
        ? [
            Buffer.from(`tag ${step.tag}\nfrom :${mark}\ntagger ${who}\n`),
            ...data(Buffer.from(step.tag)),
          ]
        : [Buffer.from(`reset refs/tags/${step.tag}\nfrom :${mark}\n`)]),
      Buffer.from("\n"),
    );
    committed.set(step.tag, step.text === null ? null : Buffer.from(step.text).toString("utf8"));
  });
  git(["init", "-q", "-b", "main"]);
  git(["fast-import", "--quiet"], Buffer.concat(stream));
  const last = history.at(-1)?.text;
  if (last !== null && last !== undefined) writeFileSync(path.join(cwd, file), last);
  return { cwd, committed };
}

/** A reference reader that starts no git process: `show <tag>:…` answers from `committed`, no batch. */
const perTagFrom =
  (real: Exec, committed: Map<string, string | null>): Exec =>
  (cmd, args, input) => {
    if (args[0] === "cat-file") throw new Error("no batch");
    if (args[0] !== "show") return real(cmd, args, input);
    const text = committed.get((args[1] ?? "").split(":")[0] ?? "");
    if (text === null || text === undefined) throw new Error(`no ${args[1]}`);
    return text;
  };

/** `exec` with for-each-ref narrowed to one tag row. */
const oneTag =
  (exec: Exec, row: string): Exec =>
  (cmd, args, input) =>
    args[0] === "for-each-ref" ? `${row}\n` : exec(cmd, args, input);

test.each([
  [1, false, 45],
  [7, false, 45],
  [42, true, 12],
])(
  "Given seeded random history %i (Latin-1 tag: %p), Then tagSnapshots equals reading each tag alone, and a UTF-8 history spawns no git show",
  (seed, notUtf8, tags) => {
    const repo = importRepo(randomHistory(seed, tags, notUtf8));
    const real = gitExec(repo.cwd);
    const calls: string[] = [];
    const counted: Exec = (cmd, args, input) => {
      calls.push(args[0] ?? "");
      return real(cmd, args, input);
    };
    const batched = tagSnapshots(counted, "v");
    expect(new Set(batched.map((snapshot) => snapshot.tag))).toEqual(
      new Set(repo.committed.keys()),
    );
    const perTag = perTagFrom(real, repo.committed);
    for (const snapshot of batched) {
      const [alone] = tagSnapshots(oneTag(perTag, `${snapshot.tag}\t${snapshot.date}`), "v");
      expect({ ...snapshot, keys: [...snapshot.keys].toSorted() }).toEqual({
        ...alone,
        keys: [...(alone?.keys ?? [])].toSorted(),
      } as never);
    }
    if (notUtf8) expect(calls.filter((c) => c === "show").length).toBe(batched.length);
    else expect(calls).toEqual(["for-each-ref", "cat-file", "cat-file"]);
    const roll = (exec: Exec) =>
      runChangelogRoll({ cwd: repo.cwd, tagPrefix: "v", write: false, exec });
    expect(roll(real)).toEqual(roll(perTag));
  },
);
