// #1057 step 10: the argv each host resumes or starts a session with, and the
// transcript pointer a continue-in brief names; argv arrays only, an id that
// could read as an option is refused.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  headlessArgv,
  resumeArgv,
  startArgv,
  transcriptPointer,
} from "@/packages/workit-core/src/sessions/launch";
import { shellLine } from "@/packages/workit-core/src/core/person-command";

const FIXTURES = path.resolve(import.meta.dir, "../../fixtures/index-db");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("Given each host, When resumeArgv runs, Then it returns that host's own resume command for the id", () => {
  expect(resumeArgv("claude-code", "abc-1")).toEqual(["claude", "--resume", "abc-1"]);
  expect(resumeArgv("codex", "abc-1")).toEqual(["codex", "resume", "abc-1"]);
  expect(resumeArgv("opencode", "ses_1")).toEqual(["opencode", "--session", "ses_1"]);
});

test("Given an id that starts with a dash or holds a slash or space, When resumeArgv runs, Then it throws instead of building an argv", () => {
  for (const id of ["--help", "-x", "a/b", "a b", ""])
    expect(() => resumeArgv("claude-code", id)).toThrow("not a session id");
});

test("Given a brief, When startArgv runs, Then the brief is one argv word, the first prompt", () => {
  const brief = "line one\nit's $HOME `x`";
  expect(startArgv("opencode", brief)).toEqual(["opencode", "--prompt", brief]);
  expect(startArgv("codex", brief)).toEqual(["codex", brief]);
});

test("Given each host and an optional model, When headlessArgv runs, Then it builds that host's headless argv and rejects bad model names", () => {
  expect(headlessArgv("claude-code", "fix bug")).toEqual(["claude", "-p", "fix bug"]);
  expect(headlessArgv("claude-code", "fix bug", "sonnet")).toEqual([
    "claude",
    "-p",
    "--model",
    "sonnet",
    "fix bug",
  ]);
  expect(headlessArgv("codex", "fix bug", "o4-mini")).toEqual([
    "codex",
    "exec",
    "--model",
    "o4-mini",
    "fix bug",
  ]);
  expect(headlessArgv("opencode", "fix bug", "anthropic/sonnet")).toEqual([
    "opencode",
    "run",
    "--model",
    "anthropic/sonnet",
    "fix bug",
  ]);
  expect(headlessArgv("antigravity", "fix bug")).toEqual(["agy", "-p", "fix bug"]);
  expect(headlessArgv("antigravity", "fix bug", "pro")).toEqual([
    "agy",
    "--model",
    "pro",
    "-p",
    "fix bug",
  ]);
  for (const bad of ["", "   ", "-x", "--model"])
    expect(() => headlessArgv("claude-code", "fix bug", bad)).toThrow("invalid model name");
});

test("Given words with shell characters, When shellLine runs, Then each one pastes back as the same word", () => {
  expect(shellLine(["claude", "--resume", "abc"])).toBe("claude --resume abc");
  expect(shellLine(["codex", "it's $HOME"])).toBe(`codex 'it'\\''s $HOME'`);
});

test("Given a Codex thread, When transcriptPointer runs, Then it names the thread's rollout file; an unknown id is null", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-sessions-launch-"));
  dirs.push(root);
  const codex = path.join(root, "codex");
  mkdirSync(codex);
  const db = new Database(path.join(codex, "state_5.sqlite"));
  db.exec(readFileSync(path.join(FIXTURES, "codex-state.sql"), "utf8"));
  db.close();
  const env = { WORKIT_CODEX_DIR: codex };
  expect(transcriptPointer(env, "codex", "019a0000-0000-7000-8000-000000000002")).toBe(
    "/home/dev/.codex/sessions/r2.jsonl.zst",
  );
  expect(transcriptPointer(env, "codex", "nope")).toBeNull();
  expect(transcriptPointer(env, "cursor", "x")).toBeNull();
});
