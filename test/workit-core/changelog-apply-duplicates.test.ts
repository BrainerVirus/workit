import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { changelogApply } from "@/packages/workit-core/src/core/changelog";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const DUPLICATED = `# Changelog

## [Unreleased]

### Fixed

- first fix

### Added

- an add

### Fixed

- second fix

`;

const setup = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-changelog-dups-"));
  dirs.push(dir);
  writeFileSync(path.join(dir, "CHANGELOG.md"), DUPLICATED);
  return dir;
};

test("Given two ### Fixed headings, When apply adds a Fixed entry, Then only the first gains it, the second is untouched and a note names --normalize-only", () => {
  const dir = setup();
  const result = changelogApply({
    workspace_root: dir,
    entries: { Fixed: ["new fix"] },
  });
  expect(result.error).toBeUndefined();
  expect(readFileSync(path.join(dir, "CHANGELOG.md"), "utf8")).toBe(
    DUPLICATED.replace("- first fix\n", "- new fix\n- first fix\n"),
  );
  expect(result.note).toContain("--normalize-only");
});

test("Given two ### Fixed headings and an entry the second holds, When apply adds it, Then it is not added again", () => {
  const dir = setup();
  changelogApply({ workspace_root: dir, entries: { Fixed: ["second fix"] } });
  expect(readFileSync(path.join(dir, "CHANGELOG.md"), "utf8")).toBe(DUPLICATED);
});

test("Given --normalize-only, When it runs, Then duplicate headings fold into the first", () => {
  const dir = setup();
  const result = changelogApply({ workspace_root: dir, normalize_only: true });
  const text = readFileSync(path.join(dir, "CHANGELOG.md"), "utf8");
  expect(text.match(/### Fixed/g)).toHaveLength(1);
  expect(text).toContain("- first fix");
  expect(text.indexOf("- second fix")).toBeLessThan(text.indexOf("### Added"));
  expect(result.note).toBeUndefined();
});

test("Given duplicate headings under a released version, When apply adds an entry, Then the released section is untouched", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-changelog-dups-"));
  dirs.push(dir);
  const released = `## [1.0.0] - 2026-01-01\n\n### Fixed\n\n- old one\n\n### Fixed\n\n- old two\n`;
  writeFileSync(path.join(dir, "CHANGELOG.md"), `# Changelog\n\n## [Unreleased]\n\n${released}`);
  const result = changelogApply({ workspace_root: dir, entries: { Fixed: ["new fix"] } });
  expect(result.error).toBeUndefined();
  const text = readFileSync(path.join(dir, "CHANGELOG.md"), "utf8");
  expect(text.endsWith(released)).toBe(true);
  expect(text).toContain("### Fixed\n\n- new fix\n");
  expect(result.note).toBeUndefined();
});
