// #1007 through the CLI, with real `workit check` runs: a run on a dirty
// worktree is never evidence for the head, whatever the dirt (an untracked
// helper the runner reads, a tracked edit), so it cannot pass a head whose
// clean run fails, and an uncommitted tracked change refuses the verdict
// whatever base is named. `workit check --clean <name>` runs the configured
// check in a temporary clean checkout of HEAD, so a reviewer with an
// unrelated untracked rit/ dir gets a clean run and a non-author
// `workit ledger verdict verified` records (listing the untracked paths).
// The clean checkout shares nothing with the caller's: no node_modules entry
// is linked or copied, whatever its shape; HEAD's lockfile gets its own frozen
// install (a fake package manager on PATH here), and a failed install runs no
// check and records nothing.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { appendObserved, codeKey, readLedger } from "@/packages/workit-core/src/ledger";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const write = (root: string, file: string, content: string) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), content);
};

const BIG = Array.from({ length: 150 }, (_, index) => `export const v${index} = ${index};`).join(
  "\n",
);

/**
 * A configured light `lint` check (no heavy-check lease) that sources every
 * helpers/*.sh, then runs tools/assert.sh: it passes while src/app.txt says
 * GOOD. feature/x adds a behavior change, checked out; `breaks` makes it fail.
 */
const featureRepo = (breaks = false): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-judged-cli-"));
  dirs.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Workit Test");
  git(root, "config", "commit.gpgsign", "false");
  write(root, ".workit/checks.json", '{"checks":{"lint":["sh","run-checks.sh"]}}\n');
  write(
    root,
    "run-checks.sh",
    'for f in helpers/*.sh; do [ -f "$f" ] && . "./$f"; done\nsh "${RUNNER:-tools/assert.sh}"\n',
  );
  write(root, "tools/assert.sh", "grep -q GOOD src/app.txt\n");
  write(root, "src/app.txt", "GOOD\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  git(root, "checkout", "-qb", "feature/x");
  write(root, "src/big.ts", BIG);
  if (breaks) write(root, "src/app.txt", "BAD\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "behavior change");
  return root;
};

/** The session's environment, without the test host's own session variables. */
const env = (): NodeJS.ProcessEnv => {
  const out: NodeJS.ProcessEnv = { ...process.env, WORKIT_SESSION_ID: "s-reviewer" };
  for (const key of Object.keys(out))
    if (/^(CLAUDE|CODEX|OPENCODE|CURSOR|PI_)/u.test(key)) delete out[key];
  delete out.WORKIT_AGENT_ID;
  return out;
};

const cli = async (cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}) => {
  let stdout = "";
  let stderr = "";
  const split = args.includes("--") ? args.indexOf("--") : args.length;
  const code = await main([...args.slice(0, split), "--json", ...args.slice(split)], {
    cwd,
    env: { ...env(), ...extra },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stderr, json: () => JSON.parse(stdout) };
};

const verified = (cwd: string, ...extra: string[]) =>
  cli(cwd, ["ledger", "verdict", "verified", "--how", "ran the tests", ...extra]);

test("Given an untracked rit/ dir outside the diff and only a dirty run of lint, When a non-author records verified, Then it is refused naming workit check --clean lint; after check --clean lint it is recorded and lists the untracked paths", async () => {
  const root = featureRepo();
  write(root, "rit/old.log", "stale\n");
  const dirty = await cli(root, ["check", "lint"]);
  expect(dirty.code, dirty.stderr).toBe(0);
  expect(dirty.json().data.dirty).toBe(true);
  const refused = await verified(root);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toStartWith("check_missing:");
  expect(refused.json().unblock).toContain("workit check --clean lint");

  const clean = await cli(root, ["check", "--clean", "lint"]);
  expect(clean.code, clean.stderr).toBe(0);
  const run = clean.json().data;
  expect(run).toMatchObject({ dirty: false, head: git(root, "rev-parse", "HEAD") });
  // The temporary checkout is gone, and so is its worktree entry.
  expect(existsSync(run.checkout)).toBe(false);
  expect(git(root, "worktree", "list", "--porcelain")).not.toContain(run.checkout);

  const recorded = await verified(root);
  expect(recorded.code, recorded.stderr).toBe(0);
  expect(recorded.json().data).toMatchObject({
    untracked: ["rit/old.log"],
    checkEvidence: [{ name: "lint", status: "fresh", via: "local" }],
  });
});

test("Given check --clean on a head whose check fails, When it runs beside a tracked edit that would make it pass, Then the clean run fails on the head", async () => {
  const root = featureRepo(true);
  write(root, "tools/assert.sh", "exit 0\n");
  const clean = await cli(root, ["check", "--clean", "lint"]);
  expect(clean.code).toBe(1);
  expect(clean.json().data.dirty).toBe(false);
});

test("Given check --clean with a command after --, When it runs, Then it is refused: --clean runs a configured check by name", async () => {
  const root = featureRepo();
  const refused = await cli(root, ["check", "--clean", "--name", "x", "--", "true"]);
  expect(refused.code).toBe(2);
  expect(refused.json().error).toContain("workit check --clean <name>");
});

test.each([
  ["a tracked edit to the test runner outside the diff", "tracked"],
  ["the same edit, reverted before the verdict", "reverted"],
  ["an untracked helper the runner sources", "untracked"],
])(
  "Given a head whose clean lint run fails and a passing run beside %s, When a non-author records verified, Then it is refused and the gate does not accept",
  async (_label, kind) => {
    const root = featureRepo(true);
    expect((await cli(root, ["check", "lint"])).code).toBe(1);
    if (kind === "untracked") {
      write(root, "helpers/zz.sh", "RUNNER=helpers/pass\n");
      write(root, "helpers/pass", "exit 0\n");
    } else write(root, "tools/assert.sh", "exit 0\n");
    const dirty = await cli(root, ["check", "lint"]);
    expect(dirty.code, dirty.stderr).toBe(0);
    if (kind === "reverted") git(root, "checkout", "--", "tools/assert.sh");
    const refused = await verified(root);
    expect(refused.code).toBe(3);
    expect(refused.json().error).toStartWith("check_failing:");
    const gate = await cli(root, ["ledger", "check", "--base", "main"]);
    expect(JSON.stringify(gate.json())).not.toContain('"accepted":true');
  },
);

test("Given --base names the branch itself and an edit to a file in the real diff, When a non-author records verified after a clean run, Then it is refused dirty_worktree", async () => {
  const root = featureRepo();
  expect((await cli(root, ["check", "lint"])).code).toBe(0);
  write(root, "src/big.ts", `${BIG}\nexport const extra = 1;\n`);
  const refused = await verified(root, "--base", "feature/x");
  expect(refused.code).toBe(3);
  expect(refused.json().error).toStartWith("dirty_worktree:");
});

test("Given a two-commit branch and a clean lint run, When the first commit's file is tampered and verified names --base HEAD~1, Then it is refused dirty_worktree and the gate does not accept", async () => {
  const root = featureRepo();
  write(root, "src/second.txt", "second\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "second");
  expect((await cli(root, ["check", "lint"])).code).toBe(0);
  write(root, "src/big.ts", `${BIG}\nexport const tampered = 1;\n`);
  const refused = await verified(root, "--base", "HEAD~1");
  expect(refused.code).toBe(3);
  expect(refused.json().error).toStartWith("dirty_worktree:");
  const gate = await cli(root, ["ledger", "check", "--base", "main"]);
  expect(JSON.stringify(gate.json())).not.toContain('"accepted":true');
});

test("Given the configured check ran while a file in the diff was edited, When the edit is reverted, Then verified is refused for want of a clean run", async () => {
  const root = featureRepo();
  write(root, "src/big.ts", `${BIG}\nexport const extra = 1;\n`);
  appendObserved(root, {
    type: "check",
    actor: { host: "cli", session: "s-reviewer", agentId: null },
    agentFrom: "env",
    ...codeKey(root),
    name: "lint",
    configured: true,
    result: "passed",
  });
  git(root, "checkout", "--", "src/big.ts");
  const refused = await verified(root);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toStartWith("check_missing:");
  expect(refused.json().unblock).toContain("workit check --clean lint");
});

const tempDir = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};

/** featureRepo(true) with `lint` as its lint command, `files` committed and node_modules/ ignored. */
const leakRepo = (lint: string[], files: Record<string, string> = {}): string => {
  const root = featureRepo(true);
  write(root, ".gitignore", "node_modules/\n");
  write(root, ".workit/checks.json", `${JSON.stringify({ checks: { lint } })}\n`);
  for (const [file, content] of Object.entries(files)) write(root, file, content);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "check through node_modules");
  return root;
};

const at = (root: string, file: string) => path.join(root, file);

// Each shape is a caller's ignored node_modules that would reach the caller's
// working files from a checkout that links it; the tracked edit makes the
// head's failing check pass there.
const LEAKS: [string, string[], Record<string, string>, (root: string) => void, string][] = [
  [
    "pnpm: dep -> .pnpm/dep@1/node_modules/dep, sibling ws -> ../../../../tools",
    ["sh", "node_modules/dep/../ws/assert.sh"],
    {},
    (root) => {
      mkdirSync(at(root, "node_modules/.pnpm/dep@1/node_modules/dep"), { recursive: true });
      symlinkSync("../../../../tools", at(root, "node_modules/.pnpm/dep@1/node_modules/ws"));
      symlinkSync(".pnpm/dep@1/node_modules/dep", at(root, "node_modules/dep"));
    },
    "tools/assert.sh",
  ],
  [
    "realdir: pkg/link -> ../../tools",
    ["sh", "node_modules/pkg/link/assert.sh"],
    {},
    (root) => {
      mkdirSync(at(root, "node_modules/pkg"), { recursive: true });
      symlinkSync("../../tools", at(root, "node_modules/pkg/link"));
    },
    "tools/assert.sh",
  ],
  [
    "scopedeep: @s/real/link -> ../../../tools",
    ["sh", "node_modules/@s/real/link/assert.sh"],
    {},
    (root) => {
      mkdirSync(at(root, "node_modules/@s/real"), { recursive: true });
      symlinkSync("../../../tools", at(root, "node_modules/@s/real/link"));
    },
    "tools/assert.sh",
  ],
  [
    "loop: loop -> . plus self -> ..",
    ["sh", "node_modules/loop/self/tools/assert.sh"],
    {},
    (root) => {
      mkdirSync(at(root, "node_modules"), { recursive: true });
      symlinkSync(".", at(root, "node_modules/loop"));
      symlinkSync("..", at(root, "node_modules/self"));
    },
    "tools/assert.sh",
  ],
  [
    "hardlink: node_modules/h.sh hardlinked to tools/assert.sh",
    ["sh", "node_modules/h.sh"],
    {},
    (root) => {
      mkdirSync(at(root, "node_modules"), { recursive: true });
      linkSync(at(root, "tools/assert.sh"), at(root, "node_modules/h.sh"));
    },
    "tools/assert.sh",
  ],
  [
    "self: self -> ..",
    ["sh", "node_modules/self/tools/assert.sh"],
    {},
    (root) => {
      mkdirSync(at(root, "node_modules"), { recursive: true });
      symlinkSync("..", at(root, "node_modules/self"));
    },
    "tools/assert.sh",
  ],
  [
    "hoisted peer: a real third requires workspace ws via node_modules/ws -> ../packages/ws",
    [process.execPath, "-e", "process.exit(require('third'))"],
    { "packages/ws/index.js": "module.exports = 1;\n" },
    (root) => {
      write(root, "node_modules/third/index.js", "module.exports = require('ws');\n");
      symlinkSync("../packages/ws", at(root, "node_modules/ws"));
    },
    "packages/ws/index.js",
  ],
];

test.each(LEAKS)(
  "Given a failing head, the caller's ignored node_modules shaped %s and a tracked edit that would pass it, When check --clean runs without a lockfile, Then it fails clean and a non-author verified is refused",
  async (_label, lint, files, shape, edited) => {
    const root = leakRepo(lint, files);
    shape(root);
    // In place, so a hardlink sees it too.
    writeFileSync(at(root, edited), edited.endsWith(".js") ? "module.exports = 0;\n" : "exit 0\n");
    const clean = await cli(root, ["check", "--clean", "lint"]);
    expect(clean.code, clean.stderr).not.toBe(0);
    expect(clean.json().data.dirty).toBe(false);
    git(root, "checkout", "--", edited);
    const refused = await verified(root);
    expect(refused.code).toBe(3);
    expect(refused.json().error).toStartWith("check_failing:");
  },
);

/**
 * A fake `bun` in its own bin dir: FAKE_BUN=fail exits 1, otherwise it
 * writes node_modules/installed.txt. Each run appends its argv to calls.log.
 */
const fakeBun = (): { path: string; log: string } => {
  const bin = tempDir("wk-judged-fake-bun-");
  const log = path.join(bin, "calls.log");
  writeFileSync(
    path.join(bin, "bun"),
    `#!/bin/sh
echo "$*" >> "${log}"
if [ "$FAKE_BUN" = fail ]; then echo "error: lockfile had changes, but lockfile is frozen" >&2; exit 1; fi
mkdir -p node_modules && echo installed > node_modules/installed.txt
`,
  );
  chmodSync(path.join(bin, "bun"), 0o755);
  return { path: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, log };
};

/** featureRepo() with bun.lock committed, node_modules/ ignored unless `ignored` is false. */
const lockRepo = (lint: string, ignored = true): string => {
  const root = featureRepo();
  if (ignored) write(root, ".gitignore", "node_modules/\n");
  write(root, "bun.lock", "{}\n");
  write(
    root,
    ".workit/checks.json",
    `${JSON.stringify({ checks: { lint: ["sh", "-c", lint] } })}\n`,
  );
  git(root, "add", "-A");
  git(root, "commit", "-qm", "lockfile");
  return root;
};

const checkRows = (root: string): number => {
  const read = readLedger(root);
  if (!read.ok) throw new Error(read.error);
  return read.value.rows.filter((row) => row.type === "check").length;
};

/** What `<state>/clean-checks` holds besides install logs. */
const checkouts = (state: string): string[] => {
  const dir = path.join(state, "clean-checks");
  return existsSync(dir) ? readdirSync(dir).filter((name) => !name.endsWith(".install.log")) : [];
};

test("Given bun.lock at HEAD and bun on PATH, When check --clean runs, Then the checkout gets its own frozen install, sees none of the caller's node_modules, and the caller's stays", async () => {
  const root = lockRepo(
    "test -f node_modules/installed.txt && test ! -e node_modules/caller-only.txt",
  );
  write(root, "node_modules/caller-only.txt", "mine\n");
  const fake = fakeBun();
  const clean = await cli(root, ["check", "--clean", "lint"], { PATH: fake.path });
  expect(clean.code, clean.stderr).toBe(0);
  expect(clean.json().data.dirty).toBe(false);
  expect(clean.stderr).toContain("frozen install");
  expect(await Bun.file(fake.log).text()).toBe("install --frozen-lockfile\n");
  expect(existsSync(at(root, "node_modules/caller-only.txt"))).toBe(true);
  expect(existsSync(at(root, "node_modules/installed.txt"))).toBe(false);
});

test.each([
  ["the package manager exits 1", "fail", "bun install --frozen-lockfile exited 1"],
  ["the package manager is not on PATH", "missing", "bun is not on PATH"],
])(
  "Given bun.lock at HEAD and %s, When check --clean runs, Then it exits unavailable naming the reason and the log, runs no check, records nothing and leaves no checkout",
  async (_label, kind, reason) => {
    const root = lockRepo("true");
    const state = tempDir("wk-judged-state-");
    const fake = fakeBun();
    const before = checkRows(root);
    const failed = await cli(root, ["check", "--clean", "lint"], {
      WORKIT_STATE_DIR: state,
      PATH: kind === "missing" ? tempDir("wk-judged-empty-path-") : fake.path,
      FAKE_BUN: "fail",
    });
    expect(failed.code).toBe(5);
    expect(failed.json().code).toBe("unavailable");
    const error = failed.json().error as string;
    expect(error).toContain(reason);
    expect(error).toMatch(/\(log: .+\.install\.log\)/u);
    expect(error).toContain("the check did not run and nothing was recorded");
    const log = /\(log: (.+?\.install\.log)\)/u.exec(error)?.[1] ?? "";
    expect(existsSync(log)).toBe(true);
    expect(checkRows(root)).toBe(before);
    expect(checkouts(state)).toEqual([]);
    expect(git(root, "worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(1);
  },
);

test.each([
  [
    "an ignored state dir inside the repository",
    (root: string) => {
      write(root, ".gitignore", ".state/\n");
      git(root, "add", "-A");
      git(root, "commit", "-qm", "ignore state");
      return at(root, ".state");
    },
  ],
  [
    "clean-checks symlinked into the repository",
    (root: string) => {
      write(root, ".gitignore", "cc/\n");
      git(root, "add", "-A");
      git(root, "commit", "-qm", "ignore cc");
      mkdirSync(at(root, "cc"));
      const state = tempDir("wk-judged-state-");
      symlinkSync(at(root, "cc"), path.join(state, "clean-checks"));
      return state;
    },
  ],
])(
  "Given %s, When check --clean runs, Then it is refused before any worktree is made",
  async (_label, place) => {
    const root = featureRepo();
    const state = place(root);
    const refused = await cli(root, ["check", "--clean", "lint"], { WORKIT_STATE_DIR: state });
    expect(refused.code).not.toBe(0);
    expect(refused.json().error).toContain("is inside a checkout of this repository");
    expect(refused.json().error).toContain("point WORKIT_STATE_DIR outside the repository");
    expect(git(root, "worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(1);
    expect(checkouts(state)).toEqual([]);
  },
);

test("Given clean-checks symlinked to a directory outside the repository, When check --clean runs, Then it runs there and reports the checkout by its real path", async () => {
  const root = featureRepo();
  const state = tempDir("wk-judged-state-");
  const target = tempDir("wk-judged-cc-");
  symlinkSync(target, path.join(state, "clean-checks"));
  const clean = await cli(root, ["check", "--clean", "lint"], { WORKIT_STATE_DIR: state });
  expect(clean.code, clean.stderr).toBe(0);
  expect(path.dirname(clean.json().data.checkout)).toBe(target);
});

test("Given bun.lock at HEAD and node_modules not ignored, When check --clean installs, Then it is refused as not clean and nothing is recorded", async () => {
  const root = lockRepo("true", false);
  const before = checkRows(root);
  const refused = await cli(root, ["check", "--clean", "lint"], { PATH: fakeBun().path });
  expect(refused.code).not.toBe(0);
  expect(refused.json().error).toContain("the clean checkout is not clean after the install");
  expect(refused.json().error).toContain("node_modules/");
  expect(checkRows(root)).toBe(before);
});
