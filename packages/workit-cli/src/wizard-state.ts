import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  mergePreset,
  readConfig,
  type BranchPreset,
  type ToolkitConfig,
} from "@workit-dev/core/src/core/config.ts";
import type {
  WorkspaceBranchPolicy,
  WorkspaceConfig,
} from "@workit-dev/core/src/core/workspaces.ts";
import {
  CHANGELOG_MODES,
  DOCS_MODES,
  PR_TEMPLATE_MODES,
  RELEASE_NOTES_MODES,
  readWorkspacesResult,
  validateWorkspaceGlob,
} from "@workit-dev/core/src/core/workspaces.ts";
import {
  parseList,
  setWorkspaceEditorValue,
  setProfileEditorValue,
  setTrackEditorValue,
  createReleaseTrack,
  validateBaseUrl,
  validateLocale,
  type VcsProvider,
  type ProfileEditorField,
  type TrackEditorField,
} from "./logic";

// Sequential in-memory wizard state machine (WZ-01-WZ-03, WZ-07, WZ-11). All
// draft transitions live here as pure reducer transitions; the screens render
// exactly one Ink control for the active screen and dispatch. Filesystem
// application is deliberately absent: nothing is written before Apply, and
// Apply itself only produces a draft for later application (Tasks 13-14).

export type WizardMode = "defaults" | "custom";

export type EditableStepScreen =
  | "platforms"
  | "locale"
  | "branchPreset"
  | "issueTracker"
  | "vcs"
  | "basePath"
  | "workspaces"
  | "branchPolicy"
  | "project";

export type WizardScreen =
  | "start"
  | "platforms"
  | "locale"
  | "localeOther"
  | "branchPreset"
  | "branchAllowed"
  | "branchProtected"
  | "issueTracker"
  | "youtrack"
  | "vcs"
  | "basePath"
  | "workspaces"
  | "workspaceName"
  | "workspaceGlob"
  | "workspaceProvider"
  | "workspaceAdvanced"
  | "workspaceAdvancedValue"
  | "globalCommitPolicy"
  | "globalCommitPattern"
  | "branchPolicy"
  | "branchPolicyDevelop"
  | "project"
  | "summary"
  | "changeStep"
  | "exit";

// Shape of detectBranchPolicy's return (branch-policy.ts): a proposal the
// wizard shows and, when accepted, applies byte-identically to the host action.
export type BranchPolicyProposal = {
  preset: BranchPreset;
  developBranch: string | null;
  integration: "pr" | "merge";
  protected: string[];
  allowed: string[];
  prefixes: {
    feature: string;
    bugfix: string;
    release: string;
    hotfix: string;
  };
};

type IssueTracker = "youtrack" | "github" | "gitlab" | "none";

export type SetupValues = {
  platforms: string[];
  locale: string;
  branchPreset: BranchPreset;
  branchAllowed: string;
  branchProtected: string;
  /** Global commit convention; workspace overrides remain independent. */
  commitPolicy: ToolkitConfig["commitPolicy"];
  /** Where issues live: YouTrack scaffolds youtrack.json, GitHub Issues links
   *  new workspaces via WorkspaceConfig.issues, GitLab Issues reads via the
   *  vcs gitlab token, none skips all three. */
  issueTracker: IssueTracker;
  baseUrl: string;
  /** D-06: the workspace root every derived path uses. Seeded from
   *  WORKIT_WORKSPACE_ROOT; otherwise the basePath prompt fills it in. */
  basePath: string;
  vcsProvider: VcsProvider | "skip";
  workspaces: WorkspaceConfig[];
  /** The file revision `workspaces` was read at. */
  workspacesRevision?: string;
  applyProject: boolean;
  /** Accepted branch-policy proposal (set when the branchPolicy screen was
   *  accepted, undefined when skipped or the repo was not a git repo). */
  branchPolicy?: WorkspaceBranchPolicy;
  /** The detected proposal shown by the branchPolicy screen. */
  branchPolicyDetected?: BranchPolicyProposal | undefined;
};

export type WizardDraft = {
  screen: WizardScreen;
  /** Whether the user took the one-key default path or chose step-by-step setup. */
  mode: WizardMode;
  /** When true, finishing the jumped-to step returns straight to the summary screen. */
  returnToSummary: boolean;
  /** Values snapshot taken when jumping from Change a step, restored if the user backs out. */
  returnSnapshot?: SetupValues;
  values: SetupValues;
  errors: Record<string, string>;
  cancelled: boolean;
  /** Workspace entry being added/edited; null when the add/edit flow is idle. */
  workspaceDraft: WorkspaceConfig | null;
  workspaceEditorField?: import("./logic").WorkspaceEditorField;
  /** Index of the entry being edited; null when adding a new entry. */
  workspaceIndex: number | null;
};

export type WizardAction =
  | { type: "set"; field: "platforms"; value: string[] }
  | { type: "set"; field: "branchPreset"; value: string }
  | { type: "set"; field: "vcsProvider"; value: string }
  | { type: "set"; field: "issueTracker"; value: string }
  | { type: "set"; field: "applyProject"; value: boolean }
  | { type: "globalCommitOpen" }
  | { type: "globalCommitEditPattern" }
  | { type: "globalCommitPreset"; value: string }
  | { type: "globalCommitPattern"; value: string }
  | { type: "globalCommitPatternDone" }
  | { type: "set"; field: "branchPolicyDetected"; value: BranchPolicyProposal }
  | { type: "set"; field: "branchPolicy"; value: BranchPolicyProposal }
  | { type: "set"; field: "branchPolicyIntegration"; value: "pr" | "merge" }
  | { type: "set"; field: "branchPolicyDevelop"; value: string }
  | {
      type: "set";
      field: "locale" | "branchAllowed" | "branchProtected" | "baseUrl" | "basePath";
      value: string;
    }
  | { type: "pickOther" }
  | { type: "workspaceAdd" }
  | { type: "workspaceAddCurrent"; path: string }
  | { type: "workspaceEdit"; index: number }
  | { type: "workspaceAdvancedOpen"; index: number }
  | { type: "workspaceRemove"; index: number }
  | { type: "workspaceDraftName"; value: string }
  | { type: "workspaceDraftGlob"; value: string }
  | { type: "workspaceDraftProvider"; value: string }
  | {
      type: "workspaceAdvancedSelect";
      field: import("./logic").WorkspaceEditorField;
    }
  | {
      type: "workspaceAdvancedSet";
      field: import("./logic").WorkspaceEditorField;
      value: string;
    }
  | {
      type: "workspaceStepSet";
      key: "changelog" | "docs" | "prTemplate" | "releaseNotes";
      value: string;
    }
  | { type: "workspaceProfileCreate"; name: string }
  | { type: "workspaceProfileDelete"; name: string }
  | { type: "workspaceProfileDefault"; name: string }
  | {
      type: "workspaceProfileSet";
      name: string;
      field: ProfileEditorField;
      value: string;
    }
  | { type: "workspaceTrackCreate"; name: string }
  | { type: "workspaceTrackDelete"; name: string }
  | {
      type: "workspaceTrackSet";
      name: string;
      field: TrackEditorField;
      value: string;
    }
  | { type: "chooseMode"; mode: WizardMode }
  | { type: "openChangeStep" }
  | { type: "jumpToStep"; screen: EditableStepScreen }
  | { type: "branchPolicyClear" }
  | { type: "workspaceSave" }
  | { type: "branchPolicyEditDevelop" }
  | { type: "next" }
  | { type: "back" }
  | { type: "cancel" }
  | { type: "apply" };

const NEXT: Record<WizardScreen, WizardScreen | null> = {
  start: "platforms",
  platforms: "locale",
  locale: "branchPreset",
  localeOther: "branchPreset",
  branchPreset: "branchAllowed",
  branchAllowed: "branchProtected",
  branchProtected: "issueTracker",
  issueTracker: "youtrack",
  youtrack: "vcs",
  vcs: "basePath",
  basePath: "workspaces",
  workspaces: "branchPolicy",
  workspaceName: "workspaceGlob",
  workspaceGlob: "workspaceProvider",
  workspaceProvider: null,
  workspaceAdvanced: null,
  workspaceAdvancedValue: null,
  globalCommitPolicy: null,
  globalCommitPattern: null,
  branchPolicy: "project",
  branchPolicyDevelop: "branchPolicy",
  project: "summary",
  summary: null,
  changeStep: null,
  exit: null,
};

const PREV: Record<WizardScreen, WizardScreen | null> = {
  start: null,
  platforms: "start",
  locale: "platforms",
  localeOther: "locale",
  branchPreset: "locale",
  branchAllowed: "branchPreset",
  branchProtected: "branchAllowed",
  issueTracker: "branchProtected",
  youtrack: "issueTracker",
  vcs: "youtrack",
  basePath: "vcs",
  workspaces: "basePath",
  workspaceName: "workspaces",
  workspaceGlob: "workspaceName",
  workspaceProvider: "workspaceGlob",
  workspaceAdvanced: "workspaces",
  workspaceAdvancedValue: "workspaceAdvanced",
  globalCommitPolicy: "workspaces",
  globalCommitPattern: "globalCommitPolicy",
  branchPolicy: "workspaces",
  branchPolicyDevelop: "branchPolicy",
  project: "branchPolicy",
  summary: "project",
  changeStep: "summary",
  exit: null,
};

const CONTINUE_IN_STEP: ReadonlySet<WizardScreen> = new Set([
  "branchAllowed",
  "workspaceName",
  "workspaceGlob",
  "branchPolicyDevelop",
]);

const SUB_SCREENS: ReadonlySet<WizardScreen> = new Set([
  "localeOther",
  "branchAllowed",
  "branchProtected",
  "youtrack",
  "workspaceName",
  "workspaceGlob",
  "workspaceProvider",
  "workspaceAdvanced",
  "workspaceAdvancedValue",
  "globalCommitPolicy",
  "globalCommitPattern",
  "branchPolicyDevelop",
]);

const skipsCustomBranch = (screen: WizardScreen, preset: BranchPreset): boolean =>
  (screen === "branchAllowed" || screen === "branchProtected") && preset !== "custom";

// Task 5: the YouTrack base-url screen only exists when the tracker is
// YouTrack — mirrors skipsCustomBranch so none/github skip it in both
// directions (NEXT walks over it, PREV walks back over it).
const skipsYoutrack = (screen: WizardScreen, tracker: IssueTracker): boolean =>
  screen === "youtrack" && tracker !== "youtrack";

// D-06: skip the basePath screen only when WORKIT_WORKSPACE_ROOT pins it from
// the environment. When unset, the screen stays reachable in both directions so
// the user can inspect or change the inferred workspace root before applying.
const skipsBasePath = (screen: WizardScreen, env: NodeJS.ProcessEnv = process.env): boolean =>
  screen === "basePath" && Boolean(env.WORKIT_WORKSPACE_ROOT?.trim());

// D-06 resolution order (CA-06): WORKIT_WORKSPACE_ROOT env wins, then the
// prompted/inferred path.
export function resolveBasePath(
  values: Pick<SetupValues, "basePath">,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return env.WORKIT_WORKSPACE_ROOT?.trim() || values.basePath.trim();
}

// D-06: the prompt refuses to advance without an existing absolute directory.
// A stat-based directory check (not existsSync) so a file at the path — e.g.
// /etc/passwd — is rejected here instead of failing confusingly at Apply.
const isDirectory = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

const safeRealpath = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

const samePath = (a: string, b: string): boolean => a === b || safeRealpath(a) === safeRealpath(b);

const findGitRoot = (start: string): string | null => {
  let dir = path.resolve(start);
  while (true) {
    if (existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
};

const isEntryDirectory = (
  parent: string,
  entry: { name: string; isDirectory(): boolean; isSymbolicLink(): boolean },
): boolean =>
  entry.isDirectory() || (entry.isSymbolicLink() && isDirectory(path.join(parent, entry.name)));

const hasGitRepoChild = (dir: string): boolean => {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      if (isEntryDirectory(dir, entry) && existsSync(path.join(dir, entry.name, ".git")))
        return true;
    }
  } catch {
    return false;
  }
  return false;
};

const COMMON_PROJECT_DIRS = [
  "projects",
  "code",
  "src",
  "dev",
  "workspace",
  "workspaces",
  "work",
  "repos",
] as const;

const matchingSubdirs = (parent: string): string[] => {
  let entries: { name: string; isDirectory(): boolean; isSymbolicLink(): boolean }[];
  try {
    entries = readdirSync(parent, { withFileTypes: true });
  } catch {
    return [];
  }
  const byLower = new Map<string, string>();
  for (const entry of entries) {
    if (!isEntryDirectory(parent, entry)) continue;
    const lower = entry.name.toLowerCase();
    if (!byLower.has(lower)) byLower.set(lower, path.join(parent, entry.name));
  }
  const found: string[] = [];
  for (const name of COMMON_PROJECT_DIRS) {
    const match = byLower.get(name);
    if (match) found.push(match);
  }
  return found;
};

const commonHomeProjectDir = (home: string): string | null => {
  const candidates = matchingSubdirs(home);
  try {
    const docs = readdirSync(home, { withFileTypes: true }).find(
      (entry) => isEntryDirectory(home, entry) && entry.name.toLowerCase() === "documents",
    );
    if (docs) candidates.push(...matchingSubdirs(path.join(home, docs.name)));
  } catch {
    // Home unreadable — fall back below.
  }
  if (candidates.length === 0) return null;
  return candidates.find(hasGitRepoChild) ?? candidates[0];
};

/**
 * Derive a sensible default workspace root:
 * 1. Explicit `WORKIT_WORKSPACE_ROOT` env var (when non-whitespace).
 * 2. Parent of the current git repository when running inside one (ignoring
 *    a dotfiles `~/.git` repo directly in `home` so we never climb to `/Users`).
 * 3. `cwd` itself when it directly holds git repositories.
 * 4. Common existing project directory under `home` (`~/projects`, `~/code`,
 *    `~/src`, `~/dev`, `~/workspace`, `~/Documents/projects`, …) when running
 *    from `home` or the filesystem root, preferring one with git repos.
 * 5. `cwd` (if an existing directory), else `home`.
 */
export function inferWorkspaceRoot(
  opts: { cwd?: string; home?: string; env?: NodeJS.ProcessEnv } = {},
): string {
  const env = opts.env ?? process.env;
  const fromEnv = env.WORKIT_WORKSPACE_ROOT?.trim();
  if (fromEnv) return fromEnv;
  const resolvedCwd = path.resolve(opts.cwd ?? process.cwd());
  const rawHome = opts.home ?? env.HOME ?? env.USERPROFILE ?? os.homedir();
  const resolvedHome = rawHome ? path.resolve(rawHome) : "";
  const gitRoot = findGitRoot(resolvedCwd);
  if (gitRoot && (!resolvedHome || !samePath(gitRoot, resolvedHome))) {
    const parent = path.dirname(gitRoot);
    if (parent !== gitRoot && parent !== path.parse(parent).root && isDirectory(parent)) {
      return parent;
    }
    return gitRoot;
  }
  if (isDirectory(resolvedCwd) && hasGitRepoChild(resolvedCwd)) return resolvedCwd;
  const isAtHomeOrRoot =
    (resolvedHome !== "" && samePath(resolvedCwd, resolvedHome)) ||
    resolvedCwd === path.parse(resolvedCwd).root;
  if (isAtHomeOrRoot && resolvedHome && isDirectory(resolvedHome)) {
    const common = commonHomeProjectDir(resolvedHome);
    if (common) return common;
  }
  if (isDirectory(resolvedCwd)) return resolvedCwd;
  if (resolvedHome && isDirectory(resolvedHome)) return resolvedHome;
  return "";
}

const basePathMessage = (value: string): string | null => {
  const p = value.trim();
  if (!p) return "workspace root path is required";
  return !path.isAbsolute(p) || !isDirectory(p)
    ? `invalid workspace root "${p}" — enter an existing absolute directory`
    : null;
};

// CA-06: the branch-policy screens only exist when the resolution root is a git
// repo (a detected convention is meaningless otherwise). Only the branchPolicy
// hop is gated — "project" is reached via that hop, never skipped itself — so a
// non-git repo keeps the exact prior flow (workspaces ↔ project directly).
// existsSync (not isDirectory): .git is a plain file in linked worktrees.
const skipsBranchPolicy = (screen: WizardScreen, basePath: string): boolean =>
  (screen === "branchPolicy" || screen === "branchPolicyDevelop") &&
  !existsSync(path.join(basePath, ".git"));

function nextScreen(
  screen: WizardScreen,
  preset: BranchPreset,
  tracker: IssueTracker,
  basePath: string,
): WizardScreen {
  let next = NEXT[screen];
  while (
    next &&
    (skipsCustomBranch(next, preset) ||
      skipsBranchPolicy(next, basePath) ||
      skipsYoutrack(next, tracker) ||
      skipsBasePath(next))
  )
    next = NEXT[next];
  return next ?? screen;
}

function prevScreen(
  screen: WizardScreen,
  preset: BranchPreset,
  tracker: IssueTracker,
  basePath: string,
): WizardScreen {
  let prev = PREV[screen];
  while (
    prev &&
    (skipsCustomBranch(prev, preset) ||
      skipsBranchPolicy(prev, basePath) ||
      skipsYoutrack(prev, tracker) ||
      skipsBasePath(prev))
  )
    prev = PREV[prev];
  return prev ?? screen;
}

function validateScreen(draft: WizardDraft): { field: string; message: string } | null {
  const { screen, values } = draft;
  switch (screen) {
    case "platforms":
      return values.platforms.length > 0
        ? null
        : {
            field: "platforms",
            message: "Select at least one platform to continue.",
          };
    // WZ-07: the select screens can carry an empty value only when the custom
    // (Other) input was cleared before walking back — block committing it.
    case "locale":
      return values.locale.trim() ? null : { field: "locale", message: "locale is required" };
    case "localeOther": {
      const error = validateLocale(values.locale);
      return error ? { field: "locale", message: error } : null;
    }
    case "branchAllowed":
      return parseList(values.branchAllowed).length > 0
        ? null
        : {
            field: "branchAllowed",
            message: "at least one allowed branch pattern is required",
          };
    case "branchProtected":
      return parseList(values.branchProtected).length > 0
        ? null
        : {
            field: "branchProtected",
            message: "at least one protected branch name is required",
          };
    case "youtrack": {
      // WZ-04: YouTrack is optional — an empty base URL means "skip this
      // integration" and produces no youtrack mutations in the preview.
      if (values.baseUrl.trim() === "") return null;
      const error = validateBaseUrl(values.baseUrl);
      return error ? { field: "baseUrl", message: error } : null;
    }
    case "basePath": {
      const message = basePathMessage(values.basePath);
      return message ? { field: "basePath", message } : null;
    }
    case "workspaceName":
      return (draft.workspaceDraft?.name ?? "").trim()
        ? null
        : { field: "workspaceName", message: "workspace name is required" };
    case "workspaceGlob": {
      const glob = (draft.workspaceDraft?.glob ?? "").trim();
      if (!glob)
        return {
          field: "workspaceGlob",
          message: "workspace pattern is required",
        };
      const v = validateWorkspaceGlob(glob);
      return v.ok ? null : { field: "workspaceGlob", message: v.error };
    }
    default:
      return null;
  }
}

// Guarded decodes for reducer-set string fields (Task 12 advisory): an unknown
// value falls back to the draft's current value instead of being `as`-cast.
const decodeBranchPreset = (value: string, fallback: BranchPreset): BranchPreset =>
  value === "gitflow" || value === "github-flow" || value === "trunk-based" || value === "custom"
    ? value
    : fallback;

const decodeVcsProvider = (value: string, fallback: VcsProvider | "skip"): VcsProvider | "skip" =>
  value === "gitlab" || value === "github" || value === "skip" ? value : fallback;

const decodeIssueTracker = (value: string, fallback: IssueTracker): IssueTracker =>
  value === "youtrack" || value === "github" || value === "gitlab" || value === "none"
    ? value
    : fallback;

function setTextValue(
  draft: WizardDraft,
  field: "locale" | "branchAllowed" | "branchProtected" | "baseUrl" | "basePath",
  value: string,
): WizardDraft {
  const message =
    field === "locale"
      ? validateLocale(value)
      : field === "branchAllowed"
        ? parseList(value).length > 0
          ? null
          : "at least one allowed branch pattern is required"
        : field === "branchProtected"
          ? parseList(value).length > 0
            ? null
            : "at least one protected branch name is required"
          : field === "basePath"
            ? basePathMessage(value)
            : value.trim() === ""
              ? null
              : validateBaseUrl(value);
  // D-02: an unchanged value whose validation message is also unchanged is a
  // no-op — return the same draft so useReducer bails out instead of re-rendering
  // the control and re-firing its onChange (the update-depth feedback loop).
  if (
    draft.values[field] === value &&
    (draft.errors[field] ?? undefined) === (message ?? undefined)
  ) {
    return draft;
  }
  const errors = { ...draft.errors };
  if (message) errors[field] = message;
  else delete errors[field];
  const values: SetupValues =
    field === "basePath" && draft.values.basePath !== value
      ? {
          ...draft.values,
          basePath: value,
          branchPolicyDetected: undefined,
          branchPolicy: undefined,
        }
      : { ...draft.values, [field]: value };
  return { ...draft, values, errors };
}

export function createInitialDraft(
  config: ToolkitConfig = readConfig(),
  // Auto-detect seeding: runInit passes the detected platforms so the
  // start and platforms screens open preselected; empty by default keeps tests hermetic.
  opts: { platforms?: string[]; cwd?: string; home?: string; env?: NodeJS.ProcessEnv } = {},
): WizardDraft {
  // RL-02/CA-23: the draft's allowed/protected values always derive from the
  // preset (one shared merge), never from divergent persisted values.
  const policy = mergePreset(config.branchPolicy.preset, {}, config);
  const workspaces = readWorkspacesResult();
  return {
    screen: "start",
    mode: "defaults",
    returnToSummary: false,
    values: {
      platforms: opts.platforms ?? [],
      locale: config.locale,
      branchPreset: config.branchPolicy.preset,
      branchAllowed: policy.allowed.join(", "),
      branchProtected: policy.protected.join(", "),
      commitPolicy: { ...config.commitPolicy },
      // WZ-04/CA-14: no organization-specific default base URL — empty means
      // the YouTrack integration is not selected.
      baseUrl: "",
      // D-06: env root wins; otherwise infer a sensible default workspace root
      // so one-key defaults and the workspace root prompt start ready.
      basePath: inferWorkspaceRoot({ cwd: opts.cwd, home: opts.home, env: opts.env }),
      issueTracker: "youtrack",
      // No silent provider default: "skip" is an explicit configure-later
      // choice, never an assumed host.
      vcsProvider: "skip",
      workspaces: workspaces.entries,
      // Apply refuses when the file changed since: a grant lowered meanwhile stays lowered.
      workspacesRevision: workspaces.revision,
      applyProject: false,
    },
    errors: {},
    cancelled: false,
    workspaceDraft: null,
    workspaceIndex: null,
  };
}

export function reducer(draft: WizardDraft, action: WizardAction): WizardDraft {
  switch (action.type) {
    case "set":
      switch (action.field) {
        case "platforms":
          // D-02: ordered element equality — the same selection is a no-op.
          if (isDeepStrictEqual(action.value, draft.values.platforms)) return draft;
          return {
            ...draft,
            values: { ...draft.values, platforms: action.value },
          };
        case "branchPreset": {
          const next = decodeBranchPreset(action.value, draft.values.branchPreset);
          if (next === draft.values.branchPreset) return draft;
          return { ...draft, values: { ...draft.values, branchPreset: next } };
        }
        case "vcsProvider": {
          const next = decodeVcsProvider(action.value, draft.values.vcsProvider);
          if (next === draft.values.vcsProvider) return draft;
          return { ...draft, values: { ...draft.values, vcsProvider: next } };
        }
        case "issueTracker": {
          const next = decodeIssueTracker(action.value, draft.values.issueTracker);
          if (next === draft.values.issueTracker) return draft;
          // Leaving YouTrack drops a typed base URL (and its error) so the
          // preview can never emit youtrack mutations for an integration the
          // user did not choose — even after walking back. Switching back keeps
          // it cleared: the URL is retyped deliberately.
          const errors = { ...draft.errors };
          delete errors.baseUrl;
          return {
            ...draft,
            errors,
            workspaceDraft: draft.workspaceDraft,
            values: {
              ...draft.values,
              issueTracker: next,
              baseUrl: next === "youtrack" ? draft.values.baseUrl : "",
              // Tracker choice sets defaults for new workspaces only; existing
              // per-workspace tracker/link settings remain independent.
              workspaces: draft.values.workspaces,
            },
          };
        }
        case "applyProject":
          if (action.value === draft.values.applyProject) return draft;
          return {
            ...draft,
            values: { ...draft.values, applyProject: action.value },
          };
        // CA-06: branch-policy fields hold objects, never setTextValue — the
        // detected proposal and the accepted policy are stored as-is.
        case "branchPolicyDetected":
          return {
            ...draft,
            values: { ...draft.values, branchPolicyDetected: action.value },
          };
        case "branchPolicy":
          // I1: an already-edited policy wins — edits compose and survive the
          // Accept hop instead of being overwritten by the raw detected proposal.
          // The early return is deliberate: re-accepting the detection must not
          // clobber a policy the user already edited.
          if (draft.values.branchPolicy) return draft;
          return {
            ...draft,
            values: {
              ...draft.values,
              branchPolicy: {
                ...action.value,
                developBranch: action.value.developBranch ?? undefined,
              },
            },
          };
        case "branchPolicyIntegration": {
          // I1: compose on top of the current edited policy (or the detected
          // proposal) so a later edit never silently reverts an earlier one.
          const base = draft.values.branchPolicy ?? draft.values.branchPolicyDetected;
          if (!base) return draft;
          // D-02: an unchanged integration selection is a no-op.
          if (action.value === base.integration) return draft;
          return {
            ...draft,
            values: {
              ...draft.values,
              branchPolicy: {
                ...base,
                developBranch: base.developBranch ?? undefined,
                integration: action.value,
              },
            },
          };
        }
        case "branchPolicyDevelop": {
          const base = draft.values.branchPolicy ?? draft.values.branchPolicyDetected;
          if (!base) return draft;
          const next = action.value || undefined;
          // D-02: an unchanged develop branch is a no-op.
          if ((base.developBranch ?? undefined) === next) return draft;
          return {
            ...draft,
            values: {
              ...draft.values,
              branchPolicy: { ...base, developBranch: next },
            },
          };
        }
        default:
          return setTextValue(draft, action.field, action.value);
      }
    case "chooseMode":
      return {
        ...draft,
        mode: action.mode,
        returnToSummary: false,
        returnSnapshot: undefined,
        screen: action.mode === "defaults" ? "summary" : "platforms",
      };
    case "openChangeStep":
      return draft.screen === "summary"
        ? { ...draft, screen: "changeStep", returnToSummary: false, returnSnapshot: undefined }
        : draft;
    case "jumpToStep":
      return {
        ...draft,
        screen: action.screen,
        returnToSummary: true,
        returnSnapshot: draft.values,
        errors: {},
      };
    case "branchPolicyClear":
      return draft.values.branchPolicy === undefined
        ? draft
        : { ...draft, values: { ...draft.values, branchPolicy: undefined } };
    case "pickOther":
      if (draft.screen === "locale") return { ...draft, screen: "localeOther" };
      return draft;
    case "branchPolicyEditDevelop":
      return { ...draft, screen: "branchPolicyDevelop" };
    case "next": {
      const invalid = validateScreen(draft);
      if (invalid)
        return {
          ...draft,
          errors: { ...draft.errors, [invalid.field]: invalid.message },
        };
      if (draft.returnToSummary) {
        if (CONTINUE_IN_STEP.has(draft.screen)) {
          return {
            ...draft,
            screen: nextScreen(
              draft.screen,
              draft.values.branchPreset,
              draft.values.issueTracker,
              resolveBasePath(draft.values),
            ),
          };
        }
        if (draft.screen === "branchPreset" && draft.values.branchPreset === "custom") {
          return { ...draft, screen: "branchAllowed" };
        }
        if (draft.screen === "issueTracker" && draft.values.issueTracker === "youtrack") {
          return { ...draft, screen: "youtrack" };
        }
        return { ...draft, screen: "summary", returnToSummary: false, returnSnapshot: undefined };
      }
      return {
        ...draft,
        screen: nextScreen(
          draft.screen,
          draft.values.branchPreset,
          draft.values.issueTracker,
          resolveBasePath(draft.values),
        ),
      };
    }
    case "back": {
      if (draft.returnToSummary) {
        if (SUB_SCREENS.has(draft.screen)) {
          return {
            ...draft,
            screen: prevScreen(
              draft.screen,
              draft.values.branchPreset,
              draft.values.issueTracker,
              resolveBasePath(draft.values),
            ),
          };
        }
        return {
          ...draft,
          screen: "changeStep",
          returnToSummary: false,
          returnSnapshot: undefined,
          values: draft.returnSnapshot ?? draft.values,
          errors: {},
          workspaceDraft: null,
          workspaceIndex: null,
        };
      }
      if (draft.screen === "summary" && draft.mode === "defaults") {
        return { ...draft, screen: "start" };
      }
      return {
        ...draft,
        screen: prevScreen(
          draft.screen,
          draft.values.branchPreset,
          draft.values.issueTracker,
          resolveBasePath(draft.values),
        ),
      };
    }
    case "cancel":
      return { ...draft, screen: "exit", cancelled: true };
    case "apply":
      return draft.screen === "summary" ? { ...draft, screen: "exit", cancelled: false } : draft;
    case "workspaceAdd":
      return {
        ...draft,
        screen: "workspaceName",
        workspaceIndex: null,
        workspaceDraft: withGithubIssues(
          {
            name: "",
            glob: "",
            vcs: workspaceVcs(draft.values.vcsProvider, draft.values.issueTracker),
          },
          draft.values.issueTracker,
        ),
        errors: {},
      };
    case "workspaceAddCurrent": {
      // WZ-12 current-project setup: derive a pattern covering the working
      // directory and a name from its last path segment.
      const p = action.path.replace(/[\\/]+$/, "");
      const name = p.slice(p.lastIndexOf("/") + 1) || p;
      return {
        ...draft,
        screen: "workspaces",
        workspaceDraft: null,
        workspaceIndex: null,
        values: {
          ...draft.values,
          workspaces: [
            ...draft.values.workspaces,
            withGithubIssues(
              {
                name,
                glob: `${p}/**`,
                vcs: workspaceVcs(draft.values.vcsProvider, draft.values.issueTracker),
              },
              draft.values.issueTracker,
            ),
          ],
        },
      };
    }
    case "workspaceEdit": {
      const entry = draft.values.workspaces[action.index];
      if (!entry) return draft;
      return {
        ...draft,
        screen: "workspaceName",
        workspaceIndex: action.index,
        workspaceDraft: entry.vcs ? { ...entry, vcs: { ...entry.vcs } } : { ...entry },
        errors: {},
      };
    }
    case "workspaceAdvancedOpen": {
      const entry = draft.values.workspaces[action.index];
      if (!entry) return draft;
      return {
        ...draft,
        screen: "workspaceAdvanced",
        workspaceIndex: action.index,
        workspaceDraft: entry.vcs ? { ...entry, vcs: { ...entry.vcs } } : { ...entry },
        workspaceEditorField: undefined,
      };
    }
    case "workspaceRemove":
      return {
        ...draft,
        screen: "workspaces",
        workspaceDraft: null,
        workspaceIndex: null,
        values: {
          ...draft.values,
          workspaces: draft.values.workspaces.filter((_, i) => i !== action.index),
        },
      };
    case "workspaceDraftName":
      return workspaceDraftText(draft, "name", action.value);
    case "workspaceDraftGlob":
      return workspaceDraftText(draft, "glob", action.value);
    case "workspaceDraftProvider": {
      const base = draft.workspaceDraft ?? { name: "", glob: "" };
      const vcs = draft.workspaceDraft?.vcs;
      const provider: VcsProvider | "skip" =
        action.value === "gitlab" || action.value === "github" || action.value === "skip"
          ? action.value
          : (vcs?.provider ?? "skip");
      return {
        ...draft,
        workspaceDraft: {
          ...base,
          // "skip" omits the section: an unconfigured provider fails closed
          // downstream instead of silently assuming a host.
          vcs: provider === "skip" ? undefined : { ...vcs, provider },
        },
      };
    }
    case "workspaceAdvancedSelect":
      return {
        ...draft,
        screen: "workspaceAdvancedValue",
        workspaceEditorField: action.field,
      };
    case "workspaceAdvancedSet": {
      if (!draft.workspaceDraft) return draft;
      return {
        ...draft,
        workspaceDraft: setWorkspaceEditorValue(draft.workspaceDraft, action.field, action.value, {
          branchPreset: draft.values.branchPreset,
          commitPreset: draft.values.commitPolicy.preset,
        }),
        screen: "workspaceAdvanced",
      };
    }
    case "workspaceStepSet": {
      if (!draft.workspaceDraft) return draft;
      const allowed: readonly string[] = {
        changelog: CHANGELOG_MODES,
        docs: DOCS_MODES,
        prTemplate: PR_TEMPLATE_MODES,
        releaseNotes: RELEASE_NOTES_MODES,
      }[action.key];
      if (!allowed.includes(action.value)) return draft;
      // The default (`off`, or `auto` for prTemplate and releaseNotes) leaves no key behind, so an
      // untouched entry stays byte-identical.
      const { [action.key]: _previous, ...rest } = draft.workspaceDraft;
      return {
        ...draft,
        workspaceDraft:
          action.value === allowed[0] ? rest : { ...rest, [action.key]: action.value },
      };
    }
    case "globalCommitOpen":
      return { ...draft, screen: "globalCommitPolicy" };
    case "globalCommitEditPattern":
      return { ...draft, screen: "globalCommitPattern" };
    case "globalCommitPreset": {
      const valid = [
        "conventional",
        "gitmoji",
        "ticket-prefix",
        "freeform",
        "custom",
        "auto",
      ] as const;
      if (!valid.includes(action.value as (typeof valid)[number])) return draft;
      return {
        ...draft,
        values: {
          ...draft.values,
          commitPolicy: {
            ...draft.values.commitPolicy,
            preset: action.value as (typeof valid)[number],
          },
        },
      };
    }
    case "globalCommitPattern":
      return {
        ...draft,
        values: {
          ...draft.values,
          commitPolicy: {
            ...draft.values.commitPolicy,
            pattern: action.value || undefined,
          },
        },
      };
    case "globalCommitPatternDone":
      return { ...draft, screen: "globalCommitPolicy" };
    case "workspaceProfileCreate": {
      const name = action.name.trim();
      if (!draft.workspaceDraft || !name || draft.workspaceDraft.profiles?.[name]) return draft;
      const profiles = {
        ...draft.workspaceDraft.profiles,
        [name]: { commitPolicy: { preset: "conventional" as const } },
      };
      return {
        ...draft,
        workspaceDraft: { ...draft.workspaceDraft, profiles },
      };
    }
    case "workspaceProfileDelete": {
      if (!draft.workspaceDraft?.profiles?.[action.name]) return draft;
      const profiles = { ...draft.workspaceDraft.profiles };
      delete profiles[action.name];
      return {
        ...draft,
        workspaceDraft: {
          ...draft.workspaceDraft,
          profiles,
          defaultProfile:
            draft.workspaceDraft.defaultProfile === action.name
              ? undefined
              : draft.workspaceDraft.defaultProfile,
        },
      };
    }
    case "workspaceProfileDefault": {
      if (!draft.workspaceDraft?.profiles?.[action.name]) return draft;
      return {
        ...draft,
        workspaceDraft: {
          ...draft.workspaceDraft,
          defaultProfile: action.name,
        },
      };
    }
    case "workspaceProfileSet": {
      const profile = draft.workspaceDraft?.profiles?.[action.name];
      if (!draft.workspaceDraft || !profile) return draft;
      return {
        ...draft,
        workspaceDraft: {
          ...draft.workspaceDraft,
          profiles: {
            ...draft.workspaceDraft.profiles,
            [action.name]: setProfileEditorValue(profile, action.field, action.value, {
              branchPreset: draft.values.branchPreset,
              commitPreset: draft.values.commitPolicy.preset,
            }),
          },
        },
      };
    }
    case "workspaceTrackCreate": {
      const name = action.name.trim();
      if (!draft.workspaceDraft || !name || draft.workspaceDraft.releaseTracks?.[name])
        return draft;
      return {
        ...draft,
        workspaceDraft: {
          ...draft.workspaceDraft,
          releaseTracks: {
            ...draft.workspaceDraft.releaseTracks,
            [name]: createReleaseTrack(),
          },
        },
      };
    }
    case "workspaceTrackDelete": {
      if (!draft.workspaceDraft?.releaseTracks?.[action.name]) return draft;
      const releaseTracks = { ...draft.workspaceDraft.releaseTracks };
      delete releaseTracks[action.name];
      return {
        ...draft,
        workspaceDraft: { ...draft.workspaceDraft, releaseTracks },
      };
    }
    case "workspaceTrackSet": {
      const track = draft.workspaceDraft?.releaseTracks?.[action.name];
      if (!draft.workspaceDraft || !track) return draft;
      return {
        ...draft,
        workspaceDraft: {
          ...draft.workspaceDraft,
          releaseTracks: {
            ...draft.workspaceDraft.releaseTracks,
            [action.name]: setTrackEditorValue(track, action.field, action.value),
          },
        },
      };
    }
    case "workspaceSave": {
      const wd = draft.workspaceDraft;
      if (!wd || !wd.name.trim() || !wd.glob.trim()) return draft;
      const entry: WorkspaceConfig = wd.vcs
        ? { ...wd, vcs: { ...wd.vcs } }
        : { ...wd, vcs: undefined };
      const workspaces =
        draft.workspaceIndex === null
          ? [...draft.values.workspaces, entry]
          : draft.values.workspaces.map((w, i) => (i === draft.workspaceIndex ? entry : w));
      return {
        ...draft,
        screen: "workspaces",
        workspaceDraft: null,
        workspaceIndex: null,
        values: { ...draft.values, workspaces },
        errors: {},
      };
    }
  }
}

/** A workspace's provider follows the wizard's VCS selection; "skip" omits
 *  the section so an unconfigured provider fails closed downstream.
 *  GitHub Issues mode forces github so the linked WorkspaceConfig.issues
 *  entry passes validateWorkspacesDocument (github provider required). */
function defaultWorkspaceProvider(
  vcs: SetupValues["vcsProvider"],
  tracker: SetupValues["issueTracker"],
): VcsProvider | null {
  if (tracker === "github") return "github";
  if (tracker === "gitlab") return "gitlab";
  return vcs === "gitlab" || vcs === "github" ? vcs : null;
}

/** Workspace vcs section from the wizard selection; undefined when skipped
 *  so the entry carries no assumed provider. */
function workspaceVcs(
  vcs: SetupValues["vcsProvider"],
  tracker: SetupValues["issueTracker"],
): WorkspaceConfig["vcs"] {
  const provider = defaultWorkspaceProvider(vcs, tracker);
  return provider ? { provider } : undefined;
}

/** Issue linking carried by every workspace created under GitHub Issues mode. */
const GITHUB_ISSUES = { provider: "github", link_on_pr: true } as const;

const withGithubIssues = (
  draft: WorkspaceConfig,
  tracker: SetupValues["issueTracker"],
): WorkspaceConfig => (tracker === "github" ? { ...draft, issues: { ...GITHUB_ISSUES } } : draft);

/** Live-update the in-progress workspace name/glob with per-field validation. */
function workspaceDraftText(
  draft: WizardDraft,
  field: "name" | "glob",
  value: string,
): WizardDraft {
  const errorKey = field === "name" ? "workspaceName" : "workspaceGlob";
  const message =
    field === "name"
      ? value.trim()
        ? null
        : "workspace name is required"
      : value.trim()
        ? null
        : "workspace pattern is required";
  // D-02: an unchanged value whose validation message is also unchanged is a
  // no-op (same rationale as setTextValue).
  if (
    (draft.workspaceDraft?.[field] ?? "") === value &&
    (draft.errors[errorKey] ?? undefined) === (message ?? undefined)
  ) {
    return draft;
  }
  const errors = { ...draft.errors };
  if (message) errors[errorKey] = message;
  else delete errors[errorKey];
  return {
    ...draft,
    errors,
    workspaceDraft: {
      ...(draft.workspaceDraft ?? { name: "", glob: "" }),
      [field]: value,
    },
  };
}
