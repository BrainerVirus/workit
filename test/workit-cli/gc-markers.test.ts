// `workit gc` prunes the per-user markers hooks read (#1057): an old one goes,
// a fresh one and a live session's issued token stay.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";

setDefaultTimeout(30_000);

const DAY = 86_400_000;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 32);

const marker = (file: string, ageMs: number, text = "x\n") => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  const at = new Date(Date.now() - ageMs);
  utimesSync(file, at, at);
  return file;
};

const world = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-gc-markers-"));
  roots.push(root);
  const repo = path.join(root, "repo");
  spawnSync("git", ["init", "-q", "-b", "main", repo], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20_000,
  });
  const state = path.join(root, "state");
  const lead = "live-lead";
  const files = {
    oldLive: marker(
      path.join(state, "live-sessions", "old.json"),
      40 * DAY,
      JSON.stringify({ session: "dead", leads: ["dead"] }),
    ),
    freshLive: marker(
      path.join(state, "live-sessions", "fresh.json"),
      60_000,
      JSON.stringify({ session: lead, leads: [lead] }),
    ),
    oldBind: marker(
      path.join(state, "worktree-bind", "old.json"),
      60_000,
      JSON.stringify({ worktree: path.join(root, "removed-worktree") }),
    ),
    token: marker(
      path.join(state, "issued-tokens", hash(lead), hash(`${lead}:verifier`)),
      90 * DAY,
      `${"a".repeat(64)}\n`,
    ),
  };
  return { repo, state, files };
};

const gc = async (cwd: string, state: string, ...flags: string[]) => {
  let out = "";
  const io: Partial<Io> = {
    cwd,
    env: { ...process.env, WORKIT_STATE_DIR: state, WORKIT_SESSION_ID: "gc-markers" },
    stdout: (chunk) => {
      out += chunk;
    },
    stderr: (chunk) => {
      out += chunk;
    },
  };
  const code = await main(["gc", ...flags], io);
  return { code, out };
};

test("Given an old and a fresh hook marker and a live session's old token, When workit gc --apply runs, Then only the old marker is removed", async () => {
  const { repo, state, files } = world();
  const result = await gc(repo, state, "--apply");
  expect(result.code).toBe(0);
  expect(existsSync(files.oldLive)).toBe(false);
  expect(existsSync(files.oldBind)).toBe(false);
  expect(existsSync(files.freshLive)).toBe(true);
  expect(existsSync(files.token)).toBe(true);
  expect(result.out).toContain("state markers: did remove 2");
});

test("Given old markers, When workit gc --dry-run runs, Then it names them and keeps them", async () => {
  const { repo, state, files } = world();
  const result = await gc(repo, state, "--dry-run");
  expect(result.code).toBe(0);
  expect(result.out).toContain("state markers: would remove 2");
  expect(existsSync(files.oldLive)).toBe(true);
});

test("Given --apply with --dry-run, When workit gc runs, Then it refuses and removes nothing", async () => {
  const { repo, state, files } = world();
  const result = await gc(repo, state, "--apply", "--dry-run");
  expect(result.code).not.toBe(0);
  expect(existsSync(files.oldLive)).toBe(true);
});

test("Given old and fresh per-session hook markers in the repo store, When workit gc --apply runs, Then only the old session markers are removed", async () => {
  const { repo, state } = world();
  const hooks = path.join(repo, ".git", "workit", "hooks");
  const oldJson = marker(path.join(hooks, "skills-dead.json"), 40 * DAY, "{}");
  const oldLog = marker(path.join(hooks, "skills-dead.json.log"), 40 * DAY, "\n");
  const freshJson = marker(path.join(hooks, "skills-live.json"), 40 * DAY, "{}");
  const freshLog = marker(path.join(hooks, "skills-live.json.log"), 60_000, "\n");
  const result = await gc(repo, state, "--apply");
  expect(result.code).toBe(0);
  expect(existsSync(oldJson)).toBe(false);
  expect(existsSync(oldLog)).toBe(false);
  expect(existsSync(freshJson)).toBe(true);
  expect(existsSync(freshLog)).toBe(true);
});
