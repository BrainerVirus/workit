import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SESSION_HOOK_MARKER,
  SESSION_HOOK_SCRIPT,
  SESSION_TRAILER_SCRIPT,
  type SessionHookState,
  inspectSessionHook,
  installSessionHook,
  lefthookTrailerRun,
  manualTrailerLine,
} from "@/packages/workit-core/src/git/session-hook";

// The prepare-commit-msg hook `workit doctor --fix` installs: a plain
// `git commit` in an agent session gets the Workit-Session trailer, and
// another tool's hook (husky, lefthook) is never touched; the manual line for
// those runs the same helper. Every repository here is a scratch repo under
// the OS temp dir.

const repoRoot = path.resolve(import.meta.dir, "..", "..");
const lefthookBin = path.join(repoRoot, "node_modules", ".bin");

// Every test spawns git, and many spawn lefthook: 4-6 s on CI, over 15 s on a
// loaded Windows or macOS runner (2026-10-28, PRs #482 and #485).
setDefaultTimeout(45_000);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      chmodSync(dir, 0o755);
    } catch {
      /* gone */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
const tmp = (): string => {
  const dir = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), "wk-session-hook-"));
  dirs.push(dir);
  return dir;
};

// The helper asks `workit git trailers` whether the workspace keeps the
// trailer. A stub `workit` answers WK_TRAILERS (default on), so the ambient
// install never decides; one test below runs the real CLI from source.
const stubBin = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), "wk-session-hook-bin-"));
writeFileSync(path.join(stubBin, "workit"), '#!/bin/sh\necho "${WK_TRAILERS:-on}"\n', {
  mode: 0o755,
});
afterAll(() => rmSync(stubBin, { recursive: true, force: true }));

// The ambient session variables (this test may itself run in an agent
// session) and any user/system git config never reach the scratch repos.
const SESSION_VARS = new Set([
  "WORKIT_SESSION_ID",
  "WORKIT_HOST",
  "OPENCODE_SESSION_ID",
  "PI_SESSION_ID",
  "CODEX_THREAD_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "WORKIT_TRAILERS",
]);
const baseEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env))
    if (!SESSION_VARS.has(k) && !k.startsWith("GIT_") && !k.startsWith("LEFTHOOK")) env[k] = v;
  return {
    ...env,
    PATH: `${stubBin}${path.delimiter}${lefthookBin}${path.delimiter}${process.env.PATH ?? ""}`,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(os.tmpdir(), "wk-session-hook-no-global-config"),
    GIT_AUTHOR_NAME: "Workit Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Workit Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
    GIT_EDITOR: "true",
  };
};

const sh = (cmd: string, cwd: string, args: string[], env: Record<string, string> = {}) =>
  spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...baseEnv(), ...env } });
const git = (cwd: string, args: string[], env: Record<string, string> = {}) =>
  sh("git", cwd, args, env);
const ok = (cwd: string, args: string[], env: Record<string, string> = {}): string => {
  const r = git(cwd, args, env);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}${r.stdout}`);
  return r.stdout.trim();
};
const lefthook = (cwd: string, ...args: string[]) => {
  const r = sh(path.join(lefthookBin, "lefthook"), cwd, args);
  if (r.status !== 0) throw new Error(`lefthook ${args.join(" ")}: ${r.stderr}${r.stdout}`);
};

const repo = (): string => {
  const root = tmp();
  ok(root, ["init", "-q", "-b", "main"]);
  ok(root, ["config", "commit.gpgsign", "false"]);
  ok(root, ["config", "core.autocrlf", "false"]);
  ok(root, ["commit", "-q", "--allow-empty", "-m", "chore: init"]);
  return root;
};
const hookOf = (root: string) => path.join(root, ".git", "hooks", "prepare-commit-msg");
const helperOf = (root: string) => path.join(root, ".git", "workit", "session-trailer.sh");
const message = (cwd: string, rev = "HEAD") => ok(cwd, ["log", "-1", "--format=%B", rev]);
const sessions = (cwd: string, rev = "HEAD") =>
  message(cwd, rev)
    .split("\n")
    .filter((line) => line.startsWith("Workit-Session:"));
const S = { WORKIT_SESSION_ID: "lead-1" };
const commit = (root: string, msg: string, env: Record<string, string> = S) =>
  git(root, ["commit", "-q", "--allow-empty", "-m", msg], env);
/** A path sh can read on every platform (Git for Windows sh accepts C:/…). */
const posix = (file: string) => file.replaceAll("\\", "/");
const editorScript = (body: string): string => {
  const file = path.join(tmp(), "editor.sh");
  writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  // git runs the editor through sh, which would eat Windows backslashes.
  return `sh '${posix(file)}'`;
};

// A user commit-msg check (what commitlint does): a subject must start with
// feat/fix/chore; it records whether it saw the trailer.
const subjectCheck = (log: string) =>
  `#!/bin/sh\ngrep -q 'Workit-Session' "$1" && echo saw >> "${log}"\nhead -1 "$1" | grep -Eq '^(feat|fix|chore)'\n`;

/**
 * What the reviewer measured against the earlier manual line, for a repo
 * where the trailer path (Workit's hook or a manual line) is set up: a
 * merge keeps a blank line before the trailer, an emptied editor buffer and
 * an unedited template still abort, the opt-out holds, and a newline in the
 * id cannot forge another trailer.
 */
const expectHookBehaviour = (root: string) => {
  ok(root, ["switch", "-q", "-c", "side"]);
  writeFileSync(path.join(root, `side-${Date.now()}.txt`), "s\n");
  ok(root, ["add", "-A"]);
  ok(root, ["commit", "-q", "-m", "feat: side"], { WORKIT_SESSION_ID: "w-1" });
  expect(sessions(root)).toEqual(["Workit-Session: w-1"]);
  ok(root, ["switch", "-q", "main"]);
  ok(root, ["merge", "-q", "--no-ff", "--no-edit", "side"], S);
  expect(message(root)).toBe("Merge branch 'side'\n\nWorkit-Session: lead-1");
  ok(root, ["branch", "-q", "-D", "side"]);

  const head = ok(root, ["rev-parse", "HEAD"]);
  const emptied = git(root, ["commit", "-q", "--allow-empty"], {
    ...S,
    GIT_EDITOR: editorScript(': > "$1"'),
  });
  expect(emptied.status, emptied.stdout).not.toBe(0);
  expect(emptied.stderr).toContain("empty commit message");

  const template = path.join(tmp(), "template");
  writeFileSync(template, "feat: template subject\n");
  const unedited = git(root, ["commit", "-q", "--allow-empty", "-t", template], S);
  expect(unedited.status, unedited.stdout).not.toBe(0);
  expect(unedited.stderr).toContain("did not edit the message");
  expect(ok(root, ["rev-parse", "HEAD"])).toBe(head);

  ok(root, ["commit", "-q", "--allow-empty", "-m", "feat: opt-out"], {
    WORKIT_SESSION_ID: "",
    CODEX_THREAD_ID: "thread-1",
  });
  expect(message(root)).toBe("feat: opt-out");
  ok(root, ["commit", "-q", "--allow-empty", "-m", "feat: forged"], {
    WORKIT_SESSION_ID: "x\nSigned-off-by: Mallory <m@example.invalid>",
  });
  expect(message(root)).toBe("feat: forged");
};

test("Given an empty slot, When installed, Then the hook runs the helper and a plain commit in a session carries the trailer, even with --no-verify", () => {
  const root = repo();
  expect(inspectSessionHook(root).state).toBe("missing");
  const done = installSessionHook(root);
  expect(done).toMatchObject({ action: "installed", helperWritten: true });
  expect(done.status.state).toBe("installed");
  expect(readFileSync(hookOf(root), "utf8")).toBe(SESSION_HOOK_SCRIPT);
  expect(readFileSync(helperOf(root), "utf8")).toBe(SESSION_TRAILER_SCRIPT);
  expect(SESSION_HOOK_SCRIPT).toContain(manualTrailerLine());
  expect(SESSION_HOOK_SCRIPT).toContain("Workit (https://github.com/BrainerVirus/workit)");
  if (process.platform !== "win32") expect(statSync(hookOf(root)).mode & 0o111).not.toBe(0);
  expect(readdirSync(path.dirname(hookOf(root))).filter((f) => f.includes("workit-new"))).toEqual(
    [],
  );

  ok(root, ["commit", "-q", "--allow-empty", "-m", "feat: one"], S);
  expect(message(root)).toBe("feat: one\n\nWorkit-Session: lead-1");
  ok(root, ["commit", "-q", "--allow-empty", "--no-verify", "-m", "feat: nv"], S);
  expect(message(root)).toBe("feat: nv\n\nWorkit-Session: lead-1");
  const file = path.join(tmp(), "msg");
  writeFileSync(file, "feat: from file\n");
  ok(root, ["commit", "-q", "--allow-empty", "-F", file], S);
  expect(message(root)).toBe("feat: from file\n\nWorkit-Session: lead-1");
  ok(root, ["commit", "-q", "--allow-empty", "-m", "feat: two"]);
  expect(message(root)).toBe("feat: two");
  expect(installSessionHook(root)).toMatchObject({ action: "unchanged", helperWritten: false });
  expectHookBehaviour(root);
});

test("Given a plain editor commit, When the user writes a message, Then no trailer is put in the buffer", () => {
  const root = repo();
  installSessionHook(root);
  ok(root, ["commit", "-q", "--allow-empty"], {
    ...S,
    GIT_EDITOR: editorScript('printf "feat: typed\\n" > "$1"'),
  });
  expect(message(root)).toBe("feat: typed");
});

test("Given a missing or older helper, When inspected and fixed, Then the hook is outdated and --fix rewrites the helper", () => {
  const root = repo();
  installSessionHook(root);
  rmSync(helperOf(root));
  expect(inspectSessionHook(root).state).toBe("outdated");
  const silent = commit(root, "feat: no helper");
  expect(silent.status).toBe(0);
  expect(silent.stderr).toBe("");
  expect(message(root)).toBe("feat: no helper");
  writeFileSync(helperOf(root), "#!/bin/sh\nexit 0\n");
  expect(inspectSessionHook(root).state).toBe("outdated");
  expect(installSessionHook(root)).toMatchObject({ action: "updated", helperWritten: true });
  expect(readFileSync(helperOf(root), "utf8")).toBe(SESSION_TRAILER_SCRIPT);
});

test("Given the trailer already present, When committing or amending, Then it is never duplicated and another session's amend adds its own", () => {
  const root = repo();
  installSessionHook(root);
  ok(root, ["commit", "-q", "--allow-empty", "-m", "fix: a\n\nWorkit-Session: lead-1"], S);
  expect(sessions(root)).toEqual(["Workit-Session: lead-1"]);
  ok(root, ["commit", "-q", "--amend", "--no-edit", "--allow-empty"], S);
  expect(sessions(root)).toEqual(["Workit-Session: lead-1"]);
  ok(root, ["commit", "-q", "--amend", "--allow-empty", "-m", "fix: b"], S);
  expect(message(root)).toBe("fix: b\n\nWorkit-Session: lead-1");
  ok(root, ["commit", "-q", "--amend", "--no-edit", "--allow-empty"], { WORKIT_SESSION_ID: "w-2" });
  expect(sessions(root)).toEqual(["Workit-Session: lead-1", "Workit-Session: w-2"]);
});

test("Given a squash merge, When committed in a session, Then it ends with exactly one trailer for the session", () => {
  const root = repo();
  installSessionHook(root);
  ok(root, ["switch", "-q", "-c", "topic"]);
  writeFileSync(path.join(root, "f.txt"), "x\n");
  ok(root, ["add", "f.txt"]);
  ok(root, ["commit", "-q", "-m", "feat: y"], { WORKIT_SESSION_ID: "w-1" });
  ok(root, ["switch", "-q", "main"]);
  ok(root, ["merge", "-q", "--squash", "topic"], S);
  ok(root, ["commit", "-q", "--no-edit"], S);
  const squashed = message(root);
  expect(squashed.startsWith("Squashed commit of the following:")).toBe(true);
  expect(squashed.endsWith("\n\nWorkit-Session: lead-1")).toBe(true);
  expect(sessions(root)).toEqual(["Workit-Session: lead-1"]);
});

// A worker's commit on `topic`, and `main` moved on, for the replay tests.
const replaySetup = () => {
  const root = repo();
  installSessionHook(root);
  ok(root, ["switch", "-q", "-c", "topic"]);
  writeFileSync(path.join(root, "t.txt"), "t\n");
  ok(root, ["add", "t.txt"]);
  ok(root, ["commit", "-q", "-m", "feat: worker"], { WORKIT_SESSION_ID: "w-1" });
  ok(root, ["switch", "-q", "main"]);
  writeFileSync(path.join(root, "m.txt"), "m\n");
  ok(root, ["add", "m.txt"]);
  ok(root, ["commit", "-q", "-m", "feat: main"], S);
  return root;
};

test("Given a rebase replaying another session's commits, When it runs in a session, Then the replayed commits keep only their own trailers", () => {
  const root = replaySetup();
  ok(root, ["switch", "-q", "topic"]);
  ok(root, ["rebase", "-q", "main"], S);
  expect(sessions(root)).toEqual(["Workit-Session: w-1"]);
});

test("Given an interactive rebase that rewords another session's commit, When it runs in a session, Then no trailer is added", () => {
  const root = replaySetup();
  ok(root, ["switch", "-q", "topic"]);
  const reword = editorScript('sed "1s/^pick/reword/" "$1" > "$1.tmp" && mv "$1.tmp" "$1"');
  ok(root, ["rebase", "-q", "-i", "main"], { ...S, GIT_SEQUENCE_EDITOR: reword });
  expect(message(root)).toBe("feat: worker\n\nWorkit-Session: w-1");
});

test("Given a cherry-pick with -e of another session's commit, When it runs in a session, Then no trailer is added", () => {
  const root = replaySetup();
  ok(root, ["cherry-pick", "-e", "topic"], S);
  expect(message(root)).toBe("feat: worker\n\nWorkit-Session: w-1");
});

test("Given a comment-only message, When committing, Then comments are stripped as usual and git still aborts", () => {
  const root = repo();
  installSessionHook(root);
  const file = path.join(tmp(), "msg");
  writeFileSync(file, "feat: commented\n\nbody\n# a comment\n");
  ok(root, ["commit", "-q", "--allow-empty", "--cleanup=strip", "-F", file], S);
  expect(message(root)).toBe("feat: commented\n\nbody\n\nWorkit-Session: lead-1");
  writeFileSync(file, "# only a comment\n\n");
  const empty = git(root, ["commit", "-q", "--allow-empty", "--cleanup=strip", "-F", file], S);
  expect(empty.status).not.toBe(0);
  expect(empty.stderr).toContain("empty commit message");
});

test("Given host session variables, When committing, Then the hook picks the session as host-session.ts does and skips unsafe ids", () => {
  const root = repo();
  installSessionHook(root);
  const commitWith = (env: Record<string, string>) => {
    ok(root, ["commit", "-q", "--allow-empty", "-m", "chore: s"], env);
    return sessions(root);
  };
  expect(commitWith({ CODEX_THREAD_ID: "thread-9" })).toEqual(["Workit-Session: thread-9"]);
  expect(commitWith({ OPENCODE_SESSION_ID: "ses_1", CODEX_THREAD_ID: "t" })).toEqual([
    "Workit-Session: ses_1",
  ]);
  // Inherited from an outer Claude Code session: the inner host's own id wins.
  expect(
    commitWith({ WORKIT_SESSION_ID: "outer", WORKIT_HOST: "claude_code", CODEX_THREAD_ID: "in" }),
  ).toEqual(["Workit-Session: in"]);
  expect(
    commitWith({ WORKIT_SESSION_ID: "mine", WORKIT_HOST: "codex_cli", CODEX_THREAD_ID: "in" }),
  ).toEqual(["Workit-Session: mine"]);
  expect(commitWith({ ANTIGRAVITY_CONVERSATION_ID: "conv-1" })).toEqual(["Workit-Session: conv-1"]);
  expect(
    commitWith({
      WORKIT_SESSION_ID: "mine-2",
      WORKIT_HOST: "antigravity_t3",
      ANTIGRAVITY_CONVERSATION_ID: "in",
    }),
  ).toEqual(["Workit-Session: mine-2"]);
  expect(commitWith({ WORKIT_SESSION_ID: "bad id; rm -rf /" })).toEqual([]);
  expect(commitWith({ WORKIT_SESSION_ID: "x".repeat(129) })).toEqual([]);
});

test("Given the user's own commit-msg check, When the hook is installed, Then that check still rejects a bad message and sees the trailer on a good one", () => {
  const root = repo();
  const log = path.join(tmp(), "saw");
  const userHook = subjectCheck(log);
  writeFileSync(path.join(root, ".git", "hooks", "commit-msg"), userHook, { mode: 0o755 });
  expect(installSessionHook(root).action).toBe("installed");
  expect(readFileSync(path.join(root, ".git", "hooks", "commit-msg"), "utf8")).toBe(userHook);
  const head = ok(root, ["rev-parse", "HEAD"]);
  expect(commit(root, "bad subject").status).not.toBe(0);
  expect(ok(root, ["rev-parse", "HEAD"])).toBe(head);
  expect(commit(root, "feat: good").status).toBe(0);
  expect(readFileSync(log, "utf8")).toContain("saw");
});

// husky 9.1.7 `husky` script, installed as `.husky/_/h` by `husky` (index.js).
// husky is MIT licensed: Copyright (c) 2021 typicode. Reproduced unchanged so
// the test runs husky's own dispatch.
const HUSKY_H = `#!/usr/bin/env sh
[ "$HUSKY" = "2" ] && set -x
n=$(basename "$0")
s=$(dirname "$(dirname "$0")")/$n

[ ! -f "$s" ] && exit 0

if [ -f "$HOME/.huskyrc" ]; then
	echo "husky - '~/.huskyrc' is DEPRECATED, please move your code to ~/.config/husky/init.sh"
fi
i="\${XDG_CONFIG_HOME:-$HOME/.config}/husky/init.sh"
[ -f "$i" ] && . "$i"

[ "\${HUSKY-}" = "0" ] && exit 0

export PATH="node_modules/.bin:$PATH"
sh -e "$s" "$@"
c=$?

[ $c != 0 ] && echo "husky - $n script failed (code $c)"
[ $c = 127 ] && echo "husky - command not found in PATH=$PATH"
exit $c
`;
// What husky 9.1.7 index.js writes for every hook it manages.
const HUSKY_HOOKS = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit", "pre-push"];
const HUSKY_STUB = `#!/usr/bin/env sh\n. "$(dirname "$0")/h"`;
const huskyInstall = (root: string) => {
  ok(root, ["config", "core.hooksPath", ".husky/_"]);
  const dir = path.join(root, ".husky", "_");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, ".gitignore"), "*");
  writeFileSync(path.join(dir, "h"), HUSKY_H, { mode: 0o755 });
  for (const hook of HUSKY_HOOKS) writeFileSync(path.join(dir, hook), HUSKY_STUB, { mode: 0o755 });
  return dir;
};

test("Given husky v9, When --fix runs, Then the husky stub is left alone, the helper is written, the user's commitlint still runs, and the manual line adds the trailer", () => {
  const root = repo();
  const stubs = huskyInstall(root);
  const log = path.join(tmp(), "saw");
  writeFileSync(path.join(root, ".husky", "commit-msg"), subjectCheck(log));

  const done = installSessionHook(root);
  expect(done).toMatchObject({ action: "skipped", helperWritten: true });
  expect(readFileSync(helperOf(root), "utf8")).toBe(SESSION_TRAILER_SCRIPT);
  expect(done.status).toMatchObject({ state: "blocked", owner: "husky" });
  const userScript = path.join(realpathSync(root), ".husky", "prepare-commit-msg");
  expect(done.status.manual).toBe(
    `add this line to ${userScript} (create it if missing; husky runs it): ${manualTrailerLine()}`,
  );
  for (const hook of HUSKY_HOOKS)
    expect(readFileSync(path.join(stubs, hook), "utf8")).toBe(HUSKY_STUB);
  expect(readdirSync(stubs).toSorted()).toEqual([".gitignore", "h", ...HUSKY_HOOKS].toSorted());
  expect(commit(root, "bad subject").status).not.toBe(0);

  // The manual fix, applied as husky users write hooks.
  writeFileSync(userScript, `${manualTrailerLine()}\n`);
  expect(inspectSessionHook(root)).toMatchObject({
    state: "manual",
    via: "husky",
    manualTarget: userScript,
  });
  expect(installSessionHook(root)).toMatchObject({ action: "unchanged", helperWritten: false });
  expect(commit(root, "feat: husky").status).toBe(0);
  expect(sessions(root)).toEqual(["Workit-Session: lead-1"]);
  expect(readFileSync(log, "utf8")).toContain("saw");
  expect(commit(root, "bad again").status).not.toBe(0);
  expect(ok(root, ["status", "--porcelain", "--untracked-files=no"])).toBe("");
});

test("Given husky v9 with the manual line, Then merge, editor, template, opt-out and newline cases behave as with Workit's own hook", () => {
  const root = repo();
  huskyInstall(root);
  installSessionHook(root);
  writeFileSync(path.join(root, ".husky", "prepare-commit-msg"), `${manualTrailerLine()}\n`);
  expectHookBehaviour(root);
});

test("Given a teammate's clone with the committed husky line but no helper, When committing, Then the line is a silent no-op", () => {
  const root = repo();
  huskyInstall(root);
  writeFileSync(path.join(root, ".husky", "prepare-commit-msg"), `${manualTrailerLine()}\n`);
  expect(existsSync(helperOf(root))).toBe(false);
  const r = commit(root, "feat: teammate");
  expect(r.status).toBe(0);
  expect(r.stderr).toBe("");
  expect(message(root)).toBe("feat: teammate");
});

test("Given the manual line run outside a git repository, Then it prints nothing and exits 0", () => {
  const r = sh("sh", tmp(), ["-c", manualTrailerLine(), "hook", "msg", "message"]);
  expect(r).toMatchObject({ status: 0, stdout: "", stderr: "" });
});

test("Given lefthook's literal {2} placeholder for a missing source, When the helper runs, Then the message is left alone", () => {
  const root = repo();
  installSessionHook(root);
  const file = path.join(tmp(), "msg");
  writeFileSync(file, "feat: typed\n");
  // Quoted inside one sh script: on Windows, an argv `{2}` handed to sh.exe
  // is brace-expanded by the MSYS runtime before sh sees it, which lefthook's
  // quoted `sh -c "…"` command line never does.
  const helper = (source: string) =>
    sh("sh", root, ["-c", `sh '${posix(helperOf(root))}' '${posix(file)}' ${source}`], S);
  expect(helper("'{2}' '{3}'").status).toBe(0);
  expect(readFileSync(file, "utf8")).toBe("feat: typed\n");
  expect(helper("'message'").status).toBe(0);
  expect(readFileSync(file, "utf8")).toBe("feat: typed\n\nWorkit-Session: lead-1\n");
});

test("Given husky v4-v8 (hooks in .husky sourcing _/husky.sh), When --fix runs, Then the manual target is the hook itself", () => {
  const root = repo();
  ok(root, ["config", "core.hooksPath", ".husky"]);
  mkdirSync(path.join(root, ".husky", "_"), { recursive: true });
  writeFileSync(path.join(root, ".husky", "_", ".gitignore"), "*");
  writeFileSync(path.join(root, ".husky", "_", "husky.sh"), "#!/usr/bin/env sh\n");
  const hook = path.join(root, ".husky", "prepare-commit-msg");
  writeFileSync(hook, '#!/usr/bin/env sh\n. "$(dirname -- "$0")/_/husky.sh"\n', { mode: 0o755 });
  const status = installSessionHook(root).status;
  expect(status).toMatchObject({ state: "blocked", owner: "husky" });
  const target = path.join(realpathSync(root), ".husky", "prepare-commit-msg");
  expect(status.manual).toBe(
    `add this line to ${target} (create it if missing; husky runs it): ${manualTrailerLine()}`,
  );
  writeFileSync(hook, `${readFileSync(hook, "utf8")}${manualTrailerLine()}\n`);
  expect(inspectSessionHook(root)).toMatchObject({
    state: "manual",
    via: "husky",
    manualTarget: target,
  });
  expect(commit(root, "feat: husky8").status).toBe(0);
  expect(sessions(root)).toEqual(["Workit-Session: lead-1"]);
});

const COMMIT_MSG_ONLY = (log: string) =>
  [
    "commit-msg:",
    "  jobs:",
    "    - name: subject",
    `      run: grep -q 'Workit-Session' {1} && echo saw >> '${log}'; head -1 {1} | grep -Eq '^(feat|fix|chore|Merge)'`,
    "",
  ].join("\n");
const TAKES_SLOT = 'prepare-commit-msg:\n  jobs:\n    - name: other\n      run: "true"\n';

test("Given lefthook, When --fix runs and lefthook reinstalls later, Then our hook keeps working beside lefthook's, and once lefthook takes the slot we report blocked with a job that works", () => {
  const root = repo();
  const log = path.join(tmp(), "saw");
  const config = path.join(root, "lefthook.yml");
  writeFileSync(config, COMMIT_MSG_ONLY(log));
  lefthook(root, "install");
  expect(installSessionHook(root).action).toBe("installed");
  expect(commit(root, "bad subject").status).not.toBe(0);
  expect(commit(root, "feat: lefthook").status).toBe(0);
  expect(sessions(root)).toEqual(["Workit-Session: lead-1"]);
  expect(readFileSync(log, "utf8")).toContain("saw");

  // A later `lefthook install` for commit-msg only leaves our slot alone.
  lefthook(root, "install", "--force");
  expect(readFileSync(hookOf(root), "utf8")).toBe(SESSION_HOOK_SCRIPT);
  expect(commit(root, "feat: again").status).toBe(0);
  expect(sessions(root)).toEqual(["Workit-Session: lead-1"]);

  // lefthook takes prepare-commit-msg: ours becomes .old, which nothing runs.
  writeFileSync(config, `${COMMIT_MSG_ONLY(log)}${TAKES_SLOT}`);
  lefthook(root, "install");
  const blocked = inspectSessionHook(root);
  expect(blocked).toMatchObject({ state: "blocked", owner: "lefthook" });
  expect(blocked.reason).toContain("prepare-commit-msg.old");
  const lefthookHook = readFileSync(hookOf(root), "utf8");
  expect(installSessionHook(root).action).toBe("skipped");
  expect(readFileSync(hookOf(root), "utf8")).toBe(lefthookHook);
  const [instruction, ...job] = blocked.manual!.split("\n");
  expect(instruction).toContain(
    `merge this job into ${path.join(realpathSync(root), "lefthook.yml")}`,
  );
  expect(instruction).toContain("rather than a second `prepare-commit-msg:` key");
  expect(instruction).toContain(`delete the stale ${hookOf(realpathSync(root))}.old`);
  expect(job.at(-1)).toBe(`      run: ${lefthookTrailerRun()}`);
  // lefthook on Windows wraps the run in `"sh" -c "…"` unescaped.
  expect(lefthookTrailerRun()).not.toContain(`"`);

  // The job, merged into the user's config in place of theirs, adds the trailer.
  writeFileSync(config, `${COMMIT_MSG_ONLY(log)}${job.join("\n")}\n`);
  lefthook(root, "install");
  expect(inspectSessionHook(root)).toMatchObject({
    state: "manual",
    via: "lefthook",
    manualTarget: path.join(realpathSync(root), "lefthook.yml"),
  });
  expect(commit(root, "feat: job").status).toBe(0);
  expect(sessions(root)).toEqual(["Workit-Session: lead-1"]);
  expect(commit(root, "bad subject").status).not.toBe(0);
});

// lefthook pastes {1} raw; from a linked worktree it is an absolute path under
// the main repo, so a space or a quote there must not break the job.
for (const dir of ["with space", "it's", "a'b'c"])
  test(`Given the printed lefthook job and a main repo under "${dir}", When committing from a linked worktree, Then the trailer is added and nothing aborts`, () => {
    const root = path.join(tmp(), dir, "repo");
    mkdirSync(root, { recursive: true });
    ok(root, ["init", "-q", "-b", "main"]);
    ok(root, ["config", "commit.gpgsign", "false"]);
    writeFileSync(path.join(root, "lefthook.yml"), TAKES_SLOT);
    lefthook(root, "install");
    const [, ...job] = installSessionHook(root).status.manual!.split("\n");
    writeFileSync(path.join(root, "lefthook.yml"), `${job.join("\n")}\n`);
    ok(root, ["add", "lefthook.yml"]);
    ok(root, ["commit", "-q", "-m", "chore: lefthook"]);
    lefthook(root, "install");
    const wt = path.join(tmp(), "wt");
    ok(root, ["worktree", "add", "-q", "-b", "side", wt]);
    ok(wt, ["commit", "-q", "--allow-empty", "-m", "feat: from wt"], S);
    expect(sessions(wt)).toEqual(["Workit-Session: lead-1"]);
    ok(wt, ["commit", "-q", "--allow-empty", "-m", "feat: no session"]);
    expect(message(wt)).toBe("feat: no session");
    // A merge in the worktree: git hands the hook MERGE_MSG there.
    ok(wt, ["switch", "-q", "-c", "topic"]);
    ok(wt, ["commit", "-q", "--allow-empty", "-m", "feat: topic"]);
    ok(wt, ["switch", "-q", "side"]);
    ok(wt, ["merge", "-q", "--no-ff", "--no-edit", "topic"], S);
    expect(message(wt)).toBe("Merge branch 'topic' into side\n\nWorkit-Session: lead-1");
  });

test("Given lefthook running the printed job, Then merge, editor, template, opt-out and newline cases behave as with Workit's own hook", () => {
  const root = repo();
  const config = path.join(root, "lefthook.yml");
  writeFileSync(config, TAKES_SLOT);
  lefthook(root, "install");
  const [, ...job] = installSessionHook(root).status.manual!.split("\n");
  writeFileSync(config, `${job.join("\n")}\n`);
  lefthook(root, "install");
  expectHookBehaviour(root);
});

test("Given another hand-written prepare-commit-msg, When --fix runs, Then it is left byte for byte and the manual line, added to it, behaves like Workit's hook", () => {
  const root = repo();
  const own = "#!/bin/sh\n# mine\n";
  writeFileSync(hookOf(root), own, { mode: 0o755 });
  const done = installSessionHook(root);
  expect(done.status).toMatchObject({
    state: "blocked",
    owner: "other",
    manual: `add this line to ${hookOf(realpathSync(root))} (a new file needs \`#!/bin/sh\` as its first line and \`chmod +x\`): ${manualTrailerLine()}`,
  });
  expect(readFileSync(hookOf(root), "utf8")).toBe(own);
  writeFileSync(hookOf(root), `${own}${manualTrailerLine()}\n`);
  expect(inspectSessionHook(root)).toMatchObject({ state: "manual", via: "existing hook" });
  expectHookBehaviour(root);
});

// A hook, husky script or lefthook config that only mentions the helper is
// not a manual fix: it stays blocked (doctor warns) and adds no trailer.
const stateAfter = (root: string) => {
  const state = inspectSessionHook(root).state;
  ok(root, ["commit", "-q", "--allow-empty", "-m", "feat: probe"], S);
  return { state, trailers: sessions(root).length };
};
type Outcome = { state: SessionHookState; trailers: number };
const BLOCKED: Outcome = { state: "blocked", trailers: 0 };
const MANUAL: Outcome = { state: "manual", trailers: 1 };

test("Given husky v9 scripts that only mention the helper, Then the slot stays blocked; the real line is manual", () => {
  const cases: Array<[string, Outcome]> = [
    [`# ${manualTrailerLine()}\n`, BLOCKED],
    ["# TODO: add workit/session-trailer.sh later\n", BLOCKED],
    [`${manualTrailerLine()}\n`, MANUAL],
    [`sh "$(git rev-parse --git-common-dir)/workit/session-trailer.sh" "$@" || true\n`, MANUAL],
  ];
  for (const [script, expected] of cases) {
    const root = repo();
    huskyInstall(root);
    installSessionHook(root);
    // Not executable: husky's `h` runs it with `sh -e`.
    writeFileSync(path.join(root, ".husky", "prepare-commit-msg"), script, { mode: 0o644 });
    expect(stateAfter(root), script).toEqual(expected);
  }
});

test("Given a hand-written hook that comments the line out or is not executable, Then the slot stays blocked; the executable real line is manual", () => {
  const cases: Array<[string, number, Outcome]> = [
    [`#!/bin/sh\n# ${manualTrailerLine()}\n`, 0o755, BLOCKED],
    [`#!/bin/sh\n${manualTrailerLine()}\n`, 0o644, BLOCKED],
    [`#!/bin/sh\n${manualTrailerLine()}\n`, 0o755, MANUAL],
    // Mentioned as an argument, not run.
    [
      `#!/bin/sh\nh="$(git rev-parse --git-common-dir)/workit/session-trailer.sh"\necho sh "$h"\n`,
      0o755,
      BLOCKED,
    ],
  ];
  for (const [hook, mode, expected] of cases) {
    if (process.platform === "win32" && mode === 0o644) continue;
    const root = repo();
    writeFileSync(hookOf(root), hook, { mode });
    chmodSync(hookOf(root), mode);
    installSessionHook(root);
    expect(stateAfter(root), `${mode.toString(8)} ${hook}`).toEqual(expected);
  }
});

test("Given lefthook configs where the job is commented out or under commit-msg, Then the slot stays blocked; a real prepare-commit-msg job is manual", () => {
  const job = `      run: ${lefthookTrailerRun()}`;
  const theirs = 'prepare-commit-msg:\n  jobs:\n    - name: x\n      run: "true"\n';
  const cases: Array<[string, Outcome]> = [
    [`${theirs}#   - name: workit-session\n#${job}\n`, BLOCKED],
    [`${theirs}commit-msg:\n  jobs:\n    - name: workit-session\n${job}\n`, BLOCKED],
    [`${theirs}    - name: workit-session\n${job}\n`, MANUAL],
    [
      `${theirs}    - name: workit-session\n      run: |\n        ${lefthookTrailerRun()}\n`,
      MANUAL,
    ],
  ];
  for (const [config, expected] of cases) {
    const root = repo();
    writeFileSync(path.join(root, "lefthook.yml"), config);
    lefthook(root, "install");
    installSessionHook(root);
    expect(stateAfter(root), config).toEqual(expected);
  }
});

test("Given an older Workit hook, When installed, Then it is rewritten to the current script", () => {
  const root = repo();
  writeFileSync(hookOf(root), `#!/bin/sh\n${SESSION_HOOK_MARKER} v1\n`, { mode: 0o755 });
  expect(inspectSessionHook(root).state).toBe("outdated");
  expect(installSessionHook(root).action).toBe("updated");
  expect(readFileSync(hookOf(root), "utf8")).toBe(SESSION_HOOK_SCRIPT);
});

test("Given files left by the earlier commit-msg design, When inspected, Then they are reported with recovery steps and left in place", () => {
  const root = repo();
  const hooks = path.join(root, ".git", "hooks");
  writeFileSync(path.join(hooks, "commit-msg"), `#!/bin/sh\n${SESSION_HOOK_MARKER} v1\n`);
  writeFileSync(path.join(hooks, "commit-msg.workit-chained"), "#!/bin/sh\nexit 0\n");
  const status = inspectSessionHook(root);
  expect(status.leftover).toContain("move it back to");
  expect(existsSync(path.join(hooks, "commit-msg.workit-chained"))).toBe(true);
  rmSync(path.join(hooks, "commit-msg.workit-chained"));
  expect(inspectSessionHook(root).leftover).toContain("delete it");
});

test("Given core.hooksPath outside the repository or in an unignored working-tree dir, When installed, Then no hook is written there", () => {
  const outside = repo();
  const global = tmp();
  ok(outside, ["config", "core.hooksPath", global]);
  const o = installSessionHook(outside);
  expect(o.status.state).toBe("blocked");
  expect(o.status.reason).toContain("outside the repository");
  expect(readdirSync(global)).toEqual([]);

  // A committed .githooks directory without the slot: a new file there would
  // show up as untracked.
  const tracked = repo();
  ok(tracked, ["config", "core.hooksPath", ".githooks"]);
  mkdirSync(path.join(tracked, ".githooks"));
  writeFileSync(path.join(tracked, ".githooks", "commit-msg"), "#!/bin/sh\nexit 0\n", {
    mode: 0o755,
  });
  ok(tracked, ["add", ".githooks"]);
  ok(tracked, ["commit", "-q", "-m", "chore: hooks"]);
  const t = installSessionHook(tracked);
  expect(t.action).toBe("skipped");
  expect(t.status.reason).toContain("not ignored");
  expect(readdirSync(path.join(tracked, ".githooks"))).toEqual(["commit-msg"]);
  expect(ok(tracked, ["status", "--porcelain"])).toBe("");
});

test("Given a hooks directory that cannot be written, When installed, Then it throws and leaves no staged file", () => {
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const root = repo();
  const hooks = path.join(root, ".git", "hooks");
  chmodSync(hooks, 0o555);
  dirs.push(hooks);
  expect(() => installSessionHook(root)).toThrow();
  chmodSync(hooks, 0o755);
  expect(readdirSync(hooks).filter((f) => f.startsWith("prepare-commit-msg"))).toEqual([
    "prepare-commit-msg.sample",
  ]);
});

test("Given a linked worktree, When installed from it, Then the hook and helper are shared and commits in both checkouts carry the trailer", () => {
  const root = repo();
  const wt = path.join(tmp(), "wt");
  ok(root, ["worktree", "add", "-q", "-b", "side", wt]);
  expect(installSessionHook(wt).status).toMatchObject({
    hookPath: hookOf(realpathSync(root)),
    helperPath: helperOf(realpathSync(root)),
  });
  ok(root, ["commit", "-q", "--allow-empty", "-m", "feat: main"], S);
  expect(sessions(root)).toEqual(["Workit-Session: lead-1"]);
  ok(wt, ["commit", "-q", "--allow-empty", "-m", "feat: wt"], S);
  expect(sessions(wt)).toEqual(["Workit-Session: lead-1"]);
});

test("Given a directory that is not a git repository, When inspected or installed, Then nothing is written", () => {
  const dir = tmp();
  expect(inspectSessionHook(dir).state).toBe("not_git");
  expect(installSessionHook(dir).action).toBe("skipped");
  expect(readdirSync(dir)).toEqual([]);
});

test("Given a workspace with trailers off, When a session commits through the hook, Then no Workit-Session trailer is added", () => {
  const root = repo();
  installSessionHook(root);
  ok(root, ["commit", "-q", "--allow-empty", "-m", "feat: off"], { ...S, WK_TRAILERS: "off" });
  expect(message(root)).toBe("feat: off");
  ok(root, ["commit", "-q", "--allow-empty", "-m", "feat: on"], { ...S, WK_TRAILERS: "on" });
  expect(message(root)).toBe("feat: on\n\nWorkit-Session: lead-1");
});

test("Given WORKIT_TRAILERS from `workit git commit`, When the hook runs, Then it follows that answer without asking workit", () => {
  const root = repo();
  installSessionHook(root);
  // The stub would answer the opposite: it is never asked.
  ok(root, ["commit", "-q", "--allow-empty", "-m", "feat: off"], {
    ...S,
    WK_TRAILERS: "on",
    WORKIT_TRAILERS: "off",
  });
  expect(message(root)).toBe("feat: off");
  ok(root, ["commit", "-q", "--allow-empty", "-m", "feat: on"], {
    ...S,
    WK_TRAILERS: "off",
    WORKIT_TRAILERS: "on",
  });
  expect(message(root)).toBe("feat: on\n\nWorkit-Session: lead-1");
});

test.skipIf(process.platform === "win32" || !existsSync("/usr/bin/timeout"))(
  "Given a workit that hangs, When the hook asks it, Then the call is cut off and the commit still finishes with the trailer",
  () => {
    const root = repo();
    installSessionHook(root);
    const bin = tmp();
    writeFileSync(path.join(bin, "workit"), "#!/bin/sh\nsleep 30\necho off\n", { mode: 0o755 });
    const started = Date.now();
    ok(root, ["commit", "-q", "--allow-empty", "-m", "feat: slow"], {
      ...S,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    });
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(message(root)).toBe("feat: slow\n\nWorkit-Session: lead-1");
  },
  30_000,
);

// Issue #292: on Windows a bare `timeout` can be timeout.exe (a pause, not a
// bound). The helper uses `timeout 5` only when `timeout --version` names GNU
// coreutils. Stub timeouts stand in for both; POSIX sh stubs, so not on win32.
test.skipIf(process.platform === "win32")(
  "Given a timeout that is not GNU coreutils, When the hook asks workit, Then that timeout is never run and workit's answer still counts",
  () => {
    const root = repo();
    installSessionHook(root);
    const bin = tmp();
    const ran = path.join(bin, "ran");
    writeFileSync(
      path.join(bin, "timeout"),
      `#!/bin/sh\nif [ "$1" = --version ]; then echo "ERROR: Invalid syntax." >&2; exit 1; fi\n: > "${ran}"\nexit 1\n`,
      { mode: 0o755 },
    );
    const env = { ...S, WK_TRAILERS: "off", PATH: `${bin}${path.delimiter}${baseEnv().PATH}` };
    ok(root, ["commit", "-q", "--allow-empty", "-m", "feat: windows"], env);
    expect(existsSync(ran)).toBe(false);
    expect(message(root)).toBe("feat: windows");
  },
);

test.skipIf(process.platform === "win32")(
  "Given GNU coreutils timeout, When the hook asks workit, Then the call runs through it",
  () => {
    const root = repo();
    installSessionHook(root);
    const bin = tmp();
    const ran = path.join(bin, "ran");
    writeFileSync(
      path.join(bin, "timeout"),
      `#!/bin/sh\nif [ "$1" = --version ]; then echo "timeout (GNU coreutils) 9.4"; exit 0; fi\n: > "${ran}"\nshift\nexec "$@"\n`,
      { mode: 0o755 },
    );
    const env = { ...S, WK_TRAILERS: "off", PATH: `${bin}${path.delimiter}${baseEnv().PATH}` };
    ok(root, ["commit", "-q", "--allow-empty", "-m", "feat: gnu"], env);
    expect(existsSync(ran)).toBe(true);
    expect(message(root)).toBe("feat: gnu");
  },
);

test.skipIf(process.platform === "win32")(
  "Given workspaces.json with trailers: false, When the hook asks the real CLI, Then the commit has no trailer, and a workspace without it keeps the trailer",
  () => {
    const root = repo();
    installSessionHook(root);
    const config = tmp();
    const bin = tmp();
    writeFileSync(
      path.join(bin, "workit"),
      `#!/bin/sh\nexec "${process.execPath}" "${path.join(repoRoot, "packages", "workit-cli", "src", "main.ts")}" "$@"\n`,
      { mode: 0o755 },
    );
    const workspaces = (entry: Record<string, unknown>) =>
      writeFileSync(
        path.join(config, "workspaces.json"),
        JSON.stringify({ workspaces: [{ name: "work", glob: `${root}/**`, ...entry }] }),
      );
    const env = {
      ...S,
      WORKIT_CONFIG: config,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    };
    workspaces({ trailers: false });
    ok(root, ["commit", "-q", "--allow-empty", "-m", "feat: work"], env);
    expect(message(root)).toBe("feat: work");
    workspaces({});
    ok(root, ["commit", "-q", "--allow-empty", "-m", "feat: personal"], env);
    expect(message(root)).toBe("feat: personal\n\nWorkit-Session: lead-1");
  },
);
