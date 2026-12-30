// #1514: a commit, a merge or skipped hooks on a protected branch are refused
// only in a real checkout, never in a repository under the temp dir or Workit's
// state dir. What decides is where the repository is, not the words that name it.
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";
import {
  antigravityAdapter,
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
} from "@/packages/workit-core/src/hooks/index";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";
import { guardOf, payloadOf } from "@/scripts/replay-hooks";
import { tempRoot } from "./hook-fixtures";

setDefaultTimeout(process.platform === "win32" ? 60_000 : 30_000);

const root = realpathSync.native(tempRoot("workit-throwaway-"));
/** Spelled with `/`, as a shell takes it on Windows too. */
const sh = (file: string) => file.replaceAll("\\", "/");
const at = (...parts: string[]) => sh(path.join(root, ...parts));
const TEMP = ["TMPDIR", "TMP", "TEMP"];
const saved = TEMP.map((key) => [key, process.env[key]] as const);
const state = process.env.WORKIT_STATE_DIR as string;

const git = (cwd: string, ...args: string[]) => {
  const run = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 20_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
};
/** A repository on main with a commit, that Workit worked in. */
const repo = (dir: string) => {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  mkdirSync(path.join(dir, ".git", "workit"), { recursive: true });
  return dir;
};

const real = at("projects", "app");
const temp = at("tmp", "app");
const scratch = sh(path.join(state, "scratch", "app", "fix"));

beforeAll(() => {
  for (const dir of [real, temp, scratch]) repo(dir);
  symlinkSync(real, at("tmp", "link"), "junction");
  for (const dir of [path.join(real, "sub"), path.join(temp, "plain")]) mkdirSync(dir);
  symlinkSync(path.join(real, "sub"), path.join(temp, "deep"), "junction");
  // A worktree of the real repository keeps its commits there, wherever it is.
  git(real, "branch", "develop");
  git(real, "worktree", "add", "-q", at("tmp", "tree"), "develop");
  for (const key of TEMP) process.env[key] = at("tmp");
});
// Each host is another live session in the same checkouts.
beforeEach(() => rmSync(path.join(state, "live-sessions"), { recursive: true, force: true }));
afterAll(() => {
  for (const [key, value] of saved) process.env[key] = value;
  rmSync(root, { recursive: true, force: true });
  rmSync(path.join(state, "scratch"), { recursive: true, force: true });
});

let sessions = 0;
const judges = {
  "claude-code": claudeCodeAdapter,
  codex: codexAdapter,
  antigravity: antigravityAdapter,
};
const HOSTS = [...(Object.keys(judges) as Array<keyof typeof judges>), "opencode"] as const;
/** The guard that refuses `command` on `host`, or null. */
const refusedBy = (host: (typeof HOSTS)[number], cwd: string, command: string) => {
  if (host !== "opencode") {
    const payload = payloadOf(host, { command, cwd, session: `throw-${++sessions}` }, 1);
    return guardOf(dispatchHook(judges[host], payload).json);
  }
  const event = { sessionID: "s", action: "shell", resources: [command], effect: "allow" };
  evaluateShellPermission(cwd, event);
  return guardOf({ decision: event.effect, reason: (event as { message?: string }).message });
};

const SKIPS = [
  "git commit --no-verify -m x",
  "git -c core.hooksPath=/dev/null commit -m x",
  "git config core.hooksPath /dev/null",
];
const COMMITS = ["git commit -am x", "git merge feature/x", "git cherry-pick abc123"];

test.each([...HOSTS])(
  "Given a repository on main under the temp dir and one in a scratch folder, When %s judges a commit, a merge or skipped hooks there, Then they run; in a real checkout each is refused",
  (host) => {
    for (const command of [...COMMITS, ...SKIPS]) {
      for (const dir of [temp, scratch]) {
        expect(refusedBy(host, dir, command), command).toBeNull();
        expect(refusedBy(host, real, `cd ${dir} && ${command}`), command).toBeNull();
      }
      expect(refusedBy(host, real, command), command).toBe(
        SKIPS.includes(command) ? "skipped hooks" : "protected branch commit",
      );
    }
  },
);

test.each([...HOSTS])(
  "Given a real checkout named through the temp dir (a symlink, a split parent step, a worktree of it, its git dir, a here-document, a shell's script), When %s judges a commit there, Then it is refused",
  (host) => {
    const through = [
      `cd ${at("tmp", "link")} && git commit -m x`,
      `git -C ${at("tmp", "link")} commit -m x`,
      `cd ${at("tmp")}/.\\\n./projects/app && git commit -m x`,
      `cd ${at("tmp")}/"..""/projects"/app && g''it commit -m x`,
      `cd ${temp} && git --git-dir=${real}/.git commit -m x`,
      `cd ${temp} && GIT_DIR=${real}/.git git commit -m x`,
      `cd ${at("tmp", "tree")} && git commit -m x`,
      `cd ${at("tmp", "link")} && git commit -F - <<'E'\nx\nE`,
      `bash -c 'git -C ${real} commit -m x'`,
    ];
    for (const command of through)
      expect(refusedBy(host, temp, command), command).toBe("protected branch commit");
  },
);

test.each([...HOSTS])(
  "Given a throwaway repository, When %s judges a `git config` that writes a file it names or another scope than that repository's own, Then it is refused as in a real checkout",
  (host) => {
    const file = `${real}/.git/config`;
    for (const where of [
      "--global",
      "--system",
      "--glob",
      "--sys",
      `-f ${file}`,
      `--file ${file}`,
      `--file=${file}`,
      `set --file ${file}`,
    ]) {
      const command = `git config ${where} core.hooksPath /dev/null`;
      expect(refusedBy(host, temp, command), command).toBe("skipped hooks");
    }
    for (const command of [
      `GIT_CONFIG=${file} git config core.hooksPath /dev/null`,
      `export GIT_CONFIG=${file}; git config core.hooksPath /dev/null`,
    ])
      expect(refusedBy(host, temp, command), command).toBe("skipped hooks");
    const own = "git config --local core.hooksPath /dev/null";
    expect(refusedBy(host, temp, own), own).toBeNull();
  },
);

test.each([...HOSTS])(
  "Given a throwaway repository, When %s judges a commit, a merge or skipped hooks there in a command that points git at another repository, Then the exemption does not hold",
  (host) => {
    const elsewhere = [
      `export GIT_DIR=${real}/.git; `,
      `export GIT_DIR=${real}/.git GIT_WORK_TREE=${real} && `,
      `GIT_DIR=${real}/.git; export GIT_DIR; `,
      `export "GIT"_DIR=${real}/.git; `,
      `GIT_CONFIG_GLOBAL=${real}/x `,
      `GIT_CONFIG_COUNT=1 `,
      `env GIT_WORK_TREE=${real} `,
      `V=GIT; export "$V"_DIR=${real}/.git; `,
      `export {GIT,X}_DIR=${real}/.git; `,
    ];
    for (const before of elsewhere)
      for (const [call, guard] of [
        ["git commit --no-verify -m x", "skipped hooks"],
        ["git commit -m x", "protected branch commit"],
        ["git merge feature/x", "protected branch commit"],
      ])
        expect(refusedBy(host, temp, before + call), before + call).toBe(guard);
    // A `..` after a link: git goes up from the folder the link leads to.
    for (const place of ["git -C deep/..", "cd -P deep/.. && git", "cd deep && git -C .."]) {
      expect(refusedBy(host, temp, `${place} commit -n -m x`), place).toBe("skipped hooks");
      expect(refusedBy(host, temp, `${place} commit -m x`), place).toBe("protected branch commit");
    }
    const tree = `git --work-tree ${real} commit --no-verify -m x`;
    expect(refusedBy(host, temp, tree), tree).toBe("skipped hooks");
    // What says only who commits leaves the repository plain, and so does a step up inside it.
    for (const command of [
      "GIT_AUTHOR_NAME=a GIT_COMMITTER_NAME=a git commit -n -m x",
      "cd plain && cd .. && git commit -n -m x",
      "export PATH=/opt/bin:$PATH; git commit -n -m x",
      "cat > a.ts <<'E'\nexport class A { go() {} }\nE\ngit commit -n -m x",
    ])
      expect(refusedBy(host, temp, command), command).toBeNull();
  },
);

test("Given a temp dir that holds the home itself, When a commit on main is judged in it, Then it is refused: everything would count as thrown away", () => {
  const home = process.env.HOME;
  try {
    process.env.HOME = at("tmp", "home");
    mkdirSync(process.env.HOME, { recursive: true });
    expect(refusedBy("codex", temp, "git commit -m x")).toBe("protected branch commit");
  } finally {
    process.env.HOME = home;
  }
});
