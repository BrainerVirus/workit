// The read side of the authority seal (#819). A hook predicts writes from the
// command text, so a program that computes the path at run time can still
// rewrite workspaces.json. The seal is checked when authority is read, however
// the file was written: `<account config dir>/workspaces.json.seal` holds the
// digest of the authority fields of every entry, and the last sealed values
// themselves. The user's terminal writes it (`workit workspace seal`); a
// writer reseals only where autonomy.ts sealAfterWrite allows. A missing seal
// counts as the D4 defaults sealed.
// Version 2 (#1030) also seals the release-notes gate: releaseNotes, each
// release track's releaseNotes, and what maps tags and branches to lines
// (tag prefixes, track namespaces and branches, package namespaces). A version-1 seal still checks the version-1
// fields only, so a config sealed before keeps its grants with no user action;
// the user's next seal or terminal write seals at version 2.
// Threat model (D18): a writer who also forges the seal passes it; the
// storage is one file so a principal outside the agent's OS user (#815) can
// own it later.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { grantsHome, testRunWriteRefusal } from "./account-home";
import { resolveConfigDir } from "./config";
import { evalWorld } from "./eval-world";
import { writeFileAtomic } from "./safe-write";
import { configDir as workitConfigDir } from "./workit-paths.mjs";
import {
  readWorkspacesResult,
  releaseLineMapping,
  resolveWorkspaceFrom,
  validateWorkspacesDocument,
  type UnreportedChecksMode,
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
  "unreportedChecks",
] as const;

/**
 * The release-notes gate (#1030), sealed from version 2 on: releaseNotes and
 * what maps release tags and branches to lines (releaseLineMapping), so a
 * review line cannot be lowered by remapping its tags either.
 */
const RELEASE_KEYS = [
  "releaseNotes",
  "releaseTagPrefix",
  "branchPolicy",
  "profiles",
  "defaultProfile",
  "releaseTracks",
  "releasePackages",
] as const;
const keysOf = (version: SealVersion): readonly string[] =>
  version >= 2 ? [...ENTRY_KEYS, ...RELEASE_KEYS] : ENTRY_KEYS;
/** Every field of an entry that a seal holds today. */
export const SEALED_KEYS = keysOf(SEAL_VERSION);
/** What of `youtrack` is authority. */
export const YOUTRACK_KEYS = ["writes", "autoHosts"] as const;

/**
 * The forge identity of an entry (provider, account, tokenFile, host): a
 * sealed grant rides on it, so it is authority too.
 */
export const IDENTITY_KEYS = ["provider", "account", "tokenFile", "host"] as const;

/**
 * The authority fields of every entry, in entry order: name, glob, remotes, externalRepos, additiveRiskPaths,
 * the forge identity (vcs.provider, account, tokenFile, host), autonomy, legacy autoApprove, defaultEndpoint,
 * verification, youtrack.writes and youtrack.autoHosts; from version 2, releaseNotes and what
 * maps release tags and branches to lines (releaseLineMapping: tag prefixes and defaultProfile, each release
 * track's releaseNotes, tag namespace and branches, each release package's namespace). Roles, branch policy, checks and the rest stay outside, so changing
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
        youtrack: pick(all.youtrack, YOUTRACK_KEYS),
        ...(version >= 2 ? releaseLineMapping(entry, true) : {}),
      },
      keys,
    )!;
  });

/** JSON with every object's keys sorted, so equal values hash equally. */
export const canonical = (value: unknown): string =>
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
 * Projected keys the entry schema does not accept as projected (a partial
 * track or policy, a defaultProfile naming a partial profile).
 */
const PARTIAL_KEYS = ["releaseTracks", "branchPolicy", "profiles", "defaultProfile"] as const;

/**
 * The sealed entries of a projection: validated as entries with their
 * PARTIAL_KEYS set aside, then given them back.
 */
const sealedEntries = (projection: unknown[], file: string): WorkspaceConfig[] | null => {
  const partial = projection.map((entry) => pick(entry, PARTIAL_KEYS));
  const validated = validateWorkspacesDocument(
    {
      workspaces: projection.map((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
        const rest = { ...(entry as Record<string, unknown>) };
        for (const key of PARTIAL_KEYS) delete rest[key];
        return rest;
      }),
    },
    file,
  );
  if (validated.status !== "valid" || validated.entries.length !== projection.length) return null;
  return validated.entries.map((entry, at) =>
    partial[at] === undefined ? entry : { ...entry, ...partial[at] },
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

/** One thing that sealing would accept. `fresh`: a field the older seal never held. */
export type SealChange =
  | { what: "added"; name: string; fields: Record<string, unknown> }
  | {
      what: "changed";
      name: string;
      key: string;
      from: unknown;
      to: unknown;
      fresh?: true;
      /** The entry has the old `autoApprove`: a grant that `autonomy` leaves out is not the default. */
      legacy?: true;
    }
  | { what: "removed"; name: string }
  | { what: "order" };

/**
 * What sealing would accept: every authority field of
 * every entry when nothing is sealed yet, else what was added, removed or
 * changed since the seal (entry order counts: the first match wins a tie).
 * From a version-1 seal (`version`), the fields only version 2 seals that
 * an entry sets read as newly sealed.
 */
export function sealChanges(
  sealed: readonly Record<string, unknown>[] | null,
  current: readonly unknown[],
  version: SealVersion = SEAL_VERSION,
): SealChange[] {
  const byName = (list: readonly Record<string, unknown>[]) =>
    new Map(
      list.map((entry, at) => [typeof entry.name === "string" ? entry.name : `#${at + 1}`, entry]),
    );
  const added = (name: string, entry: Record<string, unknown>): SealChange => ({
    what: "added",
    name,
    fields: Object.fromEntries(
      keysOf(SEAL_VERSION)
        .filter((key) => key !== "name" && entry[key] !== undefined)
        .map((key) => [key, entry[key]]),
    ),
  });
  const now = sealProjection(current);
  if (sealed === null)
    return now.map((entry, at) =>
      added(typeof entry.name === "string" ? entry.name : `#${at + 1}`, entry),
    );
  const after = byName(now);
  const before = byName(sealed);
  const compared = keysOf(version);
  const changes: SealChange[] = [];
  for (const [name, entry] of after) {
    const old = before.get(name);
    if (!old) {
      changes.push(added(name, entry));
      continue;
    }
    for (const key of compared)
      if (key !== "name" && show(old[key]) !== show(entry[key]))
        changes.push({
          what: "changed",
          name,
          key,
          from: old[key],
          to: entry[key],
          ...((old.autoApprove ?? entry.autoApprove) ? { legacy: true as const } : {}),
        });
    for (const key of keysOf(SEAL_VERSION))
      if (!compared.includes(key) && entry[key] !== undefined)
        changes.push({
          what: "changed",
          name,
          key,
          from: undefined,
          to: entry[key],
          fresh: true,
        });
  }
  for (const name of before.keys()) if (!after.has(name)) changes.push({ what: "removed", name });
  // The first match wins a tie, so the order of those that stay counts beside any other change.
  const order = (list: Map<string, unknown>, other: Map<string, unknown>) =>
    JSON.stringify([...list.keys()].filter((name) => other.has(name)));
  if (order(before, after) !== order(after, before)) changes.push({ what: "order" });
  return changes;
}

/**
 * All that a person's yes to this write accepts: each authority field that it
 * changes in the file, and where the seal is an older one (`version`) also the
 * fields that it did not hold yet, which the new seal takes as they are.
 */
export function writeChanges(
  before: readonly unknown[],
  after: readonly unknown[],
  version: SealVersion = SEAL_VERSION,
): SealChange[] {
  const old = sealProjection(before);
  const changes = sealChanges(old, after);
  const listed = new Set(
    changes.map((change) => (change.what === "changed" ? `${change.name}\0${change.key}` : "")),
  );
  return [
    ...changes,
    ...sealChanges(old, after, version).filter(
      (change) =>
        change.what === "changed" && change.fresh && !listed.has(`${change.name}\0${change.key}`),
    ),
  ];
}

/** `sealChanges`, one line per change. */
export function sealDiffLines(
  sealed: readonly Record<string, unknown>[] | null,
  current: readonly unknown[],
  version: SealVersion = SEAL_VERSION,
): string[] {
  const changes = sealChanges(sealed, current, version);
  if (sealed === null && changes.length === 0)
    return ["(no workspace entries: nothing above the defaults)"];
  return changes.map((change) => {
    switch (change.what) {
      case "added":
        return `+ ${change.name}: ${Object.entries(change.fields)
          .map(([key, value]) => `${key}=${show(value)}`)
          .join(", ")}`;
      case "removed":
        return `- ${change.name}`;
      case "order":
        return "~ entry order changed";
      default:
        return change.fresh
          ? `+ ${change.name}.${change.key}: ${show(change.to)} (not sealed before)`
          : `~ ${change.name}.${change.key}: ${show(change.from)} -> ${show(change.to)}`;
    }
  });
}

/**
 * `unreportedChecks` for `cwd` (#1038): `allow` only from the account's own
 * workspaces.json under a valid seal (never a redirected config dir or a
 * bench world), and with WORKIT_WORKSPACE_NAME only when the named entry
 * allows it too, as youtrack.writes is read. Anything else, a value this
 * version does not know included, reads `ask`.
 */
export const unreportedChecksMode = (cwd: string): UnreportedChecksMode => {
  try {
    const home = grantsHome.resolve();
    if (home === null || evalWorld(cwd)) return "ask";
    // The account's own config dir (autonomy.ts accountHomeDir); a redirect is never authority.
    const dir = workitConfigDir({ HOME: home });
    if (path.resolve(resolveConfigDir()) !== path.resolve(dir)) return "ask";
    if (checkSeal(dir).state !== "valid") return "ask";
    const name = process.env.WORKIT_WORKSPACE_NAME?.trim() || undefined;
    const folder = resolveWorkspaceFrom(cwd, dir);
    const named = name ? resolveWorkspaceFrom(cwd, dir, name) : folder;
    const allows = (entry: WorkspaceConfig | null) => entry?.unreportedChecks === "allow";
    return allows(folder) && allows(named) ? "allow" : "ask";
  } catch {
    return "ask";
  }
};
