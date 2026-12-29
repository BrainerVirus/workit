// `workit git branch|commit|push|rebase|merge` (design §2.1 S11). Flag parsing, the forge
// identity check and the grant seam; the rules live in core git/ops.ts.
//
//   workit git branch <name> | --kind feature|bugfix|release|hotfix --slug <s>  [--base <b>] [--track <t>] [--carry]
//   workit git commit (-m <msg> | -F <file|->) [--trailer "K: v"]… [--amend [--no-edit]] [--allow-empty] [--all | --staged | [--whole] [--] <paths…>]
//   workit git stage --patch <file|-> | [--] <paths…>;  workit git unstage [--] <paths…>
//   workit git hold --why "<the user's words>" | --clear  (git-hold.ts)
//   workit git trailers  (prints on|off: whether this workspace writes Workit-Session trailers)
//   workit git push [--set-upstream] [--force-with-lease [--expect <sha>]]
//   workit git push --release <main|develop|v-tag>…  (repeatable)
//   workit git rebase [<base> | --onto <base>]  (git-rebase.ts)
//   workit git merge [<base>] | --continue | --abort  (git-merge.ts)
//   workit git sync [<remote>]  (git-sync.ts)
import { readFileSync } from "node:fs";
import path from "node:path";
import { requireGrant } from "@workit-dev/core/src/autonomy";
import { pushTarget } from "@workit-dev/core/src/core/remotes";
import {
  allowedKinds,
  BRANCH_KINDS,
  branchPolicySnapshotFor,
  suggestBranchName,
  type BranchKind,
} from "@workit-dev/core/src/core/branch";
import {
  executePush,
  executeReleasePush,
  gitBranch,
  gitCommit,
  pushPreflight,
  releasePushPreflight,
  type BranchOutcome,
  type CommitOutcome,
  type ReleasePushOutcome,
} from "@workit-dev/core/src/git/ops";
import { gitStage, gitUnstage, type StageOutcome } from "@workit-dev/core/src/git/stage";
import { workspaceTrailers } from "@workit-dev/core/src/core/workspaces";
import { actorFromEnv, appendObserved } from "@workit-dev/core/src/ledger";
import {
  recordReleased,
  releaseNotesForTag,
  type ReleaseNotesDecision,
} from "@workit-dev/core/src/git/release";
import { currentBranch, pushRemoteName, resolveRef } from "@workit-dev/core/src/git/rev";
import { findSubcommand, findVerb } from "./registry";
import { ensureImplicitTask } from "./implicit-task";
import { emit, fail, ok, type Io } from "../output";
import { success, type ForgeResult } from "@workit-dev/core/src/forge/types";
import {
  connect,
  forgeFail,
  parseFlags,
  pushAuth,
  pushIdentity,
  readAllStdin,
  usage,
} from "./forge-common";
import { rebase } from "./git-rebase";
import { merge } from "./git-merge";
import { sync } from "./git-sync";
import { hold } from "./git-hold";
import { liveHold } from "@workit-dev/core/src/ledger-queries";
import { unlessStopped } from "@workit-dev/core/src/git/run";

const BRANCH_USAGE =
  "workit git branch <name> | --kind feature|bugfix|release|hotfix --slug <s>  [--base <b>] [--track <t>] [--carry] [--json]";
const COMMIT_USAGE =
  "workit git commit -m|--message <msg>… | -F|--file <file|-> [--trailer <key: value>]… [--amend [--no-edit]] [--allow-empty] [-a|--all | --staged | [--whole] [--] <paths…>] [--json]";
const STAGE_USAGE = "workit git stage --patch <file|-> | [--] <paths…> [--json]";
const UNSTAGE_USAGE = "workit git unstage [--] <paths…> [--json]";
const PUSH_USAGE =
  "workit git push [--set-upstream] [--force-with-lease [--expect <sha>] [--overwrite-unintegrated]] [--release <main|develop|v-tag>[,…]] [--json]";
const REBASE_USAGE = "workit git rebase [<base> | --onto <base>] [--json]";
const HOLD_USAGE = 'workit git hold --why "<the user\'s words>" | --clear [--json]';
const USAGE =
  "workit git branch|commit|stage|unstage|push|rebase|merge|sync|hold|trailers ... (workit help git)";

const short = (sha: string | null): string => (sha ? sha.slice(0, 12) : "(none)");

/**
 * The closest kind this workspace's policy allows (`chore` -> feature in
 * git-flow), or, when the policy names kinds `--kind` cannot spell (a custom
 * `task/*`) or none (github-flow), the name to pass instead.
 */
function kindHint(cwd: string, kind: string): string {
  let kinds: string[] = [...BRANCH_KINDS];
  try {
    kinds = allowedKinds(branchPolicySnapshotFor(cwd).namePolicy.allowed);
  } catch (error) {
    unlessStopped(error);
  }
  const spellable = kinds.filter((name) => (BRANCH_KINDS as readonly string[]).includes(name));
  if (spellable.length)
    return `did you mean --kind ${suggestBranchName(`${kind}/x`, spellable)?.split("/")[0]}?`;
  const named = suggestBranchName(`${kind}/<slug>`, kinds);
  return named
    ? `this workspace allows ${kinds.map((name) => `${name}/`).join(", ")}: pass a name, e.g. workit git branch ${named}`
    : `this workspace allows any non-protected name: pass one, e.g. workit git branch ${kind}/<slug>`;
}

/** The trunk a branch can start from when the policy's base is missing (develop absent). */
const presentTrunk = (cwd: string): string | null =>
  ["main", "master"].find(
    (name) =>
      resolveRef(cwd, `refs/remotes/origin/${name}`) ?? resolveRef(cwd, `refs/heads/${name}`),
  ) ?? null;

/**
 * Core's branch refusal with the fix in its first line: dirty_worktree names
 * --carry, and a policy base that does not exist here (git-flow's develop in a
 * main-only clone) names the trunk to pass as --base.
 */
function branchRefusal(
  cwd: string,
  result: Extract<ForgeResult<unknown>, { ok: false }>,
  argv: readonly string[],
  base: string | undefined,
): Extract<ForgeResult<unknown>, { ok: false }> {
  const again = `workit git branch ${argv.filter((arg) => arg !== "--json").join(" ")}`;
  const dirty =
    /^dirty_worktree: tracked changes outside docs\/ would ride along to the new branch: /u;
  if (dirty.test(result.error))
    return {
      ...result,
      error: `dirty_worktree: pass --carry to take these uncommitted changes to the new branch, or commit them first: ${result.error.replace(dirty, "")}`,
      unblock: `${again} --carry  # or commit first: workit git commit -m … -- <paths>`,
    };
  const missing = /^base (\S+) does not resolve/u.exec(result.error);
  const trunk = missing && base === undefined ? presentTrunk(cwd) : null;
  if (missing && trunk && trunk !== missing[1])
    return {
      ...result,
      unblock: `${again} --base ${trunk}  # ${missing[1]} does not exist here; or git fetch origin ${missing[1]}`,
    };
  return result;
}

async function branch(argv: string[], io: Io): Promise<number> {
  const flags = parseFlags(argv, {
    base: "value",
    kind: "value",
    slug: "value",
    track: "value",
    carry: "boolean",
  });
  if (typeof flags === "string") return usage(io, flags, BRANCH_USAGE);
  const { kind, slug } = flags.values;
  if (flags.positionals.length > 1)
    return usage(io, `unexpected argument ${flags.positionals[1]}`, BRANCH_USAGE);
  // A wrong kind first: fixing --slug alone would only meet this next.
  if (kind !== undefined && !(BRANCH_KINDS as readonly string[]).includes(kind))
    return usage(
      io,
      `--kind must be ${BRANCH_KINDS.join(", ")}; ${kindHint(io.cwd, kind)}`,
      BRANCH_USAGE,
    );
  if ((kind === undefined) !== (slug === undefined))
    return usage(io, "--kind and --slug go together", BRANCH_USAGE);
  if (kind !== undefined && flags.positionals.length)
    return usage(io, "pass a name or --kind/--slug, not both", BRANCH_USAGE);
  if (kind === undefined && !flags.positionals[0])
    return usage(io, "missing branch name", BRANCH_USAGE);
  // --kind/--slug names come from the release track's naming (core).
  const result = gitBranch(io.cwd, {
    ...(kind !== undefined ? { kind: kind as BranchKind, slug } : { name: flags.positionals[0] }),
    base: flags.values.base ?? null,
    track: flags.values.track ?? null,
    carry: flags.booleans.has("carry"),
  });
  if (!result.ok) return forgeFail(io, branchRefusal(io.cwd, result, argv, flags.values.base));
  return emit(io, ok(result.data), (data: BranchOutcome) => [
    `switched to new branch ${data.branch} ${data.baseSha ? `from ${data.baseRef} (${short(data.baseSha)})` : "with no commit yet"}${data.carried ? ", carrying uncommitted changes" : ""}`,
    ...(data.releaseTrack?.name
      ? [`release track: ${data.releaseTrack.name} (${data.releaseTrack.detail})`]
      : []),
    ...data.notes.map((note) => `note: ${note}`),
  ]);
}

type CommitArgs = {
  messages: string[];
  files: string[];
  trailers: string[];
  all: boolean;
  amend: boolean;
  noEdit: boolean;
  allowEmpty: boolean;
  staged: boolean;
  whole: boolean;
  paths: string[];
};

const COMMIT_SWITCHES: Record<
  string,
  keyof Pick<CommitArgs, "all" | "amend" | "noEdit" | "allowEmpty" | "staged" | "whole">
> = {
  "-a": "all",
  "--all": "all",
  "--amend": "amend",
  "--no-edit": "noEdit",
  "--allow-empty": "allowEmpty",
  "--staged": "staged",
  "--whole": "whole",
};

/**
 * `-m` (repeatable, joined like git), `-F`/`--file` (`-` reads stdin),
 * `--trailer` (repeatable),
 * `--amend`, `--no-edit`, `--allow-empty`, `--all`/`-a`, `--staged`, `--whole`, paths positionally
 * or after `--`.
 */
function parseCommit(argv: readonly string[]): CommitArgs | string {
  const out: CommitArgs = {
    messages: [],
    files: [],
    trailers: [],
    all: false,
    amend: false,
    noEdit: false,
    allowEmpty: false,
    staged: false,
    whole: false,
    paths: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      out.paths.push(...argv.slice(index + 1));
      break;
    }
    if (arg === "--json") continue;
    const flag = COMMIT_SWITCHES[arg];
    if (flag) {
      out[flag] = true;
      continue;
    }
    const valued = (
      [
        ["-m", "--message", out.messages],
        ["-F", "--file", out.files],
        [null, "--trailer", out.trailers],
      ] as const
    ).find(
      ([shortName, longName]) =>
        arg === shortName ||
        arg === longName ||
        arg.startsWith(`${longName}=`) ||
        (shortName !== null && arg.startsWith(shortName) && arg.length > 2),
    );
    if (valued) {
      const [shortName, longName, into] = valued;
      if (arg === shortName || arg === longName) {
        const value = argv[++index];
        if (value === undefined)
          return `${arg} requires a ${shortName === "-m" ? "message" : shortName === "-F" ? "file" : "Key: value trailer"}`;
        into.push(value);
      } else
        into.push(arg.startsWith(`${longName}=`) ? arg.slice(longName.length + 1) : arg.slice(2));
      continue;
    }
    if (arg.startsWith("-")) return `unknown option ${arg}`;
    out.paths.push(arg);
  }
  return out;
}

/** The commit message from -m or -F (a path relative to the checkout, or `-` for stdin). */
function commitMessage(parsed: CommitArgs, io: Io): string | { error: string } {
  if (parsed.messages.length && parsed.files.length) return { error: "pass -m or -F, not both" };
  if (parsed.files.length > 1) return { error: "-F takes one file" };
  const [file] = parsed.files;
  if (file === undefined) return parsed.messages.join("\n\n");
  try {
    return file === "-" ? readAllStdin() : readFileSync(path.resolve(io.cwd, file), "utf8");
  } catch (error) {
    return {
      error: `cannot read -F ${file}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function commit(argv: string[], io: Io): Promise<number> {
  const parsed = parseCommit(argv);
  if (typeof parsed === "string") return usage(io, parsed, COMMIT_USAGE);
  if (parsed.all && parsed.paths.length)
    return usage(io, "pass --all or paths, not both", COMMIT_USAGE);
  if (parsed.staged && (parsed.all || parsed.paths.length || parsed.whole))
    return usage(
      io,
      "--staged commits the index as is: drop --all, --whole and paths",
      COMMIT_USAGE,
    );
  if (parsed.whole && !parsed.paths.length)
    return usage(io, "--whole applies to named paths (-- <paths…>)", COMMIT_USAGE);
  if (parsed.noEdit && !parsed.amend)
    return usage(io, "--no-edit only applies with --amend", COMMIT_USAGE);
  const given = parsed.messages.length + parsed.files.length > 0;
  if (parsed.noEdit && given)
    return usage(io, "--no-edit keeps the message; drop -m/-F or --no-edit", COMMIT_USAGE);
  if (!given && !parsed.noEdit)
    return usage(
      io,
      parsed.amend ? "--amend needs -m/-F or --no-edit" : "missing -m <msg> or -F <file>",
      COMMIT_USAGE,
    );
  const message = given ? commitMessage(parsed, io) : null;
  if (message !== null && typeof message !== "string")
    return usage(io, message.error, COMMIT_USAGE);
  if (message !== null && !message.trim())
    return usage(io, "the commit message is empty", COMMIT_USAGE);
  const result = gitCommit(io.cwd, {
    message,
    all: parsed.all,
    paths: parsed.paths,
    whole: parsed.whole,
    staged: parsed.staged,
    amend: parsed.amend,
    allowEmpty: parsed.allowEmpty,
    trailers: parsed.trailers,
    actor: actorFromEnv(io.env),
    env: io.env,
  });
  if (!result.ok) return forgeFail(io, result);
  if (result.data.keptPartial.length)
    io.stderr(
      `note: committed only the staged part of ${result.data.keptPartial.join(", ")}; the unstaged rest stays in the working tree (--whole commits the whole file)\n`,
    );
  await ensureImplicitTask(io);
  return emit(io, ok(result.data), (data: CommitOutcome) => [
    `${data.branch} ${short(data.sha)} ${data.message.split("\n", 1)[0]} (${data.files.length ? `${data.files.length} file${data.files.length === 1 ? "" : "s"}` : "empty commit"})${data.amended ? `, amends ${short(data.amended)}` : ""}`,
    ...(data.leftDirty ? [`${data.leftDirty} change(s) left uncommitted`] : []),
    ...data.notes.map((note) => `note: ${note}`),
    ...("error" in data.recorded ? [`ledger: not recorded (${data.recorded.error})`] : []),
    ...(data.session
      ? []
      : ["note: WORKIT_SESSION_ID is unset; this commit has no session author"]),
  ]);
}

/** The patch text from `--patch <file|->` (a path relative to the checkout, or `-` for stdin). */
function readPatch(file: string, io: Io): string | { error: string } {
  try {
    return file === "-" ? readAllStdin() : readFileSync(path.resolve(io.cwd, file), "utf8");
  } catch (error) {
    return {
      error: `cannot read --patch ${file}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

const stagedLines = (data: StageOutcome) => [
  data.staged.length
    ? `staged (${data.staged.length}): ${data.staged.join(", ")}`
    : "nothing is staged",
];

/**
 * `workit git stage --patch <file|->` puts selected hunks in the index only;
 * `workit git stage -- <paths>` stages whole paths. Commit them with --staged.
 */
function stage(argv: string[], io: Io): number {
  const flags = parseFlags(argv, { patch: "value" });
  if (typeof flags === "string") return usage(io, flags, STAGE_USAGE);
  const patchFile = flags.values.patch;
  if (patchFile !== undefined && flags.positionals.length)
    return usage(io, "pass --patch or paths, not both", STAGE_USAGE);
  if (patchFile === undefined && !flags.positionals.length)
    return usage(io, "missing --patch <file|-> or paths", STAGE_USAGE);
  let result;
  if (patchFile === undefined) result = gitStage(io.cwd, { paths: flags.positionals });
  else {
    const patch = readPatch(patchFile, io);
    if (typeof patch !== "string") return usage(io, patch.error, STAGE_USAGE);
    result = gitStage(io.cwd, { patch });
  }
  if (!result.ok) return forgeFail(io, result);
  return emit(io, ok(result.data), stagedLines);
}

/** `workit git unstage -- <paths>`: back to HEAD in the index; the working tree keeps them. */
function unstage(argv: string[], io: Io): number {
  const flags = parseFlags(argv, {});
  if (typeof flags === "string") return usage(io, flags, UNSTAGE_USAGE);
  if (!flags.positionals.length) return usage(io, "missing paths", UNSTAGE_USAGE);
  const result = gitUnstage(io.cwd, flags.positionals);
  if (!result.ok) return forgeFail(io, result);
  return emit(io, ok(result.data), stagedLines);
}

type PushOptions = {
  /** Publish the forge release of a pushed tag (not when `release finish` pushes: it publishes it). */
  forgeRelease: boolean;
  /**
   * Push to the remote the caller checked, not the current branch's: `release
   * tag` read CI and the tag on its trunk's push remote (`branch` is that trunk).
   */
  remote?: { name: string; branch: string };
};

async function push(
  argv: string[],
  io: Io,
  options: PushOptions = { forgeRelease: true },
): Promise<number> {
  if (argv.includes("--force") || argv.includes("-f"))
    return usage(
      io,
      "workit never force-pushes blindly; use --force-with-lease (the lease is the tip workit last recorded)",
      PUSH_USAGE,
    );
  // #1229: one push once sent every local tag, test tags included.
  const tags = argv.find((arg) => /^--(?:tags?|mirror|follow-tags)$/u.test(arg));
  if (tags)
    return usage(
      io,
      `${tags} would send tags nobody named; workit git push sends one branch and no tag. Push one release tag with: workit git push --release <tag>`,
      PUSH_USAGE,
    );
  const normalized = argv.map((arg) => (arg === "-u" ? "--set-upstream" : arg));
  const flags = parseFlags(normalized, {
    "set-upstream": "boolean",
    "force-with-lease": "boolean",
    "overwrite-unintegrated": "boolean",
    expect: "value",
    release: "list",
  });
  if (typeof flags === "string") return usage(io, flags, PUSH_USAGE);
  // A comma list (--release main,develop,v1.2.0) or a repeated flag, or both.
  const release = flags.lists.release?.flatMap((value) =>
    value
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
  );
  if (release) {
    if (flags.booleans.size || flags.values.expect !== undefined || flags.positionals.length)
      return usage(
        io,
        "--release takes only ref names (a comma list or a repeated flag: --release main,v1.2.0)",
        PUSH_USAGE,
      );
    return releasePush(release, io, options);
  }
  const named = flags.positionals;
  if (named.length) {
    const onBranch = currentBranch(io.cwd);
    const remote = pushRemoteName(io.cwd, onBranch);
    if (named.length !== 2 || named[0] !== remote || named[1] !== onBranch)
      return usage(
        io,
        `unexpected argument ${named[0]} (workit pushes the current branch to its push remote: workit git push [-u])`,
        PUSH_USAGE,
      );
  }
  const expect = flags.values.expect ?? null;
  if (
    (expect !== null || flags.booleans.has("overwrite-unintegrated")) &&
    !flags.booleans.has("force-with-lease")
  )
    return usage(
      io,
      "--expect and --overwrite-unintegrated only apply with --force-with-lease",
      PUSH_USAGE,
    );
  if (expect !== null && !/^[0-9a-f]{7,64}$/u.test(expect))
    return usage(io, "--expect must be a commit sha (at least 7 hex digits)", PUSH_USAGE);

  // A protected branch may take its first push to a remote without it (an
  // empty repository's main); executePush checks the remote before pushing.
  const plan = pushPreflight(io.cwd, { initial: true });
  if (!plan.ok) return forgeFail(io, plan);
  // A forge remote: the credential should be the workspace account (S10).
  // Best effort (B1): only a forge that names another account blocks; a slow,
  // down or unknown forge pushes with git and says why the check was skipped.
  const identity = plan.data.local ? null : pushIdentity(io, plan.data.branch);
  if (identity && !identity.ok) return forgeFail(io, identity);
  const checked = identity?.data ?? null;
  const grant = requireGrant(io.cwd, "push", {
    forge: checked?.forge != null,
    target: () => pushTarget(io.cwd, plan.data.remote),
  });
  if (!grant.allowed)
    return emit(
      io,
      fail("blocked", grant.error, {
        unblock: grant.unblock,
        data: { reason: grant.reason },
      }),
    );
  const live = liveHold(io.cwd, plan.data.branch);
  const held = live.ok && live.value !== null;
  const auth = plan.data.local ? null : pushAuth(io, plan.data.branch);
  const result = executePush(io.cwd, plan.data, {
    forceWithLease: flags.booleans.has("force-with-lease"),
    overwriteUnintegrated: flags.booleans.has("overwrite-unintegrated"),
    expect,
    setUpstream: flags.booleans.has("set-upstream"),
    actor: actorFromEnv(io.env),
    ...(checked ? { identity: { ...checked } } : {}),
    ...(auth ? { auth } : {}),
  });
  if (!result.ok)
    return forgeFail(io, result, {
      branch: plan.data.branch,
      sha: plan.data.sha,
    });
  const warnings =
    checked?.status === "skipped"
      ? [
          `identity check skipped: ${checked.reason}${checked.unblock ? ` (to restore it: ${checked.unblock})` : ""}`,
        ]
      : [];
  for (const warning of warnings) io.stderr(`warning: ${warning}\n`);
  // The push.verified row ends a `workit git hold` on the branch.
  const holdCleared = held && result.data.pushed;
  const envelope = ok({ ...result.data, identity: checked, holdCleared });
  return emit(io, warnings.length ? { ...envelope, warnings } : envelope, (data) => [
    data.pushed
      ? `pushed ${data.branch} ${short(data.previous)} -> ${short(data.sha)} to ${data.remote}${data.forced ? " (force-with-lease)" : ""}${data.initial ? " (first push of a protected branch)" : ""}; remote tip verified`
      : `nothing to push: ${data.remote}/${data.branch} is already at ${short(data.sha)}`,
    ...(data.upstream ? [`upstream: ${data.remote}/${data.branch}`] : []),
    ...(data.holdCleared ? [`the hold on ${data.branch} ended with this push`] : []),
  ]);
}

/**
 * `--release`: finish a git-flow release or hotfix by pushing the production
 * and develop branches and the release tag (`v*` or git-flow's configured prefix), which `workit git push` refuses.
 * Needs the `release` grant (never a default) and the `push` grant.
 */
async function releasePush(names: string[], io: Io, options: PushOptions): Promise<number> {
  const plan = releasePushPreflight(io.cwd, names, { remote: options.remote?.name ?? null });
  if (!plan.ok) return forgeFail(io, plan);
  // Each pushed release tag's notes (workspace or track releaseNotes); under
  // review an unapproved draft refuses before anything is pushed.
  const tagNotes: TagNotes[] = [];
  if (options.forgeRelease)
    for (const ref of plan.data.refs)
      if (ref.kind === "tag" && ref.release)
        tagNotes.push({
          tag: ref.name,
          version: ref.release.version,
          package: ref.release.package ?? null,
          decision: releaseNotesForTag(io.cwd, {
            name: ref.name,
            production: ref.production ?? plan.data.production ?? "main",
            ...ref.release,
          }),
        });
  const unapproved = tagNotes.find((entry) => "blocked" in entry.decision);
  if (unapproved && "blocked" in unapproved.decision)
    return emit(
      io,
      fail("blocked", `${unapproved.decision.blocked}; nothing was pushed`, {
        unblock: unapproved.decision.unblock,
        data: { reason: "release_notes_unapproved", tag: unapproved.tag },
      }),
    );
  const target = () => pushTarget(io.cwd, plan.data.remote);
  const release = requireGrant(io.cwd, "release", { target });
  if (!release.allowed)
    return emit(
      io,
      fail("blocked", release.error, {
        unblock: release.unblock,
        data: { reason: release.reason },
      }),
    );
  const firstBranch = plan.data.refs.find((ref) => ref.kind === "branch")?.name;
  const identity = plan.data.local
    ? null
    : pushIdentity(io, options.remote?.branch ?? firstBranch ?? plan.data.refs[0].name);
  if (identity && !identity.ok) return forgeFail(io, identity);
  const checked = identity?.data ?? null;
  const pushGrant = requireGrant(io.cwd, "push", { forge: checked?.forge != null, target });
  if (!pushGrant.allowed)
    return emit(
      io,
      fail("blocked", pushGrant.error, {
        unblock: pushGrant.unblock,
        data: { reason: pushGrant.reason },
      }),
    );
  const authBranch = options.remote?.branch ?? firstBranch ?? plan.data.refs[0].name;
  const auth = plan.data.local ? null : pushAuth(io, authBranch);
  const result = executeReleasePush(io.cwd, plan.data, {
    actor: actorFromEnv(io.env),
    grant: release.source,
    ...(checked ? { identity: { ...checked } } : {}),
    ...(auth ? { auth } : {}),
  });
  if (!result.ok) return forgeFail(io, result);
  const published = publishTagReleases(io, tagNotes, plan.data.local);
  // The refs are pushed: a rerun finds them there and only publishes.
  if (!published.ok)
    return forgeFail(io, published, {
      step: "forge-release",
      resume: `workit git push --release ${names.join(",")}`,
    });
  const { forgeReleases, notes } = published.data;
  return emit(
    io,
    ok({ ...result.data, identity: checked, ...(tagNotes.length ? { forgeReleases, notes } : {}) }),
    (data: ReleasePushOutcome) => [
      ...data.refs.map((ref) =>
        ref.pushed
          ? `pushed ${ref.name} ${short(ref.previous)} -> ${short(ref.sha)} to ${data.remote}; remote tip verified`
          : `nothing to push: ${data.remote} ${ref.name} is already at ${short(ref.sha)}`,
      ),
      ...("error" in data.recorded ? [`ledger: not recorded (${data.recorded.error})`] : []),
      ...forgeReleases.map(
        (entry) =>
          `forge release ${entry.tag}${entry.created ? " created" : " already there"}${entry.url ? `: ${entry.url}` : ""}`,
      ),
      ...notes.map((note) => `note: ${note}`),
    ],
  );
}

type TagRelease = { tag: string; url: string | null; created: boolean };
type TagNotes = {
  tag: string;
  version: string;
  /** A release package's tag: its forge release never takes Latest. */
  package: string | null;
  decision: ReleaseNotesDecision;
};

/**
 * The forge release of each pushed tag, with its release notes: found when
 * it exists (a rerun), else created. None for a local-path remote or under
 * releaseNotes off.
 */
function publishTagReleases(
  io: Io,
  tagNotes: TagNotes[],
  local: boolean,
): ForgeResult<{ forgeReleases: TagRelease[]; notes: string[] }> {
  const forgeReleases: TagRelease[] = [];
  const notes: string[] = [];
  const wanted = tagNotes.filter((entry) => {
    if (!entry.decision.publish && "reason" in entry.decision)
      notes.push(`${entry.tag}: ${entry.decision.reason}`);
    return entry.decision.publish;
  });
  if (!wanted.length) return success({ forgeReleases, notes });
  if (local) {
    notes.push("the remote is a local path: no forge release");
    return success({ forgeReleases, notes });
  }
  const connected = connect(io);
  if (!connected.ok) return connected;
  const forge = connected.data.forge;
  for (const entry of wanted) {
    if (!entry.decision.publish) continue;
    const found = forge.findRelease(entry.tag);
    if (!found.ok) return found;
    let release: TagRelease;
    if (found.data) release = { tag: entry.tag, url: found.data.url, created: false };
    else {
      const created = forge.createRelease({
        tag: entry.tag,
        name: entry.tag,
        body: entry.decision.body,
        // The workspace's own release keeps Latest: `workit release package --latest` takes it.
        ...(entry.package ? { latest: false } : {}),
      });
      if (!created.ok) return created;
      release = { tag: entry.tag, url: created.data.url, created: true };
    }
    forgeReleases.push(release);
    appendObserved(io.cwd, {
      type: "release.forge_released",
      actor: actorFromEnv(io.env),
      version: entry.version,
      tag: entry.tag,
      ...(entry.package ? { package: entry.package } : {}),
      url: release.url,
      created: release.created,
    });
    recordReleased(io.cwd, actorFromEnv(io.env), { tag: entry.tag });
  }
  return success({ forgeReleases, notes });
}

function rebaseCommand(argv: string[], io: Io): number {
  const flags = parseFlags(argv, { onto: "value" });
  if (typeof flags === "string") return usage(io, flags, REBASE_USAGE);
  // git's own shape: `rebase <upstream>` is `--onto <upstream>` here.
  const [positional, ...extra] = flags.positionals;
  if (
    extra.length ||
    positional?.startsWith("-") ||
    (positional !== undefined && flags.values.onto !== undefined)
  )
    return usage(
      io,
      `unexpected argument ${extra[0] ?? positional} (workit rebases the current branch onto one base: workit git rebase <base>, or --onto <base>)`,
      REBASE_USAGE,
    );
  return rebase(flags.values.onto ?? positional ?? null, io);
}

function holdCommand(argv: string[], io: Io): number {
  const flags = parseFlags(argv, { why: "value", clear: "boolean" });
  if (typeof flags === "string") return usage(io, flags, HOLD_USAGE);
  if (flags.positionals.length)
    return usage(io, `unexpected argument ${flags.positionals[0]}`, HOLD_USAGE);
  const why = flags.values.why?.trim() || null;
  if (flags.booleans.has("clear") === (why !== null))
    return usage(io, "pass either --why with the user's words or --clear", HOLD_USAGE);
  return hold(why, io, HOLD_USAGE);
}

/**
 * `workit git trailers`: `on` or `off`, whether commits in this workspace
 * carry the Workit-Session trailer. The session hook's helper asks this.
 */
function trailers(argv: string[], io: Io): number {
  const extra = argv.find((arg) => arg !== "--json");
  if (extra !== undefined) return usage(io, `unexpected argument ${extra}`, "workit git trailers");
  const state = workspaceTrailers(io.cwd);
  return emit(io, ok(state), (data) => (data.enabled ? "on" : "off"));
}

const READ_ONLY = new Set(["status", "diff", "log", "fetch", "show", "blame"]);

/** `release finish`'s push: `git push --release` without the forge release (finish publishes it). */
export async function runFinishPush(
  argv: string[],
  io: Io,
  remote?: PushOptions["remote"],
): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub !== "push") return usage(io, "runFinishPush only pushes", PUSH_USAGE);
  return push(rest, io, { forgeRelease: false, ...(remote ? { remote } : {}) });
}

export async function run(argv: string[], io: Io): Promise<number> {
  const [word, ...rest] = argv;
  const git = findVerb("git");
  const sub = word !== undefined && git ? (findSubcommand(git, word)?.name ?? word) : word;
  if (sub !== undefined && READ_ONLY.has(sub))
    return usage(
      io,
      `workit git has no ${sub}`,
      `read-only git is fine raw: \`git -C ${io.cwd} ${sub}\``,
    );
  if (sub === "branch") return branch(rest, io);
  if (sub === "commit") return commit(rest, io);
  if (sub === "stage") return stage(rest, io);
  if (sub === "unstage") return unstage(rest, io);
  if (sub === "push") return push(rest, io);
  if (sub === "rebase") return rebaseCommand(rest, io);
  if (sub === "merge") return merge(rest, io);
  if (sub === "sync") return sync(rest, io);
  if (sub === "hold") return holdCommand(rest, io);
  if (sub === "trailers") return trailers(rest, io);
  return usage(
    io,
    sub && !sub.startsWith("-") ? `unknown git subcommand "${sub}"` : "missing git subcommand",
    USAGE,
  );
}
