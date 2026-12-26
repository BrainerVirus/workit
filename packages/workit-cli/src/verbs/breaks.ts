// `workit breaks` (docs/specs/smart-breaks.md): whether a long session tidies up
// at a good moment. The moments themselves are the host's plugin's.
import { parseArgs } from "node:util";
import {
  BREAK_MODES,
  breakMode,
  isBreakMode,
  writeBreakMode,
  type BreakMode,
} from "@workit-dev/core/src/breaks";
import { workspaceNameOf } from "@workit-dev/core/src/core/workspace-setting";
import { emit, fail, ok, type Io } from "../output";

const USAGE = "workit breaks [--set ask|auto|off [--workspace]] [--json]";

const MEANS: Readonly<Record<BreakMode, string>> = {
  ask: "one line at a good moment, and you type /compact",
  auto: "a long session compacts itself at a good moment",
  off: "no line and no compaction by Workit",
};

export async function run(argv: string[], io: Io): Promise<number> {
  const invalid = (error: string) => emit(io, fail("invalid_input", error, { unblock: USAGE }));
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        set: { type: "string" },
        workspace: { type: "boolean" },
        json: { type: "boolean" },
      },
      allowPositionals: false,
    }));
  } catch (error) {
    return invalid((error as Error).message);
  }
  const { set, workspace: here = false } = values;
  if (set === undefined && here) return invalid("--workspace goes with --set");
  if (set !== undefined && !isBreakMode(set))
    return invalid(`--set takes ${BREAK_MODES.join(", ")}, not "${set}"`);
  const workspace = workspaceNameOf(io.cwd);
  if (here && !workspace)
    return emit(io, fail("not_found", "this folder is in no workspace of workspaces.json"));
  if (set !== undefined)
    try {
      writeBreakMode(set, here ? workspace : null);
    } catch (error) {
      return emit(io, fail("unavailable", (error as Error).message));
    }
  // What counts here: a workspace may have its own.
  const mode = breakMode(io.cwd);
  const own = set !== undefined && mode !== set;
  return emit(io, ok({ breaks: mode, workspace }), () =>
    own
      ? `breaks: ${set} everywhere else; the workspace ${workspace} has its own: ${mode} (change it with --workspace)`
      : `breaks: ${mode}${here ? ` in ${workspace}` : ""}: ${MEANS[mode]} (OpenCode)`,
  );
}
