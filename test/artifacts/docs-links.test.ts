import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

// Docs link gate: every relative link in the user and contributor docs
// (Markdown `[..](..)` and HTML href, src and srcset) names a file that exists,
// and every `#anchor` into a Markdown file names a heading GitHub renders there
// (or an explicit <a id>). The docs restructure moves files and splits
// guides; this fails on the link a move breaks. docs/archive is history: its
// links point at code that has since moved and stay as written.

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");

// Repo-relative paths stay POSIX on every OS, as Markdown links are written.
const posix = path.posix;

const markdownUnder = (dir: string): string[] =>
  readdirSync(path.join(REPO_ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = posix.join(dir, entry.name);
    if (entry.isDirectory()) return rel === "docs/archive" ? [] : markdownUnder(rel);
    return entry.name.endsWith(".md") ? [rel] : [];
  });

const DOCS = (): string[] => [
  "README.md",
  "CONTRIBUTING.md",
  ...markdownUnder("docs"),
  ...readdirSync(path.join(REPO_ROOT, "packages"))
    .map((name) => posix.join("packages", name, "README.md"))
    .filter((rel) => existsSync(path.join(REPO_ROOT, rel))),
];

const FENCE = /^\s*(```|~~~)/u;

/** Lines outside fenced blocks (raw, and with code spans blanked) and their 1-based numbers. */
function proseLines(markdown: string): { line: number; raw: string; text: string }[] {
  const out: { line: number; raw: string; text: string }[] = [];
  let fenced = false;
  markdown.split("\n").forEach((raw, index) => {
    if (FENCE.test(raw)) {
      fenced = !fenced;
      return;
    }
    if (!fenced) out.push({ line: index + 1, raw, text: raw.replace(/(`+)[^`]*?\1/gu, "") });
  });
  return out;
}

/** GitHub's heading anchor: lowercase, markup and punctuation dropped, spaces to dashes. */
function slug(heading: string): string {
  // Code spans keep their text (a `<tag>` placeholder included); HTML and
  // link markup outside them render as their text.
  const text = heading
    .split(/(`+[^`]*?`+)/u)
    .map((part, index) =>
      index % 2 === 1
        ? part.replace(/^`+|`+$/gu, "")
        : part.replace(/<[^>]+>/gu, "").replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1"),
    )
    .join("");
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}_\- ]/gu, "")
    .replaceAll(" ", "-");
}

/** Every anchor a Markdown file offers: its headings (duplicates get -1, -2) and <a id|name>. */
function anchorsOf(markdown: string): Set<string> {
  const found = new Set<string>();
  const seen = new Map<string, number>();
  for (const { raw, text } of proseLines(markdown)) {
    const heading = /^#{1,6}\s+(.*?)\s*#*\s*$/u.exec(raw);
    if (heading) {
      const base = slug(heading[1]);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      found.add(count === 0 ? base : `${base}-${count}`);
    }
    for (const match of text.matchAll(/<a\s+(?:id|name)="([^"]+)"/gu)) found.add(match[1]);
  }
  return found;
}

const LINK = /\]\(([^)\s]+)(?:\s+"[^"]*")?\)|(?:href|src|srcset)="([^"]+)"/gu;

/** What is broken in one document's relative links, as `file:line: why`. */
function brokenLinks(
  file: string,
  markdown: string,
  read: (rel: string) => string | null,
): string[] {
  const out: string[] = [];
  const anchors = new Map<string, Set<string>>();
  for (const { line, text } of proseLines(markdown)) {
    for (const match of text.matchAll(LINK)) {
      const target = match[1] ?? match[2];
      if (/^(?:[a-z]+:|\/\/)/iu.test(target)) continue;
      const [rawPath, anchor] = target.split("#", 2);
      const rel = rawPath
        ? posix.normalize(posix.join(posix.dirname(file), decodeURI(rawPath)))
        : file;
      const content = read(rel);
      if (content === null) {
        out.push(`${file}:${line}: ${target} names a file that does not exist`);
        continue;
      }
      if (!anchor || !rel.endsWith(".md")) continue;
      if (!anchors.has(rel)) anchors.set(rel, anchorsOf(content));
      if (!anchors.get(rel)?.has(anchor))
        out.push(`${file}:${line}: ${target} names no heading in ${rel}`);
    }
  }
  return out;
}

const readRepo = (rel: string): string | null => {
  const full = path.join(REPO_ROOT, rel);
  if (!existsSync(full)) return null;
  try {
    return readFileSync(full, "utf8");
  } catch {
    return ""; // a directory link: it exists, and has no anchors
  }
};

test("slug follows GitHub's heading anchors", () => {
  expect(slug("Pull requests and CI")).toBe("pull-requests-and-ci");
  expect(slug("`workit check` and `--full`")).toBe("workit-check-and---full");
  expect(slug("1.0.0: the packages move to @workit-dev")).toBe(
    "100-the-packages-move-to-workit-dev",
  );
  expect(slug("Host permissions (workit setup)")).toBe("host-permissions-workit-setup");
  expect(slug("`workit release tag <vX.Y.Z>`")).toBe("workit-release-tag-vxyz");
  expect(slug("Run <em>this</em> [now](a.md)")).toBe("run-this-now");
});

test("the gate catches a missing file, a missing anchor and a duplicate heading's suffix", () => {
  const files: Record<string, string> = {
    "docs/a.md":
      '# Top\n\n## Same\n\n## Same\n\n## Run `workit gc --branches`\n\n<a id="pinned"></a>\n',
  };
  const read = (rel: string): string | null => files[rel] ?? null;
  const doc = [
    "[ok](a.md#same-1) [ok](a.md#pinned) [ok](a.md#run-workit-gc---branches) [ok](#local) `[skip](gone.md)`",
    "[gone](gone.md) [bad](a.md#nowhere)",
    "```",
    "[fenced](gone.md)",
    "```",
    '<img src="missing.svg"> [web](https://example.com/x.md)',
    "## Local",
  ].join("\n");
  files["docs/b.md"] = doc;
  expect(brokenLinks("docs/b.md", doc, read)).toEqual([
    "docs/b.md:2: gone.md names a file that does not exist",
    "docs/b.md:2: a.md#nowhere names no heading in docs/a.md",
    "docs/b.md:6: missing.svg names a file that does not exist",
  ]);
});

test("every relative link in the docs names a file and heading that exist", () => {
  const docs = DOCS();
  expect(docs.length).toBeGreaterThan(40);
  const broken = docs.flatMap((rel) => brokenLinks(rel, readRepo(rel) ?? "", readRepo));
  expect(broken.join("\n")).toBe("");
});

// The published tour: its files, and nothing from another host.
const TOUR = "docs/how-it-works.html";

/** Every file the tour loads by itself: pictures, styles, scripts and url() in its CSS. */
const loadedBy = (html: string): string[] => [
  ...[...html.matchAll(/<(?:img|source|script|iframe|video|audio)\b[^>]*?>/gu)].flatMap(([tag]) =>
    [...tag.matchAll(/\b(?:src|srcset)="([^"]+)"/gu)].map((match) => match[1]),
  ),
  ...[...html.matchAll(/<link\b[^>]*?\bhref="([^"]+)"/gu)].map((match) => match[1]),
  ...[...html.matchAll(/(?:url\(|@import\s+)["']?([^"')\s]+)/gu)].map((match) => match[1]),
];

test("the tour loads only small files of its own, and the Pages workflow publishes each", () => {
  const files = loadedBy(readRepo(TOUR) ?? "");
  // It has no picture now: without this the rest would prove nothing.
  expect(loadedBy('<img src="assets/a.webp"><link href="b.css">')).toEqual([
    "assets/a.webp",
    "b.css",
  ]);
  const copied = [
    ...(readRepo(".github/workflows/pages.yml") ?? "").matchAll(/^\s+cp (\S+) site\/(\S*)$/gmu),
  ];
  for (const file of files) {
    expect(file, "a file of the page itself").not.toMatch(/^(?:[a-z]+:|\/)/iu);
    const source = path.join(REPO_ROOT, "docs", file);
    expect(existsSync(source), file).toBe(true);
    expect(statSync(source).size, file).toBeLessThan(200_000);
    const published = copied.some(
      ([, from, to]) =>
        new Bun.Glob(from).match(`docs/${file}`) && to === `${posix.dirname(file)}/`,
    );
    expect(published, `${file} in pages.yml`).toBe(true);
  }
});

test("each stop of the tour is in both of its lists, in order, under its own number", () => {
  const html = readRepo(TOUR) ?? "";
  const stops = [...html.matchAll(/<section class="folio" id="([^"]+)"/gu)].map((m) => m[1]);
  const listed = (nav: string): string[] =>
    [
      ...(html.split(`<nav class="${nav}"`)[1]?.split("</nav>")[0] ?? "").matchAll(
        /<a href="#([^"]+)">/gu,
      ),
    ].map((m) => m[1]);
  expect(stops.length).toBeGreaterThan(5);
  expect(listed("index")).toEqual(stops);
  expect(listed("pager")).toEqual(stops);
  const numbers = [...html.matchAll(/Folio <b>(\d+)<\/b>/gu)].map((m) => Number(m[1]));
  expect(numbers).toEqual(stops.map((_, index) => index + 1));
});

test("init is always shown with @latest: a bare npx runs an older global copy", () => {
  // Troubleshooting names the bare form as the symptom.
  const bare = [...DOCS(), TOUR].filter(
    (rel) =>
      rel !== "docs/guides/troubleshooting.md" &&
      /npx (?:-y )?@workit-dev\/cli init/u.test(readRepo(rel) ?? ""),
  );
  expect(bare).toEqual([]);
});

// A count in prose goes stale without a sign ("sixteen skills" when there were thirteen).
const COUNTED =
  /\b(?:\d+|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|twenty)\s+(?:method\s+)?skills\b/iu;

test("no text for users says how many skills there are", () => {
  expect("the thirteen method skills").toMatch(COUNTED);
  expect("the skills").not.toMatch(COUNTED);
  const texts = [
    ...DOCS().filter(
      (rel) => !rel.startsWith("docs/") || /^docs\/guides\/(?!migration)/u.test(rel),
    ),
    TOUR,
    ".claude-plugin/marketplace.json",
    ".agents/plugins/marketplace.json",
    ...readdirSync(path.join(REPO_ROOT, "packages")).flatMap((name) =>
      ["package.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]
        .map((file) => posix.join("packages", name, file))
        .filter((rel) => existsSync(path.join(REPO_ROOT, rel))),
    ),
  ];
  const counted = texts.filter((rel) => COUNTED.test((readRepo(rel) ?? "").replace(/\s+/gu, " ")));
  expect(counted).toEqual([]);
});
