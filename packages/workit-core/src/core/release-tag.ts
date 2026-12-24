// `workit release tag <vX.Y.Z>` and `workit release notes edit <tag>
// --from-changelog` (#895): a repository that releases by pushing a version
// tag (goreleaser, cargo-dist, a release workflow on `push: tags`) on
// github-flow, with no release branch. The tag goes on the fetched remote
// trunk (never moving a local branch) once its CI is green, the tag is new
// and the changelog has the version's section; the push itself is
// `workit git push --release`. The notes edit backfills a published
// release's body from its changelog section between markers, idempotently.
import { appendObserved, type LedgerActor } from "../ledger";
import { NO_CHECKS_GRACE_MS, tipCi, type CiPresence } from "../forge/ci-presence";
import { apiJson, apiWrite } from "../forge/exec";
import type { ResolvedForge } from "../forge/resolve";
import { failure, success, type ForgeResult, type RefChecks } from "../forge/types";
import { git, gitError, releaseLinesOf, remoteTagValue } from "../git/ops";
import {
  changelogSection,
  releaseNotesDecision,
  standingRefusal,
  type ReleaseNotesDecision,
} from "../git/release";
import { workitWords } from "./person-command";
import {
  fetchRefs,
  parseRemoteUrl,
  pushRemoteName,
  pushUrl,
  remoteRefTip,
  resolveRef,
} from "../git/rev";
import { resolveChangelogPaths } from "./changelog-gate";
import { BLOCK_END, LEGACY_BLOCK_END, LEGACY_BLOCK_START, blockStart } from "./changelog-roll";
import {
  DEFAULT_CHANGELOG_PATH,
  workspaceChangelog,
  workspaceChangelogExplicitlyOff,
  type TrunkCiMode,
} from "./workspaces";

const VERSION = /^\d[0-9A-Za-z._+-]{0,99}$/u;
/** A bare (unprefixed) release tag: it starts with dotted numbers (1.2.3, 8.4.28-1, 1.2.3.RELEASE). */
const BARE_VERSION = /^(?=.{1,100}$)\d+\.\d[0-9A-Za-z._+-]*$/u;

export type ReleaseTagPlan = {
  tag: string;
  version: string;
  tagPrefix: string;
  /** The trunk the tag is cut from (the release line's production branch). */
  production: string;
  remote: string;
  /** What the tag goes on, as named (default `<remote>/<production>`). */
  at: string;
  target: string;
  /** The fetched remote trunk tip. */
  trunkTip: string;
  /** The version's changelog section at the target; null when the repo keeps no changelog. */
  changelog: string | null;
  changelogFiles: string[];
  /** The push remote is a local path: no forge, so no CI to read. */
  local: boolean;
};

/** `v1.2.3` on the workspace's release line: its prefix and the version after it. */
export function releaseTagVersion(
  cwd: string,
  tag: string,
): ForgeResult<{ version: string; tagPrefix: string; production: string }> {
  const line = releaseLinesOf(cwd)[0];
  const ws = workspaceChangelog(cwd).workspace ?? "<workspace>";
  // A prefix git would read as an option is never a tag scheme.
  if (line.tagPrefix.startsWith("-"))
    return failure(
      "invalid_input",
      `the release tag prefix ${JSON.stringify(line.tagPrefix)} starts with "-", which git reads as an option; a release tag never starts with "-"`,
      `workit workspace set ${ws} releaseTagPrefix=<prefix>  # a prefix that does not start with "-" ('' for bare versions); when it comes from branchPolicy.releaseTagPrefix or git config gitflow.prefix.versiontag, fix it there`,
    );
  const version = tag.startsWith(line.tagPrefix) ? tag.slice(line.tagPrefix.length) : "";
  // A bare tag scheme (empty prefix) takes only dotted versions, so a commit
  // id or a date is never read as a release tag.
  const scheme = line.tagPrefix === "" ? BARE_VERSION : VERSION;
  if (!scheme.test(version) || version.includes("..") || version.endsWith(".lock"))
    return failure(
      "invalid_input",
      `${JSON.stringify(tag)} is not a release tag of this repository (${line.tagPrefix}<version>, e.g. ${line.tagPrefix}1.2.3; the release tag prefix is ${JSON.stringify(line.tagPrefix)}${line.tagPrefix === "" ? ", so the version starts with dotted numbers, such as 1.2.3, 8.4.28-1 or 1.2.3.RELEASE" : ""})`,
      `workit workspace set ${ws} releaseTagPrefix=<prefix>  # only when this repository's release tags use another prefix ('' for bare versions such as 1.2.3); branchPolicy.releaseTagPrefix or git config gitflow.prefix.versiontag set it too`,
    );
  if (!git(cwd, ["check-ref-format", `refs/tags/${tag}`]).ok)
    return failure("invalid_input", `${tag} is not a valid tag name`);
  return success({ version, tagPrefix: line.tagPrefix, production: line.production });
}

const rollFix = (version: string, tag: string): string =>
  `roll the Unreleased entries into a "## [${version}] - <date>" section on a branch and merge it through a PR, then rerun: workit release tag ${tag}`;

export type FloatMajorPlan = {
  /** The released version tag the alias moves to (`v1.4.2`). */
  tag: string;
  version: string;
  /** The floating major (`v1`). */
  alias: string;
  production: string;
  remote: string;
  rawUrl: string;
  /** The commit `tag` names: the alias's new value. */
  target: string;
  /** The alias on the remote now: its own value (the lease) and its commit; null when absent. */
  previous: { sha: string; commit: string } | null;
};

/**
 * Preflight of `workit release tag <vX.Y.Z> --float-major`: the tag is a
 * full release (no prerelease) that the remote has, on the fetched remote
 * trunk; reads the alias's current value for the lease. Nothing changes here
 * except the fetched trunk and the tag's objects.
 */
export function planFloatMajor(cwd: string, input: { tag: string }): ForgeResult<FloatMajorPlan> {
  const tag = input.tag.trim();
  const parsed = releaseTagVersion(cwd, tag);
  if (!parsed.ok) return parsed;
  const { version, tagPrefix, production } = parsed.data;
  const major = /^(\d+)\.\d+\.\d+$/u.exec(version)?.[1];
  if (!major)
    return failure(
      "invalid_input",
      `--float-major moves ${tagPrefix}<major> to a full release ${tagPrefix}X.Y.Z, and ${tag} is not one (no prerelease or build suffix)`,
      `workit release tag ${tagPrefix}<major>.<minor>.<patch> --float-major`,
    );
  const alias = `${tagPrefix}${major}`;
  const onTrunk = remoteTagOnTrunk(cwd, tag, production, {
    missing: (remote) => [
      `not_released: ${remote} has no tag ${tag}; ${alias} floats only to a released version`,
      `workit release tag ${tag}  # release it first, then: workit release tag ${tag} --float-major`,
    ],
    offTrunk: [
      `${alias} floats only to a release on the trunk`,
      `land the release on ${production} and tag it there: workit release tag ${tagPrefix}<next version>`,
    ],
  });
  if (!onTrunk.ok) return onTrunk;
  const { remote, rawUrl, target } = onTrunk.data;
  const previous = remoteTagValue(cwd, rawUrl, alias);
  if (!previous.ok) return previous;
  return success({
    tag,
    version,
    alias,
    production,
    remote,
    rawUrl,
    target,
    previous: previous.data,
  });
}

/**
 * The commit `tag` names on the trunk's push remote, refused (each refusal's
 * error and unblock from `refuse`) when the remote has no such tag or the
 * commit is not on the fetched remote trunk. Only the trunk and the tag's
 * objects are fetched: no local tag is written or clobbered.
 */
function remoteTagOnTrunk(
  cwd: string,
  tag: string,
  production: string,
  refuse: {
    missing: (remote: string) => [string, string];
    offTrunk: [string, string];
  },
): ForgeResult<{ remote: string; rawUrl: string; target: string }> {
  const remote = pushRemoteName(cwd, production);
  const rawUrl = remote ? pushUrl(cwd, remote) : null;
  if (!remote || !rawUrl)
    return failure(
      "not_found",
      "no push remote with a single push URL is configured for this repository",
      "git remote add origin <url>",
    );
  const released = remoteRefTip(cwd, rawUrl, `refs/tags/${tag}`);
  if (!released.ok) return failure(released.code, released.error);
  const target = released.sha;
  if (!target) return failure("blocked", ...refuse.missing(remote));
  const fetched = fetchRefs(cwd, remote, [
    `+refs/heads/${production}:refs/remotes/${remote}/${production}`,
    `refs/tags/${tag}`,
  ]);
  if (!fetched.ok) return failure(fetched.code, fetched.error);
  const trunk = `${remote}/${production}`;
  const trunkTip = resolveRef(cwd, `refs/remotes/${trunk}`);
  if (!trunkTip) return failure("not_found", `${trunk} does not exist; push the trunk first`);
  if (!git(cwd, ["merge-base", "--is-ancestor", target, trunkTip]).ok) {
    const [why, unblock] = refuse.offTrunk;
    return failure(
      "blocked",
      `not_on_trunk: ${tag} (${target.slice(0, 12)}) is not on ${trunk}; ${why}`,
      unblock,
    );
  }
  return success({ remote, rawUrl, target });
}

export type DraftPublishPlan = {
  tag: string;
  version: string;
  production: string;
  remote: string;
  /** The commit the tag names on the remote, on its trunk. */
  sha: string;
};

/**
 * Preflight of `workit release publish --draft <tag>` (#1011): the tag is a
 * release tag of this repository that the trunk's push remote has, on the
 * fetched remote trunk. The forge release is read separately.
 */
export function planPublishDraft(cwd: string, tag: string): ForgeResult<DraftPublishPlan> {
  const parsed = releaseTagVersion(cwd, tag);
  if (!parsed.ok) return parsed;
  const { version, tagPrefix, production } = parsed.data;
  const onTrunk = remoteTagOnTrunk(cwd, tag, production, {
    missing: (remote) => [
      `not_tagged: ${remote} has no tag ${tag}; a draft is published only for a tag the trunk carries`,
      `workit release tag ${tag}  # the tag's CI builds the draft; publish it once tested`,
    ],
    offTrunk: [
      "a draft is published only for a tag on the trunk",
      `land the release on ${production}, tag it there and test its draft: workit release tag ${tagPrefix}<version>`,
    ],
  });
  if (!onTrunk.ok) return onTrunk;
  return success({
    tag,
    version,
    production,
    remote: onTrunk.data.remote,
    sha: onTrunk.data.target,
  });
}

/**
 * Preflight of `workit release tag`: fetch the remote trunk, resolve the ref
 * (default the fetched trunk tip), refuse an existing tag (here or on the
 * remote) and, when the repository keeps a changelog, a missing section.
 * Nothing changes here except the fetched remote-tracking ref.
 */
export function planReleaseTag(
  cwd: string,
  input: {
    tag: string;
    at?: string | null;
    /** The caller's own call, for a refusal to repeat. */
    again?: readonly string[];
  },
): ForgeResult<ReleaseTagPlan> {
  const tag = input.tag.trim();
  const parsed = releaseTagVersion(cwd, tag);
  if (!parsed.ok) return parsed;
  const { version, tagPrefix, production } = parsed.data;
  const remote = pushRemoteName(cwd, production);
  const raw = remote ? pushUrl(cwd, remote) : null;
  if (!remote || !raw)
    return failure(
      "not_found",
      "no push remote with a single push URL is configured for this repository",
      "git remote add origin <url>",
    );
  const fetched = fetchRefs(cwd, remote, [
    `+refs/heads/${production}:refs/remotes/${remote}/${production}`,
  ]);
  if (!fetched.ok) return failure(fetched.code, fetched.error);
  const trunkTip = resolveRef(cwd, `refs/remotes/${remote}/${production}`);
  if (!trunkTip)
    return failure("not_found", `${remote}/${production} does not exist; push the trunk first`);
  const at = input.at?.trim() || `${remote}/${production}`;
  if (at.startsWith("-")) return failure("invalid_input", `--at ${at} is not a ref`);
  const target = resolveRef(cwd, at);
  if (!target) return failure("not_found", `${at} is not a commit here`);
  const local = parseRemoteUrl(raw)?.protocol === "file";
  // The forge reports CI on a branch tip only, so on a forge remote the tag
  // goes on the trunk tip, whose CI is the one read.
  if (target !== trunkTip && !local)
    return failure(
      "blocked",
      `at_not_tip: ${at} (${target.slice(0, 12)}) is not the tip of ${remote}/${production} (${trunkTip.slice(0, 12)}); CI is read on the trunk tip, so a release tag goes there`,
      `workit release tag ${tag}  # tags the trunk tip once its CI is green; to release an older commit, revert what follows it on ${production} through a PR first`,
    );
  if (target !== trunkTip && !git(cwd, ["merge-base", "--is-ancestor", target, trunkTip]).ok)
    return failure(
      "blocked",
      `not_on_trunk: ${at} (${target.slice(0, 12)}) is not on ${remote}/${production}; a release tag goes on a commit the trunk has`,
      `workit release tag ${tag}  # the trunk tip, once the release commit is merged`,
    );
  const tip = remoteRefTip(cwd, raw, `refs/tags/${tag}`);
  if (!tip.ok) return failure(tip.code, tip.error);
  if (tip.sha)
    return failure(
      "blocked",
      `tag_exists: ${remote} already has ${tag} at ${tip.sha.slice(0, 12)}; a release tag never moves`,
      `tag the next version instead: workit release tag ${tagPrefix}<next version>`,
    );
  const standing = standingRefusal(cwd, {
    tag,
    remote,
    production,
    again:
      input.again ??
      workitWords(cwd, "release tag", [tag, ...(input.at?.trim() ? ["--at", at] : [])]),
  });
  if (standing) return failure("blocked", ...standing);
  const settings = workspaceChangelog(cwd);
  const ws = settings.workspace ?? "<workspace>";
  const configured = resolveChangelogPaths(cwd, settings.paths, target);
  // Only the files the target has: a repository without one keeps no changelog.
  const changelogFiles = configured.filter(
    (file) => git(cwd, ["cat-file", "-e", `${target}:${file}`]).ok,
  );
  const where = `at ${at} (${target.slice(0, 12)})`;
  const heading = `"## [${version}]"`;
  const mapping = `tag ${tag} minus the release tag prefix ${JSON.stringify(tagPrefix)}`;
  // A configured changelogPath the target lacks is a misconfiguration, never
  // "no changelog": only an explicit changelog off lets the tag go without it.
  const missing = configured.filter((file) => !changelogFiles.includes(file));
  const explicitlyOff = workspaceChangelogExplicitlyOff(cwd);
  if (settings.pathConfigured && missing.length && !explicitlyOff) {
    const fallback =
      !configured.includes(DEFAULT_CHANGELOG_PATH) &&
      git(cwd, ["cat-file", "-e", `${target}:${DEFAULT_CHANGELOG_PATH}`]).ok;
    return failure(
      "blocked",
      `changelog_missing: the configured changelogPath ${missing.join(", ")} is not ${where}${fallback ? `, while ${DEFAULT_CHANGELOG_PATH} is there` : configured.includes(DEFAULT_CHANGELOG_PATH) ? "" : ` (nor is ${DEFAULT_CHANGELOG_PATH})`}; the release needs its ${heading} section (${mapping}) from the configured file`,
      fallback
        ? `workit workspace set ${ws} changelogPath=${DEFAULT_CHANGELOG_PATH}  # the file that holds the release notes; or add ${missing[0]} with a "## [${version}] - <date>" section through a PR, then rerun: workit release tag ${tag}`
        : `add ${missing[0]} with a "## [${version}] - <date>" section through a PR, then rerun: workit release tag ${tag}  # or point changelogPath at the file that holds the release notes: workit workspace set ${ws} changelogPath=<repo-relative file>`,
    );
  }
  if (!changelogFiles.length && settings.changelog !== "off")
    return failure(
      "blocked",
      `changelog_missing: no ${configured.join(", ")} ${where}, and the workspace's changelog setting is ${JSON.stringify(settings.changelog)}, so the release needs its ${heading} section (${mapping})`,
      `add ${configured[0] ?? "CHANGELOG.md"} with a "## [${version}] - <date>" section through a PR, then rerun: workit release tag ${tag}  # or, for a repository that keeps no changelog at all: workit workspace set ${ws} changelog=off (this also turns off the PR changelog step)`,
    );
  const changelog = changelogFiles.length ? changelogSection(cwd, target, version) : null;
  if (changelogFiles.length && changelog === null)
    return failure(
      "blocked",
      `changelog_section_missing: ${changelogFiles.join(", ")} ${where} has no ${heading} section (looked for the heading ${heading}: ${mapping})`,
      rollFix(version, tag),
    );
  return success({
    tag,
    version,
    tagPrefix,
    production,
    remote,
    at,
    target,
    trunkTip,
    changelog,
    changelogFiles,
    local,
  });
}

export type CiVerdict =
  | {
      green: true;
      passing: number;
      /** trunkCi if-present on a tip where no CI runs: why that is known. */
      noCi?: string;
    }
  | {
      green: false;
      reason: "ci_red" | "ci_pending" | "ci_unknown";
      error: string;
      unblock: string;
    };

/**
 * Whether `checks` (the forge's checks on the trunk tip) clear `target` for a
 * release: they must describe that very commit, report at least one check,
 * and none may fail or still run (a required check, when the forge says which,
 * must pass). `rerun` is the call that retries (its `--at`, when given); a
 * pending or not yet reported CI retries it with `--wait`, which waits for CI
 * itself (#912), or, in a repository with no release workflow to watch
 * (`releaseWorkflow: false`), with `workit ci wait --branch` and the rerun.
 * Under `trunkCi: if-present` an empty check set clears the target when
 * `presence` says no CI runs on it; red or pending CI is refused either way.
 */
export function releaseCiVerdict(
  checks: RefChecks,
  plan: Pick<ReleaseTagPlan, "tag" | "target" | "remote" | "production" | "at">,
  rerun = `workit release tag ${plan.tag}`,
  trunk: {
    mode: TrunkCiMode;
    presence: CiPresence | null;
    releaseWorkflow?: boolean;
    workspace?: string | null;
  } = {
    mode: "required",
    presence: null,
  },
): CiVerdict {
  const where = `${plan.at} (${plan.target.slice(0, 12)})`;
  const waits =
    trunk.releaseWorkflow === false
      ? `workit ci wait --branch ${plan.production}  # waits for CI on ${plan.production}; then: ${rerun}`
      : `Retry as: ${rerun} --wait  # waits for CI on ${plan.production}, then tags`;
  if (checks.sha && checks.sha !== plan.target)
    return {
      green: false,
      reason: "ci_unknown",
      error: `ci_unknown: the forge reports CI for ${plan.remote}/${plan.production} at ${checks.sha.slice(0, 12)}, not ${where}; the trunk moved while it was read`,
      unblock: `${rerun}  # again: it fetches the new trunk tip`,
    };
  const failing = checks.checks.filter(
    (check) => check.state === "failing" || (check.required === true && check.state === "skipped"),
  );
  if (failing.length)
    return {
      green: false,
      reason: "ci_red",
      error: `ci_red: CI on ${where} is red (${failing.map((check) => check.name).join(", ")}); a release tag goes only on a green commit`,
      unblock: `workit ci rerun --ref ${plan.production} --failed --reason flake  # when it is a flake; else fix the trunk, then: ${rerun}`,
    };
  const pending = checks.checks.filter((check) => check.state === "pending");
  if (pending.length)
    return {
      green: false,
      reason: "ci_pending",
      error: `ci_pending: CI on ${where} is still running (${pending.map((check) => check.name).join(", ")})`,
      unblock: waits,
    };
  const passing = checks.checks.filter((check) => check.state === "passing").length;
  if (!passing && checks.checks.length === 0 && trunk.mode === "if-present") {
    if (trunk.presence?.configured === false)
      return {
        green: true,
        passing: 0,
        noCi: `no CI on ${plan.production} (${trunk.presence.why}); the tag's own workflow is the gate`,
      };
    return {
      green: false,
      reason: "ci_unknown",
      error: `ci_unknown: no CI has reported on ${where}, and trunkCi if-present accepts only a tip where no CI runs: ${trunk.presence?.why ?? "whether CI runs there is unknown"}`,
      unblock: waits,
    };
  }
  if (!passing)
    return {
      green: false,
      reason: "ci_unknown",
      error: `ci_unknown: no CI has reported on ${where}; a release tag goes only on a green commit${checks.checks.length === 0 ? ` (only for a trunk that runs no CI on push by design: workit workspace set ${trunk.workspace ?? "<workspace>"} trunkCi=if-present)` : ""}`,
      unblock: waits,
    };
  return { green: true, passing };
}

/**
 * When `sha` arrived on `branch` of a GitHub repository: the branch's latest
 * push (its activity feed), which must have moved the branch to `sha`. Null,
 * with why, when that cannot be read or the latest push brought another commit.
 */
function githubTipPushedAt(
  resolved: ResolvedForge,
  branch: string,
  sha: string,
): { at: number | null; why: string } {
  const tip = sha.slice(0, 12);
  const ref = `refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`;
  type Activity = Array<{ after?: unknown; timestamp?: unknown }>;
  let read: ForgeResult<Activity>;
  try {
    read = apiJson<Activity>(
      resolved.runner,
      "gh",
      resolved.forge.apiHost,
      ["api", `repos/${resolved.forge.repo}/activity?ref=${ref}&per_page=1`],
      `${branch} push activity`,
    );
  } catch {
    read = failure("failed", "the read threw");
  }
  if (!read.ok)
    return {
      at: null,
      why: `when ${tip} was pushed to ${branch} could not be read (${read.error})`,
    };
  const latest = Array.isArray(read.data) ? read.data[0] : undefined;
  if (!latest || latest.after !== sha)
    return {
      at: null,
      why: `the latest push to ${branch} the forge reports is not ${tip}${typeof latest?.after === "string" ? ` (it brought ${latest.after.slice(0, 12)})` : ""}, so when ${tip} arrived is unknown`,
    };
  const at =
    typeof latest.timestamp === "string" && /^\d{4}-\d{2}-\d{2}T/u.test(latest.timestamp)
      ? Date.parse(latest.timestamp)
      : Number.NaN;
  return Number.isFinite(at)
    ? { at, why: "" }
    : { at: null, why: `the forge gave no time for the push of ${tip} to ${branch}` };
}

/**
 * Whether CI runs on the plan's trunk tip, for an empty check set read once
 * (no --wait): unknown while the tip is younger than the no-checks grace (the
 * forge may not have registered its runs yet), then the same read
 * `ci wait --branch` makes (tipCi, #1003). On GitHub the grace runs from when
 * the tip was pushed to the trunk (its push activity), never from its commit
 * date: an old commit pushed just now is as fresh as a new one. GitLab reads
 * `.gitlab-ci.yml` in the tip's tree, which no push timing changes; its grace
 * keeps the commit date.
 */
export function trunkCiPresence(
  cwd: string,
  resolved: ResolvedForge,
  plan: Pick<ReleaseTagPlan, "target" | "production">,
  now: number,
): CiPresence {
  const tip = plan.target.slice(0, 12);
  let since: number;
  let event: string;
  if (resolved.forge.kind === "github") {
    const pushed = githubTipPushedAt(resolved, plan.production, plan.target);
    if (pushed.at === null) return { configured: null, why: pushed.why };
    since = pushed.at;
    event = `pushed to ${plan.production}`;
  } else {
    const time = git(cwd, ["log", "-1", "--format=%ct", plan.target]);
    since = time.ok ? Number(time.stdout.trim()) * 1000 : Number.NaN;
    if (!Number.isFinite(since) || since <= 0)
      return { configured: null, why: `when ${tip} was committed could not be read` };
    event = "committed";
  }
  const age = now - since;
  if (age < NO_CHECKS_GRACE_MS)
    return {
      configured: null,
      why: `${tip} was ${event} ${Math.max(0, Math.round(age / 1000))}s ago; an empty check set settles after ${NO_CHECKS_GRACE_MS / 1000}s`,
    };
  return tipCi(cwd, resolved, plan.target, [resolved.remote, resolved.baseRemote]);
}

/** Whether a push of the tag starts a release workflow: true, false, or null when unknown. */
export type ReleaseWorkflow = { present: boolean | null; why: string };

const YAML_KEY = /^(\s*)(["']?)([\w-]+)\2\s*:(.*)$/u;

const indentOf = (line: string): number => line.length - line.trimStart().length;

/**
 * A key's value with its YAML anchor (`&name`) dropped; null for an alias
 * (`*name`) or an explicit tag (`!!seq`), which this reader does not follow.
 */
const anchorless = (value: string): string | null => {
  const trimmed = value.trim();
  if (trimmed.startsWith("*") || trimmed.startsWith("!")) return null;
  return trimmed.replace(/^&\S*\s*/u, "");
};

/**
 * The lines under the key at `lines[index]` (indented `indent`, value
 * `value`): the rest of a flow list it opens and does not close, else every
 * deeper line, plus `- ` items at the key's own indent when its value is empty
 * (YAML lets a block list sit level with its key).
 */
function childLines(lines: string[], index: number, indent: number, value: string): string[] {
  const out: string[] = [];
  if (value.startsWith("[") && !value.endsWith("]")) {
    for (let next = index + 1; next < lines.length; next++) {
      out.push(lines[next]);
      if (lines[next].trim().endsWith("]")) break;
    }
    return out;
  }
  for (let next = index + 1; next < lines.length; next++) {
    const line = lines[next];
    const depth = indentOf(line);
    if (depth > indent || (!value && depth === indent && /^-(\s|$)/u.test(line.trimStart())))
      out.push(line);
    else break;
  }
  return out;
}

/**
 * A YAML scalar list: inline (`[a, 'b']`, which may run on over `block`),
 * a lone scalar, or the `- a` items of `block`; null when unreadable.
 */
function yamlList(inline: string, block: string[]): string[] | null {
  const unquote = (value: string) => value.trim().replace(/^(["'])(.*)\1$/u, "$2");
  if (inline) {
    if (inline.startsWith("{")) return null;
    if (!inline.startsWith("[")) return [unquote(inline)];
    const flow = inline.endsWith("]")
      ? inline
      : [inline, ...block.map((line) => line.trim())].join(" ");
    if (!flow.endsWith("]")) return null;
    return flow.slice(1, -1).split(",").map(unquote).filter(Boolean);
  }
  if (!block.every((line) => line.trimStart().startsWith("- "))) return null;
  return block.map((line) => unquote(line.trimStart().slice(2)));
}

/** A GitHub Actions ref filter pattern as a regex: `*` stops at `/`, `**` does not. */
const filterRe = (pattern: string): RegExp =>
  new RegExp(
    `^${pattern
      .replaceAll(/[.^$|(){}\\]/gu, String.raw`\$&`)
      .replaceAll("**", "\0")
      .replaceAll("*", "[^/]*")
      .replaceAll("\0", ".*")}$`,
    "u",
  );

/** Whether `tag` passes a filter list: later patterns win, a `!` one excludes. */
const filterMatches = (patterns: string[], tag: string): boolean => {
  let matched = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith("!");
    if (filterRe(negated ? pattern.slice(1) : pattern).test(tag)) matched = !negated;
  }
  return matched;
};

const takesTagPush = (events: string[]): boolean =>
  events.includes("push") || events.includes("create");

/** workflowRunsOnTag's reader; it may throw on a shape it does not follow. */
function readWorkflowOn(text: string, tag: string): boolean | null {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.replace(/(^|\s)#.*$/u, "").trimEnd())
    .filter((line) => line.trim() !== "");
  const start = lines.findIndex((line) => /^(?:on|"on"|'on'|true)\s*:/u.test(line));
  if (start < 0) return false;
  const inline = anchorless(lines[start].replace(/^[^:]*:/u, ""));
  if (inline === null) return null;
  const block = childLines(lines, start, 0, inline);
  if (inline) {
    const events = yamlList(inline, block);
    return events === null ? null : takesTagPush(events);
  }
  if (!block.length) return false;
  if (block.every((line) => line.trimStart().startsWith("- "))) {
    const events = yamlList("", block);
    return events === null ? null : takesTagPush(events);
  }
  const depth = indentOf(block[0]);
  let unknown = false;
  for (let index = 0; index < block.length; index++) {
    const key = YAML_KEY.exec(block[index]);
    if (!key || key[1].length !== depth) continue;
    const name = key[3];
    if (name === "create") return true;
    if (name !== "push") continue;
    const rest = anchorless(key[4]);
    if (rest === null || (rest && !["null", "~", "{}"].includes(rest))) {
      unknown = true;
      continue;
    }
    const body = childLines(block, index, depth, rest);
    if (!body.length) return true;
    const inner = indentOf(body[0]);
    const filters = new Map<string, string[] | null>();
    for (let at = 0; at < body.length; at++) {
      const filter = YAML_KEY.exec(body[at]);
      if (!filter || filter[1].length !== inner) continue;
      const value = anchorless(filter[4]);
      filters.set(
        filter[3],
        value === null ? null : yamlList(value, childLines(body, at, inner, value)),
      );
    }
    const tags = filters.get("tags");
    const ignored = filters.get("tags-ignore");
    if (tags === null || ignored === null) {
      unknown = true;
      continue;
    }
    if (tags) {
      if (filterMatches(tags, tag)) return true;
      continue;
    }
    if (ignored) {
      if (!filterMatches(ignored, tag)) return true;
      continue;
    }
    // A branches filter alone means tag pushes never run it.
    if (!filters.has("branches") && !filters.has("branches-ignore")) return true;
  }
  return unknown ? null : false;
}

/**
 * Whether a GitHub Actions workflow runs on the push of `tag`, read from its
 * `on:` block: `push` with no ref filter, with a `tags` filter the tag
 * matches, or a `tags-ignore` it misses, and `create`. Null when the block is
 * a shape this reader does not follow (a flow mapping, an alias, a pattern
 * that is no valid filter): total, it never throws.
 */
export function workflowRunsOnTag(text: string, tag: string): boolean | null {
  try {
    return readWorkflowOn(text, tag);
  } catch {
    return null;
  }
}

/**
 * Whether pushing `tag` starts a release workflow, read from the tree of
 * `rev` (a tag push runs the workflows of the tagged commit): GitHub, a
 * workflow under .github/workflows whose `on:` takes the tag push; GitLab, a
 * `.gitlab-ci.yml` (pipelines run on tags unless its rules say otherwise).
 */
export function releaseWorkflowOn(
  cwd: string,
  kind: "github" | "gitlab",
  rev: string,
  tag: string,
): ReleaseWorkflow {
  const at = rev.slice(0, 12);
  if (kind === "gitlab") {
    const file = git(cwd, ["ls-tree", "--name-only", rev, "--", ".gitlab-ci.yml"]);
    if (!file.ok) return { present: null, why: `the tree of ${at} could not be read` };
    return file.stdout.trim()
      ? { present: true, why: `.gitlab-ci.yml at ${at}` }
      : { present: false, why: `no .gitlab-ci.yml at ${at}, so a tag push starts no pipeline` };
  }
  const listed = git(cwd, ["ls-tree", "--name-only", rev, "--", ".github/workflows/"]);
  if (!listed.ok) return { present: null, why: `the tree of ${at} could not be read` };
  const files = listed.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((file) => /\.ya?ml$/u.test(file));
  const unread: string[] = [];
  for (const file of files) {
    const shown = git(cwd, ["show", `${rev}:${file}`]);
    const runs = shown.ok ? workflowRunsOnTag(shown.stdout, tag) : null;
    if (runs) return { present: true, why: `${file} runs on the push of ${tag}` };
    if (runs === null) unread.push(file);
  }
  if (unread.length)
    return {
      present: null,
      why: `whether ${unread.join(", ")} runs on a tag push could not be read`,
    };
  return {
    present: false,
    why: files.length
      ? `no workflow in .github/workflows at ${at} runs on the push of ${tag} (${files.join(", ")} read)`
      : `${at} has no .github/workflows, so a tag push starts no workflow`,
  };
}

/**
 * The release-notes decision for the tag (#1030), as `workit git push
 * --release` and `release finish` read it: under `review` the tag waits for
 * the user's approval of the current draft. The workspace line's mode, held
 * at review by the tag string under a review track's namespace (or tied with
 * a review track that has none), so no line resolution lowers it.
 */
export const releaseTagNotes = (cwd: string, plan: ReleaseTagPlan): ReleaseNotesDecision =>
  releaseNotesDecision(cwd, { ...plan, track: null });

/** The annotated tag on the plan's target (message: the changelog section), recorded. */
export function createReleaseTag(
  cwd: string,
  plan: ReleaseTagPlan,
  actor: LedgerActor,
): ForgeResult<void> {
  const tagged = git(cwd, [
    "tag",
    "-a",
    "--cleanup=verbatim",
    "-m",
    // The last newline keeps an SSH signature on a line of its own, where git finds it.
    plan.changelog ? `${plan.tag}\n\n${plan.changelog.trimEnd()}\n` : `Release ${plan.tag}\n`,
    "--",
    plan.tag,
    plan.target,
  ]);
  if (!tagged.ok) return failure("failed", `git tag ${plan.tag} failed: ${gitError(tagged)}`);
  appendObserved(cwd, {
    type: "release.tagged",
    actor,
    version: plan.version,
    tag: plan.tag,
    head: plan.target,
    at: plan.at,
  });
  return success(undefined);
}

/**
 * After a refused push, delete the tag this run made while the remote
 * provably lacks it, so a rerun is not blocked by tag_exists.
 */
export function dropReleaseTag(cwd: string, plan: ReleaseTagPlan): boolean {
  const raw = pushUrl(cwd, plan.remote);
  if (raw) {
    const tip = remoteRefTip(cwd, raw, `refs/tags/${plan.tag}`);
    if (!tip.ok || tip.sha) return false;
  }
  return git(cwd, ["tag", "-d", "--", plan.tag]).ok;
}

// ---------------------------------------------------------------------------
// the release workflow and the forge release

export type WorkflowRun = {
  id: number;
  name: string;
  state: "passing" | "failing" | "pending";
  url: string | null;
};

const FAILED_RUN = new Set([
  "failure",
  "cancelled",
  "timed_out",
  "startup_failure",
  "action_required",
]);
const FAILED_PIPELINE = new Set(["failed", "canceled"]);
const PASSED_PIPELINE = new Set(["success", "skipped", "manual"]);

const project = (repo: string): string => `projects/${encodeURIComponent(repo)}`;
const encodeRef = (ref: string): string => ref.split("/").map(encodeURIComponent).join("/");

/**
 * The CI runs the tag push started: GitHub Actions runs on the tag, GitLab
 * tag pipelines. With `event: "release"`, GitHub's runs that publishing the
 * tag's release started (`on: release`), which tag-push runs never include.
 */
export function tagWorkflowRuns(
  resolved: ResolvedForge,
  tag: string,
  event: "push" | "release" = "push",
): ForgeResult<WorkflowRun[]> {
  const { forge, runner } = resolved;
  if (forge.kind === "github") {
    type Runs = {
      workflow_runs?: Array<{
        id: number;
        name?: string | null;
        head_branch?: string | null;
        status?: string | null;
        conclusion?: string | null;
        html_url?: string | null;
      }>;
    };
    const read = apiJson<Runs>(
      runner,
      "gh",
      forge.apiHost,
      [
        "api",
        `repos/${forge.repo}/actions/runs?branch=${encodeURIComponent(tag)}&event=${event}&per_page=20`,
      ],
      `workflow runs on ${tag}`,
    );
    if (!read.ok) return read;
    return success(
      (read.data.workflow_runs ?? [])
        .filter((entry) => !entry.head_branch || entry.head_branch === tag)
        .map((entry) => ({
          id: entry.id,
          name: entry.name ?? `run ${entry.id}`,
          state:
            entry.status !== "completed"
              ? "pending"
              : FAILED_RUN.has(entry.conclusion ?? "")
                ? "failing"
                : "passing",
          url: entry.html_url ?? null,
        })),
    );
  }
  const read = apiJson<Array<{ id: number; status?: string; web_url?: string | null }>>(
    runner,
    "glab",
    forge.apiHost,
    ["api", `${project(forge.repo)}/pipelines?ref=${encodeURIComponent(tag)}&per_page=20`],
    `pipelines on ${tag}`,
  );
  if (!read.ok) return read;
  return success(
    read.data.map((entry) => ({
      id: entry.id,
      name: `pipeline ${entry.id}`,
      state: FAILED_PIPELINE.has(entry.status ?? "")
        ? "failing"
        : PASSED_PIPELINE.has(entry.status ?? "")
          ? "passing"
          : "pending",
      url: entry.web_url ?? null,
    })),
  );
}

/** `draft`: GitHub says so (its by-tag read never returns one); a GitLab release is never a draft. */
export type ReleaseBody = { id: number | null; body: string; url: string | null; draft: boolean };

/** A published release's body (GitHub body, GitLab description), or null when none exists. */
export function readReleaseBody(
  resolved: ResolvedForge,
  tag: string,
): ForgeResult<ReleaseBody | null> {
  const { forge, runner } = resolved;
  const read =
    forge.kind === "github"
      ? apiJson<{ id?: number; body?: string | null; html_url?: string | null }>(
          runner,
          "gh",
          forge.apiHost,
          ["api", `repos/${forge.repo}/releases/tags/${encodeRef(tag)}`],
          `release ${tag}`,
        )
      : apiJson<{ description?: string | null; _links?: { self?: string } }>(
          runner,
          "glab",
          forge.apiHost,
          ["api", `${project(forge.repo)}/releases/${encodeURIComponent(tag)}`],
          `release ${tag}`,
        );
  if (!read.ok) return read.code === "not_found" ? success(null) : read;
  const data = read.data as {
    id?: number;
    body?: string | null;
    description?: string | null;
    html_url?: string | null;
    draft?: boolean;
    _links?: { self?: string };
  };
  return success({
    id: data.id ?? null,
    body: data.body ?? data.description ?? "",
    url: data.html_url ?? data["_links"]?.self ?? null,
    draft: data.draft === true,
  });
}

/** Replace a published release's body; the body rides stdin (argv has a size limit). */
export function writeReleaseBody(
  resolved: ResolvedForge,
  tag: string,
  release: ReleaseBody,
  body: string,
): ForgeResult<void> {
  const { forge, runner } = resolved;
  if (forge.kind === "github" && release.id === null)
    return failure("failed", `the forge did not say which release ${tag} is (no id)`);
  const written =
    forge.kind === "github"
      ? apiWrite<unknown>(
          runner,
          "gh",
          forge.apiHost,
          ["api", "-X", "PATCH", `repos/${forge.repo}/releases/${release.id}`, "--input", "-"],
          `release ${tag}`,
          undefined,
          JSON.stringify({ body }),
        )
      : apiWrite<unknown>(
          runner,
          "glab",
          forge.apiHost,
          [
            "api",
            "-X",
            "PUT",
            `${project(forge.repo)}/releases/${encodeURIComponent(tag)}`,
            "--input",
            "-",
          ],
          `release ${tag}`,
          undefined,
          JSON.stringify({ description: body }),
        );
  return written.ok ? success(undefined) : written;
}

// ---------------------------------------------------------------------------
// release publish --draft

/** Releases GitHub lists per page; a draft is recent, so the first page holds it. */
const RELEASES_PAGE = 100;

export type DraftRelease = { id: number; url: string | null };

/**
 * The draft forge release for `tag` (#1011), refused when there is none, it
 * is already published, or several drafts name the tag. GitHub only: its
 * by-tag endpoint never returns a draft, so the releases list is read.
 * GitLab has no draft releases.
 */
export function findDraftRelease(resolved: ResolvedForge, tag: string): ForgeResult<DraftRelease> {
  const { forge, runner } = resolved;
  if (forge.kind !== "github")
    return failure(
      "blocked",
      `no_draft_releases: GitLab has no draft releases, so there is no draft ${tag} to publish`,
      `a GitLab release is published when it is created: workit git push --release ${tag}`,
    );
  const listed = apiJson<
    Array<{ id?: number; tag_name?: string; draft?: boolean; html_url?: string | null }>
  >(
    runner,
    "gh",
    forge.apiHost,
    ["api", `repos/${forge.repo}/releases?per_page=${RELEASES_PAGE}`],
    "releases",
  );
  if (!listed.ok) return listed;
  const named = (Array.isArray(listed.data) ? listed.data : []).flatMap(({ id, ...entry }) =>
    entry.tag_name === tag && typeof id === "number" ? [{ ...entry, id }] : [],
  );
  const published = named.find((entry) => entry.draft !== true);
  if (published)
    return failure(
      "blocked",
      `not_a_draft: the forge release ${tag} is already published${published.html_url ? ` (${published.html_url})` : ""}; nothing to publish`,
      `workit verify-delivery release --tag ${tag}`,
    );
  if (!named.length)
    return failure(
      "not_found",
      `no_draft_release: the forge has no draft release ${tag} (among the newest ${RELEASES_PAGE} releases)`,
      `the tag's release workflow makes the draft; check it ran: workit ci wait --tag ${tag}`,
    );
  if (named.length > 1)
    return failure(
      "blocked",
      `ambiguous_draft: ${named.length} draft releases name ${tag} (ids ${named.map((entry) => entry.id).join(", ")}); which one was tested is unknown`,
      `delete the drafts that were not tested on the forge, then rerun: workit release publish --draft ${tag}`,
    );
  return success({ id: named[0].id, url: named[0].html_url ?? null });
}

/** Publish a draft release (`draft: false`); Latest only when `latest`. Returns its published URL. */
export function publishDraftRelease(
  resolved: ResolvedForge,
  tag: string,
  release: DraftRelease,
  latest: boolean,
): ForgeResult<{ url: string | null }> {
  const { forge, runner } = resolved;
  const published = apiWrite<{ html_url?: string | null }>(
    runner,
    "gh",
    forge.apiHost,
    ["api", "-X", "PATCH", `repos/${forge.repo}/releases/${release.id}`, "--input", "-"],
    `release ${tag}`,
    undefined,
    JSON.stringify({ draft: false, make_latest: latest ? "true" : "false" }),
  );
  if (!published.ok) return published;
  return success({ url: published.data.html_url ?? release.url });
}

// ---------------------------------------------------------------------------
// notes edit --from-changelog

/** The changelog block a release body carries, between Workit's markers. */
export const changelogBlock = (tag: string, section: string): string =>
  `${blockStart(tag)}\n${section.trim()}\n${BLOCK_END}`;

/**
 * The release body with `block` in place of the one between the markers, or
 * prepended when there is none. A block between the legacy
 * `<!-- workit:changelog:start -->`/`:end -->` markers (Workit's own release
 * script before `workit changelog release`) is replaced the same way, so the
 * body ends with exactly one block; running it again on its own output
 * changes nothing. A start marker without its end marker is refused: where the
 * old block ends is unknown, and prepending would leave two. An empty `block`
 * removes the old ones.
 */
export function mergeReleaseBody(
  existing: string,
  tag: string,
  block: string,
): ForgeResult<string> {
  const ranges: Array<[number, number]> = [];
  for (const [start, end] of [
    [blockStart(tag), BLOCK_END],
    [LEGACY_BLOCK_START, LEGACY_BLOCK_END],
  ] as const) {
    for (let from = existing.indexOf(start); from >= 0;) {
      const close = existing.indexOf(end, from);
      if (close < 0)
        return failure(
          "blocked",
          `release_body_unterminated: the body of release ${tag} has ${start} but no ${end} after it; nothing was edited`,
          `add ${end} where the old changelog block ends (or delete the start marker) in the release on the forge, then rerun: workit release notes edit ${tag} --from-changelog`,
        );
      ranges.push([from, close + end.length]);
      from = existing.indexOf(start, close + end.length);
    }
  }
  if (ranges.length === 0) {
    const rest = existing.trim();
    return success(rest ? `${block}\n\n${rest}` : block);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  // The new block takes the first old block's place; the others go, with the
  // blank lines that set them apart.
  const [[first, firstEnd]] = ranges as [[number, number]];
  let out = existing.slice(0, first) + block;
  let cursor = firstEnd;
  for (const [from, to] of ranges.slice(1)) {
    if (from >= cursor) out = (out + existing.slice(cursor, from)).trimEnd();
    cursor = Math.max(cursor, to);
  }
  const merged = out + existing.slice(cursor);
  return success(block === "" ? merged.trim() : merged);
}

/**
 * The version's changelog section for an existing tag: at the tag's own
 * commit, else on the fetched remote trunk (a later changelog that gained the
 * section, a backfill). The remote's tag is fetched into a scratch ref, never
 * over a local tag: a local tag on another commit is refused, as is a fetch
 * that fails. Null without a section.
 */
export function tagChangelogSection(
  cwd: string,
  tag: string,
  version: string,
): ForgeResult<{ section: string; ref: string } | null> {
  const line = releaseLinesOf(cwd)[0];
  const remote = pushRemoteName(cwd, line.production);
  const own = `refs/tags/${tag}`;
  // Where to look, in order: the tag's commit, then the remote trunk.
  const refs: Array<{ rev: string; ref: string }> = [{ rev: own, ref: own }];
  if (remote) {
    const scratch = `refs/workit/release-tag/${tag}`;
    const trunk = `refs/remotes/${remote}/${line.production}`;
    const fetched = fetchRefs(cwd, remote, [
      `+refs/heads/${line.production}:${trunk}`,
      `+refs/tags/${tag}:${scratch}`,
    ]);
    const theirs = fetched.ok ? resolveRef(cwd, scratch) : null;
    git(cwd, ["update-ref", "-d", scratch]);
    if (!fetched.ok || !theirs)
      return failure(
        fetched.ok ? "not_found" : fetched.code,
        `could not fetch ${tag} and ${line.production} from ${remote}${fetched.ok ? "" : `: ${fetched.error}`}; nothing was edited`,
        `git ls-remote ${remote} refs/tags/${tag}  # the release's tag must be on ${remote}; then rerun: workit release notes edit ${tag} --from-changelog`,
      );
    const mine = resolveRef(cwd, own);
    if (mine && mine !== theirs)
      return failure(
        "blocked",
        `tag_differs: the local tag ${tag} is on ${mine.slice(0, 12)} but ${remote} has it on ${theirs.slice(0, 12)}; nothing was edited`,
        `git tag -d ${tag}  # the remote's tag is the published one; then rerun: workit release notes edit ${tag} --from-changelog`,
      );
    refs.splice(0, 1, { rev: theirs, ref: own }, { rev: trunk, ref: trunk });
  }
  for (const { rev, ref } of refs) {
    if (!resolveRef(cwd, rev)) continue;
    const section = changelogSection(cwd, rev, version);
    if (section) return success({ section, ref });
  }
  return success(null);
}
