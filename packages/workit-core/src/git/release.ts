// `workit release start|finish|publish`: a git-flow release or hotfix without
// the git-flow binary, with `git flow release finish` semantics.
//
// - start cuts release/<version> (hotfix/<version> from production) on the
//   line's integration branch through gitBranch, locally. It never pushes.
// - finish (local half, here): --no-ff merge of the release branch into
//   production, an annotated tag <prefix><version> on that merge (message: the
//   changelog section when there is one), a --no-ff merge of the tag into
//   every merge-back branch (git-flow merges back through the tag), then
//   `git branch -d` of the release branch. Every step is decided from the
//   repository state plus the ledger rows of earlier runs, so an interrupted
//   finish resumes without repeating a merge or a tag. The CLI verb then
//   pushes production, the merge-back branches and the tag through the
//   existing `--release` push, publishes the forge release and verifies it.
// - publish is the one path that pushes a release branch (verbs/release.ts).
import { readLedger, appendObserved, type LedgerActor } from "../ledger";
import { failure, success, type ForgeResult } from "../forge/types";
import { vcsConfig } from "../core/vcs-config";
import { trackBranchName } from "../core/release-tracks";
import { resolveChangelogPaths } from "../core/changelog-gate";
import {
  packageChangelogFile,
  packageOfTag,
  workspaceReleasePackages,
  type ReleasePackage,
} from "../core/release-packages";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  resolveRuntimeWorkspacePolicy,
  workspaceChangelog,
  workspaceReleaseNotes,
  workspaceReleaseNotesLocale,
  type ReleaseNotesMode,
} from "../core/workspaces";
import {
  compareUrl,
  highlightsOf,
  previousTag,
  renderReleaseNotes,
  withLanguageLine,
} from "../core/release-notes";
import {
  git,
  gitBranch,
  gitError,
  inProgressFailure,
  operationInProgress,
  releaseLinesOf,
  type ReleaseLine,
} from "./ops";
import {
  currentBranch,
  deriveForge,
  fetchRefs,
  gitCommonDir,
  pushRemoteName,
  pushUrl,
  remoteRefTip,
  resolveRef,
} from "./rev";

export type ReleaseKind = "release" | "hotfix";

const VERSION = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,99}$/u;
const PLACEHOLDER = /\{[^}]*\}/gu;

const validVersion = (version: string): boolean =>
  VERSION.test(version) && !version.includes("..") && !version.endsWith(".lock");

/** The branch template of a line and kind: the track's naming, else `<kind>/{version}`. */
const templateOf = (line: ReleaseLine, kind: ReleaseKind): string => {
  const template = line.naming[kind];
  if (!template) return `${kind}/{version}`;
  return /\{[^}]*\}/u.test(template) ? template : `${template.replace(/\/?\*?$/u, "")}/{version}`;
};

const branchFor = (line: ReleaseLine, kind: ReleaseKind, version: string): string =>
  trackBranchName({ naming: line.naming }, kind, version) ?? `${kind}/${version}`;

/** The version a release branch name carries under `template`, or null. */
const versionIn = (template: string, branch: string): string | null => {
  const pattern = template
    .split(PLACEHOLDER)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    .join("(.+)");
  const match = new RegExp(`^${pattern}$`, "u").exec(branch);
  return match?.[1] && validVersion(match[1]) ? match[1] : null;
};

type ReleaseRow = Record<string, unknown> & { type: string };

/** This repository's release.* ledger rows, oldest first. */
const releaseRows = (cwd: string): ReleaseRow[] => {
  const ledger = readLedger(cwd);
  if (!ledger.ok) return [];
  return ledger.value.rows.filter((row) => row.type.startsWith("release."));
};

const record = (cwd: string, actor: LedgerActor, row: ReleaseRow): void => {
  appendObserved(cwd, { ...row, actor });
};

/**
 * What a release verb was doing when it stopped: its newest `<step>_started`
 * row for `key` with no `<step>_done` row after it. Written before the act,
 * so a verb run again tells its own unfinished tag, branch or publish from
 * somebody else's.
 */
export function unfinishedStep(
  cwd: string,
  step: ReleaseStep,
  key: { tag: string } | { branch: string },
): ReleaseRow | null {
  const [[field, value]] = Object.entries(key);
  const last = releaseRows(cwd).findLast(
    (row) =>
      row[field] === value &&
      (row.type === `release.${step}_started` || row.type === `release.${step}_done`),
  );
  return last?.type === `release.${step}_started` ? last : null;
}

/** `tag`: a tag and its push; `push`: a tag sent to the remote; `draft`: publishing a draft; `branch`: `release start`; `retag`. */
export type ReleaseStep = "tag" | "push" | "draft" | "branch" | "retag";

export const recordStep = (
  cwd: string,
  actor: LedgerActor,
  step: ReleaseStep,
  at: "started" | "done",
  row: Record<string, unknown>,
): void => record(cwd, actor, { ...row, type: `release.${step}_${at}` });

/**
 * Whether the remote ever had `tag`, from this repository's ledger: the commit
 * a verified push put there (or a retag moved it to), `maybe` when a push was
 * sent and its run ended before it learnt the outcome, else `never`.
 */
export function tagHistory(
  cwd: string,
  tag: string,
): { state: "had" | "maybe"; head: string } | { state: "never" } {
  const rows = releaseRows(cwd);
  const ref = `refs/tags/${tag}`;
  for (const row of rows.toReversed()) {
    if (row.type === "release.retagged" && row.tag === tag)
      return { state: "had", head: String(row.to) };
    if (row.type !== "release.pushed" || !Array.isArray(row.refs)) continue;
    const pushed = (row.refs as Array<{ ref?: unknown; sha?: unknown }>).find(
      (entry) => entry.ref === ref,
    );
    if (pushed) return { state: "had", head: String(pushed.sha) };
  }
  const sent = unfinishedStep(cwd, "push", { tag });
  return sent ? { state: "maybe", head: String(sent.head) } : { state: "never" };
}

/**
 * After a push of `tag` returned an error: close the step when the remote
 * provably never got it (nothing was sent, or it lacks the tag now).
 */
export function pushRefused(
  cwd: string,
  actor: LedgerActor,
  input: { tag: string; remote: string | null; error: string },
): void {
  const sent = /^(?:git push |push sent|push_unverified)/u.test(input.error);
  const url = input.remote ? pushUrl(cwd, input.remote) : null;
  const tip = sent && url ? remoteRefTip(cwd, url, `refs/tags/${input.tag}`) : null;
  if (!sent || (tip?.ok && tip.sha === null))
    recordStep(cwd, actor, "push", "done", { tag: input.tag });
}

/** A version tag names one commit for ever: one the remote had and lacks now is not pushed again unasked. */
const withdrawnTag = (
  cwd: string,
  input: { tag: string; remote: string; next: string },
  history: { state: "had" | "maybe"; head: string },
): ForgeResult<never> => {
  const { tag, remote } = input;
  const local = resolveRef(cwd, `refs/tags/${tag}`);
  const at = history.head.slice(0, 12);
  return failure(
    "blocked",
    `tag_withdrawn: ${remote} ${history.state === "had" ? "had" : "may have had"} ${tag} at ${at} (${history.state === "had" ? "a push put it there" : "a run stopped while it pushed it"}) and lacks it now; ${local ? `here it is at ${local.slice(0, 12)}` : "it is not here either"}. A version tag names one commit for ever, so nothing was tagged or pushed`,
    `${input.next}  # the next version, when ${tag} was withdrawn; or, to publish ${at} as ${tag} ${history.state === "had" ? "again" : "after all"}: ${local === history.head ? "" : `${local ? `git tag -d ${tag} && ` : ""}git tag -a ${tag} ${at} -m ${tag} && `}workit git push --release ${tag}`,
  );
};

/** Whether the local `tag` is an annotated tag with one of `messages`: the one a run made, not the user's own. */
const isOwnTag = (cwd: string, tag: string, messages: readonly string[]): boolean => {
  const ref = `refs/tags/${tag}`;
  const flat = (text: string) => text.replace(/\s+/gu, " ").trim();
  if (git(cwd, ["cat-file", "-t", ref]).stdout.trim() !== "tag") return false;
  // Subject and body: never a signature git added.
  const read = git(cwd, ["for-each-ref", "--format=%(contents:subject)%0a%(contents:body)", ref]);
  return read.ok && messages.some((message) => flat(message) === flat(read.stdout));
};

/**
 * The tag a stopped run of this verb made, to go on from: at the commit that
 * run recorded, here or on `remote`, and never seen there before when it is
 * not there now. Production is fetched first, so the push can place the
 * commit on it. Null: no such tag, and the verb decides as for any other.
 */
export function unfinishedTag(
  cwd: string,
  input: {
    tag: string;
    remote: string | null;
    production: string;
    at?: string | null;
    /** The command that releases the next version instead. */
    next: string;
    /** The message a run gives the tag on a commit. */
    message: (head: string) => string;
  },
): ForgeResult<ReleaseRow | null> {
  const { tag, remote, production } = input;
  const row = unfinishedStep(cwd, "tag", { tag });
  if (!remote || !row) return success(null);
  const history = tagHistory(cwd, tag);
  const fetched = fetchRefs(cwd, remote, [
    `+refs/heads/${production}:refs/remotes/${remote}/${production}`,
  ]);
  if (!fetched.ok) return failure(fetched.code, fetched.error);
  const ref = `refs/tags/${tag}`;
  const tip = remoteRefTip(cwd, pushUrl(cwd, remote) ?? remote, ref);
  if (!tip.ok) return failure(tip.code, tip.error);
  if (!tip.sha && history.state !== "never")
    return withdrawnTag(cwd, { tag, remote, next: input.next }, history);
  const at = input.at?.trim();
  if (at && (at.startsWith("-") || resolveRef(cwd, at) !== row.head)) return success(null);
  const local = resolveRef(cwd, ref);
  if (local && tip.sha && local !== tip.sha)
    return failure(
      "blocked",
      `tag_exists: ${remote} already has ${tag} at ${tip.sha.slice(0, 12)}, not ${local.slice(0, 12)} as here; a release tag never moves`,
      `git tag -d ${tag} && ${input.next}  # the next version; only when the published ${tag} is on the wrong commit, ask the user to run: workit release retag ${tag} ${local.slice(0, 12)}`,
    );
  if ((local ?? tip.sha) !== row.head) return success(null);
  const head = String(row.head);
  if (local && !tip.sha && !isOwnTag(cwd, tag, [input.message(head)])) return success(null);
  const trunk = `${remote}/${production}`;
  if (!isAncestor(cwd, head, `refs/remotes/${trunk}`))
    return failure(
      "blocked",
      `tag_unreleased: a run that stopped made ${tag} at ${head.slice(0, 12)}, which ${trunk} does not have${tip.sha ? "" : `; ${remote} never had ${tag}`}`,
      tip.sha
        ? `${input.next}  # the next version, on a commit ${trunk} has`
        : `land ${head.slice(0, 12)} on ${production} and rerun; or, to tag another commit: git tag -d ${tag}, then rerun`,
    );
  return success(row);
}

/** The tag of a stopped run is on the remote only (its push outlived a timeout): fetch it. */
export function restoreTag(cwd: string, tag: string, remote: string | null): ForgeResult<void> {
  const ref = `refs/tags/${tag}`;
  if (!remote || resolveRef(cwd, ref)) return success(undefined);
  const fetched = fetchRefs(cwd, pushUrl(cwd, remote) ?? remote, [`${ref}:${ref}`]);
  return fetched.ok ? success(undefined) : failure(fetched.code, fetched.error);
}

// ---------------------------------------------------------------------------
// start

export type ReleaseStartOutcome = {
  version: string;
  kind: ReleaseKind;
  branch: string;
  base: string;
  baseSha: string;
  track: string | null;
  tag: string;
  notes: string[];
};

/** The line `--track`, else the checkout's resolved release track, names. */
function lineFor(cwd: string, track: string | null): ForgeResult<ReleaseLine> {
  const lines = releaseLinesOf(cwd);
  let name = track;
  if (name === null && lines.length > 1) {
    const resolved = vcsConfig("resolve", cwd);
    if (resolved.ok === false) return failure("blocked", String(resolved.error));
    if (resolved.releaseTrack?.blocking)
      return failure("blocked", String(resolved.releaseTrack.blocking), "pass --track <name>");
    name = resolved.releaseTrack?.track?.name ?? null;
  }
  const line = lines.find((entry) => entry.track === name);
  if (!line)
    return failure(
      "invalid_input",
      `no release track ${JSON.stringify(name)} (configured: ${
        lines
          .map((entry) => entry.track)
          .filter(Boolean)
          .join(", ") || "none"
      })`,
    );
  return success(line);
}

export function releaseStart(
  cwd: string,
  input: {
    version: string;
    hotfix?: boolean;
    track?: string | null;
    actor: LedgerActor;
  },
): ForgeResult<ReleaseStartOutcome> {
  const version = input.version.trim();
  if (!validVersion(version))
    return failure("invalid_input", `${JSON.stringify(version)} is not a version (e.g. 1.4.0)`);
  const kind: ReleaseKind = input.hotfix ? "hotfix" : "release";
  const lineResult = lineFor(cwd, input.track ?? null);
  if (!lineResult.ok) return lineResult;
  const line = lineResult.data;
  // git-flow allows one release (or hotfix) in flight per line.
  const template = templateOf(line, kind);
  const existing = git(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])
    .stdout.split("\n")
    .filter((name) => name && versionIn(template, name) !== null);
  const tag = `${line.tagPrefix}${version}`;
  const base = kind === "hotfix" ? line.production : line.integration;
  const wanted = branchFor(line, kind, version);
  if (existing.length) {
    const resumed =
      existing.length === 1 &&
      existing[0] === wanted &&
      unfinishedStep(cwd, "branch", { branch: wanted })
        ? resumeStart(
            cwd,
            { version, kind, branch: wanted, base, track: line.track, tag },
            input.actor,
          )
        : null;
    if (resumed) return resumed;
    return failure(
      "blocked",
      `release_exists: ${existing[0]} is still open; git-flow finishes one ${kind} before starting the next`,
      `workit release finish  # on ${existing[0]}`,
    );
  }
  if (resolveRef(cwd, `refs/tags/${tag}`))
    return failure(
      "blocked",
      `tag_exists: ${tag} already exists`,
      "start the next version instead",
    );
  // The release starts from the fetched remote base (gitBranch); local
  // commits on it that the remote lacks would silently stay out of it.
  const remote = pushRemoteName(cwd, base);
  if (remote) {
    fetchRefs(cwd, remote, [`+refs/heads/${base}:refs/remotes/${remote}/${base}`]);
    const local = resolveRef(cwd, `refs/heads/${base}`);
    const tracked = resolveRef(cwd, `refs/remotes/${remote}/${base}`);
    if (
      local &&
      tracked &&
      local !== tracked &&
      !git(cwd, ["merge-base", "--is-ancestor", local, tracked]).ok
    )
      return failure(
        "blocked",
        `base_unpushed: local ${base} has commits ${remote}/${base} lacks; the ${kind} would start without them`,
        `land them on ${remote}/${base} first, or: git switch ${base} && git reset --keep ${remote}/${base}`,
      );
  }
  recordStep(cwd, input.actor, "branch", "started", { branch: wanted, version, base });
  const branched = gitBranch(cwd, {
    name: wanted,
    base,
    ...(line.track ? { track: line.track } : {}),
  });
  if (!branched.ok) return branched;
  record(cwd, input.actor, {
    type: "release.started",
    version,
    kind,
    branch: branched.data.branch,
    head: branched.data.baseSha,
    base,
    track: line.track,
    tag,
  });
  return success({
    version,
    kind,
    branch: branched.data.branch,
    base,
    baseSha: branched.data.baseSha,
    track: line.track,
    tag,
    notes: branched.data.notes,
  });
}

/**
 * A start that stopped after it made the branch: check it out and record what
 * is missing. Where it began is the base commit it shares with its base.
 */
function resumeStart(
  cwd: string,
  release: Omit<ReleaseStartOutcome, "baseSha" | "notes">,
  actor: LedgerActor,
): ForgeResult<ReleaseStartOutcome> | null {
  const { branch, base } = release;
  const remote = pushRemoteName(cwd, base);
  const from = [remote ? `refs/remotes/${remote}/${base}` : null, `refs/heads/${base}`].find(
    (ref) => ref !== null && resolveRef(cwd, ref),
  );
  const shared = from ? git(cwd, ["merge-base", from, `refs/heads/${branch}`]) : null;
  if (!shared?.ok) return null;
  const baseSha = shared.stdout.trim();
  const on = switchTo(cwd, branch);
  if (!on.ok) return on;
  if (!releaseRows(cwd).some((row) => row.type === "release.started" && row.branch === branch))
    record(cwd, actor, { type: "release.started", ...release, head: baseSha });
  return success({
    ...release,
    baseSha,
    notes: [`${branch} was already made by a start that stopped; this run finished it`],
  });
}

// ---------------------------------------------------------------------------
// finish: the plan

export type FinishState = {
  merged: boolean;
  tagged: boolean;
  /** Merge-back branch -> already holds the tag. */
  mergedBack: Record<string, boolean>;
  branchDeleted: boolean;
};

export type FinishPlan = {
  version: string;
  kind: ReleaseKind;
  branch: string;
  track: string | null;
  tag: string;
  production: string;
  mergeBack: string[];
  /** What the finish pushes: production and the merge-back branches, never a release branch. */
  pushBranches: string[];
  /** A hotfix's merge-back target when a release branch is open (git-flow), else null. */
  openRelease: string | null;
  /** git-flow merges locally; elsewhere finish opens a release PR. */
  gitflow: boolean;
  remote: string | null;
  /** The release branch's tip (from the ledger once the branch is deleted). */
  releaseTip: string;
  /** The remote release branch's tip when it was published, else null. */
  published: string | null;
  /** The commit the tag marks: the production merge, once made. */
  tagTarget: string | null;
  /** The merge the newest release.merged row names (a merge resolved by hand has none). */
  recordedMerge: string | null;
  state: FinishState;
  /** The tag's prefix (`v` in v1.4.0). */
  tagPrefix: string;
  /** The changelog section of this version (the workspace's changelogPath), when there is one. */
  changelog: string | null;
  /** Local branches strictly behind their remote: the finish fast-forwards them. */
  behind: string[];
  /**
   * Local branches that hold only this release's merges while their remote
   * moved on (a finish push it refused): the finish merges the remote in.
   */
  moved: string[];
  /** An earlier run's unpublished tag, off or behind production: tagged again. */
  replacesTag: boolean;
  notes: string[];
  /** Said before merging, never blocking (integration mode pr). */
  warnings: string[];
};

const KINDS: ReleaseKind[] = ["release", "hotfix"];

type Located = {
  line: ReleaseLine;
  kind: ReleaseKind;
  version: string;
  branch: string;
};

/**
 * Which release to finish: `version` (on the given or any line), else the
 * checked-out release branch, else the newest started release this ledger
 * has not finished, else the only release branch.
 */
function locate(cwd: string, version: string | null, track: string | null): ForgeResult<Located> {
  const lines = releaseLinesOf(cwd).filter((line) => track === null || line.track === track);
  if (!lines.length) return failure("invalid_input", `no release track ${JSON.stringify(track)}`);
  const rows = releaseRows(cwd);
  const started = rows.filter((row) => row.type === "release.started");
  const finished = new Set(
    rows.filter((row) => row.type === "release.finished").map((row) => String(row.branch)),
  );
  /** The started row of `branch`, newest first: it names the release's line. */
  const startedRow = (branch: string) =>
    started.findLast((row) => row.branch === branch && !finished.has(branch)) ??
    // No start recorded it, but a finish merged it and stopped.
    rows.findLast(
      (row) => row.type === "release.merged" && row.release === branch && !finished.has(branch),
    );
  const lineOf = (branch: string, candidates: ReleaseLine[]): ReleaseLine => {
    const row = startedRow(branch);
    const byRow = row ? candidates.find((line) => line.track === (row.track ?? null)) : undefined;
    if (byRow) return byRow;
    const resolved = vcsConfig("resolve", cwd, { branch });
    const name = resolved.ok === false ? null : (resolved.releaseTrack?.track?.name ?? null);
    return candidates.find((line) => line.track === name) ?? candidates[0];
  };
  const match = (branch: string): Located | null => {
    const hits: Array<{
      line: ReleaseLine;
      kind: ReleaseKind;
      version: string;
    }> = [];
    for (const line of lines)
      for (const kind of KINDS) {
        const found = versionIn(templateOf(line, kind), branch);
        if (found) hits.push({ line, kind, version: found });
      }
    if (!hits.length) return null;
    const line = lineOf(
      branch,
      hits.map((hit) => hit.line),
    );
    const hit = hits.find((entry) => entry.line === line) ?? hits[0];
    return { ...hit, branch };
  };
  if (version !== null) {
    if (!validVersion(version))
      return failure("invalid_input", `${JSON.stringify(version)} is not a version`);
    for (const line of lines)
      for (const kind of KINDS) {
        const branch = branchFor(line, kind, version);
        if (resolveRef(cwd, `refs/heads/${branch}`) || startedRow(branch)) {
          const located = match(branch);
          if (located) return success(located);
        }
      }
    return failure(
      "not_found",
      `no release or hotfix branch for ${version} here, and none this ledger started`,
    );
  }
  const current = currentBranch(cwd);
  const here = current ? match(current) : null;
  if (here) return success(here);
  const open = started.findLast((row) => !finished.has(String(row.branch)));
  if (open) {
    const located = match(String(open.branch));
    if (located) return success(located);
  }
  const branches = git(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])
    .stdout.split("\n")
    .map((name) => (name ? match(name) : null))
    .filter((entry): entry is Located => entry !== null);
  if (branches.length === 1) return success(branches[0]);
  return failure(
    branches.length ? "invalid_input" : "not_found",
    branches.length
      ? `several releases are open (${branches.map((entry) => entry.branch).join(", ")}); name one`
      : "no release or hotfix branch to finish",
    branches.length
      ? `workit release finish ${branches[0].version}`
      : "workit release start <version>",
  );
}

const isAncestor = (cwd: string, ancestor: string, descendant: string): boolean =>
  git(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]).ok;

/**
 * The merge that brought `releaseTip` into `production`, not what landed after
 * it: the oldest commit of production's own line that holds it. Production's
 * tip when it was fast-forwarded to the release instead.
 */
function mergeOf(cwd: string, releaseTip: string, production: string): string {
  const range = `${releaseTip}..${production}`;
  const list = (flag: string) =>
    git(cwd, ["rev-list", flag, range]).stdout.split("\n").filter(Boolean);
  const holds = new Set(list("--ancestry-path"));
  const merge = list("--first-parent").findLast((sha) => holds.has(sha));
  return merge && resolveRef(cwd, `${merge}^1`) !== releaseTip ? merge : production;
}

/**
 * The section for `version` in `file` at `ref`: a `## [1.4.0]`, `## 1.4.0` or
 * `# [1.4.0](…)` heading (a `v` before the version is fine), up to the next
 * heading of the same or a higher level. Null without one.
 */
function sectionIn(cwd: string, ref: string, file: string, version: string): string | null {
  const shown = git(cwd, ["show", `${ref}:${file}`]);
  if (!shown.ok) return null;
  const lines = shown.stdout.split(/\r?\n/u);
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const heading = new RegExp(`^(#{1,3})\\s+\\[?v?${escaped}\\]?(?:[\\s(]|$)`, "u");
  const start = lines.findIndex((line) => heading.test(line));
  if (start < 0) return null;
  const level = heading.exec(lines[start])?.[1].length ?? 2;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const hashes = /^(#+)\s/u.exec(lines[index])?.[1].length;
    if (hashes !== undefined && hashes <= level) {
      end = index;
      break;
    }
  }
  const body = lines
    .slice(start + 1, end)
    .join("\n")
    .trim();
  return body || null;
}

/**
 * The changelog section for `version` at `ref` (`file`, else every file the
 * workspace's changelogPath resolves to at `ref`, default CHANGELOG.md). Of
 * several files with that version, one no release package claims
 * (packageChangelogFile) wins, then the first. Null without one.
 */
export function changelogSection(
  cwd: string,
  ref: string,
  version: string,
  file?: string,
): string | null {
  if (file) return sectionIn(cwd, ref, file, version);
  const files = resolveChangelogPaths(cwd, workspaceChangelog(cwd).paths, ref);
  const claimed = new Set(
    workspaceReleasePackages(cwd).packages.map((entry) =>
      packageChangelogFile(cwd, ref, entry, files),
    ),
  );
  let fallback: string | null = null;
  for (const candidate of files) {
    const section = sectionIn(cwd, ref, candidate, version);
    if (section === null) continue;
    if (!claimed.has(candidate)) return section;
    fallback ??= section;
  }
  return fallback;
}

/**
 * Why a package's notes have no changelog section, or null when they have
 * one: the file looked at, or that none resolved.
 */
export const missingSectionNote = (
  ctx: { tag: string; version: string; changelog: string | null; changelogFile?: string | null },
  name: string,
): string | null =>
  ctx.changelog
    ? null
    : ctx.changelogFile
      ? `no ## [${ctx.version}] section in ${ctx.changelogFile}: the notes of ${ctx.tag} carry no changelog section`
      : `no changelog resolved for release package ${name} (set releasePackages.${name}.changelogPath): the notes of ${ctx.tag} carry no changelog section`;

/** A release package's changelog section for `version` at `ref`, or null. */
export function packageChangelogSection(
  cwd: string,
  ref: string,
  version: string,
  pkg: ReleasePackage,
): string | null {
  const file = packageChangelogFile(cwd, ref, pkg);
  return file ? sectionIn(cwd, ref, file, version) : null;
}

/** Preflight and state of a finish: nothing changes here except fetched remote-tracking refs. */
export function planReleaseFinish(
  cwd: string,
  input: { version?: string | null; track?: string | null },
): ForgeResult<FinishPlan> {
  const progress = operationInProgress(cwd);
  if (progress) return inProgressFailure(progress.operation, "finish the release");
  const located = locate(cwd, input.version?.trim() || null, input.track ?? null);
  if (!located.ok) return located;
  const { line, kind, version, branch } = located.data;
  const notes: string[] = [];
  const behind: string[] = [];
  const moved: string[] = [];
  const dirty = git(cwd, ["status", "--porcelain", "--untracked-files=no"]).stdout.trim();
  if (dirty)
    return failure(
      "blocked",
      "dirty_worktree: tracked files have uncommitted changes; a release finish merges on a clean tree",
      "workit git commit -m '<msg>' -- <paths>  # on the release branch, or stash them",
    );
  const tag = `${line.tagPrefix}${version}`;
  const rows = releaseRows(cwd).filter((row) => row.branch === branch || row.release === branch);
  // git-flow: a hotfix finished while a release is open merges back into
  // that release branch instead of develop (the release carries it there).
  // Recorded once, so a resumed finish keeps the same target.
  const recordedOpen = rows.findLast((row) => row.type === "release.hotfix_target");
  const openRelease =
    kind !== "hotfix"
      ? null
      : typeof recordedOpen?.target === "string"
        ? recordedOpen.target
        : (git(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])
            .stdout.split("\n")
            .find((name) => name && versionIn(templateOf(line, "release"), name) !== null) ?? null);
  const mergeBack = openRelease
    ? [...new Set(line.mergeBack.map((name) => (name === line.integration ? openRelease : name)))]
    : line.mergeBack;
  if (openRelease)
    notes.push(
      `${openRelease} is open: the hotfix merges back into it instead of ${line.integration}`,
    );
  const remote = pushRemoteName(cwd, line.production);
  if (remote) {
    const wanted = [line.production, ...mergeBack, branch];
    for (const name of wanted)
      fetchRefs(cwd, remote, [`+refs/heads/${name}:refs/remotes/${remote}/${name}`]);
  }
  const branchTip = resolveRef(cwd, `refs/heads/${branch}`);
  const remoteBranch = remote ? resolveRef(cwd, `refs/remotes/${remote}/${branch}`) : null;
  const mergedRow = rows.findLast((row) => row.type === "release.merged");
  const deletedRow = rows.findLast((row) => row.type === "release.branch_deleted");
  // Once the branch is gone its tip is in the ledger: the recorded merge, or
  // the deletion (a merge resolved by hand left no release.merged row).
  const recordedTip = [mergedRow?.releaseTip, deletedRow?.head].find(
    (value): value is string => typeof value === "string",
  );
  const releaseTip = branchTip ?? recordedTip ?? null;
  if (!releaseTip)
    return failure(
      "not_found",
      `${branch} is gone and this ledger did not record its merge; nothing to resume`,
    );
  // Production and every merge-back branch: local, not behind the remote,
  // and ahead of it only by this release's own merges.
  for (const name of [line.production, ...mergeBack]) {
    const local = resolveRef(cwd, `refs/heads/${name}`);
    const tracked = remote ? resolveRef(cwd, `refs/remotes/${remote}/${name}`) : null;
    if (!local && tracked) {
      const created = git(cwd, ["branch", "--no-track", name, tracked]);
      if (!created.ok)
        return failure("failed", `could not create local ${name}: ${gitError(created)}`);
      notes.push(`created local ${name} from ${remote}/${name}`);
      continue;
    }
    if (!local)
      return failure("not_found", `${name} exists neither locally nor on ${remote ?? "a remote"}`);
    if (!tracked || name === openRelease) continue;
    if (!isAncestor(cwd, tracked, local)) {
      // Planning never moves a branch: the finish does, after its gates pass.
      if (isAncestor(cwd, local, tracked)) {
        behind.push(name);
        notes.push(`local ${name} is behind ${remote}/${name}; the finish fast-forwards it`);
        continue;
      }
      moved.push(name);
    }
    // Published production commits arrive through the merge-back; not new.
    const productionTracked = remote
      ? resolveRef(cwd, `refs/remotes/${remote}/${line.production}`)
      : null;
    const foreign = git(cwd, [
      "rev-list",
      local,
      `^${tracked}`,
      `^${releaseTip}`,
      ...(productionTracked ? [`^${productionTracked}`] : []),
    ])
      .stdout.split("\n")
      .filter(Boolean)
      .filter(
        (sha) =>
          !(
            git(cwd, ["rev-parse", "-q", "--verify", `${sha}^2`]).ok &&
            isAncestor(cwd, releaseTip, sha)
          ),
      );
    if (!foreign.length && moved.includes(name))
      notes.push(`${remote}/${name} moved since the finish stopped; it is merged into ${name}`);
    if (foreign.length && moved.includes(name))
      return failure(
        "blocked",
        `branch_behind: local ${name} diverged from ${remote}/${name} with ${foreign.length} commit(s) that are not part of ${branch}; git-flow finishes only onto up-to-date branches`,
        `land them through review first, or: git switch ${name} && git reset --keep ${remote}/${name}  # then: workit release finish ${version}`,
      );
    if (foreign.length)
      return failure(
        "blocked",
        `branch_ahead: local ${name} has ${foreign.length} commit(s) ${remote}/${name} lacks that are not part of ${branch}; the finish push would publish them`,
        `land them through review first, or: git switch ${name} && git reset --keep ${remote}/${name}  # then: workit release finish ${version}`,
      );
  }
  if (branchTip && remoteBranch && !isAncestor(cwd, remoteBranch, branchTip))
    return failure(
      "blocked",
      `release_behind: ${remote}/${branch} has commits local ${branch} lacks`,
      `git switch ${branch} && git merge --ff-only ${remote}/${branch}`,
    );
  const localProduction = resolveRef(cwd, `refs/heads/${line.production}`) as string;
  const productionTip = remote
    ? resolveRef(cwd, `refs/remotes/${remote}/${line.production}`)
    : null;
  // Where the finish fast-forwards it first; the merge may be on the remote only.
  const production =
    productionTip && behind.includes(line.production) ? productionTip : localProduction;
  const merged = isAncestor(cwd, releaseTip, production);
  const localTag = resolveRef(cwd, `refs/tags/${tag}`);
  const remoteTag = remote ? remoteRefTip(cwd, remote, `refs/tags/${tag}`) : null;
  /** `sha` marks this release on production, with every commit production has on the remote. */
  const marksRelease = (sha: string): boolean =>
    isAncestor(cwd, sha, production) && isAncestor(cwd, releaseTip, sha);
  /** `sha` is on the remote's production: published, whatever landed after it. */
  const isPublished = (sha: string): boolean =>
    productionTip !== null && isAncestor(cwd, sha, productionTip);
  /** The release's commit stays `sha`: published, or with all production has on the remote. */
  const stands = (sha: string): boolean =>
    !productionTip || isPublished(sha) || isAncestor(cwd, productionTip, sha);
  const history = tagHistory(cwd, tag);
  // The finish push is atomic: one that stopped sent the tag only with production.
  if (
    remote &&
    remoteTag?.ok &&
    remoteTag.sha === null &&
    (history.state === "had" || (history.state === "maybe" && isPublished(history.head)))
  )
    return withdrawnTag(cwd, { tag, remote, next: "workit release start <next version>" }, history);
  // Only a tag this release's finish made, on a merge that never left this
  // repository, and that the remote provably never had.
  const movesTag =
    localTag !== null &&
    remoteTag?.ok === true &&
    remoteTag.sha === null &&
    rows.some((row) => row.type === "release.merged" && row.merge === localTag) &&
    !isPublished(localTag) &&
    !(marksRelease(localTag) && stands(localTag));
  const replacesTag =
    movesTag &&
    isOwnTag(cwd, tag, [
      `Release ${version}`,
      ...[localTag, releaseTip].flatMap((ref) => changelogSection(cwd, ref, version) ?? []),
    ]);
  if (movesTag && !replacesTag)
    return failure(
      "blocked",
      `tag_exists: ${tag} (${localTag.slice(0, 12)}) here is not the tag the finish made, and ${line.production} moved past it on ${remote}; it is never overwritten`,
      `git tag -d ${tag}  # then: workit release finish ${version} makes the release's own; to keep yours under another name first: git tag <name> ${tag}`,
    );
  if (localTag && !replacesTag && !marksRelease(localTag))
    return failure(
      "blocked",
      `tag_exists: ${tag} (${localTag.slice(0, 12)}) is not this release's merge on ${line.production}`,
      "a release tag never moves; finish under the next version",
    );
  if (remoteTag?.ok && remoteTag.sha && remoteTag.sha !== localTag)
    return failure(
      "blocked",
      `tag_exists: ${remote} already has ${tag} at ${remoteTag.sha.slice(0, 12)}`,
      "a release tag never moves; finish under the next version",
    );
  if (replacesTag)
    notes.push(`${tag} was never pushed and ${line.production} moved; the finish tags it again`);
  const tagged = localTag !== null && !replacesTag;
  const recordedMerge = typeof mergedRow?.merge === "string" ? mergedRow.merge : null;
  const releaseMerge =
    recordedMerge && marksRelease(recordedMerge)
      ? recordedMerge
      : merged
        ? mergeOf(cwd, releaseTip, production)
        : production;
  // That merge, unless production moved on the remote before it got there:
  // then the tip once the finish brought production up to date (null here).
  const mergeToTag = stands(releaseMerge)
    ? releaseMerge
    : productionTip && !isAncestor(cwd, productionTip, production)
      ? null
      : production;
  const tagTarget = tagged ? localTag : merged ? mergeToTag : null;
  const state: FinishState = {
    merged,
    tagged,
    mergedBack: Object.fromEntries(
      mergeBack.map((name) => [
        name,
        tagged && isAncestor(cwd, localTag, resolveRef(cwd, `refs/heads/${name}`) as string),
      ]),
    ),
    branchDeleted: branchTip === null,
  };
  return success({
    version,
    kind,
    branch,
    track: line.track,
    tag,
    production: line.production,
    mergeBack,
    pushBranches: [line.production, ...mergeBack.filter((name) => name !== openRelease)],
    openRelease,
    gitflow: line.gitflow,
    remote,
    releaseTip,
    published: remoteBranch,
    tagTarget,
    recordedMerge,
    state,
    tagPrefix: line.tagPrefix,
    changelog: changelogSection(cwd, branchTip ?? production, version),
    behind,
    moved,
    replacesTag,
    notes,
    warnings: integrationPrWarning(cwd, line.production),
  });
}

/**
 * A workspace that sets `integration: "pr"` lands work through reviewed PRs;
 * its forge may also protect production against the finish push. Said, not
 * enforced: git-flow finishes locally either way.
 */
function integrationPrWarning(cwd: string, production: string): string[] {
  try {
    const selected = resolveRuntimeWorkspacePolicy(
      cwd,
      "branch",
      process.env.WORKIT_PROFILE?.trim() || undefined,
    ).policy as { integration?: unknown } | undefined;
    return selected?.integration === "pr"
      ? [
          `the workspace integration mode is pr: the remote may require pull requests on ${production}, which would reject the finish push`,
        ]
      : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// finish: the local merges

export type LocalFinish = {
  /** Steps run now (the rest were already done). */
  ran: string[];
  tagTarget: string;
};

const switchTo = (cwd: string, branch: string): ForgeResult<void> => {
  if (currentBranch(cwd) === branch) return success(undefined);
  const switched = git(cwd, ["switch", "-q", branch]);
  return switched.ok
    ? success(undefined)
    : failure("failed", `git switch ${branch} failed: ${gitError(switched)}`);
};

/** A --no-ff merge of `what` into the checked-out branch; a conflict stops with the resume command. */
const mergeNoFf = (
  cwd: string,
  what: string,
  into: string,
  version: string,
): ForgeResult<string> => {
  const merged = git(cwd, ["merge", "--no-ff", "--no-edit", what], {
    timeoutMs: 10 * 60_000,
  });
  if (!merged.ok) {
    const conflicted = git(cwd, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).ok;
    return failure(
      "failed",
      conflicted
        ? `merge_conflict: merging ${what} into ${into} conflicts`
        : `git merge ${what} into ${into} failed: ${gitError(merged)}`,
      conflicted
        ? `resolve the conflicts, git add <files>, git merge --continue, then: workit release finish ${version}`
        : undefined,
    );
  }
  return success(git(cwd, ["rev-parse", "HEAD"]).stdout.trim());
};

/**
 * The local half of `git flow release finish`, each step skipped when the
 * plan's state says it is done and recorded as a ledger row when run.
 */
export function finishLocally(
  cwd: string,
  plan: FinishPlan,
  actor: LedgerActor,
): ForgeResult<LocalFinish> {
  const ran: string[] = [];
  // The first effect of a finish, after every gate passed: a refused finish
  // never moved a base. Strictly behind was checked at planning time.
  for (const name of plan.behind) {
    const tracked = plan.remote ? resolveRef(cwd, `refs/remotes/${plan.remote}/${name}`) : null;
    if (!tracked) continue;
    const advanced =
      currentBranch(cwd) === name
        ? git(cwd, ["merge", "--ff-only", tracked])
        : git(cwd, ["fetch", ".", `${tracked}:refs/heads/${name}`]);
    if (!advanced.ok)
      return failure(
        "blocked",
        `branch_behind: local ${name} could not be fast-forwarded to ${plan.remote}/${name}: ${gitError(advanced)}`,
        `git switch ${name} && git merge --ff-only ${plan.remote}/${name}  # then: workit release finish ${plan.version}`,
      );
    ran.push(`fast-forward ${name}`);
  }
  // Merged in, never reset: a merge-back conflict resolved by hand stays resolved.
  for (const name of plan.moved) {
    const on = switchTo(cwd, name);
    if (!on.ok) return on;
    const merged = mergeNoFf(cwd, `${plan.remote}/${name}`, name, plan.version);
    if (!merged.ok) return merged;
    ran.push(`merge ${plan.remote}/${name}`);
  }
  const base = {
    version: plan.version,
    release: plan.branch,
    tag: plan.tag,
    track: plan.track,
  };
  let tagTarget =
    plan.tagTarget ?? (plan.state.merged ? resolveRef(cwd, `refs/heads/${plan.production}`) : null);
  // Once per release: a resumed finish reads the target back from this row.
  if (
    plan.openRelease &&
    !releaseRows(cwd).some(
      (row) => row.type === "release.hotfix_target" && row.release === plan.branch,
    )
  )
    record(cwd, actor, {
      type: "release.hotfix_target",
      ...base,
      branch: plan.branch,
      target: plan.openRelease,
    });
  // A merge resolved by hand (`git merge --continue`) left no row: record
  // what the repository shows, so a resume after the branch is gone has its tip.
  // A new commit to tag is recorded too, before the tag: it names the tag as ours.
  if (
    plan.state.merged &&
    tagTarget &&
    (!plan.recordedMerge || (!plan.state.tagged && tagTarget !== plan.recordedMerge))
  )
    record(cwd, actor, {
      type: "release.merged",
      ...base,
      branch: plan.production,
      head: tagTarget,
      merge: tagTarget,
      releaseTip: plan.releaseTip,
      observed: true,
    });
  if (!plan.state.merged) {
    const on = switchTo(cwd, plan.production);
    if (!on.ok) return on;
    // The branch is gone when production was reset after a finish deleted it.
    const what = plan.state.branchDeleted ? plan.releaseTip : plan.branch;
    const merged = mergeNoFf(cwd, what, plan.production, plan.version);
    if (!merged.ok) return merged;
    tagTarget = merged.data;
    ran.push("merge");
    record(cwd, actor, {
      type: "release.merged",
      ...base,
      branch: plan.production,
      head: merged.data,
      merge: merged.data,
      releaseTip: plan.releaseTip,
    });
  }
  if (!tagTarget) return failure("failed", `cannot tell which ${plan.production} commit to tag`);
  if (!plan.state.tagged) {
    const message = plan.changelog ?? `Release ${plan.version}`;
    // verbatim: a changelog's `### Fixed` is not a comment to strip.
    const tagged = git(cwd, [
      "tag",
      "-a",
      ...(plan.replacesTag ? ["-f"] : []),
      "--cleanup=verbatim",
      plan.tag,
      "-m",
      message,
      tagTarget,
    ]);
    if (!tagged.ok) return failure("failed", `git tag ${plan.tag} failed: ${gitError(tagged)}`);
    ran.push("tag");
    record(cwd, actor, {
      type: "release.tagged",
      ...base,
      branch: plan.production,
      head: tagTarget,
    });
  }
  for (const name of plan.mergeBack) {
    if (plan.state.mergedBack[name]) continue;
    const on = switchTo(cwd, name);
    if (!on.ok) return on;
    const merged = mergeNoFf(cwd, plan.tag, name, plan.version);
    if (!merged.ok) return merged;
    ran.push(`merge-back ${name}`);
    record(cwd, actor, {
      type: "release.merged_back",
      ...base,
      branch: name,
      head: merged.data,
    });
  }
  if (!plan.state.branchDeleted) {
    if (currentBranch(cwd) === plan.branch) {
      const on = switchTo(cwd, plan.mergeBack.at(-1) ?? plan.production);
      if (!on.ok) return on;
    }
    // -d, not -D: git refuses when the release has commits nothing merged.
    const deleted = git(cwd, ["branch", "-d", plan.branch]);
    // A published branch is checked against its upstream: commits made
    // after publishing would be lost with it.
    if (!deleted.ok)
      return failure(
        "failed",
        `git branch -d ${plan.branch} failed: ${gitError(deleted)}`,
        plan.published
          ? `workit release publish ${plan.version}  # its remote copy lacks commits; then: workit release finish ${plan.version}`
          : undefined,
      );
    ran.push("delete-branch");
    record(cwd, actor, {
      type: "release.branch_deleted",
      ...base,
      branch: plan.branch,
      head: plan.releaseTip,
    });
  }
  return success({ ran, tagTarget });
}

/** Check out the release branch (the release PR path pushes it from there). */
export const switchToRelease = (cwd: string, plan: FinishPlan): ForgeResult<void> =>
  switchTo(cwd, plan.branch);

/** A ledger row for a finish step the CLI ran (push, forge release, done). */
export function recordReleaseStep(
  cwd: string,
  actor: LedgerActor,
  plan: FinishPlan,
  row: ReleaseRow,
): void {
  record(cwd, actor, {
    version: plan.version,
    release: plan.branch,
    tag: plan.tag,
    track: plan.track,
    ...row,
  });
}

// ---------------------------------------------------------------------------
// publish

/** The release branch `workit release publish` pushes: the named version's, else the checkout's. */
export function releaseToPublish(cwd: string, version: string | null): ForgeResult<Located> {
  const located = locate(cwd, version, null);
  if (!located.ok) return located;
  if (!resolveRef(cwd, `refs/heads/${located.data.branch}`))
    return failure("not_found", `${located.data.branch} is not a local branch`);
  return located;
}

// ---------------------------------------------------------------------------
// release notes: the draft, its approval, and what finish publishes

export type ReleaseNotesContext = {
  version: string;
  tag: string;
  track: string | null;
  /** The release package the notes are for (`pkg-a@0.1.0`), or null for the workspace's version. */
  package: string | null;
  mode: ReleaseNotesMode;
  /** Where the mode comes from (`track`, `workspace` or `default`). */
  modeFrom: "track" | "workspace" | "default";
  changelog: string | null;
  /** The language the notes are written in (the workspace's releaseNotesLocale), or null. */
  locale: string | null;
  /** A release package's changelog file (packageChangelogFile), null when none resolved. */
  changelogFile?: string | null;
  /** The compare link from the previous tag, or null. */
  compare: string | null;
  previousTag: string | null;
};

/** The forge's compare link from the tag before `tag` (same prefix), or null. */
function compareLink(
  cwd: string,
  production: string,
  prefix: string,
  version: string,
  tag: string,
) {
  const before = previousTag(
    git(cwd, ["tag", "-l"]).stdout.split("\n").filter(Boolean),
    prefix,
    version,
  );
  const remote = pushRemoteName(cwd, production);
  const url = remote ? pushUrl(cwd, remote) : null;
  const forge = url ? deriveForge(url) : null;
  return {
    previousTag: before,
    compare:
      before && forge
        ? compareUrl(forge.kind, `https://${forge.apiHost}/${forge.repo}`, before, tag)
        : null,
  };
}

/** The configured release package `name`, or a refusal naming the configured ones. */
export function releasePackageNamed(cwd: string, name: string): ForgeResult<ReleasePackage> {
  const { packages, issues } = workspaceReleasePackages(cwd);
  const found = packages.find((entry) => entry.name === name);
  if (found) return success(found);
  return failure(
    "invalid_input",
    `no release package ${JSON.stringify(name)} (${packages.length ? `configured: ${packages.map((entry) => entry.name).join(", ")}` : "releasePackages is not set for this workspace"})${issues.length ? `; ${issues.join("; ")}` : ""}`,
    `workit help release  # releasePackages: { "${name}": {} } in the workspace (docs/guides/configuration.md)`,
  );
}

/**
 * The notes of a release package's version: read at its tag when it exists
 * here, else at HEAD (the release branch that dates its changelog), from the
 * package's changelog; the workspace's own line and releaseNotes mode.
 */
function packageNotesContext(
  cwd: string,
  pkg: ReleasePackage,
  version: string,
): ReleaseNotesContext {
  const line = releaseLinesOf(cwd)[0];
  const tag = `${pkg.tagNamespace}${version}`;
  const ref = resolveRef(cwd, `refs/tags/${tag}`) ? tag : "HEAD";
  const mode = workspaceReleaseNotes(cwd, null, { tag });
  return {
    version,
    tag,
    track: null,
    package: pkg.name,
    mode: mode.mode,
    modeFrom: mode.from,
    locale: workspaceReleaseNotesLocale(cwd),
    changelog: packageChangelogSection(cwd, ref, version, pkg),
    changelogFile: packageChangelogFile(cwd, ref, pkg),
    ...compareLink(cwd, line.production, pkg.tagNamespace, version, tag),
  };
}

/**
 * What the notes of `version` are built from: its release branch when one is
 * here (or the tag once finished, else HEAD), the line's tag prefix, and the
 * workspace's (or release track's) releaseNotes mode. A release package's tag
 * (`pkg-a@0.1.0`) or `package` reads that package's changelog instead.
 */
export function releaseNotesContext(
  cwd: string,
  input: { version: string; track?: string | null; package?: string | null },
): ForgeResult<ReleaseNotesContext> {
  let version = input.version.trim();
  let pkg: ReleasePackage | null = null;
  const { packages } = workspaceReleasePackages(cwd);
  if (input.package) {
    const named = releasePackageNamed(cwd, input.package);
    if (!named.ok) return named;
    pkg = named.data;
  } else {
    const owned = packageOfTag(version, packages);
    if (owned) ({ pkg, version } = owned);
  }
  if (!validVersion(version))
    return failure(
      "invalid_input",
      `${JSON.stringify(version)} is not a version (e.g. 1.4.0)${packages.length && !pkg ? ` or a release package tag (${packages.map((entry) => `${entry.tagNamespace}<version>`).join(", ")})` : ""}`,
    );
  if (pkg) {
    if (input.track) return failure("invalid_input", "--track does not apply to a release package");
    return success(packageNotesContext(cwd, pkg, version));
  }
  const located = locate(cwd, version, input.track ?? null);
  let line: ReleaseLine;
  let ref = "HEAD";
  if (located.ok) {
    line = located.data.line;
    if (resolveRef(cwd, `refs/heads/${located.data.branch}`)) ref = located.data.branch;
  } else {
    const lines = releaseLinesOf(cwd).filter(
      (entry) => input.track == null || entry.track === input.track,
    );
    if (!lines.length)
      return failure("invalid_input", `no release track ${JSON.stringify(input.track)}`);
    line = lines[0];
  }
  const tag = `${line.tagPrefix}${version}`;
  if (ref === "HEAD" && resolveRef(cwd, `refs/tags/${tag}`)) ref = tag;
  const mode = workspaceReleaseNotes(cwd, line.track, { tag });
  return success({
    version,
    tag,
    track: line.track,
    package: null,
    mode: mode.mode,
    modeFrom: mode.from,
    locale: workspaceReleaseNotesLocale(cwd),
    changelog: changelogSection(cwd, ref, version),
    ...compareLink(cwd, line.production, line.tagPrefix, version, tag),
  });
}

/**
 * Where the draft of `version` lives: the git common dir, never committed. A
 * release package's draft is keyed by its full tag (`packages/pkg-a@0.1.0.md`),
 * so it never meets the workspace version's `0.1.0.md`.
 */
export const releaseNotesDraftPath = (
  cwd: string,
  version: string,
  packageTag?: string | null,
): string | null => {
  const common = gitCommonDir(cwd);
  if (!common) return null;
  const dir = path.join(common, "workit", "release-notes");
  return packageTag
    ? path.join(dir, "packages", `${packageTag.replaceAll("/", "%2F")}.md`)
    : path.join(dir, `${version}.md`);
};

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

export type ReleaseNotesDraft = { path: string; notes: string; sha256: string };

/** The draft of `version` (of the release package tagged `packageTag`), or null when none was written. */
export function readReleaseNotesDraft(
  cwd: string,
  version: string,
  packageTag?: string | null,
): ReleaseNotesDraft | null {
  const file = releaseNotesDraftPath(cwd, version, packageTag);
  if (!file || !existsSync(file)) return null;
  const notes = readFileSync(file, "utf8");
  return { path: file, notes, sha256: sha256(notes) };
}

/** The tag a package's draft is keyed by; null for the workspace's version. */
const packageTagOf = (context: { package?: string | null; tag: string }): string | null =>
  context.package ? context.tag : null;

/**
 * Write the draft of `version` from its changelog section. An existing
 * draft's Highlights stay unless `reset`.
 */
export function writeReleaseNotesDraft(
  cwd: string,
  context: ReleaseNotesContext,
  options: { reset?: boolean } = {},
): ForgeResult<ReleaseNotesDraft & { keptHighlights: boolean }> {
  const packageTag = packageTagOf(context);
  const file = releaseNotesDraftPath(cwd, context.version, packageTag);
  if (!file) return failure("invalid_input", "not a git repository: nowhere to keep the draft");
  const existing = options.reset ? null : readReleaseNotesDraft(cwd, context.version, packageTag);
  const highlights = existing ? highlightsOf(existing.notes) : null;
  const notes = withLanguageLine(
    renderReleaseNotes({
      version: packageTag ?? context.version,
      changelog: context.changelog,
      highlights,
      compare: context.compare,
    }),
    context.locale,
  );
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, notes);
  return success({
    path: file,
    notes,
    sha256: sha256(notes),
    keptHighlights: highlights !== null,
  });
}

/** The newest `release.notes.approved` row of `version` (of the package tagged `packageTag`), or null. */
export function latestReleaseNotesApproval(
  cwd: string,
  version: string,
  packageTag?: string | null,
): { sha256: string } | null {
  const row = releaseRows(cwd).findLast(
    (entry) =>
      entry.type === "release.notes.approved" &&
      entry.version === version &&
      (packageTag
        ? entry.package !== undefined && entry.tag === packageTag
        : entry.package === undefined),
  );
  return row && typeof row.sha256 === "string" ? { sha256: row.sha256 } : null;
}

/** Record the user's approval of the draft as it is now. */
export function recordReleaseNotesApproval(
  cwd: string,
  actor: LedgerActor,
  draft: ReleaseNotesDraft & {
    version: string;
    tag: string;
    package?: string | null;
    /** Where the yes came from: the user's terminal or a host's prompt (#864). */
    via?: "terminal" | "host";
    host?: string | null;
  },
): void {
  record(cwd, actor, {
    type: "release.notes.approved",
    version: draft.version,
    tag: draft.tag,
    ...(draft.package ? { package: draft.package } : {}),
    sha256: draft.sha256,
    path: draft.path,
    ...(draft.via ? { via: draft.via } : {}),
    ...(draft.host ? { host: draft.host } : {}),
  });
}

export type ReleaseNotesDecision =
  | { publish: false; mode: "off"; reason: string }
  | {
      publish: true;
      mode: ReleaseNotesMode;
      body: string;
      source: "draft" | "changelog";
    }
  | { publish: false; mode: "review"; blocked: string; unblock: string };

/**
 * What finish publishes as the forge release body: nothing under `off`; the
 * draft (else the notes built from the changelog) under `auto`; under
 * `review` only the draft whose hash the newest approval names. A release
 * package's draft and approval are keyed by its tag.
 */
export function releaseNotesDecision(
  cwd: string,
  plan: Pick<FinishPlan, "version" | "track" | "tag" | "tagPrefix" | "production" | "changelog"> & {
    package?: string | null;
  },
): ReleaseNotesDecision {
  const setting = workspaceReleaseNotes(cwd, plan.track, { tag: plan.tag });
  const where =
    setting.from === "track" ? `release track ${plan.track}` : `workspace ${setting.workspace}`;
  if (setting.mode === "off")
    return {
      publish: false,
      mode: "off",
      reason: `releaseNotes is off (${where}): no forge release`,
    };
  const packageTag = packageTagOf(plan);
  const label = packageTag ?? plan.version;
  const draft = readReleaseNotesDraft(cwd, plan.version, packageTag);
  if (setting.mode === "review") {
    const approved = latestReleaseNotesApproval(cwd, plan.version, packageTag);
    const draftCmd = `workit release notes draft ${label}`;
    const approveCmd = `workit release notes approve ${label}`;
    if (!draft)
      return {
        publish: false,
        mode: "review",
        blocked: `release_notes_unapproved: releaseNotes is review (${where}) and ${label} has no draft`,
        unblock: `${draftCmd}  # write the Highlights, show the user the full draft, then run: ${approveCmd}`,
      };
    if (!approved || approved.sha256 !== draft.sha256)
      return {
        publish: false,
        mode: "review",
        blocked: `release_notes_unapproved: releaseNotes is review (${where}) and the draft of ${label} (${draft.path}) ${approved ? "changed after the user approved it" : "is not approved"}`,
        unblock: `${approveCmd}  # show the user the full draft first (workit release notes show ${label}); the host asks them on this call (Claude Code), elsewhere they run it in a terminal outside the agent host`,
      };
    return {
      publish: true,
      mode: "review",
      body: draft.notes,
      source: "draft",
    };
  }
  if (draft) return { publish: true, mode: "auto", body: draft.notes, source: "draft" };
  return {
    publish: true,
    mode: "auto",
    source: "changelog",
    body: renderReleaseNotes({
      version: label,
      changelog: plan.changelog,
      compare: compareLink(cwd, plan.production, plan.tagPrefix, plan.version, plan.tag).compare,
    }),
  };
}

/**
 * The notes decision for a release tag `workit git push --release` pushes
 * (the release PR path: the tag is made after the PR merged). The changelog
 * section is read at the tag: a release package's from its own changelog.
 */
export function releaseNotesForTag(
  cwd: string,
  tag: {
    name: string;
    production: string;
    version: string;
    track: string | null;
    tagPrefix: string;
    package?: string;
  },
): ReleaseNotesDecision {
  const ref = `refs/tags/${tag.name}`;
  const pkg = tag.package
    ? workspaceReleasePackages(cwd).packages.find((entry) => entry.name === tag.package)
    : undefined;
  return releaseNotesDecision(cwd, {
    version: tag.version,
    track: tag.track,
    tag: tag.name,
    tagPrefix: tag.tagPrefix,
    production: tag.production,
    package: tag.package ?? null,
    changelog: pkg
      ? packageChangelogSection(cwd, ref, tag.version, pkg)
      : changelogSection(cwd, ref, tag.version),
  });
}

// ---------------------------------------------------------------------------
// release packages: a package's own tag on the workspace's release commit

export type PackageReleasePlan = {
  package: string;
  version: string;
  tag: string;
  /** The package's tag namespace (`pkg-a@`). */
  tagPrefix: string;
  /** Packages ride the workspace's own line, never a track. */
  track: null;
  /** What `--at` named, or the workspace release tag it defaulted to. */
  at: string;
  /** The commit the tag marks. */
  target: string;
  /** A stopped run already made the tag there: this one goes on from it. */
  made: boolean;
  production: string;
  remote: string | null;
  changelog: string | null;
  /** The package's changelog file (packageChangelogFile), null when none resolved. */
  changelogFile: string | null;
};

/**
 * The newest workspace release tag (`<prefix><digit…>`, no package or track
 * tag) the remote production branch has, after fetching it; null without one.
 */
function newestReleaseTag(
  cwd: string,
  remote: string,
  production: string,
  prefix: string,
): ForgeResult<string | null> {
  const fetched = fetchRefs(cwd, remote, [
    `+refs/heads/${production}:refs/remotes/${remote}/${production}`,
  ]);
  if (!fetched.ok) return failure(fetched.code, fetched.error);
  const listed = git(cwd, [
    "tag",
    "--list",
    "--merged",
    `refs/remotes/${remote}/${production}`,
    "--sort=-v:refname",
    `${prefix}[0-9]*`,
  ]);
  if (!listed.ok) return failure("failed", `git tag --merged failed: ${gitError(listed)}`);
  const tags = listed.stdout.split("\n").filter(Boolean);
  return success(tags.find((tag) => tag.startsWith(prefix)) ?? null);
}

/**
 * Preflight of `workit release package <name> <version>`: the tag
 * `<namespace><version>` on `at` (default: the newest workspace release tag
 * on the remote production branch, the main release commit), refused when the
 * tag exists here or on the remote, unless a stopped run of it made that tag.
 * Nothing changes here except fetched remote-tracking refs.
 */
export function planReleasePackage(
  cwd: string,
  input: { name: string; version: string; at?: string | null },
): ForgeResult<PackageReleasePlan> {
  const named = releasePackageNamed(cwd, input.name);
  if (!named.ok) return named;
  const pkg = named.data;
  const version = input.version.trim();
  if (!validVersion(version) || !/^\d/u.test(version))
    return failure(
      "invalid_input",
      `${JSON.stringify(version)} is not a version starting with a digit (e.g. 0.1.0)`,
    );
  const tag = `${pkg.tagNamespace}${version}`;
  if (!git(cwd, ["check-ref-format", `refs/tags/${tag}`]).ok)
    return failure("invalid_input", `${tag} is not a valid tag name`);
  const line = releaseLinesOf(cwd)[0];
  const production = line.production;
  const remote = pushRemoteName(cwd, production);
  const planOn = (at: string, target: string, made: boolean): ForgeResult<PackageReleasePlan> =>
    success({
      package: pkg.name,
      version,
      tag,
      tagPrefix: pkg.tagNamespace,
      track: null,
      at,
      target,
      made,
      production,
      remote,
      changelog: packageChangelogSection(cwd, target, version, pkg),
      changelogFile: packageChangelogFile(cwd, target, pkg),
    });
  const stopped = unfinishedTag(cwd, {
    tag,
    remote,
    production,
    at: input.at ?? null,
    next: `workit release package ${pkg.name} <next version>`,
    message: (head) => packageTagMessage(tag, packageChangelogSection(cwd, head, version, pkg)),
  });
  if (!stopped.ok) return stopped;
  if (stopped.data) return planOn(String(stopped.data.at), String(stopped.data.head), true);
  let at = input.at?.trim() || null;
  if (at?.startsWith("-")) return failure("invalid_input", `--at ${at} is not a ref`);
  if (!at) {
    if (!remote)
      return failure(
        "not_found",
        "no push remote: name the release commit",
        `workit release package ${pkg.name} ${version} --at <ref>`,
      );
    const newest = newestReleaseTag(cwd, remote, production, line.tagPrefix);
    if (!newest.ok) return newest;
    if (!newest.data)
      return failure(
        "not_found",
        `no workspace release tag (${line.tagPrefix}<version>) is on ${remote}/${production} to tag ${tag} beside; finish the release first or name the commit`,
        `workit release package ${pkg.name} ${version} --at <ref>`,
      );
    at = newest.data;
  }
  const target = resolveRef(cwd, at);
  if (!target) return failure("not_found", `${at} is not a commit here`);
  if (resolveRef(cwd, `refs/tags/${tag}`))
    return failure(
      "blocked",
      `tag_exists: ${tag} already exists locally; a release tag never moves`,
      `workit git push --release ${tag}  # when it is the right commit and not pushed yet; else tag the next version`,
    );
  const raw = remote ? pushUrl(cwd, remote) : null;
  if (raw) {
    const tip = remoteRefTip(cwd, raw, `refs/tags/${tag}`);
    if (!tip.ok) return failure(tip.code, tip.error);
    if (tip.sha)
      return failure(
        "blocked",
        `tag_exists: ${remote} already has ${tag} at ${tip.sha.slice(0, 12)}; a release tag never moves`,
        `git fetch ${remote} tag ${tag}  # tag the next version instead`,
      );
  }
  return planOn(at, target, false);
}

/** A ledger row for a release package step. */
export function recordPackageStep(
  cwd: string,
  actor: LedgerActor,
  plan: PackageReleasePlan,
  row: ReleaseRow,
): void {
  record(cwd, actor, {
    package: plan.package,
    version: plan.version,
    tag: plan.tag,
    ...row,
  });
}

const packageTagMessage = (tag: string, changelog: string | null): string =>
  changelog ?? `Release ${tag}`;

/** The annotated package tag on the plan's commit (message: its changelog section), recorded. */
export function tagReleasePackage(
  cwd: string,
  plan: PackageReleasePlan,
  actor: LedgerActor,
): ForgeResult<void> {
  if (plan.made) return restoreTag(cwd, plan.tag, plan.remote);
  recordStep(cwd, actor, "tag", "started", { tag: plan.tag, head: plan.target, at: plan.at });
  const tagged = git(cwd, [
    "tag",
    "-a",
    "--cleanup=verbatim",
    plan.tag,
    "-m",
    packageTagMessage(plan.tag, plan.changelog),
    plan.target,
  ]);
  if (!tagged.ok) return failure("failed", `git tag ${plan.tag} failed: ${gitError(tagged)}`);
  recordPackageStep(cwd, actor, plan, {
    type: "release.package_tagged",
    head: plan.target,
    at: plan.at,
  });
  return success(undefined);
}

/**
 * After a refused push, delete the package tag this run made, when the remote
 * provably lacks it: a rerun after fixing --at is then not blocked by
 * tag_exists. Kept (false) when the remote has it or cannot be read.
 */
export function untagReleasePackage(cwd: string, plan: PackageReleasePlan): boolean {
  const raw = plan.remote ? pushUrl(cwd, plan.remote) : null;
  if (raw) {
    const tip = remoteRefTip(cwd, raw, `refs/tags/${plan.tag}`);
    if (!tip.ok || tip.sha) return false;
  }
  return git(cwd, ["tag", "-d", plan.tag]).ok;
}
