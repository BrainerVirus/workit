// Where a changelog's [Unreleased] section and its releases start and end, for
// the merge (changelog-merge.ts). It answers only when it is certain: a file it
// cannot read for certain is git's to merge, never Workit's (#1404).

/** `## [1.0.0]`, `## 1.0.0`, `## v1.0.0`, `## Version 1.0.0` and `## Release 1.0.0`. */
const RELEASE = /^##[ \t]+(?:\[[^\]]+\]|(?:(?:version|release)[ \t]+)?v?\d+\.\d+\.\d+(?=\s|$))/iu;
const UNRELEASED = /^##[ \t]+(?:\[Unreleased\]|Unreleased)\s*$/iu;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]|$)/u;
/** `### 1.0.1`, as some tools head a patch release: a release that looks like a group. */
const DEEP_RELEASE = /^#{3,6}[ \t]+\[?v?\d+\.\d+/iu;
const FENCE = /^\s*(?:[-*][ \t]+)?(`{3,}|~{3,})/u;
const UNDERLINE = /^ {0,3}(?:=+|-+)\s*$/u;

type Line = { text: string; heading: number; hidden: boolean; comment: boolean };

/** Each line with its heading level (0: none), and whether a code block or a comment hides it. */
const readLines = (text: string): { lines: Line[]; open: boolean } => {
  let fence: string | null = null;
  let comment = false;
  const lines = text.split(/(?<=\n)/u).map((line) => {
    const hidden = fence !== null || comment;
    const isComment = comment || (fence === null && line.startsWith("<!--"));
    const mark = comment ? undefined : FENCE.exec(line)?.[1];
    if (fence !== null) {
      if (mark?.startsWith(fence)) fence = null;
    } else if (mark) fence = mark;
    else {
      const [opened, closed] = [line.lastIndexOf("<!--"), line.lastIndexOf("-->")];
      if (comment ? closed >= 0 : opened >= 0) comment = opened > closed;
    }
    return { text: line, heading: HEADING.exec(line)?.[1].length ?? 0, hidden, comment: isComment };
  });
  return { lines, open: fence !== null || comment };
};

/** The index of the line after the section that starts at `start`: the next heading of its level or above. */
export const sectionEnd = (text: string, start: number): number => {
  const { lines } = readLines(text);
  const end = lines.findIndex(
    (line, index) => index > start && !line.hidden && line.heading > 0 && line.heading <= 2,
  );
  return end < 0 ? lines.length : end;
};

/**
 * Whether every line of an [Unreleased] body is one this knows: free text, then
 * entries, then `###` groups of entries, each heading once and without a digit,
 * and link definitions at the end. An entry is a bullet with its indented
 * lines. A release without a `##` heading of its own is none of these, so its
 * history is never taken for open entries.
 */
const readsBody = (lines: Line[]): boolean => {
  const groups = new Set<string>();
  let at: "text" | "entries" | "links" = "text";
  let paragraph = "";
  // Free text with a digit that is no sentence may be the title of a release.
  const isTitle = () => /\d/u.test(paragraph) && !/^!\[|[.!?]$/u.test(paragraph);
  let hasText = false;
  for (const { text, heading, hidden, comment } of lines) {
    const line = text.trimEnd();
    const level = hidden ? 0 : heading;
    const isEntry = /^[-*]\s+\S/u.test(line) && !hidden;
    if (!line || comment || level || isEntry) {
      if (isTitle()) return false;
      paragraph = "";
    }
    if (!line || comment) continue;
    if (/^\[[^\]]+\]:\s+\S/u.test(line)) at = "links";
    else if (at === "links") return false;
    else if (level) {
      const name = line.slice(level).trim().toLowerCase();
      if (level !== 3 || !name || /\d/u.test(name) || groups.has(name)) return false;
      groups.add(name);
      at = "entries";
    } else if (isEntry) {
      // Entries without a group: only when no text could be their title.
      if (hasText && !groups.size) return false;
      at = "entries";
    } else if (at === "entries") {
      if (!/^\s/u.test(line)) return false;
    } else if (
      /^(?:\s|[-+>|<]|\*(?!\S.*\S$)|\d+[.)]\s|`{3}|~{3})/u.test(line) ||
      /^(\*\*|__).*\1:?$/u.test(line)
    )
      return false;
    else {
      hasText = true;
      paragraph = paragraph ? `${paragraph} ${line}` : line;
    }
  }
  return !isTitle();
};

export type ChangelogLayout = {
  /** All up to and with the [Unreleased] heading, its body, and all after it. */
  before: string;
  body: string;
  after: string;
  /** Every section after [Unreleased], by its heading line, as it is written. */
  releases: Map<string, string>;
};

/**
 * The layout of a changelog, or null when any of it is not certain: no single
 * [Unreleased] heading, a release heading in a form this does not know (a date,
 * `# 1.0.0`, `## pkg@1.0.0`, an underlined heading), a heading inside a code
 * block, one heading twice, or a line under [Unreleased] that `readsBody` does
 * not know.
 */
export function changelogLayout(text: string): ChangelogLayout | null {
  const { lines, open } = readLines(text);
  // Not UTF-8: only git keeps its bytes.
  if (open || text.includes("\uFFFD")) return null;
  const at = lines.findIndex((line) => UNRELEASED.test(line.text));
  if (at < 0) return null;
  const starts: number[] = [];
  for (const [index, { text: line, heading, hidden }] of lines.entries()) {
    if (hidden) {
      if (/^\s*#{2,}[ \t]/u.test(line)) return null;
      continue;
    }
    if (UNDERLINE.test(line)) {
      const above = lines[index - 1] ?? { text: "", heading: 0 };
      const isText = above.text.trim() && !above.heading && !/^(?:\s|[-*>|])/u.test(above.text);
      // A title over the whole file is no release.
      if (isText && (index > at || /\d+\.\d+|unreleased/iu.test(above.text))) return null;
    }
    if (!heading) continue;
    if (line.startsWith(" ") || DEEP_RELEASE.test(line)) return null;
    if (heading > 2 || index === at) continue;
    if (index < at) {
      if (/\d+\.\d+|\d{4}-\d\d/u.test(line) || RELEASE.test(line)) return null;
      continue;
    }
    // `## Older releases` is a section too; one with a number has to be a release this reads.
    if (heading === 1 || UNRELEASED.test(line)) return null;
    if (!RELEASE.test(line) && /\d/u.test(line)) return null;
    starts.push(index);
  }
  const join = (from: number, to: number) =>
    lines
      .slice(from, to)
      .map((line) => line.text)
      .join("");
  const releases = new Map<string, string>();
  for (const [n, start] of starts.entries()) {
    const key = lines[start].text.trimEnd();
    if (releases.has(key)) return null;
    releases.set(key, join(start, starts[n + 1] ?? lines.length));
  }
  const end = starts[0] ?? lines.length;
  if (!readsBody(lines.slice(at + 1, end))) return null;
  return {
    before: join(0, at + 1),
    body: join(at + 1, end),
    after: join(end, lines.length),
    releases,
  };
}
