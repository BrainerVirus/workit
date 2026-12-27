import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveForge,
  resolvePushAuth,
  worktreeIdentityMismatch,
} from "@/packages/workit-core/src/forge/resolve";
import { forgeCwdOf, forgetGitDirs, sourceCheckoutOf } from "@/packages/workit-core/src/git/facts";
import { networkGitInvocation, tokenSafeOrigin } from "@/packages/workit-core/src/git/rev";

// #1168: managed worktrees live outside folder-routed auth directories. Forge
// calls and HTTPS `workit git push` route `gh` through the worktree's source
// checkout (`--git-common-dir` parent), falling back cleanly on bare repos,
// while workspace `vcs.account`/`vcs.tokenFile` still takes precedence.

const dirs: string[] = [];
afterEach(() => {
  forgetGitDirs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => {
  const run = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
    env: {
      ...process.env,
      PATH: process.env.PATH ?? "",
      GIT_AUTHOR_NAME: "alice",
      GIT_AUTHOR_EMAIL: "alice@acme.test",
      GIT_COMMITTER_NAME: "alice",
      GIT_COMMITTER_EMAIL: "alice@acme.test",
    },
  });
  expect(run.status, run.stderr).toBe(0);
  return run.stdout.trim();
};

const mkRoot = (prefix: string): string => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(root);
  return root;
};

/** Normal source repo under `<root>/work/repo` + a managed worktree under `<root>/state/worktrees/repo/slice`. */
const makeWorktreeSetup = (remoteUrl = "https://github.com/acme/repo.git") => {
  const root = mkRoot("wk-1168-");
  const source = path.join(root, "work", "repo");
  const worktree = path.join(root, "state", "worktrees", "repo", "slice");
  mkdirSync(source, { recursive: true });
  mkdirSync(path.dirname(worktree), { recursive: true });
  git(source, "init", "-q", "-b", "main");
  git(source, "remote", "add", "origin", remoteUrl);
  git(source, "commit", "-q", "--allow-empty", "-m", "init");
  git(source, "worktree", "add", "-q", "-b", "feature/s", worktree, "main");
  return { root, source, worktree };
};

test("Given a main checkout, a linked worktree, and a bare-repo worktree, When sourceCheckoutOf and forgeCwdOf run, Then linked worktrees resolve to the source checkout and bare repos fall back to cwd", () => {
  const { root, source, worktree } = makeWorktreeSetup();
  expect(sourceCheckoutOf(source)).toBeNull();
  expect(forgeCwdOf(source)).toBe(source);
  expect(sourceCheckoutOf(worktree)).toBe(source);
  expect(forgeCwdOf(worktree)).toBe(source);

  const bare = path.join(root, "bare.git");
  const bareWt = path.join(root, "bare-wt");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  git(source, "push", "-q", bare, "main");
  git(bare, "worktree", "add", "-q", "-b", "feature/b", bareWt, "main");
  expect(sourceCheckoutOf(bareWt)).toBeNull();
  expect(forgeCwdOf(bareWt)).toBe(bareWt);
});

test.skipIf(process.platform === "win32")(
  "Given a folder-routed gh wrapper and a managed worktree outside the work folder, When resolveForge and resolvePushAuth run from the worktree, Then gh runs in the source checkout and picks the work account",
  () => {
    const { root, source, worktree } = makeWorktreeSetup();
    const binDir = path.join(root, "bin");
    const configDir = path.join(root, "config");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    // Fake folder-routed `gh` wrapper: checks `$PWD` to pick work vs personal.
    const ghStub = path.join(binDir, "gh");
    writeFileSync(
      ghStub,
      `#!/bin/sh
case "$PWD" in
  *"/work/"*) ACCT="alice-work"; TOK="gho_work_folder_token" ;;
  *)          ACCT="alice-personal"; TOK="gho_personal_folder_token" ;;
esac
if [ "$1" = "auth" ] && [ "$2" = "token" ]; then
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "--user" ]; then
      echo "gho_explicit_$2_token"
      exit 0
    fi
    shift
  done
  echo "$TOK"
  exit 0
fi
if [ "$1" = "api" ] && [ "$2" = "user" ]; then
  if [ "$3" = "--jq" ]; then
    echo "$ACCT"
    exit 0
  fi
  printf 'HTTP/1.1 200 OK\\r\\n\\r\\n{"login":"%s"}\\n' "$ACCT"
  exit 0
fi
if [ "$1" = "api" ] && [ "$2" = "repos/acme/repo" ]; then
  printf 'HTTP/1.1 200 OK\\r\\n\\r\\n{"id":1,"fork":false}\\n'
  exit 0
fi
exit 1
`,
    );
    chmodSync(ghStub, 0o755);

    const prevConfig = process.env.WORKIT_CONFIG;
    process.env.WORKIT_CONFIG = configDir;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      WORKIT_CONFIG: configDir,
    };
    try {
      // No workspace account configured: source checkout's folder-routed account wins.
      const resolved = resolveForge(worktree, { env });
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        const identity = resolved.data.forge.identity(null);
        expect(identity).toEqual({
          ok: true,
          data: { login: "alice-work", expected: null, matches: null },
        });
      }
      const pushAuth = resolvePushAuth(worktree, { env });
      expect(pushAuth).toEqual({
        token: "gho_work_folder_token",
        url: "https://github.com/acme/repo.git",
        kind: "github",
      });

      // Workspace naming vcs.account overrides the folder-routed source default.
      writeFileSync(
        path.join(configDir, "workspaces.json"),
        JSON.stringify({
          workspaces: [
            {
              name: "work",
              glob: `${source.replaceAll("\\", "/")}/**`,
              vcs: { provider: "github", account: "alice-explicit" },
            },
          ],
        }),
      );
      const workspaceAuth = resolvePushAuth(worktree, { env });
      expect(workspaceAuth).toEqual({
        token: "gho_explicit_alice-explicit_token",
        url: "https://github.com/acme/repo.git",
        kind: "github",
      });

      // Mismatch helper compares worktree ($PWD -> alice-personal) vs source ($PWD -> alice-work).
      const mismatch = worktreeIdentityMismatch(worktree, { apiHost: "github.com", env });
      expect(mismatch).toMatchObject({
        source,
        worktreeLogin: "alice-personal",
        sourceLogin: "alice-work",
      });
      expect(mismatch?.detail).toContain('"alice-personal"');
      expect(mismatch?.detail).toContain('"alice-work"');
      expect(mismatch?.unblock).toContain("--git-common-dir");
    } finally {
      if (prevConfig === undefined) delete process.env.WORKIT_CONFIG;
      else process.env.WORKIT_CONFIG = prevConfig;
    }
  },
);

test("Given an HTTPS remote with resolved push auth, When networkGitInvocation builds the git call, Then credentials ride URL-scoped GIT_CONFIG_* env with WORKIT_GIT_PUSH_USER and never appear in argv; cleartext non-loopback http, SSH and file remotes get none", () => {
  const { worktree } = makeWorktreeSetup();
  const httpsInv = networkGitInvocation(worktree, ["push", "origin", "HEAD"], 30_000, {
    token: "gho_secret_never_in_argv",
    url: "https://github.com/acme/repo.git",
    kind: "github",
  });
  expect(httpsInv.args.join(" ")).not.toContain("gho_secret_never_in_argv");
  expect(httpsInv.env.WORKIT_GIT_PUSH_USER).toBe("x-access-token");
  expect(httpsInv.env.WORKIT_GIT_PUSH_TOKEN).toBe("gho_secret_never_in_argv");
  const count = Number(httpsInv.env.GIT_CONFIG_COUNT);
  expect(count).toBeGreaterThanOrEqual(2);
  expect(httpsInv.env[`GIT_CONFIG_KEY_${count - 2}`]).toBe("credential.https://github.com.helper");
  expect(httpsInv.env[`GIT_CONFIG_VALUE_${count - 2}`]).toBe("");
  expect(httpsInv.env[`GIT_CONFIG_KEY_${count - 1}`]).toBe("credential.https://github.com.helper");
  expect(httpsInv.env[`GIT_CONFIG_VALUE_${count - 1}`]).toContain("$WORKIT_GIT_PUSH_USER");
  expect(httpsInv.env[`GIT_CONFIG_VALUE_${count - 1}`]).toContain("$WORKIT_GIT_PUSH_TOKEN");
  expect(httpsInv.env[`GIT_CONFIG_VALUE_${count - 1}`]).not.toContain("x-access-token");
  expect(httpsInv.env[`GIT_CONFIG_VALUE_${count - 1}`]).not.toContain("gho_secret_never_in_argv");

  // Cleartext non-loopback http:// must never carry bearer tokens.
  const cleartextInv = networkGitInvocation(worktree, ["push", "origin", "HEAD"], 30_000, {
    token: "gho_secret_never_in_argv",
    url: "http://github.com/acme/repo.git",
    kind: "github",
  });
  expect(cleartextInv.env.WORKIT_GIT_PUSH_TOKEN).toBeUndefined();
  expect(cleartextInv.env.WORKIT_GIT_PUSH_USER).toBeUndefined();

  // Loopback http:// (127.0.0.1, localhost, [::1]) stays allowed for local test servers.
  for (const loopback of [
    "http://127.0.0.1:8080/acme/repo.git",
    "http://localhost:3000/acme/repo.git",
    "http://[::1]:3000/acme/repo.git",
  ]) {
    expect(tokenSafeOrigin(loopback), loopback).not.toBeNull();
    const inv = networkGitInvocation(worktree, ["push", "origin", "HEAD"], 30_000, {
      token: "gho_local_test_token",
      url: loopback,
      kind: "github",
    });
    expect(inv.env.WORKIT_GIT_PUSH_TOKEN, loopback).toBe("gho_local_test_token");
  }

  const sshInv = networkGitInvocation(worktree, ["push", "origin", "HEAD"], 30_000, {
    token: "gho_secret_never_in_argv",
    url: "git@github.com:acme/repo.git",
    kind: "github",
  });
  expect(sshInv.env.WORKIT_GIT_PUSH_TOKEN).toBeUndefined();
});

test("Given a cleartext non-loopback http:// remote in a managed worktree, When resolvePushAuth runs, Then it refuses to inject a bearer token", () => {
  const { worktree } = makeWorktreeSetup("http://github.com/acme/repo.git");
  expect(resolvePushAuth(worktree)).toBeNull();
});

test("Given an SSH remote in a managed worktree, When resolvePushAuth runs, Then it returns null", () => {
  const { worktree } = makeWorktreeSetup("git@github.com:acme/repo.git");
  expect(resolvePushAuth(worktree)).toBeNull();
});

test("Given a linked worktree where worktree and source logins agree, When worktreeIdentityMismatch runs, Then it returns null", () => {
  const { worktree } = makeWorktreeSetup();
  expect(
    worktreeIdentityMismatch(worktree, {
      apiHost: "github.com",
      probeLogin: () => "alice-work",
    }),
  ).toBeNull();
});
