// The page of the card as the bundles carry it: a macro, so it runs when they are built. On one line and
// without its comments: with its lines a minified bundle has so short ones that the release check
// (workit-core/scripts/verify-bundle-sources.ts) takes it for a plain one that lost the names of its modules.
import { readFileSync } from "node:fs";
import path from "node:path";

/** Only comments with lines of their own: no address and no text of the page looks like one. */
const COMMENT = /^[ \t]*(?:\/\/.*|\/\*[\s\S]*?\*\/)[ \t]*\n/gmu;

export const pageHtml = (): string =>
  readFileSync(path.join(import.meta.dir, "page.html"), "utf8")
    .replace(COMMENT, "")
    // The formatter ends each statement with its mark, so a space does for the end of a line.
    .replace(/\s*\n\s*/gu, " ");
