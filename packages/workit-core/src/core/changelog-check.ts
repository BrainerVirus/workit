// `workit changelog check`: does the changelog still say what each release
// shipped? A merge without the changelog driver, or a hand, can put a new entry
// under a version that is already out (#1398). It reads the file and the
// release tags only, so CI can run it on the merged result.
//
// Every entry under `## [x.y.z]` has to be in the changelog at that release's
// tag, under any heading: a tag usually still lists its entries in
// [Unreleased]. And what the release shipped has to be in the file still. An
// entry counts as the same while its first 100 characters are, as for the roll.
// A correction of those is told by counting, never by likeness: in one group of
// one release, as many entries that the tag does not know as entries of the tag
// that are gone. Whatever else is meant (a split entry, a later introduction, a
// deleted entry) is accepted by one line under the release's heading that says
// how much differs, `<!-- corrected 1.2.0: 2 new, 1 gone -->`: a later misplaced
// entry changes the count, and is seen again.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  compareVersions,
  defaultTagPrefix,
  entryKeys,
  entryTitle,
  gitExec,
  groupName,
  parseChangelog,
  RELEASE_VERSION,
  renderChangelog,
  sectionGroups,
  isUnreleased,
  tagSnapshots,
  type ChangelogDoc,
  type Entry,
  type Exec,
  type Group,
  type TagSnapshot,
} from "./changelog-roll";
import { writeFileAtomic } from "./safe-write";

export type ChangelogFinding = {
  /**
   * `new-in-release`: under a release whose tag does not have it.
   * `older-release`: under a release, but an older one (`belongs`) shipped it.
   * `gone`: shipped by the release, and nowhere in the file.
   * `repeated`: under [Unreleased], and word for word under a release.
   * `no-release`: a version newer than the oldest tag that has no tag.
   * `no-file`: the release's tag has no changelog to compare with.
   */
  kind: "new-in-release" | "older-release" | "gone" | "repeated" | "no-release" | "no-file";
  version: string;
  /** 1-based line in the changelog; the release's heading for what has no line of its own. */
  line: number;
  /** The entry's first words; "" for `no-release` and `no-file`. */
  title: string;
  /** `Fixed`, or "" above the first group. */
  group: string;
  /** Only then does `--fix` move it: nothing else in the release differs from its tag. */
  certain: boolean;
  /** `older-release`: the release that shipped it. */
  belongs?: string;
};

/** A release that differs from its tag just as its `corrected` line says. */
export type AcceptedRelease = { version: string; added: number; gone: number };

type Placed = { entry: Entry; group: string };

const MARKER = /^<!--\s*corrected\s+(\S+):\s*(\d+) new, (\d+) gone\s*-->$/u;
const placed = (section: ChangelogDoc["sections"][number]): Placed[] =>
  sectionGroups(section).flatMap((group) =>
    group.entries
      .filter((entry) => !MARKER.test(entry.lines.join(" ").trim()))
      .map((entry) => ({ entry, group: groupName(group) })),
  );

const byGroup = (entries: Placed[]): Map<string, Placed[]> => {
  const groups = new Map<string, Placed[]>();
  for (const one of entries) groups.set(one.group, [...(groups.get(one.group) ?? []), one]);
  return groups;
};

/** What is wrong with the changelog `text`; `textAt` reads the changelog at a tag. */
export function changelogFindings(
  text: string,
  snapshots: TagSnapshot[],
  textAt: (tag: string) => string,
  /** Filled with the releases whose difference a line in the file accepts. */
  accepted: AcceptedRelease[] = [],
): ChangelogFinding[] {
  const doc = parseChangelog(text);
  const findings: ChangelogFinding[] = [];
  const sections = doc.sections.filter(({ name }) => RELEASE_VERSION.test(name));
  // A release from before the changelog existed has nothing to compare with.
  const first = snapshots.findIndex(({ missing }) => !missing);
  const here = new Set<string>();
  /** The release sections that hold an entry, by its whole text. */
  const holders = new Map<string, Set<string>>();
  for (const section of doc.sections)
    for (const { entry } of placed(section)) {
      const { short, full } = entryKeys(entry);
      here.add(short).add(full);
      if (RELEASE_VERSION.test(section.name))
        holders.set(full, (holders.get(full) ?? new Set<string>()).add(section.name));
    }

  for (const section of sections) {
    const version = section.name;
    const heading = { version, line: section.start + 1, title: "", group: "", certain: false };
    const at = snapshots.findIndex((one) => one.version === version);
    const tag = snapshots[at];
    if (!tag) {
      if (snapshots[0] && compareVersions(version, snapshots[0].version) > 0)
        findings.push({ ...heading, kind: "no-release" });
      continue;
    }
    if (at < first) continue;
    const entries = placed(section);
    const corrected = section.raw.map((line) => MARKER.exec(line.trim())).find(Boolean);
    const isAccepted = (added: number, gone: number): boolean => {
      if (
        corrected?.[1] !== version ||
        Number(corrected[2]) !== added ||
        Number(corrected[3]) !== gone
      )
        return false;
      accepted.push({ version, added, gone });
      return true;
    };
    if (tag.missing) {
      if (entries.length && !isAccepted(entries.length, 0))
        findings.push({ ...heading, kind: "no-file" });
      continue;
    }
    const before = snapshots.slice(0, at);
    const previous = before.at(-1)?.keys ?? new Set<string>();
    const strays = entries.filter(({ entry }) => !tag.keys.has(entryKeys(entry).short));
    // An entry of an older release that its own section lacks. An entry of
    // every release ("Dependencies bumped.") stands in both.
    const older = entries.flatMap(({ entry, group }) => {
      const { short, full } = entryKeys(entry);
      const from = previous.has(short) ? before.find(({ keys }) => keys.has(short)) : undefined;
      return from &&
        !holders.get(full)?.has(from.version) &&
        sections.some((s) => s.name === from.version)
        ? [{ entry, group, belongs: from.version }]
        : [];
    });
    // The keys say cheaply whether the tag's text has to be read again.
    const gone = [...tag.keys].some((key) => !previous.has(key) && !here.has(key))
      ? parseChangelog(textAt(tag.tag))
          .sections.flatMap(placed)
          .filter(({ entry }) => {
            const { short } = entryKeys(entry);
            return !previous.has(short) && !here.has(short);
          })
      : [];
    const added = strays.length + older.length;
    if (!added && !gone.length) continue;
    if (isAccepted(added, gone.length)) continue;
    // Moving is safe only where all the rest reads as it was shipped.
    const rest = new Set([...strays, ...older].map(({ entry }) => entry));
    const untouched =
      !gone.length &&
      entries.every(({ entry }) => rest.has(entry) || tag.keys.has(entryKeys(entry).full));
    const shippedText = strays.length && untouched ? collapsedText(textAt(tag.tag)) : "";
    for (const { entry, group, belongs } of older)
      findings.push({
        ...heading,
        kind: "older-release",
        line: entry.line,
        title: entryTitle(entry),
        group,
        certain: untouched,
        belongs,
      });
    const [strayGroups, goneGroups] = [byGroup(strays), byGroup(gone)];
    for (const group of new Set([...strayGroups.keys(), ...goneGroups.keys()])) {
      const [mine, lost] = [strayGroups.get(group) ?? [], goneGroups.get(group) ?? []];
      // Each unknown entry stands for one that is gone: corrections. With an
      // accepted count for the release, that count is the only measure.
      if (mine.length === lost.length && !corrected) continue;
      for (const { entry } of mine)
        findings.push({
          ...heading,
          kind: "new-in-release",
          line: entry.line,
          title: entryTitle(entry),
          group,
          certain:
            untouched &&
            /^[-*]\s/u.test(entry.lines[0] ?? "") &&
            !shippedText.includes(entryKeys(entry).full),
        });
      for (const { entry } of lost)
        findings.push({ ...heading, kind: "gone", title: entryTitle(entry), group });
    }
  }

  const unreleased = doc.sections.find(isUnreleased);
  for (const { entry, group } of unreleased ? placed(unreleased) : []) {
    const [version] = holders.get(entryKeys(entry).full) ?? [];
    if (version !== undefined)
      findings.push({
        kind: "repeated",
        version,
        line: entry.line,
        title: entryTitle(entry),
        group,
        certain: false,
      });
  }
  return findings.toSorted((a, b) => a.line - b.line);
}

/** A changelog's text on one line, as entry keys are written. */
const collapsedText = (text: string): string =>
  text
    .split("\n")
    .map((line) => line.trim())
    .join(" ")
    .replace(/\s+/gu, " ")
    .toLowerCase();

/** Adds `entry` to the group of `section` with that `###` heading, made when it is not there. */
export function putEntry(
  section: ChangelogDoc["sections"][number],
  heading: string | null,
  entry: Entry,
): void {
  section.groups ??= sectionGroups(section);
  const name = groupName({ heading, entries: [] });
  const into = section.groups.find((one) => groupName(one) === name);
  if (into) into.entries.push(entry);
  // Entries without a heading stand above the groups.
  else if (heading === null) section.groups.unshift({ heading, entries: [entry] });
  else section.groups.push({ heading, entries: [entry] });
}

/**
 * `text` with every certain finding mended: a new entry goes to the same group
 * of [Unreleased], one of an older release to that release.
 */
export function mendChangelog(text: string, findings: readonly ChangelogFinding[]): string {
  const certain = new Map(findings.filter((f) => f.certain).map((f) => [f.line, f]));
  if (!certain.size) return text;
  const doc = parseChangelog(text);
  if (!doc.sections.some(isUnreleased))
    doc.sections.unshift({
      name: "Unreleased",
      heading: "## [Unreleased]",
      start: -1,
      raw: ["## [Unreleased]"],
    });
  const moves: Array<{ to: string | undefined; group: Group; entry: Entry }> = [];
  for (const section of doc.sections) {
    const groups = sectionGroups(section);
    for (const group of groups)
      for (const entry of group.entries) {
        const finding = certain.get(entry.line);
        if (finding) moves.push({ to: finding.belongs, group, entry });
      }
    if (!groups.some((group) => group.entries.some((entry) => certain.has(entry.line)))) continue;
    section.groups = groups;
    for (const group of groups)
      group.entries = group.entries.filter((entry) => !certain.has(entry.line));
  }
  for (const { to, group, entry } of moves) {
    const section = doc.sections.find((one) => (to ? one.name === to : isUnreleased(one)));
    if (!section) continue;
    putEntry(section, group.heading, entry);
  }
  const mended = renderChangelog(doc);
  return text.includes("\r\n") ? mended.replaceAll("\n", "\r\n") : mended;
}

/**
 * A heading that names a version: `## v1.0.0`, `## Version 1.0.0`, `## pkg@1.0.0`,
 * and `### 1.0.0`. One that `parseChangelog` does not read would hide its release.
 */
const UNREAD_RELEASE = /^(?:#{1,2}\s+(?:\[?[^\s\d]\S*\s+)?\[?(?:\S+@)?|###\s+\[?)v?\d+\.\d+\.\d+/iu;

export type ChangelogCheck =
  | {
      ok: true;
      path: string;
      tagPrefix: string;
      tags: number;
      /** What is still wrong (after the mending, with `fix`). */
      findings: ChangelogFinding[];
      mended: ChangelogFinding[];
      accepted: AcceptedRelease[];
    }
  | { ok: false; code: "not_found" | "unchecked"; path: string; error: string; unblock: string };

/** Checks the changelog at `input.path` against the release tags here; `fix` writes the mended file. */
export function runChangelogCheck(input: {
  cwd: string;
  path?: string;
  tagPrefix?: string;
  fix?: boolean;
  exec?: Exec;
}): ChangelogCheck {
  const rel = input.path ?? "CHANGELOG.md";
  const file = path.resolve(input.cwd, rel);
  if (!existsSync(file))
    return {
      ok: false,
      code: "not_found",
      path: rel,
      error: `${rel}: no such changelog`,
      unblock: "workit changelog check --path <file>",
    };
  const text = readFileSync(file, "utf8");
  const exec = input.exec ?? gitExec(input.cwd);
  const tagPrefix = input.tagPrefix ?? defaultTagPrefix(input.cwd, text, exec);
  const atTag = `./${path.relative(input.cwd, file).split(path.sep).join("/")}`;
  const unchecked = (why: string): ChangelogCheck => ({
    ok: false,
    code: "unchecked",
    path: rel,
    error: `${rel}: not checked: ${why}`,
    unblock: `git fetch origin 'refs/tags/${tagPrefix}*:refs/tags/${tagPrefix}*'  # with --depth=1 in a shallow clone; then: workit changelog check`,
  });
  let snapshots: TagSnapshot[];
  try {
    snapshots = tagSnapshots(exec, tagPrefix, atTag);
  } catch (error) {
    return unchecked(
      `the ${tagPrefix}* tags could not be read (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`,
    );
  }
  const versions = parseChangelog(text).sections.filter(({ name }) => RELEASE_VERSION.test(name));
  if (versions.length && !snapshots.length)
    return unchecked(`it has released versions, and no ${tagPrefix}<x.y.z> tag is here`);
  const unread = text
    .split(/\r?\n/u)
    .findIndex(
      (line) =>
        UNREAD_RELEASE.test(line) && !parseChangelog(line).sections[0]?.name.match(RELEASE_VERSION),
    );
  if (unread >= 0)
    return {
      ok: false,
      code: "unchecked",
      path: rel,
      error: `${rel}:${unread + 1}: not checked: this release heading cannot be read; a release starts with "## [1.0.0]" or "## 1.0.0"`,
      unblock: `write that heading as "## [<version>]", then: workit changelog check`,
    };
  if (versions.length && snapshots.every(({ missing }) => missing))
    return {
      ok: false,
      code: "unchecked",
      path: rel,
      error: `${rel}: not checked: no ${tagPrefix}<x.y.z> tag has this file, so there is nothing to compare with`,
      unblock: `if the file has moved, move it back or check from the next release on; if it is new, the same: workit changelog check`,
    };
  const textAt = (tag: string) => exec("git", ["show", `${tag}:${atTag}`]);
  const accepted: AcceptedRelease[] = [];
  const found = changelogFindings(text, snapshots, textAt, accepted);
  const done = { ok: true as const, path: rel, tagPrefix, tags: snapshots.length, accepted };
  if (!input.fix) return { ...done, findings: found, mended: [] };
  const mended = mendChangelog(text, found);
  if (mended !== text) writeFileAtomic(realpathSync(file), mended);
  return {
    ...done,
    findings: changelogFindings(mended, snapshots, textAt),
    mended: found.filter((one) => one.certain),
  };
}

/** One finding as a line for a person: the entry, where it belongs and what mends it. */
export function findingLine(file: string, finding: ChangelogFinding): string {
  const { kind, version, line, title, group, certain, belongs } = finding;
  const at = `${file}:${line}`;
  const place = `[${belongs ?? "Unreleased"}]${group ? `, ${group}` : ""}`;
  const fix = certain ? "workit changelog check --fix" : "move it by hand";
  switch (kind) {
    case "no-release":
      return `${at} [${version}] has no release tag. Fetch the tags; if there is no such release, move its entries to [Unreleased]`;
    case "no-file":
      return `${at} the tag of release ${version} has no ${file}, so its entries cannot be compared`;
    case "repeated":
      return `${at} "${title}" is under [Unreleased], and word for word under [${version}]. Fix: delete it from [Unreleased], or, if it is new, say it in other words`;
    case "gone":
      return `${at} "${title}"${group ? ` (${group})` : ""} was shipped in ${version} and is no longer in the file. Fix: put it back under [${version}]`;
    case "older-release":
      return `${at} "${title}" is under [${version}], but release ${belongs} shipped it. It belongs under ${place}. Fix: ${fix}`;
    case "new-in-release":
      return `${at} "${title}" is under [${version}], but release ${version} does not have it. It belongs under ${place}. Fix: ${fix}`;
  }
}
