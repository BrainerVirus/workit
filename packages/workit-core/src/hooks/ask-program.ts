// The Codex and Antigravity launchers' step from Node to the compiled program
// (core/program-bin.mjs); Claude Code's launcher has its own, since it can import no bundle.
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  askProgram,
  CANNOT_JUDGE_EXIT,
  programFailedLine,
  programLimitMs,
} from "../core/program-bin.mjs";
import { recordHookFailure } from "./hook-runs";

/** Inside the program: the hook could not run, so the launcher that started it judges on Node. */
export const leaveToLauncher = (error: unknown): void => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = CANNOT_JUDGE_EXIT;
};

/** Whether the program answered the call in place of `script`, a host package's dist/workit-hook.js. */
export const programAnswers = (host: string, script: string, payload: string): boolean => {
  let version = "";
  try {
    const root = path.resolve(path.dirname(script), "..");
    version = String(JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version);
  } catch {
    // Without a version no program fits.
  }
  const asked = askProgram({ script, version, payload, limitMs: programLimitMs(host) });
  if (!asked) return false;
  if ("failed" in asked) {
    process.stderr.write(programFailedLine(asked.failed));
    recordHookFailure(host, "program_fallback", asked.failed);
    return false;
  }
  process.stderr.write(asked.stderr);
  process.stdout.write(asked.stdout);
  return true;
};
