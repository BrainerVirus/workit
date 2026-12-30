// The TypeScript judge on test/fixtures/shell-judge.json, the list that holds
// the binary's own answers to it (#1254): crates/workit-native/tests/shell_judge.rs
// is the other side.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { heavyCommand, serverCommand } from "@/packages/workit-core/src/core/heavy";
import { claimLiveSession } from "@/packages/workit-core/src/core/live-session";
import { commandLines } from "@/packages/workit-core/src/hooks/raw-git";
import { shellMutationTargets } from "@/packages/workit-core/src/hooks/write-gate";
import { payloadOf, runJudge, verdictOf } from "@/scripts/replay-hooks";
import FIXTURE from "../../fixtures/shell-judge.json" with { type: "json" };

const home = realpathSync(mkdtempSync(path.join(tmpdir(), "wk-shell-judge-")));
const state = path.join(home, ".local", "state", "workit");
const PLACES: Record<string, string> = {
  repo: path.join(home, "repo"),
  other: path.join(home, "other"),
  fresh: path.join(home, "fresh"),
  plain: path.join(home, "plain"),
  bound: path.join(state, "worktrees", "app", "fix"),
};
const env = {
  HOME: home,
  USERPROFILE: home,
  WORKIT_STATE_DIR: state,
  WORKIT_CONFIG_DIR: path.join(home, ".config", "workit"),
  WORKIT_SESSION_ID: "",
};
const saved = { ...process.env };
const git = (cwd: string, ...args: string[]) => {
  const done = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (done.status !== 0) throw new Error(done.stderr);
  return done.stdout.trim();
};
const claim = (dir: string, session: string, host: "claude_code" | "codex_cli") =>
  claimLiveSession(path.join(dir, "a.txt"), {
    host,
    session,
    leads: [],
    pid: () => null,
  });

beforeAll(() => {
  Object.assign(process.env, env);
  for (const name of ["repo", "other", "fresh"]) {
    mkdirSync(PLACES[name], { recursive: true });
    git(PLACES[name], "init", "-q", "-b", "main");
    mkdirSync(path.join(PLACES[name], ".git", "workit", "tasks"), { recursive: true });
  }
  mkdirSync(PLACES.plain);
  const { repo, bound } = PLACES;
  const author = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  git(repo, ...author, "commit", "-q", "--allow-empty", "-m", "a");
  git(repo, "worktree", "add", "-q", "-b", "feature/fix", bound);
  writeFileSync(path.join(git(bound, "rev-parse", "--git-dir"), "workit-fanout-token"), "x");
  mkdirSync(path.join(repo, ".workit-scratch"));
  symlinkSync(PLACES.plain, path.join(repo, ".workit-scratch", "out"), "junction");
  const key = createHash("sha256").update("replay-lead\0replay-lead-agent").digest("hex");
  mkdirSync(path.join(state, "worktree-bind"), { recursive: true });
  writeFileSync(
    path.join(state, "worktree-bind", `${key.slice(0, 32)}.json`),
    JSON.stringify({ worktree: bound }),
  );
});
afterEach(() => {
  for (const key of Object.keys(env)) delete process.env[key];
  Object.assign(process.env, saved);
});
afterAll(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));

// The judge's own paths are POSIX here; on Windows every such call is left to it.
const posixTest = test.skipIf(process.platform === "win32");

posixTest(
  "Given the shared plain commands, When TypeScript reads them, Then it finds the same lines and the same written files",
  () => {
    const sorted = (items: readonly unknown[]) =>
      items.map((item) => JSON.stringify(item)).toSorted();
    for (const { name, command, lines, writes } of FIXTURE.reads) {
      // The binary follows a `cd` and lists it as a directory, not as a line.
      const ran = commandLines(command).filter(([first]) => first !== "cd");
      expect(sorted(ran), name).toEqual(sorted(lines));
      const written = shellMutationTargets("/w", command);
      expect(sorted(written), name).toEqual(
        sorted(writes.map((file) => path.posix.resolve("/w", file))),
      );
    }
  },
);

test("Given the shared commands, When TypeScript judges them, Then the same ones are heavy or start a server", () => {
  for (const { command, expected } of FIXTURE.heavy) {
    const heavy = heavyCommand(command, { cwd: "/", patterns: [] }) ?? serverCommand(command);
    expect(heavy !== null, command).toBe(expected);
  }
});

posixTest.each(["claude-code", "codex"] as const)(
  "Given the shared calls on %s, When the judge answers, Then it is as listed, and silent on each one the binary answers itself",
  async (host) => {
    Object.assign(process.env, env);
    // The note on another session's checkout is said once: each host starts anew.
    rmSync(path.join(state, "live-sessions"), { recursive: true, force: true });
    const [mine, theirs] =
      host === "codex"
        ? (["codex_cli", "claude_code"] as const)
        : (["claude_code", "codex_cli"] as const);
    claim(PLACES.repo, "replay-lead", mine);
    claim(PLACES.bound, "replay-lead", mine);
    claim(PLACES.other, "another-session", theirs);
    for (const [at, call] of FIXTURE.calls.entries()) {
      const stored = {
        command: call.command,
        cwd: PLACES[call.at],
        session: "lead",
        agent: `workit:${call.as}`,
      };
      const answer = await runJudge(host, JSON.stringify(payloadOf(host, stored, at)));
      const verdict = answer && verdictOf(answer);
      if (call.judge !== null) expect(verdict, call.name).toBe(call.judge as typeof verdict);
      if (call.native === null) expect(verdict, call.name).toBe("quiet");
    }
  },
  120_000,
);
