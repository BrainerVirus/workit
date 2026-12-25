// `workit changelog check`: does the changelog still say what each release
// shipped? A merge without the changelog driver, or a hand, can put a new entry
// under a version that is already out (#1398). It reads the file and the
// release tags only, so CI can run it on the merged result.
//
// Every entry under `## [x.y.z]` has to be in the changelog at that release's
// tag, under any heading: a tag usually still lists its entries in
// [Unreleased]. A corrected entry is told from a new one by counting, never by
// likeness: a correction takes the place of an entry the release shipped, so
// that one is gone from the whole file, while a new entry replaces nothing. In
// one group of one release there may be as many entries the tag does not know
// as entries of the tag that are gone. An entry moved back to [Unreleased] is
// not gone, and a correction after an entry's first 100 characters is no
// change at all, as for the roll. What this cannot see: a new entry in a group
// from which a released one was deleted.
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
  type TagSnapshot,
} from "./changelog-roll";
import { writeFileAtomic } from "./safe-write";

export type ChangelogFinding = {
  /**
   * `new-in-release`: under a release whose tag does not have it.
   * `repeated`: under [Unreleased], and word for word under a release.
   * `no-release`: a version newer than the oldest tag that has no tag.
   */
  kind: "new-in-release" | "repeated" | "no-release";
  version: string;
  /** 1-based line in the changelog. */
  line: number;
  /** The entry's first words; "" for `no-release`. */
  title: string;
  /** `Fixed`, or "" above the first group. */
  group: string;
  /** False when a correction in the same group makes it one of several: a person has to say which. */
  certain: boolean;
};

type Placed = { entry: Entry; group: string; version: string };

const released = (doc: ChangelogDoc): Placed[] =>
  doc.sections
    .filter((section) => RELEASE_VERSION.test(section.name))
    .flatMap((section) =>
      sectionGroups(section).flatMap((group) =>
        group.entries.map((entry) => ({ entry, group: groupName(group), version: section.name })),
      ),
    );

/** What is wrong with the changelog `text`; `textAt` reads the changelog at a tag. */
export function changelogFindings(
  text: string,
  snapshots: TagSnapshot[],
  textAt: (tag: string) => string,
): ChangelogFinding[] {
  const doc = parseChangelog(text);
  const findings: ChangelogFinding[] = [];
  const entries = released(doc);
  const oldest = snapshots[0]?.version;
  for (const { name, start } of doc.sections)
    if (
      oldest !== undefined &&
      RELEASE_VERSION.test(name) &&
      compareVersions(name, oldest) > 0 &&
      !snapshots.some(({ version }) => version === name)
    )
      findings.push({
        kind: "no-release",
        version: name,
        line: start + 1,
        title: "",
        group: "",
        certain: true,
      });

  const strays = new Map<string, Placed[]>();
  for (const placed of entries) {
    const tag = snapshots.find(({ version }) => version === placed.version);
    if (!tag || tag.keys.has(entryKeys(placed.entry).short)) continue;
    const place = `${placed.version}\n${placed.group}`;
    strays.set(place, [...(strays.get(place) ?? []), placed]);
  }
  if (strays.size) {
    const here = new Set(
      doc.sections.flatMap((section) =>
        sectionGroups(section).flatMap((g) => g.entries.map((entry) => entryKeys(entry).short)),
      ),
    );
    for (const group of strays.values()) {
      const [{ version, group: name }] = group;
      const at = snapshots.findIndex((one) => one.version === version);
      const before = snapshots[at - 1]?.keys ?? new Set<string>();
      const gone = parseChangelog(textAt(snapshots[at].tag))
        .sections.flatMap(sectionGroups)
        .filter((one) => groupName(one) === name)
        .flatMap((one) => one.entries.map((entry) => entryKeys(entry).short))
        .filter((key) => !before.has(key) && !here.has(key)).length;
      if (group.length <= gone) continue;
      for (const { entry } of group)
        findings.push({
          kind: "new-in-release",
          version,
          line: entry.line,
          title: entryTitle(entry),
          group: name,
          certain: gone === 0,
        });
    }
  }

  const shipped = new Map(
    entries.map(({ entry, version }) => [entryKeys(entry).full, version] as const).toReversed(),
  );
  const unreleased = doc.sections.find(isUnreleased);
  for (const group of unreleased ? sectionGroups(unreleased) : [])
    for (const entry of group.entries) {
      const version = shipped.get(entryKeys(entry).full);
      if (version !== undefined)
        findings.push({
          kind: "repeated",
          version,
          line: entry.line,
          title: entryTitle(entry),
          group: groupName(group),
          certain: true,
        });
    }
  return findings.toSorted((a, b) => a.line - b.line);
}

/**
 * `text` with every certain finding mended: a new entry goes from the release
 * to the same group of [Unreleased], and a repeated one leaves [Unreleased].
 */
export function mendChangelog(text: string, findings: readonly ChangelogFinding[]): string {
  const lines = new Set(
    findings.filter((f) => f.certain && f.kind !== "no-release").map((f) => f.line),
  );
  if (!lines.size) return text;
  const doc = parseChangelog(text);
  let unreleased = doc.sections.find(isUnreleased);
  if (!unreleased) {
    unreleased = { name: "Unreleased", heading: "## [Unreleased]", start: 0, raw: [], groups: [] };
    doc.sections.unshift(unreleased);
  }
  const target = (unreleased.groups ??= sectionGroups(unreleased));
  for (const group of target)
    group.entries = group.entries.filter((entry) => !lines.has(entry.line));
  for (const section of doc.sections) {
    if (section === unreleased) continue;
    const groups = sectionGroups(section);
    if (!groups.some((group) => group.entries.some((entry) => lines.has(entry.line)))) continue;
    section.groups = groups;
    for (const group of groups) {
      const moved = group.entries.filter((entry) => lines.has(entry.line));
      if (!moved.length) continue;
      group.entries = group.entries.filter((entry) => !lines.has(entry.line));
      const into = target.find((one) => groupName(one) === groupName(group));
      if (into) into.entries.push(...moved);
      // Text without a heading stands above the groups.
      else if (group.heading === null) target.unshift({ heading: null, entries: moved });
      else target.push({ heading: group.heading, entries: moved });
    }
  }
  const mended = renderChangelog(doc);
  return text.includes("\r\n") ? mended.replaceAll("\n", "\r\n") : mended;
}

export type ChangelogCheck =
  | {
      ok: true;
      path: string;
      tagPrefix: string;
      tags: number;
      /** What is still wrong (after the mending, with `fix`). */
      findings: ChangelogFinding[];
      mended: ChangelogFinding[];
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
  const textAt = (tag: string) => exec("git", ["show", `${tag}:${atTag}`]);
  const found = changelogFindings(text, snapshots, textAt);
  const done = { ok: true as const, path: rel, tagPrefix, tags: snapshots.length };
  if (!input.fix) return { ...done, findings: found, mended: [] };
  const mended = mendChangelog(text, found);
  if (mended !== text) writeFileAtomic(realpathSync(file), mended);
  return {
    ...done,
    findings: changelogFindings(mended, snapshots, textAt),
    mended: found.filter((one) => one.certain && one.kind !== "no-release"),
  };
}

/** One finding as a line for a person: the entry, where it belongs and what mends it. */
export function findingLine(file: string, finding: ChangelogFinding): string {
  const { kind, version, line, title, group, certain } = finding;
  const at = `${file}:${line}`;
  if (kind === "no-release")
    return `${at} [${version}] has no release tag. Fetch the tags; if there is no such release, move its entries to [Unreleased]`;
  if (kind === "repeated")
    return `${at} "${title}" is under [Unreleased], and word for word under [${version}], which shipped it. Fix: workit changelog check --fix takes it out of [Unreleased]; a new entry needs words of its own`;
  const belongs = `[Unreleased]${group ? `, ${group}` : ""}`;
  return certain
    ? `${at} "${title}" is under [${version}], but release ${version} does not have it. It belongs under ${belongs}. Fix: workit changelog check --fix`
    : `${at} "${title}" is under [${version}], but release ${version} does not have it. Either this or another entry named here is new, and the rest are corrections: move the new one to ${belongs} by hand`;
}
