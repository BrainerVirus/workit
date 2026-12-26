// One version for all parts. A release publishes its packages one after the
// other over some minutes, the CLI last, and each part's own `latest` moves at
// its own moment: an upgrade in between that took every part's latest left
// plugins of one version beside the CLI of another. So the plan has one
// target, the newest version every part has on npm, and a part whose own
// update command would install a newer one (a host always takes `latest`)
// waits.
import { CLI_PACKAGE } from "../update-check";
import { type HostId } from "../admin/detect-hosts";
import { isPast, registryVersion, versionAtLeast, type CommandResult } from "./shared";

/** A part of an install that is upgraded: the CLI or one host's plugin. */
export type Part = HostId | "cli";

/**
 * When a version counts as fully published. A release's packages land within
 * some 11 minutes, its retries within the hour. A release publishes only the
 * packages that changed, so a plugin that still lacks an older version than
 * this never gets it: its own latest is its part of that release.
 */
const PUBLISH_WINDOW_MS = 60 * 60_000;

/** Result of probing a part's `dist.tarball` via HTTP HEAD. */
export type TarballStatus = "ok" | "missing" | "unknown";

export type ReleaseTarget = {
  /** The version every part goes to. */
  version: string;
  /** Each part's own `latest` on npm (a part npm did not answer for is absent). */
  latest: Partial<Record<Part, string>>;
  /** A newer version some part has and `missing` lack. */
  newer?: { version: string; missing: Part[]; age: Age; missingTarballs?: Part[] };
  /** The plugins that lack `version` while it may still reach them (the CLI is on it already). */
  lacking?: Part[];
};

/**
 * What npm's publish times say about a version: `arriving` within the publish
 * window, `settled` after it, `ahead` when they are later than this machine's
 * clock, `unknown` when the registry gives none (some mirrors).
 */
type Age = "arriving" | "settled" | "ahead" | "unknown";
/** A clock may be this far off before its difference to npm's is worth a word. */
const CLOCK_SLACK_MS = 5 * 60_000;

export const packageOf = (part: Part): string =>
  part === "cli" ? CLI_PACKAGE : `@workit-dev/${part}`;

/** `npm view` arguments for every version of a package and when each was published. */
export const releaseHistoryArgs = (part: Part): string[] => [
  "view",
  packageOf(part),
  "versions",
  "time",
  "--json",
];

type History = { versions: string[]; time: Record<string, string> };

const parseHistory = (result: CommandResult): History | null => {
  if (result.status !== 0) return null;
  try {
    const value = JSON.parse(result.stdout) as { versions?: unknown; time?: unknown } | null;
    if (!Array.isArray(value?.versions)) return null;
    return {
      versions: value.versions.filter(
        (version): version is string =>
          typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version),
      ),
      time: (value.time ?? {}) as Record<string, string>,
    };
  } catch {
    return null;
  }
};

const newestFirst = (versions: Iterable<string>): string[] =>
  [...new Set(versions)].toSorted((a, b) => (a === b ? 0 : versionAtLeast(a, b) ? -1 : 1));

/** Whether npm gives these parts more than one `latest`: only then are their histories read. */
export const latestsDiffer = (latest: ReleaseTarget["latest"]): boolean =>
  new Set(Object.values(latest)).size > 1;

/** Each part's `latest` on npm, for the parts npm answers for. */
export const readLatests = (
  parts: Iterable<Part>,
  run: (command: string, args: string[]) => CommandResult,
): ReleaseTarget["latest"] => {
  const latest: ReleaseTarget["latest"] = {};
  for (const part of parts) {
    const version = registryVersion(run, packageOf(part));
    if (version) latest[part] = version;
  }
  return latest;
};

/**
 * The newest version that all `parts` have on npm. The CLI must have it (a
 * plugin is never newer than the CLI); a plugin may lack one whose publish
 * window is over, whose age npm does not give, or once `@workit-dev/cli` itself
 * is published at that version with an HTTP-200 reachable tarball (since
 * `publish-changed-packages.ts` always publishes the CLI last, after every
 * changed host package is visible). A part whose `latest` tarball still returns
 * 404 counts as not published yet. `cli` is the version of the CLI that is
 * installed: once some part has that version on npm, the target is never below
 * it. Undefined when npm answered for no part.
 */
export const releaseTarget = (
  parts: Iterable<Part>,
  run: (command: string, args: string[]) => CommandResult,
  now: number,
  cli?: string,
  tarballs: Partial<Record<Part, TarballStatus>> = {},
): ReleaseTarget | undefined => {
  const latest = readLatests(parts, run);
  const known = Object.keys(latest) as Part[];
  const [newest, ...older] = newestFirst(Object.values(latest));
  if (!newest) return undefined;
  const missingTarball = (part: Part, version: string): boolean =>
    latest[part] === version && tarballs[part] === "missing";
  const anyMissingTarball = known.some((part) => missingTarball(part, latest[part]!));
  if (!older.length && !anyMissingTarball) return { version: newest, latest };
  const history = new Map(
    known.map((part) => [part, parseHistory(run("npm", releaseHistoryArgs(part)))]),
  );
  const has = (part: Part, version: string): boolean => {
    const own = latest[part]!;
    if (version === own) return tarballs[part] !== "missing";
    // Newer than its `latest`: not (or no longer) what an install resolves to.
    if (versionAtLeast(version, own)) return false;
    return history.get(part)?.versions.includes(version) ?? true;
  };
  // publish-changed-packages.ts publishes @workit-dev/cli LAST, after every
  // changed host package is visible on npm. Once @workit-dev/cli serves
  // `version` and its tarball responds HTTP 200 to HEAD, any host package
  // still at `< version` was unchanged in this release — no 1-hour holdback.
  const cliComplete = (version: string): boolean => latest.cli === version && tarballs.cli === "ok";
  const age = (version: string): Age => {
    if (known.some((part) => missingTarball(part, version))) return "arriving";
    const times = known.flatMap((part) => {
      const at = has(part, version) ? Date.parse(history.get(part)?.time[version] ?? "") : NaN;
      return Number.isNaN(at) ? [] : [at];
    });
    if (!times.length) return "unknown";
    const last = Math.max(...times);
    if (last - now > CLOCK_SLACK_MS) return "ahead";
    return now - last > PUBLISH_WINDOW_MS ? "settled" : "arriving";
  };
  const excused = (part: Part, version: string): boolean => {
    if (missingTarball(part, version)) return false;
    if (cliComplete(version)) return true;
    return ["settled", "unknown"].includes(age(version));
  };
  /** The parts that keep `version` from being the target. The installed CLI needs no npm for its own. */
  const lack = (version: string): Part[] =>
    known.filter((part) =>
      part === "cli"
        ? (version !== cli && !has(part, version)) || missingTarball(part, version)
        : !has(part, version) && !excused(part, version),
    );
  const candidates = newestFirst([
    ...Object.values(latest),
    ...known.flatMap((part) => history.get(part)?.versions ?? []),
  ]).filter((candidate) => versionAtLeast(newest, candidate));
  const common = candidates.find((candidate) => lack(candidate).length === 0) ?? older.at(-1);
  // Below the installed CLI there is no target, as soon as npm has that version for some part.
  const back =
    cli !== undefined && (common === undefined || isPast(cli, common)) && candidates.includes(cli);
  const version = back ? cli : (common ?? cli ?? newest);
  const newestLack = lack(newest);
  if (version === newest && !back && newestLack.length === 0) return { version, latest };
  const missingTarballs = newestLack.filter((part) => missingTarball(part, newest));
  const lacking = back || common === undefined ? lack(version) : undefined;
  return {
    version,
    latest,
    newer: {
      version: newest,
      missing: newestLack,
      age: age(newest),
      ...(missingTarballs.length ? { missingTarballs } : {}),
    },
    ...(lacking?.length ? { lacking } : {}),
  };
};

/** Whether this part's own update command would install a version past the target. */
export const pastTarget = (release: ReleaseTarget | undefined, part: Part): boolean => {
  const own = release?.latest[part];
  return own !== undefined && !versionAtLeast(release!.version, own);
};

/** "4.0.0 is still being published (not on npm yet: cli)", for a plan with a newer version. */
export const newerNote = ({
  version,
  missing,
  age,
  missingTarballs,
}: NonNullable<ReleaseTarget["newer"]>): string => {
  const parts = missing.join(", ");
  if (age === "arriving") {
    const tarballSet = new Set(missingTarballs);
    const unlisted = missing.filter((part) => !tarballSet.has(part));
    const tarballOnly = missing.filter((part) => tarballSet.has(part));
    if (tarballOnly.length && !unlisted.length)
      return `${version} is still being published (tarball not available yet: ${tarballOnly.join(", ")})`;
    if (tarballOnly.length && unlisted.length)
      return `${version} is still being published (not on npm yet: ${unlisted.join(", ")}; tarball not available yet: ${tarballOnly.join(", ")})`;
    return `${version} is still being published (not on npm yet: ${parts})`;
  }
  if (age === "ahead")
    return `${version} is not on npm for ${parts}, and npm's time for ${version} is ahead of this machine's clock, so its age is not known`;
  return `${version} is not on npm for ${parts}`;
};

/** What the person does about it. */
export const newerAdvice = ({ age }: NonNullable<ReleaseTarget["newer"]>): string =>
  ({
    arriving: "run this again in some minutes",
    ahead: "set the clock right, then run this again",
    unknown: "run this again later",
    settled: "it comes with the next version that all parts have",
  })[age];
