// Three-way merge of a Keep a Changelog file for `workit changelog merge`, a git
// merge driver: two branches that each add bullets under `## [Unreleased]` merge
// without a conflict. Only the Unreleased body is merged here; the caller hands
// the rest of the file to `git merge-file`, so a conflict elsewhere keeps git's
// normal markers.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitError, git, operationInProgress } from "../git/ops";
import { GIT_TIMEOUTS } from "../git/rev";
import { DEFAULT_CHANGELOG_PATH, workspaceChangelog } from "./workspaces";
import { isChangelogGlob, isChangelogPath } from "./changelog-gate";
import { enteredReleases, movedEntries } from "./changelog-roll";
import { splitSections } from "./changelog";
import { changelogLayout, type ChangelogLayout } from "./changelog-layout";

/** A `###` group, or one labelled part of it (`#### core`, or `**core**` alone on a line). */
type Section = {
  group: string;
  /** The label's line; "" before the first one. */
  label: string;
  heading: string;
  prose: string;
  entries: string[];
  /** The whole part, when it holds more than text and entries: git merges that. */
  raw: string | null;
};

const headingId = (heading: string): string =>
  heading
    .replace(/^###\s+/u, "")
    .trim()
    .toLowerCase();

const LINK_DEFINITION = /^\[[^\]]+\]:\s+\S/u;
/** The id of the link definitions, which stand after the last group. */
const LINKS = "\n";
const BULLET = /^[-*]\s+\S/u;
const LABEL = /^(?:####\s+\S.*|\*\*[^*]+\*\*:?|__[^_]+__:?)\s*$/u;
/** A line at the margin that is no plain text: a deeper heading, a table, a numbered item, a fence. */
const STRUCTURE = /^(?:#{5,}\s|\||\d+[.)]\s|```|~~~|<)/u;

/** The text and entries of one part, or null when an entry is followed by other text at the margin. */
const plainPart = (lines: string[]): Pick<Section, "prose" | "entries"> | null => {
  const prose: string[] = [];
  const entries: string[][] = [];
  let blank = false;
  for (const line of lines) {
    const entry = entries.at(-1);
    if (BULLET.test(line)) entries.push([line]);
    else if (!entry) prose.push(line);
    else if (/^\S/u.test(line) && (blank || STRUCTURE.test(line))) return null;
    else entry.push(line);
    blank = !line.trim();
  }
  const text = (of: string[]) =>
    of
      .join("\n")
      .replace(/^(?:[ \t]*\n)+/u, "")
      .trimEnd();
  return { prose: text(prose), entries: entries.map(text) };
};

/**
 * An Unreleased body as parts: the text and entries above the first `###`
 * (group ""), each group once with its labelled parts, and the link definitions.
 */
const parseBody = (body: string): Section[] => {
  const all = body.replaceAll("\r\n", "\n").split("\n");
  const [above, groups] = splitSections(
    all.filter((line) => !LINK_DEFINITION.test(line)).join("\n"),
  );
  const lines = new Map<string, { heading: string; own: string[] }>();
  for (const { heading, body: own } of [{ heading: "", body: above }, ...groups]) {
    const id = headingId(heading);
    const known = lines.get(id) ?? { heading: heading.trimEnd(), own: [] };
    known.own.push(...own.map((line) => line.replace(/\n$/u, "")), "");
    lines.set(id, known);
  }
  const sections: Section[] = [];
  for (const [group, { heading, own }] of lines) {
    const parts: Array<{ label: string; own: string[] }> = [{ label: "", own: [] }];
    for (const line of own)
      if (LABEL.test(line)) parts.push({ label: line.trimEnd(), own: [] });
      else parts.at(-1)?.own.push(line);
    const read = parts.map(({ label, own: of }) => ({ label, part: plainPart(of) }));
    const once = new Set(parts.map(({ label }) => label)).size === parts.length;
    const mixed =
      parts.some(({ label }) => label.startsWith("#")) &&
      parts.some(({ label }) => /^[*_]/u.test(label));
    if (once && !mixed && read.every(({ part }) => part)) {
      for (const { label, part } of read)
        if (part && (label || part.prose || part.entries.length || parts.length === 1))
          sections.push({ group, label, heading, ...part, raw: null });
    } else {
      const raw = own
        .join("\n")
        .replace(/^(?:[ \t]*\n)+/u, "")
        .trimEnd();
      sections.push({ group, label: "", heading, prose: "", entries: [], raw });
    }
  }
  const links = all.map((line) => line.trimEnd()).filter((line) => LINK_DEFINITION.test(line));
  sections.push({ group: LINKS, label: "", heading: "", prose: "", entries: links, raw: null });
  return sections;
};

/** How often each side has something, and how often the merge has to. */
export const mergedCount = (base: number, ours: number, theirs: number): number => {
  if (ours === theirs || theirs === base) return ours;
  if (ours === base) return theirs;
  if (ours > base && theirs > base) return Math.max(ours, theirs);
  return ours < base && theirs < base ? Math.min(ours, theirs) : ours + theirs - base;
};

const tally = (items: Iterable<string>): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return counts;
};

const firstLine = (entry: string): string => (entry.split("\n", 1)[0] ?? "").toLowerCase();

const marked = (ours: string, theirs: string): string =>
  ["<<<<<<< ours", ours, "=======", theirs, ">>>>>>> theirs"].filter(Boolean).join("\n");

/**
 * What one side changed or took away and the other left alone is changed or
 * taken away. When both changed it, both stand between git's conflict markers:
 * that is for a person.
 */
const settle = (base = "", ours = "", theirs = ""): { text: string; conflict: boolean } => {
  if (ours === theirs || theirs === base) return { text: ours, conflict: false };
  if (ours === base) return { text: theirs, conflict: false };
  return { text: marked(ours, theirs), conflict: true };
};

/**
 * `settle` for the text above the entries, by paragraph: a roll takes a
 * release's introduction away while the other side writes the next one beside
 * it. Both sides writing, or one rewriting what the other took away, is a
 * conflict.
 */
const settleProse = (base = "", ours = "", theirs = ""): ReturnType<typeof settle> => {
  const [b, o, t] = [base, ours, theirs].map((text) => text.split(/\n\s*\n/u).filter(Boolean));
  const side = (paragraphs: string[]) => ({
    added: paragraphs.filter((one) => !b.includes(one)),
    gone: b.filter((one) => !paragraphs.includes(one)),
  });
  const [mine, other] = [side(o), side(t)];
  const both = mine.added.length > 0 && other.added.length > 0;
  const rewritten =
    mine.added.length + other.added.length > 0 && mine.gone.some((one) => other.gone.includes(one));
  if (ours !== theirs && (both || rewritten)) return settle(base, ours, theirs);
  const [kept, gone] = mine.added.length ? [o, other.gone] : [t, mine.gone];
  return { text: kept.filter((one) => !gone.includes(one)).join("\n\n"), conflict: false };
};

/**
 * The entries of one part. Each is its whole text, and equal ones are counted:
 * two "Updated dependencies:" with other lines below are two entries. Ours come
 * first, then theirs; an entry one side rewrote keeps its place. One that a
 * side rewrote and the other rewrote too, or took away, is a conflict.
 */
const settleEntries = (base: string[], ours: string[], theirs: string[]) => {
  const [b, o, t] = [base, ours, theirs].map(tally);
  const of = (counts: Map<string, number>, entry: string) => counts.get(entry) ?? 0;
  const left = new Map(
    [...new Set([...ours, ...theirs])].map((entry) => [
      entry,
      mergedCount(of(b, entry), of(o, entry), of(t, entry)),
    ]),
  );
  const goneFrom = (side: Map<string, number>, entry: string) => of(side, entry) < of(b, entry);
  const added = (side: Map<string, number>, first: string) =>
    [...side.keys()].filter(
      (entry) => firstLine(entry) === first && of(side, entry) > of(b, entry),
    );
  const contested = new Set(
    [...b.keys()]
      .filter((entry) => goneFrom(o, entry) && goneFrom(t, entry))
      .map(firstLine)
      .filter((first) => {
        const [mine, other] = [added(o, first), added(t, first)];
        return mine.join("\n") !== other.join("\n");
      }),
  );
  const out: string[] = [];
  const shown = new Set<string>();
  const take = (entry: string) => {
    const n = left.get(entry) ?? 0;
    if (n > 0) {
      left.set(entry, n - 1);
      out.push(entry);
    }
  };
  for (const side of [ours, theirs])
    for (const entry of side) {
      const first = firstLine(entry);
      if (contested.has(first)) {
        if (shown.has(first)) continue;
        shown.add(first);
        const both = [ours, theirs].map((all) =>
          all.filter((one) => firstLine(one) === first).join("\n"),
        );
        out.push(marked(both[0], both[1]));
      } else if (side === ours && !left.get(entry)) {
        const [rewritten] = goneFrom(t, entry)
          ? added(t, first).filter((one) => left.get(one))
          : [];
        if (rewritten !== undefined) take(rewritten);
      } else take(entry);
    }
  return { text: out.join("\n"), conflict: shown.size > 0 };
};

const VERSION_HEADING = /^##\s+(?:\[([^\]]+)\]|(?:(?:version|release)\s+)?v?(\d+\.\d+\.\d+))/iu;

/** The version each entry in `after` (the file below Unreleased) stands under, by its whole text. */
const releasedEntries = (after: string): Map<string, string> => {
  const found = new Map<string, string>();
  for (const section of after.split(/^(?=## )/mu)) {
    const match = VERSION_HEADING.exec(section);
    const body = section.slice(section.indexOf("\n") + 1);
    for (const { entries, group } of parseBody(body))
      for (const entry of group === LINKS ? [] : entries)
        if (!found.has(entry)) found.set(entry, match?.[1] ?? match?.[2] ?? "");
  }
  return found;
};

/** One text of a group that holds a table, a numbered list or the like: git merges its lines. */
const settleRaw = (base: string, ours: string, theirs: string): ReturnType<typeof settle> => {
  const one = settle(base, ours, theirs);
  if (!one.conflict || !base || !ours || !theirs) return one;
  const run = plainMerge(`${base}\n`, `${ours}\n`, `${theirs}\n`);
  return "error" in run ? one : { text: run.text.trimEnd(), conflict: !run.clean };
};

/**
 * The merged `## [Unreleased]` body (everything after that heading line).
 * `released` maps the entries released since the merge base to their version:
 * a roll moved them there, so the merge never puts them back; the version of
 * each entry left out for that is in `dropped`.
 */
const mergeUnreleasedBody = (
  base: string,
  ours: string,
  theirs: string,
  released: ReadonlyMap<string, string>,
): { body: string; dropped: string[]; conflict: boolean } => {
  const whole = (body: string) => ({ body, dropped: [], conflict: false });
  const holdsReleased = (body: string) =>
    parseBody(body).some(({ entries }) => entries.some((entry) => released.has(entry)));
  if (ours === theirs || (theirs === base && !holdsReleased(ours))) return whole(ours);
  if (ours === base && !holdsReleased(theirs)) return whole(theirs);
  const sides = [base, ours, theirs].map(parseBody);
  const dropped: string[] = [];
  let conflict = false;
  const settled = (one: ReturnType<typeof settle>): string => {
    conflict ||= one.conflict;
    return one.text;
  };
  const [, o, t] = sides;
  const groups = [...new Set([...o, ...t].map((s) => s.group))].filter((id) => id !== LINKS);
  const bodyParts: string[] = [];
  for (const group of [...groups, LINKS]) {
    const mine = sides.map((side) => side.filter((s) => s.group === group));
    const heading = (mine[1][0] ?? mine[2][0])?.heading ?? "";
    const text = (parts: Section[]) =>
      parts
        .map((s) => s.raw ?? [s.label, s.prose, s.entries.join("\n")].filter(Boolean).join("\n\n"))
        .filter(Boolean)
        .join("\n\n");
    const parts: string[] = [];
    if (mine.some((side) => side.some(({ raw }) => raw !== null)))
      parts.push(settled(settleRaw(text(mine[0]), text(mine[1]), text(mine[2]))));
    else
      for (const label of new Set([...mine[1], ...mine[2]].map((s) => s.label))) {
        const [was, one, other] = mine.map((side) => side.find((s) => s.label === label));
        const entriesOf = (section: Section | undefined) => section?.entries ?? [];
        const isDropped = (entry: string) => {
          const inBoth = entriesOf(one).includes(entry) && entriesOf(other).includes(entry);
          return released.has(entry) && (inBoth || !entriesOf(was).includes(entry));
        };
        for (const entry of new Set([...entriesOf(one), ...entriesOf(other)]))
          if (isDropped(entry)) dropped.push(released.get(entry) ?? "");
        const [b1, o1, t1] = [was, one, other].map((s) =>
          entriesOf(s).filter((entry) => !isDropped(entry)),
        );
        const prose = settled(settleProse(was?.prose, one?.prose, other?.prose));
        const entries = settled(settleEntries(b1, o1, t1));
        // A label a side took away goes with what was under it.
        if (prose || entries || (label && one && other))
          parts.push([label, prose, entries].filter(Boolean).join("\n\n"));
      }
    const kept = parts.filter(Boolean);
    // A group that a side emptied goes; one that never had an entry stays.
    const emptied =
      (mine[0].length && (!mine[1].length || !mine[2].length)) || mine.some((side) => text(side));
    if (!kept.length && (emptied || !heading)) continue;
    bodyParts.push([heading, ...kept].filter(Boolean).join("\n\n"));
  }
  const body = bodyParts.length ? `\n${bodyParts.join("\n\n")}\n\n` : "\n";
  // A CRLF file keeps CRLF throughout.
  return {
    body: ours.includes("\r\n") ? body.replaceAll("\n", "\r\n") : body,
    dropped,
    conflict,
  };
};

/** The lines of a file that a merge has to account for: headings a merge folds are left out. */
export const countedLines = (text: string): Map<string, number> =>
  tally(
    text
      .split("\n")
      .map((line) => line.trimEnd())
      .filter((line) => line && !/^#{2,3}\s/u.test(line)),
  );

/**
 * The first line that `merged` has less or more often than the three versions
 * allow, or null: the last defence before a result of the driver is used. It
 * knows lines only, nothing of entries or groups, so a mistake in reading the
 * file shows here. In a conflict both texts stand in the file, so only a line
 * that is missing counts.
 */
export const lineAstray = (
  base: string,
  ours: string,
  theirs: string,
  merged: string,
  clean = true,
): string | null => {
  const [b, o, t, m] = [base, ours, theirs, merged].map(countedLines);
  for (const line of new Set([...o.keys(), ...t.keys(), ...(clean ? m.keys() : [])])) {
    const [was, mine, other] = [b, o, t].map((counts) => counts.get(line) ?? 0);
    const least = mergedCount(was, mine, other);
    // Both sides added it: the same entry once, or two entries that share the line.
    const most = mine > was && other > was ? mine + other - was : least;
    const n = m.get(line) ?? 0;
    // A label stands again above a new entry when a roll took the old ones away.
    if (n < least || (clean && n > most && !LABEL.test(line))) return line;
  }
  return null;
};

/**
 * Replace each file's Unreleased body with the merged body, so only text
 * outside Unreleased can still differ.
 */
const withMergedUnreleased = (
  base: ChangelogLayout,
  ours: ChangelogLayout,
  theirs: ChangelogLayout,
): { base: string; ours: string; theirs: string; dropped: string[]; conflict: boolean } => {
  const { before: bBefore, body: bBody, after: bAfter } = base;
  const { before: oBefore, body: oBody, after: oAfter } = ours;
  const { before: tBefore, body: tBody, after: tAfter } = theirs;
  // Only entries released since the merge base: an old release can have the
  // same words ("Dependencies bumped.") as a genuinely new entry.
  const old = releasedEntries(bAfter);
  const released = new Map(
    [...releasedEntries(tAfter), ...releasedEntries(oAfter)].filter(([entry]) => !old.has(entry)),
  );
  const merged = mergeUnreleasedBody(bBody, oBody, tBody, released);
  const { dropped, conflict } = merged;
  // At the end of the file no blank line follows, as none did.
  const body =
    bAfter || oAfter || tAfter ? merged.body : merged.body.replace(/(\r?\n)(?:\r?\n)+$/u, "$1");
  return {
    dropped,
    conflict,
    base: bBefore + body + bAfter,
    ours: oBefore + body + oAfter,
    theirs: tBefore + body + tAfter,
  };
};

export const CHANGELOG_DRIVER = "workit-changelog";
/**
 * Git runs the driver through sh. When `workit` cannot run (not on PATH: 127,
 * an older CLI without the verb: 2), git would leave a conflicted file holding
 * only ours with no markers, and a quick `git add` would drop theirs; falling
 * back to `git merge-file` leaves normal markers instead. Exit 0 or 1 is the
 * driver's own answer and is passed through untouched.
 */
export const CHANGELOG_DRIVER_COMMAND =
  'workit changelog merge %O %A %B; s=$?; [ "$s" -le 1 ] && exit "$s"; git merge-file %A %O %B';

/** The `.gitattributes` file `driver install` edits: the one at the work tree root. */
export const gitattributesPath = (root: string): string => path.join(root, ".gitattributes");

/** `git merge-file` over three files, the result in `ours`, with the algorithm of `git merge`. */
const mergeFiles = (dir: string, ours: string, base: string, theirs: string) => {
  const args = (...algorithm: string[]) => [
    "merge-file",
    ...algorithm,
    "-L",
    "ours",
    "-L",
    "base",
    "-L",
    "theirs",
    ours,
    base,
    theirs,
  ];
  const run = git(dir, args("--diff-algorithm=histogram"), { timeoutMs: 30_000 });
  // Git before 2.44 does not know the option.
  return run.status === 129 ? git(dir, args(), { timeoutMs: 30_000 }) : run;
};

/** The three texts through `mergeFiles`: git's own three-way merge, no driver. */
export const plainMerge = (
  base: string,
  ours: string,
  theirs: string,
): { clean: boolean; text: string } | { error: string } => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workit-changelog-merge-"));
  try {
    const one = (name: string, text: string) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, text, "utf8");
      return file;
    };
    const o = one("ours", ours);
    const run = mergeFiles(dir, o, one("base", base), one("theirs", theirs));
    if (run.status === null || run.status > 127) return { error: gitError(run) };
    return { clean: run.status === 0, text: fs.readFileSync(o, "utf8") };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

export type ChangelogMerge = {
  clean: boolean;
  text: string;
  dropped: string[];
  lost?: string;
  /** With `lost`: the entries git's own merge put under a release. */
  entered?: string[];
};

/** Conflict markers git writes, at the start of a line. */
export const CONFLICT_MARKERS = /^(?:<{7}|>{7})(?: |$)|^={7}$/mu;

/** Why a changelog is left to a person: the driver, `git rebase`, `git merge` and `stack sync` say the same. */
export const unsureLine = (lost: string, entered: readonly string[]): string =>
  `changelog conflict: Workit's merge would lose or repeat the line "${lost}", and git's own merge ${
    entered.length
      ? `puts ${entered.map((title) => `"${title}"`).join(", ")} under a release that did not ship it`
      : "may put a new entry elsewhere than under [Unreleased]"
  }`;

/**
 * The heading of the first released section whose bytes are not those that git
 * makes of that section, or null: the driver writes under [Unreleased] only. A
 * section that one side made or changed is as that side has it.
 */
const historyAstray = (
  base: ChangelogLayout,
  ours: ChangelogLayout,
  theirs: ChangelogLayout,
  merged: string,
): string | null => {
  const now = changelogLayout(merged);
  if (!now) return firstHeading(merged);
  const whole = (text: string | undefined) => text?.trimEnd() ?? "";
  const names = [base, ours, theirs, now].flatMap(({ releases }) => [...releases.keys()]);
  for (const name of new Set(names)) {
    const [b, o, t, n] = [base, ours, theirs, now].map(({ releases }) => releases.get(name));
    // Where nobody changed it, to the last byte; else a blank line at its end is the neighbour's.
    if (o === t ? n === o : o === b ? whole(n) === whole(t) : t === b && whole(n) === whole(o))
      continue;
    if (o !== t && o !== b && t !== b) {
      const run = plainMerge(b ?? "", o ?? "", t ?? "");
      if (!("error" in run) && (!run.clean || whole(run.text) === whole(n))) continue;
    }
    return name;
  }
  return null;
};

const firstHeading = (text: string): string => /^##.*$/mu.exec(text)?.[0].trimEnd() ?? "";

/** Whether Workit reads all three versions for certain; else git merges the file, as without Workit. */
export const isReadable = (...texts: string[]): boolean =>
  texts.every((text) => changelogLayout(text) !== null);

/**
 * The driver's own result, also when it is not used: `lost` is then the line
 * that failed the count.
 */
export const driverMerge = (
  base: string,
  ours: string,
  theirs: string,
): { clean: boolean; text: string; dropped: string[]; lost: string | null } | { error: string } => {
  const [b, o, t] = [base, ours, theirs].map(changelogLayout);
  if (!b || !o || !t) {
    const run = plainMerge(base, ours, theirs);
    return "error" in run ? run : { ...run, dropped: [], lost: null };
  }
  const merged = withMergedUnreleased(b, o, t);
  const { dropped, conflict } = merged;
  const run = plainMerge(merged.base, merged.ours, merged.theirs);
  if ("error" in run) return run;
  const clean = run.clean && !conflict;
  const lost =
    lineAstray(base, ours, theirs, run.text, clean) ??
    (clean ? historyAstray(b, o, t, run.text) : null);
  return { clean, text: run.text, dropped, lost };
};

/**
 * Three-way merge of changelog text: the Unreleased bodies merge entry by entry
 * and the rest goes through `git merge-file`. `clean` is false when conflict
 * markers are left in `text`. `lost` is set when that result failed the count
 * of its lines (`lineAstray`): `text` and `clean` are then git's own merge.
 */
export const mergeChangelogText = (
  base: string,
  ours: string,
  theirs: string,
): ChangelogMerge | { error: string } => {
  const merged = driverMerge(base, ours, theirs);
  if ("error" in merged) return merged;
  const { lost, ...result } = merged;
  if (lost === null) return result;
  const own = plainMerge(base, ours, theirs);
  return "error" in own
    ? own
    : { ...own, dropped: [], lost, entered: enteredReleases(own.text, [ours, theirs]) };
};

/** Read as text, such a file would lose bytes: git merges it on disk. */
const notUtf8 = (...texts: string[]): boolean => texts.some((text) => text.includes("\uFFFD"));

/** `file`'s index stages merged on disk, bytes and all; false when it conflicts or a stage is missing. */
const mergeStages = (root: string, file: string): boolean => {
  const out = git(root, ["checkout-index", "--stage=all", "--temp", "-z", "--", file]);
  const [base, ours, theirs] = (out.stdout.split("\t")[0] ?? "").split(" ");
  const temps = [base, ours, theirs].filter((one) => one && one !== ".");
  try {
    if (!out.ok || temps.length < 3) return false;
    const run = mergeFiles(root, ours, base, theirs);
    fs.copyFileSync(path.join(root, ours), path.join(root, file));
    return run.status === 0;
  } finally {
    for (const one of temps) fs.rmSync(path.join(root, one), { force: true });
  }
};

/**
 * Merge the three files git hands a merge driver, writing the result over
 * `ours`. Returns the exit code git expects: 0 clean, 1 a conflict. With `lost`
 * the file holds git's own merge, and is a conflict also without markers: a
 * person has to look where the entries went.
 */
export const mergeChangelogFiles = (files: {
  base: string;
  ours: string;
  theirs: string;
}): { code: 0 | 1; error?: string; dropped?: string[]; unsure?: string } => {
  const read = (file: string) => fs.readFileSync(file, "utf8");
  const texts = [files.base, files.ours, files.theirs].map(read);
  if (notUtf8(...texts)) {
    const run = mergeFiles(path.dirname(files.ours), files.ours, files.base, files.theirs);
    return { code: run.status === 0 ? 0 : 1 };
  }
  const result = mergeChangelogText(texts[0], texts[1], texts[2]);
  if ("error" in result) return { code: 1, error: result.error };
  fs.writeFileSync(files.ours, result.text, "utf8");
  const { clean, dropped, lost, entered = [] } = result;
  return {
    code: clean && lost === undefined ? 0 : 1,
    dropped,
    ...(lost === undefined
      ? {}
      : {
          unsure: `${unsureLine(lost, entered)}; the file holds git's own merge. Fix: workit changelog check --fix`,
        }),
  };
};

/** A changelog left unmerged because the driver's result was not safe, and why. */
export type UnsureChangelog = { file: string; why: string };

/**
 * Settle a conflicted changelog path during a rebase or merge: merge its index
 * stages and stage the result. False when a side deleted it, or when the merge
 * leaves markers, which are then in the file: the stop below leaves none.
 * When the driver's result was not safe, git's own text is in the file, never
 * staged, and `unsure` hears why.
 */
const resolveChangelogConflict = (
  root: string,
  file: string,
  unsure: (one: UnsureChangelog) => void,
): boolean => {
  const stage = (n: number) => git(root, ["show", `:${n}:${file}`]);
  const [base, ours, theirs] = [stage(1), stage(2), stage(3)];
  if (!ours.ok || !theirs.ok) return false;
  if (notUtf8(base.stdout, ours.stdout, theirs.stdout))
    return mergeStages(root, file) && git(root, ["add", "--", file]).ok;
  const result = mergeChangelogText(base.ok ? base.stdout : "", ours.stdout, theirs.stdout);
  if ("error" in result) return false;
  fs.writeFileSync(path.join(root, file), result.text, "utf8");
  if (result.lost !== undefined) {
    unsure({ file, why: `${file}: ${unsureLine(result.lost, result.entered ?? [])}` });
    return false;
  }
  return result.clean && git(root, ["add", "--", file]).ok;
};

/** The user's own `core.attributesFile`, which the stop below stands in for. */
const userAttributes = (root: string): string => {
  const set = git(root, ["config", "--type=path", "--get", "core.attributesFile"]);
  const home = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  try {
    return fs.readFileSync(
      set.ok ? path.resolve(root, set.stdout.trim()) : path.join(home, "git", "attributes"),
      "utf8",
    );
  } catch {
    return "";
  }
};

/** Whether the driver merges `file`: a configured changelog, or one .gitattributes gives it. */
export const isDriverPath = (root: string, paths: readonly string[], file: string): boolean =>
  isChangelogPath(paths, file) ||
  git(root, ["check-attr", "-z", "merge", "--", file]).stdout.split("\0")[2] === CHANGELOG_DRIVER;

/**
 * Run a git command that merges, with every changelog merged by the driver's
 * rules in this process. Git merges a changelog both sides changed without a
 * conflict when the lines allow it, and a new entry then lands under the
 * version a roll just made (#1398). So for this command the driver only says
 * "conflict": git stops, the changelogs are settled here, and `resume` goes on.
 * It needs neither an installed driver nor `workit` on PATH. Any other
 * conflict is left to the caller. `merged` names the changelogs settled,
 * `unsure` says why one was left unmerged with git's own text in it.
 */
export const gitKeepingChangelog = <T extends { ok: boolean }>(
  cwd: string,
  run: (config: string[]) => T,
  resume?: (config: string[]) => T,
): { run: T; merged: string[]; unsure: UnsureChangelog[] } => {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) return { run: run([]), merged: [], unsure: [] };
  const root = top.stdout.trim();
  const { paths } = workspaceChangelog(root);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workit-changelog-stop-"));
  try {
    const attributes = path.join(dir, "attributes");
    const named = [...paths, ...(paths.every(isChangelogGlob) ? [DEFAULT_CHANGELOG_PATH] : [])];
    fs.writeFileSync(
      attributes,
      [
        userAttributes(root),
        ...named.map((one) => `${JSON.stringify(`/${one}`)} merge=${CHANGELOG_DRIVER}`),
        "",
      ].join("\n"),
    );
    const config = [
      "-c",
      `core.attributesFile=${attributes}`,
      "-c",
      `merge.${CHANGELOG_DRIVER}.driver=exit 1`,
    ];
    const merged = new Set<string>();
    const unsure: UnsureChangelog[] = [];
    let last = run(config);
    while (!last.ok && operationInProgress(cwd)) {
      const conflicts = git(root, ["diff", "--name-only", "-z", "--diff-filter=U"])
        .stdout.split("\0")
        .filter(Boolean);
      const settled = conflicts.filter(
        (file) =>
          isDriverPath(root, paths, file) &&
          resolveChangelogConflict(root, file, (one) => unsure.push(one)),
      );
      for (const file of settled) merged.add(file);
      if (!resume || !conflicts.length || settled.length < conflicts.length) break;
      last = resume(config);
    }
    return { run: last, merged: [...merged], unsure };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

/** What the forge's merge would make of one changelog, and what the driver makes of it. */
export type ForgeChangelog = { file: string; stray: string[] };

/** The changelogs among `paths` that `head` or `base` changed since `fork`. */
const changelogsChanged = (cwd: string, paths: readonly string[], fork: string, tip: string) => {
  const run = git(cwd, ["diff", "--name-only", "-z", "--no-renames", fork, tip]);
  return run.stdout.split("\0").filter((file) => file && isChangelogPath(paths, file));
};

/** Whether `rev` has any configured changelog. */
export const holdsChangelog = (cwd: string, rev: string): boolean => {
  const root = git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim() || cwd;
  const { paths } = workspaceChangelog(root);
  const listed = git(cwd, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", rev]);
  return !listed.ok || listed.stdout.split("\0").some((file) => isChangelogPath(paths, file));
};

/** Whether `head` changed a changelog since it left `base` (any older `base` will do). */
export const headChangesChangelog = (cwd: string, base: string, head: string): boolean => {
  const fork = git(cwd, ["merge-base", base, head]);
  if (!fork.ok) return false;
  const root = git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim() || cwd;
  const { paths } = workspaceChangelog(root);
  return changelogsChanged(cwd, paths, fork.stdout.trim(), head).length > 0;
};

/**
 * The changelogs where the forge's merge of `head` into `base` puts an entry
 * under another heading than the driver does: the forge merges without any
 * driver, and without a conflict (#1398). `stray` names the first words of the
 * entries that would stand elsewhere. Where the driver's own result is not safe,
 * the file is a conflict for a person, and is named too. Two git reads when one side only changed
 * a changelog.
 */
export const forgeMisplaced = (cwd: string, base: string, head: string): ForgeChangelog[] => {
  const forked = git(cwd, ["merge-base", base, head]);
  if (!forked.ok) return [];
  const fork = forked.stdout.trim();
  const root = git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim() || cwd;
  const { paths } = workspaceChangelog(root);
  const mine = changelogsChanged(cwd, paths, fork, head);
  if (!mine.length) return [];
  const both = new Set(changelogsChanged(cwd, paths, fork, base));
  const files = mine.filter((file) => both.has(file));
  if (!files.length) return [];
  // No attributes at all, as on the forge; git before 2.41 ignores the variable
  // and takes the driver's stand-in instead.
  const empty = git(cwd, ["hash-object", "-t", "tree", "--stdin"], { input: "" }).stdout.trim();
  const tree = git(
    cwd,
    [
      "-c",
      `merge.${CHANGELOG_DRIVER}.driver=git merge-file %A %O %B`,
      "merge-tree",
      "--write-tree",
      "--no-messages",
      base,
      head,
    ],
    {
      env: { ...process.env, PATH: process.env.PATH ?? "", GIT_ATTR_SOURCE: empty },
      timeoutMs: GIT_TIMEOUTS.worktree,
    },
  );
  // A conflict: the forge does not merge it either.
  if (tree.status === 1) return [];
  const at = (rev: string, file: string): string | null => {
    const shown = git(cwd, ["show", `${rev}:${file}`]);
    return shown.ok ? shown.stdout : null;
  };
  return files.flatMap((file) => {
    const [was, ours, theirs] = [at(fork, file) ?? "", at(base, file), at(head, file)];
    if (ours === null || theirs === null) return [];
    // Git before 2.38 has no merge-tree --write-tree.
    const plain = tree.ok ? null : plainMerge(was, ours, theirs);
    if (plain && ("error" in plain || !plain.clean)) return [];
    const forge = plain ? plain.text : at(tree.stdout.trim(), file);
    const driver = mergeChangelogText(was, ours, theirs);
    if (forge === null || "error" in driver) return [];
    const entered = enteredReleases(forge, [ours, theirs]);
    if (driver.lost !== undefined)
      return [{ file, stray: entered.length ? entered : [driver.lost] }];
    const stray = driver.clean ? movedEntries(forge, driver.text) : entered;
    return stray.length ? [{ file, stray }] : [];
  });
};

/**
 * Register the driver in the repo's local git config and give the configured
 * changelog paths a `merge=` attribute. Running it again changes nothing.
 */
export const installChangelogDriver = (
  cwd: string,
): { root: string; paths: string[]; attributes: string; changed: string[] } | { error: string } => {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) return { error: "not inside a git work tree" };
  const root = fs.realpathSync(top.stdout.trim());
  const changed: string[] = [];
  const settings: Array<[string, string]> = [
    [`merge.${CHANGELOG_DRIVER}.name`, "Workit changelog: keep both Unreleased entries"],
    [`merge.${CHANGELOG_DRIVER}.driver`, CHANGELOG_DRIVER_COMMAND],
  ];
  for (const [key, value] of settings) {
    const current = git(root, ["config", "--local", "--get", key]);
    if (current.ok && current.stdout.trim() === value) continue;
    const set = git(root, ["config", "--local", key, value]);
    if (!set.ok) return { error: `git config ${key}: ${gitError(set)}` };
    changed.push(`git config ${key}`);
  }

  const { paths } = workspaceChangelog(root);
  const attributes = gitattributesPath(root);
  const existing = fs.existsSync(attributes) ? fs.readFileSync(attributes, "utf8") : "";
  const have = new Set(
    existing
      .split(/\r?\n/u)
      .map((line) => line.trim().split(/\s+/u))
      .filter((fields) => fields.slice(1).includes(`merge=${CHANGELOG_DRIVER}`))
      .map((fields) => fields[0]),
  );
  const missing = paths.filter((one) => !have.has(one));
  if (missing.length) {
    const lead = existing && !existing.endsWith("\n") ? "\n" : "";
    fs.writeFileSync(
      attributes,
      `${existing}${lead}${missing.map((one) => `${one} merge=${CHANGELOG_DRIVER}\n`).join("")}`,
      "utf8",
    );
    changed.push(".gitattributes");
  }
  return { root, paths, attributes, changed };
};
