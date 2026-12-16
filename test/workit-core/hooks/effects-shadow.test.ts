// #1204 S2 shadow run: every string literal in the hook guards' tests goes
// through the ledger guard twice, as main judged it (the old targets alone) and
// as it judges now (the same targets read with effectsOf). Nothing main refused
// is let through, except the temp-dir shapes #1185 asks for, listed here, and
// nothing main allowed is refused.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ledgerVerdict,
  registryTarget,
  shellMutationTargets,
  windowsSlashed,
} from "@/packages/workit-core/src/hooks/write-gate";

setDefaultTimeout(120_000);

const ROOT = path.resolve(import.meta.dir, "../../..");
const SOURCES = [
  "test/workit-core/hooks/{write-gate,confine,delivery-verbs}*.test.ts",
  "test/workit-core/hooks/{judge-scratch,verifier-confine,worktree-confine}.test.ts",
  "test/workit-core/hooks/{guard-shapes,guard-gaps,ledger-guard-message,write-reach}.test.ts",
];
const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0" };

/** The literal strings in a file (as shell-effects-corpus.test.ts reads them). */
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

const tmp = realpathSync.native(mkdtempSync(path.join(tmpdir(), "workit-effects-shadow-")));
const repo = path.join(tmp, "repo");
spawnSync("git", ["init", "-q", "-b", "feature/x", repo], { timeout: 30_000 });
const ledger = path.join(repo, ".git", "workit", "ledger");
mkdirSync(ledger, { recursive: true });
writeFileSync(path.join(ledger, "ledger.jsonl"), "{}\n");
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** The temp dir as a POSIX shell spells it (`C:/…/Temp` on Windows, where `/tmp` is no temp dir). */
const TEMP = realpathSync.native(tmpdir()).replaceAll("\\", "/");

/** The #1185 shapes under `root`: a `.git` in a temp dir, reached through a variable or a cd. */
const shapes = (root: string) => [
  `S=${root}/c; cd $S/copy && rm -f .git`,
  `D=${root}/x; cd $D && rm -rf .git`,
  `S=${root}/c; rm -rf $S/copy/.git`,
  `rm -rf ${root}/copy/.git/workit`,
];
const LOOSENED = shapes(TEMP);
/** The same shapes under `/tmp`, also a temp dir where it is not os.tmpdir() (macOS). */
const MAY_LOOSEN = new Set([...LOOSENED, ...shapes("/tmp")]);

/**
 * main's registry check in shellGate (write-gate.ts:3202-3207 at 8e170c2): the command, then on
 * Windows the command with unquoted `\` turned into `/`, as a POSIX shell drops them.
 */
const mainVerdict = (command: string) => {
  const slashed = windowsSlashed(command);
  return (
    registryTarget(repo, shellMutationTargets(repo, command, "posix", "registry")) ??
    (slashed === null
      ? null
      : registryTarget(repo, shellMutationTargets(repo, slashed, "posix", "registry")))
  );
};

const refuses = (verdict: () => unknown): boolean => {
  try {
    return verdict() !== null;
  } catch {
    // shellGate refuses an unanalysable command that names a guarded path, either way.
    return true;
  }
};

test("Given every command literal in the guards' tests, When main's and the effects-aware ledger guard judge it, Then each command main refused is still refused, except the listed #1185 shapes, and none main allowed is refused", () => {
  const files = SOURCES.flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: ROOT })]);
  const corpus = [...new Set([...files.flatMap(literals), ...LOOSENED])].filter((command) =>
    /\S/.test(command),
  );
  expect(corpus.length).toBeGreaterThan(1000);
  const loosened: string[] = [];
  const tightened: string[] = [];
  for (const command of corpus) {
    const before = refuses(() => mainVerdict(command));
    // ledgerVerdict makes the same two passes, the second read with effectsOf too.
    const after = refuses(() => ledgerVerdict(repo, command, "posix"));
    if (before && !after) loosened.push(command);
    if (!before && after) tightened.push(command);
  }
  expect(loosened.filter((command) => !MAY_LOOSEN.has(command))).toEqual([]);
  expect(LOOSENED.filter((command) => !loosened.includes(command))).toEqual([]);
  // Hooks steer, they do not fence (threat-model.md): nothing main allowed is newly refused.
  expect(tightened).toEqual([]);
});
