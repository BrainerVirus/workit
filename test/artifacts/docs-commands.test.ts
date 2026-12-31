import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { checkFlags, usageLines } from "@/packages/workit-cli/src/help";
import { findSubcommand, findVerb } from "@/packages/workit-cli/src/verbs/registry";

// Docs drift gate (#489): every `workit <verb> [<sub>]` the user-facing docs
// show, in a fenced block or inline code, names a registered verb (and a
// registered subcommand where the verb requires one), and every --flag it
// shows passes the same check the router runs before a verb loads.

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");

const markdownUnder = (dir: string): string[] =>
  readdirSync(path.join(REPO_ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) return markdownUnder(rel);
    return entry.name.endsWith(".md") ? [rel] : [];
  });

// Mentions of commands that do not exist, on purpose: removed verbs in the
// migration notes, the wrong spelling a hint corrects, hook message prefixes.
const INTENTIONAL = new Map<string, string[]>([
  ["workit cutover", ["README.md", "docs/guides/migration.md"]], // removed in 3.0 (migration notes)
  ["workit action", ["docs/guides/migration.md"]], // removed in 6.0 (migration notes)
  ["workit status", ["docs/guides/cli.md"]], // the wrong form whose unblock names `workit task status`
  ["workit migration pending", ["README.md", "docs/guides/configuration.md"]], // a hook message
  ["workit context skipped", ["README.md", "docs/guides/claude-code.md"]], // a hook message
  // removed in 5.1 (migration notes)
  ["workit launch", ["docs/guides/migration.md"]],
  ["workit breaks", ["docs/guides/migration.md"]],
  ["workit requests", ["docs/guides/migration.md"]],
  ["workit sessions ask", ["docs/guides/migration.md"]],
  ["workit sessions loop", ["docs/guides/migration.md"]],
  ["workit sessions resume", ["docs/guides/migration.md"]],
  ["workit machine", ["docs/guides/migration.md"]],
]);

/** Whether `shown` is an intentional mention of a missing command, and `file` is where it may be. */
const isIntentional = (file: string, shown: string): boolean =>
  [...INTENTIONAL].some(
    ([mention, files]) =>
      files.includes(file.replaceAll("\\", "/")) &&
      (shown === mention || shown.startsWith(`${mention} `)),
  );

const DOCS = (): string[] => [
  "README.md",
  "CONTRIBUTING.md",
  ...markdownUnder("docs/guides"),
  ...markdownUnder("docs/agents"),
  ...readdirSync(path.join(REPO_ROOT, "packages")).map((name) =>
    path.join("packages", name, "README.md"),
  ),
];

// The illustrated tours published as the GitHub Pages site.
const HTML_DOCS = (): string[] =>
  readdirSync(path.join(REPO_ROOT, "docs"))
    .filter((name) => name.endsWith(".html"))
    .map((name) => path.join("docs", name));

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };

/** The text of every <code> and <pre> element of an HTML page, one entry per line, tags dropped. */
function htmlSnippets(page: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  // Comments blanked to their newlines, so line numbers hold; a formatter may break `</code\n>`.
  const html = page.replace(/<!--[\s\S]*?-->/gu, (comment) => comment.replace(/[^\n]/gu, " "));
  for (const match of html.matchAll(/<(code|pre)\b[^>]*>([\s\S]*?)<\/\1\s*>/gu)) {
    const start = html.slice(0, match.index).split("\n").length;
    match[2].split("\n").forEach((raw, offset) => {
      const text = raw
        .replace(/<span class="c">[\s\S]*?<\/span>/gu, "")
        .replace(/<[^>]+>/gu, "")
        .replace(/&(amp|lt|gt|quot|#39);/gu, (_, name: string) => ENTITIES[name]);
      if (text.trim()) out.push({ line: start + offset, text });
    });
  }
  return out;
}

/** Code spans and fenced-block lines of a Markdown document, with their line numbers. */
function codeSnippets(markdown: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  let fenced = false;
  markdown.split("\n").forEach((raw, index) => {
    if (/^\s*(```|~~~)/u.test(raw)) {
      fenced = !fenced;
      return;
    }
    if (fenced) {
      out.push({ line: index + 1, text: raw });
      return;
    }
    for (const match of raw.matchAll(/(`+)([^`]+?)\1/gu))
      out.push({ line: index + 1, text: match[2] });
  });
  return out;
}

// Where a command ends: a pipe, a chain, a redirect, a comment, prose after a dash.
const COMMAND_END = /\s(?:\||&&|\|\||;|>|2>|#|—|–)\s?|[;)]$/u;

/** Shell-like words, quotes kept as one word. */
const words = (command: string): string[] =>
  [...command.matchAll(/"[^"]*"|'[^']*'|\S+/gu)].map((match) => match[0]);

const PLACEHOLDER = /^[<[{(…]|^\.\.\.|^\$|…$/u;

/** Every `workit …` invocation in one snippet, from the verb on. */
function invocations(text: string): string[][] {
  const found: string[][] = [];
  for (const match of text.matchAll(/(?<![\w./@"'-])workit\s+(?=[-a-z])/gu)) {
    let rest = text.slice((match.index ?? 0) + match[0].length);
    const end = COMMAND_END.exec(rest);
    if (end) rest = rest.slice(0, end.index);
    const argv = words(rest.trim()).map((word) => word.replace(/[,.:]$/u, ""));
    // Global options the router consumes before the verb.
    while (argv.length > 0) {
      if (argv[0] === "--json") argv.shift();
      else if (argv[0] === "--cwd" || argv[0] === "--session") argv.splice(0, 2);
      else if (/^--(cwd|session)=/u.test(argv[0])) argv.shift();
      else break;
    }
    if (argv.length > 0) found.push(argv);
  }
  return found;
}

const BUILTINS = new Set(["help", "--help", "-h", "--version", "-v", "version"]);

/** What is wrong with one invocation, or null. */
function problem(argv: string[]): string | null {
  const [verb, ...args] = argv;
  if (PLACEHOLDER.test(verb)) return null;
  if (BUILTINS.has(verb)) {
    const [topic, sub] = args;
    if (verb !== "help" || topic === undefined || PLACEHOLDER.test(topic)) return null;
    const entry = findVerb(topic);
    if (!entry) return `unknown verb "${topic}"`;
    if (sub !== undefined && !PLACEHOLDER.test(sub) && !findSubcommand(entry, sub))
      return `unknown ${topic} subcommand "${sub}"`;
    return null;
  }
  if (!/^[a-z][a-z-]*$/u.test(verb)) return null;
  const entry = findVerb(verb);
  if (!entry) return `unknown verb "${verb}"`;
  const next = args[0];
  // A verb whose subcommand is optional may still not take a positional there.
  const positionalFirst = usageLines(entry).some((line) => line.startsWith(`workit ${verb} <`));
  if (
    entry.subcommands?.length &&
    !positionalFirst &&
    next !== undefined &&
    /^[a-z][a-z-]*$/u.test(next) &&
    !findSubcommand(entry, next)
  )
    return `unknown ${verb} subcommand "${next}"`;
  const flags = args.map((word) => word.replace(/^\[|\]$/gu, ""));
  const checked = checkFlags(entry, flags);
  return "error" in checked ? `${checked.error} (${checked.unblock})` : null;
}

function findings(file: string, markdown: string): string[] {
  const snippets = file.endsWith(".html") ? htmlSnippets(markdown) : codeSnippets(markdown);
  return snippets.flatMap(({ line, text }) =>
    invocations(text).flatMap((argv) => {
      const shown = `workit ${argv.join(" ")}`;
      if (isIntentional(file, shown)) return [];
      const why = problem(argv);
      return why ? [`${file}:${line}: ${shown}\n    ${why}`] : [];
    }),
  );
}

test("an intentional mention is allowed only in the file that owns it", () => {
  expect(findings("README.md", "Run `workit cutover` once.")).toEqual([]);
  expect(findings("docs/guides/delivery.md", "Run `workit cutover` once.")).toHaveLength(1);
});

test("the gate catches a seeded fake verb, subcommand and flag", () => {
  const seeded = [
    "Run `workit frobnicate` first.",
    "```bash",
    "workit workspace frobnicate work",
    "workit check lint --no-such-flag",
    "workit upgrade --preview   # fine",
    "```",
  ].join("\n");
  const found = findings("seeded.md", seeded);
  expect(found).toHaveLength(3);
  expect(found[0]).toContain('unknown verb "frobnicate"');
  expect(found[1]).toContain('unknown workspace subcommand "frobnicate"');
  expect(found[2]).toContain("unknown option --no-such-flag");
});

test("the gate reads commands from an HTML page's code and pre elements", () => {
  const seeded = [
    "<p>Run <code>workit frobnicate</code> first.</p>",
    '<pre class="cmd"><span class="c"># workit nothing-here</span>',
    "workit check test",
    "workit check lint --no-such-flag</pre\n>",
    "<!-- <code>workit frobnicate</code> in a comment is not shown -->",
  ].join("\n");
  const found = findings("docs/seeded.html", seeded);
  expect(found).toHaveLength(2);
  expect(found[0]).toStartWith("docs/seeded.html:1:");
  expect(found[1]).toStartWith("docs/seeded.html:4:");
  expect(found[1]).toContain("unknown option --no-such-flag");
});

test("the tour shows real commands, enough of them to make the gate bite", () => {
  const shown = HTML_DOCS().flatMap((rel) =>
    htmlSnippets(readFileSync(path.join(REPO_ROOT, rel), "utf8")).flatMap(({ text }) =>
      invocations(text),
    ),
  );
  expect(HTML_DOCS()).toContain(path.join("docs", "how-it-works.html"));
  expect(shown.length).toBeGreaterThanOrEqual(12);
});

test("every workit command the docs show exists, with flags its verb accepts", () => {
  const all = [...DOCS(), ...HTML_DOCS()].flatMap((rel) => {
    let text: string;
    try {
      text = readFileSync(path.join(REPO_ROOT, rel), "utf8");
    } catch {
      return [];
    }
    return findings(rel, text);
  });
  expect(all.join("\n")).toBe("");
});
