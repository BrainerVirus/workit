import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { splitUnreleased } from "@/packages/workit-core/src/core/changelog";
import { changelogLayout } from "@/packages/workit-core/src/core/changelog-layout";

const HISTORY = "## [1.0.0]\n\n### Added\n\n- first\n";
const file = (body: string, history = HISTORY) =>
  `# Changelog\n\n## [Unreleased]\n\n${body}\n${history}`;

test("Given this repository's changelog, Then its layout is read and is the whole file", () => {
  const text = readFileSync(path.join(import.meta.dir, "../../CHANGELOG.md"), "utf8");
  const layout = changelogLayout(text);
  expect(layout?.releases.size).toBeGreaterThan(10);
  expect(`${layout?.before}${layout?.body}${layout?.after}`).toBe(text);
});

test.each([
  ["a shell comment in a code block", file("- run\n\n  ```sh\n  # install\n  ```\n")],
  [
    "an introduction with a number, a picture and a comment",
    file(
      "In 4.3 it is faster.\n\n![Panel 2](a.webp)\n\n<!-- next -->\n### Fixed\n\n- a\n  more\n\n[x]: y\n",
    ),
  ],
  [
    "older releases under a heading of their own",
    file("- a\n", `${HISTORY}\n## Older releases\n\n- x\n`),
  ],
])("Given %s, Then the changelog is read", (_name, text) => {
  expect(changelogLayout(text)?.after).toStartWith("## [1.0.0]\n");
});

test.each([
  ["a rule under a blank line", file("- a\n\n---\n")],
  ["bold text by itself", file("- new\n\n**1.0.0**\n\n- old\n")],
  ["a title in plain text", file("1.0.0\nJanuary 2026\n\n### Added\n\n- old\n")],
  ["text above entries without a group", file("First release\n\n- old\n")],
  ["a group twice", file("### Fixed\n\n- a\n\n### Fixed\n\n- b\n")],
  ["text in a group", file("### Fixed\n\nIn short.\n\n- a\n")],
  ["a file that is not UTF-8", file("- caf\uFFFD\n")],
  ["a release heading in a code block", file("```md\n## [2.0.0]\n```\n")],
  ["a commented-out heading", file("<!--\n## [2.0.0]\n-->\n")],
  ["a code block that never ends", file("```\n- a\n")],
  ["two Unreleased sections", file("- a\n\n## [Unreleased]\n\n- b\n")],
  ["a release above Unreleased", `## [2.0.0]\n\n- x\n\n${file("- a\n")}`],
  [
    "a patch release headed as a group",
    file("- a\n", `### [1.0.1] (2026-01-02)\n\n- x\n\n${HISTORY}`),
  ],
  ["one release twice", file("- a\n", `${HISTORY}\n${HISTORY}`)],
  ["an indented release heading", file("- a\n", ` ${HISTORY}`)],
])("Given %s, Then the changelog is left to git", (_name, text) => {
  expect(changelogLayout(text)).toBeNull();
});

test.each(["## v1.0.0", "## pkg@1.0.0", "## 2026-01-01", "# 1.0.0", "## Older"])(
  "Given %s after Unreleased, When an entry is added, Then Unreleased ends there",
  (heading) => {
    const history = HISTORY.replace("## [1.0.0]", heading);
    expect(splitUnreleased(file("- a\n", history))[2]).toBe(history);
  },
);
