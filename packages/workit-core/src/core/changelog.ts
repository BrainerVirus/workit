import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { gitExec, runChangelogRoll, withChangelogLock } from "./changelog-roll";
import { writeFileAtomic } from "./safe-write";
import { resolveWorkspaceRoot } from "./scripts";

const CATEGORIES = ["Added", "Changed", "Deprecated", "Removed", "Fixed", "Security"];

// Port of scripts/changelog/apply-unreleased.py — merge Keep a Changelog
// entries into ## [Unreleased] without duplicating ### headings.
const CAT_RE = /^###\s+(?:Added|Changed|Deprecated|Removed|Fixed|Security)\s*$/i;
const UNRELEASED_RE = /^##\s+(?:\[Unreleased\]|Unreleased)\s*$/i;
const VERSION_RE = /^##\s+(?:\[|\d+\.\d+\.\d+(?:\s|$)|Unreleased\s*$)/i;
const BULLET_RE = /^([-*]\s+)(.+?)\s*$/;
const HEADING_RE = /^###\s+/;

const SKELETON = `# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

`;

const digestBytes = (value: Buffer | string): string =>
  createHash("sha256").update(value).digest("hex");

type ChangelogSource = { exists: boolean; bytes: Buffer; text: string } | { error: string };

const readChangelogSource = (target: string): ChangelogSource => {
  if (!fs.existsSync(target)) {
    const bytes = Buffer.from(SKELETON, "utf8");
    return { exists: false, bytes, text: SKELETON };
  }
  try {
    const bytes = fs.readFileSync(target);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { exists: true, bytes, text };
  } catch {
    return { error: "changelog file must contain valid UTF-8" };
  }
};

export function normalizeBullet(text: string): string {
  text = text.trim();
  const m = BULLET_RE.exec(text);
  if (m) return m[2].trim();
  if (text.startsWith("- ") || text.startsWith("* ")) return text.slice(2).trim();
  return text;
}

function formatBullet(text: string): string {
  return `- ${normalizeBullet(text)}`;
}

export function splitUnreleased(text: string): [string, string, string] {
  const lines = text.split(/(?<=\n)/);
  let start: number | null = null;
  for (let i = 0; i < lines.length; i++) {
    if (UNRELEASED_RE.test(lines[i].replace(/\n$/, ""))) {
      start = i;
      break;
    }
  }
  if (start === null) return [text, "", ""];

  let end = lines.length;
  for (let j = start + 1; j < lines.length; j++) {
    const stripped = lines[j].replace(/\n$/, "");
    // Next version heading ends Unreleased (ignore a stray second Unreleased)
    if (VERSION_RE.test(stripped)) {
      if (UNRELEASED_RE.test(stripped)) continue;
      end = j;
      break;
    }
  }

  const before = lines.slice(0, start + 1).join("");
  const body = lines.slice(start + 1, end).join("");
  const after = lines.slice(end).join("");
  return [before, body, after];
}

function canonicalCategory(heading: string): string | null {
  const match = CAT_RE.exec(heading.replace(/\r?\n$/, ""));
  if (!match) return null;
  return (
    CATEGORIES.find(
      (c) =>
        c.toLowerCase() ===
        match[0]
          .replace(/^###\s+/, "")
          .trim()
          .toLowerCase(),
    ) ?? null
  );
}

export function splitSections(
  body: string,
): [string[], Array<{ heading: string; category: string | null; body: string[] }>] {
  const preamble: string[] = [];
  const sections: Array<{ heading: string; category: string | null; body: string[] }> = [];
  let current: { heading: string; category: string | null; body: string[] } | null = null;
  for (const line of body.split(/(?<=\n)/)) {
    if (HEADING_RE.test(line)) {
      current = { heading: line, category: canonicalCategory(line), body: [] };
      sections.push(current);
    } else if (current === null) {
      preamble.push(line);
    } else {
      current.body.push(line);
    }
  }
  return [preamble, sections];
}

export function bulletBlocks(lines: string[]): Array<[string | null, string[]]> {
  const blocks: Array<[string | null, string[]]> = [];
  let current: string[] = [];
  let key: string | null = null;
  for (const line of lines) {
    const match = BULLET_RE.exec(line.replace(/\r\n$/, "").replace(/\n$/, ""));
    if (match) {
      if (current.length) blocks.push([key, current]);
      key = normalizeBullet(line).toLowerCase();
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length) blocks.push([key, current]);
  return blocks;
}

function mergeSections(
  body: string,
  entries: Record<string, string[]>,
  normalizeOnly: boolean,
): [string, Record<string, number>, Record<string, number> | null, string | null, string | null] {
  const [preamble, sections] = splitSections(body);
  type Rendered = { heading: string; category: string | null; body: string[] };
  const first: Record<string, Rendered> = {};
  const rendered: Rendered[] = [];
  const duplicates = new Set<string>();
  for (const section of sections) {
    if (section.category && section.category in first) {
      duplicates.add(section.category);
      // Folding moves entries between sections: only --normalize-only does it.
      if (normalizeOnly) {
        first[section.category].body.push(...section.body);
        continue;
      }
    }
    const entry = { heading: section.heading, category: section.category, body: section.body };
    rendered.push(entry);
    if (section.category && !(section.category in first)) first[section.category] = entry;
  }

  const added: Record<string, number> = {};
  const opened = new Set<Rendered>();
  if (!normalizeOnly) {
    for (const [rawCategory, bullets] of Object.entries(entries)) {
      const category = CATEGORIES.find((c) => c.toLowerCase() === rawCategory.toLowerCase());
      if (category === undefined) {
        return ["", {}, {}, `invalid category: ${rawCategory}`, null];
      }
      let section = first[category];
      if (section === undefined) {
        section = { heading: `### ${category}\n`, category, body: ["\n"] };
        rendered.push(section);
        opened.add(section);
        first[category] = section;
      }

      const seen = new Set<string>();
      // An entry a later duplicate heading already holds is not added again.
      const elsewhere = new Set<string>();
      for (const other of rendered)
        if (other !== section && other.category === category)
          for (const [key] of bulletBlocks(other.body)) if (key !== null) elsewhere.add(key);
      const kept: string[] = [];
      for (const [key, block] of bulletBlocks(section.body)) {
        if (key !== null && seen.has(key)) continue;
        if (key !== null) seen.add(key);
        kept.push(...block);
      }

      const fresh: string[] = [];
      for (const bullet of bullets ?? []) {
        const key = normalizeBullet(bullet).toLowerCase();
        if (!key || seen.has(key) || elsewhere.has(key)) continue;
        seen.add(key);
        fresh.push(formatBullet(bullet) + "\n");
      }
      if (fresh.length) {
        if (!kept.length) kept.push("\n");
        let insertAt = 0;
        while (insertAt < kept.length && !kept[insertAt].trim()) insertAt++;
        section.body = [...kept.slice(0, insertAt), ...fresh, ...kept.slice(insertAt)];
      } else {
        section.body = kept;
      }
      added[category] = fresh.length;
    }
  }

  let output = preamble.join("");
  for (const section of rendered) {
    // A blank line before a new heading, whatever the text above it ends with by now.
    if (opened.has(section)) {
      if (output && !output.endsWith("\n")) output += "\n";
      if (!/(?:^|\n)[ \t]*\r?\n$/.test(output)) output += "\n";
    }
    output += section.heading + section.body.join("");
  }
  const counts: Record<string, number> = {};
  for (const section of rendered) {
    if (!section.category) continue;
    counts[section.category] =
      (counts[section.category] ?? 0) +
      bulletBlocks(section.body).filter(([key]) => key !== null).length;
  }
  const note =
    !normalizeOnly && duplicates.size
      ? `duplicate headings left in place (${[...duplicates].map((c) => `### ${c}`).join(", ")}); entries went under the first; run workit changelog apply --normalize-only to fold them`
      : null;
  return [output, counts, added, null, note];
}

export function hasUnreleasedHeading(text: string): boolean {
  return text.split("\n").some((line) => UNRELEASED_RE.test(line.replace(/\n$/, "")));
}

/** What the roll before an apply moved, or why it moved nothing it should have. */
export interface ApplyRoll {
  /** Shipped entries moved per release, newest first. */
  moved: Array<{ version: string; entries: number }>;
  /** How many entries moved in all. */
  entries: number;
  /** Set when the roll refused (duplicated or lost lines): nothing moved. */
  warning?: string;
}

/**
 * The changelog at `target` with every [Unreleased] entry a release tag
 * already holds moved into that release (what `workit changelog roll`
 * writes), so an apply commits the roll with its entry. Skipped quietly
 * outside a git repo, in a shallow clone and without release tags; a roll
 * that would refuse leaves the text as it is and names the fix.
 */
function rollShipped(cwd: string, target: string, text: string): { text: string; roll: ApplyRoll } {
  const none: ApplyRoll = { moved: [], entries: 0 };
  const exec = gitExec(cwd);
  try {
    if (exec("git", ["rev-parse", "--is-shallow-repository"]).trim() !== "false")
      return { text, roll: none };
  } catch {
    return { text, roll: none };
  }
  const rel = path.relative(cwd, target).split(path.sep).join("/");
  const run = runChangelogRoll({ cwd, path: rel, write: false, exec });
  if (!run.ok) {
    if (run.code === "not_found") return { text, roll: none };
    return {
      text,
      roll: {
        ...none,
        warning: `${rel}: the shipped [Unreleased] entries were not moved (${
          run.error.includes("would drop")
            ? "the roll would drop lines"
            : "some are already under their release: a merge put back what a roll moved"
        }); the entry was added anyway. Run workit changelog roll to see the lines and fix them.`,
      },
    };
  }
  if (run.moved.length === 0) return { text, roll: none };
  return {
    text: text.includes("\r\n") ? run.text.replace(/\n/g, "\r\n") : run.text,
    roll: { moved: run.moved, entries: run.moved.reduce((n, m) => n + m.entries, 0) },
  };
}

/** ` (moved N shipped entries into their releases)`, or "" when none moved. */
export const rolledNote = (rolled: ApplyRoll | undefined): string =>
  rolled?.entries
    ? ` (moved ${rolled.entries} shipped ${rolled.entries === 1 ? "entry" : "entries"} from [Unreleased] into ${rolled.moved.map((m) => `[${m.version}]`).join(", ")})`
    : "";

function applyChangelog(
  cwd: string,
  target: string,
  entries: Record<string, string[]>,
  normalizeOnly: boolean,
): Record<string, any> {
  const file = realTarget(target);
  // Read and written under one lock, or two applies at once lose an entry.
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return (
    withChangelogLock(file, () => applyLocked(cwd, target, file, entries, normalizeOnly)) ?? {
      error: `another write to ${target} is in progress; nothing was written, retry in a moment`,
    }
  );
}

function applyLocked(
  cwd: string,
  target: string,
  file: string,
  entries: Record<string, string[]>,
  normalizeOnly: boolean,
): Record<string, any> {
  const source = readChangelogSource(target);
  if ("error" in source) return { error: source.error };
  const rolled = source.exists ? rollShipped(cwd, target, source.text) : null;
  const rendered = renderChangelog(rolled?.text ?? source.text, entries, normalizeOnly);
  if ("error" in rendered) return { error: rendered.error };
  // A temp file beside it, then a rename (as `changelog roll` writes): a crash
  // never leaves half a changelog, and writeFileAtomic keeps the file's mode.
  writeFileAtomic(file, rendered.text);
  return { ...rendered.result, path: target, ...(rolled ? { rolled: rolled.roll } : {}) };
}

/**
 * `target` with its deepest existing directory resolved: writeFileAtomic
 * refuses a symlink on the way, and a changelog inside a symlinked directory
 * of the workspace is still the workspace's.
 */
function realTarget(target: string): string {
  if (fs.existsSync(target)) return fs.realpathSync(target);
  let dir = path.dirname(target);
  const rest = [path.basename(target)];
  while (!fs.existsSync(dir)) {
    rest.unshift(path.basename(dir));
    dir = path.dirname(dir);
  }
  return path.join(fs.realpathSync(dir), ...rest);
}

function renderChangelog(
  source: string,
  entries: Record<string, string[]>,
  normalizeOnly: boolean,
): { text: string; result: Record<string, any> } | { error: string } {
  let text = source;
  if (!hasUnreleasedHeading(text)) {
    const lines = text.split(/(?<=\n)/);
    let insertAt = lines.length;
    for (let i = 0; i < lines.length; i++) {
      const stripped = lines[i].replace(/\n$/, "");
      if (VERSION_RE.test(stripped) && !UNRELEASED_RE.test(stripped)) {
        insertAt = i;
        break;
      }
    }
    text =
      lines.slice(0, insertAt).join("") + "## [Unreleased]\n\n" + lines.slice(insertAt).join("");
  }

  const [before, body, after] = splitUnreleased(text);
  const [newBody, counts, addedCounts, error, note] = mergeSections(body, entries, normalizeOnly);
  if (error) return { error };
  // before already includes "## [Unreleased]\n"; a blank line keeps the
  // next release heading off the last bullet.
  const gap = after && newBody.trim() && !newBody.endsWith("\n\n") ? "\n" : "";
  const out = (before.endsWith("\n") ? before : before + "\n") + newBody + gap + after;
  return {
    // A CRLF changelog stays CRLF: the merged lines come back with bare LF.
    text: source.includes("\r\n") ? out.replace(/\r?\n/g, "\r\n") : out,
    result: {
      ok: true,
      normalize_only: normalizeOnly,
      added: addedCounts,
      categories: counts,
      ...(note ? { note } : {}),
    },
  };
}

const changelogTarget = (
  workspaceRoot: string,
  changelogPath: string,
): { cwd: string; target: string } | { error: string } => {
  try {
    const cwd = fs.realpathSync(resolveWorkspaceRoot(workspaceRoot));
    const target = path.resolve(cwd, changelogPath || "CHANGELOG.md");
    if (target !== cwd && !target.startsWith(cwd + path.sep))
      return { error: "changelog path must be inside workspace_root" };
    let ancestor = target;
    while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
    const canonicalAncestor = fs.realpathSync(ancestor);
    if (canonicalAncestor !== cwd && !canonicalAncestor.startsWith(cwd + path.sep))
      return { error: "changelog path must be inside workspace_root" };
    return { cwd, target: fs.existsSync(target) ? fs.realpathSync(target) : target };
  } catch {
    return { error: "changelog path must be inside workspace_root" };
  }
};

export function changelogApplyPreview({
  entries,
  path: changelogPath,
  normalize_only,
  workspace_root,
}: {
  entries?: unknown;
  path?: string;
  normalize_only?: boolean;
  workspace_root: string;
}): Record<string, any> {
  const normalized = normalize_only
    ? { data: {} as Record<string, string[]> }
    : normalizeEntries(entries);
  if ("error" in normalized) return { error: normalized.error };
  if (!normalize_only && Object.keys(normalized.data).length === 0)
    return { error: "entries required unless normalize_only" };
  const location = changelogTarget(workspace_root, changelogPath || "CHANGELOG.md");
  if ("error" in location) return location;
  const source = readChangelogSource(location.target);
  if ("error" in source) return source;
  const rolled = source.exists ? rollShipped(location.cwd, location.target, source.text) : null;
  const rendered = renderChangelog(
    rolled?.text ?? source.text,
    normalized.data,
    Boolean(normalize_only),
  );
  if ("error" in rendered) return rendered;
  return {
    ok: true,
    ...(rolled ? { rolled: rolled.roll } : {}),
    path: location.target,
    entries: normalized.data,
    normalize_only: Boolean(normalize_only),
    beforeDigest: digestBytes(source.bytes),
    beforeExists: source.exists,
    afterDigest: digestBytes(Buffer.from(rendered.text, "utf8")),
    after: rendered.text,
    ...rendered.result,
  };
}

function normalizeEntries(entries: any): { data: Record<string, string[]> } | { error: string } {
  if (!entries) return { data: {} };
  if (Array.isArray(entries)) {
    const grouped: Record<string, string[]> = {};
    for (const item of entries) {
      const cat = item.category ?? item.type;
      const text = item.text ?? item.entry ?? "";
      if (!cat || !text) {
        return { error: "each entry needs category + text" };
      }
      const canon = CATEGORIES.find((c) => c.toLowerCase() === String(cat).toLowerCase());
      if (!canon) return { error: `invalid category: ${cat}` };
      (grouped[canon] ??= []).push(text);
    }
    return { data: grouped };
  }
  if (typeof entries === "object") {
    const grouped: Record<string, string[]> = {};
    for (const [cat, bullets] of Object.entries(entries)) {
      const canon = CATEGORIES.find((c) => c.toLowerCase() === String(cat).toLowerCase());
      if (!canon) return { error: `invalid category: ${cat}` };
      const list = Array.isArray(bullets) ? bullets : [bullets];
      grouped[canon] = list.filter(Boolean).map(String);
    }
    return { data: grouped };
  }
  return { error: "entries must be object or array" };
}

export function changelogApply({
  entries,
  path: changelogPath,
  normalize_only,
  workspace_root,
}: {
  entries?: any;
  path?: string;
  normalize_only?: boolean;
  workspace_root: string;
}): Record<string, any> {
  const cwd = resolveWorkspaceRoot(workspace_root);
  const normalized = normalize_only
    ? { data: {} as Record<string, string[]> }
    : normalizeEntries(entries);
  if ("error" in normalized) return { error: normalized.error };
  if (!normalize_only && Object.keys(normalized.data).length === 0) {
    return { error: "entries required unless normalize_only" };
  }

  const rel = changelogPath || "CHANGELOG.md";
  const location = changelogTarget(cwd, rel);
  if ("error" in location) return location;

  try {
    return applyChangelog(location.cwd, location.target, normalized.data, Boolean(normalize_only));
  } catch (err) {
    return { error: err instanceof Error ? err.message : "changelog apply failed" };
  }
}

export function changelogUnreleasedStats(workspace_root: string, changelogPath = "CHANGELOG.md") {
  const cwd = resolveWorkspaceRoot(workspace_root);
  const abs = path.isAbsolute(changelogPath) ? changelogPath : path.join(cwd, changelogPath);
  if (!fs.existsSync(abs)) return { exists: false };
  const text = fs.readFileSync(abs, "utf8");
  const m = text.match(/##\s+\[Unreleased\]([\s\S]*?)(?=\n##\s+\[|$)/i);
  if (!m) return { exists: true, has_unreleased: false };
  const body = m[1];
  const headings = [...body.matchAll(/^###\s+(\w+)\s*$/gim)].map((x) => x[1]);
  const dupes = headings.filter((h, i) =>
    headings.slice(0, i).some((p) => p.toLowerCase() === h.toLowerCase()),
  );
  return {
    exists: true,
    has_unreleased: true,
    category_headings: headings,
    duplicate_category_headings: dupes,
    needs_normalize: dupes.length > 0,
  };
}
