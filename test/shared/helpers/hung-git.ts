// A git that never answers, on a counted clock: each call takes its whole
// limit and is stopped there. No real time passes.
import { gitSeam } from "@/packages/workit-core/src/git/run";

const real = { ...gitSeam };

export type HungGit = {
  /** The arguments of every call that was started. */
  calls: string[][];
  /** Counted ms spent in git. */
  spent: () => number;
};

/** `answers`: calls that real git still answers, at once; `printed`: what the others print before they hang. */
export const hangGit = (
  answers: (args: string[]) => boolean = () => false,
  printed = "",
): HungGit => {
  let now = 0;
  const calls: string[][] = [];
  gitSeam.now = () => now;
  gitSeam.spawn = ((command: string, args: string[], options: { timeout: number }) => {
    calls.push(args);
    if (answers(args)) return real.spawn(command, args, options);
    now += options.timeout;
    return {
      status: null,
      signal: "SIGKILL",
      stdout: "",
      stderr: printed,
      error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }),
    };
  }) as never;
  return { calls, spent: () => now };
};

export const restoreGit = (): void => void Object.assign(gitSeam, real);
