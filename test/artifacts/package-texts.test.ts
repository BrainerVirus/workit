import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// What npm, the two plugin marketplaces and the hosts' plugin lists say about
// Workit is one text per package: the package.json is its source, and a
// manifest that tells of the same plugin says the same.

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");

type Texts = { name: string; description: string; keywords: string[] };
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- caller-typed JSON fixture reader
const json = <T>(rel: string): T =>
  JSON.parse(readFileSync(path.join(REPO_ROOT, rel), "utf8")) as T;

const packages = readdirSync(path.join(REPO_ROOT, "packages")).map((dir) =>
  json<Texts>(`packages/${dir}/package.json`),
);
const textOf = (name: string): Texts =>
  packages.find((each) => each.name === `@workit-dev/${name}`)!;

test("each package names Workit in one plain sentence that npm shows whole", () => {
  expect(packages).toHaveLength(7);
  for (const { name, description, keywords } of packages) {
    expect(description, name).toMatch(/\bworkit\b/iu);
    expect(description, name).not.toMatch(/[\u2013\u2014]/u);
    expect(description.length, name).toBeLessThanOrEqual(160);
    expect(keywords, name).toEqual([...new Set(keywords)].toSorted());
    expect(keywords, name).toEqual(expect.arrayContaining(["agentic-coding", "ai-agents"]));
  }
});

test("a plugin manifest and a marketplace entry say what the package says", () => {
  const claude = textOf("claude-code");
  const codex = textOf("codex");
  for (const [manifest, source] of [
    ["packages/workit-claude-code/.claude-plugin/plugin.json", claude],
    ["packages/workit-codex/.codex-plugin/plugin.json", codex],
  ] as const) {
    const { description, keywords } = json<Texts>(manifest);
    expect({ description, keywords }, manifest).toEqual({
      description: source.description,
      keywords: source.keywords,
    });
  }
  const { plugins } = json<{ plugins: { description: string }[] }>(
    ".claude-plugin/marketplace.json",
  );
  expect(plugins.map(({ description }) => description)).toEqual([claude.description]);
});
