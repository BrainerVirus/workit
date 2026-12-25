// A changelog that a merge or a rebase stopped on, against the two sides it is
// made of (#1404): what stands where neither side had it, what a side had and
// the file lost, and the file with that mended. It needs no release tag. The
// driver's rules (changelog-merge.ts) say what each side changed.
import { readFileSync } from "node:fs";
import path from "node:path";
import { git, operationInProgress } from "../git/ops";
import { isChangelogPath } from "./changelog-gate";
import { putEntry } from "./changelog-check";
import {
  CONFLICT_MARKERS,
  countedLines,
  driverMerge,
  isReadable,
  isDriverPath,
  mergedCount,
  plainMerge,
} from "./changelog-merge";
import {
  entryKeys,
  entryTitle,
  groupName,
  isUnreleased,
  parseAnyChangelog,
  renderSection,
  sectionGroups,
  trimBlank,
  type Entry,
} from "./changelog-roll";
import { shellLine } from "./person-command";
import { writeFileAtomic } from "./safe-write";
import { DEFAULT_CHANGELOG_PATH, workspaceChangelog } from "./workspaces";

export type Sides = { base: string; ours: string; theirs: string };

export type SideFinding = {
  /**
   * `entered`: under a release in which neither side has it.
   * `missing`: a side has it, and the file does not.
   * `repeated`: more often in the file than either side has it.
   */
  kind: "entered" | "missing" | "repeated";
  /** 1-based line in the file; 0 for what is missing. */
  line: number;
  title: string;
  /** Where it stands, or for `missing` where the side has it; "" for a line outside every entry. */
  section: string;
  group: string;
};

type Placed = {
  section: string;
  group: string;
  heading: string | null;
  entry: Entry;
  full: string;
};

const lf = (text: string): string => text.replaceAll("\r\n", "\n");

const placedIn = (text: string): Placed[] =>
  parseAnyChangelog(text).sections.flatMap((section) =>
    sectionGroups(section).flatMap((group) =>
      group.entries.map((entry) => ({
        section: isUnreleased(section) ? "Unreleased" : section.name,
        group: groupName(group),
        heading: group.heading,
        entry,
        full: entryKeys(entry).full,
      })),
    ),
  );

const isReleased = ({ section }: Placed): boolean => section !== "Unreleased";
const inRelease = ({ section, full }: Placed): string => `${section}\n${full}`;
const inGroup = ({ section, group, full }: Placed): string =>
  `${section}\n${group.toLowerCase()}\n${full}`;

const tallyBy = (all: Placed[], key: (one: Placed) => string): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const one of all) counts.set(key(one), (counts.get(key(one)) ?? 0) + 1);
  return counts;
};

/** Each choice the driver's own result leaves to a person: the lines of either side between the markers. */
const choicesIn = (text: string): Array<{ ours: string[]; theirs: string[] }> => {
  const choices: Array<{ ours: string[]; theirs: string[] }> = [];
  let side: "ours" | "theirs" | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("<<<<<<< ")) {
      choices.push({ ours: [], theirs: [] });
      side = "ours";
    } else if (line.startsWith(">>>>>>> ")) side = null;
    else if (side && line === "=======") side = "theirs";
    else if (side && line.trim()) choices.at(-1)?.[side].push(line.trimEnd());
  }
  return choices;
};

const judge = (sides: Sides, merged: string): SideFinding[] => {
  // Not ours to judge, as it was not ours to merge.
  if (!isReadable(sides.base, sides.ours, sides.theirs)) return [];
  const driver = driverMerge(sides.base, sides.ours, sides.theirs);
  if ("error" in driver) return [];
  // The driver's own result was counted before it was used.
  if (driver.clean && driver.lost === null && driver.text === merged) return [];
  const [base, ours, theirs, now] = [sides.base, sides.ours, sides.theirs, merged].map(placedIn);
  const [bLines, oLines, tLines, nLines] = [sides.base, sides.ours, sides.theirs, merged].map(
    countedLines,
  );
  const of = (counts: Map<string, number>, key: string) => counts.get(key) ?? 0;
  // Only where both sides took the same line away is there a choice between them.
  const contested = [...bLines].some(([line, n]) => of(oLines, line) < n && of(tLines, line) < n);
  const choices = contested ? choicesIn(driver.text) : [];
  const open = new Set(choices.flatMap((one) => [...one.ours, ...one.theirs]));
  // Neither side's words, and no new ones: the choice was dropped, not made.
  const isNew = (line: string) => ![bLines, oLines, tLines].some((counts) => counts.has(line));
  if (![...nLines.keys()].some(isNew))
    for (const { ours: mine, theirs: other } of choices)
      if (mine.length && other.length && ![...mine, ...other].some((line) => nLines.has(line)))
        for (const line of mine) open.delete(line);
  const findings: SideFinding[] = [];
  const say = (kind: SideFinding["kind"], one: Placed) =>
    findings.push({
      kind,
      line: kind === "missing" ? 0 : one.entry.line,
      title: entryTitle(one.entry),
      section: one.section,
      group: one.group,
    });

  const known = new Set([...ours, ...theirs].map(inGroup));
  // A release's entry that both sides changed is written anew, once.
  const rewritten = new Map<string, number>();
  for (const one of base)
    if (isReleased(one) && !known.has(inGroup(one))) {
      const at = `${one.section}\n${one.group}`;
      rewritten.set(at, (rewritten.get(at) ?? 0) + 1);
    }
  for (const one of now) {
    if (!isReleased(one) || known.has(inGroup(one))) continue;
    const at = `${one.section}\n${one.group}`;
    const left = rewritten.get(at) ?? 0;
    if (left > 0) rewritten.set(at, left - 1);
    else say("entered", one);
  }

  const [b, o, t, n] = [base, ours, theirs, now].map((all) =>
    tallyBy(all.filter(isReleased), inRelease),
  );
  const told = new Set<string>();
  for (const one of [...ours, ...theirs]) {
    const key = inRelease(one);
    if (!isReleased(one) || told.has(key)) continue;
    if (of(n, key) >= mergedCount(of(b, key), of(o, key), of(t, key))) continue;
    if (one.entry.lines.some((line) => open.has(line.trimEnd()))) continue;
    told.add(key);
    say("missing", one);
  }
  const lost = new Set(findings.filter(({ kind }) => kind === "missing").map(({ title }) => title));
  for (const line of new Set([...oLines.keys(), ...tLines.keys()])) {
    if (of(nLines, line) >= mergedCount(of(bLines, line), of(oLines, line), of(tLines, line)))
      continue;
    if (open.has(line)) continue;
    const has = (one: Placed) => one.entry.lines.some((own) => own.trimEnd() === line);
    const holders = [...ours, ...theirs].filter(has);
    // The one that is new since the base, when several share the line.
    const holder = holders.find((one) => !base.some(({ full }) => full === one.full)) ?? holders[0];
    if (!holder) findings.push({ kind: "missing", line: 0, title: line, section: "", group: "" });
    else if (!lost.has(entryTitle(holder.entry))) {
      lost.add(entryTitle(holder.entry));
      say("missing", holder);
    }
  }

  const full = ({ full: text }: Placed) => text;
  const most = [base, ours, theirs].map((all) => tallyBy(all, full));
  const seen = new Map<string, number>();
  // Releases first: what is repeated under [Unreleased] is the one too many.
  for (const one of now.toSorted((x, y) => Number(isReleased(y)) - Number(isReleased(x)))) {
    if (!/^[-*]\s/u.test(one.entry.lines[0] ?? "")) continue;
    const count = (seen.get(one.full) ?? 0) + 1;
    seen.set(one.full, count);
    const entered = findings.some((f) => f.kind === "entered" && f.line === one.entry.line);
    if (!entered && count > Math.max(...most.map((counts) => of(counts, one.full))))
      if (most.some((counts) => of(counts, one.full) > 0)) say("repeated", one);
  }
  return findings.toSorted((x, y) => x.line - y.line);
};

/** What is wrong with `merged` as a merge of `sides`. Conflict markers are the caller's to find. */
export const sideFindings = (sides: Sides, merged: string): SideFinding[] =>
  judge({ base: lf(sides.base), ours: lf(sides.ours), theirs: lf(sides.theirs) }, lf(merged));

/** `text` with each finding mended once, or null when one is no entry. */
const mendOnce = (sides: Sides, text: string, findings: SideFinding[]): string | null => {
  const doc = parseAnyChangelog(text);
  const all = [...placedIn(sides.ours), ...placedIn(sides.theirs)];
  const drop = new Set(findings.filter(({ line }) => line > 0).map(({ line }) => line));
  const here = placedIn(text);
  const stay = here.filter(({ entry }) => !drop.has(entry.line));
  const puts: Placed[] = [];
  for (const finding of findings) {
    if (finding.kind === "repeated") continue;
    const from =
      finding.kind === "entered"
        ? here.find(({ entry }) => entry.line === finding.line)
        : all.find(
            (one) =>
              entryTitle(one.entry) === finding.title &&
              one.section === finding.section &&
              one.group === finding.group,
          );
    if (!from) return null;
    // Where a side has it; new text belongs under [Unreleased].
    const homes = all.filter(({ full }) => full === from.full);
    const home = homes.find(isReleased) ?? homes[0] ?? { ...from, section: "Unreleased" };
    if (finding.kind === "entered" && stay.some((one) => inRelease(one) === inRelease(home)))
      continue;
    puts.push({ ...home, entry: from.entry });
  }
  for (const section of doc.sections) {
    const groups = sectionGroups(section);
    if (!groups.some((group) => group.entries.some(({ line }) => drop.has(line)))) continue;
    for (const group of groups) group.entries = group.entries.filter(({ line }) => !drop.has(line));
    section.groups = groups;
  }
  for (const { section: name, heading, entry } of puts) {
    const section = doc.sections.find((one) =>
      name === "Unreleased" ? isUnreleased(one) : one.name === name,
    );
    if (!section) return null;
    putEntry(section, heading, entry);
  }
  // Only the sections it touched are written anew; released history keeps its bytes.
  const lines = text.split("\n");
  for (const section of doc.sections.toReversed()) {
    if (!section.groups) continue;
    const { raw } = section;
    const blank = raw.length - trimBlank(raw).length;
    const next = lines[section.start + raw.length];
    const end = Array.from({ length: Math.max(blank, next?.trim() ? 1 : 0) }, () => "");
    lines.splice(section.start, raw.length, ...renderSection(section), ...end);
  }
  return lines.join("\n");
};

/**
 * `current` with every entry where a side has it, and new ones under
 * [Unreleased]; null when only a person can say (conflict markers, a line that
 * is no entry). Git's own text, which nobody has touched, gives way to the
 * driver's: that one leaves each release as it was shipped.
 */
export function mendBySides(sides: Sides, current: string): string | null {
  const [base, ours, theirs] = [sides.base, sides.ours, sides.theirs].map(lf);
  if (!isReadable(base, ours, theirs) || /(?<!\r)\n/u.test(current) === current.includes("\r\n"))
    return null;
  const own = plainMerge(base, ours, theirs);
  const driver = driverMerge(base, ours, theirs);
  if ("error" in own || "error" in driver) return null;
  let text = lf(current);
  if (text === own.text && !CONFLICT_MARKERS.test(driver.text)) ({ text } = driver);
  for (let round = 0; round < 4 && !CONFLICT_MARKERS.test(text); round++) {
    const findings = judge({ base, ours, theirs }, text);
    if (!findings.length) return current.includes("\r\n") ? text.replaceAll("\n", "\r\n") : text;
    const next = mendOnce({ base, ours, theirs }, text, findings);
    if (next === null || next === text) return null;
    text = next;
  }
  return null;
}

/** One finding as a line for a person. */
export function sideFindingLine(file: string, finding: SideFinding): string {
  const { kind, line, title, section, group } = finding;
  const place = section ? ` under [${section}]${group ? `, ${group}` : ""}` : "";
  switch (kind) {
    case "entered":
      return `${file}:${line} "${title}" is${place}, but neither side of the merge has it in that release. To correct a released entry, make the correction in a commit after the merge`;
    case "missing":
      return `${file} lost "${title}", which a side of the merge has${place}`;
    case "repeated":
      return `${file}:${line} "${title}" is there again${place}; no side of the merge has it that often`;
  }
}

const show = (root: string, spec: string): string | null => {
  const run = git(root, ["show", spec]);
  return run.ok ? run.stdout : null;
};

const linesOf = (run: { ok: boolean; stdout: string }): string[] =>
  run.ok ? run.stdout.split("\n").filter(Boolean) : [];

/** The two tips of the operation in progress and what they share (more than one when branches crossed). */
function tipsInProgress(root: string): { bases: string[]; theirs: string } | null {
  const operation = operationInProgress(root)?.operation;
  if (operation === "merge")
    return {
      bases: linesOf(git(root, ["merge-base", "--all", "HEAD", "MERGE_HEAD"])),
      theirs: "MERGE_HEAD",
    };
  const picked = operation === "rebase" ? "REBASE_HEAD" : "CHERRY_PICK_HEAD";
  if (operation !== "rebase" && operation !== "cherry-pick") return null;
  return git(root, ["rev-parse", "--verify", "--quiet", `${picked}^`]).ok
    ? { bases: [`${picked}^`], theirs: picked }
    : null;
}

/** The versions of `file` that both sides changed, one set per base; none when only one side did. */
const sidesAt = (root: string, file: string, bases: string[], ours: string, theirs: string) => {
  const mine = show(root, `${ours}:${file}`);
  const other = show(root, `${theirs}:${file}`);
  if (mine === null || other === null) return [];
  return bases
    .map((base) => ({ base: show(root, `${base}:${file}`) ?? "", ours: mine, theirs: other }))
    .filter((one) => one.base !== mine && one.base !== other)
    .filter((one) => isReadable(one.base, one.ours, one.theirs));
};

/** With several bases, the one that explains the text best. */
const fewest = (all: Sides[], text: string): { sides: Sides; findings: SideFinding[] } | null =>
  all
    .map((sides) => ({ sides, findings: sideFindings(sides, text) }))
    .toSorted((x, y) => x.findings.length - y.findings.length)[0] ?? null;

export type StoppedChangelog = {
  file: string;
  findings: SideFinding[];
  marked: boolean;
  /** `workit changelog check --fix` mends all of it. */
  mendable: boolean;
};

/** The command that mends `file` (from the repository root), for a shell in `cwd`, or in any directory with `elsewhere`. */
export function mendCommand(cwd: string, file: string, elsewhere = false): string {
  const root = git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim() || cwd;
  const prefix = elsewhere ? "" : git(cwd, ["rev-parse", "--show-prefix"]).stdout.trim();
  const rel = prefix ? path.posix.relative(prefix, file) : file;
  return shellLine([
    "workit",
    "changelog",
    "check",
    "--fix",
    ...(rel === DEFAULT_CHANGELOG_PATH ? [] : ["--path", rel]),
    ...(elsewhere ? ["--cwd", root] : []),
  ]);
}

/** The changelogs among `files` that a merge of `ours` and `theirs` got wrong in `rev`. */
export function wrongBetween(
  cwd: string,
  at: { base: string; ours: string; theirs: string; rev: string },
): StoppedChangelog[] {
  const root = git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim() || cwd;
  return changedByBoth(root, [at.base], at.ours, at.theirs).flatMap((file) => {
    const text = show(root, `${at.rev}:${file}`);
    const best =
      text === null ? null : fewest(sidesAt(root, file, [at.base], at.ours, at.theirs), text);
    return best?.findings.length
      ? [{ file, findings: best.findings, marked: false, mendable: false }]
      : [];
  });
}

function changedByBoth(root: string, bases: string[], ours: string, theirs: string): string[] {
  const { paths } = workspaceChangelog(root);
  const isOne = (file: string) => file === DEFAULT_CHANGELOG_PATH || isChangelogPath(paths, file);
  const changed = (base: string, tip: string): string[] =>
    git(root, ["diff", "--name-only", "-z", "--no-renames", base, tip])
      .stdout.split("\0")
      .filter((file) => file && isOne(file));
  return [
    ...new Set(
      bases.flatMap((base) => {
        const mine = changed(base, theirs);
        const other = mine.length ? new Set(changed(base, ours)) : new Set<string>();
        return mine.filter((file) => other.has(file));
      }),
    ),
  ];
}

const unmergedPaths = (root: string): string[] =>
  git(root, ["diff", "--name-only", "-z", "--diff-filter=U"]).stdout.split("\0").filter(Boolean);

const worktreeText = (root: string, file: string): string | null => {
  try {
    return readFileSync(path.join(root, file), "utf8");
  } catch {
    return null;
  }
};

/**
 * The changelogs both sides of the operation in progress changed that are not
 * right yet: an unmerged one as it is on disk, a staged one as it is staged.
 * Empty, after a few git reads, when no changelog was changed on both sides.
 */
export function stoppedChangelogs(cwd: string): StoppedChangelog[] {
  const root = git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim() || cwd;
  const tips = tipsInProgress(root);
  if (!tips) return [];
  const { paths } = workspaceChangelog(root);
  const unmerged = unmergedPaths(root);
  const files = new Set([
    ...changedByBoth(root, tips.bases, "HEAD", tips.theirs),
    ...unmerged.filter((file) => isDriverPath(root, paths, file)),
  ]);
  return [...files].flatMap((file) => {
    const text = unmerged.includes(file) ? worktreeText(root, file) : show(root, `:${file}`);
    if (text === null) return [];
    const best = fewest(sidesAt(root, file, tips.bases, "HEAD", tips.theirs), text);
    if (!best) return [];
    const marked = CONFLICT_MARKERS.test(lf(text));
    const { findings } = best;
    if (!marked && !findings.length) return [];
    const mendable = mendBySides(best.sides, text) !== null;
    return [{ file, findings: marked ? [] : findings, marked, mendable }];
  });
}

/** The changelogs Workit merges that both sides of the operation in progress changed, right or not. */
export function changelogsAtStop(cwd: string): string[] {
  const root = git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim() || cwd;
  const tips = tipsInProgress(root);
  if (!tips) return [];
  return changedByBoth(root, tips.bases, "HEAD", tips.theirs).filter(
    (file) => sidesAt(root, file, tips.bases, "HEAD", tips.theirs).length > 0,
  );
}

export type SideCheck = {
  operation: string;
  /** Nothing is wrong (any more, with `fix`). */
  ok: boolean;
  findings: SideFinding[];
  mended: boolean;
  /** Whether `fix` can mend all that is wrong. */
  mendable: boolean;
  marked: boolean;
};

/**
 * The changelog `file` (absolute) against the sides of the operation in
 * progress; null when there is none, or only one side changed it. `fix` writes
 * the mended text and stages it.
 */
export function checkAgainstSides(cwd: string, file: string, fix: boolean): SideCheck | null {
  const operation = operationInProgress(cwd)?.operation;
  if (!operation) return null;
  const root = git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim() || cwd;
  const prefix = git(path.dirname(file), ["rev-parse", "--show-prefix"]).stdout.trim();
  const rel = `${prefix}${path.basename(file)}`;
  const tips = tipsInProgress(root);
  const text = worktreeText(root, rel);
  if (!tips || text === null) return null;
  const best = fewest(sidesAt(root, rel, tips.bases, "HEAD", tips.theirs), text);
  if (!best) return null;
  const marked = CONFLICT_MARKERS.test(lf(text));
  const wrong = marked || best.findings.length > 0;
  const mended = wrong ? mendBySides(best.sides, text) : text;
  const check = { operation, findings: marked ? [] : best.findings, marked };
  if (!fix || mended === null)
    return { ...check, ok: !wrong, mended: false, mendable: mended !== null };
  if (wrong) writeFileAtomic(path.join(root, rel), mended);
  const staged = git(root, ["add", "--", rel]).ok;
  return { ...check, ok: staged, mended: wrong && staged, mendable: true };
}
