// `workit grant` (design §4.2 S16; D4, D15, D18): show and change the
// per-workspace autonomy grants in $HOME/.config/workit/workspaces.json.
//
//   workit grant show [<workspace>] [--all] [--json]
//   workit grant set <workspace> <kind>=<true|false|verified> [<kind>=<value>…]
//   workit grant unset <workspace> <kind> [<kind>…]
//
// `defaultEndpoint=commit|pr|green|merged` sets where an unnamed request stops
// (skills read it); any step up commit < pr < green < merged is a raise, like
// any grant. `merged` only takes effect with the merge grant: show reports the
// configured and the effective endpoint. `verification=proportional|self|independent`
// sets what a behavior change needs (S17, #333): any step down independent >
// self > proportional is a raise (it lets the author verify its own work, or
// lets the review lane ask for less). Unset means proportional.
//
// Raising a grant (anything that lets an agent deliver more) needs the user at
// an interactive terminal who answers y to confirm; an agent's shell, and T3
// Code's terminal, which looks like one, asks them in a window of the system
// (person-window.ts); a headless call, or one without a screen, is refused with
// the command to hand to the user. Lowering
// is always allowed, so an agent can tighten its own ceiling. Grants are never
// read from a repository file, and no MCP or host tool can set them.
//
// Limit (D18): this keeps an honest agent from raising its own grants. It is
// not a sandbox: an agent that allocates a pseudo-terminal, scrubs the agent
// markers below or writes the file itself can get past it. The host's own
// permission prompt (deny or ask on `workit grant set` and on edits under
// ~/.config/workit) is the hard boundary.
//
// A write reseals workspaces.json.seal (#819) at the user's terminal when the
// seal matched before, and anywhere when it only lowers the sealed values;
// otherwise the terminal shows the change and offers to seal, and the output
// names `workit workspace seal` (autonomy.ts sealAfterWrite).
import { WINDOW_STEP, personLine } from "@workit-dev/core/src/core/person-command";
import { isDeepStrictEqual } from "node:util";
import {
  DEFAULT_ENDPOINT,
  DEFAULT_ENDPOINTS,
  DEFAULT_GRANTS,
  DEFAULT_VERIFICATION,
  VERIFICATION_MODES,
  VERIFICATION_STRICTNESS,
  GRANT_KINDS,
  isDefaultEndpoint,
  endpointMismatch,
  isGrantKind,
  listGrants,
  matchedByRemote,
  matchedByText,
  raises,
  raisesEndpoint,
  remoteFindings,
  remotesClaimed,
  targetClaims,
  resolveAutonomy,
  planGrants,
  sealAccount,
  sealStatus,
  writeGrants,
  type DefaultEndpoint,
  type SealAfter,
  type EndpointView,
  type GrantKind,
  type GrantRow,
  type VerificationMode,
  type GrantValue,
  type Grants,
} from "@workit-dev/core/src/autonomy";
import {
  describeReleaseTracks,
  releaseTracksReport,
} from "@workit-dev/core/src/core/release-tracks";
import {
  describeReleasePackages,
  releasePackagesReport,
} from "@workit-dev/core/src/core/release-packages";
import { SEAL_COMMAND, type SealChange } from "@workit-dev/core/src/core/grant-seal";
import { pushTarget } from "@workit-dev/core/src/core/remotes";
import { roleModelIssues } from "@workit-dev/core/src/core/role-models";
import { withinCall } from "@workit-dev/core/src/git/facts";
import { pushRemoteName } from "@workit-dev/core/src/git/rev";
import {
  CHANGELOG_MODES,
  DEFAULT_CHANGELOG_PATH,
  DOCS_MODES,
  changelogPathsOf,
  prTemplateOf,
  isReleaseNotesMode,
  workspaceReleaseNotes,
  type ReleaseNotesMode,
  readWorkspacesResult,
  workspaceChangelog,
  workspacePrTemplate,
  type ChangelogMode,
  type DocsMode,
} from "@workit-dev/core/src/core/workspaces";
import { resolvePrTemplate } from "@workit-dev/core/src/core/pr-template";
import { isChangelogGlob, resolveChangelogPaths } from "@workit-dev/core/src/core/changelog-gate";
import { emit, fail, ok, type Io } from "../output";
import { askInWindow } from "../person-window";
import { GRANT_WORDS, sealWords } from "../person-window-words";
import { askLine, askOrCancel, cancelled, confirmKey } from "../prompt";
import { createStyle, type Style } from "../style";
import { agentMarker } from "../upgrade/agent-marker";
import { vcsView } from "./config-vcs";

const USAGE =
  "workit grant show [<workspace>] [--all] | grant set <workspace> <kind>=<true|false|verified>… [defaultEndpoint=commit|pr|green|merged] [verification=proportional|self|independent] | grant unset <workspace> <kind>…  (kinds: push, pr, merge, release, rerun, defaultEndpoint, verification)";

export { agentMarker };

export type GrantDeps = {
  /** True only for a person at a terminal: stdin and stdout are TTYs. */
  interactive: () => boolean;
  /** Ask one question on the terminal and return the typed line. */
  ask: (question: string) => Promise<string>;
  /** A scoped y/N on the terminal: true only for y (Enter declines). */
  confirm?: (question: string) => Promise<boolean>;
  /** The window for a shell that is no person's terminal (test seam). */
  window?: typeof askInWindow;
};

/** The y/N through `confirm`; a deps without it (a caller that only reads lines) answers by typing y. */
export const confirmWith = async (deps: GrantDeps, question: string): Promise<boolean> =>
  deps.confirm
    ? deps.confirm(question)
    : (await deps.ask(`${question} [y/N] `)).trim().toLowerCase() === "y";

/** A person's terminal: interactive when stdin and stdout are TTYs. */
export const terminalDeps: GrantDeps = {
  interactive: () => process.stdin.isTTY === true && process.stdout.isTTY === true,
  ask: (question) => askLine(question),
  confirm: (question) => confirmKey(question),
};

/** The user at an interactive terminal, outside an agent's shell. */
export const atTerminal = (io: Io, deps: GrantDeps): boolean =>
  deps.interactive() && !agentMarker(io.env);

/** The person's own terminal, not a shell of an agent that has lost its session id. */
export const byPerson = (io: Io, actor: { session: string | null }): boolean =>
  !actor.session && atTerminal(io, terminalDeps);

/**
 * What the window says of a write of authority. The caller gives the changes of
 * the whole write (core/grant-seal.ts writeChanges) and no lines of its own for
 * them, so none can be left out: one yes writes and seals all of them.
 */
export type AuthorityWindow = {
  title: string;
  holds: string;
  changes: readonly SealChange[];
  /** The workspace that `title` names. */
  subject?: string;
  /** What the changes mean, where their lines do not say it. */
  notes?: readonly string[];
};

/**
 * The person's yes to what only they decide: at their own terminal, else in a
 * window (`window`, left out where none may open). Returns where they said it,
 * or the exit code of the refusal.
 */
export async function personAllows(
  io: Io,
  deps: GrantDeps,
  ask: {
    /** The refusal, given what it says of an agent's shell. */
    refused: (agentShell: string) => string;
    /** The whole call, as it runs. */
    command: string;
    question: string;
    declined: string;
    window?: AuthorityWindow;
  },
): Promise<"terminal" | "window" | number> {
  if (atTerminal(io, deps)) {
    const answer = await askOrCancel(io, () => confirmWith(deps, ask.question));
    // Ctrl+C at the confirmation: a cancellation, not a failure; nothing written.
    if (answer === null) return cancelled(io);
    return answer ? "terminal" : emit(io, fail("blocked", ask.declined));
  }
  const { window } = ask;
  const answer = window
    ? await (deps.window ?? askInWindow)(
        io,
        {
          title: window.title,
          change: [...sealWords(window.changes, window.subject), ...(window.notes ?? [])],
          command: ask.command,
          holds: window.holds,
        },
        { interactive: deps.interactive() },
      )
    : ({ yes: false, why: null } as const);
  if (answer.yes) return "window";
  const agent = agentMarker(io.env);
  const refused = ask.refused(agent ? ` (this shell belongs to an agent: ${agent} is set)` : "");
  return emit(
    io,
    answer.why === null
      ? fail("blocked", refused, {
          unblock: `ask the user to run, in a terminal outside the agent host (not Claude Code's \`!\` prefix or an agent shell): ${ask.command}`,
        })
      : fail("blocked", `${refused}; ${answer.why}`, { unblock: answer.unblock }),
  );
}

/** workspaces.json is no longer what a verb judged: it wrote nothing and starts over (startOver). */
export class FileChanged extends Error {}

/**
 * Run a verb again when another writer changed the file after it was judged:
 * a raise or a gate is judged, and asked, on the file that is replaced. A
 * person is asked in at most two rounds. A verb prints only after its write.
 */
export const startOver = async (
  io: Io,
  deps: GrantDeps,
  verb: (deps: GrantDeps) => Promise<number>,
): Promise<number> => {
  let rounds = 0;
  for (let attempt = 1; ; attempt += 1) {
    let asked = false;
    const { ask, confirm, window = askInWindow } = deps;
    const noting =
      <T>(question: (text: string) => Promise<T>) =>
      (text: string): Promise<T> => {
        asked = true;
        return question(text);
      };
    try {
      return await verb({
        ...deps,
        ask: noting(ask),
        ...(confirm ? { confirm: noting(confirm) } : {}),
        window: (...args) => {
          asked = true;
          return window(...args);
        },
      });
    } catch (error) {
      if (!(error instanceof FileChanged)) throw error;
      if (asked) rounds += 1;
      if (rounds >= 2 || attempt >= 5)
        return emit(io, fail("failed", `${error.message}: the file keeps changing, run it again`));
    }
  }
};

export type SealOffer = "sealed" | "declined" | "cancelled" | "failed" | "skipped";

/**
 * At the user's terminal: show what sealing accepts (every authority field
 * the first time, else the change since the seal) and ask y/N. `skipped`
 * when the seal already matches, there is no account, or the file is invalid.
 */
export async function offerSeal(io: Io, deps: GrantDeps, intro: string): Promise<SealOffer> {
  const status = sealStatus();
  if (status.state === "no_account" || status.state === "valid" || status.error) return "skipped";
  const say = io.json ? io.stderr : io.stdout;
  say(`${intro}\n${status.diff.map((line) => `  ${line}`).join("\n")}\n`);
  const answer = await askOrCancel(io, () =>
    confirmWith(
      deps,
      "Seal these authority fields? Agents may then act on them; until then, anything above the last seal (or the D4 defaults) does not apply.",
    ),
  );
  if (answer === null) return "cancelled";
  if (!answer) return "declined";
  // Only what was shown: a file changed while the user was asked is not sealed.
  const sealed = sealAccount(status.entries);
  if (!sealed.ok) say(`seal not written: ${sealed.error}\n`);
  return sealed.ok ? "sealed" : "failed";
}

/**
 * After a write to the account's workspaces.json: at the user's terminal, a
 * write the seal did not accept by itself offers to seal (sealAfterWrite).
 */
export async function settleSeal(io: Io, deps: GrantDeps, seal: SealAfter): Promise<SealAfter> {
  if (seal !== "mismatch" || !atTerminal(io, deps)) return seal;
  const offered = await offerSeal(
    io,
    deps,
    "workspaces.json is not sealed as it is now, so its authority fields do not all apply yet. Sealing accepts:",
  );
  return offered === "sealed" ? "resealed" : seal;
}

/** What a write left of the seal, for a verb's output. */
export const sealLines = (seal: SealAfter): string[] =>
  seal === "resealed"
    ? ["  sealed: the authority fields above apply"]
    : seal === "mismatch"
      ? [
          `  not sealed: a raise here applies only once the user seals it; if they want that, ${WINDOW_STEP}: ${SEAL_COMMAND}`,
        ]
      : [];

/** What the window says of a raise. */
type Raised = { kind: string; from: string; value: string };
const windowOf = (
  workspace: string,
  raised: readonly Raised[],
  changes: readonly SealChange[],
): AuthorityWindow => {
  const [only] = raised;
  const named = raised.length === 1 && only && isGrantKind(only.kind) ? only.kind : null;
  return {
    title: `allow ${named ? GRANT_WORDS[named][0] : "more"} in ${workspace}?`,
    changes,
    subject: workspace,
    holds: "This stays allowed until you turn it off.",
  };
};

const parseValue = (raw: string): GrantValue | null =>
  raw === "true" || raw === "yes" || raw === "on"
    ? true
    : raw === "false" || raw === "no" || raw === "off"
      ? false
      : raw === "verified"
        ? "verified"
        : null;

const STOPS_AT: Record<DefaultEndpoint, string> = {
  commit: "a local commit",
  pr: "an opened PR",
  green: "a merge-ready PR: CI green, threads resolved, verified; never merged",
  merged: "a merged PR (workit pr merge)",
};

/** `merged (effective: green, merge grant missing)`; just the name when they agree. */
const endpointLabel = (view: EndpointView): string =>
  view.effectiveEndpoint === view.defaultEndpoint
    ? view.defaultEndpoint
    : `${view.defaultEndpoint} (effective: ${view.effectiveEndpoint}${view.endpointReason ? `, ${view.endpointReason}` : ""})`;

const VERIFICATION_TEXT: Record<VerificationMode, string> = {
  proportional:
    "the review lane from the diff decides: none needs no verdict, self the author's --self verdict, focused and full a non-author verdict, also to merge",
  self: "a normal-risk behavior change needs a passing check and the author's --self verdict, shown as self-reviewed; merge needs a non-author verdict",
  independent: "a normal-risk behavior change needs a non-author verdict",
};

/** How a grant row moved in one `grant set`: raised, lowered or untouched. */
export type Mark = "raise" | "lower" | "same";
type Marks = Partial<Record<string, Mark>>;
const paintMark = (style: Style, mark: Mark | undefined): ((text: string) => string) =>
  mark === "raise" ? style.raise : mark === "lower" ? style.lower : style.dim;

const describe = (
  grants: Grants,
  configured: readonly GrantKind[],
  endpoint: EndpointView,
  verification: VerificationMode,
  style: Style = createStyle(),
  marks?: Marks,
): string[] => {
  // With marks (a change), the rows that moved stand out and the rest recede.
  const row = (key: string, plain: (bold: (text: string) => string) => string): string =>
    marks === undefined
      ? plain(style.bold)
      : marks[key] === "same" || marks[key] === undefined
        ? style.dim(plain((text) => text))
        : paintMark(style, marks[key])(plain(style.bold));
  return [
    ...GRANT_KINDS.map((kind) =>
      row(
        kind,
        (bold) =>
          `  ${bold(kind.padEnd(8))}${String(grants[kind]).padEnd(10)}${configured.includes(kind) ? "configured" : "default"}${kind === "release" ? " (workit git push --release: git-flow main and develop, landed release tags)" : ""}`,
      ),
    ),
    row(
      "defaultEndpoint",
      (bold) =>
        `  ${bold("default endpoint")}: ${endpointLabel(endpoint)} (an unnamed request stops at ${STOPS_AT[endpoint.effectiveEndpoint]})`,
    ),
    ...(endpoint.endpointIssue ? [`  note: ${endpoint.endpointIssue}`] : []),
    row(
      "verification",
      (bold) => `  ${bold("verification")}: ${verification} (${VERIFICATION_TEXT[verification]})`,
    ),
  ];
};

const CHANGELOG_TEXT: Record<ChangelogMode, string> = {
  off: "no changelog step",
  update:
    "a user-facing PR adds an Unreleased entry to an existing CHANGELOG.md before workit pr create",
  create:
    "a user-facing PR adds an Unreleased entry before workit pr create, creating CHANGELOG.md if missing",
};

/** The files a glob `changelogPath` matches in this checkout, or "" when every path is plain. */
const resolvedHere = (cwd: string, paths: string[]): string => {
  if (!paths.some(isChangelogGlob)) return "";
  const files = resolveChangelogPaths(cwd, paths);
  return `; here: ${files.length ? files.join(", ") : "no tracked file matches"}`;
};

/** The changelog and docs steps before a PR opens (`workit workspace set` changes them). */
const describeSteps = (
  changelog: ChangelogMode,
  docs: DocsMode,
  paths: string[],
  here = "",
): string[] => [
  `  changelog: ${changelog} (${CHANGELOG_TEXT[changelog]})`,
  ...(changelog !== "off" || paths.join() !== DEFAULT_CHANGELOG_PATH
    ? [`  changelog file: ${paths.join(", ")}${here}`]
    : []),
  `  docs: ${docs} (${docs === "off" ? "no docs refresh step" : "a user-facing PR updates the docs its diff made false"})`,
];

const PR_TEMPLATE_TEXT: Record<string, string> = {
  auto: "the repo's GitHub/GitLab PR template, checked by workit pr create; without one, Workit's as a suggestion",
  repo: "the repo's GitHub/GitLab PR template; workit pr create refuses without one",
  workit: "Workit's Proof, Not tried",
};

const RELEASE_NOTES_TEXT: Record<ReleaseNotesMode, string> = {
  auto: "workit release finish publishes the draft, else notes built from the changelog section",
  off: "workit release finish creates no forge release",
  review:
    "workit release finish refuses until the user approves the draft: workit release notes approve <version>",
};

/** The release notes line: the workspace's mode and each release track that overrides it. */
const describeReleaseNotes = (
  mode: ReleaseNotesMode,
  tracks: Record<string, ReleaseNotesMode>,
): string =>
  `  release notes: ${mode} (${RELEASE_NOTES_TEXT[mode]})${Object.entries(tracks)
    .map(([name, own]) => `; track ${name}: ${own}`)
    .join("")}`;

/** The PR description template line: the setting, and the file it picks when known. */
const describePrTemplate = (setting: string, picked?: string): string =>
  `  pr template: ${setting} (${PR_TEMPLATE_TEXT[setting] ?? "this repo file"}${
    picked ? `; here: ${picked}` : ""
  }; workit pr template prints it)`;

/** An entry's own changelog and docs steps; a value this version does not know reads as off. */
const ownSteps = (
  entry: unknown,
): {
  changelog: ChangelogMode;
  docs: DocsMode;
  changelogPaths: string[];
  prTemplate: string;
  releaseNotes: ReleaseNotesMode;
  releaseNotesTracks: Record<string, ReleaseNotesMode>;
} => {
  const own = (entry ?? {}) as {
    changelog?: unknown;
    docs?: unknown;
    changelogPath?: unknown;
    prTemplate?: unknown;
    releaseNotes?: unknown;
    releaseTracks?: unknown;
  };
  const tracks =
    own.releaseTracks && typeof own.releaseTracks === "object"
      ? (own.releaseTracks as Record<string, { releaseNotes?: unknown } | null>)
      : {};
  return {
    releaseNotes: isReleaseNotesMode(own.releaseNotes) ? own.releaseNotes : "auto",
    releaseNotesTracks: Object.fromEntries(
      Object.entries(tracks).flatMap(([name, track]) =>
        isReleaseNotesMode(track?.releaseNotes) ? [[name, track.releaseNotes]] : [],
      ),
    ),
    prTemplate: prTemplateOf(own.prTemplate) ?? "auto",
    changelog: CHANGELOG_MODES.find((mode) => mode === own.changelog) ?? "off",
    docs: DOCS_MODES.find((mode) => mode === own.docs) ?? "off",
    changelogPaths: (own.changelogPath === undefined
      ? null
      : changelogPathsOf(own.changelogPath)) ?? [DEFAULT_CHANGELOG_PATH],
  };
};

function show(argv: string[], io: Io): number {
  return withinCall(() => showInCall(argv, io));
}

function showInCall(argv: string[], io: Io): number {
  const all = argv.includes("--all");
  const named = argv.filter((arg) => !arg.startsWith("--"));
  if (named.length > 1) return usage(io, `unexpected argument ${named[1]}`);
  if (all || named.length === 1) {
    const listed = listGrants();
    if (listed.error) return emit(io, fail("invalid_input", listed.error));
    const raw = readWorkspacesResult().entries;
    const rows = (
      named.length
        ? listed.workspaces.filter((entry) => entry.name === named[0])
        : listed.workspaces
    ).map((entry) => ({
      ...entry,
      ...ownSteps(raw.find((item) => item.name === entry.name)),
    }));
    if (named.length && rows.length === 0)
      return emit(io, fail("not_found", `no workspace named "${named[0]}" in ${listed.path}`));
    const style = createStyle({ stream: io.terminals?.stdout, env: io.env, json: io.json });
    return emit(io, ok({ path: listed.path, defaults: DEFAULT_GRANTS, workspaces: rows }), () =>
      rows.flatMap((entry) => [
        `${style.bold(entry.name)} ${style.dim(`(${entry.glob})`)}`,
        ...describe(entry.grants, entry.configured, entry, entry.verification, style),
        ...describeSteps(entry.changelog, entry.docs, entry.changelogPaths),
        describePrTemplate(entry.prTemplate),
        describeReleaseNotes(entry.releaseNotes, entry.releaseNotesTracks),
        ...(endpointMismatch({ ...entry, workspace: entry.name })
          ? [`note: ${endpointMismatch({ ...entry, workspace: entry.name })}`]
          : []),
      ]),
    );
  }
  // Where a push from here goes, and which entry's remotes cap it (#549).
  // Only when some workspace claims remotes: no extra git otherwise.
  const pushRemote = remotesClaimed() ? pushRemoteName(io.cwd) : null;
  const target = pushRemote ? pushTarget(io.cwd, pushRemote) : undefined;
  const claims = target ? targetClaims(target) : [];
  const pushView = pushRemote
    ? {
        remote: pushRemote,
        urls: target instanceof Error || !target ? [] : target.remotes.map((item) => item.url),
        ...(claims instanceof Error
          ? { error: claims.message }
          : {
              cappedBy: claims.map(({ workspace, pattern }) => ({
                workspace,
                pattern,
              })),
            }),
      }
    : null;
  let autonomy;
  try {
    autonomy = resolveAutonomy(io.cwd, target);
  } catch (error) {
    return emit(io, fail("invalid_input", error instanceof Error ? error.message : String(error)));
  }
  // Release tracks ride along (read-only): which line this checkout is on
  // decides where push/pr/merge land, so the grant view shows it too.
  const tracks = releaseTracksReport(io.cwd);
  const packages = releasePackagesReport(io.cwd);
  const tierModelIssues = roleModelIssues(io.cwd);
  // Remote URLs another workspace claims (warning), or none claimed here (note, #549).
  const remotes = autonomy.note?.includes("grants are read only from")
    ? { warnings: [], notes: [] }
    : remoteFindings(io.cwd, undefined, { matchNote: false });
  // How the workspace matched: by its origin's remotes when no glob covers this checkout (#1018).
  const byRemote = matchedByRemote(io.cwd);
  const matchedBy = byRemote?.workspace === autonomy.workspace ? byRemote : null;
  const steps = workspaceChangelog(io.cwd);
  const prTemplate = workspacePrTemplate(io.cwd);
  const picked = resolvePrTemplate(io.cwd, prTemplate.setting);
  const releaseNotes = workspaceReleaseNotes(io.cwd);
  const vcs = vcsView(io.cwd);
  const shown = {
    ...autonomy,
    vcs: { provider: vcs.provider.value, providerSource: vcs.provider.source },
    changelog: steps.changelog,
    docs: steps.docs,
    changelogPaths: steps.paths,
    prTemplate: prTemplate.setting,
    releaseNotes: releaseNotes.mode,
    ...(Object.keys(releaseNotes.tracks).length ? { releaseNotesTracks: releaseNotes.tracks } : {}),
    ...(matchedBy ? { matchedBy } : {}),
    ...(remotes.warnings.length ? { remoteWarnings: remotes.warnings } : {}),
    ...(pushView ? { pushTarget: pushView } : {}),
    ...(remotes.notes.length ? { remoteNotes: remotes.notes } : {}),
    ...(tracks.tracks.length || tracks.error ? { releaseTracks: tracks } : {}),
    ...(packages.packages.length || packages.issues.length ? { releasePackages: packages } : {}),
    ...(tierModelIssues.length ? { tierModelIssues } : {}),
  };
  const style = createStyle({ stream: io.terminals?.stdout, env: io.env, json: io.json });
  // The glob a workspace matched by (matchedBy is set only for a remote match, #1018).
  const globOf = (name: string): string | undefined =>
    readWorkspacesResult().entries.find((entry) => entry.name === name)?.glob;
  return emit(io, ok(shown), (data) => [
    ...(data.note ? [`note: ${data.note}`] : []),
    ...tierModelIssues.map((issue) => `note: ${issue}`),
    ...steps.issues.map((issue) => `note: ${issue}`),
    ...prTemplate.issues.map((issue) => `note: ${issue}`),
    ...releaseNotes.issues.map((issue) => `note: ${issue}`),
    ...remotes.warnings.map((warning) => `warning: ${warning}`),
    data.workspace
      ? `workspace ${style.bold(data.workspace)} (${data.source === "default" ? "D4 defaults" : `from ${data.source}`})${data.matchedBy ? `, ${matchedByText(data.matchedBy)}` : globOf(data.workspace) ? `, matched by glob ${globOf(data.workspace)}` : ""}`
      : "no workspace matches this checkout: D4 defaults apply",
    ...describe(data.grants, data.configured, data, data.verification, style),
    `  ${style.bold("vcs.provider")}: ${data.vcs.provider ?? "none"} (${data.vcs.providerSource})`,
    ...describeSteps(
      data.changelog,
      data.docs,
      data.changelogPaths,
      resolvedHere(io.cwd, data.changelogPaths),
    ),
    describePrTemplate(
      data.prTemplate,
      !picked.ok
        ? "missing, so workit pr create refuses"
        : (picked.template.path ??
            (picked.template.enforced
              ? "Workit's"
              : "no repo template; Workit's is a suggestion, not checked")),
    ),
    describeReleaseNotes(releaseNotes.mode, releaseNotes.tracks),
    ...(pushView
      ? [
          `push target: ${pushView.remote}${pushView.urls.length ? ` (${pushView.urls.join(", ")})` : ""}: ${
            "error" in pushView
              ? `cannot be resolved, nothing granted (${pushView.error})`
              : pushView.cappedBy?.length
                ? `capped at ${pushView.cappedBy.map(({ workspace, pattern }) => `workspace ${workspace} (${pattern})`).join(", ")}`
                : "no workspace claims it"
          }`,
        ]
      : []),
    ...(endpointMismatch(data) ? [`note: ${endpointMismatch(data)}`] : []),
    ...describeReleaseTracks(tracks).map((line) => `  ${line}`),
    ...describeReleasePackages(packages).map((line) => `  ${line}`),
    `raising a grant needs the user: ${data.workspace ? personLine(["workit", "grant", "set", data.workspace]) : "workit grant set <workspace>"} <kind>=<value>`,
    ...remotes.notes.map((note) => `note: ${note}`),
  ]);
}

async function change(
  verb: "set" | "unset",
  argv: string[],
  io: Io,
  deps: GrantDeps,
): Promise<number> {
  const [workspace, ...specs] = argv.filter((arg) => arg !== "--json");
  if (!workspace || specs.length === 0) return usage(io, `${verb} needs <workspace> and a kind`);
  const listed = listGrants();
  if (listed.error) return emit(io, fail("invalid_input", listed.error));
  const found = listed.workspaces.find((item) => item.name === workspace);
  if (!found)
    return emit(io, fail("not_found", `no workspace named "${workspace}" in ${listed.path}`));
  let entry: GrantRow = found;
  const changes: { kind: GrantKind; value: GrantValue | undefined }[] = [];
  let endpoint: DefaultEndpoint | null | undefined;
  let verification: VerificationMode | null | undefined;
  for (const spec of specs) {
    const [kind, raw] = verb === "set" ? spec.split("=", 2) : [spec, undefined];
    if (kind === "defaultEndpoint") {
      if (verb === "unset") endpoint = null;
      else if (isDefaultEndpoint(raw)) endpoint = raw;
      else return usage(io, `${spec}: defaultEndpoint must be ${DEFAULT_ENDPOINTS.join(", ")}`);
      continue;
    }
    if (kind === "verification") {
      if (verb === "unset") verification = null;
      else if (VERIFICATION_MODES.includes(raw as VerificationMode))
        verification = raw as VerificationMode;
      else return usage(io, `${spec}: verification must be ${VERIFICATION_MODES.join(", ")}`);
      continue;
    }
    if (!isGrantKind(kind)) return usage(io, `unknown grant kind "${kind}"`);
    if (verb === "unset") {
      changes.push({ kind, value: undefined });
      continue;
    }
    const value = raw === undefined ? null : parseValue(raw);
    if (value === null) return usage(io, `${spec}: value must be true, false or verified`);
    changes.push({ kind, value });
  }
  // Strictest first: independent > proportional > self (the author's own
  // verdict satisfies even lanes proportional sends to a verifier).
  const strictness = (mode: VerificationMode) => VERIFICATION_STRICTNESS.indexOf(mode);
  const target = verification === null ? DEFAULT_VERIFICATION : verification;
  /** What this change raises above `row`, and from which value. */
  const raisedAbove = (row: GrantRow): Raised[] => [
    ...changes
      .filter(({ kind, value }) => raises(kind, row.grants[kind], value ?? DEFAULT_GRANTS[kind]))
      .map(({ kind, value }) => ({
        kind,
        from: String(row.grants[kind]),
        value: String(value ?? DEFAULT_GRANTS[kind]),
      })),
    ...(endpoint && raisesEndpoint(row.defaultEndpoint, endpoint)
      ? [{ kind: "defaultEndpoint", from: row.defaultEndpoint, value: endpoint }]
      : []),
    ...(target !== undefined && strictness(target) > strictness(row.verification)
      ? [{ kind: "verification", from: row.verification, value: target }]
      : []),
  ];
  const raised = raisedAbove(entry);
  let person = atTerminal(io, deps);
  let shown: SealChange[] | null = null;
  if (raised.length > 0) {
    const planned = planGrants(workspace, changes, undefined, endpoint, verification);
    if (!planned.ok) {
      if (planned.code === "changed") throw new FileChanged(listed.path);
      return emit(io, fail(planned.code, planned.error));
    }
    const said = await personAllows(io, deps, {
      refused: (agentShell) =>
        `grant_raise_refused: raising ${raised.map(({ kind }) => kind).join(", ")} needs the user at an interactive terminal${agentShell}; grants are never raised headless`,
      command: personLine(["workit", "grant", verb, workspace, ...specs]),
      question: `Raise ${raised.map(({ kind, value }) => `${kind}=${value}`).join(", ")} for workspace "${workspace}"? An agent there may then do this without asking.`,
      declined: "grant change not confirmed; nothing was written",
      window: windowOf(workspace, raised, planned.writes),
    });
    if (typeof said === "number") return said;
    if (said === "window") shown = planned.writes;
    person = true;
  }
  const written = writeGrants(
    workspace,
    changes,
    undefined,
    endpoint,
    verification,
    person,
    // Under the lock, on the row that is replaced: no raise but the ones the
    // user just accepted, and after a window nothing at all but what it showed.
    (row, writes) => {
      entry = row;
      if (shown) return isDeepStrictEqual(writes, shown);
      const now = raisedAbove(row);
      return now.length === 0 || isDeepStrictEqual(now, raised);
    },
  );
  if (!written.ok) {
    if (written.code === "changed") throw new FileChanged(listed.path);
    return emit(io, fail(written.code, written.error));
  }
  const seal = await settleSeal(io, deps, written.seal);
  // Old -> new for every key the command named, so the output shows what moved.
  const moves: { key: string; from: string; to: string; mark: Mark }[] = [
    ...changes.map(({ kind, value }) => {
      const to = value ?? DEFAULT_GRANTS[kind];
      const from = entry.grants[kind];
      const mark: Mark = raises(kind, from, to) ? "raise" : from === to ? "same" : "lower";
      return { key: kind, from: String(from), to: String(to), mark };
    }),
    ...(endpoint !== undefined
      ? [
          (() => {
            const to = endpoint ?? DEFAULT_ENDPOINT;
            const mark: Mark = raisesEndpoint(entry.defaultEndpoint, to)
              ? "raise"
              : entry.defaultEndpoint === to
                ? "same"
                : "lower";
            return { key: "defaultEndpoint", from: entry.defaultEndpoint, to, mark };
          })(),
        ]
      : []),
    ...(verification !== undefined
      ? [
          (() => {
            const to = verification ?? DEFAULT_VERIFICATION;
            const mark: Mark =
              strictness(to) > strictness(entry.verification)
                ? "raise"
                : to === entry.verification
                  ? "same"
                  : "lower";
            return { key: "verification", from: entry.verification, to, mark };
          })(),
        ]
      : []),
  ];
  const style = createStyle({ stream: io.terminals?.stdout, env: io.env, json: io.json });
  const marks: Marks = Object.fromEntries(moves.map((move) => [move.key, move.mark]));
  return emit(io, ok({ ...written, seal, changes: moves }), (data) => [
    `${style.bold(data.workspace)}: grants updated in ${data.path}${data.backup ? ` (previous copy: ${data.backup})` : ""}`,
    ...moves.map((move) =>
      paintMark(
        style,
        move.mark,
      )(
        `  ${style.bold(move.key)}: ${move.from} -> ${move.to}${move.mark === "same" ? " (unchanged)" : ""}`,
      ),
    ),
    ...describe(data.grants, data.configured, data, data.verification, style, marks),
    ...sealLines(data.seal),
  ]);
}

const usage = (io: Io, message: string): number =>
  emit(io, fail("invalid_input", `${message}\nusage: ${USAGE}`));

export async function runGrant(argv: string[], io: Io, deps: GrantDeps = terminalDeps) {
  // Workspaces and specs never start with --; a bare `--` before them is dropped.
  const end = argv.indexOf("--");
  const [sub, ...rest] = end < 0 ? argv : [...argv.slice(0, end), ...argv.slice(end + 1)];
  if (sub === "show") return show(rest, io);
  // `--help`/`-h` never reach here: the router answers them (help.ts).
  if (sub === undefined || sub.startsWith("--")) return show(argv, io);
  if (sub === "set" || sub === "unset")
    return startOver(io, deps, (asking) => change(sub, rest, io, asking));
  return usage(io, `unknown subcommand "${sub}"`);
}

export const run = (argv: string[], io: Io): Promise<number> => runGrant(argv, io);
