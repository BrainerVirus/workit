// The Codex and Antigravity launchers' step from Node to the compiled program
// (core/program-bin.mjs); Claude Code's launcher has its own, since it can import no bundle.
import { readFileSync } from "node:fs";
import path from "node:path";
import { askProgram, CANNOT_JUDGE_EXIT, programFailedLine } from "../core/program-bin.mjs";
import { hookHardLimitMs } from "./deadline";
import { recordHookFailure } from "./hook-runs";

/** Inside the program: the hook could not run, so the launcher that started it judges on Node. */
export const leaveToLauncher = (error: unknown): void => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = CANNOT_JUDGE_EXIT;
};

/** Whether the program answered the call in place of `script`, a host package's dist/workit-hook.js. */
export const programAnswers = (host: string, script: string, payload: string): boolean => {
  let version = "";
  let event = "";
  try {
    const root = path.resolve(path.dirname(script), "..");
    version = String(JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version);
    const call = JSON.parse(payload) as { hook_event_name?: string; hookEventName?: string };
    event = call.hook_event_name ?? call.hookEventName ?? "";
  } catch {
    // Without a version no program fits; a payload that is not JSON is judged like any other.
  }
  const limitMs = hookHardLimitMs(process.env, host, event);
  const asked = askProgram({ script, version, payload, limitMs });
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
