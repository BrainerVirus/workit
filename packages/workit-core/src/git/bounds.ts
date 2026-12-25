// How long one git subprocess may take, and what a person reads when it took longer.

/**
 * Default bounds (ms) for git subprocesses; every network helper takes an
 * override. A local call takes milliseconds, so `local` only ends one that
 * hangs: a computer busy with other work must never reach it (#1406).
 */
export const GIT_TIMEOUTS = { local: 60_000, worktree: 120_000, network: 15_000 } as const;

/** What git said, or that its bound of `timeoutMs` stopped it: a slow run is no fault of the repository. */
export const gitStderr = (
  run: { error?: Error; stderr: string | null },
  args: readonly string[],
  timeoutMs: number,
): string => {
  if (!run.error) return run.stderr ?? "";
  if (!("code" in run.error) || run.error.code !== "ETIMEDOUT") return run.error.message;
  const words = args.filter((arg) => /^[a-z][a-z-]*$/u.test(arg)).slice(0, 2);
  return `git ${words.join(" ")} did not finish in ${timeoutMs / 1000} s and was stopped: the computer is busy or the disk is slow; run the command again`;
};
