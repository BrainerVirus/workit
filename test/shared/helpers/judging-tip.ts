import { spawnSync } from "node:child_process";

const PASSES = new Set(["verified", "tests-verified", "type-check-only"]);

/**
 * `argv` as a judge that read the tip sends it: a passing `ledger verdict`
 * that names no commit gets `--head` with the id of its --branch (or of HEAD)
 * in `cwd`. Any other call, --self included, is returned as it is.
 */
export const judgingTip = (cwd: string | undefined, argv: readonly string[]): string[] => {
  const at = argv.indexOf("verdict");
  const named = argv.some((arg) => arg === "--self" || /^--(?:head|sha)(?:=|$)/u.test(arg));
  if (at < 0 || !argv.includes("ledger") || named || !PASSES.has(argv[at + 1] ?? ""))
    return [...argv];
  const flag = argv.indexOf("--branch");
  const branch = flag < 0 ? null : argv[flag + 1];
  for (const ref of branch ? [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`] : ["HEAD"]) {
    const read = spawnSync("git", ["rev-parse", "--verify", "-q", `${ref}^{commit}`], {
      cwd,
      encoding: "utf8",
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (read.status === 0)
      return [...argv.slice(0, at + 2), "--head", read.stdout.trim(), ...argv.slice(at + 2)];
  }
  return [...argv];
};
