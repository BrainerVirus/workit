// One changelog per way real projects head their releases, with what two
// branches make of it. `read` says whether Workit reads the form; the others
// are git's to merge, as without Workit.

type Form = { name: string; read: boolean; top: string; next: string; history: string };

const KEEP = "### Added\n\n- old a\n\n### Fixed\n\n- old f\n";
const bare = (heads: [string, string, string], groups = KEEP, top = "## [Unreleased]\n") => ({
  top,
  next: heads[0],
  history: `${heads[1]}\n\n${groups}\n${heads[2]}\n\n${groups.replaceAll("old", "older")}`,
});

const FORMS: Form[] = [
  {
    name: "## [1.1.0] - 2026-02-01",
    read: true,
    ...bare(["## [1.2.0] - 2026-03-01", "## [1.1.0] - 2026-02-01", "## [1.0.0] - 2026-01-01"]),
  },
  {
    name: "## 1.1.0 - 2026-02-01",
    read: true,
    ...bare(
      ["## 1.2.0 - 2026-03-01", "## 1.1.0 - 2026-02-01", "## 1.0.0 - 2026-01-01"],
      KEEP,
      "## Unreleased\n",
    ),
  },
  { name: "## v1.1.0", read: true, ...bare(["## v1.2.0", "## v1.1.0", "## v1.0.0"]) },
  {
    name: "## [v1.1.0](link) (date)",
    read: true,
    ...bare([
      "## [v1.2.0](https://example.invalid/v1.2.0) (2026-03-01)",
      "## [v1.1.0](https://example.invalid/v1.1.0) (2026-02-01)",
      "## [v1.0.0](https://example.invalid/v1.0.0) (2026-01-01)",
    ]),
  },
  {
    name: "## Version 1.1.0",
    read: true,
    ...bare(["## Version 1.2.0", "## Version 1.1.0", "## Version 1.0.0"]),
  },
  {
    name: "## 1.1.0 with ### Minor Changes, as changesets",
    read: true,
    ...bare(
      ["## 1.2.0", "## 1.1.0", "## 1.0.0"],
      "### Minor Changes\n\n- 1a2b3c4: old a\n\n### Patch Changes\n\n- Updated dependencies\n  - pkg@1.0.0\n",
    ),
  },
  {
    name: "## 2026-02-01",
    read: false,
    ...bare(["## 2026-03-01", "## 2026-02-01", "## 2026-01-01"]),
  },
  { name: "## pkg@1.1.0", read: false, ...bare(["## pkg@1.2.0", "## pkg@1.1.0", "## pkg@1.0.0"]) },
  { name: "# 1.1.0", read: false, ...bare(["# 1.2.0", "# 1.1.0", "# 1.0.0"]) },
  {
    name: "# [1.1.0](link) (date), as release-please and semantic-release",
    read: false,
    ...bare([
      "# [1.2.0](https://example.invalid/c) (2026-03-01)",
      "## [1.1.1](https://example.invalid/b) (2026-02-01)",
      "# [1.1.0](https://example.invalid/a) (2026-01-01)",
    ]),
  },
  {
    name: "1.1.0 underlined",
    read: false,
    ...bare(["1.2.0\n-----", "1.1.0\n-----", "1.0.0\n-----"]),
  },
  ...(
    [
      ["### Version 2.0.0", "### Version 2.2.0", "### Version 2.1.0", "### Version 2.0.0"],
      ["### pkg@1.1.0", "### pkg@1.2.0", "### pkg@1.1.0", "### pkg@1.0.0"],
      ["### 2026-02-01", "### 2026-03-01", "### 2026-02-01", "### 2026-01-01"],
      ["**1.1.0**", "**1.2.0**", "**1.1.0**", "**1.0.0**"],
      ["1.1.0 in plain text", "1.2.0", "1.1.0", "1.0.0"],
    ] as const
  ).map(([name, ...heads]) => ({
    name,
    read: false,
    ...bare([...heads], KEEP, "## Unreleased\n"),
  })),
  {
    // Its releases hold plain entries, and no group anywhere.
    name: "### Version 4.0.0 (2018-01-28) ###, as js-tokens",
    read: false,
    top: "## Unreleased\n",
    next: "### Version 5.0.0 (2019-01-01) ###",
    history:
      "### Version 4.0.0 (2018-01-28) ###\n\n- Added: Support for ES2018.\n\n\n### Version 3.0.2 (2017-06-28) ###\n\n- No code changes. Just updates to the readme.\n",
  },
  {
    name: "no Unreleased at all",
    read: false,
    ...bare(["## [1.3.0]", "## [1.1.0]", "## [1.0.0]"], KEEP, "## [1.2.0]\n"),
  },
];

const OPEN = "### Added\n\n- open a\n\n### Changed\n\n- open c\n\n### Fixed\n\n- open f\n";

export const changelogForms = FORMS.map(({ name, read, top, next, history }) => {
  const file = (open: string) => `# Changelog\n\n${top}\n${open}\n${history}`;
  const added = OPEN.replace("- open a\n", "- open a\n- new one\n");
  const at = (text: string) => OPEN.replace("- open f\n", `- open f\n- ${text}\n`);
  return {
    name,
    read,
    history,
    base: file(OPEN),
    /** An entry each, in two groups: git merges that alone. */
    apart: [file(added), file(at("new two"))],
    /** An entry each at one place: a conflict for git. */
    together: [file(at("new one")), file(at("new two"))],
    /** The open entries moved into a release, and a new entry beside that. */
    rolled: `# Changelog\n\n${top}\n${next}\n\n${OPEN}\n${history}`,
    entry: file(at("new two")),
  };
});
