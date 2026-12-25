// Where the agent stands, for the recap (catch-up-agent.ts). Apart from it: a
// hook prints the recap, and git here comes with the fan-out and its task store.
import { gitRun } from "./fanout";
import { redactDeep } from "./forge/redact";
import { currentBranch, headSha } from "./git/rev";

export type Checkout = {
  branch: string | null;
  head: string | null;
  dirty: string[];
  dirtyCount: number;
};

/** Where the agent stands: the recap names it, the person's text never does. */
export const readCheckout = (cwd: string): Checkout => {
  const status = gitRun(cwd, ["status", "--porcelain=v1", "--untracked-files=normal"]);
  const dirty = status.stdout.split("\n").flatMap((line) => (line ? [line.slice(3)] : []));
  return redactDeep({
    branch: currentBranch(cwd),
    head: headSha(cwd),
    dirty: dirty.slice(0, 10),
    dirtyCount: dirty.length,
  });
};
