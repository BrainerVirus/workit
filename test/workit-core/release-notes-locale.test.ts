import { expect, test } from "bun:test";
import { withLanguageLine } from "@/packages/workit-core/src/core/release-notes";

// The workspace's releaseNotesLocale (#773 item 3): one header line in the
// notes draft names the language the writer uses; unset, the draft is unchanged.

const NOTES = "## Changes\n\n### Fixed\n\n- the widget\n";

test("Given locale es, When the language line is added, Then the draft opens naming Spanish", () => {
  expect(withLanguageLine(NOTES, "es")).toBe(
    `<!-- Write these release notes in Spanish (es). -->\n\n${NOTES}`,
  );
});

test("Given locale pt-BR, When added twice, Then one line names Brazilian Portuguese", () => {
  const once = withLanguageLine(NOTES, "pt-BR");
  expect(withLanguageLine(once, "pt-BR")).toBe(once);
  expect(once.split("\n")[0]).toBe(
    "<!-- Write these release notes in Brazilian Portuguese (pt-BR). -->",
  );
});

test("Given no locale, When the line is applied, Then the draft is unchanged", () => {
  expect(withLanguageLine(NOTES, null)).toBe(NOTES);
});
