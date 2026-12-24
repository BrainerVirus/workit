// One version for all parts. A release publishes its packages one after the
// other over some minutes, the CLI last, and each part's own `latest` moves at
// its own moment: an upgrade in between that took every part's latest left
// plugins of one version beside the CLI of another. So the plan has one
// target, the newest version every part has on npm, and a part whose own
// update command would install a newer one (a host always takes `latest`)
// waits.
import { CLI_PACKAGE } from "../update-check";
import { type HostId } from "../admin/detect-hosts";
import { registryVersion, versionAtLeast, type CommandResult } from "./shared";

/** A part of an install that is upgraded: the CLI or one host's plugin. */
export type Part = HostId | "cli";

/**
 * When a version counts as fully published. A release's packages land within
 * some 11 minutes, its retries within the hour. A release publishes only the
 * packages that changed, so a plugin that still lacks an older version than
 * this never gets it: its own latest is its part of that release.
 */
const PUBLISH_WINDOW_MS = 60 * 60_000;

export type ReleaseTarget = {
  /** The version every part goes to. */
  version: string;
  /** Each part's own `latest` on npm (a part npm did not answer for is absent). */
  latest: Partial<Record<Part, string>>;
  /** A newer version some part has and `missing` lack. */
  newer?: { version: string; missing: Part[]; publishing: boolean };
};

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
 * window is over. Undefined when npm answered for none of them.
 */
export const releaseTarget = (
  parts: Iterable<Part>,
  run: (command: string, args: string[]) => CommandResult,
  now: number,
): ReleaseTarget | undefined => {
  const latest = readLatests(parts, run);
  const known = Object.keys(latest) as Part[];
  const [newest, ...older] = newestFirst(Object.values(latest));
  if (!newest) return undefined;
  if (!older.length) return { version: newest, latest };
  const history = new Map(
    known.map((part) => [part, parseHistory(run("npm", releaseHistoryArgs(part)))]),
  );
  const has = (part: Part, version: string): boolean => {
    const own = latest[part]!;
    if (version === own) return true;
    // Newer than its `latest`: not (or no longer) what an install resolves to.
    if (versionAtLeast(version, own)) return false;
    return history.get(part)?.versions.includes(version) ?? true;
  };
  const published = (version: string): boolean => {
    const times = known.flatMap((part) => {
      const at = has(part, version) ? Date.parse(history.get(part)?.time[version] ?? "") : NaN;
      return Number.isNaN(at) ? [] : [at];
    });
    return times.length > 0 && now - Math.max(...times) > PUBLISH_WINDOW_MS;
  };
  const complete = (version: string): boolean =>
    known.every((part) => has(part, version) || (part !== "cli" && published(version)));
  const version =
    newestFirst([
      ...Object.values(latest),
      ...known.flatMap((part) => history.get(part)?.versions ?? []),
    ]).find((candidate) => versionAtLeast(newest, candidate) && complete(candidate)) ??
    older.at(-1)!;
  if (version === newest) return { version, latest };
  return {
    version,
    latest,
    newer: {
      version: newest,
      missing: known.filter((part) => !has(part, newest)),
      publishing: !published(newest),
    },
  };
};

/** Whether this part's own update command would install a version past the target. */
export const pastTarget = (release: ReleaseTarget | undefined, part: Part): boolean => {
  const own = release?.latest[part];
  return own !== undefined && !versionAtLeast(release!.version, own);
};

/** "4.0.0 is still being published (not on npm yet: cli)", for a plan with a newer version. */
export const newerNote = (newer: NonNullable<ReleaseTarget["newer"]>): string =>
  newer.publishing
    ? `${newer.version} is still being published (not on npm yet: ${newer.missing.join(", ")})`
    : `${newer.version} is not on npm for ${newer.missing.join(", ")}`;

/** What the person does about it. */
export const newerAdvice = (newer: NonNullable<ReleaseTarget["newer"]>): string =>
  newer.publishing
    ? "run this again in some minutes"
    : "it comes with the next version that all parts have";
