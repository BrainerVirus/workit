// `workit pr ready|edit|threads|reply` (audit M13): the PR lifecycle steps
// `pr status` prescribes, so an agent never reaches for gh/glab directly.
//
// Every write needs the `pr` grant and an open PR/MR. `edit --base` retargets
// only to the branch's default target or to a branch the workspace policy does
// not protect, so a feature PR is never pointed at a production branch by an
// edit. `reply` and `resolve` act only on a thread `pr status` lists as
// unresolved on that PR, so a stray id never lands on another PR. `ready` and
// `edit` on a PR another author opened need `--others-pr --reason`, as
// `pr merge` does (#882).
import { requireGrant } from "../autonomy";
import { isProtectedTarget } from "../core/branch";
import { recordedBaseKey, workspaceReleaseTracks } from "../core/release-tracks";
import { configFilePath } from "../core/config";
import { vcsConfig } from "../core/vcs-config";
import { listStacks } from "../stack";
import { baseTarget, checkNames, forgeLogin } from "./pr-ops";
import { selectPr } from "./report";
import type { ResolvedForge } from "./resolve";
import {
  failure,
  success,
  type ForgeErrorCode,
  type ForgeResult,
  type ForgeThread,
  type PrEdit,
  type PrMeta,
} from "./types";
import { askGit } from "../git/run";

const label = (resolved: ResolvedForge, number: number): string =>
  `${resolved.forge.kind === "github" ? "PR #" : "MR !"}${number}`;

/** A forge `connect` checked the login of, so it need not be asked again. */
type CheckedForge = ResolvedForge & { identity?: { login: string | null } };

/** `--others-pr --reason`: change a PR someone else authored, for the recorded reason. */
export type OthersPr = { reason: string } | null;

/**
 * Another author's PR is refused unless `othersPr` names why (#882), as
 * `pr merge` refuses it; a login or author that cannot be read refuses too.
 */
function othersPrGate(
  resolved: CheckedForge,
  meta: PrMeta,
  verb: "ready" | "edit" | "close",
  pr: number | null,
  othersPr: OthersPr,
): ForgeResult<void> {
  if (othersPr && !othersPr.reason.trim())
    return failure(
      "invalid_input",
      "--others-pr needs --reason <why the user asked you to change a PR someone else authored>",
    );
  if (othersPr) return success(undefined);
  const prFlag = pr ? ` --pr ${meta.number}` : "";
  const name = label(resolved, meta.number);
  const login = resolved.identity?.login ?? forgeLogin(resolved);
  const { author } = meta;
  if (!login || !author)
    return failure(
      "blocked",
      `identity_unknown: ${login ? "the forge did not name the PR author" : "the forge login could not be read"}, so ${name} cannot be shown to be yours`,
      `fix: gh auth status / gh auth login (or glab auth login), then retry workit pr ${verb}${prFlag}`,
    );
  if (author.toLowerCase() === login.toLowerCase()) return success(undefined);
  return failure(
    "blocked",
    `others_pr: ${name} is by ${author}, not ${login} (the forge login); workit never changes another author's PR on its own`,
    `only if the user asks you to: workit pr ${verb}${prFlag} --others-pr --reason "<why>"`,
  );
}

/** The grant, the PR number and its metadata; refuses a closed or merged PR. */
function openPr(cwd: string, resolved: ResolvedForge, pr: number | null): ForgeResult<PrMeta> {
  const grant = requireGrant(cwd, "pr", { target: baseTarget(resolved) });
  if (!grant.allowed) return failure("blocked", grant.error, grant.unblock);
  const number = selectPr(cwd, resolved, { pr });
  if (!number.ok) return number;
  const meta = resolved.forge.prMeta(number.data);
  if (!meta.ok) return meta;
  if (meta.data.state !== "open")
    return failure(
      "blocked",
      `${meta.data.state}: ${label(resolved, meta.data.number)} is ${meta.data.state}`,
      `workit pr status --pr ${meta.data.number}`,
    );
  return meta;
}

export type ReadyOutcome = { number: number; url: string; draft: boolean; changed: boolean };

/** Mark a draft ready for review, or (`undo`) convert it back to a draft; verified after. */
export function readyPullRequest(
  cwd: string,
  resolved: ResolvedForge,
  input: { pr: number | null; undo: boolean; othersPr?: OthersPr },
): ForgeResult<ReadyOutcome> {
  const meta = openPr(cwd, resolved, input.pr);
  if (!meta.ok) return meta;
  const mine = othersPrGate(resolved, meta.data, "ready", input.pr, input.othersPr ?? null);
  if (!mine.ok) return mine;
  const { number, url } = meta.data;
  const want = input.undo;
  if (meta.data.draft === want) return success({ number, url, draft: want, changed: false });
  const set = resolved.forge.setDraft(number, want);
  if (!set.ok) return set;
  const after = resolved.forge.prMeta(number);
  if (!after.ok) return after;
  if (after.data.draft !== want)
    return failure(
      "failed",
      `ready_unverified: the forge accepted the change but ${label(resolved, number)} still reads ${after.data.draft ? "draft" : "ready"}`,
      `workit pr status --pr ${number}`,
    );
  return success({ number, url, draft: want, changed: true });
}

export type EditOutcome = {
  number: number;
  url: string;
  title: string;
  base: string;
  /** What was sent, by field (title, body, base, labels, reviewers); empty when `rewrite` changed nothing. */
  changed: string[];
};

const git = (cwd: string, args: string[]): string | null => {
  const run = askGit(cwd, args);
  return run.ok ? run.stdout.trim() || null : null;
};

/**
 * Where `pr edit --base` may point the PR: the head branch's default target
 * (from the release track that owns the PR's current base, else the head's
 * own track; an undetermined line refuses), or the head's stack parent —
 * its recorded `workitBase` or its parent entry in a stack. A protected
 * branch other than the default target never qualifies.
 */
function checkBase(cwd: string, meta: PrMeta, base: string): ForgeResult<void> {
  const head = meta.headBranch;
  if (!base || /\s/u.test(base) || base.startsWith("refs/") || base.startsWith("-"))
    return failure("invalid_input", `--base must be a plain branch name, not "${base}"`);
  if (base === head) return failure("invalid_input", `${head} cannot be its own base`);
  const read = workspaceReleaseTracks(cwd);
  if (read.error) return failure("blocked", read.error, "fix the workspace's releaseTracks");
  const owners = read.tracks.filter((track) =>
    [
      track.integrationBranch,
      track.productionBranch,
      track.baseBranch,
      track.pullRequestTarget,
    ].includes(meta.base),
  );
  const config = vcsConfig("resolve", cwd, {
    branch: head,
    ...(owners.length === 1 ? { track: owners[0].name } : {}),
  });
  if (config.ok === false)
    return failure("blocked", String(config.error), `fix ${configFilePath("vcs.json")}`);
  const blocking = config.releaseTrack?.blocking;
  if (blocking)
    return failure(
      "blocked",
      String(blocking),
      "retarget it on the forge yourself, or fix WORKIT_RELEASE_TRACK",
    );
  const target = String(config.defaultTargetBranch ?? "") || null;
  if (base === target) return success(undefined);
  const instead = target
    ? `workit pr edit --pr ${meta.number} --base ${target}  # or retarget it on the forge yourself`
    : "retarget it on the forge yourself";
  if (isProtectedTarget(cwd, base))
    return failure(
      "blocked",
      `protected_base: ${base} is protected by the workspace branch policy and is not ${head}'s default target${target ? ` (${target})` : ""}; workit never retargets a PR onto it`,
      instead,
    );
  const stacks = listStacks(cwd);
  // Only the branch directly below the head: a descendant or sibling would
  // make a cycle or cross stacks.
  const parents = new Set<string>(
    stacks.ok
      ? stacks.data.flatMap((stack) =>
          stack.branches.filter((entry) => entry.branch === head).map((entry) => entry.parent),
        )
      : [],
  );
  const recorded = git(cwd, ["config", "--get", recordedBaseKey(head)]);
  if (base === recorded || parents.has(base)) return success(undefined);
  return failure(
    "blocked",
    `not_stack_parent: ${base} is neither ${head}'s default target${target ? ` (${target})` : ""} nor its stack parent; workit retargets only to those`,
    instead,
  );
}

/**
 * Change an open PR. `rewrite` makes the new body from the one the forge holds:
 * it gets the PR as read right before the write, with no other call between,
 * so what a person typed there meanwhile is kept.
 */
export function editPullRequest(
  cwd: string,
  resolved: CheckedForge,
  input: {
    pr: number | null;
    edit: PrEdit;
    othersPr?: OthersPr;
    rewrite?: (now: PrMeta) => ForgeResult<string>;
  },
): ForgeResult<EditOutcome> {
  const edit = { ...input.edit };
  const changed = [
    ...(edit.title !== undefined ? ["title"] : []),
    ...(edit.body !== undefined ? ["body"] : []),
    ...(edit.base !== undefined ? ["base"] : []),
    ...(edit.addLabels.length || edit.removeLabels.length ? ["labels"] : []),
    ...(edit.addReviewers.length ? ["reviewers"] : []),
  ];
  if (!changed.length && !input.rewrite) return failure("invalid_input", "nothing to edit");
  if (edit.title !== undefined && !edit.title.trim())
    return failure("invalid_input", "--title must not be empty");
  const bad = checkNames(
    resolved.forge.kind,
    resolved.forge.repo,
    [...edit.addLabels, ...edit.removeLabels],
    edit.addReviewers,
  );
  if (bad) return failure("invalid_input", bad);

  const meta = openPr(cwd, resolved, input.pr);
  if (!meta.ok) return meta;
  const mine = othersPrGate(resolved, meta.data, "edit", input.pr, input.othersPr ?? null);
  if (!mine.ok) return mine;
  const { number } = meta.data;
  if (edit.base !== undefined) {
    const allowed = checkBase(cwd, meta.data, edit.base);
    if (!allowed.ok) return allowed;
  }
  if (input.rewrite) {
    const body = input.rewrite(meta.data);
    if (!body.ok) return body;
    if (body.data !== meta.data.body) {
      edit.body = body.data;
      changed.push("body");
    }
  }
  if (changed.length) {
    const done = resolved.forge.editPr(number, edit);
    if (!done.ok) return done;
  }
  // The answer names no body, so an edit of nothing else has nothing to read again.
  const after = changed.some((field) => field !== "body") ? resolved.forge.prMeta(number) : meta;
  if (!after.ok) return after;
  if (edit.base !== undefined && after.data.base !== edit.base)
    return failure(
      "failed",
      `edit_unverified: ${label(resolved, number)} still targets ${after.data.base}, not ${edit.base}`,
      `workit pr status --pr ${number}`,
    );
  return success({
    number,
    url: after.data.url,
    title: after.data.title,
    base: after.data.base,
    changed,
  });
}

export type CloseOutcome = {
  number: number;
  url: string;
  title: string;
  state: "closed";
  changed: boolean;
  commented: boolean;
};

/** Close an open PR/MR (optionally posting a comment first), verified afterwards. */
export function closePullRequest(
  cwd: string,
  resolved: ResolvedForge,
  input: { pr: number | null; comment?: string; othersPr?: OthersPr },
): ForgeResult<CloseOutcome> {
  if (input.comment !== undefined && !input.comment.trim())
    return failure("invalid_input", "--comment must not be empty");
  const grant = requireGrant(cwd, "pr", { target: baseTarget(resolved) });
  if (!grant.allowed) return failure("blocked", grant.error, grant.unblock);
  const number = selectPr(cwd, resolved, { pr: input.pr });
  if (!number.ok) return number;
  const meta = resolved.forge.prMeta(number.data);
  if (!meta.ok) return meta;
  if (meta.data.state === "merged")
    return failure(
      "blocked",
      `merged: ${label(resolved, meta.data.number)} is already merged`,
      `workit pr status --pr ${meta.data.number}`,
    );
  const mine = othersPrGate(resolved, meta.data, "close", input.pr, input.othersPr ?? null);
  if (!mine.ok) return mine;
  if (meta.data.state === "closed")
    return success({
      number: meta.data.number,
      url: meta.data.url,
      title: meta.data.title,
      state: "closed",
      changed: false,
      commented: false,
    });
  const commented = input.comment !== undefined;
  if (input.comment !== undefined) {
    const posted = resolved.forge.commentPr(meta.data.number, input.comment);
    if (!posted.ok) return posted;
  }
  const stillOpen = (code: ForgeErrorCode, error: string): ForgeResult<CloseOutcome> =>
    commented
      ? failure(
          code,
          `${error}; the comment was already posted and ${label(resolved, meta.data.number)} is still open`,
          `workit pr close --pr ${meta.data.number}  # no --comment: it is already posted; or workit pr status --pr ${meta.data.number}`,
        )
      : failure(code, error, `workit pr status --pr ${meta.data.number}`);
  const closed = resolved.forge.closePr(meta.data.number);
  if (!closed.ok) return commented ? stillOpen(closed.code, closed.error) : closed;
  const after = resolved.forge.prMeta(meta.data.number);
  if (!after.ok) return after;
  if (after.data.state !== "closed")
    return stillOpen(
      "failed",
      `close_unverified: the forge accepted the close but ${label(resolved, meta.data.number)} still reads ${after.data.state}`,
    );
  return success({
    number: after.data.number,
    url: after.data.url,
    title: after.data.title,
    state: "closed",
    changed: true,
    commented,
  });
}

export type ThreadsOutcome = {
  number: number;
  url: string;
  threads: ForgeThread[];
  truncated: boolean;
};

/** The PR's unresolved review threads (the ones `pr status` counts). Read-only. */
export function listThreads(
  cwd: string,
  resolved: ResolvedForge,
  input: { pr: number | null },
): ForgeResult<ThreadsOutcome> {
  const number = selectPr(cwd, resolved, { pr: input.pr });
  if (!number.ok) return number;
  const status = resolved.forge.prStatus(number.data);
  if (!status.ok) return status;
  return success({
    number: status.data.number,
    url: status.data.url,
    threads: status.data.threads,
    truncated: status.data.truncated,
  });
}

export type ReplyOutcome = {
  number: number;
  thread: string;
  replied: boolean;
  replyUrl: string | null;
  resolved: boolean;
};

/** Reply to and/or resolve one unresolved thread of the PR. */
export function replyToThread(
  cwd: string,
  resolved: ResolvedForge,
  input: { pr: number | null; thread: string; body: string | null; resolve: boolean },
): ForgeResult<ReplyOutcome> {
  if (input.body === null && !input.resolve)
    return failure("invalid_input", "pass --body-file <f> and/or --resolve");
  if (input.body !== null && !input.body.trim())
    return failure("invalid_input", "the reply body is empty");
  const meta = openPr(cwd, resolved, input.pr);
  if (!meta.ok) return meta;
  const { number } = meta.data;
  const status = resolved.forge.prStatus(number);
  if (!status.ok) return status;
  const listed = status.data.threads.some((thread) => thread.id === input.thread);
  // A list cut at the page cap may miss the thread: ask for it directly.
  const open =
    listed ||
    (status.data.truncated &&
      (() => {
        const state = resolved.forge.threadState(number, input.thread);
        return state.ok && state.data === "open";
      })());
  if (!open)
    return failure(
      "not_found",
      `thread ${input.thread} is not an unresolved thread of ${label(resolved, number)}`,
      `workit pr threads --pr ${number}`,
    );
  let replyUrl: string | null = null;
  if (input.body !== null) {
    const replied = resolved.forge.replyThread(number, input.thread, input.body);
    if (!replied.ok) return replied;
    replyUrl = replied.data.url;
  }
  if (input.resolve) {
    const done = resolved.forge.resolveThread(number, input.thread);
    if (!done.ok)
      return input.body === null
        ? done
        : failure(done.code, `replied, but not resolved: ${done.error}`, done.unblock);
  }
  return success({
    number,
    thread: input.thread,
    replied: input.body !== null,
    replyUrl,
    resolved: input.resolve,
  });
}
