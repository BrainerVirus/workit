// Link open findings to merged PRs and guard finding-fix checks against stale
// trees (#1428). Core logic shared by `workit finding resolve` (task-engine.ts)
// and `workit pr merge` (verbs/pr.ts).
import { currentBranch, pushRemoteName, remoteNames, resolveRef } from "../git/rev";
import { askGit, unlessStopped } from "../git/run";
import { str, type StoredRow } from "../ledger";
import { mergedPrHistory, verdictRowsByIds } from "../ledger-queries";
import { isProtectedTarget } from "./branch";
import type { Entry, Finding, MergedPrProof } from "./task-contract";
import { TaskStore } from "./task-store";

const short = (sha: string | null): string => (sha ? sha.slice(0, 12) : "(unknown)");

const PR_SHORTHAND = /(?:^|[^\w/])(?:(?:PR|MR)\s*)?[#!]([1-9]\d*)\b/giu;
const PR_URL = /\/(?:pull|merge_requests)\/([1-9]\d*)(?:[/?#]|$)/giu;

/** Unique positive PR/MR numbers named in `text` (`#42`, `PR #42`, `MR !42`, `/pull/42`, `/merge_requests/42`). */
export function extractPrNumbers(text: string): number[] {
  const found = new Set<number>();
  for (const pattern of [PR_SHORTHAND, PR_URL]) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const num = Number(match[1]);
      if (Number.isSafeInteger(num) && num > 0) found.add(num);
    }
  }
  return [...found].toSorted((a, b) => a - b);
}

/** Unique PR/MR numbers named by a finding's claim, consequence, or external refs. */
export function findingNamedPrs(finding: Entry<Finding>): number[] {
  const found = new Set<number>();
  for (const num of extractPrNumbers(finding.data.claim)) found.add(num);
  for (const num of extractPrNumbers(finding.data.consequence)) found.add(num);
  for (const ref of finding.data.refs)
    if (ref.kind === "external") for (const num of extractPrNumbers(ref.url)) found.add(num);
  return [...found].toSorted((a, b) => a - b);
}

/** Whether `text` mentions `findingId` (full UUID or its 8-char prefix, never a different UUID sharing the prefix). */
const mentionsId = (text: string, findingId: string): boolean => {
  const full = findingId.toLowerCase();
  const prefix = full.slice(0, 8);
  const pattern = new RegExp(`(?:^|[^0-9a-f])(${prefix}(?:-[0-9a-f-]+)?)(?=$|[^0-9a-f])`, "giu");
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const token = match[1].toLowerCase();
    if (token === prefix || full.startsWith(token)) return true;
  }
  return false;
};

/** Whether a verdict ledger row names `findingId` in its summary (`how`) or `evidenceRefs`. */
export function verdictMentionsFinding(verdict: StoredRow, findingId: string): boolean {
  const how = str(verdict.how);
  if (how && mentionsId(how, findingId)) return true;
  if (Array.isArray(verdict.evidenceRefs))
    for (const ref of verdict.evidenceRefs)
      if (typeof ref === "string" && mentionsId(ref, findingId)) return true;
  return false;
}

type MergedPrFact = {
  pr: number;
  rowId: string;
  /** True when `rowId` came from a `pr.merged` row (preferred over `pr.status` / `delivery.verified`). */
  fromMergedRow: boolean;
  /** Earliest CLI-observed merge timestamp for this PR. */
  at: string;
  base: string | null;
  mergeSha: string | null;
  verdictId: string | null;
};

/**
 * CLI-observed merged PR facts coalesced per PR, oldest first by earliest
 * observed merge timestamp: a later `pr.status` or `delivery.verified` row
 * enriches missing fields without advancing `at` or overwriting `pr.merged`'s
 * `rowId` or `mergeSha`.
 */
function mergedPrFacts(cwd: string): MergedPrFact[] {
  const rows = mergedPrHistory(cwd);
  if (!rows.length) return [];
  const byPr = new Map<number, MergedPrFact>();
  for (const row of rows) {
    if (row.pr === undefined) continue;
    const isMerged = row.type === "pr.merged";
    const sha = str(row.mergeSha);
    const verdictId = str(row.verdictId);
    const existing = byPr.get(row.pr);
    if (!existing) {
      byPr.set(row.pr, {
        pr: row.pr,
        rowId: row.id,
        fromMergedRow: isMerged,
        at: row.at,
        base: row.base,
        mergeSha: sha,
        verdictId,
      });
      continue;
    }
    if (row.at < existing.at) existing.at = row.at;
    if (isMerged && !existing.fromMergedRow) {
      existing.rowId = row.id;
      existing.fromMergedRow = true;
    }
    if (sha && (!existing.mergeSha || isMerged)) existing.mergeSha = sha;
    if (row.base && (!existing.base || isMerged)) existing.base = row.base;
    if (verdictId && (!existing.verdictId || isMerged)) existing.verdictId = verdictId;
  }
  return [...byPr.values()].toSorted((a, b) => a.at.localeCompare(b.at));
}

/**
 * CLI-observed merged PR proof that can close `finding` as `fixed`: a PR merged
 * at or after `finding.recordedAt` that either `finding` names or whose verdict
 * lists `finding` as gone. Null when none matches.
 */
export function mergedPrProofForFinding(
  cwd: string,
  finding: Entry<Finding>,
  options: { pr?: number } = {},
): MergedPrProof | null {
  const merges = mergedPrFacts(cwd).filter(
    (fact) => fact.at >= finding.recordedAt && (options.pr === undefined || fact.pr === options.pr),
  );
  if (!merges.length) return null;
  const named = new Set(findingNamedPrs(finding));
  const verdictIds = new Set(merges.flatMap((fact) => (fact.verdictId ? [fact.verdictId] : [])));
  const verdicts = verdictIds.size
    ? verdictRowsByIds(cwd, verdictIds)
    : new Map<string, StoredRow>();
  for (const fact of merges.toReversed()) {
    const byRef = named.has(fact.pr);
    const verdict = fact.verdictId ? verdicts.get(fact.verdictId) : undefined;
    const byVerdict = verdict !== undefined && verdictMentionsFinding(verdict, finding.id);
    if (byRef || byVerdict) return { pr: fact.pr, mergeSha: fact.mergeSha, rowId: fact.rowId };
  }
  return null;
}

const isAncestor = (cwd: string, ancestor: string, descendant: string): boolean => {
  try {
    return askGit(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]).ok;
  } catch (error) {
    unlessStopped(error);
    return false;
  }
};

/** Tracking remote/branch and resolved tip for `branch`: `@{upstream}` first, else `origin` / push remote. */
function trackingTipFor(cwd: string, branch: string): { target: string; tip: string } | null {
  const remotes = remoteNames(cwd);
  try {
    const upstream = askGit(cwd, [
      "rev-parse",
      "--abbrev-ref",
      "--symbolic-full-name",
      "@{upstream}",
    ]);
    const name = upstream.ok ? upstream.stdout.trim() : "";
    if (name) {
      const remote = remotes
        .filter((entry) => name.startsWith(`${entry}/`) && name.length > entry.length + 1)
        .toSorted((a, b) => b.length - a.length)[0];
      if (remote) {
        const remoteBranch = name.slice(remote.length + 1);
        const tip = resolveRef(cwd, `refs/remotes/${remote}/${remoteBranch}`);
        if (tip) return { target: `${remote}/${remoteBranch}`, tip };
      }
    }
  } catch (error) {
    unlessStopped(error);
  }
  const remote = remotes.includes("origin") ? "origin" : pushRemoteName(cwd, branch);
  const tip = remote ? resolveRef(cwd, `refs/remotes/${remote}/${branch}`) : null;
  return remote && tip ? { target: `${remote}/${branch}`, tip } : null;
}

/**
 * Why a check run at `checkHead` is on an older tree than the merge that mended
 * `finding` (or older than the remote protected branch / current HEAD), or null
 * when the check is fresh.
 */
export function staleCheckReason(
  cwd: string,
  finding: Entry<Finding>,
  checkHead: string | null,
  reasonText: string,
): string | null {
  const branch = currentBranch(cwd);
  const currentHead = resolveRef(cwd, "HEAD");
  if (!branch && !currentHead) return null;
  const namedInReason = new Set(extractPrNumbers(reasonText));
  const merges = mergedPrFacts(cwd).filter(
    (fact) =>
      fact.at >= finding.recordedAt &&
      fact.mergeSha !== null &&
      (namedInReason.has(fact.pr) || (branch !== null && fact.base === branch)),
  );
  for (const fact of merges.toReversed()) {
    if (!fact.mergeSha) continue;
    if (!checkHead || !isAncestor(cwd, fact.mergeSha, checkHead))
      return `check ran on an older tree (${short(checkHead)}) that does not include merged PR #${fact.pr} (${short(fact.mergeSha)}): run \`workit git sync\`, then \`workit check <name>\`, and resolve it again`;
  }
  if (branch && isProtectedTarget(cwd, branch)) {
    const tracked = trackingTipFor(cwd, branch);
    if (
      tracked &&
      checkHead &&
      checkHead !== tracked.tip &&
      isAncestor(cwd, checkHead, tracked.tip)
    )
      return `check ran on an older tree (${short(checkHead)}) behind ${tracked.target} (${short(tracked.tip)}): run \`workit git sync\`, then \`workit check <name>\`, and resolve it again`;
  }
  if (
    checkHead &&
    currentHead &&
    checkHead !== currentHead &&
    isAncestor(cwd, checkHead, currentHead)
  )
    return `check ran on an older commit (${short(checkHead)}) than HEAD (${short(currentHead)}): run \`workit check <name>\`, then resolve it again`;
  return null;
}

export type ClosableFinding = {
  id: string;
  taskId: string;
  branch: string | null;
  claim: string;
  matchedBy: "pr_ref" | "verdict";
  command: string;
};

/**
 * Open findings across this repository's tasks that name the merged PR or whose
 * merge verdict lists them as gone, each with the command to close it.
 */
export function closableFindingsForMergedPr(
  cwd: string,
  input: { pr: number; verdictId: string | null },
): ClosableFinding[] {
  const store = new TaskStore(cwd);
  const index = store.listTaskIndex();
  const tasks = store.listTasks();
  if (!index.ok || !tasks.ok) return [];
  const keys = new Map(index.data.map((entry) => [entry.id, entry.key]));
  const verdict = input.verdictId
    ? verdictRowsByIds(cwd, new Set([input.verdictId])).get(input.verdictId)
    : undefined;
  const out: ClosableFinding[] = [];
  for (const task of tasks.data) {
    if (task.status === "closed") continue;
    const branch = keys.get(task.id) ?? null;
    for (const finding of task.findings) {
      if (finding.data.disposition !== "open") continue;
      const byRef = findingNamedPrs(finding).includes(input.pr);
      const byVerdict =
        !byRef && verdict !== undefined && verdictMentionsFinding(verdict, finding.id);
      if (!byRef && !byVerdict) continue;
      const payload = JSON.stringify({
        findingId: finding.id.slice(0, 8),
        disposition: "fixed",
        reason: `merged in #${input.pr}`,
      });
      out.push({
        id: finding.id,
        taskId: task.id,
        branch,
        claim: finding.data.claim,
        matchedBy: byRef ? "pr_ref" : "verdict",
        command: `workit finding resolve --payload '${payload}'`,
      });
    }
  }
  return out;
}
