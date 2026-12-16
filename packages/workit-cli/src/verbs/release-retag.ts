// `workit release retag <tag> <sha>|--head` (#1197): move a published
// release tag that went out on the wrong commit. The user approves it at
// their own terminal (they type the tag); an agent's shell, a host mode no
// person sees or a missing terminal is refused with the exact command to ask
// the user to run. Then the local and remote tag move (leased on the value
// read), the forge release is re-pointed (GitHub; GitLab is reported) and
// one `release.retagged` row records the old and new commit.
import { INLINE_UNASKED_ENV } from "@workit-dev/core/src/approvals/store";
import { UNSAFE_TEXT } from "@workit-dev/core/src/approvals/inline";
import { moveReleaseTag } from "@workit-dev/core/src/git/ops";
import { planRetag, repointForgeRelease } from "@workit-dev/core/src/git/release-retag";
import { parseRemoteUrl } from "@workit-dev/core/src/git/rev";
import { actorFromEnv, appendObserved } from "@workit-dev/core/src/ledger";
import { shellQuote } from "../install/paths";
import { emit, fail, ok, type Io } from "../output";
import { askOrCancel, cancelled } from "../prompt";
import { progressFor } from "../progress";
import { agentMarker, type GrantDeps } from "./grant";
import { connect, forgeFail, parseFlags, usage } from "./forge-common";

export const RETAG_USAGE = "workit release retag <tag> <sha>|--head [--json]";

const short = (sha: string): string => sha.slice(0, 12);

/** `value` as one word of a suggested command: shell-quoted, or `placeholder` when unsafe. */
const word = (value: string, placeholder: string): string =>
  UNSAFE_TEXT.test(value) ? placeholder : shellQuote(value);

export async function releaseRetag(argv: string[], io: Io, deps: GrantDeps): Promise<number> {
  const flags = parseFlags(argv, { head: "boolean" });
  if (typeof flags === "string") return usage(io, flags, RETAG_USAGE);
  const [tag, sha, ...extra] = flags.positionals;
  const head = flags.booleans.has("head");
  if (!tag || extra.length)
    return usage(io, tag ? "too many arguments" : "missing <tag>", RETAG_USAGE);
  if (head === Boolean(sha))
    return usage(
      io,
      head ? "pass <sha> or --head, not both" : "name the commit: <sha> or --head",
      RETAG_USAGE,
    );
  const planned = progressFor(io).runSync(
    `Checking that ${tag} is published and the commit is on its release branch`,
    () => planRetag(io.cwd, { tag, target: sha ?? "HEAD" }),
    (r) => (r.ok ? "done" : "failed"),
  );
  if (!planned.ok) return forgeFail(io, planned, { tag });
  const { rawUrl, previous, message, ...plan } = planned.data;
  const data = { ...plan, annotated: message !== null };
  if (plan.from === plan.to)
    return emit(io, ok({ ...data, moved: false }), () => [
      `${tag} on ${plan.remote} is already at ${short(plan.to)}; nothing moved`,
    ]);
  // The user's own yes: only a person at a terminal outside an agent host.
  const command = `workit release retag ${word(tag, "<tag>")} ${plan.to}`;
  const agent = agentMarker(io.env);
  const unasked = io.env[INLINE_UNASKED_ENV];
  if (unasked || agent || !deps.interactive()) {
    const why = unasked
      ? `the host ran this call in ${unasked.startsWith("sdk") ? `the ${unasked} entrypoint` : `${unasked} mode`}, where no person sees a prompt`
      : agent
        ? `this shell belongs to an agent (${agent} is set), and moving a published release tag needs the user's own yes`
        : "there is no interactive terminal";
    return emit(
      io,
      fail(
        "blocked",
        `approval_refused: nothing moved; ${tag} stays at ${short(plan.from)} on ${plan.remote}: ${why}`,
        {
          unblock: `ask the user to run in a terminal outside the agent host: ${command}`,
          data: { reason: "approval_refused", ...data },
        },
      ),
    );
  }
  const answer = await askOrCancel(io, () =>
    deps.ask(
      `Move the published release tag ${tag} on ${plan.remote} from ${short(plan.from)} to ${short(plan.to)} and re-point its forge release? Type the tag to confirm: `,
    ),
  );
  if (answer === null) return cancelled(io);
  if (answer.trim() !== tag)
    return emit(io, fail("blocked", `retag not approved; ${tag} stays at ${short(plan.from)}`));
  const moved = progressFor(io).runSync(
    `Moving ${tag} to ${short(plan.to)}`,
    () =>
      moveReleaseTag(io.cwd, {
        remote: plan.remote,
        rawUrl,
        tag,
        target: plan.to,
        previous,
        message,
      }),
    (r) => (r.ok ? "done" : "failed"),
  );
  if (!moved.ok) return forgeFail(io, moved, { tag });
  // A local path remote has no forge; elsewhere the release follows the tag.
  const local = parseRemoteUrl(rawUrl)?.protocol === "file";
  let forge: { repointed: boolean; url: string | null; note: string | null; error?: string };
  if (local)
    forge = {
      repointed: false,
      url: null,
      note: "the push remote is a local path: no forge release",
    };
  else {
    const connected = connect(io, plan.production);
    const repointed = connected.ok ? repointForgeRelease(connected.data, tag, plan.to) : connected;
    forge = repointed.ok
      ? repointed.data
      : {
          repointed: false,
          url: null,
          note: `the tag moved, but its forge release was not re-pointed: ${repointed.error}`,
          error: repointed.error,
        };
  }
  appendObserved(io.cwd, {
    type: "release.retagged",
    actor: actorFromEnv(io.env),
    tag,
    version: plan.version,
    remote: plan.remote,
    from: plan.from,
    to: plan.to,
    forgeRepointed: forge.repointed,
    via: "terminal",
  });
  const result = { ...data, moved: true, forge };
  const said = `moved ${tag} on ${plan.remote} from ${short(plan.from)} to ${short(plan.to)}; remote tag verified`;
  if (forge.error)
    return emit(
      io,
      fail("failed", `${said}; ${forge.note}`, {
        unblock: `re-point the release ${tag} on the forge to ${plan.to} by hand (the tag already moved, so a rerun changes nothing)`,
        data: result,
      }),
    );
  return emit(io, ok(result), () => [
    `${said}${forge.repointed ? `; forge release re-pointed${forge.url ? `: ${forge.url}` : ""}` : ""}`,
    ...(forge.note ? [`note: ${forge.note}`] : []),
  ]);
}
