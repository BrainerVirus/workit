// #1204 S1 safety net for S2-S4: every string literal in the hook guards'
// tests goes through effectsOf, in both dialects. It never throws, and it is
// opaque exactly where the tokenizer gives up on the command.
import { expect, test } from "bun:test";
import { effectsOf } from "@/packages/workit-core/src/hooks/shell-effects";
import { segmentsOf, type ShellDialect } from "@/packages/workit-core/src/hooks/shell-words";
import { hookCorpus } from "./hook-corpus";

const { files, corpus } = hookCorpus();

test("the corpus covers the guards' tests", () => {
  expect(files.length).toBeGreaterThanOrEqual(20);
  expect(corpus.length).toBeGreaterThan(2000);
});

test.each<ShellDialect>(["posix", "powershell"])(
  "effectsOf never throws and is opaque only where %s tokenizing fails",
  (dialect) => {
    const env = { HOME: "/home/u", TMPDIR: "/tmp" };
    // No real file system: this checks tokenizing, not paths. On macOS /home is
    // an autofs mount, so each lookup under /home/u went to the automounter and
    // the corpus took 12-15 s there against ~0.1 s on Linux (#1231).
    const fs = { realpath: (file: string) => file, exists: () => false };
    const mismatched: string[] = [];
    for (const command of corpus) {
      const effects = effectsOf(command, { cwd: "/home/u/repo", env, dialect, fs });
      const unanalyzable = segmentsOf(command, dialect).some((segment) => segment.unanalyzable);
      if (effects.opaque !== unanalyzable) mismatched.push(command);
    }
    expect(mismatched).toEqual([]);
  },
);
