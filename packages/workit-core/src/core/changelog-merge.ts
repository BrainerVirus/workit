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
import { bulletBlocks, hasUnreleasedHeading, splitSections, splitUnreleased } from "./changelog";

type Section = { heading: string; id: string; prose: string; blocks: Map<string, string> };

const headingId = (heading: string): string =>
  heading
    .replace(/^###\s+/u, "")
    .trim()
    .toLowerCase();

const LINK_DEFINITION = /^\[[^\]]+\]:\s+\S/u;
/** The id of the link definitions, which stand after the last group. */
const LINKS = "\n";

const withoutBlankEdges = (lines: string[]): string =>
  lines
    .join("")
    .replace(/^(?:[ \t]*\n)+/u, "")
    .trimEnd();

/**
 * An Unreleased body as sections: the text and entries above the first `###`
 * (id ""), each group once, and the link definitions.
 */
const parseBody = (body: string): Section[] => {
  const lines = body.replaceAll("\r\n", "\n").split(/(?<=\n)/u);
  const [above, groups] = splitSections(
    lines.filter((line) => !LINK_DEFINITION.test(line)).join(""),
  );
  const sections: Section[] = [];
  for (const { heading, body: own } of [{ heading: "", body: above }, ...groups]) {
    const id = headingId(heading);
    let section = sections.find((s) => s.id === id);
    if (!section) {
      section = { heading: heading.trimEnd(), id, prose: "", blocks: new Map() };
      sections.push(section);
    }
    for (const [key, block] of bulletBlocks(own)) {
      const text = withoutBlankEdges(block);
      if (key !== null) {
        if (!section.blocks.has(key)) section.blocks.set(key, text);
      } else if (text) section.prose += `${section.prose ? "\n\n" : ""}${text}`;
    }
  }
  const links = lines.map((line) => line.trimEnd()).filter((line) => LINK_DEFINITION.test(line));
  sections.push({
    heading: "",
    id: LINKS,
    prose: "",
    blocks: new Map(links.map((link) => [link, link])),
  });
  return sections;
};

/**
 * What one side changed or took away and the other left alone is changed or
 * taken away. When both changed it, both stand between git's conflict markers:
 * that is for a person.
 */
const settle = (base = "", ours = "", theirs = ""): { text: string; conflict: boolean } => {
  if (ours === theirs || theirs === base) return { text: ours, conflict: false };
  if (ours === base) return { text: theirs, conflict: false };
  const text = ["<<<<<<< ours", ours, "=======", theirs, ">>>>>>> theirs"];
  return { text: text.filter(Boolean).join("\n"), conflict: true };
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

const VERSION_HEADING = /^##\s+\[([^\]]+)\]/u;

/** Each bullet key in `text` mapped to the `## [X.Y.Z]` heading it sits under. */
const releasedKeys = (text: string): Map<string, string> => {
  const keys = new Map<string, string>();
  let version = "";
  for (const [key, lines] of bulletBlocks(text.split(/(?<=\n)/u))) {
    if (key !== null && !keys.has(key)) keys.set(key, version);
    for (const line of lines) version = VERSION_HEADING.exec(line)?.[1] ?? version;
  }
  return keys;
};

/**
 * The merged `## [Unreleased]` body (everything after that heading line).
 * `released` maps the keys of bullets released since the merge base to their
 * version: a roll moved them there, so the merge never puts them back; the
 * version of each entry left out for that is in `dropped`.
 */
const mergeUnreleasedBody = (
  base: string,
  ours: string,
  theirs: string,
  released: ReadonlyMap<string, string>,
): { body: string; dropped: string[]; conflict: boolean } => {
  const whole = (body: string) => ({ body, dropped: [], conflict: false });
  const holdsReleased = (body: string) =>
    [...releasedKeys(body).keys()].some((key) => released.has(key));
  if (ours === theirs || (theirs === base && !holdsReleased(ours))) return whole(ours);
  if (ours === base && !holdsReleased(theirs)) return whole(theirs);
  const [b, o, t] = [base, ours, theirs].map(parseBody);
  const dropped: string[] = [];
  let conflict = false;
  const settled = (one: ReturnType<typeof settle>): string => {
    conflict ||= one.conflict;
    return one.text;
  };
  const ids = [...new Set([...o, ...t].map((s) => s.id))].filter((id) => id !== LINKS);
  const parts: string[] = [];
  for (const id of [...ids, LINKS]) {
    const [was, mine, other] = [b, o, t].map((side) => side.find((s) => s.id === id));
    const prose = settled(settleProse(was?.prose, mine?.prose, other?.prose));
    const blocks: string[] = [];
    // Ours, then theirs.
    for (const key of new Set([...(mine?.blocks.keys() ?? []), ...(other?.blocks.keys() ?? [])])) {
      const inBoth = mine?.blocks.has(key) && other?.blocks.has(key);
      const version = was?.blocks.has(key) && !inBoth ? undefined : released.get(key);
      if (version !== undefined) dropped.push(version);
      else
        blocks.push(
          settled(settle(was?.blocks.get(key), mine?.blocks.get(key), other?.blocks.get(key))),
        );
    }
    const entries = blocks.filter(Boolean).join("\n");
    const heading = (mine ?? other)?.heading ?? "";
    // A group that a side emptied goes; one that never had an entry stays.
    const emptied =
      (was && (!mine || !other)) || [was, mine, other].some((s) => s?.blocks.size || s?.prose);
    if (!entries && !prose && (emptied || !heading)) continue;
    parts.push([heading, prose, entries].filter(Boolean).join("\n\n"));
  }
  const body = parts.length ? `\n${parts.join("\n\n")}\n\n` : "\n";
  // A CRLF file keeps CRLF throughout.
  return {
    body: ours.includes("\r\n") ? body.replaceAll("\n", "\r\n") : body,
    dropped,
    conflict,
  };
};

/**
 * Replace each file's Unreleased body with the merged body, so only text
 * outside Unreleased can still differ. null when a file has no Unreleased
 * heading (the caller falls back to a plain three-way merge).
 */
const withMergedUnreleased = (
  base: string,
  ours: string,
  theirs: string,
): { base: string; ours: string; theirs: string; dropped: string[]; conflict: boolean } | null => {
  if (![base, ours, theirs].every(hasUnreleasedHeading)) return null;
  const [bBefore, bBody, bAfter] = splitUnreleased(base);
  const [oBefore, oBody, oAfter] = splitUnreleased(ours);
  const [tBefore, tBody, tAfter] = splitUnreleased(theirs);
  // Only entries released since the merge base: an old release can share a
  // first line ("Dependencies bumped.") with a genuinely new entry.
  const old = releasedKeys(bAfter);
  const released = new Map(
    [...releasedKeys(tAfter), ...releasedKeys(oAfter)].filter(([key]) => !old.has(key)),
  );
  const { body, dropped, conflict } = mergeUnreleasedBody(bBody, oBody, tBody, released);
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

/** `git merge-file` over the three texts: git's own three-way merge, no driver. */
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
    const run = git(
      dir,
      [
        "merge-file",
        "-L",
        "ours",
        "-L",
        "base",
        "-L",
        "theirs",
        o,
        one("base", base),
        one("theirs", theirs),
      ],
      { timeoutMs: 30_000 },
    );
    if (run.status === null || run.status > 127) return { error: gitError(run) };
    return { clean: run.status === 0, text: fs.readFileSync(o, "utf8") };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

/**
 * Three-way merge of changelog text: the Unreleased bodies merge entry by entry
 * and the rest goes through `git merge-file`. `clean` is false when conflict
 * markers are left in `text`.
 */
export const mergeChangelogText = (
  base: string,
  ours: string,
  theirs: string,
): { clean: boolean; text: string; dropped: string[] } | { error: string } => {
  const merged = withMergedUnreleased(base, ours, theirs);
  if (!merged) {
    const run = plainMerge(base, ours, theirs);
    return "error" in run ? run : { ...run, dropped: [] };
  }
  const { dropped, conflict } = merged;
  const run = plainMerge(merged.base, merged.ours, merged.theirs);
  return "error" in run ? run : { clean: run.clean && !conflict, text: run.text, dropped };
};

/**
 * Merge the three files git hands a merge driver, writing the result over
 * `ours`. Returns the exit code git expects: 0 clean, 1 conflict markers left.
 */
export const mergeChangelogFiles = (files: {
  base: string;
  ours: string;
  theirs: string;
}): { code: 0 | 1; error?: string; dropped?: string[] } => {
  const read = (file: string) => fs.readFileSync(file, "utf8");
  const result = mergeChangelogText(read(files.base), read(files.ours), read(files.theirs));
  if ("error" in result) return { code: 1, error: result.error };
  fs.writeFileSync(files.ours, result.text, "utf8");
  return { code: result.clean ? 0 : 1, dropped: result.dropped };
};

/**
 * Settle a conflicted changelog path during a rebase or merge: merge its index
 * stages and stage the result. False when a side deleted it, or when the merge
 * leaves markers, which are then in the file: the stop below leaves none.
 */
const resolveChangelogConflict = (root: string, file: string): boolean => {
  const stage = (n: number) => git(root, ["show", `:${n}:${file}`]);
  const [base, ours, theirs] = [stage(1), stage(2), stage(3)];
  if (!ours.ok || !theirs.ok) return false;
  const result = mergeChangelogText(base.ok ? base.stdout : "", ours.stdout, theirs.stdout);
  if ("error" in result) return false;
  fs.writeFileSync(path.join(root, file), result.text, "utf8");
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
const isDriverPath = (root: string, paths: readonly string[], file: string): boolean =>
  isChangelogPath(paths, file) ||
  git(root, ["check-attr", "-z", "merge", "--", file]).stdout.split("\0")[2] === CHANGELOG_DRIVER;

/**
 * Run a git command that merges, with every changelog merged by the driver's
 * rules in this process. Git merges a changelog both sides changed without a
 * conflict when the lines allow it, and a new entry then lands under the
 * version a roll just made (#1398). So for this command the driver only says
 * "conflict": git stops, the changelogs are settled here, and `resume` goes on.
 * It needs neither an installed driver nor `workit` on PATH. Any other
 * conflict is left to the caller. `merged` names the changelogs settled.
 */
export const gitKeepingChangelog = <T extends { ok: boolean }>(
  cwd: string,
  run: (config: string[]) => T,
  resume?: (config: string[]) => T,
): { run: T; merged: string[] } => {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) return { run: run([]), merged: [] };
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
    let last = run(config);
    while (!last.ok && operationInProgress(cwd)) {
      const conflicts = git(root, ["diff", "--name-only", "-z", "--diff-filter=U"])
        .stdout.split("\0")
        .filter(Boolean);
      const settled = conflicts.filter(
        (file) => isDriverPath(root, paths, file) && resolveChangelogConflict(root, file),
      );
      for (const file of settled) merged.add(file);
      if (!resume || !conflicts.length || settled.length < conflicts.length) break;
      last = resume(config);
    }
    return { run: last, merged: [...merged] };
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
 * entries that would stand elsewhere. Two git reads when one side only changed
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
    const stray = driver.clean
      ? movedEntries(forge, driver.text)
      : enteredReleases(forge, [ours, theirs]);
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
