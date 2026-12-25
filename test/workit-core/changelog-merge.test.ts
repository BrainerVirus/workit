import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  gitKeepingChangelog,
  lineAstray,
  mergeChangelogFiles,
} from "@/packages/workit-core/src/core/changelog-merge";
import { mendBySides, sideFindings } from "@/packages/workit-core/src/core/changelog-sides";
import {
  enteredReleases,
  movedEntries,
  rollChangelog,
} from "@/packages/workit-core/src/core/changelog-roll";

// Two git processes per random case: over 15 s on a Windows runner.
setDefaultTimeout(60_000);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const file = (changelog: string, name: string, dir: string) => {
  const target = path.join(dir, name);
  writeFileSync(target, changelog);
  return target;
};

const doc = (unreleased: string, released = "- first\n") => `# Changelog

## [Unreleased]

${unreleased}## [1.0.0] - 2026-01-01

### Added

${released}`;

const BASE = doc("### Added\n\n- base\n\n");

const merge = (base: string, ours: string, theirs: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-clmerge-"));
  dirs.push(dir);
  const files = {
    base: file(base, "base", dir),
    ours: file(ours, "ours", dir),
    theirs: file(theirs, "theirs", dir),
  };
  const result = mergeChangelogFiles(files);
  return { ...result, text: readFileSync(files.ours, "utf8") };
};

/** The text and the exit code of git's own merge of three files, in bytes. */
const gitMerge = (base: string | Buffer, ours: string | Buffer, theirs: string | Buffer) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-clgit-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries({ base, ours, theirs }))
    writeFileSync(path.join(dir, name), text);
  const labels = ["-L", "ours", "-L", "base", "-L", "theirs"];
  const run = spawnSync("git", ["merge-file", ...labels, "ours", "base", "theirs"], {
    cwd: dir,
    timeout: 30_000,
  });
  return [readFileSync(path.join(dir, "ours"), "utf8"), run.status ? 1 : 0] as const;
};

test("Given a changelog that is only a table, or not UTF-8, When both sides add a line, Then the result is git's to the last byte", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-clbytes-"));
  dirs.push(dir);
  const table = "# C\n\n## Unreleased\n\n| a |\n| - |\n| 1 |\n| 2 |\n| 3 |\n";
  const latin = doc("### Added\n\n- caf\u00e9\n- b\n- c\n\n### Fixed\n\n- d\n\n");
  for (const [text, first, last] of [
    [table, "| 1 |\n", "| 3 |\n"],
    [latin, "- caf\u00e9\n", "- d\n"],
  ]) {
    const bytes = (of: string) => Buffer.from(of, "latin1");
    const [base, ours] = [text, text.replace(first, `${first}- x\n`)].map(bytes);
    const other = bytes(text.replace(last, `${last}- y\n`));
    for (const [name, content] of Object.entries({ base, ours, theirs: other }))
      writeFileSync(path.join(dir, name), content);
    const at = (name: string) => path.join(dir, name);
    expect(
      mergeChangelogFiles({ base: at("base"), ours: at("ours"), theirs: at("theirs") }).code,
    ).toBe(0);
    const want = text.replace(first, `${first}- x\n`).replace(last, `${last}- y\n`);
    expect(readFileSync(at("ours"))).toEqual(bytes(want));
  }
});

test("Given a changelog with no release yet, When both sides add an entry, Then no blank line is added at its end", () => {
  const at = (entries: string) => `# C\n\n## [Unreleased]\n\n### Added\n\n${entries}`;
  expect(merge(at("- a\n"), at("- a\n- b\n"), at("- a\n- c\n")).text).toBe(at("- a\n- b\n- c\n"));
});

test("Given both sides add bullets under Added and Fixed, Then each heading appears once with every bullet and the merge is clean", () => {
  const ours = doc("### Added\n\n- ours add\n- base\n\n### Fixed\n\n- ours fix\n\n");
  const theirs = doc("### Added\n\n- theirs add\n- base\n\n### Fixed\n\n- theirs fix\n\n");
  const { code, text } = merge(BASE, ours, theirs);
  expect(code).toBe(0);
  expect(text.match(/### Added/g)).toHaveLength(2);
  expect(text.match(/### Fixed/g)).toHaveLength(1);
  const unreleased = text.split("## [1.0.0]")[0];
  expect(unreleased).toBe(
    "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- ours add\n- base\n- theirs add\n\n### Fixed\n\n- ours fix\n- theirs fix\n\n",
  );
});

test("Given both sides add the same bullet, Then it appears once", () => {
  const ours = doc("### Added\n\n- same\n- base\n\n");
  const theirs = doc("### Added\n\n- same\n- base\n- other\n\n");
  const { text } = merge(BASE, ours, theirs);
  expect(text.match(/- same/g)).toHaveLength(1);
  expect(text).toContain("- other");
});

test("Given theirs adds a heading ours lacks, Then it is appended after ours' headings", () => {
  const ours = doc("### Added\n\n- ours\n- base\n\n");
  const theirs = doc("### Added\n\n- base\n\n### Security\n\n- patch\n\n");
  const { code, text } = merge(BASE, ours, theirs);
  expect(code).toBe(0);
  expect(text.indexOf("### Added")).toBeLessThan(text.indexOf("### Security"));
  expect(text).toContain("- ours");
});

test("Given one side removed a bullet from base, Then it stays removed", () => {
  const ours = doc("### Added\n\n- new\n\n");
  const theirs = doc("### Added\n\n- base\n- extra\n\n");
  const { text } = merge(BASE, ours, theirs);
  expect(text).not.toContain("- base");
  expect(text).toContain("- new");
  expect(text).toContain("- extra");
});

test("Given both sides edit a released section differently, Then the merge conflicts with git's markers and loses nothing", () => {
  const ours = doc("### Added\n\n- base\n- ours\n\n", "- ours edit\n");
  const theirs = doc("### Added\n\n- base\n- theirs\n\n", "- theirs edit\n");
  const { code, text } = merge(BASE, ours, theirs);
  expect(code).toBe(1);
  expect(text).toContain("<<<<<<< ours");
  expect(text).toContain("- ours edit");
  expect(text).toContain("- theirs edit");
  expect(text).toContain("- ours\n");
  expect(text).toContain("- theirs\n");
});

test("Given a side with an unchanged Unreleased body, Then the other side's body is taken verbatim", () => {
  const theirs = doc("\n\n###  Added\n- a\n\n\n- b\n");
  expect(merge(BASE, BASE, theirs).text).toBe(theirs);
  expect(merge(BASE, theirs, BASE).text).toBe(theirs);
});

const crlf = (text: string) => text.replace(/\n/g, "\r\n");

test("Given a CRLF changelog where both sides add bullets, Then every line ending in the merge is CRLF", () => {
  const ours = crlf(doc("### Added\n\n- ours add\n- base\n\n### Fixed\n\n- ours fix\n\n"));
  const theirs = crlf(doc("### Added\n\n- theirs add\n- base\n\n### Security\n\n- theirs sec\n\n"));
  const { code, text } = merge(crlf(BASE), ours, theirs);
  expect(code).toBe(0);
  expect(text).toContain("- theirs sec");
  expect(text.replace(/\r\n/g, "")).not.toContain("\n");
});

test("Given an LF changelog, Then the merge has no CR", () => {
  const ours = doc("### Added\n\n- ours add\n- base\n\n");
  const theirs = doc("### Added\n\n- theirs add\n- base\n\n");
  expect(merge(BASE, ours, theirs).text).not.toContain("\r");
});

// A roll: `## [Unreleased]` entries moved into a `## [1.2.0]` section above 1.0.0.
const rolled = (unreleased: string, moved: string) => `# Changelog

## [Unreleased]

${unreleased}## [1.2.0] - 2026-02-01

### Added

${moved}
## [1.0.0] - 2026-01-01

### Added

- first
`;

const unreleasedOf = (text: string) => text.split(/^## \[1\.[02]\.0\]/mu)[0];

test("Given ours moved Unreleased entries into 1.2.0 and theirs still lists them plus a new one, When the driver merges, Then Unreleased holds only the new entry and 1.2.0 keeps its entries once", () => {
  const base = doc("### Added\n\n- alpha\n- beta\n\n");
  const ours = rolled("", "- alpha\n- beta\n");
  const theirs = doc("### Added\n\n- alpha\n- beta\n- gamma\n\n");
  const { code, text } = merge(base, ours, theirs);
  expect(code).toBe(0);
  expect(unreleasedOf(text)).toBe("# Changelog\n\n## [Unreleased]\n\n### Added\n\n- gamma\n\n");
  expect(text.match(/- alpha/g)).toHaveLength(1);
  expect(text.match(/- beta/g)).toHaveLength(1);
  expect(text).toContain("## [1.2.0] - 2026-02-01\n\n### Added\n\n- alpha\n- beta\n");
});

test("Given a rebase replays a roll onto a main that still lists the rolled entries plus a new one, Then Unreleased holds only the new entry", () => {
  // Rebase: ours is the upstream (main), theirs the replayed roll commit, base its parent.
  const base = doc("### Added\n\n- alpha\n- beta\n\n### Fixed\n\n- delta\n\n");
  const ours = doc("### Added\n\n- alpha\n- beta\n- gamma\n\n### Fixed\n\n- delta\n\n");
  const theirs = rolled("", "- alpha\n- beta\n\n### Fixed\n\n- delta\n");
  const { code, text } = merge(base, ours, theirs);
  expect(code).toBe(0);
  expect(unreleasedOf(text)).toBe("# Changelog\n\n## [Unreleased]\n\n### Added\n\n- gamma\n\n");
  for (const entry of ["alpha", "beta", "delta", "gamma"])
    expect(text.match(new RegExp(`- ${entry}\\n`, "gu"))).toHaveLength(1);
});

test("Given theirs re-adds an entry that a released section of either side already holds, Then it is not put back under Unreleased", () => {
  // No base copy to show the move: only the released section tells.
  const base = doc("");
  const ours = rolled("### Added\n\n- ours new\n\n", "- alpha\n");
  const theirs = doc("### Added\n\n- alpha\n- theirs new\n\n");
  const { code, text } = merge(base, ours, theirs);
  expect(code).toBe(0);
  expect(unreleasedOf(text)).toBe(
    "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- ours new\n- theirs new\n\n",
  );
  expect(text.match(/- alpha/g)).toHaveLength(1);
});

test("Given entries only in Unreleased on both sides, Then both sides' entries are kept", () => {
  const ours = doc("### Added\n\n- base\n- ours only\n\n");
  const theirs = doc("### Added\n\n- base\n- theirs only\n\n");
  const { code, text } = merge(BASE, ours, theirs);
  expect(code).toBe(0);
  expect(unreleasedOf(text)).toBe(
    "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- base\n- ours only\n- theirs only\n\n",
  );
});

test("Given a new Unreleased entry whose first line repeats an entry of a release older than the base, Then the merge keeps it", () => {
  const base = doc("", "- Dependencies bumped.\n");
  const ours = doc("### Added\n\n- ours new\n\n", "- Dependencies bumped.\n");
  const theirs = doc("### Added\n\n- Dependencies bumped.\n\n", "- Dependencies bumped.\n");
  const { code, text } = merge(base, ours, theirs);
  expect(code).toBe(0);
  expect(unreleasedOf(text)).toBe(
    "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- ours new\n- Dependencies bumped.\n\n",
  );
});

test("Given ours is unchanged and theirs adds an entry that repeats an old release's entry, Then theirs is taken with it", () => {
  const base = doc("", "- Dependencies bumped.\n");
  const theirs = doc("### Added\n\n- Dependencies bumped.\n\n", "- Dependencies bumped.\n");
  const { code, text } = merge(base, base, theirs);
  expect(code).toBe(0);
  expect(text).toBe(theirs);
});

test("Given a multi-line Docs bullet adds a sub-item under an old release's Docs bullet, Then the new bullet survives the merge", () => {
  const old = "- Docs:\n  - old guide\n";
  const base = doc("", old);
  const ours = doc("### Added\n\n- ours new\n\n", old);
  const theirs = doc("### Added\n\n- Docs:\n  - new guide\n\n", old);
  const { code, text } = merge(base, ours, theirs);
  expect(code).toBe(0);
  expect(unreleasedOf(text)).toBe(
    "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- ours new\n- Docs:\n  - new guide\n\n",
  );
});

test("Given a roll moved the text above the groups into the release, When it is merged with a new entry in either direction, Then that text is only in the release", () => {
  const base = doc("Read this first.\n\n### Added\n\n- alpha\n\n");
  const added = doc("Read this first.\n\n### Added\n\n- alpha\n- gamma\n\n");
  const roll = rolled("", "- alpha\n").replace("### Added", "Read this first.\n\n### Added");
  for (const [ours, theirs] of [
    [roll, added],
    [added, roll],
  ]) {
    const { code, text } = merge(base, ours, theirs);
    expect(code).toBe(0);
    expect(unreleasedOf(text)).toBe("# Changelog\n\n## [Unreleased]\n\n### Added\n\n- gamma\n\n");
    expect(text.match(/Read this first/gu)).toHaveLength(1);
  }
});

test("Given one side changed the later lines of an entry, Then the merge keeps the change in either direction", () => {
  const base = doc("### Added\n\n- alpha\n  old detail\n\n");
  const edited = doc("### Added\n\n- alpha\n  new detail\n\n");
  const added = doc("### Added\n\n- alpha\n  old detail\n- beta\n\n");
  for (const [ours, theirs] of [
    [edited, added],
    [added, edited],
  ])
    expect(unreleasedOf(merge(base, ours, theirs).text)).toContain(
      "- alpha\n  new detail\n- beta\n",
    );
});

test("Given the issue's roll in either direction, Then Unreleased holds only gamma", () => {
  const base = doc("### Added\n\n- alpha\n- beta\n\n");
  const roll = rolled("", "- alpha\n- beta\n");
  const added = doc("### Added\n\n- alpha\n- beta\n- gamma\n\n");
  for (const [ours, theirs] of [
    [roll, added],
    [added, roll],
  ]) {
    const { code, text } = merge(base, ours, theirs);
    expect(code).toBe(0);
    expect(unreleasedOf(text)).toBe("# Changelog\n\n## [Unreleased]\n\n### Added\n\n- gamma\n\n");
    expect(text.match(/- alpha/g)).toHaveLength(1);
  }
});

// What a roll moves, the other side leaves alone, whatever kind of text it is.
const roll = (text: string) =>
  rollChangelog(text, {
    snapshots: [],
    tagPrefix: "v",
    release: { version: "1.1.0", date: "2026-02-01" },
  }).text;

/** A small seeded generator (mulberry32), so a failing case can be run again. */
const random = (seed: number) => {
  let state = seed;
  return (below: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
};

test("Given any roll and any new entries beside it, When they are merged in both directions, Then Unreleased holds just what is new, the release just what was rolled, and both say the same", () => {
  for (let seed = 1; seed <= 60; seed++) {
    const pick = random(seed);
    const intro = ["", "Read this.\n\n", "Read this.\n\n![A picture](a.webp)\n\n"][pick(3)];
    const groups = ["Added", "Changed", "Fixed"].filter(() => pick(3) > 0);
    if (!groups.length) groups.push("Added");
    const entry = (group: string, n: number, extra = "") =>
      `- ${group} ${n}${pick(3) === 0 ? "\n  with a second line" : ""}${extra}\n`;
    const old = new Map(
      groups.map((group) => [
        group,
        Array.from({ length: 1 + pick(4) }, (_, n) => entry(group, n)),
      ]),
    );
    const link = pick(2) ? "[#12]: https://example.invalid/12\n\n" : "";
    const body = (of: Map<string, string[]>) =>
      intro + [...of].map(([group, all]) => `### ${group}\n\n${all.join("")}\n`).join("") + link;
    const base = doc(body(old));
    const more = new Map([...old].map(([group, all]) => [group, [...all]]));
    const fresh: string[] = [];
    for (let n = 0; n <= pick(3); n++) {
      const group = ["Added", "Changed", "Fixed", "Security"][pick(4)];
      const all = more.get(group) ?? [];
      const text = `- ${group} new ${n}\n`;
      all.splice(pick(all.length + 1), 0, text);
      more.set(group, all);
      fresh.push(text);
    }
    const [added, rolled_] = [doc(body(more)), roll(base)];
    const one = merge(base, rolled_, added);
    const two = merge(base, added, rolled_);
    expect([seed, one.code, two.code]).toEqual([seed, 0, 0]);
    expect([seed, movedEntries(one.text, two.text)]).toEqual([seed, []]);
    for (const { text } of [one, two]) {
      const [, unreleased, release] = text.split(/^(?=## \[)/mu);
      const bullets = unreleased.split("\n").filter((line) => line && !line.startsWith("#"));
      expect([seed, bullets.toSorted()]).toEqual([seed, fresh.map((f) => f.trim()).toSorted()]);
      expect([seed, release]).toEqual([seed, rolled_.split(/^(?=## \[)/mu)[2]]);
    }
  }
});

test.each([
  ["the text above the groups", "Read this.\n\n### Added\n\n- alpha\n\n", "Read this", "Read that"],
  [
    "the later lines of an entry",
    "### Added\n\n- alpha\n  a detail\n\n",
    "a detail",
    "two details",
  ],
])(
  "Given one side rolled %s and the other changed it, When they are merged in either direction, Then it is a conflict for a person and neither text is lost",
  (_name, body, was, now) => {
    const base = doc(body);
    const edited = doc(body.replace(was, now));
    for (const [ours, theirs] of [
      [roll(base), edited],
      [edited, roll(base)],
    ]) {
      const { code, text } = merge(base, ours, theirs);
      expect(code).toBe(1);
      expect(text).toContain("<<<<<<<");
      expect(text).toContain(now);
      expect(text).toContain(was);
    }
  },
);

test("Given one side rolled the introduction and the other wrote the next one beside it, When they are merged in either direction, Then only the next one is in Unreleased", () => {
  const groups = "### Added\n\n- alpha\n\n";
  const base = doc(`Read this.\n\n![A picture](a.webp)\n\n${groups}`);
  for (const intro of [
    "Next, read that.\n\nRead this.\n\n![A picture](a.webp)\n\n",
    "Read this.\n\n![A picture](a.webp)\n\nNext, read that.\n\n",
  ])
    for (const [ours, theirs] of [
      [roll(base), doc(intro + groups)],
      [doc(intro + groups), roll(base)],
    ]) {
      const { code, text } = merge(base, ours, theirs);
      expect(code).toBe(0);
      expect(text).toBe(
        roll(base).replace("## [Unreleased]\n", "## [Unreleased]\n\nNext, read that.\n"),
      );
    }
});

test("Given both sides wrote an introduction, When they are merged, Then it is a conflict", () => {
  const { code, text } = merge(doc(""), doc("One.\n\n"), doc("Two.\n\n"));
  expect(code).toBe(1);
  expect(text).toContain("<<<<<<< ours\nOne.\n=======\nTwo.\n>>>>>>> theirs");
});

test("Given entries without a group, When both sides add one, Then both are kept", () => {
  const { code, text } = merge(doc("- a\n\n"), doc("- a\n- b\n\n"), doc("- c\n- a\n\n"));
  expect(code).toBe(0);
  expect(text).toBe(doc("- a\n- b\n- c\n\n"));
});

test("Given two entries with one first line, When they are merged with another change in either direction, Then both are kept", () => {
  const two = "- Updated dependencies:\n  - react\n- Updated dependencies:\n  - ink\n";
  const base = doc("### Changed\n\n- old\n\n");
  const added = doc(`### Changed\n\n- old\n${two}\n`);
  const other = doc("### Changed\n\n- old\n- Updated dependencies:\n  - zod\n\n");
  for (const [ours, theirs] of [
    [added, other],
    [other, added],
    [roll(base), added],
    [added, roll(base)],
  ]) {
    const { code, text } = merge(base, ours, theirs);
    expect(code).toBe(0);
    expect(text).toContain("  - react\n");
    expect(text).toContain("  - ink\n");
  }
});

test("Given a result that lost, doubled or invented a line, Then lineAstray names it, and a removal by one side is none", () => {
  const [base, ours, theirs] = ["a\nb\n", "a\nb\nc\n", "b\n"];
  expect(lineAstray(base, ours, theirs, "b\nc\n")).toBeNull();
  expect(lineAstray(base, ours, theirs, "b\n")).toBe("c");
  expect(lineAstray(base, ours, theirs, "a\nb\nc\n")).toBe("a");
  expect(lineAstray(base, ours, theirs, "b\nb\nc\n")).toBe("b");
  expect(lineAstray(base, ours, theirs, "b\nc\nx\n")).toBe("x");
});

// Changelogs as projects write them: the merge is right, or it is a conflict.
test("Given random changelogs with equal first lines, labelled parts, tables and numbered lists, When merged in either direction, Then those with only groups of entries lose or double no line, and the others are byte for byte what git makes", () => {
  let [clean, left] = [0, 0];
  for (let seed = 1; seed <= 150; seed++) {
    const pick = random(seed);
    const label = [(n: string) => `#### ${n}`, (n: string) => `**${n}**`, null][pick(3)];
    const odd = ["", "", "", "| a | b |\n| - | - |\n| 1 | 2 |\n\n", "1. one\n2. two\n\n"][pick(5)];
    let n = 0;
    const entry = (who: string) =>
      pick(2) ? `- Updated dependencies:\n  - ${who} ${n++}` : `- ${who} ${n++}`;
    type Part = { name: string | null; entries: string[] };
    const groups = ["Added", "Fixed"].map((group) => ({
      group,
      parts: (label ? ["core", "cli"] : [null]).map((name): Part => ({
        name,
        entries: Array.from({ length: 1 + pick(3) }, () => entry("old")),
      })),
    }));
    const print = (extra: Map<string, string[]> = new Map()) =>
      doc(
        groups
          .map(({ group, parts }) => {
            const body = parts.map(({ name, entries }) => {
              const all = [...entries, ...(extra.get(`${group}/${name}`) ?? [])];
              return `${name && label ? `${label(name)}\n\n` : ""}${all.join("\n")}\n\n`;
            });
            return `### ${group}\n\n${body.join("")}${group === "Fixed" ? odd : ""}`;
          })
          .join(""),
      );
    const more = (who: string) => {
      const extra = new Map<string, string[]>();
      for (let i = 0; i <= pick(2); i++) {
        const { group, parts } = groups[pick(2)];
        const key = `${group}/${parts[pick(parts.length)].name}`;
        extra.set(key, [...(extra.get(key) ?? []), entry(who)]);
      }
      return extra;
    };
    const base = print();
    const mine = more("mine");
    const added = print(mine);
    const other = pick(2) ? roll(base) : print(more("theirs"));
    const [one, two] = [merge(base, added, other), merge(base, other, added)];
    if (label || odd) {
      left++;
      expect([seed, one.text, one.code]).toEqual([seed, ...gitMerge(base, added, other)]);
      expect([seed, two.text, two.code]).toEqual([seed, ...gitMerge(base, other, added)]);
      continue;
    }
    expect([seed, one.unsure, two.unsure]).toEqual([seed, undefined, undefined]);
    expect([seed, one.code]).toEqual([seed, two.code]);
    for (const { code, text } of [one, two]) {
      // No conflict is hidden, and no text is lost in one.
      expect([seed, text.includes("<<<<<<<")]).toEqual([seed, code === 1]);
      expect([seed, lineAstray(base, added, other, text, code === 0)]).toEqual([seed, null]);
      if (code === 1) continue;
      clean++;
      const unreleased = unreleasedOf(text).split(/^## \[1\.1\.0\]/mu)[0];
      for (const [key, entries] of mine) {
        const [group] = key.split("/");
        const part = unreleased.split(`### ${group}\n`)[1]?.split("\n### ")[0] ?? "";
        for (const fresh of entries)
          expect([seed, key, part]).toEqual([seed, key, expect.stringContaining(fresh)]);
      }
    }
  }
  expect(left).toBeGreaterThan(50);
  expect(clean).toBeGreaterThan(30);
});

test("Given releases without brackets, When both sides add an entry, Then the old releases stay as they were", () => {
  const old = "## 1.0.0\n\n### Added\n\n- first\n\n## 0.9.0\n\n### Added\n\n- zero\n";
  const bare = (entries: string) => `# C\n\n## [Unreleased]\n\n### Added\n\n${entries}\n${old}`;
  const { code, text } = merge(bare("- a\n"), bare("- a\n- b\n"), bare("- a\n- c\n"));
  expect(code).toBe(0);
  expect(text).toBe(bare("- a\n- b\n- c\n"));
});

test("Given a result that would repeat a line, When the driver runs, Then it is a conflict that names the line, and the file holds git's own merge", () => {
  const at = (added: string, changed: string, fixed: string) =>
    doc(
      `### Added\n\n- a\n- aa\n${added}\n### Changed\n\n- c\n- cc\n${changed}\n### Security\n\n- s\n- ss\n\n### Fixed\n\n- f\n- ff\n${fixed}\n`,
    );
  const [base, ours, theirs] = [at("- x\n", "", ""), at("", "- x\n", ""), at("", "", "- x\n")];
  const result = merge(base, ours, theirs);
  expect(result).toMatchObject({ code: 1, unsure: expect.stringContaining('the line "- x"') });
  expect(result.text).toBe(at("", "- x\n", "- x\n"));
});

// One merge of many changelogs, each with a roll on one side, and on the other a
// new entry beside a reworded or deleted one. A Windows runner starts processes
// ten times slower, so it takes a sample.
const PAIRS = process.platform === "win32" ? 100 : 1_200;
test("Given random rolls beside reworded, deleted and new entries, When git merges them all through gitKeepingChangelog, Then none is settled with an entry in a release that neither side has there", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-clmerge-many-"));
  dirs.push(root);
  const git = (...args: string[]) => {
    const done = spawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      timeout: 120_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: done.status === 0, out: done.stdout };
  };
  const all = Array.from({ length: PAIRS }, (_, seed) => {
    const pick = random(seed + 1);
    const groups = ["Added", "Fixed"].map((group) => ({
      group,
      entries: Array.from({ length: 2 + pick(4) }, (_entry, n) => `${group} ${n}`),
    }));
    const print = (of: typeof groups) =>
      doc(
        of
          .map(
            ({ group, entries }) =>
              `### ${group}\n\n${entries.map((one) => `- ${one}\n`).join("")}\n`,
          )
          .join(""),
      );
    const changed = groups.map(({ group, entries }) => ({ group, entries: [...entries] }));
    const { entries } = changed[pick(2)];
    if (pick(2)) entries[pick(entries.length)] += ", better";
    else if (pick(3)) entries.splice(pick(entries.length), 1);
    changed[pick(2)].entries.splice(pick(3), 0, `brand new ${seed}`);
    const base = print(groups);
    const sides = [roll(base), print(changed)];
    if (pick(2)) sides.reverse();
    return { file: `p${seed}/CHANGELOG.md`, base, ours: sides[0], theirs: sides[1] };
  });
  git("init", "-q", "-b", "main");
  for (const [key, value] of [
    ["user.name", "t"],
    ["user.email", "t@t"],
    ["commit.gpgsign", "false"],
    ["core.autocrlf", "false"],
    ["core.hooksPath", path.join(root, "none")],
  ])
    git("config", key, value);
  writeFileSync(path.join(root, ".gitattributes"), "CHANGELOG.md merge=workit-changelog\n");
  const commit = (side: "base" | "ours" | "theirs") => {
    for (const one of all) {
      mkdirSync(path.join(root, path.dirname(one.file)), { recursive: true });
      writeFileSync(path.join(root, one.file), one[side]);
    }
    git("add", "-A");
    expect(git("commit", "-q", "-m", side).ok).toBe(true);
  };
  commit("base");
  git("switch", "-q", "-c", "theirs");
  commit("theirs");
  git("switch", "-q", "main");
  commit("ours");
  const { merged, unsure } = gitKeepingChangelog(root, (config) =>
    git(...config, "merge", "--no-commit", "--no-ff", "theirs"),
  );
  const unmerged = new Set(git("diff", "--name-only", "--diff-filter=U").out.split("\n"));
  const wrong = all.filter(
    (one) =>
      !unmerged.has(one.file) &&
      enteredReleases(readFileSync(path.join(root, one.file), "utf8"), [one.ours, one.theirs])
        .length > 0,
  );
  expect(wrong.map((one) => one.file)).toEqual([]);
  // Both ways out were taken: settled, and left to a person.
  expect(merged.length).toBeGreaterThan(0);
  expect(unsure.length).toBeGreaterThan(0);
  // Each one left to a person is mended by the command the stop names (#1404):
  // the rolled release as it was shipped, and the new entry under Unreleased.
  const stopped = new Set(unsure.map(({ file: one }) => one));
  for (const one of all.filter(({ file: name }) => stopped.has(name)).slice(0, 60)) {
    const mended = mendBySides(one, readFileSync(path.join(root, one.file), "utf8")) ?? "";
    const release = (text: string) => text.split(/^(?=## \[)/mu)[2];
    const shipped = [one.ours, one.theirs].find((side) => side.includes("## [1.1.0]")) ?? "";
    expect([one.file, release(mended)]).toEqual([one.file, release(shipped)]);
    expect([one.file, unreleasedOf(mended).split("## [1.1.0]")[0]]).toEqual([
      one.file,
      expect.stringContaining("- brand new "),
    ]);
  }
}, 300_000);

test("Given releases headed ## Version 1.1.0, When a new entry stands in one that neither side has there, Then it is named, and mending keeps the heading", () => {
  const at = (now: string, released: string) =>
    `# C\n\n## [Unreleased]\n\n${now}## Version 1.1.0\n\n### Fixed\n\n- a\n${released}`;
  const sides = {
    base: at("", ""),
    ours: at("### Fixed\n\n- mine\n\n", ""),
    theirs: at("### Fixed\n\n- other\n\n", ""),
  };
  const wrong = at("### Fixed\n\n- other\n\n", "- mine\n");
  expect(sideFindings(sides, wrong)).toMatchObject([
    { kind: "entered", title: "mine", section: "1.1.0", line: 14 },
  ]);
  expect(mendBySides(sides, wrong)).toBe(at("### Fixed\n\n- other\n- mine\n\n", ""));
});
