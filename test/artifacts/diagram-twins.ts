// Dark twins of the docs' SVG diagrams and the README banner. GitHub picks an
// image by its own theme only through <picture>; an SVG's own
// prefers-color-scheme follows the OS instead, so a light page could show a
// dark diagram. Each source keeps its dark palette under `svg.dark{…}`, and
// its `-dark.svg` twin is the source with `class="dark"` on the root, so the
// two can never drift apart. scripts/write-diagram-twins.ts writes them;
// test/artifacts/diagram-twins.test.ts fails when one is stale.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");

/** Repo-relative paths of every SVG that gets a dark twin. */
export const twinSources = (): string[] => [
  "docs/assets/banner.svg",
  ...readdirSync(path.join(REPO_ROOT, "docs/assets/diagrams"))
    .filter((name) => name.endsWith(".svg") && !name.endsWith("-dark.svg"))
    .map((name) => `docs/assets/diagrams/${name}`),
];

export const twinPath = (source: string): string => source.replace(/\.svg$/u, "-dark.svg");

/** The dark twin of a source SVG: the same file with class="dark" on its root element. */
export function darkTwin(svg: string): string {
  if (!/<svg\s/u.test(svg)) throw new Error("no <svg> root element");
  return svg.replace(/<svg\s/u, '<svg class="dark" ');
}

/** Writes every twin; returns the repo-relative paths written. */
export function writeTwins(): string[] {
  return twinSources().map((source) => {
    const target = twinPath(source);
    writeFileSync(
      path.join(REPO_ROOT, target),
      darkTwin(readFileSync(path.join(REPO_ROOT, source), "utf8")),
    );
    return target;
  });
}
