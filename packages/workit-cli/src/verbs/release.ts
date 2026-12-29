// `workit release start|finish|publish` (#290): a git-flow release or hotfix
// without the git-flow binary. The rules live in core git/release.ts; the
// push reuses `workit git push --release` and `workit pr create` in process,
// so their grant, identity and verification checks apply unchanged.
//
//   workit release start <version> [--hotfix] [--track <t>]
//   workit release finish [<version>] [--track <t>] [--dry-run]
//   workit release publish [<version>] | --draft <tag> [--latest] [--wait]
//   workit release notes draft|show|approve <version>|<pkg-tag> [--package <name>] [--track <t>]
//   workit release package <name> <version> [--at <ref>] [--latest] [--dry-run]
//   workit release tag <vX.Y.Z> [--at <ref>] [--wait] [--dry-run]
//   workit release retag <tag> <sha>|--head  (the user only, at a terminal)
//   workit release notes edit <tag> --from-changelog
//
// Release notes (workspace or release track `releaseNotes`, default auto):
// finish publishes the draft (`.git/workit/release-notes/<v>.md`), else the
// notes built from the changelog section; `off` skips the forge release;
// `review` refuses before any merge until the user approves the current
// draft: on the host's prompt on the approve call itself (Claude Code:
// its ticket binds the yes to the text shown, #864), else at their own
// terminal (approve refuses an agent shell without a ticket, and no TTY).
//
// Release packages (#860, workspace `releasePackages`): `release package`
// tags `<namespace><version>` on the workspace's release commit, pushes it
// through `workit git push --release` and publishes its forge release from the
// package's changelog, not Latest unless --latest.
import {
  personLine,
  shellQuote,
  workitAt,
  workitWords,
} from "@workit-dev/core/src/core/person-command";
import { progressFor } from "../progress";
import { checkDocsSurface } from "@workit-dev/core/src/core/docs-gate";
import { languageName } from "@workit-dev/core/src/core/release-notes";
import { workspaceChangelog } from "@workit-dev/core/src/core/workspaces";
import { requireGrant } from "@workit-dev/core/src/autonomy";
import { pushTarget } from "@workit-dev/core/src/core/remotes";
import { verifyReleased } from "@workit-dev/core/src/forge/verify";
import { deleteRemoteBranch, executePush, pushPreflight } from "@workit-dev/core/src/git/ops";
import {
  finishLocally,
  planReleaseFinish,
  planReleasePackage,
  missingSectionNote,
  readReleaseNotesDraft,
  recordPackageStep,
  recordReleaseNotesApproval,
  recordReleased,
  recordReleaseStep,
  recordStep,
  releaseNotesContext,
  releaseNotesDecision,
  latestReleaseNotesApproval,
  writeReleaseNotesDraft,
  releaseStart,
  releaseToPublish,
  switchToRelease,
  tagReleasePackage,
  untagReleasePackage,
  type FinishPlan,
  type ReleaseNotesDraft,
} from "@workit-dev/core/src/git/release";
import { inlineAskSession } from "@workit-dev/core/src/approvals/ask-session";
import { UNSAFE_TEXT } from "@workit-dev/core/src/approvals/inline";
import {
  releaseNotesAsk,
  releaseNotesCheckout,
} from "@workit-dev/core/src/approvals/release-notes-ask";
import { draftLines, showDraft } from "@workit-dev/core/src/core/youtrack-tools";
import {
  consumeInlineAsk,
  INLINE_TICKET_ENV,
  INLINE_UNASKED_ENV,
} from "@workit-dev/core/src/approvals/store";
import { parseRemoteUrl, pushUrl } from "@workit-dev/core/src/git/rev";
import { actorFromEnv, appendObserved } from "@workit-dev/core/src/ledger";
import { emit, fail, ok, type Envelope, type Io } from "../output";
import { askLine, askOrCancel, cancelled } from "../prompt";
import { agentMarker, type GrantDeps } from "./grant";
import {
  announce,
  BACKGROUND_HINT,
  connect,
  forgeDeps,
  forgeFail,
  parseDuration,
  parseFlags,
  pushIdentity,
  usage,
} from "./forge-common";
import { releaseRetag, RETAG_USAGE } from "./release-retag";
import { notesEdit, publishDraft, releaseTag } from "./release-tag";

const START_USAGE = "workit release start <version> [--hotfix] [--track <t>] [--json]";
const FINISH_USAGE = "workit release finish [<version>] [--track <t>] [--dry-run] [--json]";
const PUBLISH_USAGE =
  "workit release publish [<version>] [--json] | --draft <tag> [--latest] [--wait [--timeout 30m] [--interval 30s]] [--json]";
const NOTES_USAGE =
  "workit release notes draft <version> [--reset] | notes show <version> | notes approve <version>  [--package <name>] [--track <t>] | notes edit <tag> --from-changelog [--json]";
const PACKAGE_USAGE =
  "workit release package <name> <version> [--at <ref>] [--latest] [--dry-run] [--json]";
const USAGE =
  "workit release start|finish|publish|notes|package|tag|retag ... (workit help release)";

const defaultDeps: GrantDeps = {
  interactive: () => process.stdin.isTTY === true && process.stdout.isTTY === true,
  ask: (question) => askLine(question),
};

const short = (sha: string | null): string => (sha ? sha.slice(0, 12) : "(none)");

/** Run another verb in process and read its JSON envelope. */
async function subVerb(
  load: () => Promise<{ run: (argv: string[], io: Io) => Promise<number> }>,
  argv: string[],
  io: Io,
): Promise<Envelope> {
  let out = "";
  let err = "";
  const verb = await load();
  await verb.run(argv, {
    ...io,
    json: true,
    stdout: (text) => void (out += text),
    stderr: (text) => void (err += text),
  });
  try {
    return JSON.parse(out) as Envelope;
  } catch {
    return fail("failed", (out + err).trim() || `${argv.join(" ")} printed nothing`);
  }
}

const blocked = (io: Io, grant: { error: string; unblock: string; reason: string }) =>
  emit(
    io,
    fail("blocked", grant.error, {
      unblock: grant.unblock,
      data: { reason: grant.reason },
    }),
  );

async function start(argv: string[], io: Io): Promise<number> {
  const flags = parseFlags(argv, { hotfix: "boolean", track: "value" });
  if (typeof flags === "string") return usage(io, flags, START_USAGE);
  if (flags.positionals.length !== 1)
    return usage(
      io,
      flags.positionals.length ? "pass one version" : "missing <version>",
      START_USAGE,
    );
  const result = releaseStart(io.cwd, {
    version: flags.positionals[0],
    hotfix: flags.booleans.has("hotfix"),
    track: flags.values.track ?? null,
    actor: actorFromEnv(io.env),
  });
  if (!result.ok) return forgeFail(io, result);
  // The release branch is local by design until finish (or `release publish`)
  // pushes it, so the Stop hook must not ask to push it (#773 C12). A push
  // that moves the branch ends the hold, as for `workit git hold`.
  appendObserved(io.cwd, {
    type: "branch.hold",
    actor: actorFromEnv(io.env),
    branch: result.data.branch,
    head: result.data.baseSha,
    why: "the release branch stays local until `workit release finish`",
  });
  recordStep(io.cwd, actorFromEnv(io.env), "branch", "done", { branch: result.data.branch });
  return emit(io, ok(result.data), (data) => [
    `started ${data.branch} from ${data.base} (${short(data.baseSha)}), local only (held: the Stop hook does not ask to push it); it will be tagged ${data.tag}`,
    `next: commit the version bump, changelog and docs on ${data.branch} (workit git commit), then: workit release finish`,
    ...data.notes.map((note) => `note: ${note}`),
  ]);
}

const isLocalRemote = (cwd: string, remote: string | null): boolean => {
  const url = remote ? pushUrl(cwd, remote) : null;
  return !url || parseRemoteUrl(url)?.protocol === "file";
};

/** What a finish will do, step by step, from the plan's state. */
const stepsOf = (plan: FinishPlan, forgeStep: string) => [
  ...plan.moved.map((name) => ({
    step: `merge ${plan.remote}/${name} into ${name} (it moved on the remote)`,
    done: false,
  })),
  {
    step: `merge ${plan.branch} into ${plan.production} (--no-ff)`,
    done: plan.state.merged,
  },
  { step: `tag ${plan.tag} (annotated)`, done: plan.state.tagged },
  ...plan.mergeBack.map((name) => ({
    step: `merge ${plan.tag} into ${name} (--no-ff)`,
    done: plan.state.mergedBack[name] === true,
  })),
  { step: `delete local ${plan.branch}`, done: plan.state.branchDeleted },
  {
    step: `push ${[...plan.pushBranches, plan.tag].join(", ")} (atomic, fast-forward only)`,
    done: false,
  },
  { step: forgeStep, done: false },
  { step: `verify ${plan.tag} on the remote`, done: false },
];

/** Outside git-flow the trunk moves only through review: push the branch and open the release PR. */
async function releasePr(io: Io, plan: FinishPlan, dryRun: boolean): Promise<number> {
  const title = `chore(release): ${plan.version}`;
  // The PR body is the release notes (off: the changelog section, as before);
  // under review the PR opens only on the approved draft.
  const decision = releaseNotesDecision(io.cwd, plan);
  const steps = [`push ${plan.branch}`, `open a PR ${plan.branch} -> ${plan.production}: ${title}`];
  if ("blocked" in decision)
    return emit(
      io,
      fail("blocked", `${decision.blocked}; nothing was pushed and no PR opened`, {
        unblock: decision.unblock,
        data: { ...plan, steps, reason: "release_notes_unapproved", step: "release-notes" },
      }),
    );
  const body = decision.publish ? decision.body : (plan.changelog ?? `Release ${plan.version}`);
  if (dryRun)
    return emit(io, ok({ ...plan, steps }), () => [
      `would push ${plan.branch} and open a release PR into ${plan.production} (not git-flow: the trunk moves only through review)`,
    ]);
  const switched = switchToRelease(io.cwd, plan);
  if (!switched.ok) return forgeFail(io, switched);
  const pushed = await progressFor(io).run(
    `Pushing ${plan.branch}`,
    () => subVerb(() => import("./git"), ["push", "--set-upstream"], io),
    (r) => (r.ok ? "done" : "failed"),
  );
  if (!pushed.ok) return emit(io, pushed);
  const pr = await progressFor(io).run(
    "Opening the release PR",
    () =>
      subVerb(
        // The release PR's body is generated: runReleasePr skips the PR template check.
        () => import("./pr").then((verb) => ({ run: verb.runReleasePr })),
        ["create", "--base", plan.production, "--title", title, `--body=${body}`],
        io,
      ),
    (r) => (r.ok ? "done" : "failed"),
  );
  if (!pr.ok) return emit(io, pr);
  recordReleaseStep(io.cwd, actorFromEnv(io.env), plan, {
    type: "release.pr_opened",
    branch: plan.branch,
    pr: (pr.data as { number?: number }).number ?? null,
  });
  return emit(io, ok({ ...plan, pr: pr.data }), () => [
    `opened the release PR ${String((pr.data as { url?: string }).url ?? "")} into ${plan.production}`,
    `next: once it merges, tag the merged commit ${plan.tag} and: workit git push --release ${plan.tag}  # ${
      decision.publish
        ? "it also publishes the forge release with these release notes"
        : "releaseNotes is off: no forge release"
    }`,
  ]);
}

async function finish(argv: string[], io: Io): Promise<number> {
  const flags = parseFlags(argv, { track: "value", "dry-run": "boolean" });
  if (typeof flags === "string") return usage(io, flags, FINISH_USAGE);
  if (flags.positionals.length > 1)
    return usage(io, `unexpected argument ${flags.positionals[1]}`, FINISH_USAGE);
  const dryRun = flags.booleans.has("dry-run");
  const planned = planReleaseFinish(io.cwd, {
    version: flags.positionals[0] ?? null,
    track: flags.values.track ?? null,
  });
  if (!planned.ok) return forgeFail(io, planned);
  const plan = planned.data;
  if (!plan.gitflow) {
    const next = plan.track
      ? `tag the merged commit ${plan.tag}, then: ${workitAt(io.cwd, "git push", ["--release", plan.tag])}`
      : workitAt(io.cwd, "release tag", [plan.tag]);
    if (!dryRun && plan.state.branchDeleted)
      return emit(
        io,
        fail("not_found", `${plan.branch} is gone; nothing to open a PR from`, { unblock: next }),
      );
    if (!dryRun && plan.state.merged)
      return emit(
        io,
        fail(
          "blocked",
          `release_merged: ${plan.production} already has every commit of ${plan.branch} (its PR merged, or it has none of its own); nothing to open a PR from`,
          { unblock: next },
        ),
      );
    return releasePr(io, plan, dryRun);
  }
  const actor = actorFromEnv(io.env);
  const local = isLocalRemote(io.cwd, plan.remote);
  // The remote the finish pushes to; none named: every remote counts.
  const remote = plan.remote;
  const target = remote ? () => pushTarget(io.cwd, remote) : undefined;
  const release = requireGrant(io.cwd, "release", { target });
  const push = requireGrant(io.cwd, "push", { forge: !local, target });
  // Release notes: under review nothing merges, tags or pushes until the
  // user approved the current draft.
  const decision = releaseNotesDecision(io.cwd, plan);
  const steps = stepsOf(
    plan,
    decision.publish
      ? `forge release ${plan.tag} (notes: ${decision.source === "draft" ? "the draft" : "built from the changelog"})`
      : `forge release ${plan.tag}: skipped (releaseNotes ${decision.mode}${decision.mode === "review" ? ": unapproved" : ""})`,
  );
  if ("blocked" in decision)
    return emit(
      io,
      fail("blocked", `${decision.blocked}; nothing was merged, tagged or pushed`, {
        unblock: decision.unblock,
        data: {
          ...plan,
          steps,
          reason: "release_notes_unapproved",
          step: "release-notes",
        },
      }),
    );
  // Said before anything merges; never blocking.
  for (const warning of plan.warnings) io.stderr(`warning: ${warning}\n`);
  const warned = <T>(envelope: Envelope<T>): Envelope<T> =>
    plan.warnings.length ? { ...envelope, warnings: plan.warnings } : envelope;
  if (dryRun) {
    const missing = [release, push].find((grant) => !grant.allowed);
    const data = {
      ...plan,
      steps,
      grants: { release: release.allowed, push: push.allowed },
    };
    if (missing && !missing.allowed)
      return emit(io, warned(fail("blocked", missing.error, { unblock: missing.unblock, data })));
    return emit(io, warned(ok(data)), () => [
      `finish ${plan.branch} -> ${plan.production} as ${plan.tag}:`,
      ...steps.map((entry) => `  ${entry.done ? "done" : "todo"}  ${entry.step}`),
    ]);
  }
  if (!release.allowed) return blocked(io, release);
  if (!push.allowed) return blocked(io, push);
  announce(
    io,
    `release finish ${plan.version}: merging, tagging, pushing and publishing ${plan.tag}; ${BACKGROUND_HINT}`,
  );
  const resume = workitAt(io.cwd, "release finish", [
    plan.version,
    ...(plan.track ? ["--track", plan.track] : []),
  ]);
  const merged = progressFor(io).runSync(
    `Merging release ${plan.version} locally`,
    () => finishLocally(io.cwd, plan, actor),
    (r) => (r.ok ? "done" : "failed"),
  );
  if (!merged.ok) return forgeFail(io, merged, { step: "merge", resume });
  const notes = [...plan.notes];
  const pushed = await progressFor(io).run(
    "Pushing the release branches and tag",
    () =>
      subVerb(
        // The finish publishes the forge release itself (step 6), not the push.
        () => import("./git").then((verb) => ({ run: verb.runFinishPush })),
        ["push", ...[...plan.pushBranches, plan.tag].flatMap((ref) => ["--release", ref])],
        io,
      ),
    (r) => (r.ok ? "done" : "failed"),
  );
  if (!pushed.ok)
    return emit(io, {
      ...pushed,
      // A base moved since it was read: the push's own advice (a fast-forward)
      // cannot work on the merges made here; the finish itself merges it in.
      ...(pushed.error?.startsWith("non_fast_forward") || !pushed.unblock
        ? { unblock: resume }
        : {}),
      data: { ...pushed.data, step: "push", resume },
    });
  // A published release branch goes too, as git-flow does (only at the tip it had).
  if (plan.published && plan.remote) {
    const removed = deleteRemoteBranch(io.cwd, plan.remote, plan.branch, plan.published);
    notes.push(
      removed.ok
        ? `deleted ${plan.remote}/${plan.branch}`
        : `kept ${plan.remote}/${plan.branch}: ${removed.error}`,
    );
    if (removed.ok)
      recordReleaseStep(io.cwd, actor, plan, {
        type: "release.remote_branch_deleted",
        branch: plan.branch,
        head: plan.published,
      });
  }
  let forgeRelease: { url: string | null; created: boolean } | null = null;
  if (!decision.publish) {
    notes.push(decision.reason);
    recordReleaseStep(io.cwd, actor, plan, {
      type: "release.notes_skipped",
      branch: plan.production,
      reason: decision.reason,
    });
  } else if (local) notes.push(`${plan.remote ?? "the remote"} is a local path: no forge release`);
  else {
    const connected = connect(io);
    if (!connected.ok) return forgeFail(io, connected, { step: "forge-release", resume });
    const forge = connected.data.forge;
    const found = forge.findRelease(plan.tag);
    if (!found.ok) return forgeFail(io, found, { step: "forge-release", resume });
    if (found.data) forgeRelease = { url: found.data.url, created: false };
    else {
      const created = forge.createRelease({
        tag: plan.tag,
        name: plan.tag,
        body: decision.body,
      });
      if (!created.ok) return forgeFail(io, created, { step: "forge-release", resume });
      forgeRelease = { url: created.data.url, created: true };
    }
    recordReleaseStep(io.cwd, actor, plan, {
      type: "release.forge_released",
      branch: plan.production,
      url: forgeRelease.url,
      created: forgeRelease.created,
    });
  }
  const verified = verifyReleased(io.cwd, { tag: plan.tag, actor }, forgeDeps.npm);
  if (!verified.ok) return forgeFail(io, verified, { step: "verify", resume });
  if (!verified.data.delivered)
    return emit(
      io,
      fail("failed", `release_unverified: ${plan.tag} is not on ${plan.remote ?? "the remote"}`, {
        data: { step: "verify", resume, report: verified.data },
        unblock: resume,
      }),
    );
  recordReleaseStep(io.cwd, actor, plan, {
    type: "release.finished",
    branch: plan.branch,
    head: merged.data.tagTarget,
  });
  recordReleased(io.cwd, actor, {
    tag: plan.tag,
    head: merged.data.tagTarget,
    kind: plan.kind,
  });
  return emit(
    io,
    warned(
      ok({
        ...plan,
        ran: merged.data.ran,
        push: pushed.data,
        forgeRelease,
        notes,
      }),
    ),
    () => [
      `finished ${plan.branch}: ${plan.production} and ${plan.mergeBack.join(", ")} merged, ${plan.tag} tagged on ${short(merged.data.tagTarget)}`,
      `pushed ${[...plan.pushBranches, plan.tag].join(", ")} to ${plan.remote ?? "the remote"}; remote tips verified`,
      ...(forgeRelease
        ? [
            `forge release ${plan.tag}${forgeRelease.created ? " created" : " already there"}${forgeRelease.url ? `: ${forgeRelease.url}` : ""}`,
          ]
        : []),
      ...notes.map((note) => `note: ${note}`),
    ],
  );
}

/**
 * The one path that pushes a release branch: only when the user asks for it.
 * With --draft <tag>, it publishes the tested draft forge release instead (#1011).
 */
async function publish(argv: string[], io: Io): Promise<number> {
  const flags = parseFlags(argv, {
    draft: "value",
    latest: "boolean",
    wait: "boolean",
    timeout: "value",
    interval: "value",
  });
  if (typeof flags === "string") return usage(io, flags, PUBLISH_USAGE);
  const tag = flags.values.draft;
  if (tag !== undefined) {
    if (flags.positionals.length)
      return usage(io, `unexpected argument ${flags.positionals[0]}`, PUBLISH_USAGE);
    const wait = flags.booleans.has("wait");
    if (!wait && (flags.values.timeout || flags.values.interval))
      return usage(io, "--timeout and --interval apply to --wait only", PUBLISH_USAGE);
    const timeoutMs = flags.values.timeout ? parseDuration(flags.values.timeout) : 30 * 60_000;
    const intervalMs = flags.values.interval ? parseDuration(flags.values.interval) : 30_000;
    if (timeoutMs === null || intervalMs === null || intervalMs <= 0)
      return usage(io, "--timeout and --interval take a duration (30s, 20m)", PUBLISH_USAGE);
    return publishDraft(io, tag, {
      latest: flags.booleans.has("latest"),
      wait,
      timeoutMs,
      intervalMs,
    });
  }
  const stray = ["latest", "wait"].find((name) => flags.booleans.has(name));
  const strayValue = ["timeout", "interval"].find((name) => flags.values[name] !== undefined);
  if (stray || strayValue)
    return usage(
      io,
      `--${stray ?? strayValue} applies to publishing a draft forge release: --draft <tag>`,
      PUBLISH_USAGE,
    );
  if (flags.positionals.length > 1)
    return usage(io, `unexpected argument ${flags.positionals[1]}`, PUBLISH_USAGE);
  const located = releaseToPublish(io.cwd, flags.positionals[0] ?? null);
  if (!located.ok) return forgeFail(io, located);
  const plan = pushPreflight(io.cwd, { branch: located.data.branch });
  if (!plan.ok) return forgeFail(io, plan);
  const identity = plan.data.local ? null : pushIdentity(io, plan.data.branch);
  if (identity && !identity.ok) return forgeFail(io, identity);
  const checked = identity?.data ?? null;
  const grant = requireGrant(io.cwd, "push", {
    forge: checked?.forge != null,
    target: () => pushTarget(io.cwd, plan.data.remote),
  });
  if (!grant.allowed) return blocked(io, grant);
  const actor = actorFromEnv(io.env);
  const result = executePush(io.cwd, plan.data, {
    setUpstream: true,
    actor,
    ...(checked ? { identity: { ...checked } } : {}),
  });
  if (!result.ok) return forgeFail(io, result);
  appendObserved(io.cwd, {
    type: "release.published",
    actor,
    version: located.data.version,
    branch: located.data.branch,
    head: result.data.sha,
  });
  return emit(io, ok({ ...result.data, version: located.data.version }), (data) => [
    `published ${data.branch} (${short(data.sha)}) to ${data.remote}; remote tip verified`,
  ]);
}

/** Agent shells whose host asks the user on a plain `release notes approve` call (#864). */
const ASKING_HOSTS: Readonly<Record<string, string>> = {
  CLAUDECODE: "Claude Code",
  OPENCODE: "OpenCode",
};

/** `value` as one word of a suggested command: shell-quoted, or `placeholder` when it holds an unsafe character. */
const commandWord = (value: string, placeholder: string): string =>
  UNSAFE_TEXT.test(value) ? placeholder : shellQuote(value);

/**
 * The first remedy for an approve refused in such a shell (#1019): the same
 * call again as its own plain call, `--cwd` right after the verb (where the
 * host's ask reads it), so the host asks the user on it with the draft.
 */
const retryAsked = (host: string, retry: string): string =>
  `retry it as its own plain call (no cd, chain, pipe or env prefix around it) so ${host} asks the user on it with the draft: ${retry}`;

/**
 * Whether `cwd` resolves the version's release notes and has no draft for
 * them: then the retry has nothing to show, so drafting comes first. False
 * when unsure (no checkout, or the context does not resolve): the retry
 * reports that itself.
 */
const draftMissing = (cwd: string, version: string, track: string | null): boolean => {
  if (!releaseNotesCheckout(cwd)) return false;
  const context = releaseNotesContext(cwd, { version, track, package: null });
  return (
    context.ok &&
    !readReleaseNotesDraft(
      cwd,
      context.data.version,
      context.data.package ? context.data.tag : null,
    )
  );
};

/** The draft, its path and the next steps: what an agent fills and the user approves. */
async function notesVerb(argv: string[], io: Io, deps: GrantDeps): Promise<number> {
  const [action, ...rest] = argv;
  if (action === "edit") return notesEdit(rest, io);
  const flags = parseFlags(rest, { track: "value", package: "value", reset: "boolean" });
  if (typeof flags === "string") return usage(io, flags, NOTES_USAGE);
  if (!["draft", "show", "approve"].includes(action ?? ""))
    return usage(
      io,
      action ? `unknown release notes action "${action}"` : "missing draft|show|approve|edit",
      NOTES_USAGE,
    );
  if (flags.positionals.length !== 1)
    return usage(
      io,
      flags.positionals.length ? "pass one version" : "missing <version>",
      NOTES_USAGE,
    );
  if (flags.booleans.has("reset") && action !== "draft")
    return usage(io, "--reset applies to draft only", NOTES_USAGE);
  const version = flags.positionals[0];
  const scope = `${flags.values.package ? ` --package ${commandWord(flags.values.package, "<package>")}` : ""}${flags.values.track ? ` --track ${commandWord(flags.values.track, "<track>")}` : ""}`;
  const versionWord = commandWord(version, "<version>");
  const draftCmd = `workit release notes draft ${versionWord}${scope}`;
  const approveCmd = `workit release notes approve ${versionWord}${scope}`;
  // The in-agent retry (#1013): one plain call, the sub-verb before `--cwd`, as the hook names it.
  const retryCmd = `workit release notes approve --cwd ${commandWord(io.cwd, "<dir>")} ${versionWord}${scope}`;
  const personCmd = [io.cwd, ...rest].some((text) => UNSAFE_TEXT.test(text))
    ? retryCmd
    : workitAt(io.cwd, "release notes approve", [
        version,
        ...(flags.values.package ? ["--package", flags.values.package] : []),
        ...(flags.values.track ? ["--track", flags.values.track] : []),
      ]);
  // A host prompt that showed the draft in full puts its ticket on this one
  // call (#864: Claude Code, OpenCode); without one, only the user's own terminal.
  const ticket = action === "approve" ? io.env[INLINE_TICKET_ENV] : undefined;
  if (action === "approve" && !ticket) {
    const agent = agentMarker(io.env);
    const unasked = io.env[INLINE_UNASKED_ENV];
    if (unasked || agent || !deps.interactive()) {
      const why = unasked
        ? `the host ran this call in ${unasked.startsWith("sdk") ? `the ${unasked} entrypoint` : `${unasked} mode`}, where no person sees a prompt`
        : agent
          ? `this shell belongs to an agent (${agent} is set) and no host prompt asked the user on this call`
          : "there is no interactive terminal";
      const asks = unasked || flags.values.package ? undefined : ASKING_HOSTS[agent ?? ""];
      const terminal = `ask the user to run in a terminal outside the agent host: ${personCmd}`;
      const draftFirst =
        asks && draftMissing(io.cwd, version, flags.values.track ?? null)
          ? `run \`${draftCmd}\` first (there is no draft for the host to show), then `
          : "";
      return emit(
        io,
        fail(
          "blocked",
          `approval_refused: nothing was approved for the release notes of ${versionWord}: ${why}`,
          {
            unblock: asks
              ? `${draftFirst}${retryAsked(asks, retryCmd)}; only if no prompt shows the draft, ${terminal}`
              : terminal,
          },
        ),
      );
    }
  }
  const context = releaseNotesContext(io.cwd, {
    version,
    track: flags.values.track ?? null,
    package: flags.values.package ?? null,
  });
  if (!context.ok) return forgeFail(io, context);
  // A release package's draft and approval are keyed by its tag.
  const packageTag = context.data.package ? context.data.tag : null;
  // The last print of this draft, for the diff a revision shows (#864 drafts).
  const notesTarget = `release-notes:${context.data.tag}`;
  const { locale } = context.data;
  const mode = `releaseNotes: ${context.data.mode}${context.data.modeFrom === "default" ? " (default)" : ` (${context.data.modeFrom})`}${locale ? `; language: ${languageName(locale)} (${locale})` : ""}`;
  if (action === "draft") {
    const written = writeReleaseNotesDraft(io.cwd, context.data, {
      reset: flags.booleans.has("reset"),
    });
    if (!written.ok) return forgeFail(io, written);
    const shown = showDraft(notesTarget, written.data.notes);
    const missing = context.data.package
      ? missingSectionNote(context.data, context.data.package)
      : null;
    const surface = context.data.previousTag
      ? checkDocsSurface(io.cwd, {
          baseRev: context.data.previousTag,
          headRev: context.data.ref,
          docsPaths: workspaceChangelog(io.cwd).docsPaths,
        })
      : null;
    const undocumentedSurface = surface?.addedUndocumented ?? [];
    const removedDocumentedSurface = surface?.removedDocumented ?? [];
    return emit(
      io,
      ok({
        ...written.data,
        version: context.data.version,
        tag: context.data.tag,
        package: context.data.package,
        mode: context.data.mode,
        ...(locale ? { locale } : {}),
        ...(missing ? { note: missing } : {}),
        ...(undocumentedSurface.length ? { undocumentedSurface } : {}),
        ...(removedDocumentedSurface.length ? { removedDocumentedSurface } : {}),
        diff: shown.diff,
      }),
      (data) => [
        `release notes draft for ${version}: ${data.path} (${mode}${data.keptHighlights ? "; kept its Highlights" : ""})`,
        "",
        ...draftLines(shown, `release notes of ${version}`),
        "",
        ...(missing ? [`note: ${missing}`] : []),
        ...(undocumentedSurface.length
          ? [
              `undocumented surface changes since ${context.data.previousTag} (in no user doc):`,
              ...undocumentedSurface.map(
                (item) => `  - ${item.kind}: ${item.name} (${item.source})`,
              ),
            ]
          : []),
        ...(removedDocumentedSurface.length
          ? [
              `removed surface still named in user docs since ${context.data.previousTag}:`,
              ...removedDocumentedSurface.map(
                (ref) => `  - ${ref.item.kind}: ${ref.item.name} (${ref.file}:${ref.line})`,
              ),
            ]
          : []),
        data.keptHighlights
          ? "next: edit the Highlights in that file if the user asks; re-running draft keeps them (--reset drops them)"
          : "next: add a `## Highlights` section at the top of that file: 1-3 bullets of what users get, from the user's pointers",
        ...(context.data.mode === "review"
          ? [
              `then show the user the full draft in chat and run \`${approveCmd}\` as its own call: Claude Code asks the user on it with the full text; elsewhere ask the user to run \`${personCmd}\` in a terminal`,
            ]
          : []),
      ],
    );
  }
  const draft = readReleaseNotesDraft(io.cwd, context.data.version, packageTag);
  if (!draft)
    return emit(
      io,
      fail("not_found", `no release notes draft for ${version}`, {
        unblock: draftCmd,
      }),
    );
  const approval = latestReleaseNotesApproval(io.cwd, context.data.version, packageTag);
  const approved = approval?.sha256 === draft.sha256;
  if (action === "show") {
    const shown = showDraft(notesTarget, draft.notes);
    return emit(
      io,
      ok({
        ...draft,
        version,
        mode: context.data.mode,
        ...(locale ? { locale } : {}),
        approved,
        diff: shown.diff,
      }),
      (data) => [
        `release notes draft for ${version}: ${data.path} (${mode}; ${approved ? "approved" : approval ? "changed since approved" : "not approved"})`,
        "",
        ...draftLines(shown, `release notes of ${version}`),
      ],
    );
  }
  if (ticket) return approveFromHost(io, rest, ticket, { ...context.data, draft, retryCmd });
  if (!io.json)
    io.stdout(`${draft.notes.trimEnd()}

`);
  const answer = await askOrCancel(io, () =>
    deps.ask(
      `Publish these release notes (${draft.path}) for ${context.data.tag}? Type the version to confirm: `,
    ),
  );
  if (answer === null) return cancelled(io);
  if (answer.trim() !== version)
    return emit(io, fail("blocked", "release notes not approved; nothing was recorded"));
  // What the user read is what gets approved: a draft changed meanwhile is not.
  const now = readReleaseNotesDraft(io.cwd, context.data.version, packageTag);
  if (now?.sha256 !== draft.sha256)
    return emit(
      io,
      fail("blocked", `the draft of ${version} changed while you read it; nothing was recorded`, {
        unblock: approveCmd,
      }),
    );
  recordReleaseNotesApproval(io.cwd, actorFromEnv(io.env), {
    ...draft,
    version: context.data.version,
    tag: context.data.tag,
    package: context.data.package,
    via: "terminal",
    host: null,
  });
  return emit(io, ok({ version, path: draft.path, sha256: draft.sha256 }), () => [
    `approved the release notes of ${version} (sha256 ${draft.sha256.slice(0, 12)}); an edit to the draft needs a new approval`,
  ]);
}

/**
 * Record the yes a host prompt gave this very call (#864): the ticket must
 * cover these words and the draft as read once above, whose sha256 is what
 * finish later checks. Refuses `approval_not_bound` otherwise.
 */
function approveFromHost(
  io: Io,
  args: readonly string[],
  ticket: string,
  notes: {
    version: string;
    tag: string;
    package: string | null;
    draft: ReleaseNotesDraft;
    retryCmd: string;
  },
): number {
  const { draft, version } = notes;
  // The checkout this call runs in, recomputed here: a yes the host gave on
  // another checkout's draft (a `--cwd ~/repo` it read literally) never fits.
  const checkout = releaseNotesCheckout(io.cwd);
  const ask = checkout ? releaseNotesAsk(args, draft, checkout) : null;
  const used = ask
    ? consumeInlineAsk({
        ticket,
        kind: ask.kind,
        argvHash: ask.argvHash,
        contentHash: ask.contentHash,
        verb: "release notes approve",
        session: inlineAskSession(io.env),
      })
    : {
        ok: false as const,
        reason: checkout ? "it names no one version" : "its git checkout cannot be read",
      };
  if (!used.ok)
    return emit(
      io,
      fail(
        "blocked",
        `approval_not_bound: nothing was approved; the yes from the host's prompt covers one draft in the checkout the host read it from, not this call: ${used.reason}`,
        {
          unblock: `run it again as its own plain call (no cd, chain, pipe or env prefix around it) so the host asks the user again: ${notes.retryCmd}`,
          data: { reason: "approval_not_bound" },
        },
      ),
    );
  recordReleaseNotesApproval(io.cwd, actorFromEnv(io.env), {
    ...draft,
    version,
    tag: notes.tag,
    package: notes.package,
    via: "host",
    host: used.asked.host,
  });
  return emit(io, ok({ version, path: draft.path, sha256: draft.sha256 }), () => [
    `approved the release notes of ${version} (sha256 ${draft.sha256.slice(0, 12)}) from the host prompt; an edit to the draft needs a new approval`,
  ]);
}

/**
 * `workit release package <name> <version>`: tag a release package on the
 * workspace's release commit, push the tag through `workit git push
 * --release` (same grants and checks), publish its forge release from the
 * package's changelog (not Latest unless --latest) and verify the tag.
 */
async function releasePackage(argv: string[], io: Io): Promise<number> {
  const flags = parseFlags(argv, { at: "value", latest: "boolean", "dry-run": "boolean" });
  if (typeof flags === "string") return usage(io, flags, PACKAGE_USAGE);
  if (flags.positionals.length !== 2)
    return usage(
      io,
      flags.positionals.length > 2
        ? `unexpected argument ${flags.positionals[2]}`
        : "pass <name> <version>",
      PACKAGE_USAGE,
    );
  const [name, version] = flags.positionals;
  const latest = flags.booleans.has("latest");
  const dryRun = flags.booleans.has("dry-run");
  /** This very call: it goes on from a tag the remote took. */
  const again = workitWords(io.cwd, "release package", [
    name,
    version,
    ...(flags.values.at ? ["--at", flags.values.at] : []),
    ...(latest ? ["--latest"] : []),
  ]);
  const planned = planReleasePackage(io.cwd, {
    name,
    version,
    at: flags.values.at ?? null,
    again,
  });
  if (!planned.ok) return forgeFail(io, planned);
  const plan = planned.data;
  const local = isLocalRemote(io.cwd, plan.remote);
  const decision = releaseNotesDecision(io.cwd, plan);
  const resume = personLine(again);
  const forgeStep = decision.publish
    ? `forge release ${plan.tag} (notes: ${decision.source === "draft" ? "the draft" : "built from the changelog"}; ${latest ? "Latest" : "not Latest"})`
    : `forge release ${plan.tag}: skipped (releaseNotes ${decision.mode}${decision.mode === "review" ? ": unapproved" : ""})`;
  const steps = [
    `tag ${plan.tag} (annotated) on ${plan.at} (${short(plan.target)})`,
    `push ${plan.tag} (workit git push --release)`,
    forgeStep,
    `verify ${plan.tag} on the remote`,
  ];
  if ("blocked" in decision)
    return emit(
      io,
      fail("blocked", `${decision.blocked}; nothing was tagged or pushed`, {
        unblock: decision.unblock,
        data: { ...plan, steps, reason: "release_notes_unapproved", step: "release-notes" },
      }),
    );
  const target = plan.remote ? () => pushTarget(io.cwd, plan.remote as string) : undefined;
  const release = requireGrant(io.cwd, "release", { target });
  // Not a blocker: said before the forge release takes the bare body.
  const missing = decision.publish ? missingSectionNote(plan, plan.package) : null;
  if (dryRun) {
    const data = {
      ...plan,
      latest,
      steps,
      grants: { release: release.allowed },
      ...(missing ? { note: missing } : {}),
    };
    if (!release.allowed)
      return emit(io, fail("blocked", release.error, { unblock: release.unblock, data }));
    return emit(io, ok(data), () => [
      `release package ${plan.package} ${plan.version} as ${plan.tag}:`,
      ...steps.map((step) => `  todo  ${step}`),
      ...(missing ? [`note: ${missing}`] : []),
    ]);
  }
  if (!release.allowed) return blocked(io, release);
  const actor = actorFromEnv(io.env);
  const tagged = tagReleasePackage(io.cwd, plan, actor);
  if (!tagged.ok) return forgeFail(io, tagged, { step: "tag" });
  const pushed = await progressFor(io).run(
    `Pushing ${plan.tag}`,
    () =>
      subVerb(
        // This verb publishes the forge release itself (it decides Latest), not the push.
        () => import("./git").then((verb) => ({ run: verb.runFinishPush })),
        ["push", "--release", plan.tag],
        io,
      ),
    (r) => (r.ok ? "done" : "failed"),
  );
  if (!pushed.ok) {
    // Only the tag this run made, and only while the remote lacks it.
    const untagged = untagReleasePackage(io.cwd, plan);
    if (!untagged)
      return emit(io, {
        ...pushed,
        unblock: pushed.unblock ?? resume,
        data: { ...pushed.data, step: "push", resume },
      });
    return emit(io, {
      ...pushed,
      error: `${pushed.error}; deleted the local tag ${plan.tag} this run made (the remote never had it), so a rerun can tag again`,
      unblock: `fix what the push refused, then rerun: ${pushed.error?.startsWith("tag_unreleased") ? `${workitAt(io.cwd, "release package", [plan.package, plan.version])} --at <a commit ${plan.production} has>` : resume}`,
      data: { ...pushed.data, step: "push", untagged: plan.tag },
    });
  }
  const notes: string[] = missing ? [missing] : [];
  if (plan.resumed)
    notes.push(`${plan.tag} was already here from a run that stopped; this run went on from it`);
  if (missing) io.stderr(`note: ${missing}\n`);
  let forgeRelease: { url: string | null; created: boolean } | null = null;
  if (!decision.publish) {
    notes.push(decision.reason);
    recordPackageStep(io.cwd, actor, plan, {
      type: "release.notes_skipped",
      reason: decision.reason,
    });
  } else if (local) notes.push(`${plan.remote ?? "the remote"} is a local path: no forge release`);
  else {
    const connected = connect(io);
    if (!connected.ok) return forgeFail(io, connected, { step: "forge-release", resume });
    const forge = connected.data.forge;
    const found = forge.findRelease(plan.tag);
    if (!found.ok) return forgeFail(io, found, { step: "forge-release", resume });
    if (found.data) forgeRelease = { url: found.data.url, created: false };
    else {
      const created = forge.createRelease({
        tag: plan.tag,
        name: plan.tag,
        body: decision.body,
        latest,
      });
      if (!created.ok) return forgeFail(io, created, { step: "forge-release", resume });
      forgeRelease = { url: created.data.url, created: true };
      if (forge.kind === "gitlab")
        notes.push(
          `GitLab has no Latest release flag: ${latest ? "--latest" : "not Latest"} does not apply there`,
        );
    }
    recordPackageStep(io.cwd, actor, plan, {
      type: "release.forge_released",
      url: forgeRelease.url,
      created: forgeRelease.created,
      latest,
    });
  }
  const verified = verifyReleased(io.cwd, { tag: plan.tag, actor }, forgeDeps.npm);
  if (!verified.ok) return forgeFail(io, verified, { step: "verify", resume });
  if (!verified.data.delivered)
    return emit(
      io,
      fail("failed", `release_unverified: ${plan.tag} is not on ${plan.remote ?? "the remote"}`, {
        data: { step: "verify", resume, report: verified.data },
      }),
    );
  recordReleased(io.cwd, actor, { tag: plan.tag, head: plan.target });
  recordStep(io.cwd, actor, "tag", "done", { tag: plan.tag });
  return emit(io, ok({ ...plan, latest, push: pushed.data, forgeRelease, notes }), () => [
    `tagged ${plan.tag} on ${plan.at} (${short(plan.target)}) and pushed it to ${plan.remote ?? "the remote"}; remote tag verified`,
    ...(forgeRelease
      ? [
          `forge release ${plan.tag}${forgeRelease.created ? ` created (${latest ? "Latest" : "not Latest"})` : " already there"}${forgeRelease.url ? `: ${forgeRelease.url}` : ""}`,
        ]
      : []),
    ...notes.map((note) => `note: ${note}`),
  ]);
}

export async function runRelease(
  argv: string[],
  io: Io,
  deps: GrantDeps = defaultDeps,
): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "start") return start(rest, io);
  if (sub === "finish") return finish(rest, io);
  if (sub === "publish") return publish(rest, io);
  if (sub === "notes") return notesVerb(rest, io, deps);
  if (sub === "package") return releasePackage(rest, io);
  if (sub === "retag") {
    const flags = parseFlags(rest, { head: "boolean" });
    if (typeof flags === "string") return usage(io, flags, RETAG_USAGE);
    return releaseRetag(flags, io, deps);
  }
  if (sub === "tag")
    return releaseTag(rest, io, (tag, remote) =>
      // The release workflow the tag starts publishes the forge release, not the push;
      // the push goes to the remote whose trunk, tag and CI were checked.
      subVerb(
        () =>
          import("./git").then((verb) => ({
            run: (args: string[], subIo: Io) => verb.runFinishPush(args, subIo, remote),
          })),
        ["push", "--release", tag],
        io,
      ),
    );
  return usage(
    io,
    sub && !sub.startsWith("-")
      ? `unknown release subcommand "${sub}"`
      : "missing release subcommand",
    USAGE,
  );
}

export const run = (argv: string[], io: Io): Promise<number> => runRelease(argv, io);
