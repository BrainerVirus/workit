// The commands an upgrade or doctor prints to make `workit` the owned launcher
// (#1389). One rule: whatever is printed, run in its order, a new terminal still
// finds a working `workit` after every command. So the launcher takes its place
// and its folder comes onto PATH before anything is removed, and a removal that
// would leave a new terminal with nothing, or with a file of the person's own,
// is not printed.
import { posixLine, shellQuote } from "@workit-dev/core/src/core/person-command";
import { lstatSync } from "node:fs";
import path from "node:path";
import { isOwnedWrapper, pathInstalls, persistentPath, type FoundInstall } from "./discover";
import { profileLine, withPath } from "./login-path";
import { npmPackageHolds } from "./migrate";
import { realpathOr } from "./paths";
import { foundWithout } from "./verify";

/** Reinstalls the owned CLI from any shell, whatever Node or npm PATH holds. */
export const CLI_FIX = "npx -y @workit-dev/cli@latest upgrade --cli --hosts=none --yes";

export type Removal = { copy: FoundInstall; command: string; error?: string };

export type PathPlan = {
  /** What makes `workit` the launcher; null when nothing is left to do, or nothing helps. */
  fix: string | null;
  /** The removals that are safe once `fix` ran. */
  removals: Removal[];
  /** Why no copy may go yet, or null. */
  stay: string | null;
};

const PREFIX = /^in Git Bash: /u;
/** Several POSIX lines as one that stops at the first error. */
const joined = (lines: readonly string[], platform: NodeJS.Platform): string =>
  posixLine(lines.map((line) => line.replace(PREFIX, "")).join(" && "), platform);

/** Something at `file`, a link that leads nowhere included. */
const present = (file: string): boolean => {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
};

export const planPath = (context: {
  env: NodeJS.ProcessEnv;
  /** PATH in a new terminal; null when it could not be read. */
  loginDirs: readonly string[] | null;
  launchers: { launcher: string; linked: string };
  /** The launcher starts the installed version. */
  runs: boolean;
  /** The other installs still there, each with its removal. */
  left: readonly Removal[];
  backup: string;
  /** The `workit` that runs now where it is not the new one; undefined when all is well. */
  seen?: string | null;
  platform?: NodeJS.Platform;
}): PathPlan => {
  const { env, loginDirs, launchers, left, seen } = context;
  const platform = context.platform ?? process.platform;
  const { launcher, linked } = launchers;
  const folder = path.dirname(linked);
  const wrong = seen !== undefined;
  if (!context.runs)
    return {
      fix: wrong ? CLI_FIX : null,
      removals: [],
      stay: "the new command does not start",
    };
  const copies = left.map(({ copy }) => copy);
  const installs = loginDirs && pathInstalls(withPath(env, loginDirs, platform), platform);
  const after = (placed: boolean) =>
    installs && foundWithout(installs, copies, launchers, platform, placed);
  const leads =
    realpathOr(linked) === realpathOr(launcher) || isOwnedWrapper(linked, env, platform);
  const save = path.join(context.backup, "cli-copies", "launcher-place");
  // `mv -n`: pasted twice, it does not put the link over the saved file.
  const place =
    present(linked) && !leads
      ? `mkdir -p ${shellQuote(save)} && mv -n ${shellQuote(linked)} ${shellQuote(save)}/ && ln -s ${shellQuote(launcher)} ${shellQuote(linked)} && ls -l ${shellQuote(linked)}`
      : null;
  /** The removals of `some`, each after that of a wrapper that runs it. */
  const chain = (some: readonly Removal[]): Removal[] => {
    const wanted = new Set(some);
    return left.filter(
      (one) =>
        wanted.has(one) ||
        (one.copy.kind === "wrapper" &&
          some.some(({ copy }) => npmPackageHolds(copy, one.copy.runs))),
    );
  };
  const without = (some: readonly Removal[]) => {
    const taken = new Set(some);
    return left.filter((one) => !taken.has(one));
  };
  const same = (one: string, other: string) =>
    one === other || realpathOr(one) === realpathOr(other);
  const missing = loginDirs !== null && !loginDirs.some((dir) => same(dir, folder));

  const now = after(false);
  if (now?.launcher) {
    // Safe to remove: what is wrong is in this terminal, or a copy that stands first.
    const hit = wrong && seen ? left.filter(({ copy }) => same(copy.path, seen)) : [];
    const first = chain(hit);
    const here = posixLine(
      `export PATH=${shellQuote(folder)}:"$PATH" && command -v workit`,
      platform,
    );
    const fix = !wrong
      ? null
      : first.length
        ? joined(
            first.map(({ command }) => command),
            platform,
          )
        : seen === linked
          ? (place ?? CLI_FIX)
          : here;
    return { fix, removals: without(first), stay: null };
  }
  if (!now) {
    // Unknown: only what cannot take `workit` away from a new terminal.
    const here = `export PATH=${shellQuote(folder)}:"$PATH" && command -v workit`;
    const steps = seen === linked && place ? [place] : [...(place ? [place] : []), here];
    return {
      fix: wrong ? joined(steps, platform) : null,
      removals: [],
      stay: "the PATH of a new terminal could not be read",
    };
  }
  const stay = missing
    ? `${folder} is not on PATH in a new terminal`
    : `in a new terminal \`workit\` would start ${now.path ?? "nothing"}, not the new command`;
  if (!wrong) return { fix: null, removals: [], stay };
  if (!missing && place && after(true)?.launcher) {
    // The launcher's place first: without the copy that hides it, that file would run.
    const at = installs!.findIndex((one) => one.path === linked);
    const ahead = installs!.slice(0, Math.max(at, 0));
    const first = chain(
      left.filter(({ copy }) =>
        ahead.some((one) =>
          copy.packageDir && copy.kind !== "wrapper"
            ? npmPackageHolds(copy, one.path)
            : copy.path === one.path,
        ),
      ),
    );
    return {
      fix: joined([place, ...first.map(({ command }) => command)], platform),
      removals: without(first),
      stay,
    };
  }
  const line = profileLine(env, folder, platform);
  return { fix: place ? joined([place, line], platform) : line, removals: [], stay };
};

/** Whether this terminal's PATH holds the launcher's folder. */
export const holdsFolder = (env: NodeJS.ProcessEnv, folder: string): boolean =>
  persistentPath(env).some((dir) => realpathOr(dir) === realpathOr(folder));
