// Workit's shipped code runs on Node, or inside the program that `bun compile`
// makes of it (packages/workit-cli/src/program.ts, docs/agents/compiled.md).
// That program stands in for `node`: it is started with the same entry script,
// `<program> <package>/dist/index.js <args>`, and runs its own compiled copy of
// it. So `process.argv[1]` is the script on disk in both, and what lies beside
// it (package.json, assets/) is read from there. `import.meta.url` is not: in
// the program it names a file inside the executable.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Parts that a bundle loads by a path of its own (`dist/<name>`), which a compiled program
 * cannot: it has them only when program.ts names them. scripts/build-program.ts refuses a load
 * by a computed path that is not one of these.
 */
export const COMPILED_PARTS = ["catch-up.js", "workit-hook.js", "ytrack-guard.js"] as const;
type PartName = (typeof COMPILED_PARTS)[number];
type Parts = Record<PartName, () => unknown>;

/** bin/workit-hook.mjs of the Claude Code plugin reads it too. */
const holder = globalThis as {
  workitCompiledParts?: Parts;
  workitStartedAt?: number;
  workitProgramFailed?: true;
};

/** Whether this process is the compiled program. */
export const isCompiled = (): boolean => holder.workitCompiledParts !== undefined;

/** What the program calls once, before it loads anything else of Workit. */
export const setCompiledParts = (all: Parts, startedAt: number): void => {
  holder.workitCompiledParts = all;
  holder.workitStartedAt = startedAt;
};

/** The compiled copy of `dist/<name>`; undefined outside the program. */
export const compiledPart = (name: PartName): unknown => holder.workitCompiledParts?.[name]();

/** Where the launcher (workit-cli install/launcher.ts) keeps the person's BUN_OPTIONS from the program. */
export const KEPT_BUN_OPTIONS = "WORKIT_BUN_OPTIONS";
/** The environment for a command of the person's own, as they gave it. */
export const personEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const { [KEPT_BUN_OPTIONS]: kept, ...rest } = env;
  return kept === undefined ? env : { ...rest, BUN_OPTIONS: kept };
};

/** When this hook call began: with the launcher, where one started the program. */
export const processStart = (): number => holder.workitStartedAt ?? performance.timeOrigin;

/** Whether the compiled program was asked about this hook call and gave no answer (core/program-bin.mjs). */
export const programFailed = (): boolean => holder.workitProgramFailed === true;

/** The file on disk that the module at `metaUrl` was started from or bundled into. */
export const ownFile = (metaUrl: string): string => {
  if (!isCompiled()) return fileURLToPath(metaUrl);
  const entry = process.argv[1] ?? process.execPath;
  try {
    return realpathSync(entry);
  } catch {
    return entry;
  }
};
