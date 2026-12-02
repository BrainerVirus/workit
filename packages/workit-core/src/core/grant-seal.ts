// The read side of the authority seal (#819). A hook predicts writes from the
// command text, so a program that computes the path at run time can still
// rewrite workspaces.json. The seal is checked when authority is read, however
// the file was written: `<account config dir>/workspaces.json.seal` holds the
// digest of the authority fields of every entry, and the last sealed values
// themselves. The user's terminal writes it (`workit workspace seal`); a
// writer reseals only where autonomy.ts sealAfterWrite allows. A missing seal
// counts as the D4 defaults sealed.
// Version 2 (#1030) also seals the release-notes gate (releaseNotes and each
// release track's releaseNotes). A version-1 seal still checks the version-1
// fields only, so a config sealed before keeps its grants with no user action;
// the user's next seal or terminal write seals at version 2.
// Threat model (D18): a writer who also forges the seal passes it; the
// storage is one file so a principal outside the agent's OS user (#815) can
// own it later.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { testRunWriteRefusal } from "./account-home";
import { writeFileAtomic } from "./safe-write";
import {
  readWorkspacesResult,
  validateWorkspacesDocument,
  type WorkspaceConfig,
} from "./workspaces";

export const SEAL_FILE = "workspaces.json.seal";
export const SEAL_VERSION = 2;
/** The seal versions this reader checks: 1 (before the release-notes gate) and 2. */
export type SealVersion = 1 | 2;
const isSealVersion = (value: unknown): value is SealVersion => value === 1 || value === 2;
/** The terminal command that accepts the current authority fields. */
export const SEAL_COMMAND = "workit workspace seal";

type Seal = {
  version: SealVersion;
  sha256: string;
  projection: unknown[];
  sealedAt: string;
};

const pick = (value: unknown, keys: readonly string[]): Record<string, unknown> | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out = Object.fromEntries(
    keys.flatMap((key) => {
      const item = (value as Record<string, unknown>)[key];
      return item === undefined ? [] : [[key, item]];
    }),
  );
  return Object.keys(out).length > 0 ? out : undefined;
};

const ENTRY_KEYS = [
  "name",
  "glob",
  "remotes",
  "externalRepos",
  "additiveRiskPaths",
  "vcs",
  "autonomy",
  "autoApprove",
  "defaultEndpoint",
  "verification",
  "youtrack",
] as const;

/** The release-notes gate (#1030), sealed from version 2 on. */
const RELEASE_KEYS = ["releaseNotes", "releaseTracks"] as const;
const keysOf = (version: SealVersion): readonly string[] =>
  version >= 2 ? [...ENTRY_KEYS, ...RELEASE_KEYS] : ENTRY_KEYS;

/**
 * Every release track by name with its releaseNotes alone (`{}` when it sets
 * none): which entry's tracks apply decides a track's mode, so a track without
 * releaseNotes counts too. Undefined when the entry has no tracks.
 */
const trackNotes = (tracks: unknown): Record<string, Record<string, unknown>> | undefined => {
  if (!tracks || typeof tracks !== "object" || Array.isArray(tracks)) return undefined;
  const out = Object.fromEntries(
    Object.entries(tracks as Record<string, unknown>).map(([name, track]) => [
      name,
      pick(track, ["releaseNotes"]) ?? {},
    ]),
  );
  return Object.keys(out).length > 0 ? out : undefined;
};

/**
 * The forge identity of an entry (provider, account, tokenFile, host): a
 * sealed grant rides on it, so it is authority too.
 */
export const IDENTITY_KEYS = ["provider", "account", "tokenFile", "host"] as const;

/**
 * The authority fields of every entry, in entry order: name, glob, remotes, externalRepos, additiveRiskPaths,
 * the forge identity (vcs.provider, account, tokenFile, host), autonomy, legacy autoApprove, defaultEndpoint,
 * verification, youtrack.writes and youtrack.autoHosts; from version 2, releaseNotes and every
 * release track's releaseNotes. Roles, branch policy, checks and the rest stay outside, so changing
 * them keeps the seal valid.
 */
export const sealProjection = (
  entries: readonly unknown[],
  version: SealVersion = SEAL_VERSION,
): Record<string, unknown>[] =>
  entries.map((entry) => {
    const keys = keysOf(version);
    const all = pick(entry, keys) ?? {};
    return pick(
      {
        ...all,
        vcs: pick(all.vcs, IDENTITY_KEYS),
        // A key absent from an entry stays absent here, so a seal taken before
        // autoHosts existed hashes as it did.
        youtrack: pick(all.youtrack, ["writes", "autoHosts"]),
        ...(version >= 2 ? { releaseTracks: trackNotes(all.releaseTracks) } : {}),
      },
      keys,
    )!;
  });

/** JSON with every object's keys sorted, so equal values hash equally. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : item,
  );

/** One comparable string for an entry's forge identity (IDENTITY_KEYS of its vcs). */
export const identityOf = (vcs: unknown): string => canonical(pick(vcs, IDENTITY_KEYS) ?? {});

export const sealDigest = (projection: readonly unknown[]): string =>
  createHash("sha256").update(canonical(projection)).digest("hex");

/**
 * The seal file's content for `entries` (the terminal writer stores it);
 * `version` 1 only where a writer keeps a version-1 seal (autonomy.ts sealAfterWrite).
 */
export const sealDocument = (
  entries: readonly unknown[],
  sealedAt: Date,
  version: SealVersion = SEAL_VERSION,
): Seal => {
  const projection = sealProjection(entries, version);
  return {
    version,
    sha256: sealDigest(projection),
    projection,
    sealedAt: sealedAt.toISOString(),
  };
};

/**
 * `none`: no seal file, nothing changes. `valid`: the authority fields match.
 * `broken`: they do not, or the seal cannot be read; `sealed` holds the last
 * sealed entries when the seal itself is intact, null otherwise. `version`:
 * the seal's, when it can be read; a version-1 seal holds no releaseNotes.
 */
export type SealCheck =
  | { state: "none" }
  | { state: "valid"; version: SealVersion }
  | {
      state: "broken";
      reason: string;
      sealed: WorkspaceConfig[] | null;
      version?: SealVersion;
    };

const broken = (
  reason: string,
  sealed: WorkspaceConfig[] | null = null,
  version?: SealVersion,
): SealCheck => ({
  state: "broken",
  reason,
  sealed,
  ...(version ? { version } : {}),
});

/**
 * The sealed entries of a projection: validated as entries with their
 * releaseTracks set aside (a projected track holds only releaseNotes, which
 * the track schema does not accept alone), then given them back.
 */
const sealedEntries = (projection: unknown[], file: string): WorkspaceConfig[] | null => {
  const tracks = projection.map(
    (entry) => (entry as { releaseTracks?: unknown } | null)?.releaseTracks,
  );
  const validated = validateWorkspacesDocument(
    {
      workspaces: projection.map((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
        const { releaseTracks: _tracks, ...rest } = entry as Record<string, unknown>;
        return rest;
      }),
    },
    file,
  );
  if (validated.status !== "valid" || validated.entries.length !== projection.length) return null;
  return validated.entries.map((entry, at) =>
    tracks[at] === undefined ? entry : ({ ...entry, releaseTracks: tracks[at] } as WorkspaceConfig),
  );
};

/** Compare `<dir>/workspaces.json` with `<dir>/workspaces.json.seal`. */
export function checkSeal(dir: string): SealCheck {
  const file = path.join(dir, SEAL_FILE);
  let seal: Partial<Seal>;
  try {
    seal = JSON.parse(readFileSync(file, "utf8")) as Partial<Seal>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "none" };
    return broken(`${SEAL_FILE} cannot be read`);
  }
  if (
    !isSealVersion(seal?.version) ||
    !Array.isArray(seal.projection) ||
    seal.sha256 !== sealDigest(seal.projection)
  )
    return broken(`${SEAL_FILE} is malformed`);
  const version = seal.version;
  const sealed = sealedEntries(seal.projection, file);
  if (!sealed) return broken(`${SEAL_FILE} is malformed`, null, version);
  const current = readWorkspacesResult(dir);
  const ok = current.status === "valid" || current.status === "missing";
  // Each version checks its own fields: a version-1 seal never sees releaseNotes.
  return ok && sealDigest(sealProjection(current.entries, version)) === seal.sha256
    ? { state: "valid", version }
    : broken("workspaces.json changed since it was sealed", sealed, version);
}

/** The projection the seal holds, or null when there is no readable, intact seal. */
export function sealedProjection(dir: string): Record<string, unknown>[] | null {
  try {
    const seal = JSON.parse(readFileSync(path.join(dir, SEAL_FILE), "utf8")) as Partial<Seal>;
    return isSealVersion(seal?.version) &&
      Array.isArray(seal.projection) &&
      seal.sha256 === sealDigest(seal.projection)
      ? (seal.projection as Record<string, unknown>[])
      : null;
  } catch {
    return null;
  }
}

/**
 * Seal the authority fields of `<dir>/workspaces.json` as it is now (the
 * user's terminal, or a writer whose change only lowers the sealed values).
 */
export function writeSeal(
  dir: string,
  entries: readonly unknown[],
  now = new Date(),
  /** The OS account's home (test seam; default the account record's). */
  home?: string | null,
  version: SealVersion = SEAL_VERSION,
): string {
  const file = path.join(dir, SEAL_FILE);
  const refusal = testRunWriteRefusal(file, home);
  if (refusal) throw new Error(refusal);
  writeFileAtomic(file, `${JSON.stringify(sealDocument(entries, now, version), null, 2)}\n`);
  return file;
}

const show = (value: unknown): string => (value === undefined ? "(unset)" : canonical(value));

/**
 * What sealing would accept, one line per change: every authority field of
 * every entry when nothing is sealed yet, else what was added, removed or
 * changed since the seal (entry order counts: the first match wins a tie).
 * From a version-1 seal (`version`), the fields only version 2 seals that
 * an entry sets read as newly sealed.
 */
export function sealDiffLines(
  sealed: readonly Record<string, unknown>[] | null,
  current: readonly unknown[],
  version: SealVersion = SEAL_VERSION,
): string[] {
  const now = sealProjection(current);
  const label = (entry: Record<string, unknown>, at: number) =>
    typeof entry.name === "string" ? entry.name : `#${at + 1}`;
  const fields = (entry: Record<string, unknown>) =>
    keysOf(SEAL_VERSION)
      .filter((key) => key !== "name" && entry[key] !== undefined)
      .map((key) => `${key}=${show(entry[key])}`);
  const compared = keysOf(version);
  const added = keysOf(SEAL_VERSION).filter((key) => !compared.includes(key));
  if (sealed === null)
    return now.length
      ? now.map((entry, at) => `+ ${label(entry, at)}: ${fields(entry).join(", ")}`)
      : ["(no workspace entries: nothing above the defaults)"];
  const lines: string[] = [];
  const byName = (list: readonly Record<string, unknown>[]) =>
    new Map(list.map((entry, at) => [label(entry, at), entry]));
  const before = byName(sealed);
  const after = byName(now);
  for (const [name, entry] of after) {
    const old = before.get(name);
    if (!old) {
      lines.push(`+ ${name}: ${fields(entry).join(", ")}`);
      continue;
    }
    for (const key of compared)
      if (key !== "name" && show(old[key]) !== show(entry[key]))
        lines.push(`~ ${name}.${key}: ${show(old[key])} -> ${show(entry[key])}`);
    for (const key of added)
      if (entry[key] !== undefined)
        lines.push(`+ ${name}.${key}: ${show(entry[key])} (not sealed before)`);
  }
  for (const name of before.keys()) if (!after.has(name)) lines.push(`- ${name}`);
  const order = (list: Map<string, unknown>) => [...list.keys()].join("\0");
  if (lines.length === 0 && order(before) !== order(after)) lines.push("~ entry order changed");
  return lines;
}
