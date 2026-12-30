// PR/MR body issue linking (port of scripts/pr-create.sh --build-body), shared
// by the managed `hosting.pull_request` action (core/pr-create.ts re-exports
// these until S16) and `workit pr create` (S11), which passes typed input
// instead of environment variables.
import { vcsConfig } from "../core/vcs-config";
import { PROJECT_IN_TEXT } from "../core/youtrack-id";
import { apiJson } from "./exec";
import type { ResolvedForge } from "./resolve";
import { success, type ForgeResult } from "./types";

export function parseGhRepo(remote: string): string | null {
  remote = (remote || "").trim().replace(/\/+$/, "");
  if (!remote) return null;
  if (remote.endsWith(".git")) remote = remote.slice(0, -4);
  if (remote.includes(":")) remote = remote.split(":").pop() ?? ""; // drop git@host part (scp-style URL)
  const parts = remote.split("/").filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join("/") : null;
}

export function parseGhIssue(value: string): string {
  const m = /issues\/(\d+)/.exec(value);
  return m ? m[1] : String(value).trim().replace(/^#/, "");
}

// RL-03/CA-25/AR-08: a branch-derived numeric issue id is the number a path
// segment starts with (feature/42-title, 42-title), never digits inside a
// free-text slug (docs/retro-1107-wave1 names no issue) and never part of a
// date: year-first (feature/2024-01-15/x) and day-first (feature/15-01-2024/x)
// dates are skipped, a complete date anywhere in a segment included.
export function deriveGhIssueFromBranch(branch: string): string {
  for (const segment of branch.split("/")) {
    if (/^\d{4}-\d/.test(segment)) continue; // year-first date-like segment (incl. year-month)
    if (/\d{4}-\d{1,2}-\d{1,2}/.test(segment)) continue; // complete year-first date anywhere
    if (/\d{1,2}-\d{1,2}-\d{4}/.test(segment)) continue; // complete day-first date anywhere
    const m = /^(\d+)(?:-|$)/.exec(segment);
    if (m) return m[1];
  }
  return "";
}

/** A YouTrack id in the branch (feature/IRPT-740-x); anchored, 3+ digits so POSTGRES-16 or HTTP-3 never link. */
export function deriveYouTrackIssueFromBranch(branch: string): string {
  return new RegExp(`(?:^|/|-)(${PROJECT_IN_TEXT}-\\d{3,})\\b`, "u").exec(branch)?.[1] ?? "";
}

export function buildBody(
  body: string,
  branch: string,
  linkIssues: boolean,
  baseUrl: string,
  ytIssue: string,
  ghLinkOnPr: boolean,
  ghIssue: string,
  ghRelation: string,
  ghRepo: string | null,
): string {
  let line: string | null = null;
  if (linkIssues) {
    const issue = ytIssue || deriveYouTrackIssueFromBranch(branch);
    if (issue && baseUrl) line = `Related to: ${baseUrl.replace(/\/+$/, "")}/issue/${issue}`;
  } else if (ghLinkOnPr) {
    let issue = parseGhIssue(ghIssue);
    if (!issue && branch) {
      // pure-number issue id (feature/42-title -> 42); digits must be followed by a dash or end-of-string
      // so version tokens (release/1.2.3, backport/8.0.1, lodash-4.17.21, 2024.1) never link
      issue = deriveGhIssueFromBranch(branch);
    }
    if (issue) {
      if (ghRelation === "related") {
        line = `Related to #${issue}`;
        if (ghRepo) line += ` — https://github.com/${ghRepo}/issues/${issue}`;
      } else {
        line = `Closes #${issue}`;
      }
    }
  }
  if (line === null) return body;
  return body ? `${body}\n\n${line}` : line;
}

/**
 * The body `workit pr create` sends: the agent's text plus the workspace's
 * issue link (YouTrack `link_issues`, or GitHub `issues.link_on_pr` with the
 * issue number derived from the branch). Reads config, never writes it.
 */
export function prBodyFor(
  cwd: string,
  input: { body: string; branch: string; repo: string | null },
): string {
  const resolved = vcsConfig("resolve", cwd);
  if (resolved.ok === false) return input.body;
  return buildBody(
    input.body,
    input.branch,
    resolved.link_issues === true,
    typeof resolved.youtrack_base_url === "string" ? resolved.youtrack_base_url : "",
    "",
    resolved.link_on_pr === true,
    "",
    "closes",
    input.repo,
  );
}

/** A PR's text and head as the forge holds them now. */
export type PrText = { body: string; branch: string; head: string | null };

export function readPrText(
  resolved: Pick<ResolvedForge, "forge" | "runner">,
  number: number,
): ForgeResult<PrText> {
  const { kind, repo, apiHost } = resolved.forge;
  if (kind === "github") {
    const pr = apiJson<{ body?: string | null; head?: { ref?: string; sha?: string } }>(
      resolved.runner,
      "gh",
      apiHost,
      ["api", `repos/${repo}/pulls/${number}`],
      `pull request #${number}`,
    );
    if (!pr.ok) return pr;
    const { body, head } = pr.data;
    return success({ body: body ?? "", branch: head?.ref ?? "", head: head?.sha ?? null });
  }
  const mr = apiJson<{ description?: string | null; source_branch?: string; sha?: string | null }>(
    resolved.runner,
    "glab",
    apiHost,
    ["api", `projects/${encodeURIComponent(repo)}/merge_requests/${number}`],
    `merge request !${number}`,
  );
  if (!mr.ok) return mr;
  const { description, source_branch: branch, sha } = mr.data;
  return success({ body: description ?? "", branch: branch ?? "", head: sha ?? null });
}
