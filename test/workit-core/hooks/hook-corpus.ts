// The hook guards' test literals: every quoted string in the guards' tests,
// read as a command. Shared by the effectsOf corpus test (#1204 S1) and the
// shell-parser oracle test (#1235).
import { readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../../..");
const SOURCES = [
  "test/workit-core/hooks/{write-gate,raw-git,confine,delivery-verbs}*.test.ts",
  "test/workit-core/hooks/{heavy-gate,judge-scratch,verifier-confine,worktree-confine}.test.ts",
  "test/workit-core/hooks/{guard-shapes,guard-gaps,ledger-guard-message}.test.ts",
  "test/workit-core/hooks/{identity-env,write-reach}.test.ts",
  "test/workit-core/heavy*.test.ts",
];

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0" };

/**
 * The literal strings in a file: quoted strings and templates without a
 * substitution, escapes decoded; comments skipped. A regex literal may add
 * a stray string, which is one more command to try.
 */
const literals = (file: string): string[] => {
  const text = readFileSync(path.join(ROOT, file), "utf8");
  const found: string[] = [];
  for (let at = 0; at < text.length; at++) {
    if (text.startsWith("//", at)) at = text.indexOf("\n", at) >>> 0;
    else if (text.startsWith("/*", at)) at = text.indexOf("*/", at) >>> 0;
    else if (`'"\``.includes(text[at])) {
      const quote = text[at];
      let value = "";
      let substituted = false;
      for (at++; at < text.length && text[at] !== quote; at++) {
        if (quote !== "`" && text[at] === "\n") break;
        if (text[at] === "\\") value += ESCAPES[text[++at]] ?? text[at];
        else {
          if (quote === "`" && text.startsWith("${", at)) substituted = true;
          value += text[at];
        }
      }
      if (!substituted) found.push(value);
    }
  }
  return found;
};

/** The guards' test files and their unique literals, files sorted by path. */
export const hookCorpus = (): { files: string[]; corpus: string[] } => {
  const files = SOURCES.flatMap((pattern) =>
    [...new Bun.Glob(pattern).scanSync({ cwd: ROOT })].toSorted(),
  );
  return { files, corpus: [...new Set(files.flatMap(literals))] };
};
