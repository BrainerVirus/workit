// A session's last failure lives in workit.db (docs/specs/events-db.md#cli-state,
// #1057); an older Workit's `<state>/last-failure/<session>.json` is imported
// once, on the CLI's first read, and its file deleted.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  FRESH_MS,
  readLastFailure,
  recordingFailure,
} from "@/packages/workit-cli/src/last-failure";
import type { Io } from "@/packages/workit-cli/src/output";
import { EVENTS_DB } from "@/packages/workit-core/src/store/events/store";

const NOW = Date.parse("2026-12-08T12:00:00Z");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const stateDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-last-failure-"));
  dirs.push(dir);
  return dir;
};

const rows = (state: string) => {
  const db = new Database(path.join(state, EVENTS_DB));
  try {
    return db.query("SELECT at, verb, exit, text FROM last_failures").all();
  } finally {
    db.close();
  }
};

const io = (env: NodeJS.ProcessEnv): Io =>
  ({ cwd: os.tmpdir(), env, stdout: () => {}, stderr: () => {} }) as unknown as Io;

test("Given a verb that fails, When it is recorded, Then workit.db holds it, no marker file is written, and the session reads it back", async () => {
  const state = stateDir();
  const env = { WORKIT_STATE_DIR: state, WORKIT_SESSION_ID: "lead-1" };
  const code = await recordingFailure(
    io(env),
    ["check", "lint"],
    async (inner) => {
      inner.stderr("lint failed\n");
      return 1;
    },
    () => NOW,
  );
  expect(code).toBe(1);
  expect(existsSync(path.join(state, "last-failure"))).toBe(false);
  expect(rows(state)).toEqual([
    { at: NOW, verb: "workit check lint", exit: 1, text: "lint failed\n" },
  ]);
  expect(readLastFailure(env, () => NOW)).toEqual({
    at: NOW,
    verb: "workit check lint",
    exit: 1,
    text: "lint failed\n",
  });
  expect(readLastFailure({ ...env, WORKIT_SESSION_ID: "other" }, () => NOW)).toBeNull();
});

test("Given an older Workit's last-failure files, When the CLI first reads one, Then all are imported into workit.db once and the files deleted", () => {
  const state = stateDir();
  const dir = path.join(state, "last-failure");
  mkdirSync(dir, { recursive: true });
  const record = { at: NOW - 1000, verb: "workit pr merge", exit: 3, text: "ci_red: checks red" };
  writeFileSync(path.join(dir, "lead-2.json"), `${JSON.stringify(record)}\n`);
  writeFileSync(path.join(dir, "lead-3.json"), `${JSON.stringify({ ...record, exit: 4 })}\n`);
  writeFileSync(path.join(dir, "broken.json"), "{not json");
  const env = { WORKIT_STATE_DIR: state, WORKIT_SESSION_ID: "lead-2" };

  expect(readLastFailure(env, () => NOW)).toEqual(record);
  expect(existsSync(dir)).toBe(false);
  expect(rows(state)).toHaveLength(2);
  // Read again: from workit.db, nothing imported twice.
  expect(readLastFailure(env, () => NOW)).toEqual(record);
  expect(readLastFailure({ ...env, WORKIT_SESSION_ID: "lead-3" }, () => NOW)?.exit).toBe(4);
  expect(rows(state)).toHaveLength(2);
});

test("Given a failure older than a day, When another is recorded, Then the stale row is deleted and the read ignores stale ones", async () => {
  const state = stateDir();
  const fail = (session: string, at: number) =>
    recordingFailure(
      io({ WORKIT_STATE_DIR: state, WORKIT_SESSION_ID: session }),
      ["x"],
      async () => 2,
      () => at,
    );
  await fail("old", NOW - FRESH_MS - 1);
  expect(
    readLastFailure({ WORKIT_STATE_DIR: state, WORKIT_SESSION_ID: "old" }, () => NOW),
  ).toBeNull();
  await fail("new", NOW);
  expect(rows(state)).toHaveLength(1);
  expect(readdirSync(state)).not.toContain("last-failure");
});

test("Given a row and an older Workit's file for the same session, When the file is imported, Then the newer record wins either way", async () => {
  const state = stateDir();
  const dir = path.join(state, "last-failure");
  const env = { WORKIT_STATE_DIR: state, WORKIT_SESSION_ID: "lead-4" };
  await recordingFailure(
    io(env),
    ["new"],
    async () => 5,
    () => NOW,
  );
  const older = { at: NOW - 1000, verb: "workit old", exit: 3, text: "old" };
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "lead-4.json"), JSON.stringify(older));
  expect(readLastFailure(env, () => NOW)?.verb).toBe("workit new");
  const newer = { ...older, at: NOW + 1000, verb: "workit newer" };
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "lead-4.json"), JSON.stringify(newer));
  expect(readLastFailure(env, () => NOW)?.verb).toBe("workit newer");
});

test("Given workit.db cannot be opened, When the CLI reads, Then the older Workit's files stay for a later import", () => {
  const state = stateDir();
  const dir = path.join(state, "last-failure");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "lead-5.json"),
    JSON.stringify({ at: NOW, verb: "v", exit: 1, text: "t" }),
  );
  mkdirSync(path.join(state, EVENTS_DB));
  expect(
    readLastFailure({ WORKIT_STATE_DIR: state, WORKIT_SESSION_ID: "lead-5" }, () => NOW),
  ).toBeNull();
  expect(existsSync(path.join(dir, "lead-5.json"))).toBe(true);
});
