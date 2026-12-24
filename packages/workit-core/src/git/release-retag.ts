// `workit release retag <tag> [<sha>|--head]` (#1197): move a published
// release tag that went out on the wrong commit, once the user approves.
// The plan reads everything and changes nothing but fetched refs; the move
// itself is ops.moveReleaseTag (leased on the value read here), then the
// forge release is re-pointed where the forge's API allows it.
import { releaseTagVersion } from "../core/release-tag";
import { apiJson, apiWrite } from "../forge/exec";
import type { ResolvedForge } from "../forge/resolve";
import { failure, success, type ForgeResult } from "../forge/types";
import { git, isAliasVersion, remoteTagValue } from "./ops";
import { fetchRefs, pushRemoteName, pushUrl, resolveRef } from "./rev";

export type RetagPlan = {
  tag: string;
  version: string;
  tagPrefix: string;
  /** The release branch the new commit must be on (the line's production branch). */
  production: string;
  remote: string;
  rawUrl: string;
  /** The remote tag's own value (the lease) and the commit it names now. */
  previous: string;
  from: string;
  /** The commit the tag moves to. */
  to: string;
  /** The published tag's message when it is annotated; null for a lightweight tag. */
  message: string | null;
};

/** An annotated tag object's message, without a trailing signature; null for a commit. */
const tagMessage = (cwd: string, value: string): string | null => {
  if (git(cwd, ["cat-file", "-t", value]).stdout.trim() !== "tag") return null;
  const body = git(cwd, ["cat-file", "tag", value]).stdout;
  const start = body.indexOf("\n\n");
  const message = start === -1 ? "" : body.slice(start + 2);
  // Not only at a line's start: git glued an SSH signature to a message with no last newline.
  const signed = message.search(/-----BEGIN (?:PGP|SSH) SIGNATURE-----\r?\n/u);
  const text = (signed === -1 ? message : message.slice(0, signed)).trimEnd();
  return text ? `${text}\n` : "";
};

/**
 * Preflight of `workit release retag`: `tag` is a release tag of this
 * repository (never a floating alias), published on the release branch's
 * push remote, and `target` is a commit on the fetched remote release
 * branch. Only that branch and the tag's objects are fetched.
 */
export function planRetag(
  cwd: string,
  input: { tag: string; target: string },
): ForgeResult<RetagPlan> {
  const tag = input.tag.trim();
  const parsed = releaseTagVersion(cwd, tag);
  if (!parsed.ok) return parsed;
  const { version, tagPrefix, production } = parsed.data;
  if (isAliasVersion(version)) {
    const major = `${tagPrefix}${version.split(".")[0]}`;
    return failure(
      "blocked",
      `alias_tag: ${tag} is a floating alias tag, not a release; retag moves only a published release tag`,
      `workit release tag ${major}.<minor>.<patch> --float-major  # moves ${major} to that released version`,
    );
  }
  if (input.target.startsWith("-"))
    return failure("invalid_input", `${input.target} is not a commit`);
  const remote = pushRemoteName(cwd, production);
  const rawUrl = remote ? pushUrl(cwd, remote) : null;
  if (!remote || !rawUrl)
    return failure(
      "not_found",
      "no push remote with a single push URL is configured for this repository",
      "git remote add origin <url>",
    );
  const published = remoteTagValue(cwd, rawUrl, tag);
  if (!published.ok) return published;
  if (!published.data)
    return failure(
      "blocked",
      `not_published: ${remote} has no tag ${tag}; retag moves only a published release tag`,
      `workit git push --release ${tag}  # publishes it once its commit is on ${production}`,
    );
  const fetched = fetchRefs(cwd, remote, [
    `+refs/heads/${production}:refs/remotes/${remote}/${production}`,
    `refs/tags/${tag}`,
  ]);
  if (!fetched.ok) return failure(fetched.code, fetched.error);
  const branch = `${remote}/${production}`;
  const tip = resolveRef(cwd, `refs/remotes/${branch}`);
  if (!tip) return failure("not_found", `${branch} does not exist; push the release branch first`);
  const to = resolveRef(cwd, input.target);
  if (!to) return failure("not_found", `${input.target} is not a commit here`);
  if (!git(cwd, ["merge-base", "--is-ancestor", to, tip]).ok)
    return failure(
      "blocked",
      `not_on_release_branch: ${to.slice(0, 12)} is not on ${branch}; a release tag goes only on a commit its release branch has`,
      `land the fix on ${production} first, then: workit release retag ${tag} <sha on ${production}>`,
    );
  return success({
    tag,
    version,
    tagPrefix,
    production,
    remote,
    rawUrl,
    previous: published.data.sha,
    from: published.data.commit,
    to,
    message: tagMessage(cwd, published.data.sha),
  });
}

/**
 * Whether a move that failed with `error` surely moved nothing: the push is
 * over (no timeout, no lost answer) and the remote tag still has the value read
 * before it. Anything else may have landed, or may still land.
 */
export const retagNeverMoved = (
  cwd: string,
  plan: Pick<RetagPlan, "rawUrl" | "tag" | "previous">,
  error: string,
): boolean => {
  if (/timed out|push sent|push_unverified|failed to report status/u.test(error)) return false;
  const now = remoteTagValue(cwd, plan.rawUrl, plan.tag);
  return now.ok && now.data?.sha === plan.previous;
};

export type ForgeRepoint = {
  /** The forge release now names the new commit. */
  repointed: boolean;
  url: string | null;
  note: string | null;
};

/**
 * Point the forge release of `tag` at `sha` after its tag moved. GitHub:
 * the release's `target_commitish`. GitLab's API cannot change a release's
 * commit, so it is reported, never faked. No release: nothing to re-point.
 */
export function repointForgeRelease(
  resolved: ResolvedForge,
  tag: string,
  sha: string,
): ForgeResult<ForgeRepoint> {
  const { forge, runner } = resolved;
  if (forge.kind !== "github")
    return success({
      repointed: false,
      url: null,
      note: `GitLab's API cannot re-point a release's commit; the tag ${tag} moved, so check its release on GitLab (recreate it there if it still shows the old commit)`,
    });
  const tagPath = tag.split("/").map(encodeURIComponent).join("/");
  const read = apiJson<{ id?: number; html_url?: string | null }>(
    runner,
    "gh",
    forge.apiHost,
    ["api", `repos/${forge.repo}/releases/tags/${tagPath}`],
    `release ${tag}`,
  );
  if (!read.ok) {
    if (read.code !== "not_found") return read;
    return success({
      repointed: false,
      url: null,
      note: `the forge has no release ${tag}; only the tag moved`,
    });
  }
  if (typeof read.data.id !== "number")
    return failure("failed", `the forge release ${tag} has no id to update`);
  const patched = apiWrite<{ html_url?: string | null }>(
    runner,
    "gh",
    forge.apiHost,
    ["api", "-X", "PATCH", `repos/${forge.repo}/releases/${read.data.id}`, "--input", "-"],
    `release ${tag}`,
    undefined,
    JSON.stringify({ tag_name: tag, target_commitish: sha }),
  );
  if (!patched.ok) return patched;
  return success({
    repointed: true,
    url: patched.data.html_url ?? read.data.html_url ?? null,
    note: null,
  });
}
