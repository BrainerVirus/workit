// `workit upgrade`. A person's upgrade at their terminal ends with the
// one-time seal offer when workspaces.json was never sealed (#819). The
// upgrade that installs a new CLI hands off to it: the older CLI re-executes
// the new one with --yes and WORKIT_UPGRADE_CONTINUE, so that half offers at
// the user's terminal whatever --yes says (it is the user's own run). Every
// path comes from io.env, so an in-process call with a temp HOME never
// reaches the real home (#859).
import pkg from "../../package.json" with { type: "json" };
import { type Io } from "../output";
import { createProgress } from "../progress";
import { runUpgradeCommand } from "../upgrade";
import { type UpgradeDeps } from "../upgrade/shared";
import { offerFirstSeal } from "../upgrade/seal-offer";
import { cliVersionOnDisk } from "../update-settings";
import { type GrantDeps } from "./grant";

/** Read-only or settings runs: no offer. */
const READ_ONLY = new Set(["--check", "--preview", "--json", "--apply"]);

/** Test seams: the upgrade itself (given io.env), the terminal, the CLI version now on disk. */
export type UpgradeVerbDeps = {
  upgrade?: (argv: string[], deps: UpgradeDeps) => Promise<number>;
  terminal?: GrantDeps;
  versionOnDisk?: () => string | undefined;
};

/** Whether this run ends with the first-seal offer (offerFirstSeal still needs a terminal). */
export const sealOfferDue = (
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  versionOnDisk: () => string | undefined = cliVersionOnDisk,
): boolean => {
  if (argv.some((arg) => READ_ONLY.has(arg) || arg.startsWith("--set-updates"))) return false;
  // The new CLI finishing the user's upgrade: it offers, --yes or not.
  if (env.WORKIT_UPGRADE_CONTINUE !== undefined) return true;
  if (argv.includes("--yes")) return false;
  // A newer CLI this run handed off to has made the offer already.
  const onDisk = versionOnDisk();
  return onDisk === undefined || onDisk === pkg.version;
};

/**
 * Where the upgrade prints: a real terminal keeps its spinner, screens and
 * color (the upgrade's own process.stdout/stderr defaults); a caller that
 * replaced io.stdout or io.stderr gets the report and the steps there.
 */
const upgradeOutput = (argv: readonly string[], io: Io): Pick<UpgradeDeps, "out" | "progress"> => ({
  ...(io.terminals?.stdout ? {} : { out: { write: (text: string) => io.stdout(text) } }),
  ...(io.terminals?.stderr
    ? {}
    : {
        progress: createProgress({
          stream: { write: (text: string) => io.stderr(text) },
          env: io.env,
          json: io.json || argv.includes("--json") || argv.includes("--apply"),
        }),
      }),
});

/**
 * `--wait` for a version that is still being published. It says so on stderr,
 * so a `--json` report stays one document. The read-only and settings forms
 * keep the flag and refuse it as they refuse any other.
 */
function waitOption(
  argv: string[],
  notice: (text: string) => void,
): { argv: string[]; wait?: UpgradeDeps["wait"] } {
  return !argv.includes("--wait") ||
    argv.some((arg) => arg === "--check" || arg.startsWith("--set-updates"))
    ? { argv }
    : { argv: argv.filter((arg) => arg !== "--wait"), wait: { notice } };
}

export const run = async (argv: string[], io?: Io, deps: UpgradeVerbDeps = {}): Promise<number> => {
  const env = io?.env ?? process.env;
  const { argv: rest, wait } = waitOption(argv, (text) =>
    io ? io.stderr(text) : void process.stderr.write(text),
  );
  const code = await (deps.upgrade ?? runUpgradeCommand)(rest, {
    env,
    ...(wait ? { wait } : {}),
    ...(io ? upgradeOutput(argv, io) : {}),
  });
  if (io && code === 0 && sealOfferDue(argv, io.env, deps.versionOnDisk))
    await offerFirstSeal(io, deps.terminal);
  return code;
};
