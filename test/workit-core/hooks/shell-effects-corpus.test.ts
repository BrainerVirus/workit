// #1204 S1 safety net for S2-S4: every string literal in the hook guards'
// tests goes through effectsOf, in both dialects. It never throws, and it is
// opaque exactly where the tokenizer gives up on the command.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { effectsOf } from "@/packages/workit-core/src/hooks/shell-effects";
import { segmentsOf, type ShellDialect } from "@/packages/workit-core/src/hooks/shell-words";

const ROOT = path.resolve(import.meta.dir, "../../..");
const SOURCES = [
  "test/workit-core/hooks/{write-gate,raw-git,confine,delivery-verbs}*.test.ts",
  "test/workit-core/hooks/{heavy-gate,judge-scratch,verifier-confine,worktree-confine}.test.ts",
  "test/workit-core/hooks/{guard-shapes,guard-gaps,ledger-guard-message}.test.ts",
  "test/workit-core/hooks/{identity-env,write-reach}.test.ts",
  "test/workit-core/heavy*.test.ts",
];

const files = SOURCES.flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: ROOT })]);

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

const corpus = [...new Set(files.flatMap(literals))];

test("the corpus covers the guards' tests", () => {
  expect(files.length).toBeGreaterThanOrEqual(20);
  expect(corpus.length).toBeGreaterThan(2000);
});

test.each<ShellDialect>(["posix", "powershell"])(
  "effectsOf never throws and is opaque only where %s tokenizing fails",
  (dialect) => {
    const env = { HOME: "/home/u", TMPDIR: "/tmp" };
    const mismatched: string[] = [];
    for (const command of corpus) {
      const effects = effectsOf(command, { cwd: "/home/u/repo", env, dialect });
      const unanalyzable = segmentsOf(command, dialect).some((segment) => segment.unanalyzable);
      if (effects.opaque !== unanalyzable) mismatched.push(command);
    }
    expect(mismatched).toEqual([]);
  },
);
