// Which forge, which repositories, and which credential (D16, design §0 #6,
// §2.0 Identity).
//
// - The push remote host decides GitHub vs GitLab. A workspace provider that
//   disagrees is `blocked` for the forge verbs, never silently overridden;
//   `git push` (checkPushIdentity) only needs git, so it pushes with a note.
// - PRs/MRs live in the base repository: the remote `gh repo set-default`
//   chose, else an `upstream` remote on the same forge, else the push repo's
//   fork parent, else the push repo itself.
// - Every API call carries the workspace's credential explicitly, so the
//   machine-wide active gh/glab account is never switched or relied on:
//   the workspace `vcs.tokenFile`, else (GitHub) `gh auth token --user
//   <vcs.account>`, else the CLI's default login. The token is never printed.
// Config is read, never written.
import fs from "node:fs";
import { identityDenial, SEAL_UNBLOCK } from "../autonomy";
import { configFilePath } from "../core/config";
import { readVcsConfig } from "../core/vcs-config";
import { resolveRuntimeWorkspaceVcs } from "../core/workspaces";
import {
  deriveForge,
  forgeConflict,
  pushForge,
  ghDefaultRemote,
  pushUrl,
  pushUrls,
  remoteNames,
  tokenSafeOrigin,
  type DerivedForge,
  type ForgeHosts,
  type GitNetworkAuth,
  type SshConfig,
} from "../git/rev";
import { forgeCwdOf, gitDirs, sourceCheckoutOf } from "../git/facts";
import { FORGE_TIMEOUTS, isNetworkError, systemRunner, type ForgeRunner } from "./exec";
import { createGitHubForge } from "./github";
import { createGitLabForge } from "./gitlab";
import { redactText } from "./redact";
import { failure, success, type Forge, type ForgeResult, type Identity } from "./types";
import { unlessStopped } from "../git/run";

export type CredentialSource = "workspace_token_file" | "gh_account_token" | "cli_login";

export type ResolvedForge = {
  /** Bound to the base repository (where the PR/MR lives). */
  forge: Forge;
  /** Push remote name. */
  remote: string;
  /** Redacted push URL. */
  url: string;
  derived: DerivedForge;
  workspace: string | null;
  /** The workspace `vcs.account`, when configured. */
  expectedAccount: string | null;
  credential: CredentialSource;
  /** The push (head) repository; differs from forge.repo for a fork. */
  headRepo: string;
  /** GitLab project id of the push repository (MR source project). */
  headProjectId: number | null;
  fork: boolean;
  /** Remote to fetch base commits from (the base repo's remote when one exists). */
  baseRemote: string;
  /** Absolute deadline (ms, `now()` clock) every API call is clamped to; null = none. */
  limits: { deadline: number | null };
  /** The workspace credential's runner, clamped to `limits` (another repo on the same host). */
  runner: ForgeRunner;
  /** Why the `gh repo set-default` remote was not used as the base, when one was set. */
  note?: string;
};

export type ResolveOptions = {
  branch?: string | null;
  env?: NodeJS.ProcessEnv;
  /** Replaces the real gh/glab (tests replay recorded API fixtures). */
  runner?: ForgeRunner;
  /** Clock for the deadline (tests use a virtual one). */
  now?: () => number;
  /** ssh_config for Host aliases (default: the user's ~/.ssh/config). */
  sshConfig?: string | SshConfig;
  /** Absolute deadline (`now()` clock) for every call, resolution included; null = none. */
  deadline?: number | null;
  /**
   * `--repo owner/name`: outside a git checkout there is no push remote, so
   * the forge is this repo on the workspace provider's host (github.com by
   * default). Inside a checkout the push remote still decides the forge.
   */
  repo?: string | null;
};

// Per-process memo of credential lookups and /user answers (a long-lived MCP
// server re-asks after the TTL). Scoped by runner, so an injected test runner
// never sees another's answers, and keyed by the gh/glab config location, so
// another GH_CONFIG_DIR never reuses them; only successes are kept.
const MEMO_TTL_MS = 5 * 60_000;
const SYSTEM_SCOPE = {};
const memoScopes = new WeakMap<object, Map<string, { at: number; value: unknown }>>();

type MemoScope = { owner: object; key: string };

const memoScope = (
  runner: ForgeRunner | undefined,
  env: NodeJS.ProcessEnv,
  authCwd = "",
): MemoScope => ({
  owner: runner ?? SYSTEM_SCOPE,
  key: [env.GH_CONFIG_DIR, env.GLAB_CONFIG_DIR, env.XDG_CONFIG_HOME, env.HOME, authCwd]
    .map((value) => value ?? "")
    .join("|"),
});

function memo<T>(
  scope: MemoScope,
  key: string,
  compute: () => { keep: boolean; value: T },
  now = Date.now,
): T {
  let entries = memoScopes.get(scope.owner);
  if (!entries) memoScopes.set(scope.owner, (entries = new Map()));
  const full = `${scope.key} ${key}`;
  const hit = entries.get(full);
  if (hit && now() - hit.at < MEMO_TTL_MS) return hit.value as T;
  const { keep, value } = compute();
  if (keep) entries.set(full, { at: now(), value });
  return value;
}

/** A runner whose calls are clamped to `limits.deadline`, carrying `token`. */
function clampedRunner(
  base: ForgeRunner,
  limits: { deadline: number | null },
  now: () => number,
  token?: string,
): ForgeRunner {
  return (bin, args, callOptions) => {
    let timeoutMs = callOptions.timeoutMs;
    if (limits.deadline !== null) {
      const remaining = limits.deadline - now();
      if (remaining <= 0)
        return {
          status: null,
          stdout: "",
          stderr: "",
          timedOut: true,
          missing: false,
          timeoutMs: 0,
        };
      timeoutMs = Math.min(timeoutMs, remaining);
    }
    const run = base(bin, args, { ...callOptions, timeoutMs, ...(token ? { token } : {}) });
    return {
      ...run,
      ...(run.timedOut && run.timeoutMs === undefined ? { timeoutMs } : {}),
      ...(limits.deadline === null ? {} : { remainingMs: limits.deadline - now() }),
    };
  };
}

/**
 * `forge.identity` answered once per explicit credential per TTL (push, then
 * pr create, …). The CLI's own login (`cli_login`) is never memoized: a
 * `glab auth login` / `gh auth switch` must show on the next call.
 */
const memoizedIdentity = (forge: Forge, scope: MemoScope, credential: Credential): Forge => {
  if (credential.credential === "cli_login") return forge;
  const identity = (expected: string | null) => forge.identity(expected);
  return {
    ...forge,
    identity: (expected: string | null) =>
      memo(
        scope,
        `identity ${forge.kind} ${forge.apiHost} ${credential.credential} ${credential.token ?? ""} ${expected ?? ""}`,
        () => {
          const value = identity(expected);
          return { keep: value.ok, value };
        },
      ),
  };
};

type Credential = { token: string | undefined; credential: CredentialSource };

/** The credential every API call carries (see the header). */
function resolveCredential(
  workspace: ReturnType<typeof resolveRuntimeWorkspaceVcs>,
  derived: DerivedForge,
  run: ForgeRunner,
  scope: MemoScope,
): ForgeResult<Credential> {
  const { kind, apiHost } = derived;
  const expectedAccount = workspace?.vcs?.account ?? null;
  const tokenFile = (workspace?.vcs as { tokenFile?: unknown } | undefined)?.tokenFile;
  if (typeof tokenFile === "string" && tokenFile.trim()) {
    // A stored token goes only to the host it is for: the public forge (also
    // reached through an ~/.ssh/config alias) or a host configured
    // explicitly (vcs.json github.host/gitlab.host, workspace vcs.host).
    // A host merely *named* like a forge (github.evil.com) never gets it.
    const workspaceHost = (workspace?.vcs as { host?: unknown } | undefined)?.host;
    const explicit =
      typeof workspaceHost === "string" &&
      workspaceHost
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//u, "")
        .replace(/\/.*$/u, "") === apiHost;
    if (derived.via === "host_name" && !explicit)
      return failure(
        "blocked",
        `token_host_unverified: push host ${derived.host} only looks like ${kind}; workspace ${workspace?.name ?? "?"} vcs.tokenFile is not sent to it`,
        `if ${apiHost} is your ${kind} server, set ${kind}.host in ${configFilePath("vcs.json")} (or vcs.host for the workspace); otherwise fix the push remote`,
      );
    // Like youtrack.token: a token other users can read is refused (N14).
    if (process.platform !== "win32") {
      let mode = 0;
      try {
        mode = fs.statSync(tokenFile.trim()).mode;
      } catch {
        // unreadable: reported below
      }
      if ((mode & 0o077) !== 0)
        return failure(
          "blocked",
          `workspace ${workspace?.name ?? "?"} vcs.tokenFile is readable by group or other (mode ${(mode & 0o777).toString(8).padStart(4, "0")})`,
          `chmod 600 ${tokenFile.trim()}`,
        );
    }
    let token = "";
    try {
      token = fs.readFileSync(tokenFile.trim(), "utf8").trim();
    } catch {
      return failure(
        "blocked",
        `workspace ${workspace?.name ?? "?"} vcs.tokenFile cannot be read`,
        `fix vcs.tokenFile in ${configFilePath("workspaces.json")}`,
      );
    }
    if (!token)
      return failure(
        "blocked",
        `workspace ${workspace?.name ?? "?"} vcs.tokenFile is empty`,
        `fix vcs.tokenFile in ${configFilePath("workspaces.json")}`,
      );
    return success({ token, credential: "workspace_token_file" });
  }
  // glab keeps one login per host, so a GitLab account is checked, not selected.
  if (!expectedAccount || kind !== "github")
    return success({ token: undefined, credential: "cli_login" });
  return memo(scope, `token ${apiHost} ${expectedAccount}`, () => {
    const issued = run("gh", ["auth", "token", "--hostname", apiHost, "--user", expectedAccount], {
      timeoutMs: FORGE_TIMEOUTS.api,
    });
    const value = authTokenResult(issued, apiHost, expectedAccount, workspace?.name ?? "?");
    return { keep: value.ok, value };
  });
}

/**
 * `gh auth token --user`: a timeout or a transport error is `unavailable`
 * (exit 5, retry); only gh saying it has no such login is identity_unavailable.
 */
function authTokenResult(
  issued: ReturnType<ForgeRunner>,
  apiHost: string,
  account: string,
  workspace: string,
): ForgeResult<Credential> {
  if (issued.missing)
    return failure(
      "unavailable",
      "gh is not installed",
      "install the GitHub CLI (https://cli.github.com) and run: gh auth login",
    );
  if (issued.timedOut)
    return failure(
      "unavailable",
      `gh auth token ${issued.timeoutMs === 0 ? "not attempted: the time budget ran out" : `timed out after ${issued.timeoutMs ?? FORGE_TIMEOUTS.api} ms`} (looking up the ${account} login on ${apiHost})`,
      "gh auth status  # check gh and the network, then retry",
    );
  const token = issued.status === 0 ? issued.stdout.trim() : "";
  if (token) return success({ token, credential: "gh_account_token" });
  const stderr = redactText(issued.stderr).trim();
  const first = stderr.split(/\r?\n/u).find((line) => line.trim()) ?? "";
  if (issued.status !== 0 && first && !/no oauth token|not logged in|no account/iu.test(stderr))
    return failure(
      "unavailable",
      `gh auth token failed${isNetworkError(stderr) ? " (network)" : ""}: ${first.slice(0, 200)}`,
      "gh auth status  # check gh and the network, then retry",
    );
  return failure(
    "blocked",
    `identity_unavailable: gh has no login for ${account} on ${apiHost} (workspace ${workspace})`,
    `gh auth login --hostname ${apiHost}  # sign in as ${account}; workit passes that account's token per call and never switches the active account`,
  );
}

const configuredHosts = (): ForgeHosts => {
  const vcs = readVcsConfig();
  if (vcs.status !== "valid") return {};
  const host = (kind: "github" | "gitlab"): string[] => {
    const value = (vcs.config[kind] as { host?: unknown } | undefined)?.host;
    return typeof value === "string" && value.trim() ? [value.trim()] : [];
  };
  return { github: host("github"), gitlab: host("gitlab") };
};

/** The forge of `--repo owner/name` named outside a checkout: the provider's host, github.com by default. */
const namedRepoForge = (
  repo: string,
  provider: string | undefined,
  hosts: ForgeHosts,
):
  | ReturnType<typeof pushForge>
  | { ok: false; code: "invalid_input"; error: string; unblock: string } => {
  const kind = provider === "gitlab" ? "gitlab" : "github";
  const host = hosts[kind]?.[0] ?? `${kind}.com`;
  const forge = /^[\w-]+(?:\/\w[\w.-]*)+$/u.test(repo)
    ? deriveForge(`https://${host}/${repo}`, { hosts })
    : null;
  return forge
    ? { ok: true, remote: "", url: `https://${host}/${repo}`, forge }
    : {
        ok: false,
        code: "invalid_input",
        error: `--repo is owner/name or group/project on ${host}, without the host: not "${repo}"`,
        unblock: `workit issue … --repo <owner/name>`,
      };
};

const createForge = (derived: DerivedForge, repo: string, runner: ForgeRunner): Forge =>
  derived.kind === "github"
    ? createGitHubForge({ apiHost: derived.apiHost, repo, runner })
    : createGitLabForge({ apiHost: derived.apiHost, repo, runner });

export function resolveForge(
  cwd: string,
  options: ResolveOptions = {},
): ForgeResult<ResolvedForge> {
  let workspace: ReturnType<typeof resolveRuntimeWorkspaceVcs>;
  try {
    workspace = resolveRuntimeWorkspaceVcs(cwd);
  } catch (error) {
    unlessStopped(error);
    return failure(
      "blocked",
      error instanceof Error ? error.message : String(error),
      `fix ${configFilePath("workspaces.json")} (workit init → Workspaces)`,
    );
  }
  // A broken seal binds the forge identity to the sealed one (#819): checked
  // before any token file is read or forge program runs.
  const unsealed = identityDenial(cwd, workspace);
  if (unsealed) return failure("blocked", unsealed, SEAL_UNBLOCK);
  const hosts = configuredHosts();
  const outside = options.repo && gitDirs(cwd) === null ? options.repo : null;
  // Outside a checkout only a workspace says which forge and account --repo
  // means: without one, guessing github.com could file on the wrong forge.
  if (outside && workspace === null)
    return failure(
      "blocked",
      `--repo ${outside} outside a git checkout needs a workspace covering ${cwd} to name its forge, and none does`,
      `run it from a checkout of ${outside}, or from a folder a workspace covers (workit workspace list --cwd <folder>)`,
    );
  const pushed = outside
    ? namedRepoForge(outside, workspace?.vcs?.provider, hosts)
    : pushForge(cwd, { branch: options.branch, hosts, sshConfig: options.sshConfig });
  if (!pushed.ok) return failure(pushed.code, pushed.error, pushed.unblock);
  const conflict = forgeConflict(pushed.forge, workspace?.vcs?.provider);
  if (conflict) return failure("blocked", conflict.error, conflict.unblock);
  const derived = pushed.forge;
  const { kind, apiHost } = derived;
  const authCwd = forgeCwdOf(cwd);
  const base = options.runner ?? systemRunner(kind, apiHost, options.env ?? process.env, authCwd);
  const scope = memoScope(options.runner, options.env ?? process.env, authCwd);
  const now = options.now ?? Date.now;
  const expectedAccount = workspace?.vcs?.account ?? null;
  // The deadline covers resolution too, so a verb's --timeout bounds it all.
  const limits: { deadline: number | null } = { deadline: options.deadline ?? null };
  const credential = resolveCredential(workspace, derived, clampedRunner(base, limits, now), scope);
  if (!credential.ok) return credential;
  const runner = clampedRunner(base, limits, now, credential.data.token);

  // Base repository: the `gh repo set-default` remote, else an `upstream` remote on the same
  // forge, else the fork parent. `gh repo set-default <push repo>` keeps PRs in a fork the user
  // works in (a fork whose parent is only a source of changes).
  const headRepo = derived.repo;
  const probe = memoizedIdentity(createForge(derived, headRepo, runner), scope, credential.data);
  const info = probe.repoInfo(headRepo);
  if (!info.ok && info.code !== "not_found") return info;
  const headProjectId = info.ok ? info.data.id : null;
  const remotes = remoteNames(cwd);
  const repoOfRemote = (name: string): string | null => {
    const url = pushUrl(cwd, name);
    const other = url ? deriveForge(url, { hosts, sshConfig: options.sshConfig }) : null;
    return other && other.kind === kind && other.apiHost === apiHost ? other.repo : null;
  };
  const upstream =
    pushed.remote !== "upstream" && remotes.includes("upstream") ? repoOfRemote("upstream") : null;
  // gh-resolved is gh's key: a GitLab checkout ignores it.
  const chosen = kind === "github" ? ghDefaultRemote(cwd) : null;
  const chosenRepo = chosen ? repoOfRemote(chosen) : null;
  const baseRepo =
    chosenRepo ??
    (upstream && upstream !== headRepo
      ? upstream
      : info.ok && info.data.parent
        ? info.data.parent
        : headRepo);
  const baseRemote =
    baseRepo === headRepo
      ? pushed.remote
      : (remotes.find((name) => repoOfRemote(name) === baseRepo) ?? pushed.remote);

  return success({
    forge:
      baseRepo === headRepo
        ? probe
        : memoizedIdentity(createForge(derived, baseRepo, runner), scope, credential.data),
    remote: pushed.remote,
    url: pushed.url,
    derived,
    workspace: workspace?.name ?? null,
    expectedAccount,
    credential: credential.data.credential,
    headRepo,
    headProjectId,
    fork: baseRepo !== headRepo,
    baseRemote,
    limits,
    runner,
    ...(chosen && !chosenRepo ? { note: unusedDefault(cwd, chosen, apiHost, baseRepo) } : {}),
  });
}

/** Why the `gh repo set-default` remote is not the base: missing, several push URLs, or elsewhere. */
function unusedDefault(cwd: string, remote: string, apiHost: string, baseRepo: string): string {
  const urls = pushUrls(cwd, remote).length;
  const why =
    urls === 0
      ? "that remote does not exist"
      : urls > 1
        ? "it has no single push URL"
        : `it is not a GitHub repository on ${apiHost}`;
  return `gh repo set-default names remote ${remote}, not used as the PR base: ${why}; using ${baseRepo} (fix it with gh repo set-default)`;
}

/**
 * The credential in use must belong to the workspace account. A mismatch is
 * `blocked` with the fix (never a global account switch); no configured
 * account passes; a credential that cannot read /user passes with a note.
 */
export function checkIdentity(resolved: ResolvedForge): ForgeResult<Identity> {
  const { forge, expectedAccount } = resolved;
  const identity = forge.identity(expectedAccount);
  if (!identity.ok) return identity;
  if (identity.data.matches === false)
    return mismatch(resolved, identity.data.login ?? "?", resolved.workspace);
  return identity;
}

const mismatch = <T>(
  resolved: Pick<ResolvedForge, "forge" | "credential" | "expectedAccount">,
  login: string,
  workspace: string | null,
): ForgeResult<T> => {
  const { forge, expectedAccount } = resolved;
  const bin = forge.kind === "github" ? "gh" : "glab";
  const where = `workspace ${workspace ?? "?"}`;
  const fileFix = `put a token for ${expectedAccount} in the ${where} vcs.tokenFile`;
  return failure(
    "blocked",
    `identity_mismatch: the ${resolved.credential === "workspace_token_file" ? "vcs.tokenFile token" : `${bin} login`} is ${login} but ${where} expects ${expectedAccount}`,
    resolved.credential === "workspace_token_file"
      ? fileFix
      : forge.kind === "github"
        ? `gh auth login --hostname ${forge.apiHost}  # sign in as ${expectedAccount}`
        : // glab keeps one login per host; switching it would change every repo.
          `${fileFix} (glab keeps one login per host, so workit never switches it)`,
  );
};

/** The forge could not answer at all, as opposed to answering against the account. */
const unreachable = (result: { code: string; error: string }): boolean =>
  result.code === "unavailable" && !/ is not authenticated for /u.test(result.error);

/** Total budget for the identity check before a push (B1). */
export const PUSH_IDENTITY_BUDGET_MS = 5_000;

export type PushIdentity = {
  /**
   * verified: the forge says the credential is the workspace account.
   * no_account: the workspace names no vcs.account, so there is nothing to check.
   * skipped: the check could not run (forge down, slow, unknown, misconfigured);
   * git pushes anyway and `reason` says why.
   */
  status: "verified" | "no_account" | "skipped";
  forge: "github" | "gitlab" | null;
  account: string | null;
  login: string | null;
  reason?: string;
  unblock?: string;
};

/**
 * The best-effort identity check before `git push`: git decides the transport,
 * so a forge that cannot answer (missing, slow, offline, unknown, another
 * provider) pushes with `status: "skipped"` and the reason (S10, B1). Positive
 * evidence still blocks: another account, no gh login for the workspace
 * account, a broken token file or a rejected credential. All calls share one
 * `budgetMs`; explicit credentials are memoized.
 */
export function checkPushIdentity(
  cwd: string,
  options: Omit<ResolveOptions, "deadline"> & { budgetMs?: number } = {},
): ForgeResult<PushIdentity> {
  let workspace: ReturnType<typeof resolveRuntimeWorkspaceVcs>;
  try {
    workspace = resolveRuntimeWorkspaceVcs(cwd);
  } catch (error) {
    unlessStopped(error);
    return failure(
      "blocked",
      error instanceof Error ? error.message : String(error),
      `fix ${configFilePath("workspaces.json")} (workit init → Workspaces)`,
    );
  }
  // A broken seal binds the forge identity to the sealed one (#819): checked
  // before any token file is read or forge program runs.
  const unsealed = identityDenial(cwd, workspace);
  if (unsealed) return failure("blocked", unsealed, SEAL_UNBLOCK);
  const account = workspace?.vcs?.account ?? null;
  const skipped = (forge: PushIdentity["forge"], reason: string, unblock?: string) =>
    success<PushIdentity>({
      status: "skipped",
      forge,
      account,
      login: null,
      reason,
      ...(unblock ? { unblock } : {}),
    });
  const pushed = pushForge(cwd, {
    branch: options.branch,
    hosts: configuredHosts(),
    sshConfig: options.sshConfig,
  });
  if (!pushed.ok) {
    const host = /^unsupported_forge: .*?"([^"]+)"/u.exec(pushed.error)?.[1];
    const what = /could not resolve ssh alias/u.test(pushed.error)
      ? `could not resolve ssh alias ${host} to GitHub or GitLab`
      : pushed.error.startsWith("unsupported_forge: ssh host")
        ? `ssh host ${host} is not a GitHub/GitLab host or an alias workit can resolve`
        : `${host} is not a GitHub or GitLab host workit knows`;
    return skipped(
      null,
      host
        ? `unsupported_forge: ${what}; account checks skipped, pushed with git only (no PR or CI verbs)`
        : pushed.error,
      pushed.unblock,
    );
  }
  const derived = pushed.forge;
  const conflict = forgeConflict(derived, workspace?.vcs?.provider);
  if (conflict) return skipped(derived.kind, conflict.error, conflict.unblock);
  if (!account) return success({ status: "no_account", forge: derived.kind, account, login: null });

  const authCwd = forgeCwdOf(cwd);
  const base =
    options.runner ??
    systemRunner(derived.kind, derived.apiHost, options.env ?? process.env, authCwd);
  const scope = memoScope(options.runner, options.env ?? process.env, authCwd);
  const now = options.now ?? Date.now;
  const limits = { deadline: now() + (options.budgetMs ?? PUSH_IDENTITY_BUDGET_MS) };
  const credential = resolveCredential(workspace, derived, clampedRunner(base, limits, now), scope);
  // A forge that cannot answer (missing CLI, timeout, transport) is skipped;
  // local evidence against the account (no gh login for it, a broken
  // vcs.tokenFile, a rejected credential) still blocks: over HTTPS git would
  // push with whatever account gh's credential helper has active.
  if (!credential.ok)
    return unreachable(credential)
      ? skipped(derived.kind, credential.error, credential.unblock)
      : credential;
  const forge = memoizedIdentity(
    createForge(derived, derived.repo, clampedRunner(base, limits, now, credential.data.token)),
    scope,
    credential.data,
  );
  const identity = forge.identity(account);
  if (!identity.ok)
    return unreachable(identity)
      ? skipped(derived.kind, identity.error, identity.unblock)
      : identity;
  if (identity.data.matches === false)
    return mismatch(
      { forge, credential: credential.data.credential, expectedAccount: account },
      identity.data.login ?? "?",
      workspace?.name ?? null,
    );
  if (identity.data.matches === null)
    return skipped(derived.kind, identity.data.note ?? "the credential cannot read /user");
  return success({ status: "verified", forge: derived.kind, account, login: identity.data.login });
}

/**
 * Per-push HTTPS credential for `workit git push` (#1168). Precedence:
 * 1. Workspace `vcs.tokenFile` or `vcs.account` (never switches active `gh` login).
 * 2. In a linked/managed worktree without a workspace account, the GitHub token
 *    resolved from the source checkout (`--git-common-dir` parent) so a folder-
 *    routed `gh` wrapper selects the source checkout's account instead of the
 *    worktree path's default. Bare-repo layouts have no parent checkout and fall
 *    back to normal git credentials.
 * Returns null for SSH/file remotes, unverified hosts, or when no token is
 * available (fail open so git pushes as before). Never included in ledger rows
 * or CLI output.
 */
export function resolvePushAuth(
  cwd: string,
  options: Omit<ResolveOptions, "deadline"> & {
    budgetMs?: number;
    /** Resolve credentials for this specific remote instead of the current branch's push remote. */
    remote?: string | null;
  } = {},
): GitNetworkAuth | null {
  let workspace: ReturnType<typeof resolveRuntimeWorkspaceVcs>;
  try {
    workspace = resolveRuntimeWorkspaceVcs(cwd);
  } catch (error) {
    unlessStopped(error);
    return null;
  }
  if (identityDenial(cwd, workspace)) return null;
  const hosts = configuredHosts();
  let targetUrl: string;
  let derived: DerivedForge;
  if (options.remote) {
    const raw = pushUrl(cwd, options.remote);
    if (!raw || !tokenSafeOrigin(raw)) return null;
    const parsed = deriveForge(raw, { hosts, sshConfig: options.sshConfig });
    if (!parsed) return null;
    targetUrl = raw;
    derived = parsed;
  } else {
    const pushed = pushForge(cwd, {
      branch: options.branch,
      hosts,
      sshConfig: options.sshConfig,
    });
    if (!pushed.ok || !tokenSafeOrigin(pushed.url)) return null;
    targetUrl = pushed.url;
    derived = pushed.forge;
  }
  if (forgeConflict(derived, workspace?.vcs?.provider)) return null;

  const source = sourceCheckoutOf(cwd);
  const env = options.env ?? process.env;
  const authCwd = source ?? cwd;
  const base = options.runner ?? systemRunner(derived.kind, derived.apiHost, env, authCwd);
  const scope = memoScope(options.runner, env, authCwd);
  const now = options.now ?? Date.now;
  const limits = { deadline: now() + (options.budgetMs ?? PUSH_IDENTITY_BUDGET_MS) };
  const clamped = clampedRunner(base, limits, now);

  // Workspace config wins when it names a tokenFile or account.
  const hasWorkspaceCred =
    Boolean(workspace?.vcs?.account) ||
    Boolean((workspace?.vcs as { tokenFile?: unknown } | undefined)?.tokenFile);
  if (hasWorkspaceCred) {
    const credential = resolveCredential(workspace, derived, clamped, scope);
    if (credential.ok && credential.data.token)
      return { token: credential.data.token, url: targetUrl, kind: derived.kind };
    return null;
  }

  // Linked/managed worktree without a workspace account: ask `gh` from the
  // source checkout so folder-routed wrappers pick the source account.
  if (derived.kind !== "github" || !source) return null;
  const token = memo(scope, `source_token ${derived.apiHost}`, () => {
    const issued = clamped("gh", ["auth", "token", "--hostname", derived.apiHost], {
      timeoutMs: FORGE_TIMEOUTS.api,
    });
    const value = issued.status === 0 ? issued.stdout.trim() : "";
    return { keep: Boolean(value), value: value || null };
  });
  return token ? { token, url: targetUrl, kind: "github" } : null;
}

export type WorktreeIdentityMismatch = {
  source: string;
  worktreeLogin: string | null;
  sourceLogin: string | null;
  detail: string;
  unblock: string;
};

/**
 * Compare the GitHub CLI login resolved in a linked worktree against the one
 * resolved in its source checkout (`--git-common-dir` parent) (#1168). Returns
 * a finding only when `cwd` is a linked worktree with a parent checkout and
 * the two logins disagree; fail-open (null) otherwise.
 */
export function worktreeIdentityMismatch(
  cwd: string,
  options: {
    apiHost?: string;
    env?: NodeJS.ProcessEnv;
    probeLogin?: (dir: string, apiHost: string) => string | null;
  } = {},
): WorktreeIdentityMismatch | null {
  const source = sourceCheckoutOf(cwd);
  if (!source) return null;
  const env = options.env ?? process.env;
  const apiHost = options.apiHost ?? "github.com";
  const readLogin =
    options.probeLogin ??
    ((dir: string, host: string): string | null => {
      const run = systemRunner(
        "github",
        host,
        env,
        dir,
      )("gh", ["api", "user", "--jq", ".login"], {
        timeoutMs: 4_000,
      });
      const login = run.status === 0 ? run.stdout.trim() : "";
      return login || null;
    });
  const worktreeLogin = readLogin(cwd, apiHost);
  const sourceLogin = readLogin(source, apiHost);
  if (!worktreeLogin && !sourceLogin) return null;
  if (worktreeLogin && sourceLogin && worktreeLogin.toLowerCase() === sourceLogin.toLowerCase())
    return null;
  const wtDesc = worktreeLogin ? `"${worktreeLogin}"` : "no authenticated account";
  const srcDesc = sourceLogin ? `"${sourceLogin}"` : "no authenticated account";
  return {
    source,
    worktreeLogin,
    sourceLogin,
    detail: `worktree gh identity (${wtDesc}) differs from source checkout ${source} (${srcDesc})`,
    unblock: `set vcs.account in ${configFilePath("workspaces.json")} (e.g. "${sourceLogin ?? worktreeLogin}"), or resolve the source checkout in your folder-based gh wrapper via \`git rev-parse --path-format=absolute --git-common-dir\``,
  };
}
