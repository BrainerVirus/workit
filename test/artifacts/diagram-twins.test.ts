import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { darkTwin, REPO_ROOT, twinPath, twinSources } from "./diagram-twins.ts";

const read = (rel: string): string => readFileSync(path.join(REPO_ROOT, rel), "utf8");

const markdownUnder = (dir: string): string[] =>
  readdirSync(path.join(REPO_ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) return markdownUnder(rel);
    return entry.name.endsWith(".md") ? [rel] : [];
  });

test("every committed dark twin is its source with class=dark, so run bun run write:diagrams after an edit", () => {
  const stale = twinSources().filter((source) => {
    try {
      return read(twinPath(source)) !== darkTwin(read(source));
    } catch {
      return true;
    }
  });
  expect(stale).toEqual([]);
});

test("each source carries its dark palette under svg.dark and never switches on the OS theme", () => {
  for (const source of twinSources()) {
    const svg = read(source);
    expect(svg, source).toMatch(/svg\.dark\{[^}]*--/u);
    expect(svg, source).not.toMatch(/prefers-color-scheme/u);
  }
});

test("the twin turns the dark palette on", () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><style>svg.dark{--bg:#000}</style></svg>';
  expect(darkTwin(svg)).toStartWith('<svg class="dark" xmlns=');
  expect(() => darkTwin("<g/>")).toThrow("no <svg> root element");
});

test("the docs show each diagram through a <picture> whose dark source is its twin", () => {
  const docs = ["README.md", ...markdownUnder("docs")];
  const names = twinSources().map((source) => path.basename(source, ".svg"));
  const bare: string[] = [];
  let shown = 0;
  for (const rel of docs) {
    const markdown = read(rel);
    const pictures = [...markdown.matchAll(/<picture>[\s\S]*?<\/picture>/gu)].map((m) => m[0]);
    for (const name of names) {
      const uses = markdown.split(`/${name}.svg`).length - 1;
      if (uses === 0) continue;
      const wrapped = pictures.filter(
        (picture) =>
          picture.includes(`/${name}.svg"`) &&
          picture.includes(`media="(prefers-color-scheme: dark)" srcset="`) &&
          picture.includes(`/${name}-dark.svg"`),
      ).length;
      shown += wrapped;
      if (wrapped !== uses) bare.push(`${rel}: ${name}.svg`);
    }
  }
  expect(bare).toEqual([]);
  expect(shown).toBeGreaterThanOrEqual(6);
});
