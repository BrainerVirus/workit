// `workit workspace` (#444): add or adjust workspaces.json entries without the
// wizard, keeping every hand-set field of the entries it does not touch.
//
//   workit workspace list
//   workit workspace add <name> --glob <g> [--from <parent>]
//   workit workspace set <name> <key>=<value>…
//   workit workspace set --global <key>=<value>…   (top-level keys such as models)
//   workit workspace rm <name>…
//
// list, add and set never raise authority, so an agent shell may run them. Grants,
// defaultEndpoint and verification stay with `workit grant set` at the user's
// own terminal (verbs/grant.ts):
// - `add` never copies them; `--from` copies vcs, issues, branchPolicy,
//   commitPolicy, trailers, youtrack and models only. A new entry starts at
//   the strictest level of every entry and the defaults: textual glob overlap
//   is not a safe bound (a linked worktree outside every glob resolves through
//   its main checkout's entry, and symlinks after a wildcard are not
//   resolved), so no directory it takes over can ever get more than it had.
// - `set` refuses the grant keys and `name`. `remotes` (#549) caps every
//   checkout of a claimed remote at the entry's grants, and gives a checkout
//   no glob covers the entry whose `remotes` claim its origin (#1018); `glob`
//   (#1017) moves where the entry's grants apply. Changing either is the
//   user's, like a grant: `set` changes it only at an interactive terminal
//   outside an agent, with a y/N, and keeps every grant of the entry. `add`
//   offers the folder's origin as the new entry's `remotes` there, and sets
//   none headless.
// - `rm` (#453) hands the entry's directories to whichever entry or default
//   resolves there next. Textual overlap is no bound on that (see above), so
//   every other entry and the defaults count as a possible taker, and an
//   entry of the same specificity may have made a directory ambiguous (where
//   every command fails, so its baseline is nothing: no grant, no endpoint
//   beyond commit, the strictest verification). A removal
//   that might raise any grant, the endpoint or verification is refused in an
//   agent or headless shell, like `grant set`, and needs a y/N at the
//   user's own terminal; several names confirm once. It never removes the last entry.
// Every write keeps the previous file as workspaces.json.bak, like grant set.
// - `seal` (#819) accepts the authority fields of the account's
//   workspaces.json: it shows what changed since the last seal (the first
//   time, every field) and writes workspaces.json.seal on the user's y. It is
//   the user's alone: refused in an agent shell or without a terminal. A
//   write here reseals by itself only when the seal matched before and the
//   user is at a terminal, or when it only lowers the sealed values; any other
//   change waits for `seal`, and until then authority is the stricter of the
//   file and the last seal. A write to a redirected config file never touches
//   the seal (grants are read from the account's file only).
// - The release-notes gate (#1030): an `add`, `set` or `rm` that lowers
//   releaseNotes from review, for the workspace or a release track, or for an
//   entry that inherits it, or that changes what maps tags and branches to
//   lines (tag prefix, defaultProfile, a track's namespace or branches,
//   tracks or packages added or removed) where any line is review
//   (releaseNotesLowered), is the user's like a grant raise: refused in an
//   agent or headless shell, a y/N at their terminal. Raising or keeping it
//   is free. The seal covers it all from seal version 2.
import { WINDOW_STEP, personLine } from "@workit-dev/core/src/core/person-command";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_ENDPOINT,
  DEFAULT_GRANTS,
  DEFAULT_VERIFICATION,
  GRANT_KINDS,
  configuredGrants,
  isDefaultEndpoint,
  raises,
  raisesEndpoint,
  sealAccount,
  sealAfterWrite,
  sealBefore,
  sealStatus,
  verificationOf,
  type SealAfter,
  type DefaultEndpoint,
  type Grants,
  VERIFICATION_STRICTNESS,
  type VerificationMode,
} from "@workit-dev/core/src/autonomy";
import { checkoutRemotes } from "@workit-dev/core/src/core/remotes";
import {
  CHANGELOG_MODES,
  DOCS_MODES,
  PR_TEMPLATE_MODES,
  RELEASE_NOTES_MODES,
  TRUNK_CI_MODES,
  UNREPORTED_CHECKS_MODES,
  WorkspaceConfigError,
  changelogPathsOf,
  prTemplateOf,
  globRoot,
  globSpecificity,
  intersectingEntries,
  isRemotePattern,
  readWorkspacesResult,
  releaseNotesLowered,
  resolveWorkspaceFromEntries,
  validateWorkspaceGlob,
  validateWorkspacesDocument,
  workspaceMatches,
  workspacesRevision,
  type WorkspacesResult,
} from "@workit-dev/core/src/core/workspaces";
import { removedSetting } from "@workit-dev/core/src/core/config-schemas";
import { configFilePath, editConfigFile, LOCALE_RE } from "@workit-dev/core/src/core/config";
import { configDir as workitConfigDir } from "@workit-dev/core/src/core/workit-paths.mjs";
import { withSchemaRef } from "@workit-dev/core/src/core/config-schemas";
import { readReleasePackages } from "@workit-dev/core/src/core/release-packages";
import { closest } from "../help";
import { emit, fail, ok, type Io } from "../output";
import { askLine, askOrCancel, cancelled, confirmKey } from "../prompt";
import { sealWords, settingName } from "../person-window-words";
import { createStyle, type Style } from "../style";
import {
  FileChanged,
  agentMarker,
  atTerminal,
  confirmWith,
  offerSeal,
  personAllows,
  sealLines,
  settleSeal,
  type GrantDeps,
  startOver,
} from "./grant";

const USAGE =
  "workit workspace list | workspace add <name> --glob <g> [--from <parent>] | workspace set <name> <key>=<value>… | workspace set --global <key>=<value>… | workspace rm <name>… | workspace seal";

/** What `--from` copies: never a grant, the endpoint or verification. */
export const INHERITED_KEYS = [
  "vcs",
  "issues",
  "branchPolicy",
  "commitPolicy",
  "trailers",
  "youtrack",
  "models",
] as const;

/** Keys only `workit grant set` changes, at the user's own terminal. */
const GRANT_KEYS = new Set(["autonomy", "autoApprove", "defaultEndpoint", "verification"]);
/** Remote URLs whose checkouts an entry caps (#549): the user's, like a grant. */
const REMOTES_KEY = "remotes";
const remotesOf = (entry: Entry): string[] =>
  Array.isArray(entry.remotes) ? (entry.remotes as string[]) : [];
/**
 * `youtrack.writes: auto` lets an agent post to YouTrack without the user's
 * yes (#780): turning it on is the user's, at their own terminal, like a grant.
 */
const autoWrites = (entry: Record<string, unknown>): boolean => {
  const youtrack = entry.youtrack;
  return (
    typeof youtrack === "object" &&
    youtrack !== null &&
    (youtrack as { writes?: unknown }).writes === "auto"
  );
};

/**
 * `unreportedChecks: allow` lets an agent merge a head whose CI never
 * reported without asking (#1038): raising it is the user's, at their own
 * terminal, like youtrack.writes auto.
 */
const allowsUnreported = (entry: Record<string, unknown>): boolean =>
  entry.unreportedChecks === "allow";

/** The key that names an entry: grants, the seal and WORKIT_WORKSPACE_NAME follow it. */
const SCOPE_KEYS = new Set(["name"]);
/** Where an entry's grants apply (#1017): the user's, at their own terminal, like remotes. */
const GLOB_KEY = "glob";
/** The keys `set` changes only with the user's yes, and a value of one in full, for them to read. */
const USER_KEYS = new Set([REMOTES_KEY, "externalRepos", "additiveRiskPaths", GLOB_KEY]);
const wordsOf = (value: unknown): string =>
  value === undefined ? "none" : Array.isArray(value) ? value.join(", ") : String(value);
/** The top-level keys `set` changes: the schema's non-grant, non-scope keys. */
const SETTABLE_KEYS = new Set([
  "vcs",
  "issues",
  "branchPolicy",
  "commitPolicy",
  "trailers",
  "deleteBranch",
  "liveSessionGuard",
  "shared",
  "youtrack",
  "models",
  "fanout",
  "delegation",
  "changelog",
  "docs",
  "docsPaths",
  "changelogPath",
  "prTemplate",
  "releaseNotes",
  "releaseNotesLocale",
  "defaultProfile",
  "profiles",
  "releaseTracks",
  "releasePackages",
  "releaseTagPrefix",
  "trunkCi",
  "unreportedChecks",
  "resources",
]);
/** Keys whose value is one of a fixed set: anything else is refused, never written. */
const CHOICES: Record<string, readonly string[]> = {
  changelog: CHANGELOG_MODES,
  docs: DOCS_MODES,
  releaseNotes: RELEASE_NOTES_MODES,
  trunkCi: TRUNK_CI_MODES,
  unreportedChecks: UNREPORTED_CHECKS_MODES,
};
const SEGMENT = /^[A-Za-z0-9_-]+$/u;
const UNSAFE_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

type Entry = Record<string, unknown> & { name: string; glob: string };

/** What an entry lets an agent deliver: grants, the default endpoint, verification. */
type Ceiling = {
  grants: Grants;
  endpoint: DefaultEndpoint;
  verification: VerificationMode;
};

const ceilingOf = (entry: unknown): Ceiling => ({
  grants: { ...DEFAULT_GRANTS, ...configuredGrants(entry).grants },
  endpoint: isDefaultEndpoint((entry as { defaultEndpoint?: unknown } | null)?.defaultEndpoint)
    ? (entry as { defaultEndpoint: DefaultEndpoint }).defaultEndpoint
    : DEFAULT_ENDPOINT,
  verification: verificationOf(entry),
});

/**
 * What an entry really delivers, for the side of a comparison that must not be
 * overstated: explicit grants without vcs.account reach no forge (autonomy.ts),
 * so such an entry delivers nothing beyond a local commit.
 */
const deliveredCeilingOf = (entry: Entry): Ceiling => {
  const ceiling = ceilingOf(entry);
  const account = (entry.vcs as { account?: unknown } | undefined)?.account;
  if (Object.keys(configuredGrants(entry).grants).length === 0 || account) return ceiling;
  return {
    grants: Object.fromEntries(GRANT_KINDS.map((kind) => [kind, false])) as Grants,
    endpoint: DEFAULT_ENDPOINT,
    verification: ceiling.verification,
  };
};

const STRICTNESS = VERIFICATION_STRICTNESS;
const looser = (current: VerificationMode, next: VerificationMode): boolean =>
  STRICTNESS.indexOf(next) > STRICTNESS.indexOf(current);

/** The strictest of these entries' ceilings, kind by kind; null for none. */
const shadowedCeiling = (shadowed: readonly Entry[]): Ceiling | null => {
  if (shadowed.length === 0) return null;
  const ceilings = shadowed.map(ceilingOf);
  const grants = { ...DEFAULT_GRANTS };
  for (const kind of GRANT_KINDS)
    grants[kind] = ceilings
      .map((ceiling) => ceiling.grants[kind])
      .reduce((low, value) => (raises(kind, value, low) ? value : low));
  return {
    grants,
    endpoint: ceilings
      .map((ceiling) => ceiling.endpoint)
      .reduce((low, value) => (raisesEndpoint(value, low) ? value : low)),
    verification: ceilings
      .map((ceiling) => ceiling.verification)
      .reduce((strict, value) => (looser(value, strict) ? value : strict)),
  };
};

/**
 * The grant fields a new entry needs so it never exceeds `floor`: the
 * defaults, lowered where `floor` is lower. Only ever lowers (each value is
 * at most the default), so it needs no terminal.
 */
const clampToShadowed = (shadowed: Ceiling | null): Record<string, unknown> => {
  if (!shadowed) return {};
  const autonomy = Object.fromEntries(
    GRANT_KINDS.filter((kind) => raises(kind, shadowed.grants[kind], DEFAULT_GRANTS[kind])).map(
      (kind) => [kind, shadowed.grants[kind]],
    ),
  );
  return {
    ...(Object.keys(autonomy).length ? { autonomy } : {}),
    ...(looser(shadowed.verification, DEFAULT_VERIFICATION)
      ? { verification: shadowed.verification }
      : {}),
  };
};

const defaultDeps: GrantDeps = {
  interactive: () => process.stdin.isTTY === true && process.stdout.isTTY === true,
  ask: (question) => askLine(question),
  confirm: (question) => confirmKey(question),
};

/** What `after` grants beyond `before`: grant kinds, defaultEndpoint, verification. */
const raisedKinds = (before: Ceiling, after: Ceiling): string[] => [
  ...GRANT_KINDS.filter((kind) => raises(kind, before.grants[kind], after.grants[kind])),
  ...(raisesEndpoint(before.endpoint, after.endpoint) ? ["defaultEndpoint"] : []),
  ...(looser(before.verification, after.verification) ? ["verification"] : []),
];

/**
 * Refuse, or ask the user, a write that lowers the release-notes gate
 * (`lowered`, releaseNotesLowered): like a grant raise, never from an agent
 * or headless shell by itself (from an agent's, a window asks).
 * Null when nothing is lowered; else what personAllows says.
 */
const releaseNotesGate = async (
  io: Io,
  deps: GrantDeps,
  lowered: readonly string[],
  command: string,
): Promise<"terminal" | "window" | number | null> => {
  if (lowered.length === 0) return null;
  return personAllows(io, deps, {
    refused: (agentShell) =>
      `grant_raise_refused: releaseNotes review is the user's release-notes gate and this change lowers it for ${lowered.join(", ")}; lowering it needs the user at an interactive terminal${agentShell}`,
    command,
    question: `Lower the release-notes gate (releaseNotes review) for ${lowered.join(", ")}? Release notes there then publish without your approval.`,
    declined: "release-notes gate change not confirmed; nothing was written",
    window: {
      title: "allow release notes without your approval?",
      change: [ungated(lowered)],
      holds: HOLDS,
    },
  });
};

const ungated = (lowered: readonly string[]): string =>
  `Your approval of release notes for ${lowered.join(", ")}: needed \u2192 not needed`;

/** How long a yes in the window holds, for a setting. */
const HOLDS = "This stays allowed until you change it back.";

const PATH_LIKE_KEYS = new Set(["path", "dir", "directory", "root", "folder", "cwd"]);

/** What to say for a key `set` does not take: where a path lives, or the key it nearly is. */
const unknownKeyHint = (key: string): string | null => {
  if (PATH_LIKE_KEYS.has(key.toLowerCase()))
    return `a workspace's directories are set by its glob; only the user changes it (workit workspace set <name> glob=<glob> asks them) or edits "glob" in ${configFilePath("workspaces.json")}, or adds an entry: workit workspace add <name> --glob <g> --from <workspace>`;
  const near = closest(key, SETTABLE_KEYS) ?? closest(key.toLowerCase(), SETTABLE_KEYS);
  const caseMatch = [...SETTABLE_KEYS].find((known) => known.toLowerCase() === key.toLowerCase());
  const pick = caseMatch ?? near;
  return pick ? `did you mean ${pick}?` : null;
};

const usage = (io: Io, message: string): number =>
  emit(io, fail("invalid_input", `${message}\nusage: ${USAGE}`));

/**
 * The config dir `workspace` reads and writes: io.env over the process env,
 * so an in-process call with a temp HOME or WORKIT_CONFIG never reaches the
 * real one (#859). The seal stays the account's (sealBefore, sealStatus).
 */
const workspacesDir = (io: Io): string => workitConfigDir({ ...process.env, ...io.env });

const load = (io: Io): WorkspacesResult | number => {
  const current = readWorkspacesResult(workspacesDir(io));
  if (current.status === "malformed" || current.status === "invalid")
    return emit(io, fail("invalid_input", current.error ?? `${current.path} is invalid`));
  return current;
};

const entriesOf = (current: WorkspacesResult): Entry[] => current.entries;

/**
 * Validate, back up and write under the file's lock (editConfigFile). The seal
 * is read before the write and settled after it (autonomy.ts sealAfterWrite);
 * `terminal` is the user at a terminal outside an agent. Throws
 * FileChanged when the file is no longer the one in `current`.
 */
const save = (
  current: WorkspacesResult,
  entries: Entry[],
  topLevel: Record<string, unknown> = {},
  terminal = false,
):
  | { ok: true; path: string; backup: string | null; seal: SealAfter }
  | { ok: false; error: string } => {
  const document = withSchemaRef("workspaces.json", {
    ...current.document,
    ...topLevel,
    workspaces: entries,
  });
  const validated = validateWorkspacesDocument(document, current.path);
  if (validated.status !== "valid")
    return { ok: false, error: validated.error ?? "invalid workspaces.json" };
  try {
    return editConfigFile(current.path, ({ raw, write }) => {
      if (workspacesRevision(raw) !== current.revision) throw new FileChanged(current.path);
      const before = sealBefore(path.dirname(current.path));
      const backup = `${current.path}.bak`;
      write(`${JSON.stringify(document, null, 2)}\n`, backup);
      return {
        ok: true,
        path: current.path,
        backup: raw === null ? null : backup,
        seal: sealAfterWrite(before, terminal, entries),
      };
    });
  } catch (error) {
    if (error instanceof FileChanged) throw error;
    return {
      ok: false,
      error: `failed to write ${current.path}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

const written = (file: string, backup: string | null) =>
  `${file}${backup ? ` (previous copy: ${backup})` : ""}`;

const styleOf = (io: Io): Style =>
  createStyle({ stream: io.terminals?.stdout, env: io.env, json: io.json });

const brief = (value: unknown): string => {
  const text = value === undefined ? "(unset)" : JSON.stringify(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
};

/** The grant line of a ceiling; with `before`, each value that moved is colored (raise green, lower yellow), the rest dim. */
const ceilingLine = (style: Style, after: Ceiling, before?: Ceiling): string => {
  const part = (label: string, value: string, mark: "raise" | "lower" | "same"): string =>
    !before || mark === "same"
      ? before
        ? style.dim(`${label}${value}`)
        : `${label}${value}`
      : (mark === "raise" ? style.raise : style.lower)(`${label}${value}`);
  const kinds = GRANT_KINDS.map((kind) =>
    part(
      `${kind}=`,
      String(after.grants[kind]),
      !before || before.grants[kind] === after.grants[kind]
        ? "same"
        : raises(kind, before.grants[kind], after.grants[kind])
          ? "raise"
          : "lower",
    ),
  ).join(" ");
  const endpoint = part(
    "default endpoint ",
    after.endpoint,
    !before || before.endpoint === after.endpoint
      ? "same"
      : raisesEndpoint(before.endpoint, after.endpoint)
        ? "raise"
        : "lower",
  );
  const verification = part(
    "verification ",
    after.verification,
    !before || before.verification === after.verification
      ? "same"
      : looser(before.verification, after.verification)
        ? "raise"
        : "lower",
  );
  return `${kinds}; ${endpoint}; ${verification}`;
};

function list(argv: string[], io: Io): number {
  if (argv.length) return usage(io, `unexpected argument ${argv[0]}`);
  const current = load(io);
  if (typeof current === "number") return current;
  const entries = entriesOf(current);
  const matches = workspaceMatches(io.cwd, entries);
  let effective: string | null = null;
  let reason: string;
  try {
    effective = resolveWorkspaceFromEntries(io.cwd, entries, undefined, true)?.name ?? null;
    reason =
      effective && matches.length === 0
        ? `no glob matches this directory; ${effective}'s remotes claim its origin`
        : matches.length === 0
          ? "no glob matches this directory: the defaults apply"
          : matches.length === 1
            ? "the only glob that matches"
            : `the most specific of ${matches.length} matching globs (${matches.map((entry) => `${entry.name}: ${globSpecificity(entry.glob)} literal segments`).join(", ")})`;
  } catch (error) {
    reason = error instanceof WorkspaceConfigError ? error.message : String(error);
  }
  const rows = entries.map((entry) => ({
    name: entry.name,
    glob: entry.glob,
    keys: Object.keys(entry).filter((key) => key !== "name" && key !== "glob"),
  }));
  return emit(
    io,
    ok({
      path: current.path,
      workspaces: rows,
      cwd: io.cwd,
      effective,
      matches: matches.map((entry) => entry.name),
      reason,
    }),
    (data) => [
      ...(data.workspaces.length ? [] : [`no workspaces in ${data.path}`]),
      ...data.workspaces.map(
        (row) =>
          `${row.name === data.effective ? "*" : " "} ${row.name} (${row.glob})${row.keys.length ? `: ${row.keys.join(", ")}` : ""}`,
      ),
      `${data.cwd}: ${data.effective ? `workspace ${data.effective}` : "no workspace"} (${data.reason})`,
    ],
  );
}

/** A leading `~` is the user's home: shells do not expand it after `glob=`. */
const expandHome = (glob: string, env: NodeJS.ProcessEnv): string => {
  const home = env.HOME ?? process.env.HOME;
  return home && (glob === "~" || glob.startsWith("~/"))
    ? `${home.replace(/[\\/]+$/u, "")}${glob.slice(1)}`
    : glob;
};

/**
 * Why `set` refuses a new glob that reaches too far (#1017), or null: a
 * relative one (`**`, `*`, `null`, `~user/x`), a `..` segment, or one rooted
 * at the filesystem root or the home folder (`/`, `/**`, `~`, `~/*`), which
 * would give the entry's grants to every checkout there.
 */
const wideGlob = (glob: string, env: NodeJS.ProcessEnv): string | null => {
  const home = (env.HOME ?? process.env.HOME ?? "").replace(/[\\/]+$/u, "");
  const root = globRoot(glob);
  if (!path.isAbsolute(glob) && !/^[A-Za-z]:[\\/]/u.test(glob))
    return `glob=${glob} is not an absolute path (a leading ~/ is your home)`;
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(glob)) return `glob=${glob} has a .. segment`;
  if (/^(?:[A-Za-z]:)?\/?$/u.test(root) || (home && root === home.replaceAll("\\", "/")))
    return `glob=${glob} starts at ${root === "/" ? "the filesystem root" : "your home folder"}, so every checkout there would get the entry's grants`;
  return null;
};

const flagValue = (argv: string[], flag: string): string | undefined | null => {
  const index = argv.findIndex((arg) => arg === flag || arg.startsWith(`${flag}=`));
  if (index < 0) return undefined;
  const arg = argv[index];
  if (arg.includes("=")) return arg.slice(flag.length + 1);
  return argv[index + 1] ?? null;
};

/** `remotes=` as a JSON array, or comma-separated patterns; `null` removes. */
const parseRemotes = (raw: string): string[] | null | Error => {
  const value = parseSetValue(raw);
  if (value === null) return null;
  const patterns = Array.isArray(value)
    ? value
    : String(value)
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
  const bad = patterns.find((item) => typeof item !== "string" || !isRemotePattern(item));
  if (bad !== undefined || patterns.length === 0)
    return Error(
      `remotes: ${bad === undefined ? "no pattern given" : `${JSON.stringify(bad)} is not a remote URL`} (https://host/owner/repo, git@host:owner/repo, a path, or owner/* on the workspace's forge host)`,
    );
  return patterns as string[];
};

const EXTERNAL_REPOS_KEY = "externalRepos";
const EXTERNAL_REPO = /^[\w-]+(?:\/\w[\w.-]*)*\/(?:\w[\w.-]*|\*)$/u;

/** `externalRepos=` (#882) as a JSON array, or comma-separated owner/name or owner/*; `null` removes. */
const parseExternalRepos = (raw: string): string[] | null | Error => {
  const value = parseSetValue(raw);
  if (value === null) return null;
  const repos = Array.isArray(value)
    ? value
    : String(value)
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
  const bad = repos.find((item) => typeof item !== "string" || !EXTERNAL_REPO.test(item));
  if (bad !== undefined || repos.length === 0)
    return Error(
      `externalRepos: ${bad === undefined ? "no repository given" : `${JSON.stringify(bad)} is not owner/name or owner/*`} (on the checkout's forge host, without the host)`,
    );
  return repos as string[];
};

const ADDITIVE_RISK_PATHS_KEY = "additiveRiskPaths";
/** "Additive" is a shape rule: what the user is trusting when they seal a path. */
const ADDITIVE_WARNING =
  "Warning: additive is a shape rule, so any command appended with && to a listed workflow skips review (curl, wget, npx, bunx, dlx, gh, push, publish and deploy are refused); list only workflows whose appends you trust.";
/** A repo-relative glob: path characters, `*` and `?`; no `..` segment. */
const RISK_GLOB = /^(?!.*(?:^|\/)\.\.(?:\/|$))[\w.*?/@+-]+$/u;

/** `additiveRiskPaths=` (#891) as a JSON array, or comma-separated globs; `null` removes. */
const parseAdditiveRiskPaths = (raw: string): string[] | null | Error => {
  const value = parseSetValue(raw);
  if (value === null) return null;
  const globs = Array.isArray(value)
    ? value
    : String(value)
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
  const bad = globs.find((item) => typeof item !== "string" || !RISK_GLOB.test(item));
  if (bad !== undefined || globs.length === 0)
    return Error(
      `additiveRiskPaths: ${bad === undefined ? "no path given" : `${JSON.stringify(bad)} is not a repo-relative path or glob`} (such as .github/workflows/ci.yml)`,
    );
  return globs as string[];
};

/** The origin URL of the folder `add` runs for: the glob's root, else cwd. */
const originOf = (glob: string, cwd: string): string | null => {
  for (const where of [globRoot(glob), cwd]) {
    const remotes = existsSync(where) ? checkoutRemotes(where) : [];
    if (remotes instanceof Error) continue;
    const origin = remotes.find((remote) => remote.name === "origin");
    if (origin) return origin.url;
  }
  return null;
};

/** Ask the user whether the new entry claims its folder's origin (#549). */
const askRemotes = async (
  glob: string,
  io: Io,
  deps: GrantDeps,
): Promise<string[] | undefined | null> => {
  if (!deps.interactive() || agentMarker(io.env)) return undefined;
  const origin = originOf(glob, io.cwd);
  const answer = await askOrCancel(io, () =>
    deps.ask(
      `Remote URLs this workspace owns (a checkout pushing to one never exceeds its grants), comma-separated${origin ? ` [${origin}]` : ""}; - for none: `,
    ),
  );
  if (answer === null) return null;
  const typed = answer.trim() || origin || "-";
  if (typed === "-") return undefined;
  const parsed = parseRemotes(typed);
  return parsed instanceof Error || parsed === null ? undefined : parsed;
};

async function add(argv: string[], io: Io, deps: GrantDeps): Promise<number> {
  const positional = argv.filter(
    (arg, index) => !arg.startsWith("--") && !["--glob", "--from"].includes(argv[index - 1] ?? ""),
  );
  const [name, extra] = positional;
  if (!name) return usage(io, "add needs <name>");
  if (extra) return usage(io, `unexpected argument ${extra}`);
  const glob = flagValue(argv, "--glob");
  if (!glob) return usage(io, "add needs --glob <glob>");
  const checked = validateWorkspaceGlob(glob);
  if (!checked.ok) return emit(io, fail("invalid_input", checked.error));
  const from = flagValue(argv, "--from");
  if (from === null) return usage(io, "--from needs <parent>");
  const current = load(io);
  if (typeof current === "number") return current;
  const entries = entriesOf(current);
  if (entries.some((entry) => entry.name === name))
    return emit(
      io,
      fail("invalid_input", `a workspace named "${name}" already exists in ${current.path}`, {
        unblock: `workit workspace set ${name} <key>=<value>`,
      }),
    );
  const parent = from === undefined ? undefined : entries.find((entry) => entry.name === from);
  if (from !== undefined && !parent)
    return emit(io, fail("not_found", `no workspace named "${from}" in ${current.path}`));
  const inherited = parent
    ? Object.fromEntries(
        INHERITED_KEYS.filter((key) => parent[key] !== undefined).map((key) => [
          key,
          structuredClone(parent[key]),
        ]),
      )
    : {};
  // An agent never inherits `youtrack.writes: auto`: the copy asks (#780).
  const notCopied: string[] = [];
  if (autoWrites(inherited) && (!deps.interactive() || agentMarker(io.env))) {
    delete (inherited.youtrack as { writes?: unknown }).writes;
    notCopied.push("youtrack.writes");
  }
  // Capped at every entry, not only the overlapping ones (see the header).
  const shadowed = intersectingEntries(glob, entries);
  const remotes = await askRemotes(glob, io, deps);
  if (remotes === null) return cancelled(io);
  const entry: Entry = {
    name,
    glob,
    ...inherited,
    ...clampToShadowed(shadowedCeiling(entries)),
    ...(remotes ? { remotes } : {}),
  };
  const gate = await releaseNotesGate(
    io,
    deps,
    releaseNotesLowered(entries, [...entries, entry]),
    personLine(["workit", "workspace", "add", ...argv]),
  );
  if (typeof gate === "number") return gate;
  const result = save(current, [...entries, entry], {}, gate === "window" || atTerminal(io, deps));
  if (!result.ok) return emit(io, fail("invalid_input", result.error));
  const seal = await settleSeal(io, deps, result.seal);
  const ceiling = ceilingOf(entry);
  const style = styleOf(io);
  return emit(
    io,
    ok({
      path: result.path,
      backup: result.backup,
      workspace: entry,
      inherited: Object.keys(inherited),
      notCopied,
      shadows: shadowed.map((item) => item.name),
      grants: ceiling.grants,
      defaultEndpoint: ceiling.endpoint,
      verification: ceiling.verification,
      seal,
    }),
    (data) => [
      `${style.bold(name)} ${style.dim(`(${glob})`)} ${style.raise("added")} to ${written(data.path, data.backup)}`,
      ...(data.inherited.length
        ? [`  from ${style.bold(from ?? "")}: ${data.inherited.join(", ")}`]
        : []),
      ...(data.notCopied.length
        ? [
            `  not copied: youtrack.writes auto (writes here ask first; the user can set it: workit workspace set ${name} youtrack.writes=auto)`,
          ]
        : []),
      ...(data.shadows.length
        ? [`  overlaps: ${data.shadows.map((item) => style.bold(item)).join(", ")}`]
        : []),
      remotesOf(data.workspace).length
        ? `  remotes: ${remotesOf(data.workspace).join(", ")}`
        : `  no remotes: a checkout elsewhere whose origin is this workspace's remote keeps its own folder's grants; the user can set them: ${personLine(["workit", "workspace", "set", name])} remotes=<url>`,
      `  grants start at the strictest level of every workspace and the defaults:`,
      `  grants: ${ceilingLine(style, { grants: data.grants, endpoint: data.defaultEndpoint, verification: data.verification })}`,
      `  raising a grant needs the user; if they want it, ${WINDOW_STEP}: ${personLine(["workit", "grant", "set", name])} <kind>=<value>`,
      ...sealLines(data.seal),
    ],
  );
}

/** `true`, `3`, `["a"]` and `{"x":1}` parse as JSON; anything else is a string; `null` removes. */
const parseSetValue = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};

/** Top-level keys of workspaces.json that `set --global` changes (the schema's non-grant keys). */
const GLOBAL_KEYS = new Set(["models"]);

async function set(rawArgv: string[], io: Io, deps: GrantDeps): Promise<number> {
  const global = rawArgv.includes("--global");
  const argv = rawArgv.filter((arg) => arg !== "--global");
  const [name = "", ...specs] = global ? ["", ...argv] : argv;
  if (global ? specs.length === 0 : !name || specs.length === 0)
    return usage(
      io,
      global ? "set --global needs <key>=<value>" : "set needs <name> and <key>=<value>",
    );
  const settable = global ? GLOBAL_KEYS : SETTABLE_KEYS;
  const grantSpecs: string[] = [];
  const remoteSpecs: string[] = [];
  const changes: { path: string[]; value: unknown }[] = [];
  for (const spec of specs) {
    const eq = spec.indexOf("=");
    if (eq <= 0) return usage(io, `${spec}: expected <key>=<value>`);
    const key = spec.slice(0, eq);
    const keyPath = key.split(".");
    if (keyPath.some((part) => !SEGMENT.test(part) || UNSAFE_SEGMENTS.has(part)))
      return usage(io, `${spec}: each key segment is letters, digits, _ or -`);
    if (GRANT_KEYS.has(keyPath[0])) {
      grantSpecs.push(spec);
      continue;
    }
    const gone = removedSetting("workspaces.json", keyPath, parseSetValue(spec.slice(eq + 1)));
    if (gone)
      return emit(
        io,
        fail(
          "invalid_input",
          `${gone.key} is no longer read and would be ignored: ${gone.why}; nothing was written`,
        ),
      );
    if (!global && keyPath[0] === REMOTES_KEY) {
      if (keyPath.length > 1) return usage(io, `${spec}: remotes takes the whole list`);
      const remotes = parseRemotes(spec.slice(eq + 1));
      if (remotes instanceof Error) return usage(io, remotes.message);
      remoteSpecs.push(spec);
      changes.push({ path: keyPath, value: remotes });
      continue;
    }
    if (!global && keyPath[0] === EXTERNAL_REPOS_KEY) {
      if (keyPath.length > 1) return usage(io, `${spec}: externalRepos takes the whole list`);
      const repos = parseExternalRepos(spec.slice(eq + 1));
      if (repos instanceof Error) return usage(io, repos.message);
      remoteSpecs.push(spec);
      changes.push({ path: keyPath, value: repos });
      continue;
    }
    if (!global && keyPath[0] === ADDITIVE_RISK_PATHS_KEY) {
      if (keyPath.length > 1) return usage(io, `${spec}: additiveRiskPaths takes the whole list`);
      const globs = parseAdditiveRiskPaths(spec.slice(eq + 1));
      if (globs instanceof Error) return usage(io, globs.message);
      remoteSpecs.push(spec);
      changes.push({ path: keyPath, value: globs });
      continue;
    }
    if (!global && keyPath[0] === GLOB_KEY) {
      if (keyPath.length > 1) return usage(io, `${spec}: glob takes the whole pattern`);
      const glob = expandHome(spec.slice(eq + 1).trim(), io.env);
      const checked = validateWorkspaceGlob(glob);
      if (!checked.ok) return emit(io, fail("invalid_input", checked.error));
      const wide = wideGlob(glob, io.env);
      if (wide)
        return emit(
          io,
          fail(
            "invalid_input",
            `${wide}; name the folder its checkouts live in (e.g. ~/code/work/*)`,
          ),
        );
      remoteSpecs.push(spec);
      changes.push({ path: keyPath, value: glob });
      continue;
    }
    if (!global && SCOPE_KEYS.has(keyPath[0]))
      return emit(
        io,
        fail(
          "blocked",
          `${keyPath[0]} decides where the entry's grants apply; workspace set does not change it`,
          {
            unblock: `ask the user to edit ${keyPath[0]} of "${name}" in their own editor, or add a new entry: workit workspace add <name> --glob <g> --from ${name}`,
          },
        ),
      );
    // Anything else (a case variant such as Autonomy or GLOB included) would
    // be an inert key: refused, never written.
    if (!settable.has(keyPath[0])) {
      const hint = global ? null : unknownKeyHint(keyPath[0]);
      return usage(
        io,
        `${spec}: unknown key ${keyPath[0]}${hint ? `; ${hint}` : ""} (settable${global ? " with --global" : ""}: ${[...settable].join(", ")})`,
      );
    }
    const value = parseSetValue(spec.slice(eq + 1));
    const choices = CHOICES[keyPath[0]];
    if (choices && (keyPath.length > 1 || (value !== null && !choices.includes(value as string))))
      return usage(io, `${spec}: ${keyPath[0]} must be ${choices.join(", ")} (or null to unset)`);
    // A release track's own releaseNotes: one of the modes, like the workspace's.
    if (
      keyPath[0] === "releaseTracks" &&
      keyPath[2] === "releaseNotes" &&
      (keyPath.length > 3 ||
        (value !== null && !(RELEASE_NOTES_MODES as readonly unknown[]).includes(value)))
    )
      return usage(
        io,
        `${spec}: releaseNotes must be ${RELEASE_NOTES_MODES.join(", ")} (or null to unset)`,
      );
    // A release package's fields are strings; the reader (below) judges them.
    if (
      keyPath[0] === "releasePackages" &&
      keyPath.length > 2 &&
      (keyPath.length > 3 || (value !== null && typeof value !== "string"))
    )
      return usage(
        io,
        `${spec}: releasePackages.<name> takes tagNamespace=<prefix> and changelogPath=<repo-relative path> (or null to unset)`,
      );
    const prefixKey =
      (keyPath[0] === "releaseTagPrefix" && keyPath.length === 1) ||
      (keyPath[0] === "branchPolicy" && keyPath[1] === "releaseTagPrefix" && keyPath.length === 2);
    if (prefixKey && value !== null && (typeof value !== "string" || value.startsWith("-")))
      return usage(
        io,
        `${spec}: releaseTagPrefix is a string that does not start with "-" (git reads that as an option), such as v or '' for bare versions, or null to unset`,
      );
    if (keyPath[0] === "changelogPath" && value !== null) {
      const paths = keyPath.length === 1 ? changelogPathsOf(value) : null;
      if (!paths)
        return usage(
          io,
          `${spec}: changelogPath must be a repo-relative path or a JSON list of them (e.g. docs/CHANGELOG.md), or null to unset`,
        );
      changes.push({
        path: keyPath,
        value: paths.length === 1 ? paths[0] : paths,
      });
      continue;
    }
    if (keyPath[0] === "docsPaths" && value !== null) {
      const paths = keyPath.length === 1 ? changelogPathsOf(value) : null;
      if (!paths)
        return usage(
          io,
          `${spec}: docsPaths must be a repo-relative path or a JSON list of them (e.g. docs/guides/**), or null to unset`,
        );
      changes.push({
        path: keyPath,
        value: paths.length === 1 ? paths[0] : paths,
      });
      continue;
    }
    if (
      keyPath[0] === "releaseNotesLocale" &&
      (keyPath.length > 1 || (value !== null && !LOCALE_RE.test(String(value))))
    )
      return usage(
        io,
        `${spec}: releaseNotesLocale must be a locale such as es, pt-BR or es-419 (or null to unset)`,
      );
    if (keyPath[0] === "prTemplate" && value !== null) {
      const chosen = keyPath.length === 1 ? prTemplateOf(value) : null;
      if (!chosen)
        return usage(
          io,
          `${spec}: prTemplate must be ${PR_TEMPLATE_MODES.join(", ")} or a repo-relative .md path (e.g. .gitlab/merge_request_templates/Feature.md), or null to unset`,
        );
      changes.push({ path: keyPath, value: chosen });
      continue;
    }
    changes.push({ path: keyPath, value });
  }
  if (grantSpecs.length)
    return emit(
      io,
      fail(
        "blocked",
        `workspace set${global ? " --global" : ""} does not change grants, defaultEndpoint or verification (${grantSpecs.join(", ")})`,
        {
          unblock: `if the user wants this, ${WINDOW_STEP}: ${global ? `workit grant set <workspace> ${personLine(grantSpecs)}` : personLine(["workit", "grant", "set", name, ...grantSpecs])}`,
        },
      ),
    );
  const current = load(io);
  if (typeof current === "number") return current;
  const entries = structuredClone(entriesOf(current));
  // --global edits the file's own top-level object; the entries stay as they are.
  const topLevel: Record<string, unknown> = structuredClone(current.document ?? {});
  const entry = global ? topLevel : entries.find((item) => item.name === name);
  if (!entry) return emit(io, fail("not_found", `no workspace named "${name}" in ${current.path}`));
  let person = atTerminal(io, deps);
  if (remoteSpecs.length) {
    // Removing a claim raises the checkouts it capped; adding one moves where
    // this entry's grants reach. Either is the user's, at their own terminal.
    // A new glob keeps the entry's name and grants; only the folders they reach move.
    const glob = changes.find((change) => change.path[0] === GLOB_KEY)?.value as string | undefined;
    const overlaps = glob
      ? intersectingEntries(glob, entries).filter((item) => item !== entry)
      : [];
    const globNote = glob
      ? ` Folders matching ${glob} get "${name}"'s grants, and folders it no longer matches lose them${overlaps.length ? `; it may overlap ${overlaps.map((item) => item.name).join(", ")} (the most specific glob wins)` : ""}.`
      : "";
    const before: Record<string, unknown> = entry;
    const said = await personAllows(io, deps, {
      refused: (agentShell) =>
        `grant_raise_refused: glob and remotes decide which checkouts get or are capped at "${name}"'s grants, externalRepos which other owners' issues an agent writes to, and additiveRiskPaths which risk paths an additive edit leaves; changing any of them needs the user at an interactive terminal${agentShell}`,
      command: personLine(["workit", "workspace", "set", name, ...remoteSpecs]),
      question: `Change workspace "${name}": ${remoteSpecs.join(" ")}?${globNote} Checkouts of a remote no longer listed keep their own folder's grants; agents write issues to every externalRepos repository; an additive edit to an additiveRiskPaths path follows the rest of the diff's review lane.${remoteSpecs.some((spec) => spec.startsWith(`${ADDITIVE_RISK_PATHS_KEY}=`)) ? ` ${ADDITIVE_WARNING}` : ""}`,
      declined: "remotes change not confirmed; nothing was written",
      window: {
        title: `change where ${name} applies and what agents may do there?`,
        change: [
          ...changes
            .filter(({ path: [key] }) => USER_KEYS.has(key ?? ""))
            .map(
              ({ path: [key = ""], value }) =>
                `${key}: ${wordsOf(before[key])} \u2192 ${wordsOf(value ?? undefined)}`,
            ),
          ...(globNote ? [globNote.trim()] : []),
          ...(changes.some(({ path: [key] }) => key === ADDITIVE_RISK_PATHS_KEY)
            ? [ADDITIVE_WARNING]
            : []),
        ],
        holds: "This holds until you change it back.",
      },
    });
    if (typeof said === "number") return said;
    person = true;
  }
  // Configured grants need vcs.account (autonomy.ts): changing the entry's vcs
  // could switch them on or move them to another credential.
  const credential = changes.find((change) => change.path[0] === "vcs");
  if (
    !global &&
    credential &&
    (configuredGrants(entry).source !== "default" || entry.defaultEndpoint !== undefined)
  )
    return emit(
      io,
      fail(
        "blocked",
        `${name} has grants of its own; its vcs decides the account they act through, so workspace set does not change it`,
        {
          unblock: `ask the user to change ${credential.path.join(".")} of "${name}" in their own editor, or to unset the grants first (workit grant unset ${name} …)`,
        },
      ),
    );
  const wasAuto = !global && autoWrites(entry);
  const wasAllowed = !global && allowsUnreported(entry);
  const packageIssues = new Set(readReleasePackages(entry.releasePackages).issues);
  const moves: { key: string; from: unknown; to: unknown }[] = [];
  for (const change of changes) {
    let target: Record<string, unknown> = entry;
    for (const part of change.path.slice(0, -1)) {
      const next = target[part];
      if (next === undefined || next === null) target[part] = {};
      else if (typeof next !== "object" || Array.isArray(next))
        return usage(io, `${change.path.join(".")}: ${part} is not an object`);
      target = target[part] as Record<string, unknown>;
    }
    const last = change.path[change.path.length - 1];
    moves.push({
      key: change.path.join("."),
      from: structuredClone(target[last]),
      to: change.value ?? undefined,
    });
    if (change.value === null) delete target[last];
    else target[last] = change.value;
  }
  // What the release-package reader would ignore is refused, never written.
  if (changes.some((change) => change.path[0] === "releasePackages")) {
    const added = readReleasePackages(entry.releasePackages).issues.filter(
      (issue) => !packageIssues.has(issue),
    );
    if (added.length) return usage(io, added.join("; "));
  }
  if (!global) {
    const gate = await releaseNotesGate(
      io,
      deps,
      releaseNotesLowered(entriesOf(current), entries),
      personLine(["workit", "workspace", "set", name, ...specs]),
    );
    if (typeof gate === "number") return gate;
    if (gate) person = true;
  }
  if (!global && !wasAuto && autoWrites(entry)) {
    const said = await personAllows(io, deps, {
      refused: (agentShell) =>
        `grant_raise_refused: youtrack.writes=auto lets an agent post to YouTrack in "${name}" without asking the user; turning it on needs the user at an interactive terminal${agentShell}`,
      command: personLine(["workit", "workspace", "set", name, ...specs]),
      question: `Let agents post to YouTrack in workspace "${name}" without asking you (youtrack.writes=auto)?`,
      declined: "youtrack.writes change not confirmed; nothing was written",
      window: {
        title: `allow posting to YouTrack in ${name} without asking you?`,
        change: ["Posting to YouTrack: asks you \u2192 allowed"],
        holds: HOLDS,
      },
    });
    if (typeof said === "number") return said;
    person = true;
  }
  if (!global && !wasAllowed && allowsUnreported(entry)) {
    const said = await personAllows(io, deps, {
      refused: (agentShell) =>
        `grant_raise_refused: unreportedChecks=allow lets an agent merge a PR in "${name}" whose CI never reported without asking the user; turning it on needs the user at an interactive terminal${agentShell}`,
      command: personLine(["workit", "workspace", "set", name, ...specs]),
      question: `Let agents merge PRs in workspace "${name}" whose CI never reported, without asking you (unreportedChecks=allow)?`,
      declined: "unreportedChecks change not confirmed; nothing was written",
      window: {
        title: `allow merging in ${name} when CI never reported?`,
        change: ["Merging a pull request whose CI never reported: asks you \u2192 allowed"],
        holds: HOLDS,
      },
    });
    if (typeof said === "number") return said;
    person = true;
  }
  const result = save(current, entries, global ? topLevel : {}, person);
  if (!result.ok) return emit(io, fail("invalid_input", result.error));
  const seal = await settleSeal(io, deps, result.seal);
  const style = styleOf(io);
  return emit(
    io,
    ok({
      path: result.path,
      backup: result.backup,
      ...(global ? { global: true, settings: topLevel } : { workspace: entry }),
      changes: moves,
      seal,
    }),
    (data) => [
      `${style.bold(global ? "global" : name)}: ${changes.map((change) => change.path.join(".")).join(", ")} updated in ${written(data.path, data.backup)}`,
      ...moves.map((move) => {
        const paint =
          move.to === undefined
            ? style.remove
            : move.from === undefined
              ? style.raise
              : style.lower;
        return paint(`  ${style.bold(move.key)}: ${brief(move.from)} -> ${brief(move.to)}`);
      }),
      ...sealLines(data.seal),
    ],
  );
}

/** One possible taker of the removed entry's directories and what it would raise. */
type Raise = { taker: string; kinds: string[]; reason: string; entry?: true };

/** Group raises by taker: the same taker and reason across a batch reads once. */
const mergeRaises = (all: Raise[]): Raise[] => {
  const merged = new Map<string, Raise>();
  for (const raise of all) {
    const key = `${raise.taker}\n${raise.reason}`;
    const known = merged.get(key);
    merged.set(key, {
      ...raise,
      kinds: [...new Set([...(known?.kinds ?? []), ...raise.kinds])],
    });
  }
  return [...merged.values()];
};

/** What the raises of removing `removed` would give each possible taker. */
const raisesOf = (removed: Entry, remaining: Entry[]): Raise[] => {
  // Every directory the entry decided now resolves to some other entry or the
  // defaults; which one is not decidable from the text (see the header).
  const before = deliveredCeilingOf(removed);
  const defaults = ceilingOf({});
  // An ambiguous folder: every command there fails, so nothing is granted.
  const nothing: Ceiling = {
    grants: Object.fromEntries(GRANT_KINDS.map((kind) => [kind, false])) as Grants,
    endpoint: DEFAULT_ENDPOINT,
    verification: STRICTNESS[0],
  };
  const specificity = globSpecificity(removed.glob);
  return [
    {
      taker: "defaults",
      kinds: raisedKinds(before, defaults),
      reason: "no entry matches",
    },
    ...remaining.map((entry) => ({
      taker: entry.name,
      kinds: raisedKinds(before, ceilingOf(entry)),
      reason: "may match a folder it covered",
      entry: true as const,
    })),
    ...remaining
      .filter((entry) => globSpecificity(entry.glob) === specificity)
      .map((entry) => ({
        taker: entry.name,
        kinds: raisedKinds(nothing, ceilingOf(entry)),
        reason: "equally specific: a folder both matched was ambiguous, with nothing granted",
        entry: true as const,
      })),
    // Its remotes capped checkouts anywhere (#549); they stop being capped.
    ...(remotesOf(removed).length
      ? [
          {
            taker: "checkouts of its remotes",
            kinds: ["remotes"],
            reason: `no longer capped at ${removed.name}: ${remotesOf(removed).join(", ")}`,
          },
        ]
      : []),
  ].filter((raise) => raise.kinds.length > 0);
};

/**
 * The raises as text. Every entry still counts as a possible taker for the
 * decision (a linked worktree or symlink can resolve through any of them), but
 * only the entries whose globs really intersect a removed glob are named; the
 * rest collapse into one clause.
 */
const describeRaises = (
  raised: Raise[],
  overlapping: ReadonlySet<string>,
  style: Style,
): string[] => {
  const named = raised.filter((raise) => !raise.entry || overlapping.has(raise.taker));
  const namedSet = new Set(named);
  const others = raised.filter((raise) => !namedSet.has(raise));
  const otherTakers = new Set(others.map((raise) => raise.taker));
  return [
    ...named.map(
      (raise) =>
        `${style.bold(raise.taker)} (${raise.reason}): ${style.raise(raise.kinds.join(", "))}`,
    ),
    ...(others.length
      ? [
          `${otherTakers.size} other ${otherTakers.size === 1 ? "entry" : "entries"} whose globs do not overlap (a linked worktree or symlink could still resolve there): ${style.raise([...new Set(others.flatMap((raise) => raise.kinds))].join(", "))}`,
        ]
      : []),
  ];
};

async function rm(argv: string[], io: Io, deps: GrantDeps): Promise<number> {
  const names = [...new Set(argv)];
  if (names.length === 0) return usage(io, "rm needs <name>");
  const current = load(io);
  if (typeof current === "number") return current;
  const entries = entriesOf(current);
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const gone: Entry[] = [];
  for (const name of names) {
    const found = byName.get(name);
    if (!found)
      return emit(io, fail("not_found", `no workspace named "${name}" in ${current.path}`));
    gone.push(found);
  }
  const goneSet = new Set(gone);
  const remaining = entries.filter((entry) => !goneSet.has(entry));
  const label = names.map((name) => `"${name}"`).join(", ");
  if (remaining.length === 0)
    return emit(
      io,
      fail(
        "blocked",
        `${gone.length === 1 ? `"${names[0]}" is` : `${label} are`} the last workspace${gone.length === 1 ? "" : "s"} in ${current.path}: ${gone.length === 1 ? "it holds" : "they hold"} your vcs, policies and grants, and without ${gone.length === 1 ? "it" : "them"} every folder falls back to the defaults; workspace rm does not remove ${gone.length === 1 ? "it" : "them"}`,
        {
          unblock: `add the workspace that should replace ${gone.length === 1 ? "it" : "them"} first (workit workspace add <name> --glob <g> --from ${names[0]}), or edit ${current.path} in your own editor`,
        },
      ),
    );
  const command = personLine(["workit", "workspace", "rm", ...names]);
  const lowered = releaseNotesLowered(entries, remaining);
  const raised = mergeRaises(gone.flatMap((removed) => raisesOf(removed, remaining)));
  // One window for one command: a raise below asks for both.
  let person: "terminal" | "window" | number | null =
    raised.length > 0 && !atTerminal(io, deps)
      ? null
      : await releaseNotesGate(io, deps, lowered, command);
  if (typeof person === "number") return person;
  const takers = remaining.filter((entry) =>
    gone.some((removed) => intersectingEntries(removed.glob, [entry]).length > 0),
  );
  const style = styleOf(io);
  if (raised.length > 0) {
    const kinds = [...new Set(raised.flatMap((raise) => raise.kinds))];
    const detail = describeRaises(raised, new Set(takers.map((entry) => entry.name)), style);
    const plain = describeRaises(raised, new Set(takers.map((entry) => entry.name)), createStyle());
    const its = gone.length === 1 ? "it" : "they";
    person = await personAllows(io, deps, {
      refused: (agentShell) =>
        `grant_raise_refused: removing ${label} may raise ${kinds.join(", ")} for the folders ${its} covered (${plain.join("; ")}); that needs the user at an interactive terminal${agentShell}; grants are never raised headless`,
      command,
      question: `Remove ${gone.length === 1 ? "workspace" : `${gone.length} workspaces`} ${names.map((name) => style.bold(`"${name}"`)).join(", ")}? It may raise ${kinds.join(", ")} for the folders ${its} covered:\n${detail.map((line) => `  - ${line}`).join("\n")}\nAn agent there may then do more without asking.`,
      declined: "workspace removal not confirmed; nothing was written",
      window: {
        title: `remove ${names.join(", ")} from your workspaces?`,
        change: [
          `Agents may then do more in the folders ${its} covered:`,
          ...kinds.map((kind) => `   ${settingName(kind)}`),
          ...(lowered.length ? [ungated(lowered)] : []),
        ],
        holds: "This holds until you add it again.",
      },
    });
    if (typeof person === "number") return person;
  }
  const result = save(current, remaining, {}, person === "window" || atTerminal(io, deps));
  if (!result.ok) return emit(io, fail("invalid_input", result.error));
  const seal = await settleSeal(io, deps, result.seal);
  const results = gone.map((removed) => {
    const at = globRoot(removed.glob);
    let covers: { at: string; workspace: string | null; error?: string };
    try {
      covers = {
        at,
        workspace: resolveWorkspaceFromEntries(at, remaining)?.name ?? null,
      };
    } catch (error) {
      covers = {
        at,
        workspace: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    const covering = ceilingOf(remaining.find((entry) => entry.name === covers.workspace));
    return {
      removed,
      covers: {
        ...covers,
        grants: covering.grants,
        defaultEndpoint: covering.endpoint,
        verification: covering.verification,
      },
      was: deliveredCeilingOf(removed),
    };
  });
  const one = results.length === 1;
  return emit(
    io,
    ok({
      path: result.path,
      backup: result.backup,
      removed: one ? results[0].removed : results.map((item) => item.removed),
      covers: one ? results[0].covers : results.map((item) => item.covers),
      takers: takers.map((entry) => entry.name),
      raises: raised.map(({ taker, kinds, reason }) => ({ taker, kinds, reason })),
      seal,
    }),
    (data) => [
      ...results.flatMap(({ removed, covers, was }) => [
        `${style.bold(removed.name)} ${style.dim(`(${removed.glob})`)} ${style.remove("removed")}${removed === results[0].removed ? ` from ${written(data.path, data.backup)}` : ""}`,
        covers.error
          ? `  ${covers.at}: ${covers.error}`
          : `  ${covers.at} is now ${covers.workspace ? `workspace ${style.bold(covers.workspace)}` : "under the defaults (no workspace)"}: ${ceilingLine(style, { grants: covers.grants, endpoint: covers.defaultEndpoint, verification: covers.verification }, was)}`,
      ]),
      ...(data.takers.length
        ? [
            `  entries whose globs may cover ${one ? "its" : "their"} other folders: ${takers.map((entry) => style.bold(entry.name)).join(", ")}`,
          ]
        : []),
      "  workit workspace list --cwd <folder> shows which entry applies to a folder",
      ...sealLines(data.seal),
    ],
  );
}

/**
 * `workit workspace seal`: the user accepts the authority fields of the
 * account's workspaces.json as they are now (see the header). Never in an
 * agent shell or without a terminal.
 */
async function sealVerb(argv: string[], io: Io, deps: GrantDeps): Promise<number> {
  if (argv.length) return usage(io, `unexpected argument ${argv[0]}`);
  const status = sealStatus();
  if (!atTerminal(io, deps)) {
    const open =
      status.state === "no_account" ||
      status.error ||
      (status.state === "valid" && status.version !== 1)
        ? null
        : status;
    const said = await personAllows(io, deps, {
      refused: (agentShell) =>
        `seal_refused: sealing accepts every grant, endpoint, verification, remote and forge identity in workspaces.json, so it needs the user at an interactive terminal${agentShell}`,
      command: "workit workspace seal",
      question: "Seal these authority fields?",
      declined: "seal not confirmed; nothing was written",
      ...(open
        ? {
            window: {
              title: "accept these settings as yours?",
              change: open.changes.length
                ? sealWords(open.changes)
                : ["No setting changes, only the seal is renewed."],
              holds: "Agents may act on them until the settings change again.",
            },
          }
        : {}),
    });
    if (typeof said === "number") return said;
    // Only what the window showed: a file changed meanwhile is not sealed.
    const sealed = sealAccount(open?.entries ?? []);
    if (!sealed.ok) return emit(io, fail("failed", `the seal was not written: ${sealed.error}`));
    return emit(io, ok({ path: sealed.path, sealed: true, changed: true }), () => [
      `${sealed.path}: sealed; its grants, endpoint, verification and youtrack.writes apply as written`,
    ]);
  }
  if (status.state === "no_account") return emit(io, fail("failed", status.note));
  if (status.error) return emit(io, fail("invalid_input", status.error));
  const file = path.join(status.dir, "workspaces.json");
  if (status.state === "valid" && status.version === 1) return resealV1(io, deps, file, status);
  if (status.state === "valid")
    return emit(io, ok({ path: file, sealed: true, changed: false }), () => [
      `${file}: already sealed; nothing changed`,
    ]);
  const offered = await offerSeal(
    io,
    deps,
    status.state === "none"
      ? `${file} has never been sealed. Sealing accepts these authority fields:`
      : `${file} does not match its seal (${status.reason}). Sealing accepts:`,
  );
  if (offered === "cancelled") return cancelled(io);
  if (offered === "declined")
    return emit(io, fail("blocked", "seal not confirmed; nothing was written"));
  if (offered !== "sealed") return emit(io, fail("failed", `${file}: the seal was not written`));
  return emit(io, ok({ path: file, sealed: true, changed: true }), () => [
    `${file}: sealed; its grants, endpoint, verification and youtrack.writes apply as written`,
  ]);
}

/**
 * A version-1 seal that matches (#1030): its grants apply, but it never held
 * the release-notes gate. Sealing again covers it; nothing else changes.
 */
async function resealV1(
  io: Io,
  deps: GrantDeps,
  file: string,
  status: { diff: string[]; entries: Entry[] },
): Promise<number> {
  const say = io.json ? io.stderr : io.stdout;
  say(
    `${file} matches its seal, but the seal predates the release-notes gate (releaseNotes), so an edit that lowers it is not caught yet. Sealing again also accepts:\n${(status.diff.length ? status.diff : ["(no releaseNotes set: nothing new)"]).map((line) => `  ${line}`).join("\n")}\n`,
  );
  const answer = await askOrCancel(io, () => confirmWith(deps, "Seal again?"));
  if (answer === null) return cancelled(io);
  if (!answer) return emit(io, fail("blocked", "seal not confirmed; nothing was written"));
  const sealed = sealAccount(status.entries);
  if (!sealed.ok)
    return emit(io, fail("failed", `${file}: the seal was not written: ${sealed.error}`));
  return emit(io, ok({ path: file, sealed: true, changed: true }), () => [
    `${file}: sealed; its release-notes gate is sealed too`,
  ]);
}

export async function runWorkspace(
  argv: string[],
  io: Io,
  deps: GrantDeps = defaultDeps,
): Promise<number> {
  // Names and specs never start with --; a bare `--` before them is dropped.
  const [sub, ...rest] = argv.filter((arg) => arg !== "--json" && arg !== "--");
  if (sub === undefined || sub === "list") return list(rest, io);
  if (sub === "add") return startOver(io, deps, (asking) => add(rest, io, asking));
  if (sub === "set") return startOver(io, deps, (asking) => set(rest, io, asking));
  if (sub === "rm") return startOver(io, deps, (asking) => rm(rest, io, asking));
  if (sub === "seal") return sealVerb(rest, io, deps);
  return usage(io, `unknown subcommand "${sub}"`);
}

export const run = (argv: string[], io: Io): Promise<number> => runWorkspace(argv, io);
