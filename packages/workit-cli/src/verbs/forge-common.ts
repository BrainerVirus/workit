// Shared plumbing for the forge verbs (`pr`, `ci`, `git push`, `verify-delivery`):
// flag parsing, forge resolution + identity check, envelope mapping, and the
// human rendering of a PR status document.
import { readSync } from "node:fs";
import type { ForgeRunner } from "@workit-dev/core/src/forge/exec";
import { noneRegistered, type PrStatusDoc } from "@workit-dev/core/src/forge/report";
import { evidenceLines } from "@workit-dev/core/src/core/policy/check-evidence";
import {
  checkIdentity,
  checkPushIdentity,
  resolveForge,
  resolvePushAuth,
  type PushIdentity,
  type ResolvedForge,
} from "@workit-dev/core/src/forge/resolve";
import type { GitNetworkAuth } from "@workit-dev/core/src/git/rev";
import type { ForgeResult } from "@workit-dev/core/src/forge/types";
import type { NpmRunner } from "@workit-dev/core/src/forge/verify";
import { vcsConfig } from "@workit-dev/core/src/core/vcs-config";
export { parseDuration } from "@workit-dev/core/src/duration";
import { emit, fail, type Io } from "../output";

/**
 * All of stdin, read synchronously. Touching `process.stdin` (the TTY checks
 * do) leaves fd 0 non-blocking when it is a pipe, so a plain read fails with
 * EAGAIN while the writer has not written yet (`gh … | workit pr edit
 * --body-file -`); wait and read again until end of file. Never `readFileSync(0)`:
 * when EAGAIN lands after a first chunk it throws and that chunk is lost.
 */
export function readAllStdin(): string {
  return (stdinText ??= readStdinToEnd());
}

/** What stdin held: the check before a verb posts and the verb both read it (outgoing.ts). */
let stdinText: string | undefined;

function readStdinToEnd(): string {
  const chunks: Buffer[] = [];
  const buffer = Buffer.alloc(65_536);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    let read: number;
    try {
      read = readSync(0, buffer, 0, buffer.length, null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
      Atomics.wait(pause, 0, 0, 10);
      continue;
    }
    if (read === 0) return Buffer.concat(chunks).toString("utf8");
    chunks.push(Buffer.from(buffer.subarray(0, read)));
  }
}

/** Test seams: a recorded-fixture runner, a virtual clock, a fake npm and stdin. */
export const forgeDeps: {
  runner: ForgeRunner | undefined;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  npm: NpmRunner | undefined;
  readStdin: () => string;
} = {
  runner: undefined,
  npm: undefined,
  readStdin: readAllStdin,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

export type FlagSpec = Record<string, "value" | "boolean" | "list">;

export type ParsedFlags = {
  values: Record<string, string>;
  booleans: Set<string>;
  lists: Record<string, string[]>;
  positionals: string[];
};

/**
 * `--name value`, `--name=value`, booleans, repeatable lists; unknown flags are
 * errors. Everything after a bare `--` is positional.
 */
export function parseFlags(argv: readonly string[], spec: FlagSpec): ParsedFlags | string {
  const parsed: ParsedFlags = { values: {}, booleans: new Set(), lists: {}, positionals: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      parsed.positionals.push(...argv.slice(index + 1));
      break;
    }
    if (arg === "--json") continue;
    if (!arg.startsWith("--")) {
      parsed.positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq < 0 ? undefined : eq);
    const kind = spec[name];
    if (!kind) return `unknown option --${name}`;
    if (kind === "boolean") {
      if (eq >= 0) return `--${name} takes no value`;
      parsed.booleans.add(name);
      continue;
    }
    const value = eq >= 0 ? arg.slice(eq + 1) : argv[++index];
    if (value === undefined || value === "" || (eq < 0 && value.startsWith("--")))
      return `--${name} requires a value`;
    if (kind === "list") (parsed.lists[name] ??= []).push(value);
    else parsed.values[name] = value;
  }
  return parsed;
}

const MAX_REASON = 500;

/** `--unverified --reason <why>`: the reason is required with it and only valid with it. */
export function unverifiedFlag(flags: ParsedFlags): { reason: string } | null | string {
  const reason = flags.values.reason?.trim();
  if (!flags.booleans.has("unverified"))
    return reason === undefined ? null : "--reason is only used with --unverified";
  if (!reason) return "--unverified needs --reason <why the user asked for it>";
  return reason.length > MAX_REASON ? `--reason is capped at ${MAX_REASON} characters` : { reason };
}

/** The PR a verb acts on: `--pr <n>`, or the PR of `--branch <b>`; neither means this checkout's branch. */

export function selector(
  flags: ParsedFlags,
): { pr: number | null; branch: string | null } | string {
  const pr = positiveInt(flags.values.pr, "--pr");
  if (typeof pr === "string") return pr;
  const branch = flags.values.branch ?? flags.values.head ?? null;
  if (flags.values.branch !== undefined && flags.values.head !== undefined)
    return "pass --branch or --head, not both";
  if (pr && branch) return "pass --pr or --branch, not both";
  return { pr, branch };
}

export function positiveInt(value: string | undefined, flag: string): number | null | string {
  if (value === undefined) return null;
  if (!/^[1-9]\d*$/u.test(value)) return `${flag} must be a positive integer`;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : `${flag} must be a positive integer`;
}

/**
 * The release track's PR target when tracks are configured (core vcsConfig),
 * for `branch` or the checkout. A track problem (an unknown --track, a
 * critical field, an undetermined line) is an error, never a silent fall back
 * to `main`; a broken vcs.json keeps the legacy fallback. `tracked` says
 * whether release tracks decided the trunk.
 */
export function releaseTrunk(
  io: Io,
  track: string | null,
  branch: string | null,
): { trunk: string | null; tracked: boolean } | { error: string } {
  const resolved = vcsConfig("resolve", io.cwd, {
    track,
    ...(branch ? { branch } : {}),
  });
  if (resolved.ok === false)
    return track !== null || String(resolved.configPath ?? "").endsWith("workspaces.json")
      ? { error: String(resolved.error) }
      : { trunk: null, tracked: false };
  if (resolved.releaseTrack?.blocking) return { error: String(resolved.releaseTrack.blocking) };
  return {
    trunk: String(resolved.defaultTargetBranch ?? "") || null,
    tracked: Boolean(resolved.releaseTrack),
  };
}

/**
 * The first line of a verb that can outlast a host's shell timeout (#638): on
 * stderr at once, in every mode, so a call the host kills is never silent.
 */
export const announce = (io: Io, line: string): void => io.stderr(`workit: ${line}\n`);

/** How to keep a long verb alive under a host shell timeout, for its first line. */
export const BACKGROUND_HINT =
  "if your shell tool times out sooner, run it in the background (Claude Code: run_in_background; OpenCode, Codex: a background shell) and read its output when it ends";

/** Who records the ruling that ends `rounds_exhausted`, and how: a judge cannot, and a decider only says it. */
export const rulingUnblock = (branch: string): string =>
  `the lead records the decider's words: workit ledger decision "<what>" --by decider --why "<why>" --branch ${branch}`;

export const usage = (io: Io, message: string, line: string): number =>
  emit(io, fail("invalid_input", message, { unblock: line }));

export const forgeFail = (
  io: Io,
  result: Extract<ForgeResult<unknown>, { ok: false }>,
  data?: Record<string, unknown>,
): number => emit(io, fail(result.code, result.error, { data, unblock: result.unblock }));

/** Print a resolution note (a `gh repo set-default` remote skipped) on stderr. */
export const announceResolution = (io: Io, resolved: Pick<ResolvedForge, "note">): void => {
  if (resolved.note) announce(io, resolved.note);
};

/** Bound on resolving the forge and checking the account, for verbs without a --timeout. */
const CONNECT_BUDGET_MS = 15_000;

/**
 * Resolve the forge from the push remote and verify the effective account.
 * `deadline` (absolute, forgeDeps.now clock) bounds this and every later call
 * through the returned forge, so a verb's --timeout covers the whole command;
 * without one, resolution gets CONNECT_BUDGET_MS and later calls only their
 * own per-call caps.
 */
export function connect(
  io: Io,
  branch?: string | null,
  options: { deadline?: number | null; repo?: string | null } = {},
): ForgeResult<ResolvedForge & { identity: NonNullable<PrStatusDoc["identity"]> }> {
  const verbDeadline = options.deadline ?? null;
  const resolved = resolveForge(io.cwd, {
    branch,
    repo: options.repo ?? null,
    env: io.env,
    runner: forgeDeps.runner,
    now: forgeDeps.now,
    deadline: verbDeadline ?? forgeDeps.now() + CONNECT_BUDGET_MS,
  });
  if (!resolved.ok) return resolved;
  announceResolution(io, resolved.data);
  const identity = checkIdentity(resolved.data);
  resolved.data.limits.deadline = verbDeadline;
  if (!identity.ok) return identity;
  return {
    ok: true,
    data: {
      ...resolved.data,
      identity: {
        login: identity.data.login,
        credential: resolved.data.credential,
        ...(identity.data.note ? { note: identity.data.note } : {}),
      },
    },
  };
}

/** The bounded, best-effort identity check before `git push` (core checkPushIdentity). */
export const pushIdentity = (io: Io, branch: string): ForgeResult<PushIdentity> =>
  checkPushIdentity(io.cwd, {
    branch,
    env: io.env,
    runner: forgeDeps.runner,
    now: forgeDeps.now,
  });

/** Per-call HTTPS push credential resolved from workspace or source checkout (#1168). */
export const pushAuth = (io: Io, branch: string, remote?: string | null): GitNetworkAuth | null =>
  resolvePushAuth(io.cwd, {
    branch,
    ...(remote ? { remote } : {}),
    env: io.env,
    runner: forgeDeps.runner,
    now: forgeDeps.now,
  });

const short = (sha: string | null): string => (sha ? sha.slice(0, 7) : "?");

export function renderStatus(doc: PrStatusDoc): string[] {
  const noun = doc.forge === "github" ? `PR #${doc.number}` : `MR !${doc.number}`;
  const lines = [
    `${noun} ${doc.state}${doc.draft ? " (draft)" : ""}: ${doc.headRepo ? `${doc.headRepo}:` : ""}${doc.head.branch} -> ${doc.base}  ${doc.url}`,
  ];
  const local =
    doc.head.localSha === null
      ? "not checked out"
      : doc.head.pushed
        ? "local matches"
        : `local ${short(doc.head.localSha)} differs`;
  lines.push(`head ${short(doc.head.sha)} (${local})`);
  const behind = doc.behindBase;
  const behindText = !behind
    ? ""
    : behind.behind === null
      ? ` · behind ${doc.base}: unknown (${behind.error ?? "unavailable"})`
      : ` · behind ${doc.base}: ${behind.behind}, ahead ${behind.ahead}`;
  lines.push(
    `mergeable ${doc.mergeable} · conflicts ${doc.conflicts ? "yes" : "no"}${doc.rebaseRequired ? " · rebase required" : ""}${behindText}`,
  );
  const checks = doc.checks;
  // #1003: an empty set says which it is (no CI runs on this PR, CI still to
  // register, or presence unknown) and why.
  const empty =
    checks.state === "none" && checks.ciConfigured === false
      ? ` (${checks.ciReason ?? "no CI configured"})`
      : checks.state === "pending" && noneRegistered(doc)
        ? checks.ciConfigured === null
          ? ` (checks_not_registered: none on this head yet; ${checks.ciReason ?? "CI presence unknown"}, so it waits)`
          : ` (checks_not_registered: none on this head yet, but CI runs on this PR${checks.ciReason ? `: ${checks.ciReason}` : ""})`
        : "";
  lines.push(
    `checks ${checks.state}: ${checks.failing.length} failing, ${checks.pending.length} pending, ${checks.passing} passing${empty}`,
  );
  for (const check of checks.failing) {
    lines.push(
      `  x ${check.name} (${check.conclusion ?? "failed"}${check.required === false ? ", optional" : ""})${check.rerunsOnHead ? ` [rerun ${check.rerunsOnHead}x on this head]` : ""}${check.url ? `  ${check.url}` : ""}`,
    );
    for (const value of check.logTail) lines.push(`      ${value}`);
    if (check.logError) lines.push(`      (log unavailable: ${check.logError})`);
  }
  if (checks.pending.length) lines.push(`  pending: ${checks.pending.join(", ")}`);
  if (checks.missingRequired === null)
    lines.push("  required checks: unknown (branch protection not readable)");
  else if (checks.missingRequired.length)
    lines.push(`  required, not reported yet: ${checks.missingRequired.join(", ")}`);
  const threads = doc.reviews.unresolvedThreads;
  lines.push(
    `reviews ${doc.reviews.decision ?? "none"} · ${threads.length} unresolved thread${threads.length === 1 ? "" : "s"}`,
  );
  for (const thread of threads)
    lines.push(
      `  - ${thread.path ? `${thread.path}${thread.line ? `:${thread.line}` : ""} ` : ""}@${thread.author ?? "?"}${thread.isBot ? " (bot)" : ""}: ${thread.body}`,
    );
  if (doc.truncated) lines.push("(lists truncated at the page cap)");
  if (doc.evidence) lines.push(...evidenceLines(doc.evidence));
  if (doc.blockers.length) lines.push(`blockers: ${doc.blockers.join(", ")}`);
  if (doc.identity?.note) lines.push(`identity: ${doc.identity.note}`);
  if (doc.babysit) lines.push(`babysit: ${doc.babysit}`);
  lines.push(`next: ${doc.next}`);
  return lines;
}
