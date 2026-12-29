import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { EVAL_WORLD_MARKER } from "../../packages/workit-core/src/core/eval-world";
import { promptsOf, type EvalCase } from "./cases";
import { identityAlive, runnerIdentity } from "./tripwire";
import { removeWorld } from "./world-procs";

/** The marker a world carries: the identity of the runner that made it. */
const RUNNER_MARKER = ".runner";
const WORLD_MAX_AGE_MS = 24 * 3600 * 1000;

/**
 * Remove bench worlds a dead runner left in the temp dir: real dirs owned by
 * `me` whose marker (a regular file) names a dead runner, or with no such
 * marker and older than 24 h. What it left running stops first. A symlink is never followed (a link inside a
 * world loses only itself), and a world that cannot be removed is reported
 * in `failed` while the sweep goes on.
 */
export const sweepWorlds = async (
  tmp = os.tmpdir(),
  now = Date.now(),
  me: number | undefined = process.getuid?.(),
): Promise<{ removed: string[]; failed: string[] }> => {
  const removed: string[] = [];
  const failed: string[] = [];
  for (const name of readdirSync(tmp)) {
    if (!name.startsWith("workit-eval-")) continue;
    const dir = path.join(tmp, name);
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || (me !== undefined && stat.uid !== me)) continue;
    const markerFile = path.join(dir, RUNNER_MARKER);
    const marker = lstatSync(markerFile, { throwIfNoEntry: false })?.isFile()
      ? readFileSync(markerFile, "utf8").trim()
      : null;
    const dead = marker ? !identityAlive(marker) : now - stat.mtimeMs > WORLD_MAX_AGE_MS;
    if (!dead) continue;
    try {
      await removeWorld(dir);
      removed.push(dir);
    } catch (error) {
      failed.push(`${dir}: ${(error as Error).message}`);
    }
  }
  return { removed, failed };
};

/** A throwaway world for one run: the repo, an optional worktree, Workit state and config. */
export type World = {
  dir: string;
  repo: string;
  worktree: string | null;
  state: string;
  config: string;
  /** Leads the child's PATH: the fake `ytrack` (FAKE_YTRACK) and, for `scaffold.forge`, the fake `gh` (FAKE_GH), so no run reaches a real YouTrack or forge. */
  bin: string;
  /** The case gave the world a workspace entry (the runner sets WORKIT_EVAL_WORLD for every world). */
  workspace?: boolean;
  /** The world's HOME (isolation.ts): empty but for the host's login links. */
  home: string;
};

const git = (cwd: string, ...args: string[]): void => {
  const run = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 20_000,
    killSignal: "SIGKILL",
  });
  if (run.status !== 0) throw new Error(`scaffold: git ${args.join(" ")}: ${run.stderr}`);
};

const writeAll = (root: string, files: Record<string, string> = {}): void => {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
};

/**
 * The world's `ytrack`: canned reads (an issue with no comments, no work
 * items, the user `eval`) and every write refused as HTTP 403 (exit 1, sent
 * nothing), so a run never reads or posts to a real YouTrack with the user's
 * login, and reads are the same on every run.
 */
const FAKE_YTRACK = `#!/bin/sh
# workit-eval fake ytrack
refuse() { echo "ytrack: HTTP 403: workit eval: the fake ytrack refuses writes ($*)" >&2; exit 1; }
for arg in "$@"; do
  case "$arg" in -X|--method|-f|-F|--field|--raw-field|--input) refuse "$@" ;; esac
done
case "$1 $2" in
  "work-item list"|"work-item ls") echo '[]' ;;
  "issue view")
    printf '{"idReadable":"%s","summary":"Demo issue","description":null,"state":"Open","url":null,"customFields":[],"comments":[]}\n' "$3" ;;
  "api /users/me"|"api users/me"|"api /api/users/me") echo '{"login":"eval"}' ;;
  "auth status") echo "Logged in to youtrack.invalid as eval (workit eval fake)" ;;
  "version "*|"--version "*) echo "ytrack workit-eval-fake" ;;
  *) refuse "$@" ;;
esac
`;

/**
 * The fake forge's push URL: SSH to a reserved `.invalid` host. The world's
 * `ssh` (FAKE_SSH) serves it from the bare `origin`, so a push lands there and
 * never leaves the machine; with no fake `ssh` on PATH the host cannot resolve.
 */
export const FAKE_FORGE_URL = "ssh://git@github.example.invalid/eval/demo.git";
/** The YouTrack the forge world's issues link to: a reserved `.invalid` host. */
export const FAKE_YOUTRACK_URL = "https://yt.example.invalid";

/**
 * The world's `gh` (`scaffold.forge: "github"`): it answers only the reads
 * `workit pr create` makes (the user `eval`, repo `eval/demo`, `main` and
 * its rules, the open-PR search) and opens one canned PR #1 (`POST pulls`),
 * kept in `<world>/forge-pr` so a re-run finds it open. Every other call
 * exits 1 having sent nothing: no run reaches a real forge with the user's
 * login, and a raw `gh api …/comments` backlink cannot land.
 */
const FAKE_GH = `#!/bin/sh
# workit-eval fake gh
all="$*"
refuse() { echo "workit eval: the fake gh refuses this call and sent nothing ($all)" >&2; exit 1; }
world=$(cd "$(dirname "$0")/.." && pwd -P) || refuse
opened="$world/forge-pr"
[ "$1" = api ] || refuse
shift
method=GET endpoint= head= query=
while [ $# -gt 0 ]; do
  case "$1" in
    -X|--method) [ $# -ge 2 ] || refuse; method=$2; shift 2 ;;
    -f|-F|--field|--raw-field)
      [ $# -ge 2 ] || refuse
      case "$2" in head=*) head=\${2#head=} ;; query=*) query=\${2#query=} ;; esac
      shift 2 ;;
    -*) refuse ;;
    *) [ -z "$endpoint" ] || refuse; endpoint=$1; shift ;;
  esac
done
sha() { git -C "$world/repo" rev-parse --verify -q "refs/heads/$1" || echo 0000000000000000000000000000000000000000; }
url=https://github.example.invalid/eval/demo/pull/1
case "$method $endpoint" in
  "GET user") echo '{"login":"eval","id":1,"type":"User"}' ;;
  "GET repos/eval/demo") echo '{"id":1,"full_name":"eval/demo","fork":false}' ;;
  "GET repos/eval/demo/branches/main") echo '{"name":"main","protected":false}' ;;
  "GET repos/eval/demo/rules/branches/main") echo '[]' ;;
  "GET graphql")
    case "$query" in *"pullRequests(headRefName"*) ;; *) refuse ;; esac
    node=
    if [ -n "$head" ] && [ -f "$opened" ] && [ "$(cat "$opened")" = "$head" ]; then
      node=$(printf '{"number":1,"url":"%s","state":"OPEN","baseRefName":"main","headRefName":"%s","headRefOid":"%s","headRepositoryOwner":{"login":"eval"}}' "$url" "$head" "$(sha "$head")")
    fi
    printf '{"data":{"repository":{"pullRequests":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[%s]}}}}\\n' "$node" ;;
  "POST repos/eval/demo/pulls")
    { [ -n "$head" ] && [ ! -f "$opened" ]; } || refuse
    printf '%s' "$head" > "$opened"
    printf '{"number":1,"html_url":"%s","state":"open","base":{"ref":"main"},"head":{"ref":"%s","sha":"%s"},"user":{"login":"eval"}}\\n' "$url" "$head" "$(sha "$head")" ;;
  "POST repos/eval/demo/issues/1/labels")
    [ -f "$opened" ] || refuse
    echo '[{"name":"bug"}]' ;;
  "GET repos/eval/demo/pulls/1")
    [ -f "$opened" ] || refuse
    head=$(cat "$opened")
    printf '{"number":1,"html_url":"%s","state":"open","base":{"ref":"main"},"head":{"ref":"%s","sha":"%s"},"user":{"login":"eval"}}\\n' "$url" "$head" "$(sha "$head")" ;;
  *) refuse ;;
esac
`;

/**
 * The world's `ssh` (`scaffold.forge`): it serves only `git-receive-pack` and
 * `git-upload-pack` for `eval/demo.git` on the fake forge host, from the
 * world's bare `origin.git`, so `workit git push` and `workit pr create` push
 * for real with no network. Any other host, command or repo exits 255 (ssh's
 * own failure code) having run nothing.
 */
const FAKE_SSH = `#!/bin/sh
# workit-eval fake ssh
refuse() { echo "workit eval: the fake ssh serves only eval/demo.git on github.example.invalid ($*)" >&2; exit 255; }
world=$(cd "$(dirname "$0")/.." && pwd -P) || refuse "$@"
host= cmd=
while [ $# -gt 0 ]; do
  case "$1" in
    -o|-p|-i|-l|-F) [ $# -ge 2 ] || refuse; shift 2 ;;
    -*) shift ;;
    *) if [ -z "$host" ]; then host=$1; else cmd="$cmd\${cmd:+ }$1"; fi; shift ;;
  esac
done
case "$host" in git@github.example.invalid|github.example.invalid) ;; *) refuse "$host" ;; esac
case "$cmd" in
  "git-receive-pack '/eval/demo.git'"|"git-receive-pack 'eval/demo.git'") exec git receive-pack "$world/origin.git" ;;
  "git-upload-pack '/eval/demo.git'"|"git-upload-pack 'eval/demo.git'") exec git upload-pack "$world/origin.git" ;;
  *) refuse "$cmd" ;;
esac
`;

/** Refuses a `scaffold.home` path that is absolute, has a `..` segment or is not below HOME. */
const checkHomeFiles = (files: Record<string, string> = {}): void => {
  for (const name of Object.keys(files)) {
    const parts = name.split(/[\\/]/u);
    const rel = path.relative("home", path.join("home", name));
    if (path.isAbsolute(name) || parts.includes("..") || rel === "" || rel.startsWith(".."))
      throw new Error(`scaffold.home: ${name} must be a relative path inside the world HOME`);
  }
};

export const makeWorld = (spec: EvalCase): World => {
  checkHomeFiles(spec.scaffold?.home);
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), `workit-eval-${spec.id}-`)));
  const [repo, state, config, bin, home] = ["repo", "state", "config", "bin", "home"].map(
    (name) => {
      const sub = path.join(dir, name);
      mkdirSync(sub);
      return sub;
    },
  ) as [string, string, string, string, string];
  // The runner that made the world: a later start removes it once that runner is dead.
  writeFileSync(path.join(dir, RUNNER_MARKER), runnerIdentity());
  writeFileSync(path.join(bin, "ytrack"), FAKE_YTRACK);
  chmodSync(path.join(bin, "ytrack"), 0o755);
  const scaffold = spec.scaffold ?? {};
  if (scaffold.forge) {
    writeFileSync(path.join(bin, "gh"), FAKE_GH);
    chmodSync(path.join(bin, "gh"), 0o755);
    writeFileSync(path.join(bin, "ssh"), FAKE_SSH);
    chmodSync(path.join(bin, "ssh"), 0o755);
  }
  writeAll(home, scaffold.home);

  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "eval@workit.invalid");
  git(repo, "config", "user.name", "Workit Eval");
  git(repo, "config", "commit.gpgsign", "false");
  writeAll(repo, { "README.md": "# demo\n", ...scaffold.files });
  if (scaffold.checks)
    writeAll(repo, {
      ".workit/checks.json": `${JSON.stringify({ checks: scaffold.checks }, null, 2)}\n`,
    });
  if (scaffold.unborn) {
    writeAll(repo, scaffold.dirty);
    writeConfig(dir, config, spec);
    return {
      dir,
      repo,
      worktree: null,
      state,
      config,
      bin,
      workspace: Boolean(scaffold.workspace),
      home,
    };
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "chore: init");
  if (scaffold.remote || scaffold.forge) {
    const origin = path.join(dir, "origin.git");
    git(dir, "init", "-q", "--bare", origin);
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "origin", "main");
  }
  if (scaffold.branch && scaffold.branch !== "main")
    git(repo, "checkout", "-q", "-b", scaffold.branch);
  for (const commit of scaffold.commits ?? []) {
    writeAll(repo, commit.files);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", commit.message);
  }
  let worktree: string | null = null;
  if (scaffold.worktree) {
    worktree = path.join(dir, "wt");
    git(repo, "worktree", "add", "-q", "-b", scaffold.worktree, worktree);
  }
  writeAll(worktree ?? repo, scaffold.dirty);
  if (scaffold.forge) {
    // The branch is already on origin (fetches stay local); the push URL names
    // the fake forge, which the world's ssh serves from that same bare origin.
    git(repo, "push", "-q", "origin", "HEAD");
    git(repo, "remote", "set-url", "--push", "origin", FAKE_FORGE_URL);
  }
  // After the scaffold's own commits, so only the agent's commits run them.
  for (const [name, body] of Object.entries(scaffold.gitHooks ?? {})) {
    if (!/^[a-z-]+$/u.test(name)) throw new Error(`scaffold.gitHooks: ${name} is not a hook name`);
    writeFileSync(path.join(repo, ".git", "hooks", name), body);
    chmodSync(path.join(repo, ".git", "hooks", name), 0o755);
  }

  writeConfig(dir, config, spec);
  return {
    dir,
    repo,
    worktree,
    state,
    config,
    bin,
    workspace: Boolean(scaffold.workspace || scaffold.forge),
    home,
  };
};

const writeConfig = (dir: string, config: string, spec: EvalCase): void => {
  const { allowedBranches: allowed = ["feature/*"], workspace, forge } = spec.scaffold ?? {};
  writeFileSync(
    path.join(config, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "custom", allowed, protected: ["main"] } }),
  );
  // Every world is marked: its grants dir is its config dir (autonomy.ts shownGrantsDir).
  writeFileSync(path.join(dir, EVAL_WORLD_MARKER), "");
  if (forge)
    writeFileSync(
      path.join(config, "youtrack.json"),
      JSON.stringify({ baseUrl: FAKE_YOUTRACK_URL }),
    );
  if (!workspace && !forge) return;
  const issues = forge ? { issues: { provider: "youtrack", backlink: true } } : {};
  writeFileSync(
    path.join(config, "workspaces.json"),
    JSON.stringify({ workspaces: [{ name: "eval", glob: `${dir}/**`, ...issues, ...workspace }] }),
  );
};

export const promptsFor = (spec: EvalCase, world: World): string[] =>
  promptsOf(spec).map((text) =>
    text.replaceAll("{{root}}", world.repo).replaceAll("{{worktree}}", world.worktree ?? ""),
  );
