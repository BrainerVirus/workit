// `workit release tag <vX.Y.Z>` and `workit release notes edit <tag>
// --from-changelog` (#895): the tag-driven release (goreleaser and similar,
// github-flow) without raw git. The rules live in core core/release-tag.ts;
// the push reuses `workit git push --release` in process, so its grant,
// identity and remote-tip checks apply unchanged. No forge release is
// created here: the release workflow the tag starts publishes it, and
// `--wait` first waits for pending CI on the trunk tip (#912), then watches
// that workflow and verifies the release. `--float-major` moves only the
// floating major (`v1`) to an already released tag (#1015, #650).
import { requireGrant } from "@workit-dev/core/src/autonomy";
import { pushTarget } from "@workit-dev/core/src/core/remotes";
import { isAliasVersion, moveAliasTag } from "@workit-dev/core/src/git/ops";
import {
  changelogBlock,
  createReleaseTag,
  dropReleaseTag,
  findDraftRelease,
  mergeReleaseBody,
  planFloatMajor,
  planPublishDraft,
  planReleaseTag,
  publishDraftRelease,
  readReleaseBody,
  releaseCiVerdict,
  releaseTagNotes,
  releaseTagVersion,
  releaseWorkflowOn,
  tagChangelogSection,
  tagWorkflowRuns,
  trunkCiPresence,
  writeReleaseBody,
  type ReleaseTagPlan,
  type ReleaseWorkflow,
  type WorkflowRun,
} from "@workit-dev/core/src/core/release-tag";
import {
  changelogSection,
  pushRefused,
  recordStep,
  restoreTag,
  unfinishedStep,
  unfinishedTag,
} from "@workit-dev/core/src/git/release";
import { parseRemoteUrl, pushRemoteName, pushUrl } from "@workit-dev/core/src/git/rev";
import { workspaceChangelog, workspaceTrunkCi } from "@workit-dev/core/src/core/workspaces";
import { NO_CHECKS_GRACE_MS } from "@workit-dev/core/src/forge/ci-presence";
import { success, type ForgeResult } from "@workit-dev/core/src/forge/types";
import type { ResolvedForge } from "@workit-dev/core/src/forge/resolve";
import { verifyReleased } from "@workit-dev/core/src/forge/verify";
import { actorFromEnv, appendObserved, readLedger } from "@workit-dev/core/src/ledger";
import { emit, fail, ok, type Envelope, type Io } from "../output";
import { progressFor } from "../progress";
import {
  announce,
  BACKGROUND_HINT,
  connect,
  forgeDeps,
  forgeFail,
  parseDuration,
  parseFlags,
  usage,
} from "./forge-common";
import { pollBranchChecks } from "./ci-wait";

const TAG_USAGE =
  "workit release tag <vX.Y.Z> [--at <ref>] [--wait [--timeout 30m] [--interval 30s]] [--dry-run] [--json] | <vX.Y.Z> --float-major [--dry-run] [--json]";
const NOTES_EDIT_USAGE = "workit release notes edit <tag> --from-changelog [--json]";

const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_INTERVAL_MS = 30_000;

const short = (sha: string): string => sha.slice(0, 12);

const blocked = (
  io: Io,
  grant: { error: string; unblock: string; reason: string },
  data: Record<string, unknown> = {},
) =>
  emit(
    io,
    fail("blocked", grant.error, {
      unblock: grant.unblock,
      data: { ...data, reason: grant.reason },
    }),
  );

/**
 * `workit git push --release <tag>` run in process, without its forge
 * release, to `remote.name` (the trunk `remote.branch`'s push remote).
 */
export type TagPush = (tag: string, remote: { name: string; branch: string }) => Promise<Envelope>;

/**
 * The plan of a run that stopped after it made `tag`: the commit it recorded,
 * whose checks (trunk, changelog, CI) passed before it was tagged. Null when
 * there is none, and planReleaseTag decides as for any tag.
 */
function stoppedTagPlan(
  cwd: string,
  tag: string,
  at: string | null,
  parsed: { version: string; tagPrefix: string; production: string },
): ForgeResult<ReleaseTagPlan | null> {
  const { production, tagPrefix, version } = parsed;
  const remote = pushRemoteName(cwd, production);
  const found = unfinishedTag(cwd, {
    tag,
    remote,
    production,
    at,
    next: "workit release tag <next version>",
    // As createReleaseTag writes it.
    message: (head) => {
      const section = changelogSection(cwd, head, version);
      return section ? `${tag}\n\n${section}` : `Release ${tag}`;
    },
  });
  if (!found.ok) return found;
  const row = found.data;
  if (!remote || !row) return success(null);
  const target = String(row.head);
  return success({
    tag,
    version,
    tagPrefix,
    production,
    remote,
    at: String(row.at),
    target,
    trunkTip: target,
    changelog: changelogSection(cwd, target, version),
    changelogFiles: [],
    local: parseRemoteUrl(pushUrl(cwd, remote) ?? "")?.protocol === "file",
  });
}

type Waited =
  | { ok: true; runs: WorkflowRun[]; release: { url: string | null } }
  | { ok: false; envelope: Envelope };

/**
 * Poll the tag's workflow runs until they pass and the forge release exists,
 * one fails, or time runs out. `published` (release publish --draft): the
 * runs publishing the release started, the release exists already, and no
 * run within the grace means none is coming.
 */
async function waitForRelease(
  io: Io,
  resolved: ResolvedForge,
  tag: string,
  deadline: number,
  intervalMs: number,
  published = false,
): Promise<Waited> {
  const started = forgeDeps.now();
  const done = published ? "the draft is published" : "the tag is pushed";
  const unblock = `workit verify-delivery release --tag ${tag}  # the tag; the forge release appears when the workflow on ${tag} finishes`;
  const waiting = progressFor(io).start(`Waiting for the release workflow on ${tag}`);
  const settle = (result: Waited): Waited => {
    waiting.end(result.ok ? "done" : "failed");
    return result;
  };
  let runs: WorkflowRun[] = [];
  for (;;) {
    const read = tagWorkflowRuns(resolved, tag, published ? "release" : "push");
    if (!read.ok)
      return settle({ ok: false, envelope: fail(read.code, read.error, { data: { tag } }) });
    runs = read.data;
    const elapsed = Math.round((forgeDeps.now() - started) / 1000);
    waiting.label(
      runs.length
        ? `Waiting for the release workflow on ${tag}: ${runs.map((entry) => `${entry.name} (run ${entry.id}) ${entry.state}`).join(", ")}`
        : `Waiting for the release workflow on ${tag}: no workflow run found after ${elapsed}s`,
    );
    const failing = runs.filter((entry) => entry.state === "failing");
    if (failing.length)
      return settle({
        ok: false,
        envelope: fail(
          "failed",
          `release_workflow_failed: ${failing.map((entry) => `${entry.name}${entry.url ? ` (${entry.url})` : ""}`).join(", ")} failed on ${tag}; ${done}`,
          {
            unblock: `workit ci rerun --run ${failing[0].id} --reason flake  # only after workit ci logs --failed shows a flake or an infra error; a real failure needs a fix and a new release`,
            data: { tag, runs },
          },
        ),
      });
    if (published && !runs.length && forgeDeps.now() - started >= NO_CHECKS_GRACE_MS)
      return settle({
        ok: false,
        envelope: fail(
          "pending",
          `release_workflow_missing: no workflow run on the release event for ${tag} after ${elapsed}s; ${done}, so nothing ran on release: published`,
          {
            unblock: `workit verify-delivery release --tag ${tag}  # the release is published; --wait applies only when a workflow runs on release: published`,
            data: { tag, runs },
          },
        ),
      });
    if (!runs.some((entry) => entry.state === "pending") && (!published || runs.length)) {
      const found = resolved.forge.findRelease(tag);
      if (!found.ok)
        return settle({
          ok: false,
          envelope: fail(found.code, found.error, { data: { tag, runs } }),
        });
      if (found.data) return settle({ ok: true, runs, release: { url: found.data.url } });
    }
    if (forgeDeps.now() >= deadline)
      return settle({
        ok: false,
        envelope: fail(
          "pending",
          `release_pending: ${runs.length ? `the release workflow on ${tag} ${runs.some((entry) => entry.state === "pending") ? "is still running" : "passed"}` : `no workflow run on ${tag} yet`}${published ? "" : ` and the forge has no release ${tag}`} after ${Math.round((forgeDeps.now() - started) / 1000)}s${published ? "" : " (the --timeout covers the CI wait too)"}; ${done}`,
          { unblock, data: { tag, runs } },
        ),
      });
    await forgeDeps.sleep(Math.min(intervalMs, Math.max(0, deadline - forgeDeps.now())));
  }
}

/**
 * `workit release tag <vX.Y.Z>`: under the release grant, on the fetched
 * remote trunk with green CI, a new tag and the changelog section, tag it
 * (annotated, no local branch moves), push it with `workit git push
 * --release` (remote tip verified) and, with --wait, watch the release
 * workflow and verify the forge release.
 */
export async function releaseTag(argv: string[], io: Io, pushTag: TagPush): Promise<number> {
  const flags = parseFlags(argv, {
    at: "value",
    wait: "boolean",
    timeout: "value",
    interval: "value",
    "dry-run": "boolean",
    "float-major": "boolean",
  });
  if (typeof flags === "string") return usage(io, flags, TAG_USAGE);
  if (flags.positionals.length !== 1)
    return usage(
      io,
      flags.positionals.length ? `unexpected argument ${flags.positionals[1]}` : "missing <tag>",
      TAG_USAGE,
    );
  if (flags.booleans.has("float-major")) {
    const extra = ["at", "timeout", "interval"].find((name) => flags.values[name] !== undefined);
    if (extra || flags.booleans.has("wait"))
      return usage(
        io,
        `--float-major moves the major alias to a tag already released; --${extra ?? "wait"} does not apply`,
        TAG_USAGE,
      );
    return floatMajor(io, flags.positionals[0], flags.booleans.has("dry-run"));
  }
  const wait = flags.booleans.has("wait");
  if (!wait && (flags.values.timeout || flags.values.interval))
    return usage(io, "--timeout and --interval apply to --wait only", TAG_USAGE);
  const timeoutMs = flags.values.timeout ? parseDuration(flags.values.timeout) : DEFAULT_TIMEOUT_MS;
  const intervalMs = flags.values.interval
    ? parseDuration(flags.values.interval)
    : DEFAULT_INTERVAL_MS;
  if (timeoutMs === null || intervalMs === null || intervalMs <= 0)
    return usage(io, "--timeout and --interval take a duration (30s, 20m)", TAG_USAGE);
  const tag = flags.positionals[0];
  // One --timeout for the whole --wait: the CI wait and the release workflow wait share it.
  const started = forgeDeps.now();
  const deadline = started + timeoutMs;
  const dryRun = flags.booleans.has("dry-run");
  // The grant first: nothing is fetched or read for a workspace that never allowed a release.
  const parsed = releaseTagVersion(io.cwd, tag);
  if (!parsed.ok) return forgeFail(io, parsed);
  if (isAliasVersion(parsed.data.version))
    return emit(
      io,
      fail(
        "invalid_input",
        `alias_tag: ${tag} is a floating alias, not a release; it moves to a released version with --float-major`,
        {
          unblock: `workit release tag ${parsed.data.tagPrefix}${parsed.data.version.split(".")[0]}.<minor>.<patch> --float-major`,
        },
      ),
    );
  const release = requireGrant(io.cwd, "release");
  if (!release.allowed) return blocked(io, release, { tag });
  if (wait)
    announce(
      io,
      `release tag ${tag} --wait waits for pending CI on the trunk, then for the release workflow, up to ${Math.round(timeoutMs / 60_000)}m in all; ${BACKGROUND_HINT}`,
    );
  // A run that stopped after the tag goes on from it: its checks passed then.
  const resumed = stoppedTagPlan(io.cwd, tag, flags.values.at ?? null, parsed.data);
  if (!resumed.ok) return forgeFail(io, resumed, { tag });
  const stopped = resumed.data;
  const planned = progressFor(io).runSync(
    "Fetching the trunk and checking the tag",
    () =>
      stopped
        ? { ok: true as const, data: stopped }
        : planReleaseTag(io.cwd, { tag, at: flags.values.at ?? null }),
    (r) => (r.ok ? "done" : "failed"),
  );
  if (!planned.ok) return forgeFail(io, planned, { tag });
  const plan = planned.data;
  const scoped = requireGrant(io.cwd, "release", { target: () => pushTarget(io.cwd, plan.remote) });
  if (!scoped.allowed) return blocked(io, scoped, { tag });
  // Release notes (#1030): under review nothing is tagged until the user
  // approved the current draft, as for git push --release and release finish.
  const decision = releaseTagNotes(io.cwd, plan);
  if ("blocked" in decision)
    return emit(
      io,
      fail("blocked", `${decision.blocked}; nothing was ${stopped ? "" : "tagged or "}pushed`, {
        unblock: decision.unblock,
        data: { ...plan, reason: "release_notes_unapproved", step: "release-notes" },
      }),
    );
  const notes: string[] = [];
  let resolved: ResolvedForge | null = null;
  let ci: { passing: number } | null = null;
  let workflow: ReleaseWorkflow | null = null;
  if (plan.local) notes.push(`${plan.remote} is a local path: no forge, so CI was not read`);
  else {
    // The forge of the trunk's push remote: the one fetched and pushed to.
    const connected = connect(io, plan.production);
    if (!connected.ok) return forgeFail(io, connected, { tag, step: "ci" });
    resolved = connected.data;
    const forge = connected.data.forge;
    workflow = releaseWorkflowOn(io.cwd, forge.kind, plan.target, tag);
    // --wait watches the workflow the tag push starts: with none, fail before anything waits.
    if (wait && workflow.present === false)
      return emit(
        io,
        fail(
          "blocked",
          `no_release_workflow: ${workflow.why}, so --wait has no release workflow to watch; nothing was ${stopped ? "pushed" : "tagged"}`,
          {
            unblock: `workit release tag ${tag}  # without --wait (after: workit ci wait --branch ${plan.production}, while its CI runs); then publish the forge release from the changelog: workit git push --release ${tag}`,
            data: { ...plan, reason: "no_release_workflow", step: "workflow" },
          },
        ),
      );
    if (workflow.present === false)
      notes.push(
        `${workflow.why}: no release workflow publishes the forge release; publish it from the changelog: workit git push --release ${tag}`,
      );
  }
  if (stopped)
    notes.push(`${tag} was already made by a run that stopped; this run goes on from it`);
  else if (resolved) {
    const trunk = `${plan.remote}/${plan.production}`;
    const connected = { data: resolved };
    const forge = resolved.forge;
    const trunkCi = workspaceTrunkCi(io.cwd).mode;
    // --wait: pending (or not yet reported) CI on the target is waited out first.
    const read =
      wait && !dryRun
        ? await progressFor(io).run(
            `Waiting for CI on ${trunk}`,
            async () => {
              // The checkout makes an empty set past the grace read CI presence, as ci wait --branch does (#1003).
              const polled = await pollBranchChecks(connected.data, plan.production, {
                sha: plan.target,
                started,
                deadline,
                intervalMs,
                cwd: io.cwd,
              });
              return polled.ok
                ? {
                    ok: true as const,
                    data: { checks: polled.data.checks, presence: polled.data.ci ?? null },
                  }
                : polled;
            },
            (r) => (r.ok ? "done" : "failed"),
          )
        : progressFor(io).runSync(
            `Reading CI on ${trunk}`,
            () => {
              const once = forge.branchChecks(plan.production);
              if (!once.ok) return once;
              const presence =
                trunkCi === "if-present" && once.data.checks.length === 0
                  ? trunkCiPresence(io.cwd, connected.data, plan, forgeDeps.now())
                  : null;
              return { ok: true as const, data: { checks: once.data, presence } };
            },
            (r) => (r.ok ? "done" : "failed"),
          );
    if (!read.ok) return forgeFail(io, read, { tag, step: "ci" });
    const checks = { data: read.data.checks };
    const rerun = [
      `workit release tag ${tag}`,
      ...(["at", "timeout", "interval"] as const).flatMap((name) =>
        flags.values[name] ? [`--${name} ${flags.values[name]}`] : [],
      ),
    ].join(" ");
    const verdict = releaseCiVerdict(checks.data, plan, rerun, {
      mode: trunkCi,
      presence: read.data.presence,
      releaseWorkflow: workflow?.present !== false,
      workspace: workspaceChangelog(io.cwd).workspace,
    });
    if (!verdict.green)
      return emit(
        io,
        fail("blocked", `${verdict.error}; nothing was tagged`, {
          unblock: verdict.unblock,
          data: { ...plan, reason: verdict.reason, checks: checks.data.checks, step: "ci" },
        }),
      );
    ci = { passing: verdict.passing };
    if (verdict.noCi) notes.push(verdict.noCi);
  }
  const steps = [
    ...(decision.mode === "review"
      ? [
          `release notes of ${plan.version}: the user approved the current draft (releaseNotes review)`,
        ]
      : []),
    `tag ${tag} (annotated) on ${plan.at} (${short(plan.target)}); ${stopped ? "already made" : "no local branch moves"}`,
    `push ${tag} (workit git push --release; remote tip verified)`,
    wait
      ? `wait for the release workflow on ${tag} and verify the forge release`
      : workflow?.present === false
        ? `no release workflow runs on ${tag}: publish the forge release with workit git push --release ${tag}`
        : "the release workflow on the tag publishes the forge release (--wait watches it)",
  ];
  if (dryRun)
    return emit(io, ok({ ...plan, ci, releaseNotes: decision.mode, steps, notes }), () => [
      `release tag ${tag}${ci ? ` (CI green on ${short(plan.target)}: ${ci.passing} passing)` : ""}:`,
      ...steps.map((step) => `  todo  ${step}`),
      ...notes.map((note) => `note: ${note}`),
    ]);
  const actor = actorFromEnv(io.env);
  if (!stopped)
    recordStep(io.cwd, actor, "tag", "started", { tag, head: plan.target, at: plan.at });
  const tagged = stopped
    ? restoreTag(io.cwd, tag, plan.remote)
    : createReleaseTag(io.cwd, plan, actor);
  if (!tagged.ok) return forgeFail(io, tagged, { tag, step: "tag" });
  // Recorded before it is sent: a run that stops here cannot say the remote never had it.
  recordStep(io.cwd, actor, "push", "started", { tag, head: plan.target });
  const pushed = await progressFor(io).run(
    `Pushing ${tag}`,
    () => pushTag(tag, { name: plan.remote, branch: plan.production }),
    (r) => (r.ok ? "done" : "failed"),
  );
  if (pushed.ok) recordStep(io.cwd, actor, "push", "done", { tag });
  else pushRefused(io.cwd, actor, { tag, remote: plan.remote, error: String(pushed.error) });
  if (!pushed.ok) {
    // A stopped run's tag stays: dropped, the next run would tag the new tip.
    const dropped = !stopped && dropReleaseTag(io.cwd, plan);
    return emit(io, {
      ...pushed,
      ...(dropped
        ? {
            error: `${pushed.error}; deleted the local tag ${tag} this run made (the remote never had it), so a rerun can tag again`,
            unblock: `fix what the push refused, then rerun: workit release tag ${tag}`,
          }
        : { unblock: pushed.unblock ?? `workit release tag ${tag}  # goes on from the tag` }),
      data: { ...pushed.data, step: "push", ...(dropped ? { untagged: tag } : {}) },
    });
  }
  const verified = verifyReleased(
    io.cwd,
    { tag, sha: plan.target, remote: plan.remote, actor },
    forgeDeps.npm,
  );
  if (!verified.ok) return forgeFail(io, verified, { tag, step: "verify" });
  if (!verified.data.delivered)
    return emit(
      io,
      fail(
        "failed",
        `release_unverified: ${tag} is not on ${plan.remote} at ${short(plan.target)}`,
        {
          data: { tag, step: "verify", report: verified.data },
        },
      ),
    );
  let forgeRelease: { url: string | null; runs: WorkflowRun[] } | null = null;
  if (wait && resolved) {
    const waited = await waitForRelease(io, resolved, tag, deadline, intervalMs);
    if (!waited.ok) return emit(io, waited.envelope);
    forgeRelease = { url: waited.release.url, runs: waited.runs };
    appendObserved(io.cwd, {
      type: "release.forge_released",
      actor,
      version: plan.version,
      tag,
      url: waited.release.url,
      created: false,
    });
  } else if (wait) notes.push("--wait needs a forge remote: nothing to watch");
  recordStep(io.cwd, actor, "tag", "done", { tag });
  return emit(io, ok({ ...plan, ci, push: pushed.data, forgeRelease, notes }), () => [
    `tagged ${tag} on ${plan.at} (${short(plan.target)}) and pushed it to ${plan.remote}; remote tag verified; no local branch moved`,
    ...(forgeRelease
      ? [
          `release workflow passed and the forge release ${tag} exists${forgeRelease.url ? `: ${forgeRelease.url}` : ""}`,
        ]
      : wait || workflow?.present === false
        ? []
        : [`next: the release workflow on ${tag} publishes the forge release (--wait watches it)`]),
    ...notes.map((note) => `note: ${note}`),
  ]);
}

/**
 * `workit release tag <vX.Y.Z> --float-major` (#1015, #650): under the
 * release grant, move only the floating major (`v1`) on the trunk's push
 * remote to the released vX.Y.Z, leased on its old value, verified and
 * recorded as one `release.float_major` row. Never a forge release.
 */
function floatMajor(io: Io, tag: string, dryRun: boolean): number {
  // The grant first: nothing is fetched or read for a workspace that never allowed a release.
  const parsed = releaseTagVersion(io.cwd, tag);
  if (!parsed.ok) return forgeFail(io, parsed);
  const release = requireGrant(io.cwd, "release");
  if (!release.allowed) return blocked(io, release, { tag });
  const planned = progressFor(io).runSync(
    `Checking that ${tag} is released on the trunk`,
    () => planFloatMajor(io.cwd, { tag }),
    (r) => (r.ok ? "done" : "failed"),
  );
  if (!planned.ok) return forgeFail(io, planned, { tag });
  const { rawUrl, previous, ...plan } = planned.data;
  const scoped = requireGrant(io.cwd, "release", { target: () => pushTarget(io.cwd, plan.remote) });
  if (!scoped.allowed) return blocked(io, scoped, { tag });
  const from = previous?.commit ?? null;
  const data = { ...plan, from, to: plan.target, moved: from !== plan.target };
  const was = from ? `from ${short(from)}` : "(new)";
  if (dryRun || !data.moved)
    return emit(io, ok({ ...data, moved: false, ...(dryRun ? { dryRun: true } : {}) }), () =>
      data.moved
        ? `release tag ${tag} --float-major: would move ${plan.alias} on ${plan.remote} ${was} to ${short(plan.target)}; no forge release`
        : `${plan.alias} on ${plan.remote} is already at ${tag} (${short(plan.target)}); nothing moved`,
    );
  const moved = progressFor(io).runSync(
    `Moving ${plan.alias} to ${tag}`,
    () =>
      moveAliasTag(io.cwd, {
        remote: plan.remote,
        rawUrl,
        alias: plan.alias,
        target: plan.target,
        previous: previous?.sha ?? null,
      }),
    (r) => (r.ok ? "done" : "failed"),
  );
  if (!moved.ok) return forgeFail(io, moved, { tag, alias: plan.alias });
  appendObserved(io.cwd, {
    type: "release.float_major",
    actor: actorFromEnv(io.env),
    tag: plan.alias,
    release: tag,
    version: plan.version,
    remote: plan.remote,
    from,
    to: plan.target,
    grant: scoped.source,
  });
  return emit(io, ok(data), () => [
    `moved ${plan.alias} on ${plan.remote} ${was} to ${tag} (${short(plan.target)}); remote tag verified; no forge release`,
  ]);
}

/** Whether the newest publish of the draft `tag` got as far as its ledger row. */
function publishRecorded(cwd: string, tag: string): boolean {
  const ledger = readLedger(cwd);
  if (!ledger.ok) return false;
  const last = ledger.value.rows.findLast(
    (row) =>
      row.tag === tag &&
      (row.type === "release.draft_started" || row.type === "release.draft_published"),
  );
  return last?.type === "release.draft_published";
}

/**
 * `workit release publish --draft <tag> [--latest] [--wait]` (#1011): under
 * the release grant, publish the tested draft forge release of a tag on the
 * remote trunk (Latest only with --latest), recorded as one
 * `release.draft_published` row; --wait watches the workflow publishing
 * starts (`on: release`) and verifies the tag. GitHub only.
 */
export async function publishDraft(
  io: Io,
  tag: string,
  options: { latest: boolean; wait: boolean; timeoutMs: number; intervalMs: number },
): Promise<number> {
  // The grant first: nothing is fetched or read for a workspace that never allowed a release.
  const parsed = releaseTagVersion(io.cwd, tag);
  if (!parsed.ok) return forgeFail(io, parsed);
  const release = requireGrant(io.cwd, "release");
  if (!release.allowed) return blocked(io, release, { tag });
  const deadline = forgeDeps.now() + options.timeoutMs;
  if (options.wait)
    announce(
      io,
      `release publish --draft ${tag} --wait waits for the workflow publishing starts, up to ${Math.round(options.timeoutMs / 60_000)}m; ${BACKGROUND_HINT}`,
    );
  // The forge of the trunk's push remote: the one the tag is read from.
  const connected = connect(io, parsed.data.production);
  if (!connected.ok) return forgeFail(io, connected, { tag });
  const resolved = connected.data;
  const scoped = requireGrant(io.cwd, "release", {
    target: () => pushTarget(io.cwd, resolved.remote),
  });
  if (!scoped.allowed) return blocked(io, scoped, { tag });
  const planned = progressFor(io).runSync(
    `Checking that ${tag} is on the trunk and its release is a draft`,
    () => {
      const plan = planPublishDraft(io.cwd, tag);
      if (!plan.ok) return plan;
      const draft = findDraftRelease(resolved, tag);
      if (draft.ok) return { ok: true as const, data: { plan: plan.data, draft: draft.data } };
      // Published by a run of this same call that stopped before it said so.
      const stopped = unfinishedStep(io.cwd, "draft", { tag });
      if (
        !draft.error.startsWith("not_a_draft") ||
        stopped?.head !== plan.data.sha ||
        stopped.latest !== options.latest
      )
        return draft;
      const live = readReleaseBody(resolved, tag);
      if (!live.ok) return live;
      return live.data
        ? { ok: true as const, data: { plan: plan.data, draft: null, url: live.data.url } }
        : draft;
    },
    (r) => (r.ok ? "done" : "failed"),
  );
  if (!planned.ok) return forgeFail(io, planned, { tag });
  const { plan, draft } = planned.data;
  const actor = actorFromEnv(io.env);
  if (draft)
    recordStep(io.cwd, actor, "draft", "started", { tag, head: plan.sha, latest: options.latest });
  const published = draft
    ? publishDraftRelease(resolved, tag, draft, options.latest)
    : { ok: true as const, data: { url: planned.data.url } };
  if (!published.ok) return forgeFail(io, published, { tag, step: "publish" });
  // One row per publish: a run that stopped in --wait had recorded it.
  if (draft || !publishRecorded(io.cwd, tag))
    appendObserved(io.cwd, {
      type: "release.draft_published",
      actor,
      version: plan.version,
      tag,
      sha: plan.sha,
      url: published.data.url,
      latest: options.latest,
      grant: scoped.source,
    });
  const next = `workit verify-delivery release --tag ${tag} --published`;
  const data = { ...plan, url: published.data.url, latest: options.latest, next };
  const said = `published the draft release ${tag} (${short(plan.sha)} on ${plan.remote}/${plan.production})${options.latest ? " as Latest" : ""}${published.data.url ? `: ${published.data.url}` : ""}`;
  const done = () => recordStep(io.cwd, actor, "draft", "done", { tag });
  if (!options.wait) {
    done();
    return emit(io, ok(data), () => [said, `next: ${next}`]);
  }
  const waited = await waitForRelease(io, resolved, tag, deadline, options.intervalMs, true);
  if (!waited.ok) return emit(io, waited.envelope);
  // What verify-delivery --published observes: the tag on the remote and its published release.
  const verified = verifyReleased(
    io.cwd,
    {
      tag,
      sha: plan.sha,
      remote: plan.remote,
      release: (name) => readReleaseBody(resolved, name),
      actor,
    },
    forgeDeps.npm,
  );
  if (!verified.ok) return forgeFail(io, verified, { tag, step: "verify" });
  if (!verified.data.delivered)
    return emit(
      io,
      fail(
        "failed",
        `release_unverified: ${verified.data.observations
          .filter((entry) => !entry.ok)
          .map((entry) => entry.note ?? `${entry.kind} is ${entry.observed ?? "absent"}`)
          .join("; ")}`,
        { data: { tag, step: "verify", report: verified.data } },
      ),
    );
  done();
  return emit(io, ok({ ...data, runs: waited.runs }), () => [
    said,
    `the workflow publishing started passed: ${waited.runs.map((entry) => `${entry.name} (run ${entry.id})`).join(", ")}`,
  ]);
}

/**
 * `workit release notes edit <tag> --from-changelog`: put the version's
 * changelog section at the top of the published release's body, between
 * Workit's markers (replacing an earlier one), under the release grant.
 * Running it twice changes nothing the second time.
 */
export async function notesEdit(argv: string[], io: Io): Promise<number> {
  const flags = parseFlags(argv, { "from-changelog": "boolean" });
  if (typeof flags === "string") return usage(io, flags, NOTES_EDIT_USAGE);
  if (flags.positionals.length !== 1)
    return usage(
      io,
      flags.positionals.length ? `unexpected argument ${flags.positionals[1]}` : "missing <tag>",
      NOTES_EDIT_USAGE,
    );
  if (!flags.booleans.has("from-changelog"))
    return usage(io, "name the source: --from-changelog", NOTES_EDIT_USAGE);
  const tag = flags.positionals[0];
  const parsed = releaseTagVersion(io.cwd, tag);
  if (!parsed.ok) return forgeFail(io, parsed);
  const release = requireGrant(io.cwd, "release");
  if (!release.allowed) return blocked(io, release, { tag });
  const lookup = tagChangelogSection(io.cwd, tag, parsed.data.version);
  if (!lookup.ok) return forgeFail(io, lookup, { tag });
  const found = lookup.data;
  if (!found)
    return emit(
      io,
      fail(
        "blocked",
        `changelog_section_missing: no "## [${parsed.data.version}]" section in the changelog at ${tag} or on the trunk; nothing was edited`,
        {
          unblock: `add the "## [${parsed.data.version}]" section to the changelog through a PR, then rerun: workit release notes edit ${tag} --from-changelog`,
          data: { tag, reason: "changelog_section_missing" },
        },
      ),
    );
  // The forge of the trunk's push remote: the one the tag was read from.
  const connected = connect(io, parsed.data.production);
  if (!connected.ok) return forgeFail(io, connected, { tag });
  const resolved = connected.data;
  const scoped = requireGrant(io.cwd, "release", {
    target: () => pushTarget(io.cwd, resolved.remote),
  });
  if (!scoped.allowed) return blocked(io, scoped, { tag });
  const current = readReleaseBody(resolved, tag);
  if (!current.ok) return forgeFail(io, current, { tag });
  if (!current.data)
    return emit(
      io,
      fail("not_found", `the forge has no published release ${tag}; nothing was edited`, {
        unblock: `rerun once the release workflow on ${tag} published it: workit release notes edit ${tag} --from-changelog`,
        data: { tag },
      }),
    );
  const merged = mergeReleaseBody(current.data.body, tag, changelogBlock(tag, found.section));
  if (!merged.ok) return forgeFail(io, merged, { tag });
  const body = merged.data;
  const changed = body !== current.data.body;
  if (changed) {
    const written = writeReleaseBody(resolved, tag, current.data, body);
    if (!written.ok) return forgeFail(io, written, { tag });
    appendObserved(io.cwd, {
      type: "release.notes_edited",
      actor: actorFromEnv(io.env),
      version: parsed.data.version,
      tag,
      source: found.ref,
      url: current.data.url,
    });
  }
  return emit(io, ok({ tag, changed, source: found.ref, url: current.data.url, body }), () => [
    changed
      ? `release ${tag}: its body now starts with the ${parsed.data.version} changelog section (from ${found.ref})${current.data?.url ? `: ${current.data.url}` : ""}`
      : `release ${tag} already starts with the ${parsed.data.version} changelog section; nothing changed`,
  ]);
}
