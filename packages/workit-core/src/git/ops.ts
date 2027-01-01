// `workit git branch|commit|push` (design §2.1 S11): policy-checked local git
// effects plus an observed, verified push. The CLI verb only parses flags and
// resolves the forge identity; every rule lives here.
//
// - branch: the name must pass the workspace branch policy (protected names
//   and allowed patterns, core/branch.ts). The base defaults to the policy's
//   default target and is taken from the freshly fetched remote branch; a
//   local, unprotected, non-default base is a stack parent and is used as is.
//   Dirt outside docs/ and untracked files needs --carry.
// - commit: never on a protected branch; the subject must pass the workspace
//   commit convention (auto = the flavor the history uses). Only the index,
//   the named paths (`--only` semantics) or, with --all, everything is
//   committed: unrelated dirt is never swept in implicitly. A named path the
//   user staged in part (`git add -p`, `workit git stage --patch`) commits its
//   staged content only, unless --whole; --staged commits exactly the index.
//   The acting session
//   goes into a `Workit-Session:` trailer and a `commit.recorded` ledger row,
//   so a verdict from the same session reads as the author's (D18). A
//   workspace with `trailers: false` gets the ledger row only. `--trailer`
//   adds the caller's own trailers (Co-Authored-By) to the same commit.
// - push: never to a protected branch, an exact SHA (a commit that lands while
//   pushing is not pushed by accident), force only as --force-with-lease with
//   the tip workit last recorded, and success only when the remote tip
//   observed afterwards equals the local SHA (`push.verified` row).
import { messageRefusal } from "../forge/outgoing";
import { formatSecretDiffRefusal, scanStagedSecrets } from "../security/secret-scan";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  branchKindOf,
  classifyBranchDirt,
  dirtyPaths,
  flowMismatch,
  flowRoute,
  gitFlowOf,
  isProtectedTarget,
  releaseBranch,
  releaseBranchesOf,
  resolveCommitPolicyFor,
  validateBranchNameFor,
  validateCommitMessageFor,
  type BranchKind,
  type FlowRoute,
} from "../core/branch";
import { releaseTagPrefixOf } from "../core/branch-policy";
import { conventionalRefusal, detectCommitFlavor, matchCommitFlavor } from "../core/commit-flavors";
import { pushTargetIsStable } from "../core/pr-create";
import { readReleaseTracks, recordBranchBase, trackBranchName } from "../core/release-tracks";
import { packageOfTag, packageTagShapes, workspaceReleasePackages } from "../core/release-packages";
import { configFilePath } from "../core/config";
import {
  personLine,
  personSteps,
  personStepsIn,
  workitAt,
  workitWords,
} from "../core/person-command";
import { vcsConfig, type ResolvedReleaseTrack } from "../core/vcs-config";
import {
  resolveRuntimeReleaseTracks,
  resolveRuntimeWorkspacePolicy,
  workspaceReleaseTagPrefix,
  workspaceTrailers,
} from "../core/workspaces";
import { redactText } from "../forge/redact";
import { worktreeIdentityMismatch } from "../forge/resolve";
import { failure, success, type ForgeResult } from "../forge/types";
import { issuedBinding, sessionClaimRefusal } from "../host-session";
import { appendObserved, type LedgerActor } from "../ledger";
import {
  GIT_TIMEOUTS,
  currentBranch,
  deriveForge,
  fetchRefs,
  gitNetwork,
  headSha,
  parseRemoteUrl,
  pushRemoteName,
  pushUrl,
  redactRemote,
  remoteNames,
  remoteRefTip,
  resolveRef,
  type GitNetworkAuth,
} from "./rev";
import {
  commitTurn,
  hideUnstaged,
  processAlive,
  swapLeft,
  type HiddenUnstaged,
} from "./hide-unstaged";
import { lastPushedHead, publishedTag } from "../ledger-queries";
import { askGit, gitStep, type GitStepRun, unlessStopped } from "./run";
import { refreshSessionHook } from "./session-hook";

/** Commits run the repository's hooks (lint, tests), so they get a long bound. */
const COMMIT_TIMEOUT_MS = 10 * 60_000;
const PUSH_TIMEOUT_MS = 120_000;

type Run = GitStepRun;

export const git = (
  cwd: string,
  args: string[],
  options: {
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    input?: string;
    mayCrash?: boolean;
  } = {},
): Run =>
  gitStep(cwd, args, {
    ...options,
    env: { ...(options.env ?? process.env), GIT_TERMINAL_PROMPT: "0" },
    maxBuffer: 64 * 1024 * 1024,
  });

/** The last meaningful lines of git's stderr, redacted, for an error message. */
export const gitError = (
  run: Pick<Run, "stderr"> & Partial<Pick<Run, "stdout" | "signal" | "timedOut" | "error">>,
  max = 3,
): string => {
  const lines = redactText(`${run.stderr}\n${run.stdout ?? ""}`)
    .split(/\r?\n/u)
    .map((value) => value.trim())
    .filter((value) => value && !value.startsWith("hint:"));
  // Past a stale lock git prints advice; the line that names the file is what helps.
  const lock = lines.find((line) => /\.lock': File exists/u.test(line));
  const said = (lock ?? lines.slice(-max).join(" / ")).slice(0, 400);
  if (run.timedOut && run.error) return said ? `${run.error}; it had printed: ${said}` : run.error;
  return (
    said || (run.signal ? `git was killed by ${run.signal} and printed nothing` : "git failed")
  );
};

/**
 * What a failed `git switch -c <name>` left behind. The branch ref is deleted
 * only when it was absent before the switch and now points at the base this
 * run passed. An index.lock is never removed (it may belong to a live git);
 * after a kill the message names the check and the command instead.
 */
export const recoverFailedSwitch = (
  cwd: string,
  name: string,
  run: Pick<Run, "signal">,
  before: { existed: boolean; baseSha: string },
): string[] => {
  const notes: string[] = [];
  if (run.signal) {
    const lock = git(cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "index.lock",
    ]).stdout.trim();
    if (lock && existsSync(lock))
      notes.push(`index.lock remains: if no git process is running, remove it with: rm ${lock}`);
  }
  if (!before.existed && resolveRef(cwd, `refs/heads/${name}`) === before.baseSha) {
    if (currentBranch(cwd) !== name && git(cwd, ["branch", "-D", "--", name]).ok)
      notes.push(`deleted the half-made ${name}`);
  }
  return notes;
};

/**
 * One line naming the rule a commit-msg hook (commitlint) refused, from its
 * `✖ … [rule]` output: `commit refused by commit-msg hook: header-max-length 100 (got 104)`.
 * Null when the output names no rule.
 */
export const hookRefusal = (output: string): string | null => {
  const match = /✖\s+(.*?)\s*\[([\w-]+)\]/u.exec(output);
  if (!match) return null;
  const [, text, rule] = match;
  const limit = /(?:longer|shorter|exceed\w*|more|less|than)\D*?(\d+)/iu.exec(text)?.[1];
  const got = /(?:current length is|got|is)\s+(\d+)/iu.exec(text)?.[1];
  return `commit refused by commit-msg hook: ${rule}${limit ? ` ${limit}` : ""}${got ? ` (got ${got})` : ""}${limit || got ? "" : ` (${text})`}`;
};

/**
 * The fix command a refusing hook names (`run \`bun run format\``, `run npm
 * run lint:fix`), or null. The Workit route for it is a light ad-hoc check,
 * then the same commit.
 */
export const hookFixCommand = (output: string): string | null => {
  const quoted = /\brun:?\s+[`'"]([^`'"\n]{2,120})[`'"]/iu.exec(output)?.[1];
  const bare =
    /\brun:?\s+((?:bun|bunx|npm|npx|pnpm|yarn|make|just|cargo|go|ruff|black|prettier|oxfmt|oxlint|eslint|biome|dprint|gofmt|rustfmt)\b[^,;\n`'"]{0,100})/iu.exec(
      output,
    )?.[1];
  const command = (quoted ?? bare)?.trim().replace(/[.:]+$/u, "");
  // A hook that already names the Workit route (`run \`workit check --name fix -- bun run format\``).
  return /^workit check\b.*?\s--\s(.+)$/u.exec(command ?? "")?.[1] ?? (command || null);
};

/** The route a commit refused by a fixable hook ends with. */
const hookFixRoute = (command: string): string =>
  `workit check --name fix -- ${command} (the repo's own fix for what this hook refused: apply it and commit the result), then rerun the same workit git commit`;

/** Past this many lines, hook output keeps its head and tail. */
const OUTPUT_LINES = 200;
/** A longer output line (a minified bundle, a JSON blob) is cut here. */
const OUTPUT_LINE_CHARS = 1000;

/**
 * Everything git and its hooks printed, redacted and without `hint:` lines, so
 * a failing lint hook's errors reach the agent. Long output keeps the first
 * and last OUTPUT_LINES / 2 lines.
 */
const gitOutput = (run: { stderr: string; stdout?: string; error?: string | null }): string => {
  const lines = redactText(`${run.stderr}\n${run.stdout ?? ""}`)
    .split(/\r?\n/u)
    .map((value) => value.trimEnd())
    .filter((value) => value.trim() && !value.trimStart().startsWith("hint:"))
    .map((value) =>
      value.length > OUTPUT_LINE_CHARS ? `${value.slice(0, OUTPUT_LINE_CHARS)}…` : value,
    );
  if (!lines.length) return run.error ?? "git failed";
  if (lines.length <= OUTPUT_LINES) return lines.join("\n");
  const half = OUTPUT_LINES / 2;
  return [
    ...lines.slice(0, half),
    `… ${lines.length - OUTPUT_LINES} lines omitted …`,
    ...lines.slice(-half),
  ].join("\n");
};

type Operation = "rebase" | "am" | "merge" | "cherry-pick" | "revert";

type InProgress = {
  operation: Operation;
  /**
   * A commit is the legitimate next step: an interactive rebase stopped at an
   * `edit`, or a revert or merge without conflicts (`--no-commit`).
   */
  commitAllowed: boolean;
  /** The branch being rebased (HEAD is detached meanwhile). */
  branch: string | null;
};

/** The multi-step git operation the checkout is in the middle of, if any. */
export function operationInProgress(cwd: string): InProgress | null {
  const markers: [string, Operation][] = [
    ["rebase-merge", "rebase"],
    ["rebase-apply", "rebase"],
    ["MERGE_HEAD", "merge"],
    ["CHERRY_PICK_HEAD", "cherry-pick"],
    ["REVERT_HEAD", "revert"],
  ];
  const run = git(cwd, ["rev-parse", ...markers.flatMap(([name]) => ["--git-path", name])]);
  if (!run.ok) return null;
  const found = run.stdout.split("\n").map((line) => path.resolve(cwd, line.trim()));
  const conflicted = () => git(cwd, ["ls-files", "-u"]).stdout.trim() !== "";
  for (const [index, [, operation]] of markers.entries()) {
    const marker = found[index];
    if (!marker || !existsSync(marker)) continue;
    // `git am` also uses rebase-apply; its `applying` file tells them apart.
    if (index === 1 && existsSync(path.join(marker, "applying")))
      return { operation: "am", commitAllowed: false, branch: null };
    // An `edit` stop leaves rebase-merge/amend; the rebased branch is head-name.
    if (index === 0 && existsSync(path.join(marker, "amend")) && !conflicted()) {
      let headName = "";
      try {
        headName = readFileSync(path.join(marker, "head-name"), "utf8").trim();
      } catch {
        // No head-name: a rebase of a detached HEAD; there is no branch to commit for.
      }
      const branch = headName.startsWith("refs/heads/")
        ? headName.slice("refs/heads/".length)
        : null;
      return { operation, commitAllowed: branch !== null, branch };
    }
    if ((operation === "revert" || operation === "merge") && !conflicted())
      return { operation, commitAllowed: true, branch: null };
    return { operation, commitAllowed: false, branch: null };
  }
  return null;
}

/** A refusal that names the operation in progress and how to finish or leave it. */
export function inProgressFailure<T>(operation: Operation, verb: string): ForgeResult<T> {
  const command = operation === "am" ? "git am" : `git ${operation}`;
  return failure(
    "blocked",
    `${operation.replace("-", "_")}_in_progress: a ${operation === "am" ? "git am" : operation} is in progress; finish or abort it before workit can ${verb}`,
    `resolve the conflicts, git add <files>, then ${command} --continue  # or ${command} --abort to return to where you started`,
  );
}

const validRefName = (cwd: string, name: string): boolean =>
  !name.startsWith("-") && git(cwd, ["check-ref-format", "--branch", name]).ok;

/** Porcelain v1 entries (`XY path`), NUL-separated so any file name survives. */
function dirtEntries(cwd: string): string[] {
  const run = git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (!run.ok) return [];
  const parts = run.stdout.split("\0");
  const out: string[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index];
    if (!entry) continue;
    out.push(entry);
    // A rename/copy carries its source path in the next field.
    if (entry[0] === "R" || entry[0] === "C") index += 1;
  }
  return out;
}

const nulList = (text: string): string[] => text.split("\0").filter(Boolean);

// ---------------------------------------------------------------------------
// branch

export type BranchOutcome = {
  branch: string;
  previous: string | null;
  base: string;
  /** The ref the branch was created from (refs/remotes/origin/main, refs/heads/feature/a, a sha). */
  baseRef: string;
  baseSha: string;
  /** Uncommitted changes came along to the new branch. */
  carried: boolean;
  /** Fallbacks taken (fetch failed, base used from the local copy). */
  notes: string[];
  /** The release track the base and name came from; null without tracks. */
  releaseTrack: ResolvedReleaseTrack | null;
  /** The git-flow route the base came from; null outside git-flow or with a release track. */
  flow: FlowRoute | null;
};

export type BranchInput = {
  /** An explicit branch name; else `kind` + `slug` through the track's naming. */
  name?: string;
  kind?: BranchKind;
  slug?: string;
  base?: string | null;
  carry?: boolean;
  /** An explicit release track (`--track`). */
  track?: string | null;
};

/** The repo's trunk: origin's HEAD branch, else main or master, remote-tracking first. */
function presentTrunk(cwd: string, remote: string | null): { name: string; ref: string } | null {
  const head = remote ? git(cwd, ["symbolic-ref", "-q", `refs/remotes/${remote}/HEAD`]) : null;
  const headName = head?.ok ? head.stdout.trim().replace(`refs/remotes/${remote}/`, "") : null;
  for (const name of [headName, "main", "master"]) {
    if (!name) continue;
    for (const ref of [...(remote ? [`refs/remotes/${remote}/${name}`] : []), `refs/heads/${name}`])
      if (resolveRef(cwd, ref)) return { name, ref };
  }
  return null;
}

/**
 * A configured base this clone really has, else the trunk `workit git branch`
 * falls back to (git-flow's develop in a main-only repo). The base counts as
 * present when the remote-tracking or local branch exists, or `remote` lists
 * it (then it is fetched). Only a remote that answers without it lets the
 * trunk replace it (`fellBack`); a remote that cannot be asked is an error,
 * never a silent retarget.
 */
export function presentBase(
  cwd: string,
  base: string,
  remote: string | null,
): ForgeResult<{ name: string; fellBack: boolean }> {
  const tracking = remote ? `refs/remotes/${remote}/${base}` : null;
  const present =
    (tracking !== null && resolveRef(cwd, tracking) !== null) ||
    resolveRef(cwd, `refs/heads/${base}`) !== null;
  if (present) return success({ name: base, fellBack: false });
  if (remote && tracking && validRefName(cwd, base)) {
    const listed = remoteRefTip(cwd, remote, `refs/heads/${base}`);
    if (!listed.ok)
      return failure(
        "unavailable",
        `${base} is not in this clone and ${listed.error}, so whether ${remote} has it is unknown; pass --base <branch>`,
      );
    if (listed.sha !== null) {
      fetchRefs(cwd, remote, [`+refs/heads/${base}:${tracking}`]);
      return success({ name: base, fellBack: false });
    }
  }
  const trunk = presentTrunk(cwd, remote);
  return success(
    trunk && trunk.name !== base
      ? { name: trunk.name, fellBack: true }
      : { name: base, fellBack: false },
  );
}

export function gitBranch(cwd: string, input: BranchInput): ForgeResult<BranchOutcome> {
  if (!headSha(cwd) && currentBranch(cwd) === null)
    return failure("invalid_input", "not inside a git repository with a commit");
  const progress = operationInProgress(cwd);
  if (progress) return inProgressFailure(progress.operation, "create a branch");
  // One resolution: the default target, the base for new branches and the
  // release track (core/release-tracks.ts) all come from vcsConfig. With
  // --base the track is the base's line (it decides the --kind naming);
  // otherwise the checkout's.
  const explicitBase = input.base?.trim() || null;
  const resolved = vcsConfig("resolve", cwd, {
    track: input.track ?? null,
    ...(explicitBase ? { branch: explicitBase } : {}),
  });
  const releaseTrack: ResolvedReleaseTrack | null =
    resolved.ok === false ? null : (resolved.releaseTrack ?? null);
  // An undetermined line blocks whenever the track would decide something:
  // the base (no --base) or the --kind/--slug name.
  if (releaseTrack?.blocking && (!explicitBase || input.name === undefined))
    return failure(
      "blocked",
      String(releaseTrack.blocking),
      "workit git branch … --track <name>  # or --base <branch>",
    );
  const name = (
    input.name ??
    (input.kind && input.slug
      ? (trackBranchName(releaseTrack?.track ?? null, input.kind, input.slug) ??
        `${input.kind}/${input.slug}`)
      : "")
  ).trim();
  if (!name) return failure("invalid_input", "missing branch name");
  if (!validRefName(cwd, name))
    return failure("invalid_input", `invalid branch name ${JSON.stringify(name)}`);
  const policy = validateBranchNameFor(cwd, name);
  if (!policy.ok) return failure("blocked", policy.error, policy.correction);
  if (resolveRef(cwd, `refs/heads/${name}`))
    return failure("failed", `branch_exists: ${name} already exists`, `git switch ${name}`);
  // git-flow (no release track): the kind decides the base, and an explicit
  // base that is the other long-lived branch is refused.
  const kind = input.kind ?? branchKindOf(name);
  const flow =
    resolved.ok !== false && !releaseTrack?.track
      ? gitFlowOf(cwd, String(resolved.defaultTargetBranch ?? "") || null)
      : null;
  const route = flow && kind ? flowRoute(flow, kind) : null;
  const mismatch = explicitBase ? flowMismatch(flow, kind, explicitBase, "base") : null;
  if (mismatch && route)
    return failure(
      "blocked",
      mismatch,
      `workit git branch ${input.kind ? `--kind ${kind} --slug ${input.slug}` : name}  # without --base it starts from ${route.base}`,
    );

  let base = explicitBase;
  let defaultTarget: string | null = null;
  let defaultBase: string | null = null;
  // An explicit --track that does not resolve is never ignored, even with --base.
  if (resolved.ok === false && (!base || input.track))
    return failure(
      "blocked",
      String(resolved.error),
      `fix ${configFilePath("vcs.json")} or pass --base <branch>`,
    );
  if (resolved.ok !== false) {
    defaultTarget = String(resolved.defaultTargetBranch ?? "") || null;
    defaultBase = String(resolved.baseBranch ?? "") || defaultTarget;
  }
  base ??= route?.base ?? defaultBase;
  if (!base)
    return failure("invalid_input", "no default target branch is configured; pass --base <branch>");
  if (base.startsWith("-")) return failure("invalid_input", "--base must not start with -");

  const notes: string[] = [...(releaseTrack?.warnings ?? [])];
  if (route?.mergeBack)
    notes.push(
      `git-flow: ${route.kind}/* lands on ${route.target} (workit pr create targets it), then ${route.target} merges back into ${route.mergeBack}`,
    );
  const remotes = remoteNames(cwd);
  const remote = remotes.includes("origin") ? "origin" : pushRemoteName(cwd);
  const localTip = resolveRef(cwd, `refs/heads/${base}`);
  // A local, unprotected branch that is not the default target is a stack
  // parent: its local tip is the truth (it may not be pushed yet).
  const stackParent =
    localTip !== null &&
    base !== defaultTarget &&
    base !== defaultBase &&
    !isProtectedTarget(cwd, base);
  let baseRef: string | null = null;
  if (stackParent) baseRef = `refs/heads/${base}`;
  else if (remote && validRefName(cwd, base)) {
    const tracking = `refs/remotes/${remote}/${base}`;
    const fetched = fetchRefs(cwd, remote, [`+refs/heads/${base}:${tracking}`]);
    if (fetched.ok && resolveRef(cwd, tracking)) baseRef = tracking;
    else if (resolveRef(cwd, tracking)) {
      baseRef = tracking;
      notes.push(
        `fetch of ${remote}/${base} failed; branched from the last fetched ${remote}/${base}`,
      );
    } else if (localTip) {
      baseRef = `refs/heads/${base}`;
      notes.push(`${remote}/${base} is not available; branched from local ${base}`);
    }
  } else if (localTip) baseRef = `refs/heads/${base}`;
  if (!baseRef && git(cwd, ["rev-parse", "--verify", "-q", `${base}^{commit}`]).ok) baseRef = base;
  // A configured base this clone does not have (git-flow's develop in a
  // main-only repo) gives way to the repo's real trunk when none was asked for.
  const trunk = !baseRef && !explicitBase ? presentTrunk(cwd, remote) : null;
  if (trunk && trunk.name !== base) {
    notes.push(
      `${base} does not exist here (no ${remote ?? "remote"}/${base}, no local ${base}); branched from the trunk ${trunk.name} (pass --base <b> for another)`,
    );
    base = trunk.name;
    baseRef = trunk.ref;
  }
  const baseSha = baseRef
    ? git(cwd, ["rev-parse", "--verify", "-q", `${baseRef}^{commit}`]).stdout.trim()
    : "";
  // A brand-new repository (#774): nothing to branch from yet, so the work
  // branch starts unborn and takes the first commit. An explicit --base other
  // than the unborn branch itself still has to resolve.
  const unborn = currentBranch(cwd);
  if ((!baseRef || !baseSha) && !headSha(cwd) && unborn && (!explicitBase || base === unborn))
    return unbornBranch(cwd, name, base, unborn, notes, releaseTrack, route);
  if (!baseRef || !baseSha)
    return failure(
      "not_found",
      `base ${base} does not resolve (no ${remote ?? "remote"}/${base}, no local ${base})`,
      `git fetch ${remote ?? "origin"} ${base}  # or pass --base <ref>`,
    );

  const dirt = classifyBranchDirt(cwd);
  if (dirt === "stash-required" && !input.carry)
    return failure(
      "blocked",
      `dirty_worktree: tracked changes outside docs/ would ride along to the new branch: ${dirtyPaths(cwd)}`,
      `commit them first (workit git commit -m … -- <paths>), or carry them: workit git branch ${name} --carry`,
    );
  const previous = currentBranch(cwd);
  const existedBefore = resolveRef(cwd, `refs/heads/${name}`) !== null;
  const switched = git(cwd, ["switch", "--no-track", "-c", name, baseSha]);
  if (!switched.ok) {
    const undone = recoverFailedSwitch(cwd, name, switched, {
      existed: existedBefore,
      baseSha,
    });
    return failure(
      "failed",
      `git switch -c ${name} failed: ${gitError(switched)}${undone.length ? ` (${undone.join("; ")})` : ""}`,
      `workit git branch ${name}  # retry; if it keeps failing, run git status and fix what it names`,
    );
  }
  // The cheapest track signal later (release-tracks.ts): where this branch began.
  recordBranchBase(cwd, name, base);
  return success({
    branch: name,
    previous,
    base,
    baseRef,
    baseSha,
    carried: dirt !== "clean",
    notes,
    releaseTrack,
    flow: route,
  });
}

/**
 * The repository has any history: a ref of any kind (a branch, a
 * remote-tracking ref, a tag, refs/stash, notes) or a commit some worktree's
 * HEAD or reflog still reaches. Unreadable counts as history.
 */
function hasAnyHistory(cwd: string): boolean {
  const refs = git(cwd, ["for-each-ref", "--count=1", "--format=%(refname)"]);
  if (!refs.ok || refs.stdout.trim() !== "") return true;
  const commits = git(cwd, ["rev-list", "--all", "--reflog", "--max-count=1"]);
  return !commits.ok || commits.stdout.trim() !== "";
}

/** Points the unborn HEAD at `name`: the index and working tree stay as they are. */
function unbornBranch(
  cwd: string,
  name: string,
  base: string,
  previous: string,
  notes: string[],
  releaseTrack: ResolvedReleaseTrack | null,
  flow: FlowRoute | null,
): ForgeResult<BranchOutcome> {
  const pointed = git(cwd, ["symbolic-ref", "HEAD", `refs/heads/${name}`]);
  if (!pointed.ok)
    return failure(
      "failed",
      `git symbolic-ref HEAD refs/heads/${name} failed: ${gitError(pointed)}`,
      `workit git branch ${name}  # retry; if it keeps failing, run git status and fix what it names`,
    );
  recordBranchBase(cwd, name, base);
  return success({
    branch: name,
    previous,
    base,
    baseRef: `refs/heads/${base}`,
    baseSha: "",
    carried: dirtEntries(cwd).length > 0,
    notes: [
      ...notes,
      `${previous} has no commit yet: ${name} starts unborn and its first commit is the repository's root`,
    ],
    releaseTrack,
    flow,
  });
}

// ---------------------------------------------------------------------------
// commit

export type CommitOutcome = {
  sha: string;
  branch: string;
  message: string;
  files: string[];
  /** Changes left uncommitted (not selected). */
  leftDirty: number;
  session: string | null;
  /** Whether the commit carries the `Workit-Session:` trailer (workspace `trailers`). */
  sessionTrailer: boolean;
  /** With --amend: the commit this one replaced. */
  amended: string | null;
  /** Follow-ups the agent should know (an amended commit that was already pushed). */
  notes: string[];
  /** Named paths staged in part: only their staged content was committed. */
  keptPartial: string[];
  /** The ledger row id, or why it could not be written (the commit stands). */
  recorded: { id: string } | { error: string };
};

/**
 * A handoff `wip: <state>` subject (the continue skill's checkpoint) in the
 * Conventional form `chore: wip <state>`, or null for any other message.
 */
export function wipMessage(message: string): string | null {
  const [subject = "", ...rest] = message.split("\n");
  const match = /^\s*wip\b(?:\([^)]*\))?!?:?\s*(.*)$/iu.exec(subject);
  if (!match) return null;
  return [`chore: wip${match[1] ? ` ${match[1]}` : ""}`, ...rest].join("\n");
}

/** The commit convention check: the configured preset, or the history's flavor for `auto`. */
export function lintCommitMessage(
  cwd: string,
  message: string,
): { ok: true } | { ok: false; error: string; correction: string } {
  const check = validateCommitMessageFor(cwd, message);
  if (!check.ok) return { ok: false, error: check.error, correction: check.correction };
  let preset: string;
  try {
    preset = resolveCommitPolicyFor(cwd).preset;
  } catch {
    return { ok: true };
  }
  if (preset !== "auto") return { ok: true };
  const log = git(cwd, ["log", "-n", "50", "--no-merges", "--format=%s"]);
  const subjects = log.ok ? log.stdout.split("\n").filter(Boolean) : [];
  const detected = detectCommitFlavor(subjects).flavor;
  if (!detected || matchCommitFlavor(message, detected)) return { ok: true };
  const subject = message.split("\n", 1)[0] ?? "";
  if (detected === "conventional")
    return {
      ok: false,
      ...conventionalRefusal(
        subject,
        "does not follow the conventional style this repository uses (commitPolicy auto)",
      ),
    };
  return {
    ok: false,
    error: `commit_style: commit subject ${JSON.stringify(subject)} does not follow the ${detected} style this repository uses (commitPolicy auto)`,
    correction: `use a ${detected} commit subject`,
  };
}

const SESSION_SAFE = /^[\w.:@/+-]{1,128}$/u;
/** A `--trailer` the caller adds: one `Key: value` line. */
const EXTRA_TRAILER = /^[A-Za-z0-9][A-Za-z0-9-]*: *\S[^\n\r]*$/u;

const SESSION_KEY = /^workit-session\s*:/iu;
/** `Key:` as git's find_separator reads it: key characters, optional blanks, then `:`. */
const TRAILER_LINE = /^[A-Za-z0-9-]+[ \t]*:/u;
/** Lines git counts as trailers that it recognizes (trailer.c git_generated_prefixes). */
const GIT_GENERATED = ["Signed-off-by: ", "(cherry picked from commit "];
const isTrailer = (line: string): boolean =>
  TRAILER_LINE.test(line) || GIT_GENERATED.some((prefix) => line.startsWith(prefix));
const isContinuation = (line: string): boolean => /^\s/u.test(line);

/**
 * The index of the first line of the trailer block in `lines` (no trailing
 * blank lines), or null, by git interpret-trailers' rule
 * (trailer.c find_trailer_block_start): the last paragraph after `from` is a
 * block when every line is a trailer or a continuation, or when it holds a
 * git-generated trailer (Signed-off-by) and at least a quarter of its lines
 * are trailers. `#` comment lines are skipped. With `opensAtStart`, the start
 * of the text counts as a paragraph break (no subject paragraph).
 */
function trailerBlockStart(
  lines: readonly string[],
  from: number,
  opensAtStart: boolean,
): number | null {
  let trailers = 0;
  let others = 0;
  let continuations = 0;
  let recognized = false;
  const decide = (start: number): number | null => {
    others += continuations;
    if ((recognized && trailers * 3 >= others) || (trailers > 0 && others === 0)) return start;
    return null;
  };
  for (let index = lines.length - 1; index >= from; index -= 1) {
    const line = lines[index] ?? "";
    if (line.startsWith("#")) {
      others += continuations;
      continuations = 0;
    } else if (line.trim() === "") return decide(index + 1);
    else if (isTrailer(line) && !isContinuation(line)) {
      trailers += 1;
      continuations = 0;
      if (GIT_GENERATED.some((prefix) => line.startsWith(prefix))) recognized = true;
    } else if (isContinuation(line)) continuations += 1;
    else {
      others += 1 + continuations;
      continuations = 0;
    }
  }
  return opensAtStart && from === 0 ? decide(0) : null;
}

/**
 * `text` without the `Workit-Session:` trailers (and their folded
 * continuation lines) of its trailer block, found as git interpret-trailers
 * finds it, so a final paragraph mixing prose, Signed-off-by and
 * Workit-Session loses only the Workit-Session trailer. Prose, other
 * trailers and the rest of the text are kept byte for byte. With `subject`,
 * the first paragraph is a subject and never a trailer block (a commit
 * message); without it (a PR body) it can be.
 */
export function stripSessionTrailers(text: string, options: { subject: boolean }): string {
  const end = text.length - (/\s*$/u.exec(text)?.[0].length ?? 0);
  const lines = text.slice(0, end).split("\n");
  let from = 0;
  if (options.subject) {
    while (from < lines.length && lines[from]?.trim() !== "") from += 1;
  }
  const start = trailerBlockStart(lines, from, !options.subject);
  if (start === null) return text;
  const block = lines.slice(start);
  const kept: string[] = [];
  let dropping = false;
  for (const line of block) {
    if (!isContinuation(line)) dropping = isTrailer(line) && SESSION_KEY.test(line);
    if (!dropping) kept.push(line);
  }
  if (kept.length === block.length) return text;
  let head = lines.slice(0, start);
  if (!kept.length) {
    let cut = head.length;
    while (cut > 0 && head[cut - 1]?.trim() === "") cut -= 1;
    head = head.slice(0, cut);
  }
  return [...head, ...kept].join("\n") + text.slice(end);
}

/** The values of the `Workit-Session:` trailers among `trailers`. */
const sessionValues = (trailers: readonly string[]): string[] =>
  trailers
    .filter((trailer) => SESSION_KEY.test(trailer))
    .map((trailer) => trailer.slice(trailer.indexOf(":") + 1).trim());

// Fixed trailer syntax, whatever the user's trailer.* config says.
const TRAILER_CONFIG = ["-c", "trailer.separators=:", "-c", "trailer.where=end"];

/** The trailers (`Key: value`) of a commit message. */
function messageTrailers(cwd: string, message: string): string[] {
  const run = git(cwd, [...TRAILER_CONFIG, "interpret-trailers", "--parse", "--no-divider"], {
    input: `${message}\n`,
  });
  return run.ok ? run.stdout.split("\n").filter((line) => line.trim()) : [];
}

/**
 * The message with `trailers` appended, keeping every existing trailer and
 * never repeating an identical one (an amend of a commit this session already
 * made). `--no-divider`: a `---` line in the body is text, not a patch start.
 */
function withTrailers(cwd: string, message: string, trailers: readonly string[]): string {
  if (!trailers.length) return message;
  const run = git(
    cwd,
    [
      ...TRAILER_CONFIG,
      "interpret-trailers",
      "--no-divider",
      "--if-exists",
      "addIfDifferent",
      ...trailers.flatMap((trailer) => ["--trailer", trailer]),
    ],
    { input: `${message}\n` },
  );
  return run.ok ? run.stdout.trim() : `${message}\n\n${trailers.join("\n")}`;
}

/** Short names (`main`, `develop`) of the refs that contain `sha`, local or remote. */
function branchesContaining(
  cwd: string,
  sha: string,
): { ok: true; names: Set<string> } | { ok: false; error: string } {
  const run = git(
    cwd,
    ["for-each-ref", "--format=%(refname)", "--contains", sha, "refs/heads", "refs/remotes"],
    { mayCrash: true },
  );
  if (!run.ok)
    return {
      ok: false,
      error: `git for-each-ref failed while checking whether ${sha.slice(0, 12)} is on a shared branch (${gitError(run)}); the repository may be damaged — run \`git fsck\``,
    };
  const names = new Set<string>();
  for (const ref of run.stdout.split("\n")) {
    if (ref.startsWith("refs/heads/")) names.add(ref.slice("refs/heads/".length));
    else if (ref.startsWith("refs/remotes/")) {
      const name = ref.split("/").slice(3).join("/");
      if (name && name !== "HEAD") names.add(name);
    }
  }
  return { ok: true, names };
}

/**
 * The shared branch (protected, or the default target or base) that already
 * contains `sha`: amending it would rewrite a commit that is not this
 * branch's own. Null when `sha` is the branch's own.
 */
function sharedBranchContaining(
  cwd: string,
  sha: string,
  branch: string,
): { ok: true; branch: string | null } | { ok: false; error: string } {
  const resolved = vcsConfig("resolve", cwd);
  const defaults = new Set(
    resolved.ok === false
      ? []
      : [resolved.defaultTargetBranch, resolved.baseBranch]
          .map((value) => String(value ?? ""))
          .filter(Boolean),
  );
  const found = branchesContaining(cwd, sha);
  if (!found.ok) return found;
  for (const name of found.names)
    if (name !== branch && (defaults.has(name) || isProtectedTarget(cwd, name)))
      return { ok: true, branch: name };
  return { ok: true, branch: null };
}

const nothingToCommit = (what: string) =>
  failure<CommitOutcome>(
    "failed",
    `nothing_to_commit: ${what}`,
    "workit git commit --allow-empty -m '<msg>'  # only to record an empty commit on purpose",
  );

/**
 * After a path-form (`--only`) commit, point the real index at HEAD for each
 * named path whose working tree already matches HEAD. Git runs pre-commit on
 * a temporary index there, so an auto-fix hook (lint-staged, `stage_fixed`)
 * fixes the commit and the working tree while the real index keeps the
 * pre-hook copy (`MM`). Paths whose working tree still differs from HEAD, and
 * anything outside `paths`, keep their index entries.
 */
function resyncCommittedPaths(cwd: string, paths: readonly string[]): void {
  const names = (...args: string[]) =>
    new Set(
      nulList(git(cwd, ["diff", "--name-only", "-z", ...args, "HEAD", "--", ...paths]).stdout),
    );
  const worktreeDiffers = names();
  const stale = [...names("--cached")].filter((file) => !worktreeDiffers.has(file));
  // diff prints paths from the top, without pathspec magic: match them literally.
  if (stale.length)
    git(cwd, ["reset", "-q", "HEAD", "--", ...stale.map((file) => `:(top,literal)${file}`)]);
}

/**
 * Files under `paths` staged in part: the index differs from HEAD and the
 * working tree differs from the index. Top-relative names.
 */
function partiallyStaged(cwd: string, paths: readonly string[]): string[] {
  const names = (...args: string[]) =>
    nulList(
      git(cwd, ["diff", "--name-only", "-z", "--no-renames", ...args, "--", ...paths]).stdout,
    );
  const unstaged = new Set(names());
  return names("--cached").filter((file) => unstaged.has(file));
}

/**
 * A refused path-form commit leaves its paths staged whole (#792). When the
 * caller then runs the fix the hook named (a formatter), the working tree
 * moves on and the path would read as staged in part, so the retry would
 * commit the stale staged copy. The staged blobs are kept in the git dir; a
 * path still staged at exactly that blob is taken whole on the retry.
 */
const refusedStageFile = (cwd: string): string | null => {
  const run = git(cwd, ["rev-parse", "--git-path", "workit/refused-commit-stage.json"]);
  return run.ok && run.stdout.trim() ? path.resolve(cwd, run.stdout.trim()) : null;
};

/** `path -> staged blob` for `paths` (top-relative). */
const stagedBlobs = (cwd: string, paths: readonly string[]): Record<string, string> => {
  const blobs: Record<string, string> = {};
  for (const entry of nulList(git(cwd, ["ls-files", "-s", "-z", "--", ...paths]).stdout)) {
    const match = /^\d+ ([0-9a-f]+) 0\t(.+)$/u.exec(entry);
    if (match) blobs[match[2]] = match[1];
  }
  return blobs;
};

function rememberRefusedStage(cwd: string, paths: readonly string[]): void {
  const file = refusedStageFile(cwd);
  if (!file) return;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(stagedBlobs(cwd, paths)));
  } catch {
    // Best effort: without the record the retry names the partial path as before.
  }
}

function stagedByRefusal(cwd: string, file: string): boolean {
  const record = refusedStageFile(cwd);
  if (!record || !existsSync(record)) return false;
  try {
    const blobs = JSON.parse(readFileSync(record, "utf8")) as Record<string, string>;
    const now = stagedBlobs(cwd, [literalTop(file)])[file];
    return now !== undefined && blobs[file] === now;
  } catch {
    return false;
  }
}

function forgetRefusedStage(cwd: string): void {
  const file = refusedStageFile(cwd);
  if (file) rmSync(file, { force: true });
}

const literalTop = (file: string) => `:(top,literal)${file}`;

/**
 * A private index for a path-form commit that keeps partial staging: a copy
 * of the real index (the named paths already added, partial files as staged)
 * with every staged change outside `paths` put back to HEAD, as `--only`
 * would leave it out. The caller removes the file.
 */
const PRIVATE_INDEX = /^workit-commit-(\d+)-(\d+)\.index(?:\.lock)?$/u;
const PRIVATE_INDEX_TTL_MS = 60 * 60_000;

/**
 * Best effort: remove private indexes (and their locks) a killed commit left
 * in `dir`, those whose process is gone or that are over an hour old.
 */
function sweepPrivateIndexes(dir: string): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const match = PRIVATE_INDEX.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    const stale =
      Date.now() - Number(match[2]) > PRIVATE_INDEX_TTL_MS ||
      (pid !== process.pid && !processAlive(pid));
    if (stale) rmSync(path.join(dir, name), { force: true });
  }
}

function pathCommitIndex(
  cwd: string,
  paths: readonly string[],
  env: NodeJS.ProcessEnv,
): { file: string } | { error: string } {
  const where = (name: string) =>
    path.resolve(cwd, git(cwd, ["rev-parse", "--git-path", name]).stdout.trim());
  const file = where(`workit-commit-${process.pid}-${Date.now()}.index`);
  sweepPrivateIndexes(path.dirname(file));
  try {
    copyFileSync(where("index"), file);
  } catch (error) {
    return {
      error: `could not copy the index: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const indexEnv = { ...env, GIT_INDEX_FILE: file };
  const staged = (...pathspec: string[]) =>
    nulList(
      git(cwd, ["diff", "--cached", "--name-only", "-z", "--no-renames", "--", ...pathspec], {
        env: indexEnv,
      }).stdout,
    );
  const inside = new Set(staged(...paths));
  const outside = staged().filter((name) => !inside.has(name));
  if (outside.length) {
    const reset = git(cwd, ["reset", "-q", "--", ...outside.map(literalTop)], { env: indexEnv });
    if (!reset.ok) {
      rmSync(file, { force: true });
      return { error: `could not leave out the other staged changes: ${gitError(reset)}` };
    }
  }
  return { file };
}

export function gitCommit(cwd: string, input: CommitInput): ForgeResult<CommitOutcome> {
  const turn = commitTurn(cwd);
  if ("error" in turn) return failure("blocked", turn.error, "run the same commit again");
  try {
    // Its file is missing or has a stray copy beside it: any commit could record that.
    const left = turn.killed.filter(swapLeft);
    if (left.length)
      return failure(
        "blocked",
        `a killed commit left a file moved aside in ${left.join(", ")}`,
        "workit gc --unstaged --apply, then the same commit",
      );
    return commitInTurn(cwd, input, turn.killed);
  } finally {
    turn.leave();
  }
}

type CommitInput = {
  /** The new message; with `amend` and no message the amended commit's is kept. */
  message?: string | null;
  all?: boolean;
  paths?: readonly string[];
  /** With paths: commit each one's whole working tree even when staged in part. */
  whole?: boolean;
  /** Commit exactly the index; nothing is added. */
  staged?: boolean;
  /** Replace the branch's last commit (`git commit --amend`). */
  amend?: boolean;
  /** Record a commit even when it changes no file. */
  allowEmpty?: boolean;
  /** Extra `Key: value` trailers for this commit (`--trailer`, e.g. Co-Authored-By). */
  trailers?: readonly string[];
  actor: LedgerActor;
  env?: NodeJS.ProcessEnv;
};

function commitInTurn(
  cwd: string,
  input: CommitInput,
  killed: readonly string[],
): ForgeResult<CommitOutcome> {
  const given = input.message?.trim() ?? "";
  if (!given && !input.amend)
    return failure("invalid_input", "a commit message is required (-m <msg> or -F <file>)");
  const extra = (input.trailers ?? []).map((trailer) => trailer.trim());
  const malformed = extra.find((trailer) => !EXTRA_TRAILER.test(trailer));
  if (malformed !== undefined)
    return failure(
      "invalid_input",
      `--trailer ${JSON.stringify(malformed)} is not one "Key: value" line`,
      `workit git commit -m '<msg>' --trailer "Co-Authored-By: Name <email>"`,
    );
  if (extra.some((trailer) => /^workit-session:/iu.test(trailer)))
    return failure(
      "invalid_input",
      "--trailer cannot set Workit-Session: workit writes it from the acting session",
    );
  const paths = input.paths ?? [];
  if (input.all && paths.length) return failure("invalid_input", "pass --all or paths, not both");
  if (input.staged && (input.all || paths.length || input.whole))
    return failure(
      "invalid_input",
      "--staged commits the index as is: drop --all, --whole and paths",
    );
  if (input.whole && !paths.length)
    return failure(
      "invalid_input",
      "--whole applies to named paths: workit git commit --whole -- <paths>",
    );
  const progress = operationInProgress(cwd);
  if (progress && !progress.commitAllowed) return inProgressFailure(progress.operation, "commit");
  const branch = progress?.branch ?? currentBranch(cwd);
  if (!branch)
    return failure(
      "invalid_input",
      "HEAD is detached; commit on a branch (workit git branch <name>)",
    );
  // An empty repository (no ref, no reachable commit) has nothing to branch
  // from: its protected branch takes the root commit, and only that one.
  const rootOfEmpty = !headSha(cwd) && !hasAnyHistory(cwd);
  if (isProtectedTarget(cwd, branch) && !rootOfEmpty)
    return failure(
      "blocked",
      `protected_branch: ${branch} is protected by the workspace branch policy; workit never commits to it`,
      headSha(cwd)
        ? "workit git branch <feature/name>  # then commit there"
        : `workit git branch --kind feature --slug <slug>  # ${branch} has no commit yet: the work branch takes the first one`,
    );
  const previous = input.amend ? headSha(cwd) : null;
  if (input.amend && !previous)
    return failure("invalid_input", `nothing to amend: ${branch} has no commit yet`);
  if (previous) {
    const shared = sharedBranchContaining(cwd, previous, branch);
    if (!shared.ok)
      return failure(
        "blocked",
        shared.error,
        "git fsck  # inspect and repair the repository before amending",
      );
    if (shared.branch)
      return failure(
        "blocked",
        `amend_shared_commit: ${previous.slice(0, 12)} is already on ${shared.branch}, so it is not ${branch}'s own commit; workit never rewrites it`,
        "workit git commit -m '<msg>' -- <paths>  # add a new commit instead",
      );
  }
  let message = given;
  let carried: string[] = [];
  let previousTrailers: string[] = [];
  let rewrote: string | null = null;
  if (given) {
    const lint = lintCommitMessage(cwd, given);
    const wip = lint.ok ? null : wipMessage(given);
    if (wip && lintCommitMessage(cwd, wip).ok) {
      rewrote = `${given.split("\n", 1)[0]} -> ${wip.split("\n", 1)[0]}`;
      message = wip;
    } else if (!lint.ok) return failure("blocked", lint.error, lint.correction);
  }
  if (previous) {
    const kept = git(cwd, ["log", "-1", "--format=%B", previous]);
    if (!kept.ok)
      return failure("failed", `could not read the message of ${branch}: ${gitError(kept)}`);
    // --no-edit keeps the message whole; a new message carries the old trailers over.
    previousTrailers = messageTrailers(cwd, kept.stdout.trim());
    if (given) carried = previousTrailers;
    else message = kept.stdout.trim();
  }
  const session = input.actor.session;
  if (session && !SESSION_SAFE.test(session))
    return failure(
      "invalid_input",
      "WORKIT_SESSION_ID must be 1-128 characters of [A-Za-z0-9_.:@/+-]",
    );
  // A commit names its author session (commit.recorded, the trailer): the
  // same claim check as a verdict, and an id issued to a verifier or
  // reviewer never authors code (audit mv83zyg6 P2b).
  if (session) {
    const env = input.env ?? process.env;
    if (issuedBinding(cwd, session) !== null)
      return failure(
        "blocked",
        `judge_session: ${session} was issued to a verifier or reviewer subagent; it records verdicts and never authors commits`,
        "commit from the implementer's or the lead's own session (drop the --session flag; a terminal unsets the WORKIT_SESSION_ID it exported)",
      );
    const refusal = sessionClaimRefusal(env, session, cwd);
    if (refusal)
      return failure(
        "blocked",
        refusal.error,
        "commit from the session this shell really is: never set WORKIT_SESSION_ID by hand for a commit (unset it, or use the id the host put in this shell)",
      );
  }
  // A commit that only rewords (amend) or is empty on purpose needs no change.
  const changeRequired = !input.amend && !input.allowEmpty;

  // Amending an empty commit (a CI retrigger) keeps it empty without --allow-empty.
  const emptyAmend =
    previous !== null &&
    git(cwd, ["rev-parse", "--verify", "-q", `${previous}^{tree}`]).stdout.trim() ===
      git(cwd, ["rev-parse", "--verify", "-q", `${previous}~1^{tree}`]).stdout.trim();
  const args = ["commit", "--no-edit"];
  if (input.amend) args.push("--amend");
  if (input.allowEmpty || emptyAmend) args.push("--allow-empty");
  // Off (`trailers: false`): authorship is the commit.recorded row alone,
  // and an amend drops the Workit-Session trailers the old commit had.
  const trailersOn = workspaceTrailers(cwd).enabled;
  const sessionTrailer = Boolean(session) && trailersOn;
  if (trailersOn) refreshSessionHook(cwd, input.env ?? process.env);
  if (!trailersOn) {
    carried = carried.filter((trailer) => !SESSION_KEY.test(trailer));
    if (!given) message = stripSessionTrailers(message, { subject: true });
  }
  const finalMessage = withTrailers(cwd, message, [
    ...carried,
    ...extra,
    ...(sessionTrailer ? [`Workit-Session: ${session}`] : []),
  ]);
  // Only workit writes Workit-Session: the acting session's, or (trailers
  // on) the amended commit's own. A message line or a `trailer.<alias>.key`
  // config that expands a --trailer into the key never forges one.
  const allowed = new Set([
    ...(trailersOn ? sessionValues(previousTrailers) : []),
    ...(sessionTrailer && session ? [session] : []),
  ]);
  const forged = sessionValues(messageTrailers(cwd, finalMessage)).find(
    (value) => !allowed.has(value),
  );
  if (forged !== undefined)
    return failure(
      "invalid_input",
      `forged_session_trailer: the message would carry "Workit-Session: ${forged}", which workit did not add; workit writes that trailer itself`,
      "drop the Workit-Session line (or the trailer.<alias>.key config that expands into it)",
    );
  args.push("-m", finalMessage);
  let keptPartial: string[] = [];
  let partialIndex: string | null = null;
  let addArgs: string[] = [];
  if (paths.length) {
    if (paths.some((value) => value.startsWith("-") || !value.trim()))
      return failure("invalid_input", "paths must not be empty or start with -");
    // A file staged in part keeps its index entry: its staged hunks are the
    // commit, its unstaged rest stays in the working tree (--whole adds it).
    keptPartial = input.whole
      ? []
      : partiallyStaged(cwd, paths).filter((file) => !stagedByRefusal(cwd, file));
    const partial = new Set(keptPartial);
    const top = git(cwd, ["rev-parse", "--show-prefix"]).stdout.trim();
    // A path already removed from disk and index (`git rm`) has nothing to
    // add, and `git add` would fail on it; the commit below still records it.
    const tracked = new Set(nulList(git(cwd, ["ls-files", "-z", "--", ...paths]).stdout));
    const addable = paths.filter(
      (value) =>
        !partial.has(path.posix.normalize(`${top}${value.replaceAll("\\", "/")}`)) &&
        (existsSync(path.resolve(cwd, value)) ||
          [...tracked].some((file) => file === value || file.startsWith(`${value}/`))),
    );
    if (addable.length) {
      addArgs = [
        "add",
        "-A",
        "--",
        ...addable,
        ...keptPartial.map((file) => `:(exclude,top,literal)${file}`),
      ];
      const added = git(cwd, addArgs);
      if (!added.ok) return failure("failed", `git add failed: ${gitError(added)}`);
    }
    if (changeRequired && git(cwd, ["diff", "--cached", "--quiet", "HEAD", "--", ...paths]).ok)
      return nothingToCommit(`${paths.join(", ")} has no change to commit`);
    if (keptPartial.length) {
      // `--only` would take each path's working tree: commit a private index instead.
      const built = pathCommitIndex(cwd, paths, input.env ?? process.env);
      if ("error" in built) return failure("failed", built.error);
      partialIndex = built.file;
    } else args.push("--", ...paths);
  } else if (input.all) {
    const added = git(cwd, ["add", "-A"]);
    if (!added.ok) return failure("failed", `git add failed: ${gitError(added)}`);
    if (changeRequired && git(cwd, ["diff", "--cached", "--quiet"]).ok)
      return nothingToCommit("the working tree is clean");
  } else if (changeRequired) {
    const staged = git(cwd, ["diff", "--cached", "--name-only", "-z"]);
    if (staged.ok && !staged.stdout.replaceAll("\0", "")) {
      const dirt = dirtEntries(cwd);
      if (input.staged)
        return failure(
          "blocked",
          `nothing_staged: --staged commits the index, and nothing is staged${dirt.length ? ` (${dirt.length} unstaged change(s))` : ""}`,
          "workit git stage --patch <file|-> (selected hunks) or workit git stage -- <paths>, then commit --staged",
        );
      if (!dirt.length) return nothingToCommit("the working tree is clean");
      return failure(
        "blocked",
        `nothing_staged: nothing is staged and workit never commits unrelated changes implicitly (${dirt.length} changed: ${dirt
          .slice(0, 5)
          .map((entry) => entry.slice(3))
          .join(", ")}${dirt.length > 5 ? ", …" : ""})`,
        `workit git commit -m '<msg>' -- <paths>  # or --all to commit every change`,
      );
    }
  }
  // Scan staged diff lines for provider-format secrets before running hooks or
  // committing (#1246). Allowlist `.workit/security-allow` is read strictly
  // from HEAD, never from the staged index or working tree.
  const secretScan = scanStagedSecrets(cwd, {
    ...(paths.length && !partialIndex ? { paths } : {}),
    ...(partialIndex
      ? { env: { ...(input.env ?? process.env), GIT_INDEX_FILE: partialIndex } }
      : input.env
        ? { env: input.env }
        : {}),
  });
  if (secretScan.status === "blocked") {
    if (partialIndex) rmSync(partialIndex, { force: true });
    if (addArgs.length) rememberRefusedStage(cwd, paths);
    const refusal = formatSecretDiffRefusal(secretScan, "commit");
    return failure("blocked", refusal.error, refusal.unblock);
  }
  // Hooks see each file staged in part at its staged content (#907).
  let hidden: HiddenUnstaged | null = null;
  if (partialIndex) {
    const hid = hideUnstaged(cwd, keptPartial);
    if ("error" in hid) {
      rmSync(partialIndex, { force: true });
      return failure("failed", hid.error);
    }
    hidden = hid;
  }
  let committed: Run | null = null;
  let unrestored: string | null = null;
  try {
    committed = git(cwd, args, {
      timeoutMs: COMMIT_TIMEOUT_MS,
      // Decided here: the session hook's helper skips its own `workit git trailers` call.
      env: {
        ...(input.env ?? process.env),
        WORKIT_TRAILERS: trailersOn ? "on" : "off",
        ...(partialIndex ? { GIT_INDEX_FILE: partialIndex } : {}),
      },
    });
  } finally {
    try {
      unrestored = hidden?.restore(partialIndex ?? undefined, !committed?.ok) ?? null;
    } finally {
      if (partialIndex) rmSync(partialIndex, { force: true });
    }
  }
  if (!committed.ok) {
    // A path staged whole stays staged whole: a refusing hook's formatter
    // rewrite is staged too, so the retry does not read it as staged in part
    // and commit the stale copy through a private index (#792).
    if (addArgs.length) {
      git(cwd, addArgs);
      rememberRefusedStage(cwd, paths);
    }
    const output = gitOutput(committed);
    const refusal = hookRefusal(output);
    const fix = hookFixCommand(output);
    return failure(
      "failed",
      `git commit failed (${committed.error ?? "a hook or git refused it"}):\n${output}${refusal ? `\n${refusal}` : ""}${unrestored ? `\n${unrestored}` : ""}`,
      fix ? hookFixRoute(fix) : undefined,
    );
  }
  const sha = headSha(cwd);
  if (!sha) return failure("failed", "the commit did not resolve");
  forgetRefusedStage(cwd);
  if (paths.length) resyncCommittedPaths(cwd, paths);
  // A merge commit lists what it brought in relative to its first parent.
  const merge = git(cwd, ["rev-parse", "-q", "--verify", `${sha}^2`]).ok;
  const files = nulList(
    git(
      cwd,
      merge
        ? ["diff", "--name-only", "-z", `${sha}^1`, sha]
        : ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", sha],
    ).stdout,
  );
  const notes: string[] = [];
  if (unrestored) notes.push(unrestored);
  if (killed.length)
    notes.push(
      `a killed commit left unstaged changes in ${killed.join(", ")}: workit gc --unstaged --apply puts them back`,
    );
  const leftDirty = dirtEntries(cwd).length;
  if (rewrote)
    notes.push(
      `rewrote the wip subject to this repository's commit style: ${rewrote} (squash or reword it before the PR)`,
    );
  // Only a commit on the branch's own upstream needs a forced push.
  const upstream = `refs/remotes/${pushRemoteName(cwd, branch) ?? "origin"}/${branch}`;
  if (previous && git(cwd, ["merge-base", "--is-ancestor", previous, upstream]).ok)
    notes.push(
      `the amended commit ${previous.slice(0, 12)} was already pushed (${upstream.slice("refs/remotes/".length)}); publish the rewrite with: workit git push --force-with-lease`,
    );

  // Bounded row (MAX_LINE_BYTES): the subject and the first files only.
  const listed: string[] = [];
  let size = 0;
  for (const file of files) {
    size += file.length + 4;
    if (size > 1500) break;
    listed.push(file);
  }
  const row = appendObserved(cwd, {
    type: "commit.recorded",
    actor: input.actor,
    branch,
    head: sha,
    sha,
    session,
    agentId: input.actor.agentId,
    subject: (message.split("\n", 1)[0] ?? "").slice(0, 200),
    files: listed,
    fileCount: files.length,
    ...(previous ? { amended: previous } : {}),
  });
  return success({
    sha,
    branch,
    message,
    files,
    leftDirty,
    session,
    sessionTrailer,
    amended: previous,
    notes,
    keptPartial,
    recorded: row.ok ? { id: String(row.value.id) } : { error: row.error },
  });
}

// ---------------------------------------------------------------------------
// push

export type PushPlan = {
  branch: string;
  sha: string;
  remote: string;
  /** Redacted push URL (safe to print). */
  url: string;
  /** The push URL as configured (ls-remote target); never printed. */
  rawUrl: string;
  /** The remote is a local path/file URL: there is no forge account to check. */
  local: boolean;
  /**
   * A protected branch's first push: allowed only while the remote lacks the
   * branch and either has no refs at all or already holds the commit on a
   * protected branch (or a tag); executePush checks the remote before pushing.
   */
  initial?: true;
};

/** Everything `git push` needs that does not touch the network. */
export function pushPreflight(
  cwd: string,
  options: {
    branch?: string | null;
    /** A protected branch may get its first push (plan.initial); only `workit git push` asks. */
    initial?: boolean;
  } = {},
): ForgeResult<PushPlan> {
  const progress = operationInProgress(cwd);
  if (progress) return inProgressFailure(progress.operation, "push");
  const branch = options.branch ?? currentBranch(cwd);
  if (!branch) return failure("invalid_input", "HEAD is detached; push a branch");
  const protectedBranch = isProtectedTarget(cwd, branch);
  if (protectedBranch && !options.initial)
    return failure(
      "blocked",
      `protected_branch: ${branch} is protected by the workspace branch policy; workit git push never pushes to it`,
      releaseBranch(cwd, branch)
        ? `workit git push --release ${branch}  # finishing a release or hotfix; needs the release grant`
        : "workit git branch <feature/name>  # push a feature branch and open a PR",
    );
  const sha = resolveRef(cwd, `refs/heads/${branch}`);
  if (!sha) return failure("not_found", `branch ${branch} has no commit to push`);
  const remote = pushRemoteName(cwd, branch);
  if (!remote)
    return failure(
      "not_found",
      "no push remote is configured for this branch",
      "git remote add origin <url>",
    );
  const raw = pushUrl(cwd, remote);
  if (!raw)
    return failure(
      "blocked",
      `remote "${remote}" has no single push URL`,
      `git remote get-url --push --all ${remote}  # keep exactly one push URL`,
    );
  const parsed = parseRemoteUrl(raw);
  const local = parsed?.protocol === "file";
  // `git remote get-url --push` already applied the rewrites; a URL that a
  // rule would rewrite again is ambiguous. A local path is taken as is, except
  // for a protected branch's first push: its ls-remote check must read the
  // repository the push writes to.
  if ((!local || protectedBranch) && !pushTargetIsStable(cwd, raw))
    return failure(
      "blocked",
      `push_target_rewritten: the push URL of "${remote}" is rewritten by a url.*.insteadOf rule, so the destination is not the one checked`,
      "git config --get-regexp '^url\\.'  # remove the rewrite for this remote",
    );
  return success({
    branch,
    sha,
    remote,
    url: redactRemote(raw),
    rawUrl: raw,
    local,
    ...(protectedBranch ? { initial: true as const } : {}),
  });
}

/** The heads `git ls-remote` lists and whether it lists any other ref, or null when it fails. */
function remoteRefs(
  cwd: string,
  url: string,
  timeoutMs: number,
  auth?: GitNetworkAuth | null,
): { heads: Map<string, string>; other: boolean } | null {
  const listed = gitNetwork(cwd, ["ls-remote", url], timeoutMs, auth);
  if (!listed.ok) return null;
  const heads = new Map<string, string>();
  let other = false;
  for (const row of listed.stdout.split(/\r?\n/u)) {
    const [sha = "", ref = ""] = row.split(/\s+/u);
    if (!SHA.test(sha) || !ref || ref === "HEAD") continue;
    if (ref.startsWith("refs/heads/")) heads.set(ref.slice("refs/heads/".length), sha);
    else other = true;
  }
  return { heads, other };
}

/**
 * Why a protected branch's first push is refused, or null when it may go.
 * The remote must lack the branch under any letter case. A remote with no
 * refs at all (a new, empty repository) takes it unconditionally; otherwise
 * the pushed commit must already be reviewed history: an ancestor of (or
 * equal to) the tip of a branch the policy protects. Neither an unprotected
 * branch nor a tag ever counts (anyone who can push a branch can mint either),
 * so a remote with refs but no protected branch refuses: the user makes that
 * first push.
 */
function initialPushRefusal(
  cwd: string,
  plan: PushPlan,
  before: string | null,
  timeoutMs: number,
  auth?: GitNetworkAuth | null,
): ForgeResult<never> | null {
  const protectedFailure = (why: string, next?: string) =>
    failure(
      "blocked",
      `protected_branch: ${plan.branch} is protected by the workspace branch policy; ${why}`,
      next ??
        (releaseBranch(cwd, plan.branch)
          ? `workit git push --release ${plan.branch}  # finishing a release or hotfix; needs the release grant`
          : "workit git branch <feature/name>  # push a feature branch and open a PR"),
    );
  if (before !== null)
    return protectedFailure(
      `${plan.remote}/${plan.branch} already exists, so workit git push never pushes to it (only its first push to a remote without it)`,
    );
  const listed = remoteRefs(cwd, plan.rawUrl, timeoutMs, auth);
  if (!listed)
    return failure(
      "unavailable",
      `git ls-remote ${plan.url} failed, so the first push of ${plan.branch} cannot be checked`,
    );
  const lower = plan.branch.toLowerCase();
  const variant = [...listed.heads.keys()].find((name) => name.toLowerCase() === lower);
  if (variant !== undefined)
    return protectedFailure(
      `${plan.remote}/${variant} already exists, so workit git push never pushes to it (only its first push to a remote without it)`,
    );
  if (!listed.heads.size && !listed.other) return null;
  const protectedTips = [...listed.heads]
    .filter(([name]) => isProtectedTarget(cwd, name))
    .map(([, sha]) => sha);
  if (!protectedTips.length)
    return protectedFailure(
      `${plan.remote} already has refs but no protected branch, and that history is not reviewed protected history, so workit git push refuses this first push; the user makes it in a terminal`,
      `the user runs, in their own terminal: ${personStepsIn(cwd, [["git", "push", "-u", plan.remote, plan.branch]])}`,
    );
  const reviewed = [...new Set(protectedTips)].some(
    (tip) => git(cwd, ["merge-base", "--is-ancestor", plan.sha, tip]).ok,
  );
  if (reviewed) return null;
  return protectedFailure(
    `${plan.remote} already has history, so a first push must point at the tip of a protected ${plan.remote} branch or an ancestor of it, and ${plan.sha.slice(0, 12)} is neither (fetch first if that history is not local)`,
  );
}

/**
 * The remote tip workit last pushed for `branch`: the newest `push.verified`
 * row where workit actually moved the ref (`pushed: true`). A no-op push only
 * observed someone's tip (`push.noop`) and is never a lease anchor. The remote-tracking ref is never a lease (a plain `git fetch`
 * moves it to someone else's tip, which would make the force overwrite
 * them). `undefined` means workit has no record.
 */
export const recordedRemoteTip = (cwd: string, plan: PushPlan): string | undefined =>
  lastPushedHead(cwd, plan.branch) ?? undefined;

/**
 * `--force-if-includes` semantics: the remote tip was integrated locally, i.e.
 * it is reachable from the local branch or from a former tip in the branch's
 * reflog (the branch held it before an amend or rebase). Reachability only:
 * this guards what a forced push may drop.
 */
function includesRemoteTip(cwd: string, branch: string, tip: string): boolean {
  const ref = `refs/heads/${branch}`;
  if (git(cwd, ["merge-base", "--is-ancestor", tip, ref]).ok) return true;
  const reflog = git(cwd, ["reflog", "show", "--format=%H", ref, "--"]);
  const former = [
    ...new Set(
      (reflog.ok ? reflog.stdout : "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ];
  if (former.includes(tip)) return true;
  if (!former.length) return false;
  // Commits reachable from the tip but from no former tip: none means included.
  const outside = git(cwd, ["rev-list", "-n", "1", "--stdin"], {
    input: `${tip}\n${former.map((sha) => `^${sha}`).join("\n")}\n`,
  });
  return outside.ok && !outside.stdout.trim();
}

/**
 * Every commit the remote tip has and the branch lacks is a non-merge commit
 * with a patch-equivalent local commit (the same work, rebased elsewhere).
 * Only words the push advice; it never relaxes the lease guard, because a
 * merge commit can carry changes no patch-id shows.
 */
function patchEquivalent(cwd: string, branch: string, tip: string): boolean {
  const ref = `refs/heads/${branch}`;
  const merges = git(cwd, ["rev-list", "--count", "--merges", `${ref}..${tip}`]);
  if (!merges.ok || merges.stdout.trim() !== "0") return false;
  const cherry = git(cwd, ["cherry", ref, tip]);
  const lines = cherry.ok ? cherry.stdout.split("\n").filter(Boolean) : [];
  return lines.length > 0 && lines.every((line) => line.startsWith("-"));
}

export type PushOutcome = {
  remote: string;
  url: string;
  branch: string;
  sha: string;
  /** The remote tip before the push (null: the branch was new). */
  previous: string | null;
  pushed: boolean;
  forced: boolean;
  /** A protected branch's first push to a remote that lacked it. */
  initial: boolean;
  delivered: true;
  upstream: boolean;
  recorded: { id: string } | { error: string };
};

const SHA = /^[0-9a-f]{40,64}$/u;
const SHA_PREFIX = /^[0-9a-f]{7,39}$/u;

/** Resolve an abbreviated `--expect` against the known remote tips; refuse unknown or ambiguous. */
export function resolveExpectPrefix(
  prefix: string,
  tips: ReadonlyArray<string | null | undefined>,
  label: string,
): { ok: true; sha: string } | { ok: false; code: "invalid_input"; error: string } {
  const known = [...new Set(tips.filter((tip): tip is string => typeof tip === "string"))];
  if (!SHA_PREFIX.test(prefix))
    return {
      ok: false,
      code: "invalid_input",
      error: "--expect must be a commit sha (full, or an abbreviation of at least 7 hex digits)",
    };
  const matches = known.filter((tip) => tip.startsWith(prefix));
  if (matches.length === 1) return { ok: true, sha: matches[0] };
  return {
    ok: false,
    code: "invalid_input",
    error:
      matches.length > 1
        ? `--expect ${prefix} is ambiguous for ${label}; choose one of: ${matches.join(", ")}`
        : `--expect ${prefix} matches no known tip of ${label}${known.length ? `; known: ${known.join(", ")}` : ""}; pass the full sha`,
  };
}

const MESSAGES_MAX = 512 * 1024 * 1024;

/**
 * Whether what a push sends has a secret in a message: every commit that is not
 * on the target `remote` yet, and the tags. A message that git cannot read is
 * not sent.
 */
function unsentRefusal(
  cwd: string,
  remote: string,
  tips: readonly string[],
  known: readonly (string | null)[] = [],
  tags: readonly string[] = [],
): ForgeResult<never> | null {
  const read = (args: readonly string[]) =>
    askGit(cwd, ["-c", "i18n.logOutputEncoding=UTF-8", ...args], { maxBuffer: MESSAGES_MAX });
  const there = known.filter((sha) => sha !== null && resolveRef(cwd, sha) !== null) as string[];
  const remoteGlob = `refs/remotes/${remote.replace(/[[\]*?\\]/gu, "\\$&")}/*`;
  const log = read([
    "log",
    "--no-show-signature",
    "--format=%h%x1f%B%x1e",
    ...tips,
    "--not",
    `--glob=${remoteGlob}`,
    ...there,
    "--",
  ]);
  const named = tags.map((ref) => ({
    ref,
    run: read(["for-each-ref", "--format=%(objecttype)%0a%(contents)", ref]),
  }));
  if (log.status !== 0 || named.some(({ run }) => run.status !== 0))
    return failure(
      "failed",
      "messages_unread: nothing was pushed; git did not list the messages of the commits this push sends, so they cannot be read for secrets",
      `git log HEAD --not --remotes=${remote}  # see what it says, then push again`,
    );
  const refusal = messageRefusal([
    ...log.stdout
      .split("\x1e")
      .map((entry) => entry.trimStart().split("\x1f"))
      .filter(([id]) => id)
      .map(([id, text = ""]) => ({ ref: `commit ${id}`, text })),
    ...named
      .filter(({ run }) => run.stdout.startsWith("tag\n"))
      .map(({ ref, run }) => ({
        ref: `tag ${ref.replace("refs/tags/", "")}`,
        text: run.stdout.slice("tag\n".length),
      })),
  ]);
  return refusal && failure("blocked", refusal.error, refusal.unblock);
}

export function executePush(
  cwd: string,
  plan: PushPlan,
  input: {
    forceWithLease?: boolean;
    /** Allow a lease on a remote tip local history never contained (drops those commits). */
    overwriteUnintegrated?: boolean;
    expect?: string | null;
    setUpstream?: boolean;
    actor: LedgerActor;
    timeoutMs?: number;
    /** The pre-push identity check's outcome, kept on the ledger row. */
    identity?: Record<string, unknown>;
    /** Per-call HTTPS push credential (#1168); never written to ledger or output. */
    auth?: GitNetworkAuth | null;
    /** Optional probe for comparing worktree vs source checkout gh login on 403 (#1168). */
    probeAuthLogin?: (dir: string, apiHost: string) => string | null;
  },
): ForgeResult<PushOutcome> {
  const before = remoteRefTip(cwd, plan.rawUrl, `refs/heads/${plan.branch}`, {
    auth: input.auth,
  });
  if (!before.ok) return failure(before.code, before.error);
  if (plan.initial) {
    if (input.forceWithLease)
      return failure(
        "blocked",
        `protected_branch: ${plan.branch} is protected; its first push never forces`,
        "workit git push  # the first push of a protected branch to a remote without it",
      );
    const refused = initialPushRefusal(
      cwd,
      plan,
      before.sha,
      input.timeoutMs ?? PUSH_TIMEOUT_MS,
      input.auth,
    );
    if (refused) return refused;
  }
  let forced = false;
  let pushed = false;
  if (before.sha !== plan.sha) {
    const secret = unsentRefusal(cwd, plan.remote, [plan.sha], [before.sha]);
    if (secret) return secret;
    const args = ["push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no"];
    // A first push only creates: an empty lease makes git refuse it if the
    // branch appeared on the remote since it was checked (never a fast-forward
    // onto someone else's protected branch, never an overwrite).
    if (plan.initial) args.push(`--force-with-lease=refs/heads/${plan.branch}:`);
    if (input.forceWithLease) {
      const explicit = input.expect !== undefined && input.expect !== null;
      let expectSha = input.expect ?? null;
      if (explicit && !SHA.test(expectSha as string)) {
        const resolved = resolveExpectPrefix(
          expectSha as string,
          [before.sha, recordedRemoteTip(cwd, plan)],
          `${plan.remote}/${plan.branch}`,
        );
        if (!resolved.ok) return failure(resolved.code, resolved.error);
        expectSha = resolved.sha;
      }
      const integrate = `git fetch ${plan.remote} ${plan.branch} && git rebase ${plan.remote}/${plan.branch}  # or merge it; then: workit git push`;
      const recorded = explicit ? (expectSha as string) : recordedRemoteTip(cwd, plan);
      // A new branch needs no lease; otherwise workit must have recorded the tip.
      if (recorded === undefined && before.sha !== null)
        return failure(
          "blocked",
          `lease_unknown: workit has no recorded push of ${plan.branch}, so it cannot tell whose commits ${plan.remote}/${plan.branch} (${before.sha.slice(0, 12)}) holds`,
          `${integrate}  # or, after reviewing that tip: workit git push --force-with-lease --expect <sha you reviewed> (--overwrite-unintegrated only to drop commits you never had)`,
        );
      const expected = recorded ?? null;
      if (before.sha !== expected)
        return failure(
          "blocked",
          `lease_mismatch: ${plan.remote}/${plan.branch} is at ${before.sha?.slice(0, 12) ?? "(absent)"} but ${explicit ? "--expect names" : "workit last recorded"} ${expected?.slice(0, 12) ?? "(absent)"}; someone else pushed`,
          integrate,
        );
      if (
        !input.overwriteUnintegrated &&
        before.sha !== null &&
        !includesRemoteTip(cwd, plan.branch, before.sha)
      )
        return failure(
          "blocked",
          `lease_not_integrated: ${plan.remote}/${plan.branch} (${before.sha.slice(0, 12)}) was never part of local ${plan.branch}; forcing would drop it`,
          `${integrate}  # or, to drop those commits on purpose: workit git push --force-with-lease --expect ${before.sha} --overwrite-unintegrated`,
        );
      args.push(`--force-with-lease=refs/heads/${plan.branch}:${expected ?? ""}`);
      forced = true;
    }
    args.push(plan.remote, `${plan.sha}:refs/heads/${plan.branch}`);
    const run = gitNetwork(cwd, args, input.timeoutMs ?? PUSH_TIMEOUT_MS, input.auth);
    if (!run.ok) {
      const text = `${run.stderr}\n${run.stdout}`;
      if (run.timedOut) return failure("unavailable", `git push to ${plan.url} timed out`);
      if (/stale info/iu.test(text))
        return failure(
          "blocked",
          `lease_mismatch: ${plan.remote}/${plan.branch} moved while pushing`,
          `git fetch ${plan.remote} ${plan.branch} && git rebase ${plan.remote}/${plan.branch}  # or merge it; then: workit git push`,
        );
      const rejected = /non-fast-forward|fetch first|\[rejected\]/iu.test(text);
      const integrated =
        rejected && before.sha !== null && includesRemoteTip(cwd, plan.branch, before.sha);
      const equivalent =
        rejected &&
        !integrated &&
        before.sha !== null &&
        patchEquivalent(cwd, plan.branch, before.sha);
      if (before.sha !== null && (integrated || equivalent)) {
        // An amend or rebase rewrote commits that are already pushed: a fetch
        // and rebase would re-apply the old ones. The lease is the tip seen now.
        const lease =
          recordedRemoteTip(cwd, plan) === before.sha
            ? "workit git push --force-with-lease"
            : `workit git push --force-with-lease --expect ${before.sha}`;
        return failure(
          "failed",
          integrated
            ? `non_fast_forward: local ${plan.branch} was rewritten (amend or rebase) after ${plan.remote}/${plan.branch} (${before.sha.slice(0, 12)}) was pushed; that tip is already part of the local history, so do not fetch and rebase`
            : `non_fast_forward: every commit on ${plan.remote}/${plan.branch} (${before.sha.slice(0, 12)}) has a patch-equivalent commit in local ${plan.branch} (rebased elsewhere); fetching and rebasing would apply them twice`,
          integrated
            ? lease
            : `${lease} --overwrite-unintegrated  # after checking ${plan.remote}/${plan.branch} holds nothing else`,
        );
      }
      if (/non-fast-forward|fetch first|\[rejected\]/iu.test(text))
        return failure(
          "failed",
          `non_fast_forward: ${plan.remote}/${plan.branch} has commits this branch does not`,
          `git fetch ${plan.remote} && git rebase ${plan.remote}/${plan.branch}  # or, if the rewrite is intended: workit git push --force-with-lease`,
        );
      if (
        !plan.local &&
        /\b403\b|permission.*denied|denied to|authentication failed|could not read username/iu.test(
          text,
        )
      ) {
        const derived = deriveForge(plan.rawUrl);
        const forgeKind =
          input.auth?.kind ??
          (typeof input.identity?.forge === "string" ? input.identity.forge : null) ??
          derived?.kind ??
          null;
        if (forgeKind === "github") {
          const host = derived?.apiHost ?? parseRemoteUrl(plan.rawUrl)?.host ?? "github.com";
          const mismatch = worktreeIdentityMismatch(cwd, {
            apiHost: host,
            probeLogin: input.probeAuthLogin,
          });
          if (mismatch)
            return failure(
              "failed",
              `git push to ${plan.url} failed (${mismatch.detail}):\n${gitOutput(run)}`,
              mismatch.unblock,
            );
        }
      }
      return failure("failed", `git push to ${plan.url} failed:\n${gitOutput(run)}`);
    }
    pushed = true;
  }
  const after = remoteRefTip(cwd, plan.rawUrl, `refs/heads/${plan.branch}`, { auth: input.auth });
  if (!after.ok)
    return failure(
      after.code,
      `push sent but not verified: ${after.error}`,
      "workit verify-delivery push",
    );
  if (after.sha !== plan.sha)
    return failure(
      "failed",
      `push_unverified: ${plan.remote}/${plan.branch} is at ${after.sha?.slice(0, 12) ?? "(absent)"}, not the pushed ${plan.sha.slice(0, 12)}`,
      "workit verify-delivery push",
    );
  let upstream = false;
  if (input.setUpstream) {
    upstream =
      git(cwd, ["config", `branch.${plan.branch}.remote`, plan.remote]).ok &&
      git(cwd, ["config", `branch.${plan.branch}.merge`, `refs/heads/${plan.branch}`]).ok;
  }
  // Only a push that moved the ref is a lease anchor; a no-op merely observed it.
  const row = appendObserved(cwd, {
    type: pushed ? "push.verified" : "push.noop",
    actor: input.actor,
    branch: plan.branch,
    head: plan.sha,
    remote: plan.remote,
    url: plan.url,
    previous: before.sha,
    pushed,
    forced,
    ...(plan.initial ? { initial: true } : {}),
    ...(input.identity ? { identity: input.identity } : {}),
  });
  return success({
    remote: plan.remote,
    url: plan.url,
    branch: plan.branch,
    sha: plan.sha,
    previous: before.sha,
    pushed,
    forced,
    initial: plan.initial === true,
    delivered: true,
    upstream,
    recorded: row.ok ? { id: String(row.value.id) } : { error: row.error },
  });
}

// ---------------------------------------------------------------------------
// release push: finishing a git-flow release or hotfix

export type ReleaseRef = {
  kind: "branch" | "tag";
  /** The short name (`main`, `v4.1.0`). */
  name: string;
  /** The full ref (`refs/heads/main`, `refs/tags/v4.1.0`). */
  ref: string;
  /** The commit it points at (a tag peeled). */
  sha: string;
  /** A tag's line production branch: the tag's commit must be on it. */
  production?: string | null;
  /**
   * A tag's version, line and prefix (`v` + `1.4.0`): its release notes are
   * read from them. `package` names a release package (`pkg-a@0.1.0`), on the
   * workspace's own line.
   */
  release?: { version: string; track: string | null; tagPrefix: string; package?: string };
};

export type ReleasePushPlan = Omit<PushPlan, "branch" | "sha"> & {
  refs: ReleaseRef[];
  /** The workspace's production branch (git-flow production, else the default target). */
  production: string | null;
};

/**
 * One release line: the branches a release or hotfix finishes onto. The
 * workspace's own (git-flow production and develop, else the trunk) or a
 * release track's.
 */
export type ReleaseLine = {
  /** The release track's name; null for the workspace's own branches. */
  track: string | null;
  production: string;
  integration: string;
  /** Where a finished release merges back (git-flow: develop). */
  mergeBack: string[];
  /** The release tag prefix: the track's tagNamespace, then the workspace prefix. */
  tagPrefix: string;
  /** git-flow merges a release locally; elsewhere the trunk moves only through a PR. */
  gitflow: boolean;
  /** A track's branch-name templates (`release/nun-{version}`). */
  naming: { release?: string; hotfix?: string };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The branch policy's `releaseTagPrefix` for `cwd`, else the workspace's own
 * top-level one; undefined when neither is set or readable.
 */
function policyTagPrefix(cwd: string): unknown {
  let fromPolicy: unknown;
  try {
    const selected = resolveRuntimeWorkspacePolicy(
      cwd,
      "branch",
      process.env.WORKIT_PROFILE?.trim() || undefined,
    ).policy as Record<string, unknown> | undefined;
    fromPolicy = selected?.releaseTagPrefix;
  } catch (error) {
    unlessStopped(error);
    fromPolicy = undefined;
  }
  return typeof fromPolicy === "string" ? fromPolicy : workspaceReleaseTagPrefix(cwd);
}

/**
 * The release tag prefix someone set for `cwd`: the branch policy's
 * `releaseTagPrefix`, else git-flow's `gitflow.prefix.versiontag` (which may be
 * empty). Null when neither is set, where releaseLinesOf falls back to `v`.
 */
export function configuredTagPrefix(cwd: string): string | null {
  const policy = policyTagPrefix(cwd);
  if (typeof policy === "string") return policy.trim();
  const flow = git(cwd, ["config", "--get", "gitflow.prefix.versiontag"]);
  return flow.ok ? flow.stdout.trim() : null;
}

/**
 * The workspace's release lines: its own first, then one per release track
 * (core/release-tracks.ts reads them leniently). The tag prefix is the
 * branch policy's (releaseTagPrefixOf); a track adds its `tagNamespace`. A
 * track's `strategy`, else the workspace preset, decides whether it is git-flow.
 */
export function releaseLinesOf(cwd: string): ReleaseLine[] {
  const { preset, branches, production } = releaseBranchesOf(cwd);
  const prefix = releaseTagPrefixOf(cwd, policyTagPrefix(cwd));
  const trunk = production ?? "main";
  const lines: ReleaseLine[] = [
    {
      track: null,
      production: branches[0] ?? trunk,
      integration: branches[1] ?? trunk,
      mergeBack: branches[1] ? [branches[1]] : [],
      tagPrefix: prefix,
      gitflow: branches.length > 0,
      naming: {},
    },
  ];
  let raw: unknown;
  try {
    raw = resolveRuntimeReleaseTracks(cwd)?.releaseTracks;
  } catch (error) {
    unlessStopped(error);
    return lines;
  }
  for (const track of readReleaseTracks(raw).tracks) {
    const value = isRecord(raw) ? raw[track.name] : undefined;
    const entry: Record<string, unknown> = isRecord(value) ? value : {};
    const strategy = typeof entry.strategy === "string" ? entry.strategy : preset;
    const namespace = typeof entry.tagNamespace === "string" ? entry.tagNamespace.trim() : "";
    lines.push({
      track: track.name,
      production: track.productionBranch,
      integration: track.integrationBranch,
      // git-flow always merges a release back into the integration branch.
      mergeBack: track.mergeBackBranches.length
        ? track.mergeBackBranches
        : [track.integrationBranch],
      tagPrefix: `${namespace}${prefix}`,
      gitflow: strategy === "gitflow",
      naming: { release: track.naming.release, hotfix: track.naming.hotfix },
    });
  }
  return lines;
}

/**
 * The line a release tag belongs to: its prefix and a digit (`v4.1.0`,
 * `1.4.0` with an empty prefix, `nun/v2`); the longest matching prefix wins.
 * Null for any other tag.
 */
const lineOfTag = (tag: string, lines: readonly ReleaseLine[]): ReleaseLine | null =>
  lines
    .filter(
      (line) => tag.startsWith(line.tagPrefix) && /^\d/u.test(tag.slice(line.tagPrefix.length)),
    )
    .toSorted((a, b) => b.tagPrefix.length - a.tagPrefix.length)[0] ?? null;

/**
 * A floating alias's version (`1` of `v1`, `1.4` of `v1.4`): a major or minor
 * with no patch. It never gets a forge release and moves only with
 * `workit release tag <vX.Y.Z> --float-major` (#650, #1015).
 */
export const isAliasVersion = (version: string): boolean => /^\d+(\.\d+)?$/u.test(version);

/**
 * What `workit git push --release` may push: the git-flow production and
 * develop branches (and a git-flow release track's production, integration
 * and merge-back branches) and release tags (the policy's tag prefix and a
 * digit), nothing else, each by its local ref. Everything else stays on the
 * feature-branch path (`workit git push`, `workit pr create`).
 */
export function releasePushPreflight(
  cwd: string,
  names: readonly string[],
  /** The remote a caller already checked (`release tag`: its trunk's push remote); else the branch's. */
  options: { remote?: string | null } = {},
): ForgeResult<ReleasePushPlan> {
  const progress = operationInProgress(cwd);
  if (progress) return inProgressFailure(progress.operation, "push");
  const wanted = [...new Set(names)];
  if (!wanted.length) return failure("invalid_input", "name the release refs to push");
  const { preset, production } = releaseBranchesOf(cwd);
  const lines = releaseLinesOf(cwd);
  const tracks = lines.filter((line) => line.track !== null && line.gitflow);
  const branches = [
    ...new Set([
      ...releaseBranchesOf(cwd).branches,
      ...tracks.flatMap((line) => [line.production, line.integration, ...line.mergeBack]),
    ]),
  ];
  const tagShape = `${lines[0].tagPrefix}<version>`;
  const { packages } = workspaceReleasePackages(cwd);
  const tagShapes = [tagShape, ...packageTagShapes(packages)].join(", ");
  const refs: ReleaseRef[] = [];
  for (const raw of wanted) {
    if (raw.startsWith("-") || raw.includes(":"))
      return failure("invalid_input", `${raw} is not a ref name (refspecs are not accepted)`);
    const tagName = raw.replace(/^refs\/tags\//u, "");
    const branchName = raw.replace(/^refs\/heads\//u, "");
    const tag = raw.startsWith("refs/heads/") ? null : resolveRef(cwd, `refs/tags/${tagName}`);
    const branch = raw.startsWith("refs/tags/")
      ? null
      : resolveRef(cwd, `refs/heads/${branchName}`);
    if (tag && branch)
      return failure(
        "invalid_input",
        `${raw} names both a branch and a tag`,
        `workit git push --release refs/heads/${raw}  # or refs/tags/${raw}`,
      );
    if (tag) {
      const line = lineOfTag(tagName, lines);
      // A package tag rides the workspace's own line: same production, same rules.
      const owned = packageOfTag(tagName, packages);
      if (owned && (!line || owned.pkg.tagNamespace.length > line.tagPrefix.length)) {
        refs.push({
          kind: "tag",
          name: tagName,
          ref: `refs/tags/${tagName}`,
          sha: tag,
          production,
          release: {
            version: owned.version,
            track: null,
            tagPrefix: owned.pkg.tagNamespace,
            package: owned.pkg.name,
          },
        });
        continue;
      }
      if (!line)
        return failure(
          "blocked",
          `release_push_refused: tag ${tagName} is not a release tag (${tagShapes})`,
          `git tag -a ${tagShape} -m <message>  # then: workit git push --release ${tagShape}`,
        );
      const version = tagName.slice(line.tagPrefix.length);
      if (isAliasVersion(version)) {
        const major = `${line.tagPrefix}${version.split(".")[0]}`;
        return failure(
          "blocked",
          `alias_tag: ${tagName} is a floating alias tag, not a release; git push --release never moves it or gives it a forge release`,
          `workit release tag ${major}.<minor>.<patch> --float-major  # moves ${major} to that released version, no forge release`,
        );
      }
      refs.push({
        kind: "tag",
        name: tagName,
        ref: `refs/tags/${tagName}`,
        sha: tag,
        production: line.track === null ? production : line.production,
        release: {
          version,
          track: line.track,
          tagPrefix: line.tagPrefix,
        },
      });
      continue;
    }
    if (!branch) return failure("not_found", `${raw} is not a local branch or tag`);
    if (!branches.some((name) => name.toLowerCase() === branchName.toLowerCase()))
      return failure(
        "blocked",
        branches.length
          ? `release_push_refused: ${branchName} is not a git-flow release branch (${branches.join(", ")})`
          : `release_push_refused: the ${preset} policy lands ${branchName} only through a reviewed PR; workit git push --release pushes ${tagShape} tags there, not branches`,
        branches.length
          ? "workit git push  # a feature, bugfix, release or hotfix branch, then: workit pr create"
          : `workit pr create --base ${branchName}  # then tag the merged commit and: workit git push --release ${tagShape}`,
      );
    refs.push({ kind: "branch", name: branchName, ref: `refs/heads/${branchName}`, sha: branch });
  }
  const remote =
    options.remote ?? pushRemoteName(cwd, refs.find((ref) => ref.kind === "branch")?.name ?? null);
  if (!remote)
    return failure(
      "not_found",
      "no push remote is configured for this repository",
      "git remote add origin <url>",
    );
  const raw = pushUrl(cwd, remote);
  if (!raw)
    return failure(
      "blocked",
      `remote "${remote}" has no single push URL`,
      `git remote get-url --push --all ${remote}  # keep exactly one push URL`,
    );
  const local = parseRemoteUrl(raw)?.protocol === "file";
  if (!local && !pushTargetIsStable(cwd, raw))
    return failure(
      "blocked",
      `push_target_rewritten: the push URL of "${remote}" is rewritten by a url.*.insteadOf rule, so the destination is not the one checked`,
      "git config --get-regexp '^url\\.'  # remove the rewrite for this remote",
    );
  return success({
    refs,
    remote,
    url: redactRemote(raw),
    rawUrl: raw,
    local,
    production,
  });
}

export type ReleasePushOutcome = {
  remote: string;
  url: string;
  refs: Array<ReleaseRef & { previous: string | null; pushed: boolean }>;
  recorded: { id: string } | { error: string };
};

/** The refusal (error, unblock) of a withdrawn tag that a retag may have moved: it names no commit. */
export const movedTagRefusal = (remote: string | null, tag: string): [string, string] => [
  `tag_withdrawn: ${remote} had ${tag} and no longer does, and a retag may have moved it, so the commit it named is unknown; a release tag names one commit for ever, so nothing was tagged or pushed`,
  "release the next version",
];

/** The steps that publish a withdrawn release tag again, on the `commit` it named; `refs` go in the same push. */
export function putTagBack(
  cwd: string,
  tag: string,
  commit: string,
  refs: readonly string[] = [tag],
): string[][] {
  const here = resolveRef(cwd, `refs/tags/${tag}`);
  const at = ["git", "-C", path.resolve(cwd), "tag"];
  return [
    ...(here && here !== commit ? [[...at, "-d", tag]] : []),
    ...(here === commit ? [] : [[...at, "-a", tag, "-m", `Release ${tag}`, commit]]),
    workitWords(cwd, "git push", ["--release", refs.join(",")]),
  ];
}

/**
 * Push the planned release refs in one atomic push: a branch only fast
 * forward, a tag only when the remote lacks it (a release tag never moves),
 * never forced. Success only when every remote tip observed afterwards is the
 * local one; recorded as one `release.pushed` row.
 */
export function executeReleasePush(
  cwd: string,
  plan: ReleasePushPlan,
  input: {
    actor: LedgerActor;
    grant: string;
    timeoutMs?: number;
    identity?: Record<string, unknown>;
    /** Per-call HTTPS push credential (#1168); never written to ledger or output. */
    auth?: GitNetworkAuth | null;
  },
): ForgeResult<ReleasePushOutcome> {
  const previous = new Map<string, string | null>();
  for (const ref of plan.refs) {
    const before = remoteRefTip(cwd, plan.rawUrl, ref.ref, { auth: input.auth });
    if (!before.ok) return failure(before.code, before.error);
    previous.set(ref.ref, before.sha);
    const last = ref.kind === "tag" && !before.sha ? publishedTag(cwd, ref.name, plan.url) : null;
    if (last?.commit === null && last.movedTo !== ref.sha)
      return failure("blocked", ...movedTagRefusal(plan.remote, ref.name));
    const was = last?.commit;
    if (was && was !== ref.sha)
      return failure(
        "blocked",
        `tag_withdrawn: ${plan.remote} had ${ref.name} at ${was.slice(0, 12)}, not ${ref.sha.slice(0, 12)}; a release tag names one commit for ever${resolveRef(cwd, was) ? ". The command puts it back there; else release the next version" : ""}`,
        resolveRef(cwd, was)
          ? personSteps(putTagBack(cwd, ref.name, was))
          : `release the next version: the commit of ${ref.name} is not in this checkout`,
      );
    if (before.sha === null || before.sha === ref.sha) continue;
    if (ref.kind === "tag")
      return failure(
        "blocked",
        `tag_exists: ${plan.remote} already has ${ref.name} at ${before.sha.slice(0, 12)}, not ${ref.sha.slice(0, 12)}; a release tag never moves`,
        `to drop the local tag, then tag the next version: ${personLine(["git", "-C", path.resolve(cwd), "tag", "-d", ref.name])}; only when the published ${ref.name} is on the wrong commit, ask the user to run: ${workitAt(cwd, "release retag", [ref.name, ref.sha.slice(0, 12)])}`,
      );
    if (!git(cwd, ["merge-base", "--is-ancestor", before.sha, ref.sha]).ok)
      return failure(
        "failed",
        `non_fast_forward: ${plan.remote}/${ref.name} (${before.sha.slice(0, 12)}) is not part of local ${ref.name}; a release push never rewrites it`,
        `git fetch ${plan.remote} ${ref.name} && git switch ${ref.name} && git merge --ff-only ${plan.remote}/${ref.name}  # then: workit git push --release ${ref.name}`,
      );
  }
  // A release tag marks a commit its line's production branch already has
  // (on the remote, or as this push moves it): never an unmerged feature
  // commit, and never another line's production (a nun/ tag on master).
  const tags = plan.refs.filter((ref) => ref.kind === "tag");
  const contains = (tip: string, sha: string) =>
    git(cwd, ["merge-base", "--is-ancestor", sha, tip]).ok;
  for (const tag of tags) {
    const production = tag.production ?? plan.production;
    let remoteTip: string | null = null;
    if (production) {
      const tip = remoteRefTip(cwd, plan.rawUrl, `refs/heads/${production}`, { auth: input.auth });
      if (!tip.ok) return failure(tip.code, tip.error);
      remoteTip = tip.sha;
    }
    const pushed = plan.refs.find(
      (ref) => ref.kind === "branch" && ref.name.toLowerCase() === production?.toLowerCase(),
    );
    const released =
      (remoteTip !== null && contains(remoteTip, tag.sha)) ||
      (pushed !== undefined && contains(pushed.sha, tag.sha));
    if (!released)
      return failure(
        "blocked",
        `tag_unreleased: ${tag.name} (${tag.sha.slice(0, 12)}) is not on ${plan.remote}/${production ?? "the production branch"}${pushed ? ` or the ${production} in this push` : ""}; a release tag marks a commit that already landed on its line's production branch`,
        `land it through a PR first (workit pr create), git fetch ${plan.remote}, then tag the merged commit`,
      );
  }
  const pending = plan.refs.filter((ref) => previous.get(ref.ref) !== ref.sha);
  if (pending.length) {
    const secret = unsentRefusal(
      cwd,
      plan.remote,
      pending.map((ref) => ref.sha),
      [...previous.values()],
      pending.filter((ref) => ref.kind === "tag").map((ref) => ref.ref),
    );
    if (secret) return secret;
    const run = gitNetwork(
      cwd,
      [
        "push",
        "--porcelain",
        "--atomic",
        "--no-follow-tags",
        "--recurse-submodules=no",
        plan.remote,
        ...pending.map((ref) =>
          ref.kind === "tag" ? `${ref.ref}:${ref.ref}` : `${ref.sha}:${ref.ref}`,
        ),
      ],
      input.timeoutMs ?? PUSH_TIMEOUT_MS,
      input.auth,
    );
    if (!run.ok)
      return run.timedOut
        ? failure("unavailable", `git push to ${plan.url} timed out`)
        : failure("failed", `git push to ${plan.url} failed:\n${gitOutput(run)}`);
  }
  for (const ref of plan.refs) {
    const after = remoteRefTip(cwd, plan.rawUrl, ref.ref, { auth: input.auth });
    if (!after.ok) return failure(after.code, `push sent but not verified: ${after.error}`);
    if (after.sha !== ref.sha)
      return failure(
        "failed",
        `push_unverified: ${plan.remote} ${ref.ref} is at ${after.sha?.slice(0, 12) ?? "(absent)"}, not ${ref.sha.slice(0, 12)}`,
      );
  }
  const refs = plan.refs.map((ref) => ({
    ...ref,
    previous: previous.get(ref.ref) ?? null,
    pushed: pending.includes(ref),
  }));
  const row = appendObserved(cwd, {
    type: "release.pushed",
    actor: input.actor,
    remote: plan.remote,
    url: plan.url,
    refs: refs.map(({ ref, sha, previous: before, pushed }) => ({
      ref,
      sha,
      previous: before,
      pushed,
    })),
    grant: input.grant,
    ...(input.identity ? { identity: input.identity } : {}),
  });
  return success({
    remote: plan.remote,
    url: plan.url,
    refs,
    recorded: row.ok ? { id: String(row.value.id) } : { error: row.error },
  });
}

/** A remote tag's own value (`sha`: a tag object or a commit) and the commit it names; null when absent. */
export function remoteTagValue(
  cwd: string,
  rawUrl: string,
  tag: string,
): ForgeResult<{ sha: string; commit: string } | null> {
  const ref = `refs/tags/${tag}`;
  if (rawUrl.startsWith("-") || tag.startsWith("-"))
    return failure("invalid_input", "remote and tag must not start with -");
  const listed = gitNetwork(cwd, ["ls-remote", rawUrl, ref, `${ref}^{}`], GIT_TIMEOUTS.network);
  if (!listed.ok)
    return failure(
      "unavailable",
      `git ls-remote ${redactRemote(rawUrl)} failed (unreachable or not authorized)`,
    );
  const rows = new Map(
    listed.stdout
      .split(/\r?\n/u)
      .map((row) => row.split(/\s+/u))
      .filter(([sha, name]) => sha && name)
      .map(([sha, name]) => [name, sha]),
  );
  const sha = rows.get(ref);
  return success(sha ? { sha, commit: rows.get(`${ref}^{}`) ?? sha } : null);
}

/**
 * Move a floating alias tag (`v1`) on the remote to `target`, a released
 * commit, as a lightweight tag: forced, but leased on `previous` (the value
 * read when planning; null: the remote must not have it yet), so a
 * concurrent move refuses. The only tag push that moves a tag; never a forge
 * release. Verified afterwards, then the local alias follows the remote.
 */
export function moveAliasTag(
  cwd: string,
  input: {
    remote: string;
    rawUrl: string;
    alias: string;
    target: string;
    previous: string | null;
    timeoutMs?: number;
  },
): ForgeResult<void> {
  const ref = `refs/tags/${input.alias}`;
  if (!SHA.test(input.target) || (input.previous !== null && !SHA.test(input.previous)))
    return failure("invalid_input", "the alias target and its lease must be full shas");
  const run = gitNetwork(
    cwd,
    [
      "push",
      "--porcelain",
      "--no-follow-tags",
      "--recurse-submodules=no",
      `--force-with-lease=${ref}:${input.previous ?? ""}`,
      input.remote,
      `${input.target}:${ref}`,
    ],
    input.timeoutMs ?? PUSH_TIMEOUT_MS,
  );
  if (!run.ok) {
    if (run.timedOut) return failure("unavailable", `git push of ${ref} timed out`);
    const text = gitOutput(run);
    return /stale info|already exists|fetch first/iu.test(text)
      ? failure(
          "blocked",
          `alias_moved: ${input.remote} ${input.alias} changed since it was read; nothing was moved`,
          `rerun the same workit release tag --float-major  # reads ${input.alias} again`,
        )
      : failure("failed", `git push of ${ref} failed:\n${text}`);
  }
  const after = remoteTagValue(cwd, input.rawUrl, input.alias);
  if (!after.ok) return failure(after.code, `push sent but not verified: ${after.error}`);
  if (after.data?.commit !== input.target)
    return failure(
      "failed",
      `push_unverified: ${input.remote} ${ref} is at ${after.data?.commit.slice(0, 12) ?? "(absent)"}, not ${input.target.slice(0, 12)}`,
    );
  // Best effort: a stale local alias would only make a later fetch of tags clash.
  git(cwd, ["update-ref", ref, input.target]);
  return success(undefined);
}

/**
 * Move a published release tag (`workit release retag`, user-approved) to
 * `target`: the local tag is rewritten (annotated with `message` when the
 * published one was, else lightweight), then pushed forced but leased on
 * `previous` (the remote tag's value read when planning), so a concurrent
 * move refuses. Verified afterwards; on a failed push the local tag goes
 * back to `previous` when it had that value.
 */
export function moveReleaseTag(
  cwd: string,
  input: {
    remote: string;
    rawUrl: string;
    tag: string;
    target: string;
    previous: string;
    message: string | null;
    timeoutMs?: number;
  },
): ForgeResult<{ value: string }> {
  const ref = `refs/tags/${input.tag}`;
  if (!SHA.test(input.target) || !SHA.test(input.previous))
    return failure("invalid_input", "the tag target and its lease must be full shas");
  if (input.tag.startsWith("-") || input.remote.startsWith("-"))
    return failure("invalid_input", "remote and tag must not start with -");
  const local = git(cwd, ["rev-parse", "--verify", "-q", ref]);
  const before = local.ok ? local.stdout.trim() : null;
  const made =
    input.message === null
      ? git(cwd, ["update-ref", ref, input.target])
      : git(cwd, ["tag", "-f", "-a", "-F", "-", input.tag, input.target], {
          input: input.message,
        });
  if (!made.ok) return failure("failed", `could not write ${ref}: ${gitError(made)}`);
  const value = git(cwd, ["rev-parse", "--verify", "-q", ref]).stdout.trim();
  const restore = () => {
    if (before) git(cwd, ["update-ref", ref, before]);
    else git(cwd, ["update-ref", "-d", ref]);
  };
  const run = gitNetwork(
    cwd,
    [
      "push",
      "--porcelain",
      "--no-follow-tags",
      "--recurse-submodules=no",
      `--force-with-lease=${ref}:${input.previous}`,
      input.remote,
      `${ref}:${ref}`,
    ],
    input.timeoutMs ?? PUSH_TIMEOUT_MS,
  );
  if (!run.ok) {
    restore();
    if (run.timedOut) return failure("unavailable", `git push of ${ref} timed out`);
    const text = gitOutput(run);
    return /stale info|already exists|fetch first/iu.test(text)
      ? failure(
          "blocked",
          `tag_moved: ${input.remote} ${input.tag} changed since it was read; nothing was moved`,
          `rerun the same workit release retag  # reads ${input.tag} again and asks again`,
        )
      : failure("failed", `git push of ${ref} failed:\n${text}`);
  }
  const after = remoteTagValue(cwd, input.rawUrl, input.tag);
  if (!after.ok) return failure(after.code, `push sent but not verified: ${after.error}`);
  if (after.data?.commit !== input.target)
    return failure(
      "failed",
      `push_unverified: ${input.remote} ${ref} is at ${after.data?.commit.slice(0, 12) ?? "(absent)"}, not ${input.target.slice(0, 12)}`,
    );
  return success({ value });
}

/**
 * Delete a remote branch only while it still points at `expectedTip`
 * (`--force-with-lease=refs/heads/<b>:<tip> --delete`). `lease` is false when
 * the tip moved; nothing is deleted then.
 */
export function deleteRemoteBranch(
  cwd: string,
  target: string,
  branch: string,
  expectedTip: string,
  options: { timeoutMs?: number } = {},
): { ok: true } | { ok: false; lease: boolean; error: string } {
  if (target.startsWith("-") || branch.startsWith("-") || !SHA.test(expectedTip))
    return { ok: false, lease: false, error: "invalid branch deletion target" };
  if (isProtectedTarget(cwd, branch))
    return {
      ok: false,
      lease: false,
      error: `${branch} is a protected branch; it is never deleted`,
    };
  const run = gitNetwork(
    cwd,
    [
      "push",
      "--no-follow-tags",
      "--recurse-submodules=no",
      `--force-with-lease=refs/heads/${branch}:${expectedTip}`,
      "--delete",
      target,
      branch,
    ],
    options.timeoutMs ?? PUSH_TIMEOUT_MS,
  );
  if (run.ok) return { ok: true };
  const text = `${run.stderr}\n${run.stdout}`;
  return /stale info|cannot lock ref|fetch first|non-fast-forward/iu.test(text)
    ? {
        ok: false,
        lease: true,
        error: "the remote branch tip changed before deletion",
      }
    : { ok: false, lease: false, error: gitError(run) };
}
