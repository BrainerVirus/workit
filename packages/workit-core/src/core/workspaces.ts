import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import * as z from "./zod-mini";
import {
  COMMIT_PRESETS,
  PRESETS,
  configDir,
  isConfigObject,
  readConfig,
  resolveBranchPolicy as resolveConfiguredBranchPolicy,
  resolveCommitPolicy as resolveConfiguredCommitPolicy,
  type BranchPreset,
  type ToolkitConfig,
} from "./config";
import type { CommitFlavorPreset } from "./commit-flavors";
import { repoBranchPreset } from "./branch-policy";
import { checkoutRemotes, remoteMatches, remotePattern } from "./remotes";
// A cycle by function only (grant-seal reads this module's readers at call time).
import { canonical as canonicalJson, checkSeal, SEAL_COMMAND } from "./grant-seal";
import { parseDuration } from "../duration";
import { LOCALE_RE } from "./config";
import { callMemo } from "../git/facts";
import { askGit, unlessStopped } from "../git/run";

export type VcsProvider = "gitlab" | "github";

export type IntegrationMode = "pr" | "merge";

export const nonBlank = z
  .string()
  .check(z.refine((value) => value.trim().length > 0, "must not be blank"));
export const branchPreset = z.custom<BranchPreset>(
  (value) => typeof value === "string" && Object.hasOwn(PRESETS, value),
  "unsupported branch preset",
);
export const commitPreset = z.custom<CommitFlavorPreset>(
  (value) => typeof value === "string" && COMMIT_PRESETS.includes(value),
  "unsupported commit preset",
);
const workspaceBranchPolicySchema = z.strictObject({
  preset: branchPreset,
  developBranch: z.optional(nonBlank),
  prefixes: z.optional(
    z.looseObject({
      feature: nonBlank,
      bugfix: nonBlank,
      release: nonBlank,
      hotfix: nonBlank,
    }),
  ),
  allowed: z.optional(z.array(nonBlank)),
  protected: z.optional(z.array(nonBlank)),
  integration: z.optional(z.enum(["pr", "merge"])),
  // The release tag prefix (`v` in `v1.2.3`); empty means bare-version tags.
  releaseTagPrefix: z.optional(z.string()),
});
const workspaceCommitPolicySchema = z.strictObject({
  preset: commitPreset,
  pattern: z.optional(z.string()),
});
const workspaceProfileSchema = z
  .strictObject({
    branchPolicy: z.optional(workspaceBranchPolicySchema),
    commitPolicy: z.optional(workspaceCommitPolicySchema),
  })
  .check(
    z.refine(
      (profile) => profile.branchPolicy !== undefined || profile.commitPolicy !== undefined,
      { message: "a profile must define branchPolicy or commitPolicy" },
    ),
  );
const versionSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("package-json"),
    path: nonBlank,
    field: nonBlank,
  }),
  z.strictObject({ kind: z.literal("git-tag") }),
  z.strictObject({ kind: z.literal("manual") }),
]);
// Only the production and integration branches are required: runtime
// (core/release-tracks.ts) defaults the rest. Unknown keys pass through (D17:
// a newer Workit's field must not invalidate the file for an older one); a
// track lists the ones an older reader must not ignore in `critical`.
export const releaseTrackSchema = z
  .looseObject({
    strategy: z.optional(branchPreset),
    productionBranch: nonBlank,
    integrationBranch: nonBlank,
    naming: z.optional(
      z.looseObject({
        feature: z.optional(nonBlank),
        release: z.optional(nonBlank),
        hotfix: z.optional(nonBlank),
      }),
    ),
    baseBranch: z.optional(nonBlank),
    mergeBackBranches: z.optional(z.array(nonBlank)),
    pullRequestTarget: z.optional(nonBlank),
    tagNamespace: z.optional(z.string()),
    versionSource: z.optional(versionSourceSchema),
    requiredChecks: z.optional(z.array(nonBlank)),
    critical: z.optional(z.array(nonBlank)),
    // Read leniently (workspaceReleaseNotes).
    releaseNotes: z.optional(z.unknown()),
  })
  .check(
    z.superRefine((track, context) => {
      for (const [field, values] of [
        ["mergeBackBranches", track.mergeBackBranches ?? []],
        ["requiredChecks", track.requiredChecks ?? []],
      ] as const) {
        if (new Set(values).size !== values.length) {
          context.addIssue({
            code: "custom",
            path: [field],
            message: "entries must be unique",
          });
        }
      }
      if (
        track.versionSource?.kind === "package-json" &&
        (path.posix.isAbsolute(track.versionSource.path.replaceAll("\\", "/")) ||
          /^[A-Za-z]:\//u.test(track.versionSource.path.replaceAll("\\", "/")) ||
          track.versionSource.path.replaceAll("\\", "/").split("/").includes(".."))
      ) {
        context.addIssue({
          code: "custom",
          path: ["versionSource", "path"],
          message: "must stay inside the repository",
        });
      }
    }),
  );
// Read leniently (core/role-models.ts); one instance so the editor schema can name it.
export const modelRoles = z.optional(z.unknown());
export const workspaceConfigSchema = z
  .looseObject({
    name: nonBlank,
    glob: nonBlank,
    vcs: z.optional(
      z.looseObject({
        provider: z.enum(["gitlab", "github"]),
        defaultTargetBranch: z.optional(nonBlank),
        tokenFile: z.optional(nonBlank),
        account: z.optional(nonBlank),
        // Read leniently (forge/resolve.ts).
        host: z.optional(z.unknown()),
      }),
    ),
    autoApprove: z.optional(z.union([z.boolean(), z.array(nonBlank)])),
    // Read leniently (autonomy.ts endpointOf): an unknown value reads as commit.
    defaultEndpoint: z.optional(z.unknown()),
    verification: z.optional(z.enum(["proportional", "self", "independent"])),
    // Read leniently (workspaceDelegation): an unknown value reads as unset.
    delegation: z.optional(z.unknown()),
    // Read leniently (workspaceChangelog): an unknown value reads as off.
    changelog: z.optional(z.unknown()),
    // Read leniently like `changelog`.
    docs: z.optional(z.unknown()),
    // Read leniently like `changelogPath`.
    docsPaths: z.optional(z.unknown()),
    // Read leniently like `changelog`.
    changelogPath: z.optional(z.unknown()),
    // Read leniently (workspacePrTemplate): an unknown value reads as auto.
    prTemplate: z.optional(z.unknown()),
    // Read leniently (workspaceReleaseNotes): an unknown value reads as auto.
    releaseNotes: z.optional(z.unknown()),
    // Read leniently (workspaceReleaseNotesLocale): a value that is no locale reads as unset.
    releaseNotesLocale: z.optional(z.unknown()),
    trailers: z.optional(z.boolean()),
    deleteBranch: z.optional(z.boolean()),
    // Read leniently (workspaceCleanup): an unknown value reads as keep.
    cleanup: z.optional(z.unknown()),
    // Read leniently (workspaceFeedback): an unknown value reads as on.
    feedback: z.optional(z.unknown()),
    liveSessionGuard: z.optional(z.boolean()),
    shared: z.optional(z.boolean()),
    // tierModels is read leniently (workspaceTierModel), deps and installTimeout
    // too (workspaceFanoutDeps).
    fanout: z.optional(
      z.looseObject({
        tierModels: z.optional(z.unknown()),
        deps: z.optional(z.unknown()),
        installTimeout: z.optional(z.unknown()),
      }),
    ),
    // roles is read leniently (core/role-models.ts).
    models: z.optional(z.looseObject({ roles: modelRoles })),
    // Read leniently (core/resources.ts): an unknown or malformed field warns.
    resources: z.optional(z.unknown()),
    remotes: z.optional(
      z.array(
        nonBlank.check(
          z.refine(
            (pattern) => isRemotePattern(pattern),
            "is not a remote URL (https://host/owner/repo, git@host:owner/repo, a path, or owner/*)",
          ),
        ),
      ),
    ),
    externalRepos: z.optional(
      z.array(
        nonBlank.check(
          z.regex(
            /^[\w-]+(?:\/\w[\w.-]*)*\/(?:\w[\w.-]*|\*)$/u,
            "is owner/name, group/project or owner/* on the checkout's forge host, without the host",
          ),
        ),
      ),
    ),
    additiveRiskPaths: z.optional(z.array(nonBlank)),
    autonomy: z.optional(
      z.looseObject(
        Object.fromEntries(
          ["push", "pr", "merge", "release", "rerun"].map((kind) => [
            kind,
            z.optional(z.union([z.boolean(), z.literal("verified")])),
          ]),
        ),
      ),
    ),
    youtrack: z.optional(
      z.looseObject({
        baseUrl: z.optional(nonBlank),
        link_issues: z.optional(z.boolean()),
        writes: z.optional(z.enum(["ask", "auto"])),
        autoHosts: z.optional(z.array(nonBlank)),
      }),
    ),
    // relation, repo and host are read leniently (vcs-config.ts issueTrackerOf, D17).
    issues: z.optional(
      z.looseObject({
        provider: z.optional(z.enum(["github", "gitlab", "youtrack"])),
        link: z.optional(z.boolean()),
        relation: z.optional(z.unknown()),
        backlink: z.optional(z.boolean()),
        link_on_pr: z.optional(z.boolean()),
        repo: z.optional(z.unknown()),
        host: z.optional(z.unknown()),
      }),
    ),
    branchPolicy: z.optional(workspaceBranchPolicySchema),
    commitPolicy: z.optional(workspaceCommitPolicySchema),
    defaultProfile: z.optional(nonBlank),
    profiles: z.optional(z.record(nonBlank, workspaceProfileSchema)),
    releaseTracks: z.optional(z.record(nonBlank, releaseTrackSchema)),
    // Read leniently (core/release-packages.ts): a bad entry is reported and ignored.
    releasePackages: z.optional(z.unknown()),
    // The release tag prefix when no branch policy names one; empty means bare-version tags.
    releaseTagPrefix: z.optional(z.string()),
    // Read leniently (workspaceTrunkCi): an unknown value reads as required.
    trunkCi: z.optional(z.unknown()),
    // Read leniently (grant-seal.ts unreportedChecksMode): an unknown value reads as ask.
    unreportedChecks: z.optional(z.unknown()),
  })
  .check(
    z.superRefine((workspace, context) => {
      if (
        workspace.defaultProfile !== undefined &&
        !Object.hasOwn(workspace.profiles ?? {}, workspace.defaultProfile)
      ) {
        context.addIssue({
          code: "custom",
          path: ["defaultProfile"],
          message: `does not name a configured profile`,
        });
      }
    }),
  );
export const workspacesFileSchema = z
  .looseObject({
    workspaces: z.optional(z.array(workspaceConfigSchema)),
    models: z.optional(z.looseObject({ roles: modelRoles })),
    feedback: z.optional(
      z.looseObject({
        account: z.optional(nonBlank),
      }),
    ),
  })
  .check(
    z.superRefine((file, context) => {
      const names = new Set<string>();
      for (const [index, workspace] of (file.workspaces ?? []).entries()) {
        if (names.has(workspace.name)) {
          context.addIssue({
            code: "custom",
            path: ["workspaces", index, "name"],
            message: `duplicate workspace name ${JSON.stringify(workspace.name)}`,
          });
        }
        names.add(workspace.name);
      }
    }),
  );

export type WorkspaceBranchPolicy = z.infer<typeof workspaceBranchPolicySchema>;
export type WorkspaceCommitPolicy = z.infer<typeof workspaceCommitPolicySchema>;
export type WorkspaceProfile = z.infer<typeof workspaceProfileSchema>;
export type ReleaseTrack = z.infer<typeof releaseTrackSchema>;
export type WorkspaceConfig = z.infer<typeof workspaceConfigSchema>;

export type WorkspaceProfileResolution =
  | {
      status: "resolved";
      profileName: string | null;
      workspace: WorkspaceConfig;
      provenance: { branchPolicy: string; commitPolicy: string };
    }
  | { status: "invalid"; error: string };

export type ReleaseTrackSelection =
  | { status: "selected"; name: string; track: ReleaseTrack }
  | { status: "not_configured" }
  | { status: "choice_required"; choices: string[] }
  | { status: "invalid"; error: string };

export type WorkspacePolicyResolution = {
  status: "resolved";
  workspace: WorkspaceConfig | null;
  profileName: string | null;
  branchPolicy: ReturnType<typeof resolveConfiguredBranchPolicy>;
  commitPolicy: ReturnType<typeof resolveConfiguredCommitPolicy>;
  provenance: { branchPolicy: string; commitPolicy: string };
};

export const workspacesPath = (): string => path.join(configDir(), "workspaces.json");

// RL-01: typed workspaces reader. Missing is a legitimate unconfigured state
// (empty list); malformed JSON is reported with the exact path so risky
// consumers (wizard/installer/doctor) can block instead of silently resetting.
export type WorkspacesResult = {
  status: "missing" | "valid" | "malformed" | "invalid";
  path: string;
  entries: WorkspaceConfig[];
  document?: Record<string, unknown>;
  revision?: string;
  error?: string;
};

export const workspacesRevision = (contents: string | null): string =>
  createHash("sha256")
    .update(contents ?? "<missing>")
    .digest("hex");

export const validateWorkspacesDocument = (parsed: unknown, file: string): WorkspacesResult => {
  if (!isConfigObject(parsed)) {
    return {
      status: "malformed",
      path: file,
      entries: [],
      error: `${file} is not a JSON object`,
    };
  }
  const validated = workspacesFileSchema.safeParse(parsed, {
    reportInput: true,
  });
  if (!validated.success) {
    const detail = validated.error.issues
      .map((issue) => {
        const field = String(issue.path[issue.path.length - 1] ?? "");
        const attempted =
          ["provider", "preset", "strategy"].includes(field) && typeof issue.input === "string"
            ? ` (${JSON.stringify(issue.input)})`
            : "";
        return `${issue.path.map(String).join(".") || "workspaces"}: ${issue.message}${attempted}`;
      })
      .join("; ");
    return {
      status: "invalid",
      path: file,
      entries: [],
      error: `${file} has invalid workspace configuration: ${detail}`,
    };
  }
  for (const [index, workspace] of (validated.data.workspaces ?? []).entries()) {
    const glob = validateWorkspaceGlob(workspace.glob);
    if (!glob.ok) {
      return {
        status: "invalid",
        path: file,
        entries: [],
        error: `${file} workspaces.${index}.glob: ${glob.error}`,
      };
    }
  }
  // The schema has no transforms, so the parsed entries hold the same values;
  // returning them (not zod's output) keeps the user's key order, so a write
  // that leaves an entry alone keeps it byte-for-byte (#444).
  const document = parsed as Record<string, unknown>;
  return {
    status: "valid",
    path: file,
    entries: (document.workspaces as WorkspaceConfig[] | undefined) ?? [],
    document,
  };
};

export const readWorkspacesResult = (dir: string = configDir()): WorkspacesResult =>
  callMemo("workspaces", path.resolve(dir), () => {
    const file = path.join(dir, "workspaces.json");
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return {
          status: "missing",
          path: file,
          entries: [],
          revision: workspacesRevision(null),
        };
      return {
        status: "malformed",
        path: file,
        entries: [],
        error: `${file} could not be read: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {
        status: "malformed",
        path: file,
        entries: [],
        revision: workspacesRevision(raw),
        error: `${file} is not valid JSON`,
      };
    }
    return {
      ...validateWorkspacesDocument(parsed, file),
      revision: workspacesRevision(raw),
    };
  });

/** Parse the workspaces.json list under an explicit config dir; [] when missing/malformed. */
export const loadWorkspacesFrom = (dir: string): WorkspaceConfig[] =>
  readWorkspacesResult(dir).entries;

// ponytail: only globstar (`**`) is supported; if more minimatch parity is needed
// (char classes, braces, `?`), swap this matcher for the minimatch dependency.
const globToRegExp = (glob: string): RegExp => {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          // **/ matches zero or more segments; a leading **/ also consumes the leading slash
          if (out === "") out += "/?";
          out += "(?:[^/]+/)*";
          i += 2;
        } else {
          // trailing ** also matches the bare parent: /x/y/** -> /x/y and /x/y/deep.
          // (?:/.*)? only when the prefix ends with / (POSIX absolute); otherwise
          // the trailing ** must match any remainder, e.g. a bare ** against a
          // drive-letter cwd like D:/a/x.
          if (i + 2 >= glob.length) {
            if (out.endsWith("/")) {
              out = out.slice(0, -1);
              out += "(?:/.*)?";
            } else {
              out += ".*";
            }
          } else {
            out += ".*";
          }
          i++;
        }
      } else {
        out += "[^/]*";
      }
    } else {
      out += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`);
};

/** Shared authoritative workspace matcher (WZ-12): the wizard's pattern
 *  preview and resolveWorkspaceFrom both route through it. */
export const matchWorkspace = (glob: string, target: string): boolean =>
  globToRegExp(glob.replaceAll("\\", "/")).test(target.replaceAll("\\", "/"));

// RL-08: the matcher above implements `*` and `**` only. Classic glob
// metacharacters it would otherwise store as literals (char classes, `?`,
// brace expansion) are rejected at write time so a saved pattern never
// silently matches nothing (Task 15 advisory: unsupported patterns were
// accepted and shown as "no match").
const UNSUPPORTED_GLOB = /[?[\]{}]/;

// B3: `!`-negation and extglob prefixes (@(...), +(...), *(...)) are the same
// no-match trap — the matcher stores them as literals, so `!**` or `@(a|b)`
// silently matches nothing. Reject them at write time too; the Task 15 match
// preview still routes through matchWorkspace (literals -> no match) and is
// unchanged.
const UNSUPPORTED_EXTGLOB = /[@+*]\(|!/;

export type GlobValidation = { ok: true } | { ok: false; error: string };

export const validateWorkspaceGlob = (glob: string): GlobValidation => {
  const trimmed = glob.trim();
  if (!trimmed) return { ok: false, error: "workspace pattern is required" };
  const m = UNSUPPORTED_GLOB.exec(trimmed);
  if (m) {
    return {
      ok: false,
      error: `unsupported glob character ${JSON.stringify(m[0])} in workspace pattern ${JSON.stringify(glob)} — the matcher supports * and ** only (e.g. /work/**)`,
    };
  }
  const ext = UNSUPPORTED_EXTGLOB.exec(trimmed);
  if (ext) {
    const token = ext[0];
    const kind = token === "!" ? "negation (!)" : `extglob (${token})`;
    return {
      ok: false,
      error: `unsupported glob ${kind} in workspace pattern ${JSON.stringify(glob)} — the matcher supports * and ** only (e.g. /work/**)`,
    };
  }
  return { ok: true };
};

/** A workspaces.json problem for the user to fix; CLI verbs report it as `blocked`. */
export class WorkspaceConfigError extends Error {
  override name = "WorkspaceConfigError";
}

type Probe = { main: string | null; superproject: string | null };
const probes = new Map<string, Probe | null>();

/**
 * What git says about the checkout at `cwd`: its main checkout when it is a
 * linked worktree, its superproject when it is a submodule; null when no
 * `.git` sits at or above it (no repository, git is not asked). An Error when
 * git did not answer (missing, broken gitdir, timeout): callers fail closed
 * (#540), and a failure is never cached.
 */
const probeCheckout = (cwd: string): Probe | null | Error => {
  const cached = probes.get(cwd);
  if (cached !== undefined) return cached;
  let dir = path.resolve(cwd);
  while (!existsSync(path.join(dir, ".git"))) {
    // Git's own discovery: a folder holding HEAD, objects and refs is a
    // repository with no work tree (bare, or bare-style with borrowed
    // internals, #552). Only the git directory of a checkout git can name
    // (cwd inside `<checkout>/.git`) keeps grants, capped at that checkout.
    if (["HEAD", "objects", "refs"].every((name) => existsSync(path.join(dir, name)))) {
      const real = realpathOf(dir);
      const owner = ownInternals(real) === true ? gitDirOwner(real) : null;
      if (owner === null)
        return Error(`${cwd} is in a repository with no work tree at ${real}: no grants apply`);
      const probe = { main: owner, superproject: null };
      probes.set(cwd, probe);
      return probe;
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  // The repository at cwd, not one an inherited GIT_DIR/GIT_WORK_TREE names.
  const env = { ...process.env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"])
    delete env[name];
  const git = (args: string[]): string | null => {
    const run = askGit(cwd, args, { env });
    return run.ok ? run.stdout : null;
  };
  const failed = Error(`git could not tell what checkout ${cwd} is`);
  const [gitDir, common, superproject] = (
    git([
      "rev-parse",
      "--path-format=absolute",
      "--git-dir",
      "--git-common-dir",
      "--show-superproject-working-tree",
    ]) ?? ""
  )
    .trim()
    .split(/\r?\n/u);
  if (!gitDir || !common) return failed;
  let main: string | null = null;
  if (path.resolve(gitDir) === path.resolve(common)) {
    // Its own repository only when `.git` here is that directory itself: a
    // `gitdir:` file or a symlink into another checkout's repository is capped
    // at that checkout (#548); an owner that cannot be named caps at nothing.
    const real = realpathOf(common);
    if (!ownGitDir(path.join(dir, ".git"), real)) {
      const owner = gitDirOwner(real);
      if (owner === null)
        return Error(`${cwd} uses the repository at ${real}, owned by no checkout workit can name`);
      if (owner !== realpathOf(dir)) main = owner;
    }
    // Its refs, objects and config must be its own too (#552): borrowed ones
    // cap at the checkout that owns them, or at nothing.
    const lender = ownInternals(real);
    if (lender === false)
      return Error(`${cwd} borrows git internals from outside ${real} that no checkout owns`);
    if (lender !== true && lender !== realpathOf(dir)) {
      if (main !== null && main !== lender)
        return Error(`${cwd} mixes the repositories of ${main} and ${lender}`);
      main = lender;
    }
  } else {
    // The first `worktree` entry is the main one, also with --separate-git-dir
    // (where the common dir is not <main>/.git); a bare repo lists its own path.
    const list = git(["worktree", "list", "--porcelain"]);
    if (list === null) return failed;
    main =
      /^worktree (.+)$/mu.exec(list)?.[1]?.trim() ||
      (path.basename(common) === ".git" ? path.dirname(common) : common);
  }
  const probe = { main, superproject: superproject || null };
  probes.set(cwd, probe);
  return probe;
};

/** Is `dotGit` a real directory (not a symlink) that is the repository at `real`? */
const ownGitDir = (dotGit: string, real: string): boolean => {
  try {
    return lstatSync(dotGit).isDirectory() && realpathOf(dotGit) === real;
  } catch {
    return false;
  }
};

// What decides the repository git acts on; hooks and info cannot change refs,
// objects or the remote, so a shared hooks folder keeps the grants.
const INTERNALS = ["refs", "objects", "config", "packed-refs", "commondir"];

/**
 * Whether the git directory at `real` owns what git reads through it (#552):
 * true when every present INTERNALS entry resolves inside it; the one checkout
 * (gitDirOwner) whose git directory the borrowed ones resolve into; false
 * when one resolves elsewhere, dangles, or they name several checkouts.
 */
const ownInternals = (real: string): true | string | false => {
  let lender: string | null = null;
  for (const name of INTERNALS) {
    const at = path.join(real, name);
    try {
      lstatSync(at);
    } catch {
      continue;
    }
    let resolved: string;
    try {
      resolved = (realpathSync.native ?? realpathSync)(at);
    } catch {
      return false;
    }
    const rel = path.relative(real, resolved);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) continue;
    const owner = path.basename(resolved) === name ? gitDirOwner(path.dirname(resolved)) : null;
    if (owner === null || (lender !== null && lender !== owner)) return false;
    lender = owner;
  }
  return lender ?? true;
};

/**
 * The checkout a git directory belongs to: `<checkout>/.git`, or the
 * superproject of `<checkout>/.git/modules/<name>` (also through one of its
 * linked worktrees, `.git/worktrees/<w>/modules/<name>`); null for anything else
 * (a `--separate-git-dir`, a bare repository).
 */
const gitDirOwner = (real: string): string | null => {
  const parts = real.split(/[\\/]/u);
  const at = parts.lastIndexOf(".git");
  if (at < 1) return null;
  const rest = parts.slice(at + 1);
  const module = rest[0] === "modules" || (rest[0] === "worktrees" && rest[2] === "modules");
  return rest.length === 0 || module ? parts.slice(0, at).join(path.sep) || path.sep : null;
};

/**
 * The main checkout of the linked worktree at `cwd` (null when cwd is not a
 * linked worktree, or git did not answer). A worktree outside every glob
 * (~/.codex/worktrees/…, ../x, /tmp) belongs to the workspace of the checkout
 * it was added from (B2).
 */
const mainCheckoutOf = (cwd: string): string | null => {
  const probe = probeCheckout(cwd);
  return probe instanceof Error ? null : (probe?.main ?? null);
};

/**
 * Every checkout whose grants cap the one at `cwd` (#540): a linked
 * worktree's main checkout, a submodule's superproject, and theirs in turn.
 * An Error when git did not answer for one of them.
 */
export const checkoutsAbove = (cwd: string, seen = new Set<string>()): string[] | Error => {
  const probe = probeCheckout(cwd);
  if (probe instanceof Error) return probe;
  const out: string[] = [];
  for (const above of [probe?.main, probe?.superproject])
    if (above && !seen.has(above)) {
      seen.add(above);
      const rest = checkoutsAbove(above, seen);
      if (rest instanceof Error) return rest;
      out.push(above, ...rest);
    }
  return out;
};

/**
 * The entries whose glob matches cwd (its logical and real path); for a linked
 * worktree that matches none, the entries matching its main checkout.
 */
const matchingEntries = <T extends { glob: string }>(cwd: string, entries: readonly T[]): T[] => {
  const match = (where: string): T[] => {
    const targets = [where, realpathOf(where)].map((value) => value.replaceAll("\\", "/"));
    return entries.filter((entry) => {
      const glob = entry.glob.replaceAll("\\", "/");
      const canonical = canonicalGlob(glob);
      return targets.some(
        (target) =>
          matchWorkspace(glob, target) || (canonical !== glob && matchWorkspace(canonical, target)),
      );
    });
  };
  const direct = match(cwd);
  if (direct.length) return direct;
  const main = mainCheckoutOf(cwd);
  return main ? match(main) : direct;
};

const realpathOf = (p: string): string => {
  // realpathSync.native goes through libuv, which expands Windows 8.3 short
  // names (C:\Users\RUNNER~1 -> C:\Users\runneradmin); the plain realpathSync
  // keeps them, so a git-derived long path would miss a glob written with the
  // short form (GitHub runner TMP uses the short name).
  const real = realpathSync.native ?? realpathSync;
  try {
    return real(p);
  } catch {
    return p;
  }
};

// Rebuild a glob with the realpath of its static prefix, so a config glob
// written with the logical path also matches a canonical target (and vice
// versa). The glob metacharacters themselves are left untouched.
const canonicalGlob = (glob: string): string => {
  const m = /[*?[\]{]/.exec(glob);
  const prefix = m ? glob.slice(0, m.index) : glob;
  const rest = m ? glob.slice(m.index) : "";
  if (!prefix) return glob;
  const real = realpathOf(prefix.replace(/\/+$/, "") || "/");
  return real + (prefix.endsWith("/") ? "/" : "") + rest;
};

/** The literal path segments of a glob; the most specific matching glob wins. */
export const globSpecificity = (glob: string): number =>
  glob
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment.length > 0 && !/[*?[\]{]/.test(segment)).length;

/** The literal directory a glob starts from: `/home/u/work/**` -> `/home/u/work`. */
export const globRoot = (glob: string): string => {
  const normalized = glob.replaceAll("\\", "/");
  const wild = /[*?[\]{]/.exec(normalized);
  const prefix = wild ? normalized.slice(0, wild.index) : normalized;
  return prefix.replace(/\/+$/u, "") || "/";
};

/** The text of a glob before its first wildcard, in both its logical and real form. */
const literalPrefixes = (glob: string): string[] => {
  const normalized = glob.replaceAll("\\", "/");
  const prefixOf = (value: string) => {
    const wild = /[*?[\]{]/.exec(value);
    return wild ? value.slice(0, wild.index) : value;
  };
  return [
    ...new Set([prefixOf(normalized), prefixOf(canonicalGlob(normalized).replaceAll("\\", "/"))]),
  ];
};

/**
 * Whether two globs might match a common path. Every path a glob matches
 * starts with its literal prefix, so globs whose prefixes are not one a text
 * prefix of the other never overlap; anything else is treated as overlapping
 * (conservative: #444's verbs refuse or clamp rather than risk a raise).
 */
const globsMayOverlap = (a: string, b: string): boolean =>
  literalPrefixes(a).some((pa) =>
    literalPrefixes(b).some((pb) => pa.startsWith(pb) || pb.startsWith(pa)),
  );

/** Every entry whose glob may match a path `glob` matches. */
export const overlappingEntries = <T extends { name: string; glob: string }>(
  glob: string,
  entries: readonly T[],
): T[] => entries.filter((entry) => globsMayOverlap(entry.glob, glob));

/** One path segment as a regex: `*` stays inside the segment, anything else is literal. */
const segmentRegExp = (segment: string): RegExp =>
  new RegExp(`^${segment.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*")}$`);

/** Whether two path-glob segment lists can name a common path (a globstar ends the comparison). */
const segmentsIntersect = (a: readonly string[], b: readonly string[]): boolean => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const [x, y] = [a[i], b[i]];
    if (x.includes("**") || y.includes("**")) return true;
    const [xWild, yWild] = [x.includes("*"), y.includes("*")];
    if (xWild && yWild) continue;
    if (xWild ? !segmentRegExp(x).test(y) : yWild ? !segmentRegExp(y).test(x) : x !== y)
      return false;
  }
  // One glob ends first: the shorter one names a folder that holds the other.
  return true;
};

/**
 * Whether two globs really can match a common folder, segment by segment: a
 * stricter reading than `globsMayOverlap`, for what the verbs print (the
 * safety decisions still use the conservative one). Compared in logical and
 * real form, so a symlinked root cannot hide an overlap.
 */
export const globsIntersect = (a: string, b: string): boolean => {
  const split = (glob: string) => glob.replaceAll("\\", "/").split("/").filter(Boolean);
  const forms = (glob: string) => [glob, canonicalGlob(glob.replaceAll("\\", "/"))];
  return forms(a).some((fa) => forms(b).some((fb) => segmentsIntersect(split(fa), split(fb))));
};

/** Every entry whose glob can really match a folder `glob` matches. */
export const intersectingEntries = <T extends { name: string; glob: string }>(
  glob: string,
  entries: readonly T[],
): T[] => entries.filter((entry) => globsIntersect(entry.glob, glob));

export type WorkspaceOverlap = {
  /** The entry nested inside (or tied with) `outer`. */
  inner: string;
  outer: string;
  /** Where both match: the inner glob's root. */
  at: string;
  /** The entry selected there; null when the globs tie (ambiguous). */
  winner: string | null;
};

/** Pairs of entries whose globs both match some directory, and which one wins. */
export const workspaceOverlaps = (
  entries: readonly { name: string; glob: string }[],
): WorkspaceOverlap[] => {
  const out: WorkspaceOverlap[] = [];
  for (const [i, a] of entries.entries())
    for (const b of entries.slice(i + 1)) {
      const aInB = matchWorkspace(b.glob, globRoot(a.glob));
      const bInA = matchWorkspace(a.glob, globRoot(b.glob));
      if (!aInB && !bInA && !globsMayOverlap(a.glob, b.glob)) continue;
      const [inner, outer] =
        aInB && !bInA
          ? [a, b]
          : bInA && !aInB
            ? [b, a]
            : globSpecificity(a.glob) >= globSpecificity(b.glob)
              ? [a, b]
              : [b, a];
      const si = globSpecificity(inner.glob);
      const so = globSpecificity(outer.glob);
      out.push({
        inner: inner.name,
        outer: outer.name,
        at: globRoot(inner.glob),
        winner: si === so ? null : si > so ? inner.name : outer.name,
      });
    }
  return out;
};

/** Every entry whose glob matches cwd (its logical and real path, or its main checkout). */
export const workspaceMatches = <T extends { name: string; glob: string }>(
  cwd: string,
  entries: readonly T[],
): T[] => matchingEntries(cwd, entries);

const selectWorkspaceMatch = <T extends { name: string; glob: string }>(
  matches: T[],
  cwd: string,
  workspaceName?: string,
): T | undefined => {
  if (workspaceName !== undefined) {
    const named = matches.filter((entry) => entry.name === workspaceName);
    if (named.length === 1) return named[0];
    if (named.length > 1)
      throw new WorkspaceConfigError(
        `ambiguous workspace ${JSON.stringify(workspaceName)} for ${cwd}`,
      );
    if (matches.length > 0) {
      throw new WorkspaceConfigError(
        `workspace ${JSON.stringify(workspaceName)} does not match ${cwd}; matching choices: ${matches.map((entry) => entry.name).join(", ")}`,
      );
    }
    throw new WorkspaceConfigError(
      `workspace ${JSON.stringify(workspaceName)} does not match ${cwd}`,
    );
  }

  if (matches.length < 2) return matches[0];
  const highestSpecificity = Math.max(...matches.map((entry) => globSpecificity(entry.glob)));
  const mostSpecific = matches.filter(
    (entry) => globSpecificity(entry.glob) === highestSpecificity,
  );
  if (mostSpecific.length > 1) {
    throw new WorkspaceConfigError(
      `ambiguous workspace for ${cwd}; choose one of: ${mostSpecific.map((entry) => entry.name).join(", ")}`,
    );
  }
  return mostSpecific[0];
};

/**
 * A host-less `remotes` pattern (#1018): exactly `owner/*` (invalid before),
 * the owner without a dot. It names that owner on the entry's forge:
 * vcs.host, else gitlab.com for vcs.provider gitlab, else github.com. Every
 * other pattern reads as before, the first segment naming the host
 * (`gitserver/repo`, `gitlab/team/*`).
 */
const HOSTLESS_REMOTE = /^[\w-]+\/\*$/u;

/** `pattern` as core/remotes.ts reads it: a host-less one gains the entry's forge host. */
const expandRemotePattern = (entry: { vcs?: unknown }, pattern: string): string => {
  if (!HOSTLESS_REMOTE.test(pattern.trim())) return pattern;
  const vcs = (entry.vcs ?? {}) as { provider?: unknown; host?: unknown };
  const host =
    (typeof vcs.host === "string" && vcs.host.trim().replace(/^https?:\/\/|\/.*$/giu, "")) ||
    `${vcs.provider === "gitlab" ? "gitlab" : "github"}.com`;
  return `https://${host}/${pattern.trim()}`;
};

/** Whether `pattern` is a `remotes` entry: a remote URL, a path, or a host-less owner/*. */
export const isRemotePattern = (pattern: string): boolean =>
  !!remotePattern(expandRemotePattern({}, pattern));

/**
 * The pattern of `entry.remotes` that claims the remote whose key is `key`,
 * if any; `exact`: only a whole-repository pattern (no `/*`).
 */
export const remoteClaimOf = (
  entry: { remotes?: unknown; vcs?: unknown },
  key: string,
  exact = false,
): string | undefined =>
  (Array.isArray(entry.remotes) ? (entry.remotes as unknown[]) : []).find(
    (pattern): pattern is string =>
      typeof pattern === "string" &&
      !(exact && pattern.trim().endsWith("/*")) &&
      remoteMatches(expandRemotePattern(entry, pattern), key),
  );

/** How `entry` claims cwd's origin (grant show, doctor). */
export type RemoteMatchRule = { remote: "origin"; url: string; repo: string; pattern: string };

/** How `entry` claims cwd's origin, or null when it does not. */
export const remoteMatchOf = (
  cwd: string,
  entry: { remotes?: unknown; vcs?: unknown },
): RemoteMatchRule | null => {
  const listed = checkoutRemotes(cwd);
  const origin =
    listed instanceof Error ? undefined : listed.find((item) => item.name === "origin");
  const pattern = origin && remoteClaimOf(entry, origin.key);
  return origin && pattern
    ? {
        remote: "origin",
        url: origin.url,
        repo: origin.key.replace(/^file:|^[^/]+\//u, ""),
        pattern,
      }
    : null;
};

/**
 * The entry cwd resolves to: a glob match always wins, the most specific
 * glob (macOS/Windows tmpdir symlinks: both the logical and the real path of
 * each side are matched). With `remotes` (#1018) and no glob match, the one
 * entry whose `remotes` claim every URL of cwd's origin (checkoutRemotes, so
 * insteadOf and pushurl apply), a whole-repository claim before owner/*;
 * equal claims match none (the defaults, never an error: the checkout matched
 * nothing before), and so does
 * an origin git cannot read. Git is asked only then, and only when some entry
 * lists remotes. Draft previews and setup writers match globs only.
 * `workspaceName` (WORKIT_WORKSPACE_NAME) picks among the matches.
 */
export const resolveWorkspaceFromEntries = <
  T extends { name: string; glob: string; remotes?: unknown; vcs?: unknown },
>(
  cwd: string,
  entries: readonly T[],
  workspaceName?: string,
  remotes?: boolean,
): T | null => {
  const globbed = matchingEntries(cwd, entries);
  const listed =
    !remotes || globbed.length || !entries.some((entry) => entry.remotes)
      ? []
      : checkoutRemotes(cwd);
  const origin = listed instanceof Error ? [] : listed.filter((item) => item.name === "origin");
  const hits = entries.filter(
    (entry) => origin.length && origin.every((item) => remoteClaimOf(entry, item.key)),
  );
  // A whole-repository claim beats an owner/* one.
  const exact = hits.filter((entry) =>
    origin.every((item) => remoteClaimOf(entry, item.key, true)),
  );
  const ranked = exact.length ? exact : hits;
  // Equal remote matches tie unless a name picks one of them; a glob tie throws as before.
  if (workspaceName === undefined && ranked.length > 1) return null;
  return (
    selectWorkspaceMatch(
      hits.length ? (workspaceName ? hits : ranked) : globbed,
      cwd,
      workspaceName,
    ) ?? null
  );
};

/** Match a cwd against the workspaces.json under an explicit config dir (`remotes`: as above). */
export const resolveWorkspaceFrom = (
  cwd: string,
  dir: string,
  workspaceName?: string,
  remotes?: boolean,
): WorkspaceConfig | null => {
  const result = readWorkspacesResult(dir);
  if (result.status === "malformed" || result.status === "invalid")
    throw new WorkspaceConfigError(result.error);
  return resolveWorkspaceFromEntries(cwd, result.entries, workspaceName, remotes);
};

export const resolveWorkspace = (
  cwd: string,
  workspaceName = process.env.WORKIT_WORKSPACE_NAME?.trim() || undefined,
): WorkspaceConfig | null => resolveWorkspaceFrom(cwd, configDir(), workspaceName, true);

type RuntimeWorkspacePolicy = "branch" | "commit" | "vcs";
type RuntimeWorkspaceCandidate = {
  name: string;
  glob: string;
  defaultProfile?: string;
  profiles?: Record<string, Record<string, unknown>>;
  branchPolicy?: WorkspaceBranchPolicy;
  commitPolicy?: WorkspaceCommitPolicy;
  vcs?: WorkspaceConfig["vcs"];
  youtrack?: unknown;
  issues?: unknown;
};

const runtimeWorkspacePolicySchema = (kind: RuntimeWorkspacePolicy) => {
  const key = kind === "branch" ? "branchPolicy" : kind === "commit" ? "commitPolicy" : "vcs";
  const policySchema =
    kind === "branch"
      ? workspaceBranchPolicySchema
      : kind === "commit"
        ? workspaceCommitPolicySchema
        : z.looseObject({
            provider: z.enum(["gitlab", "github"]),
            defaultTargetBranch: z.optional(nonBlank),
            account: z.optional(nonBlank),
          });
  const profileSchema = z.looseObject({ [key]: z.optional(policySchema) });
  const entrySchema = z.looseObject({
    name: nonBlank,
    glob: nonBlank,
    [key]: z.optional(policySchema),
    defaultProfile: z.optional(nonBlank),
    profiles: z.optional(z.record(nonBlank, profileSchema)),
  });
  return entrySchema;
};

export type RuntimeWorkspaceVcs = Pick<
  RuntimeWorkspaceCandidate,
  "name" | "branchPolicy" | "vcs" | "youtrack" | "issues"
>;

export const resolveRuntimeWorkspaceVcs = (cwd: string): RuntimeWorkspaceVcs | null =>
  resolveRuntimeWorkspaceCandidate(cwd, "vcs");

const runtimeWorkspaceIndexSchema = z.looseObject({
  workspaces: z.optional(z.array(z.looseObject({ name: nonBlank, glob: nonBlank }))),
});

/** The workspaces.json entry matching cwd, checked only for name/glob (D17). */
const matchRuntimeWorkspace = (
  cwd: string,
  dir: string = configDir(),
  /** The entry a caller names (default WORKIT_WORKSPACE_NAME); null for the folder's own. */
  workspaceName: string | null = namedWorkspace(),
): {
  file: string;
  selected: Record<string, unknown> & { name: string };
  /** Every entry whose glob matches cwd, the selected one included (only it when matched by remote). */
  matches: Array<Record<string, unknown> & { name: string; glob: string }>;
} | null => {
  const file = path.join(dir, "workspaces.json");
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new WorkspaceConfigError(
      `${file} could not be read: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WorkspaceConfigError(`${file} is not valid JSON`);
  }
  const validated = runtimeWorkspaceIndexSchema.safeParse(parsed);
  if (!validated.success) {
    const detail = validated.error.issues
      .map((issue) => `${issue.path.map(String).join(".") || "workspaces"}: ${issue.message}`)
      .join("; ");
    throw new WorkspaceConfigError(`${file} has invalid workspace matching data: ${detail}`);
  }
  const entries = validated.data.workspaces;
  for (const entry of entries ?? []) {
    const glob = validateWorkspaceGlob(entry.glob);
    if (!glob.ok) throw new WorkspaceConfigError(`${file} workspace ${entry.name}: ${glob.error}`);
  }
  const matched = matchAmong(cwd, entries ?? [], workspaceName);
  return matched ? { file, ...matched } : null;
};

/** WORKIT_WORKSPACE_NAME: the entry a caller names over the folder's own, if any. */
const namedWorkspace = (): string | null => process.env.WORKIT_WORKSPACE_NAME?.trim() || null;

/**
 * The entry selected for cwd among `entries` (`workspaceName`, default
 * WORKIT_WORKSPACE_NAME, picks) and every entry whose glob matches cwd, the
 * selected one included.
 */
const matchAmong = <T extends { name: string; glob: string; remotes?: unknown; vcs?: unknown }>(
  cwd: string,
  entries: readonly T[],
  workspaceName: string | null = namedWorkspace(),
): { selected: T; matches: T[] } | null => {
  const selected = resolveWorkspaceFromEntries(cwd, entries, workspaceName ?? undefined, true);
  if (!selected) return null;
  // Matched by its origin (#1018): no glob covers cwd, so nothing encloses it.
  const matches = matchingEntries(cwd, entries);
  return { selected, matches: matches.length ? matches : [selected] };
};

/** The selected entry, then each enclosing one that also matches cwd, most specific first. */
const chainOf = <T>(
  matched: { selected: T; matches: readonly (T & { glob: string })[] } | null,
): T[] =>
  matched
    ? [
        matched.selected,
        ...matched.matches
          .filter((entry) => entry !== matched.selected)
          .toSorted((a, b) => globSpecificity(b.glob) - globSpecificity(a.glob)),
      ]
    : [];

/**
 * The raw `releaseTracks` of the workspace matching cwd, unvalidated: the
 * runtime reads them leniently (core/release-tracks.ts) so one malformed track
 * is reported instead of disabling every command.
 */
export const resolveRuntimeReleaseTracks = (
  cwd: string,
): { workspace: string; releaseTracks: unknown } | null => {
  const matched = matchRuntimeWorkspace(cwd);
  return matched
    ? {
        workspace: matched.selected.name,
        releaseTracks: matched.selected.releaseTracks,
      }
    : null;
};

type RuntimeEntry = Record<string, unknown> & { name: string };
type GlobEntry = RuntimeEntry & { glob: string };

/**
 * The workspace selected for cwd and the entry a setting comes from: the
 * selected workspace when `has(entry)`, else the nearest enclosing workspace
 * that also matches cwd (a repo workspace nested in `work`). Read leniently:
 * no workspace, or an unreadable workspaces.json, reads as null.
 */
const inheritedSetting = (
  cwd: string,
  dir: string | undefined,
  has: (entry: RuntimeEntry) => boolean,
): { workspace: string; source: RuntimeEntry | null } | null => {
  let matched: ReturnType<typeof matchRuntimeWorkspace>;
  try {
    matched = matchRuntimeWorkspace(cwd, dir);
  } catch (error) {
    unlessStopped(error);
    return null;
  }
  if (!matched) return null;
  return {
    workspace: matched.selected.name,
    source: chainOf(matched).find(has) ?? null,
  };
};

/**
 * The raw `releasePackages` of cwd's workspace, unvalidated, inherited like
 * `changelogPath`: the runtime reads it leniently (core/release-packages.ts).
 */
export const resolveRuntimeReleasePackages = (
  cwd: string,
  dir?: string,
): { workspace: string; releasePackages: unknown } | null => {
  const found = inheritedSetting(cwd, dir, (entry) => entry.releasePackages !== undefined);
  return found?.source
    ? { workspace: found.source.name, releasePackages: found.source.releasePackages }
    : null;
};

/** The language release notes drafts are written in (`releaseNotesLocale`, e.g. es, pt-BR), or null when unset or not a locale. */
export const workspaceReleaseNotesLocale = (cwd: string, dir?: string): string | null => {
  const value = inheritedSetting(cwd, dir, (entry) => entry.releaseNotesLocale !== undefined)
    ?.source?.releaseNotesLocale;
  return typeof value === "string" && LOCALE_RE.test(value) ? value : null;
};

/** Whether `pr merge` deletes the head branch by default: true unless a covering entry sets `deleteBranch: false`. */
export const workspaceDeleteBranch = (cwd: string, dir?: string): boolean =>
  inheritedSetting(cwd, dir, (entry) => typeof entry.deleteBranch === "boolean")?.source
    ?.deleteBranch !== false;

/**
 * Whether commits in cwd's workspace carry the `Workit-Session:` trailer.
 * The selected workspace's own `trailers` wins; unset, it inherits from the
 * nearest enclosing workspace that also matches cwd, and defaults to true.
 * No workspace, or an unreadable workspaces.json, keeps the trailer. `from`
 * names the entry the value came from (null for the default).
 */
export const workspaceTrailers = (
  cwd: string,
  dir?: string,
): { enabled: boolean; workspace: string | null; from: string | null } => {
  const found = inheritedSetting(cwd, dir, (entry) => typeof entry.trailers === "boolean");
  return {
    enabled: found?.source?.trailers !== false,
    workspace: found?.workspace ?? null,
    from: found?.source?.name ?? null,
  };
};

export const CLEANUP_MODES = ["auto", "keep"] as const;
export type CleanupMode = (typeof CLEANUP_MODES)[number];

/**
 * The workspace's `cleanup` mode (default `auto`), inherited like `trailers`.
 * `keep` leaves every worktree, branch and process of finished work in place.
 * A value this version does not know reads as keep (fail closed: nothing is
 * removed on a typo) and is returned as `invalid`; an unreadable
 * workspaces.json reads as auto. `from` names the entry the value came from.
 */
export const workspaceCleanup = (
  cwd: string,
  dir?: string,
): { mode: CleanupMode; from: string | null; invalid?: unknown } => {
  const found = inheritedSetting(cwd, dir, (entry) => entry.cleanup !== undefined);
  const value = found?.source?.cleanup;
  const from = found?.source?.name ?? null;
  if (value === undefined || value === "auto") return { mode: "auto", from };
  return value === "keep" ? { mode: "keep", from } : { mode: "keep", from, invalid: value };
};

export const FANOUT_DEPS_MODES = ["install", "link"] as const;
export type FanoutDepsMode = (typeof FANOUT_DEPS_MODES)[number];

/**
 * The workspace's `fanout.deps` and `fanout.installTimeout` (in ms), each
 * inherited like `trailers`; null when no covering entry sets it. A value this
 * version does not read is skipped (the default applies, never an error) and
 * named in `issues`. `from` names the entry each value came from.
 */
export const workspaceFanoutDeps = (
  cwd: string,
  dir?: string,
): {
  deps: FanoutDepsMode | null;
  installTimeoutMs: number | null;
  from: { deps: string | null; installTimeout: string | null };
  issues: string[];
} => {
  const field = (entry: RuntimeEntry, key: "deps" | "installTimeout"): unknown =>
    (entry.fanout as { deps?: unknown; installTimeout?: unknown } | undefined)?.[key];
  const issues: string[] = [];
  const depsEntry = inheritedSetting(
    cwd,
    dir,
    (entry) => field(entry, "deps") !== undefined,
  )?.source;
  const rawDeps = depsEntry ? field(depsEntry, "deps") : undefined;
  let deps: FanoutDepsMode | null = null;
  if (depsEntry && (FANOUT_DEPS_MODES as readonly unknown[]).includes(rawDeps))
    deps = rawDeps as FanoutDepsMode;
  else if (depsEntry)
    issues.push(
      `workspace ${depsEntry.name} fanout.deps ${JSON.stringify(rawDeps)} is not ${FANOUT_DEPS_MODES.join(" or ")}; ignored`,
    );
  const timeoutEntry = inheritedSetting(
    cwd,
    dir,
    (entry) => field(entry, "installTimeout") !== undefined,
  )?.source;
  const rawTimeout = timeoutEntry ? field(timeoutEntry, "installTimeout") : undefined;
  const parsed = typeof rawTimeout === "string" ? parseDuration(rawTimeout) : null;
  let installTimeoutMs: number | null = null;
  if (timeoutEntry && parsed !== null && parsed > 0) installTimeoutMs = parsed;
  else if (timeoutEntry)
    issues.push(
      `workspace ${timeoutEntry.name} fanout.installTimeout ${JSON.stringify(rawTimeout)} is not a duration such as "90s" or "10m"; ignored`,
    );
  return {
    deps,
    installTimeoutMs,
    from: {
      deps: deps ? (depsEntry?.name ?? null) : null,
      installTimeout: installTimeoutMs === null ? null : (timeoutEntry?.name ?? null),
    },
    issues,
  };
};

/**
 * Whether the live-session guard runs for cwd's workspace (`liveSessionGuard`,
 * default true; inherited like `trailers`). An unreadable workspaces.json
 * keeps it on: the guard itself fails open on any state error.
 */
export const workspaceLiveSessionGuard = (cwd: string, dir?: string): boolean =>
  inheritedSetting(cwd, dir, (entry) => typeof entry.liveSessionGuard === "boolean")?.source
    ?.liveSessionGuard !== false;

/**
 * Whether cwd's workspace is `shared` (#879): a team repo where `pr create`
 * and `pr edit` warn when the PR names Workit. Default false, inherited like
 * `trailers`; an unreadable workspaces.json reads as not shared.
 */
export const workspaceShared = (
  cwd: string,
  dir?: string,
): { enabled: boolean; workspace: string | null } => {
  const found = inheritedSetting(cwd, dir, (entry) => typeof entry.shared === "boolean");
  return { enabled: found?.source?.shared === true, workspace: found?.workspace ?? null };
};

export const DELEGATION_MODES = ["inline-first", "lead-orchestrates"] as const;
export type DelegationMode = (typeof DELEGATION_MODES)[number];

const isDelegation = (value: unknown): value is DelegationMode =>
  (DELEGATION_MODES as readonly unknown[]).includes(value);

/**
 * The workspace's `delegation` mode, default `inline-first`; inherited like
 * `trailers`. A value this version does not know reads as unset.
 */
export const workspaceDelegation = (cwd: string, dir?: string): DelegationMode => {
  const source = inheritedSetting(cwd, dir, (entry) => isDelegation(entry.delegation))?.source;
  return isDelegation(source?.delegation) ? source.delegation : "inline-first";
};

/** A GitHub login as `workit feedback` takes it; anything else reads as unset. */
const feedbackLogin = (value: unknown): string | null => {
  const account = (value as { account?: unknown } | null)?.account;
  return typeof account === "string" && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/u.test(account)
    ? account
    : null;
};

/** The entry cwd's `feedback` comes from (inherited like `trailers`), and whether it is off. */
const feedbackSetting = (cwd: string, dir: string | undefined) => {
  const found = inheritedSetting(cwd, dir, (entry) => entry.feedback !== undefined);
  const value = found?.source?.feedback;
  return { found, value, off: value === "off" };
};

/** Whether `workit feedback` is off for cwd's workspace (#777): its contract line is then hidden. */
export const workspaceFeedbackOff = (cwd: string, dir?: string): boolean =>
  feedbackSetting(cwd, dir).off;

/**
 * `workit feedback` for cwd's workspace (#777): `off` as above, and the login
 * it posts with: the nearest entry's `feedback.account`, else the file's
 * top-level `feedback.account`, else null (the verb then asks for
 * --account). An unreadable workspaces.json reads as on with no account.
 */
export const workspaceFeedback = (
  cwd: string,
  dir?: string,
): { off: boolean; account: string | null; workspace: string | null } => {
  const { found, value, off } = feedbackSetting(cwd, dir);
  const read = readWorkspacesResult(dir);
  const global = read.status === "valid" ? feedbackLogin(read.document?.feedback) : null;
  return {
    off,
    account: off ? null : (feedbackLogin(value) ?? global),
    workspace: found?.workspace ?? null,
  };
};

export const CHANGELOG_MODES = ["off", "update", "create"] as const;
export type ChangelogMode = (typeof CHANGELOG_MODES)[number];
export const DOCS_MODES = ["off", "when-user-facing"] as const;
export type DocsMode = (typeof DOCS_MODES)[number];

const isChangelogMode = (value: unknown): value is ChangelogMode =>
  (CHANGELOG_MODES as readonly unknown[]).includes(value);
const isDocsMode = (value: unknown): value is DocsMode =>
  (DOCS_MODES as readonly unknown[]).includes(value);

export const DEFAULT_CHANGELOG_PATH = "CHANGELOG.md";

/**
 * A repo-relative changelog path in `/` form, or null when `value` is not one
 * (absolute, empty, or climbing out with `..`).
 */
export const changelogPathOf = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const parts = value
    .trim()
    .replaceAll("\\", "/")
    .split("/")
    .filter((part) => part && part !== ".");
  if (!parts.length || value.trim().startsWith("/") || /^[A-Za-z]:/u.test(value.trim()))
    return null;
  return parts.includes("..") ? null : parts.join("/");
};

/** `changelogPath` as a list of valid paths, or null when any entry is invalid. */
export const changelogPathsOf = (value: unknown): string[] | null => {
  const list = Array.isArray(value) ? value : [value];
  const paths = list.map(changelogPathOf).filter((one) => one !== null);
  return list.length && paths.length === list.length ? paths : null;
};

/**
 * The workspace's changelog and docs steps, both default `off`, and where the
 * changelog lives (default CHANGELOG.md); each is inherited like `trailers`. A
 * value this version does not know reads as the default and is named in
 * `issues`, so `grant show` can say why.
 */
export const workspaceChangelog = (
  cwd: string,
  dir?: string,
): {
  changelog: ChangelogMode;
  docs: DocsMode;
  docsPaths?: string[];
  paths: string[];
  pathConfigured: boolean;
  /** The workspace matching cwd, for a `workit workspace set` hint. */
  workspace: string | null;
  issues: string[];
} => {
  const issues: string[] = [];
  const read = <T extends string>(
    key: "changelog" | "docs",
    valid: (value: unknown) => value is T,
    allowed: readonly string[],
  ): T | "off" => {
    const source = inheritedSetting(cwd, dir, (entry) => entry[key] !== undefined)?.source;
    const value = source?.[key];
    if (value === undefined) return "off";
    if (valid(value)) return value;
    issues.push(
      `${key} ${JSON.stringify(value)} in workspace ${source?.name} is not ${allowed.join("|")}; read as off`,
    );
    return "off";
  };
  const pathSource = inheritedSetting(
    cwd,
    dir,
    (entry) => entry.changelogPath !== undefined,
  )?.source;
  const configured = pathSource ? changelogPathsOf(pathSource.changelogPath) : null;
  if (pathSource && !configured)
    issues.push(
      `changelogPath ${JSON.stringify(pathSource.changelogPath)} in workspace ${pathSource.name} is not a repo-relative path or list of them; read as ${DEFAULT_CHANGELOG_PATH}`,
    );
  const docsPathSource = inheritedSetting(
    cwd,
    dir,
    (entry) => entry.docsPaths !== undefined,
  )?.source;
  const configuredDocs = docsPathSource ? changelogPathsOf(docsPathSource.docsPaths) : null;
  if (docsPathSource && !configuredDocs)
    issues.push(
      `docsPaths ${JSON.stringify(docsPathSource.docsPaths)} in workspace ${docsPathSource.name} is not a repo-relative path or list of them; using default user docs`,
    );
  return {
    changelog: read("changelog", isChangelogMode, CHANGELOG_MODES),
    docs: read("docs", isDocsMode, DOCS_MODES),
    ...(configuredDocs ? { docsPaths: configuredDocs } : {}),
    paths: configured ?? [DEFAULT_CHANGELOG_PATH],
    pathConfigured: configured !== null,
    workspace: inheritedSetting(cwd, dir, () => true)?.workspace ?? null,
    issues,
  };
};

/** Whether cwd's workspace sets `changelog: off` itself: unset (or unknown) reads as off, but is no explicit off. */
export const workspaceChangelogExplicitlyOff = (cwd: string, dir?: string): boolean =>
  inheritedSetting(cwd, dir, (entry) => entry.changelog !== undefined)?.source?.changelog === "off";

export const PR_TEMPLATE_MODES = ["auto", "repo", "workit"] as const;
export type PrTemplateMode = (typeof PR_TEMPLATE_MODES)[number];

/**
 * A `prTemplate` value in its stored form: a mode, or a repo-relative `.md`
 * path in `/` form; null for anything else (another word, an absolute path,
 * one climbing out with `..`).
 */
export const prTemplateOf = (value: unknown): string | null => {
  if ((PR_TEMPLATE_MODES as readonly unknown[]).includes(value)) return value as PrTemplateMode;
  const file = changelogPathOf(value);
  return file && file.toLowerCase().endsWith(".md") ? file : null;
};

/**
 * The workspace's `prTemplate` (default `auto`), inherited like `trailers`. A
 * value this version does not know reads as auto and is named in `issues`.
 */
export const workspacePrTemplate = (
  cwd: string,
  dir?: string,
): { setting: string; workspace: string | null; issues: string[] } => {
  const source = inheritedSetting(cwd, dir, (entry) => entry.prTemplate !== undefined)?.source;
  const setting = source ? prTemplateOf(source.prTemplate) : null;
  return {
    setting: setting ?? "auto",
    workspace: inheritedSetting(cwd, dir, () => true)?.workspace ?? null,
    issues:
      source && !setting
        ? [
            `prTemplate ${JSON.stringify(source.prTemplate)} in workspace ${source.name} is not ${PR_TEMPLATE_MODES.join("|")} or a repo-relative .md path; read as auto`,
          ]
        : [],
  };
};

export const TRUNK_CI_MODES = ["required", "if-present"] as const;
export type TrunkCiMode = (typeof TRUNK_CI_MODES)[number];

/** `pr merge` on a head whose CI never reported (#1038): ask the user (default) or merge past it. */
export const UNREPORTED_CHECKS_MODES = ["ask", "allow"] as const;
export type UnreportedChecksMode = (typeof UNREPORTED_CHECKS_MODES)[number];

/**
 * How `workit release tag` treats a trunk tip no CI reports on (default
 * `required`: refused); `if-present` accepts a tip where provably no CI runs,
 * while red or pending CI is still refused. Read from the workspace entry
 * selected for the checkout only, never inherited from an enclosing entry: it
 * lowers a release gate, so it applies to the repositories its entry names. A
 * value this version does not know reads as required and is named in `issues`.
 */
export const workspaceTrunkCi = (
  cwd: string,
  dir?: string,
): { mode: TrunkCiMode; issues: string[] } => {
  let source: RuntimeEntry | undefined;
  try {
    source = matchRuntimeWorkspace(cwd, dir)?.selected;
  } catch (error) {
    unlessStopped(error);
    source = undefined;
  }
  const value = source?.trunkCi;
  if (value === undefined) return { mode: "required", issues: [] };
  if ((TRUNK_CI_MODES as readonly unknown[]).includes(value))
    return { mode: value as TrunkCiMode, issues: [] };
  return {
    mode: "required",
    issues: [
      `trunkCi ${JSON.stringify(value)} in workspace ${source?.name} is not ${TRUNK_CI_MODES.join("|")}; read as required`,
    ],
  };
};

/** The workspace's top-level `releaseTagPrefix`, inherited like `trailers`; undefined when unset. */
export const workspaceReleaseTagPrefix = (cwd: string, dir?: string): string | undefined => {
  const source = inheritedSetting(
    cwd,
    dir,
    (entry) => entry.releaseTagPrefix !== undefined,
  )?.source;
  return typeof source?.releaseTagPrefix === "string" ? source.releaseTagPrefix : undefined;
};

export const RELEASE_NOTES_MODES = ["auto", "off", "review"] as const;
export type ReleaseNotesMode = (typeof RELEASE_NOTES_MODES)[number];

export const isReleaseNotesMode = (value: unknown): value is ReleaseNotesMode =>
  (RELEASE_NOTES_MODES as readonly unknown[]).includes(value);

const tracksOf = (entry: RuntimeEntry): Record<string, Record<string, unknown>> => {
  const tracks = entry.releaseTracks;
  return tracks && typeof tracks === "object" && !Array.isArray(tracks)
    ? (tracks as Record<string, Record<string, unknown>>)
    : {};
};

/** The release notes settings a chain of entries gives: each track's own, and the workspace's. */
type ReleaseNotesSettings = {
  tracks: Record<string, ReleaseNotesMode>;
  own: ReleaseNotesMode | null;
};

/**
 * The release notes settings of a chain (the selected entry, then the
 * enclosing ones, most specific first): the tracks of the nearest entry with
 * any, and the nearest `releaseNotes`. A value this version does not know is
 * passed to `invalid` and reads as unset.
 */
const releaseNotesOfChain = (
  chain: readonly RuntimeEntry[],
  invalid: (value: unknown, where: string) => void = () => {},
): ReleaseNotesSettings => {
  const valid = (value: unknown, where: string): ReleaseNotesMode | null => {
    if (isReleaseNotesMode(value)) return value;
    invalid(value, where);
    return null;
  };
  const trackSource = chain.find((entry) => Object.keys(tracksOf(entry)).length > 0);
  const tracks: Record<string, ReleaseNotesMode> = {};
  for (const [name, config] of Object.entries(trackSource ? tracksOf(trackSource) : {}))
    if (config?.releaseNotes !== undefined) {
      const mode = valid(
        config.releaseNotes,
        `release track ${name} of workspace ${trackSource?.name}`,
      );
      if (mode) tracks[name] = mode;
    }
  const source = chain.find((entry) => entry.releaseNotes !== undefined);
  return { tracks, own: source ? valid(source.releaseNotes, `workspace ${source.name}`) : null };
};

const releaseNotesModeOf = (
  settings: ReleaseNotesSettings,
  track?: string | null,
): { mode: ReleaseNotesMode; from: "track" | "workspace" | "default" } =>
  track && settings.tracks[track]
    ? { mode: settings.tracks[track], from: "track" }
    : settings.own
      ? { mode: settings.own, from: "workspace" }
      : { mode: "auto", from: "default" };

/** `review`, the human release gate, over any other mode; else `mode`. */
const gated = (mode: ReleaseNotesMode, floor: ReleaseNotesMode): ReleaseNotesMode =>
  floor === "review" ? floor : mode;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The `keys` of `value` that are set; `{}` when it is not an object. */
const pickSet = (value: unknown, keys: readonly string[]): Record<string, unknown> =>
  isPlainRecord(value)
    ? Object.fromEntries(
        keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]),
      )
    : {};

const mapRecord = <T>(
  value: Record<string, unknown>,
  map: (item: unknown) => T,
): Record<string, T> =>
  Object.fromEntries(Object.entries(value).map(([name, item]) => [name, map(item)]));

/**
 * The keys of a release track that decide which tags and branches are its
 * line (#1030): its tag namespace, its branches and its strategy.
 */
const TRACK_LINE_KEYS = [
  "tagNamespace",
  "productionBranch",
  "integrationBranch",
  "baseBranch",
  "mergeBackBranches",
  "pullRequestTarget",
  "naming",
  "strategy",
] as const;

/** Every workspace tag prefix an entry names: its own, its branch policy's and each profile's. */
const tagPrefixesOf = (entry: Record<string, unknown>): string[] =>
  [
    entry.releaseTagPrefix,
    pickSet(entry.branchPolicy, ["releaseTagPrefix"]).releaseTagPrefix,
    ...Object.values(isPlainRecord(entry.profiles) ? entry.profiles : {}).map(
      (profile) =>
        pickSet(isPlainRecord(profile) ? profile.branchPolicy : undefined, ["releaseTagPrefix"])
          .releaseTagPrefix,
    ),
  ].flatMap((prefix) => (typeof prefix === "string" ? [prefix.trim()] : []));

/**
 * What maps release tags and branches to an entry's lines (#1030): the
 * workspace tag prefix (`releaseTagPrefix`, the branch policy's, each
 * profile's and `defaultProfile`, which picks one), each release track's
 * TRACK_LINE_KEYS and each release package's tag namespace; with `notes`, its
 * releaseNotes and each track's too. Only the keys the entry sets; undefined
 * when it sets none. The seal holds it with `notes` from version 2, and
 * releaseNotesLowered compares it.
 */
export const releaseLineMapping = (
  entry: unknown,
  notes = false,
): Record<string, unknown> | undefined => {
  if (!isPlainRecord(entry)) return undefined;
  const out: Record<string, unknown> = {};
  if (notes && entry.releaseNotes !== undefined) out.releaseNotes = entry.releaseNotes;
  if (entry.releaseTagPrefix !== undefined) out.releaseTagPrefix = entry.releaseTagPrefix;
  if (entry.defaultProfile !== undefined) out.defaultProfile = entry.defaultProfile;
  const policy = pickSet(entry.branchPolicy, ["releaseTagPrefix"]);
  if (Object.keys(policy).length) out.branchPolicy = policy;
  const profiles = Object.fromEntries(
    Object.entries(isPlainRecord(entry.profiles) ? entry.profiles : {}).flatMap(
      ([name, profile]) => {
        const prefix = pickSet(isPlainRecord(profile) ? profile.branchPolicy : undefined, [
          "releaseTagPrefix",
        ]);
        return Object.keys(prefix).length ? [[name, { branchPolicy: prefix }]] : [];
      },
    ),
  );
  if (Object.keys(profiles).length) out.profiles = profiles;
  const trackKeys: readonly string[] = notes
    ? [...TRACK_LINE_KEYS, "releaseNotes"]
    : TRACK_LINE_KEYS;
  if (entry.releaseTracks !== undefined)
    out.releaseTracks = isPlainRecord(entry.releaseTracks)
      ? mapRecord(entry.releaseTracks, (track) => pickSet(track, trackKeys))
      : entry.releaseTracks;
  if (entry.releasePackages !== undefined)
    out.releasePackages = isPlainRecord(entry.releasePackages)
      ? mapRecord(entry.releasePackages, (pkg) => pickSet(pkg, ["tagNamespace"]))
      : entry.releasePackages;
  return Object.keys(out).length ? out : undefined;
};

/** How a chain maps release tags and branches to its lines, and the modes it gives them. */
type LineView = {
  settings: ReleaseNotesSettings;
  /** Each release track's TRACK_LINE_KEYS (of the tracks the modes come from). */
  tracks: Record<string, Record<string, unknown>>;
  /** Each release package's tag namespace. */
  packages: string[];
  /** Every workspace tag prefix the chain names. */
  prefixes: string[];
};

const lineViewOf = (
  chain: readonly RuntimeEntry[],
  settings: ReleaseNotesSettings = releaseNotesOfChain(chain),
): LineView => {
  const trackSource = chain.find((entry) => Object.keys(tracksOf(entry)).length > 0);
  const packageSource = chain.find((entry) => isPlainRecord(entry.releasePackages));
  const packages = Object.entries(
    (packageSource?.releasePackages ?? {}) as Record<string, unknown>,
  ).map(([name, pkg]) => {
    const namespace = isPlainRecord(pkg) ? pkg.tagNamespace : undefined;
    return typeof namespace === "string" ? namespace.trim() : `${name}@`;
  });
  return {
    settings,
    tracks: trackSource
      ? mapRecord(tracksOf(trackSource), (track) => pickSet(track, TRACK_LINE_KEYS))
      : {},
    packages,
    prefixes: chain.flatMap(tagPrefixesOf),
  };
};

const namespaceOf = (line: Record<string, unknown>): string =>
  typeof line.tagNamespace === "string" ? line.tagNamespace.trim() : "";
const branchesOf = (line: Record<string, unknown>): unknown[] =>
  [line.productionBranch, line.integrationBranch].filter((branch) => typeof branch === "string");
/** Whether two tag namespaces share tags: one is a prefix of the other. */
const overlaps = (a: string, b: string): boolean =>
  a !== "" && b !== "" && (a.startsWith(b) || b.startsWith(a));

/**
 * Whether a reference view (the last seal, or the folder's own entry under
 * WORKIT_WORKSPACE_NAME) keeps `track`'s line, as `current` maps it, at
 * review (#1030): that track, or the workspace line for none, is review
 * there; or `current` moved a line onto tags or branches a review line owns
 * there: a track whose line keys differ now sharing a review track's tag
 * namespace or branches, a package namespace the reference lacks inside a
 * review track's namespace, or a workspace tag prefix the reference lacks
 * that puts the line's tags (a track's namespace plus the prefix) inside a
 * review track's namespace, whether or not the track's own keys changed.
 * Judged per resolved line, so renaming or remapping a track does not lower
 * its tags.
 */
const lineFloor = (ref: LineView, current: LineView, track?: string | null): boolean => {
  if (releaseNotesModeOf(ref.settings, track).mode === "review") return true;
  const reviewLines = Object.entries(ref.tracks)
    .filter(([name]) => releaseNotesModeOf(ref.settings, name).mode === "review")
    .map(([, line]) => line);
  if (!reviewLines.length) return false;
  const review = reviewLines.map(namespaceOf);
  const claimed = (namespace: string) => review.some((owned) => overlaps(owned, namespace));
  const added = current.prefixes.filter((prefix) => !ref.prefixes.includes(prefix));
  /** A new prefix puts tags `<namespace><prefix>…` under a review namespace they were not under. */
  const captured = (namespace: string) =>
    added.some((prefix) =>
      review.some(
        (owned) =>
          owned !== "" && `${namespace}${prefix}`.startsWith(owned) && !namespace.startsWith(owned),
      ),
    );
  if (!track)
    return (
      current.packages.some(
        (namespace) => !ref.packages.includes(namespace) && claimed(namespace),
      ) || captured("")
    );
  const now = current.tracks[track];
  if (!now) return false;
  const moved =
    canonicalJson(now) !== canonicalJson(ref.tracks[track]) &&
    (claimed(namespaceOf(now)) ||
      reviewLines.some((line) =>
        branchesOf(line).some((branch) => branchesOf(now).includes(branch)),
      ));
  return moved || captured(namespaceOf(now));
};

/**
 * The review track of `view` whose tag namespace `tag` starts with (#1030),
 * if any: the gate follows the tag string, so a tag prefix from git config
 * (gitflow.prefix.versiontag), a profile or another entry that resolves a
 * review track's tag to a laxer line does not lower it. A more specific
 * namespace inside it wins when the same view maps it to a track: `resolved`,
 * the namespace of the track the tag resolved to (empty for the workspace
 * line or a package). A review track without a tag namespace ties a line
 * that resolved with none, whose tags read the same, and the stricter wins.
 */
const reviewTrackOfTag = (view: LineView, tag: string, resolved: string): string | null => {
  const nested = (owned: string) =>
    resolved.length > owned.length &&
    resolved.startsWith(owned) &&
    tag.startsWith(resolved) &&
    Object.values(view.tracks).some((line) => namespaceOf(line) === resolved);
  for (const [name, line] of Object.entries(view.tracks)) {
    const owned = namespaceOf(line);
    if (
      (owned === "" ? resolved === "" : tag.startsWith(owned)) &&
      releaseNotesModeOf(view.settings, name).mode === "review" &&
      !nested(owned)
    )
      return name;
  }
  return null;
};

/** A view whose review lines stay review, and what to say when one does; `review` for every line. */
type Floor = { view: LineView | "review"; note: string };

// A function: SEAL_COMMAND comes through the grant-seal cycle, unset while this module loads.
const sealUnblock = (): string =>
  `if the user made this change, ask them to run, in their own terminal: ${SEAL_COMMAND}`;

/**
 * What the account's seal still vouches for at cwd (#1030), none when the
 * file applies as written: no seal, a matching one (a matching version-1 seal
 * never held releaseNotes), or no sealed entry here. A broken version-2 seal
 * gives its last sealed chains (the selected entry's and, with `named`, the
 * folder's own); a broken seal without them (version 1, or a malformed seal)
 * gives review wherever a workspace covers cwd.
 */
const sealedFloors = (
  cwd: string,
  dir: string,
  covered: boolean,
  named: string | null,
): Floor[] => {
  const seal = checkSeal(dir);
  if (seal.state !== "broken") return [];
  const blanket: Floor = {
    view: "review",
    note: `releaseNotes is review here: workspaces.json does not match its seal (${seal.reason}) and the seal holds no releaseNotes to compare, so the release-notes gate stays; ${sealUnblock()}`,
  };
  let chains: RuntimeEntry[][] = [];
  try {
    const sealed = (seal.sealed ?? []) as GlobEntry[];
    chains = [named, ...(named ? [null] : [])]
      .map((name) => chainOf(matchAmong(cwd, sealed, name)))
      .filter((chain) => chain.length > 0);
  } catch (error) {
    unlessStopped(error);
    // Sealed entries that tie here: the gate stays.
    return covered ? [blanket] : [];
  }
  if (seal.version === 2 && seal.sealed)
    return chains.map((chain) => ({
      view: lineViewOf(chain),
      note: `releaseNotes is review here: workspaces.json does not match its seal (${seal.reason}) and review was sealed for this release line, so the release-notes gate stays; ${sealUnblock()}`,
    }));
  return covered || chains.length > 0 ? [blanket] : [];
};

/**
 * The floor `tag` itself sets (#1030): review when it starts with the tag
 * namespace of a review track of the current chain, or of a floor's view (the
 * last seal, the folder's own entry), whatever line it resolved to.
 */
const tagFloor = (
  tag: string,
  track: string | null | undefined,
  current: LineView,
  floors: readonly Floor[],
): Floor | null => {
  const resolved = track ? namespaceOf(current.tracks[track] ?? {}) : "";
  const owner = reviewTrackOfTag(current, tag, resolved);
  if (owner)
    return {
      view: "review",
      note: `releaseNotes is review here: tag ${tag} is under the tag namespace of release track ${owner}, which is review, and the release-notes gate follows the tag whatever line it resolves to (a tag prefix from git config, a profile or another entry does not lower it)`,
    };
  const floor = floors.find(
    (each) => each.view !== "review" && reviewTrackOfTag(each.view, tag, resolved) !== null,
  );
  return floor ? { view: "review", note: floor.note } : null;
};

/**
 * The release notes mode for cwd (default `auto`), inherited like `trailers`:
 * the release track's own `releaseTracks.<track>.releaseNotes` wins over the
 * workspace's `releaseNotes`. A value this version does not know reads as
 * auto and is named in `issues`; `tracks` lists the tracks that override it.
 * `review` also stays wherever a floor holds it (#1030), judged per resolved
 * line (lineFloor): under a seal the file no longer matches, where it was
 * sealed (sealedFloors), so only the user's seal accepts a lowered gate; and
 * under WORKIT_WORKSPACE_NAME, where the folder's own entry has it (the
 * stricter of the two, as grants). With `tag`, a tag under a review track's
 * tag namespace (of the current chain or a floor's view) is review whatever
 * line it resolved to (tagFloor).
 */
export const workspaceReleaseNotes = (
  cwd: string,
  track?: string | null,
  options: {
    dir?: string;
    /** The release tag being published, judged by its string too (reviewTrackOfTag). */
    tag?: string | null;
  } = {},
): {
  mode: ReleaseNotesMode;
  /** Where the mode comes from: the track, the workspace, or the default. */
  from: "track" | "workspace" | "default";
  workspace: string | null;
  /** Tracks that set their own mode. */
  tracks: Record<string, ReleaseNotesMode>;
  issues: string[];
} => {
  const issues: string[] = [];
  const where = options.dir ?? configDir();
  const named = namedWorkspace();
  const match = (name: string | null) => {
    try {
      return matchRuntimeWorkspace(cwd, where, name);
    } catch (error) {
      unlessStopped(error);
      return null; // Unreadable: no workspace.
    }
  };
  const matched = match(named);
  const chain = chainOf(matched);
  const settings = releaseNotesOfChain(chain, (value, at) =>
    issues.push(
      `releaseNotes ${JSON.stringify(value)} in ${at} is not ${RELEASE_NOTES_MODES.join("|")}; read as auto`,
    ),
  );
  const workspace = matched?.selected.name ?? null;
  const own = releaseNotesModeOf(settings, track);
  const floors: Floor[] = [];
  const folder = named ? match(null) : null;
  if (folder && folder.selected.name !== workspace)
    floors.push({
      view: lineViewOf(chainOf(folder)),
      note: `releaseNotes is review here: WORKIT_WORKSPACE_NAME names ${named}, but this folder's own workspace ${folder.selected.name} has review for this release line, and the stricter of the two applies`,
    });
  floors.push(...sealedFloors(cwd, where, matched !== null, named));
  const current = lineViewOf(chain, settings);
  const byTag = options.tag ? tagFloor(options.tag, track, current, floors) : null;
  if (!floors.length && !byTag) return { ...own, workspace, tracks: settings.tracks, issues };
  const floorOf = (name?: string | null) =>
    floors.find((floor) => floor.view === "review" || lineFloor(floor.view, current, name));
  const tracks: Record<string, ReleaseNotesMode> = {};
  const names = new Set([
    ...Object.keys(settings.tracks),
    ...floors.flatMap((floor) =>
      floor.view === "review" ? [] : Object.keys(floor.view.settings.tracks),
    ),
  ]);
  for (const name of names)
    tracks[name] = gated(
      settings.tracks[name] ?? settings.own ?? "auto",
      floorOf(name) ? "review" : "auto",
    );
  const hit = own.mode === "review" ? undefined : (floorOf(track) ?? byTag ?? undefined);
  if (!hit) return { ...own, workspace, tracks, issues };
  issues.push(hit.note);
  const from = hit.view === "review" ? own.from : releaseNotesModeOf(hit.view.settings, track).from;
  return {
    mode: "review",
    from: from === "default" ? (track ? "track" : "workspace") : from,
    workspace,
    tracks,
    issues,
  };
};

/**
 * The entries an entry's folders may inherit from, as workspaceReleaseNotes
 * reads them, judged on globs alone: the entry, then every less specific
 * entry whose glob may share folders with it, most specific first.
 */
const enclosingChain = <T extends { name: string; glob: string }>(
  entry: T,
  entries: readonly T[],
): T[] => {
  const own = globSpecificity(entry.glob);
  return [
    entry,
    ...intersectingEntries(entry.glob, entries)
      .filter((other) => other !== entry && globSpecificity(other.glob) < own)
      .toSorted((a, b) => globSpecificity(b.glob) - globSpecificity(a.glob)),
  ];
};

/** What maps tags and branches to lines along a chain: each entry's releaseLineMapping, by name. */
const chainMapping = (chain: readonly GlobEntry[]): string =>
  canonicalJson(
    chain.flatMap((entry) => {
      const mapping = releaseLineMapping(entry);
      return mapping ? [{ name: entry.name, ...mapping }] : [];
    }),
  );

const hasReview = (settings: ReleaseNotesSettings): boolean =>
  settings.own === "review" || Object.values(settings.tracks).includes("review");

/**
 * Where `next` lowers the release-notes gate of `prev` (#1030), per entry
 * (an entry inherits like workspaceReleaseNotes, over enclosingChain): its
 * mode, for the workspace or a release track, was `review` and is not; or it
 * had any review line and what maps tags and branches to its lines changed
 * (chainMapping: a track's tag namespace or branches, a track or package
 * added or removed, a package namespace, the tag prefix, defaultProfile),
 * since a tag could then resolve off its review line. A removed entry that gated anything
 * counts (its folders may fall to any entry or the defaults), and so does a
 * new entry that lowers what its folders inherited. Raising or keeping it is
 * not listed.
 */
export const releaseNotesLowered = (
  prev: readonly { name: string; glob: string }[],
  next: readonly { name: string; glob: string }[],
): string[] => {
  const before = prev as readonly GlobEntry[];
  const after = next as readonly GlobEntry[];
  const names = [
    ...new Set([...before, ...after].flatMap((entry) => Object.keys(tracksOf(entry)))),
  ];
  const byName = new Map(after.map((entry) => [entry.name, entry]));
  const out: string[] = [];
  const judge = (name: string, was: GlobEntry[], now: GlobEntry[] | null) => {
    const old = releaseNotesOfChain(was);
    const settings = now ? releaseNotesOfChain(now) : null;
    const lowered = (track: string | null) =>
      releaseNotesModeOf(old, track).mode === "review" &&
      (settings === null || releaseNotesModeOf(settings, track).mode !== "review");
    if (now === null || settings === null) {
      if ([null, ...names].some(lowered)) out.push(`${name} (removed)`);
      return;
    }
    const workspace = lowered(null);
    if (workspace) out.push(name);
    for (const track of names)
      if (lowered(track) && (!workspace || releaseNotesModeOf(old, track).from === "track"))
        out.push(`${name} release track ${track}`);
    if (hasReview(old) && chainMapping(was) !== chainMapping(now))
      out.push(`${name} release lines (a tag or branch may move off a review line)`);
  };
  for (const entry of before) {
    const kept = byName.get(entry.name);
    judge(entry.name, enclosingChain(entry, before), kept ? enclosingChain(kept, after) : null);
  }
  const known = new Set(before.map((entry) => entry.name));
  for (const entry of after)
    if (!known.has(entry.name))
      judge(
        `${entry.name} (new)`,
        enclosingChain(entry, [...before, entry]).slice(1),
        enclosingChain(entry, after),
      );
  return out;
};

/**
 * Where `models.roles` and `fanout.tierModels` can come from for cwd, nearest
 * first: the selected workspace, each enclosing one (most specific first),
 * then the global default at the top of workspaces.json. Read leniently: an
 * unreadable file reads as no sources.
 */
export const modelSources = (
  cwd: string,
  dir?: string,
): Array<{
  name: string;
  global: boolean;
  models: unknown;
  tierModels: unknown;
}> => {
  const out: Array<{
    name: string;
    global: boolean;
    models: unknown;
    tierModels: unknown;
  }> = [];
  try {
    const matched = matchRuntimeWorkspace(cwd, dir);
    if (matched) {
      const enclosing = matched.matches
        .filter((entry) => entry !== matched.selected)
        .toSorted((a, b) => globSpecificity(b.glob) - globSpecificity(a.glob));
      for (const entry of [matched.selected, ...enclosing])
        out.push({
          name: entry.name,
          global: false,
          models: entry.models,
          tierModels: (entry.fanout as { tierModels?: unknown } | undefined)?.tierModels,
        });
    }
  } catch {
    // An unreadable or invalid file: no workspace sources.
  }
  try {
    const document: unknown = JSON.parse(
      readFileSync(path.join(dir ?? configDir(), "workspaces.json"), "utf8"),
    );
    if (document && typeof document === "object" && !Array.isArray(document))
      out.push({
        name: "global",
        global: true,
        models: (document as Record<string, unknown>).models,
        tierModels: undefined,
      });
  } catch {
    // No global default.
  }
  return out;
};

export const hostFamily = (host: string): string => host.replace(/_(?:cli|desktop|t3)$/u, "");

const TIER_KEYS = new Set(["mundane", "standard", "hard"]);
/**
 * The host keys a per-host model value takes (`fanout.tierModels`,
 * `models.roles`). cursor and pi are retired hosts, accepted so an older
 * config still parses.
 */
export const MODEL_HOST_KEYS = [
  "claude_code",
  "opencode",
  "codex",
  "codex_cli",
  "codex_desktop",
  "antigravity",
  "antigravity_cli",
  "antigravity_t3",
  "t3code",
  "cursor",
  "pi",
  "default",
] as const;
const TIER_HOSTS = new Set<string>(MODEL_HOST_KEYS);

/**
 * What `fanout.tierModels` in cwd's workspaces holds that Workit ignores: an
 * unknown tier or host key, or a value that is not a model name. Read
 * leniently (each one is skipped, never an error); `workit grant show`
 * reports them.
 */
export const workspaceTierModelIssues = (cwd: string, dir?: string): string[] => {
  let matched: ReturnType<typeof matchRuntimeWorkspace>;
  try {
    matched = matchRuntimeWorkspace(cwd, dir);
  } catch (error) {
    unlessStopped(error);
    return [];
  }
  const issues: string[] = [];
  for (const entry of matched?.matches ?? []) {
    const models = (entry.fanout as { tierModels?: unknown } | undefined)?.tierModels;
    if (models === undefined) continue;
    const where = `workspace ${entry.name} fanout.tierModels`;
    if (!models || typeof models !== "object" || Array.isArray(models)) {
      issues.push(`${where} is not an object; ignored`);
      continue;
    }
    for (const [tier, value] of Object.entries(models)) {
      if (!TIER_KEYS.has(tier)) issues.push(`${where}.${tier}: unknown tier; ignored`);
      else if (typeof value === "string") {
        if (!value.trim()) issues.push(`${where}.${tier}: empty model name; ignored`);
      } else if (!value || typeof value !== "object" || Array.isArray(value))
        issues.push(`${where}.${tier}: not a model name or a per-host object; ignored`);
      else
        for (const [host, model] of Object.entries(value)) {
          if (!TIER_HOSTS.has(host)) issues.push(`${where}.${tier}.${host}: unknown host; ignored`);
          else if (typeof model !== "string" || !model.trim())
            issues.push(`${where}.${tier}.${host}: not a model name; ignored`);
        }
    }
  }
  return issues;
};

const resolveRuntimeWorkspaceCandidate = (
  cwd: string,
  kind: RuntimeWorkspacePolicy,
): RuntimeWorkspaceCandidate | null => {
  const matched = matchRuntimeWorkspace(cwd);
  if (!matched) return null;
  const { file, selected } = matched;
  const policy = runtimeWorkspacePolicySchema(kind).safeParse(selected);
  if (!policy.success) {
    const detail = policy.error.issues
      .map((issue) => `${issue.path.map(String).join(".") || "workspace"}: ${issue.message}`)
      .join("; ");
    throw new WorkspaceConfigError(`${file} has invalid ${kind} policy configuration: ${detail}`);
  }
  return policy.data as RuntimeWorkspaceCandidate;
};

export const resolveRuntimeWorkspacePolicy = (
  cwd: string,
  kind: RuntimeWorkspacePolicy,
  requestedProfile?: string,
): {
  policy: WorkspaceBranchPolicy | WorkspaceCommitPolicy | undefined;
  source: string;
} => {
  const candidate = resolveRuntimeWorkspaceCandidate(cwd, kind);
  if (!candidate) return { policy: undefined, source: "user-default" };
  const key = kind === "branch" ? "branchPolicy" : "commitPolicy";
  const profileName = requestedProfile?.trim() || candidate.defaultProfile;
  if (
    candidate.defaultProfile &&
    !Object.hasOwn(candidate.profiles ?? {}, candidate.defaultProfile)
  )
    throw new WorkspaceConfigError(
      `workspace ${JSON.stringify(candidate.name)} has no profile ${JSON.stringify(candidate.defaultProfile)}`,
    );
  const profile = profileName ? candidate.profiles?.[profileName] : undefined;
  if (profileName && !profile)
    throw new WorkspaceConfigError(
      `workspace ${JSON.stringify(candidate.name)} has no profile ${JSON.stringify(profileName)}`,
    );
  const profilePolicy = profile?.[key] as WorkspaceBranchPolicy | WorkspaceCommitPolicy | undefined;
  const workspacePolicy = candidate[key];
  return {
    policy: profilePolicy ?? workspacePolicy,
    source: profilePolicy
      ? `profile:${profileName}`
      : workspacePolicy
        ? `workspace:${candidate.name}`
        : "user-default",
  };
};

export const resolveWorkspaceProfile = (
  workspace: WorkspaceConfig,
  requestedProfile?: string,
): WorkspaceProfileResolution => {
  const profileName = requestedProfile ?? workspace.defaultProfile ?? null;
  const profile = profileName ? workspace.profiles?.[profileName] : undefined;
  if (profileName && !profile) {
    return {
      status: "invalid",
      error: `workspace ${JSON.stringify(workspace.name)} has no profile ${JSON.stringify(profileName)}`,
    };
  }
  const effectiveWorkspace = profile
    ? {
        ...workspace,
        ...(profile.branchPolicy ? { branchPolicy: profile.branchPolicy } : {}),
        ...(profile.commitPolicy ? { commitPolicy: profile.commitPolicy } : {}),
      }
    : workspace;
  return {
    status: "resolved",
    profileName,
    workspace: effectiveWorkspace,
    provenance: {
      branchPolicy: profile?.branchPolicy
        ? `profile:${profileName}`
        : workspace.branchPolicy
          ? `workspace:${workspace.name}`
          : "user-default",
      commitPolicy: profile?.commitPolicy
        ? `profile:${profileName}`
        : workspace.commitPolicy
          ? `workspace:${workspace.name}`
          : "user-default",
    },
  };
};

export const resolveWorkspacePolicy = (
  config: ToolkitConfig,
  workspace: WorkspaceConfig | null,
  profileName?: string,
  /** The preset the checkout's branches imply, used when no policy is configured. */
  repoPreset?: () => BranchPreset | null,
): WorkspacePolicyResolution | { status: "invalid"; error: string } => {
  const selected = workspace
    ? resolveWorkspaceProfile(workspace, profileName)
    : {
        status: "resolved" as const,
        profileName: null,
        workspace: null,
        provenance: {
          branchPolicy: "user-default",
          commitPolicy: "user-default",
        },
      };
  if (selected.status === "invalid") return selected;
  return {
    status: "resolved",
    workspace: selected.workspace,
    profileName: selected.profileName,
    branchPolicy: resolveConfiguredBranchPolicy(config, selected.workspace, repoPreset),
    commitPolicy: resolveConfiguredCommitPolicy(config, selected.workspace),
    provenance: selected.provenance,
  };
};

export const selectReleaseTrack = (
  workspace: WorkspaceConfig,
  requestedTrack?: string,
): ReleaseTrackSelection => {
  const tracks = workspace.releaseTracks ?? {};
  const choices = Object.keys(tracks).toSorted();
  if (requestedTrack === undefined) {
    if (choices.length === 0) return { status: "not_configured" };
    if (choices.length > 1) return { status: "choice_required", choices };
    const name = choices[0];
    return { status: "selected", name, track: tracks[name] };
  }
  if (!Object.hasOwn(tracks, requestedTrack)) {
    return {
      status: "invalid",
      error: `workspace ${JSON.stringify(workspace.name)} has no release track ${JSON.stringify(requestedTrack)}`,
    };
  }
  return {
    status: "selected",
    name: requestedTrack,
    track: tracks[requestedTrack],
  };
};

/**
 * The workspace default target before release tracks: the one computation
 * vcsConfig, `workit doctor` and `workit grant show` share (CA-05/CA-02).
 * Explicit workspace vcs.defaultTargetBranch wins; a workspace with its own
 * branchPolicy uses its preset's default (gitflow -> develop, github-flow ->
 * main, trunk-based -> master); otherwise the global vcs.json
 * `defaultTargetBranch` (`globalDefault`), else the effective preset's.
 */
export function workspaceDefaultTarget(cwd: string, globalDefault: unknown): string {
  const ws = resolveRuntimeWorkspaceVcs(cwd);
  const wp = (ws?.branchPolicy ?? {}) as Record<string, unknown>;
  const hasWorkspacePolicy = typeof wp.preset === "string" && Object.hasOwn(PRESETS, wp.preset);
  const selected = resolveRuntimeWorkspacePolicy(
    cwd,
    "branch",
    process.env.WORKIT_PROFILE?.trim() || undefined,
  );
  const policyDefault = resolveConfiguredBranchPolicy(
    readConfig(),
    selected.policy ? { branchPolicy: selected.policy as WorkspaceBranchPolicy } : null,
    () => repoBranchPreset(cwd),
  ).defaultTargetBranch;
  return String(
    (ws?.vcs as { defaultTargetBranch?: unknown } | undefined)?.defaultTargetBranch ??
      (hasWorkspacePolicy ? policyDefault : (globalDefault ?? policyDefault)) ??
      "develop",
  );
}
