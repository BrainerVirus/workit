// Per-user state markers hooks read stay files and get age-based retention
// through `workit gc` (core/markers.ts, #1057). An issued id or token is
// never removed while its lead is live (#312).
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ISSUED_RETENTION_MS,
  MARKER_RETENTION_MS,
  pruneMarkers,
} from "@/packages/workit-core/src/core/markers";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-08T12:00:00Z");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const stateDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-markers-"));
  dirs.push(dir);
  return dir;
};

const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 32);

/** Writes `file` (and its parents) and dates it `ageMs` before NOW. */
const marker = (file: string, ageMs: number, text = "x\n") => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  const at = new Date(NOW - ageMs);
  utimesSync(file, at, at);
  return file;
};
const age = (target: string, ageMs: number) => {
  const at = new Date(NOW - ageMs);
  utimesSync(target, at, at);
};

/** A worktree-bind file naming `worktree`, dated `ageMs` back. */
const binding = (state: string, name: string, worktree: string, ageMs: number) =>
  marker(
    path.join(state, "worktree-bind", `${name}.json`),
    ageMs,
    JSON.stringify({ worktree, session: "s", agentId: "a", at: "x" }),
  );

const liveMarker = (state: string, name: string, lead: string, ageMs: number) =>
  marker(
    path.join(state, "live-sessions", `${name}.json`),
    ageMs,
    JSON.stringify({ version: 1, session: lead, leads: [lead], heartbeatAt: "x" }),
  );

/** An issued id of `lead` and its token hash, both dated `ageMs` back. */
const issued = (state: string, lead: string, id: string, ageMs: number) => {
  const own = hash(`${lead}:${id}`);
  const files = [
    marker(path.join(state, "issued", hash(lead), own), ageMs, "workit-issued-sessions/3\n"),
    marker(path.join(state, "issued-tokens", hash(lead), own), ageMs, `${"a".repeat(64)}\n`),
  ];
  for (const file of files) age(path.dirname(file), ageMs);
  return files;
};

test("Given hook-read markers older than their retention and fresh ones, When gc prunes, Then the old are removed and the fresh kept", () => {
  const state = stateDir();
  const week = MARKER_RETENTION_MS["stale-plugin"];
  const old = [
    liveMarker(state, "old", "dead-lead", MARKER_RETENTION_MS["live-sessions"] + DAY),
    binding(state, "gone", path.join(state, "removed-worktree"), DAY),
    marker(path.join(state, "stale-plugin", "old"), week + DAY),
    marker(path.join(state, "drafts-shown", "old.json"), MARKER_RETENTION_MS["drafts-shown"] + DAY),
    marker(path.join(state, "thread-cards", "old.json"), MARKER_RETENTION_MS["thread-cards"] + DAY),
    marker(path.join(state, "said-once", "old"), MARKER_RETENTION_MS["said-once"] + DAY),
  ];
  const stamps = path.join(state, "agent-stamps", "old-session");
  marker(path.join(stamps, "argv.agent.nonce"), week + DAY);
  age(stamps, week + DAY);
  const fresh = [
    liveMarker(state, "fresh", "live-lead", 60_000),
    liveMarker(state, "idle", "idle-lead", week + DAY),
    marker(path.join(state, "stale-plugin", "fresh"), DAY),
    marker(path.join(state, "said-once", "fresh"), week + DAY),
    marker(path.join(state, "drafts-shown", "fresh.json"), week + DAY),
    marker(path.join(state, "thread-cards", "fresh.whole"), week + DAY),
    marker(path.join(state, "agent-stamps", "fresh-session", "argv.agent.nonce"), 60_000),
  ];

  const report = pruneMarkers(state, { now: NOW });

  for (const file of [...old, stamps]) expect(existsSync(file)).toBe(false);
  for (const file of fresh) expect(existsSync(file)).toBe(true);
  expect(report.removed).toBe(7);
  expect(report.dirs["live-sessions"]).toEqual({ removed: 1, kept: 2 });
  expect(report.dirs["agent-stamps"]).toEqual({ removed: 1, kept: 1 });
});

test("Given old markers, When gc runs as a dry run, Then it counts them and removes nothing", () => {
  const state = stateDir();
  const file = marker(path.join(state, "stale-plugin", "old"), 30 * DAY);
  const report = pruneMarkers(state, { now: NOW, dryRun: true });
  expect(report.removed).toBe(1);
  expect(report.dryRun).toBe(true);
  expect(existsSync(file)).toBe(true);
});

test("Given the words that `workit requests` of 5.0 kept, When gc prunes, Then an open request stays however old with the messages it names, all else goes after its 14 days, and a dry run only counts", () => {
  const state = stateDir();
  const root = path.join(state, "requests");
  const app = path.join(root, "app-0123456789ab");
  const said = (...messages: string[]) =>
    JSON.stringify(messages.map((message) => ({ message, kind: "asked", words: "an export" })));
  const kept = [
    marker(path.join(app, "store"), 400 * DAY),
    marker(path.join(app, "4b1f0c9d27ae.open"), 400 * DAY, said("9ac41be07d35", "2f7be4419c08")),
    marker(path.join(app, "9ac41be07d35.txt"), 400 * DAY),
    marker(path.join(app, "2f7be4419c08.txt"), 390 * DAY),
    marker(path.join(app, "58d3a6c0f41e.txt"), 13 * DAY),
    marker(path.join(app, "a90c11d2e7b4.closed"), 13 * DAY, said("e1270f8bb964")),
  ];
  const gone = [
    // Only a closed request names it.
    marker(path.join(app, "e1270f8bb964.txt"), 15 * DAY),
    marker(path.join(app, "c03e58a1f6d2.closed"), 15 * DAY, said("9ac41be07d35")),
    marker(path.join(app, "opencode.unread"), 15 * DAY),
    marker(path.join(root, "web-ba9876543210", "store"), 15 * DAY),
  ];
  age(app, 400 * DAY);

  const dry = pruneMarkers(state, { now: NOW, dryRun: true });
  expect(dry.dirs.requests).toEqual({ removed: 4, kept: 6 });
  for (const file of [...kept, ...gone]) expect(existsSync(file)).toBe(true);

  expect(pruneMarkers(state, { now: NOW }).dirs.requests).toEqual({ removed: 4, kept: 6 });
  for (const file of kept) expect(existsSync(file), file).toBe(true);
  for (const file of gone) expect(existsSync(file), file).toBe(false);
  expect(existsSync(path.join(root, "web-ba9876543210"))).toBe(false);

  // The person closed nothing but deleted the open one: the rest ends by its time, and the folders with it.
  rmSync(kept[1]);
  pruneMarkers(state, { now: NOW + 14 * DAY });
  expect(existsSync(root)).toBe(false);
});

test("Given a live session whose issued ids are all past the retention, When gc prunes, Then its ids and tokens are kept", () => {
  const state = stateDir();
  const old = ISSUED_RETENTION_MS + DAY;
  liveMarker(state, "checkout", "resumed-lead", 60_000);
  const kept = issued(state, "resumed-lead", "verifier", old);

  pruneMarkers(state, { now: NOW });

  for (const file of kept) expect(existsSync(file)).toBe(true);
});

test("Given a lead with one fresh issued id, When gc prunes, Then every id of that lead is kept; a lead with only old ids and no live session loses both trees", () => {
  const state = stateDir();
  const old = ISSUED_RETENTION_MS + DAY;
  const mixed = [...issued(state, "busy-lead", "a", old), ...issued(state, "busy-lead", "b", DAY)];
  const gone = issued(state, "gone-lead", "a", old);

  const report = pruneMarkers(state, { now: NOW });

  for (const file of mixed) expect(existsSync(file)).toBe(true);
  for (const file of gone) expect(existsSync(path.dirname(file))).toBe(false);
  expect(report.dirs.issued).toEqual({ removed: 1, kept: 1 });
  expect(report.dirs["issued-tokens"]).toEqual({ removed: 1, kept: 1 });
});

test("Given no state dir, When gc prunes, Then nothing is removed and nothing throws", () => {
  expect(pruneMarkers(path.join(stateDir(), "missing"), { now: NOW }).removed).toBe(0);
});

test("Given worktree bindings, When gc prunes, Then one to an existing worktree is kept however old, one to a removed worktree goes, and an unreadable one goes only after 30 days", () => {
  const state = stateDir();
  const worktree = path.join(state, "worktree");
  mkdirSync(worktree);
  const kept = [
    binding(state, "long-bound", worktree, 90 * DAY),
    marker(path.join(state, "worktree-bind", "garbled-new.json"), 20 * DAY),
  ];
  const gone = [
    binding(state, "removed", path.join(state, "removed"), 60_000),
    marker(path.join(state, "worktree-bind", "garbled-old.json"), 31 * DAY),
  ];

  const report = pruneMarkers(state, { now: NOW });

  for (const file of kept) expect(existsSync(file)).toBe(true);
  for (const file of gone) expect(existsSync(file)).toBe(false);
  expect(report.dirs["worktree-bind"]).toEqual({ removed: 2, kept: 2 });
});

test("Given a lead idle past a week whose issued ids are all past the retention, When gc prunes, Then its live-session marker and its ids and tokens are kept", () => {
  const state = stateDir();
  const live = liveMarker(state, "checkout", "idle-lead", 10 * DAY);
  const kept = issued(state, "idle-lead", "verifier", ISSUED_RETENTION_MS + DAY);

  pruneMarkers(state, { now: NOW });
  // A second pass sees the same: the marker the guard reads was not pruned under it.
  pruneMarkers(state, { now: NOW });

  for (const file of [live, ...kept]) expect(existsSync(file)).toBe(true);
});

test("Given old and fresh per-session hook markers in a store and an old set-aside model-limits file, When gc prunes, Then old session groups and old set-aside files go while fresh groups and repo-wide files stay", () => {
  const state = stateDir();
  const store = stateDir();
  const hooks = path.join(store, "hooks");
  const oldAge = 35 * DAY;

  // Old session group: both base json and .log are past retention -> both go.
  const oldSession = [
    marker(path.join(hooks, "skills-aaaa.json"), oldAge),
    marker(path.join(hooks, "skills-aaaa.json.log"), oldAge),
    marker(path.join(hooks, "skills-aaaa.json.seen"), oldAge),
  ];
  // Active session group: base json is old, but .log was updated recently -> whole group stays.
  const activeSession = [
    marker(path.join(hooks, "skills-bbbb.json"), oldAge),
    marker(path.join(hooks, "skills-bbbb.json.log"), DAY),
  ];
  // Old turn cache and catch-up shown marker -> go.
  const oldSingle = [
    marker(path.join(hooks, "turn-aaaa.json"), oldAge),
    marker(path.join(hooks, "catch-up-12345.shown"), oldAge),
  ];
  // Repo-wide singletons, helpers-failed/, and unrelated files -> always stay however old.
  const preserved = [
    marker(path.join(hooks, "person.seen"), 90 * DAY),
    marker(path.join(hooks, "catch-up.last-shown"), 90 * DAY),
    marker(path.join(hooks, "helpers-failed", "dead.json"), 90 * DAY),
    marker(path.join(hooks, "custom-note.txt"), 90 * DAY),
  ];
  // Old set-aside model-limits file (> 35 days) -> goes; live file stays.
  const oldLimits = marker(path.join(state, "model-limits.jsonl.old"), 40 * DAY);
  const liveLimits = marker(path.join(state, "model-limits.jsonl"), 40 * DAY);

  const report = pruneMarkers(state, { now: NOW, storeDir: store });

  for (const file of [...oldSession, ...oldSingle, oldLimits]) expect(existsSync(file)).toBe(false);
  for (const file of [...activeSession, ...preserved, liveLimits])
    expect(existsSync(file)).toBe(true);
  expect(report.removed).toBe(6);
  expect(report.dirs.hooks).toEqual({ removed: 5, kept: 2 });
  expect(report.dirs["model-limits"]).toEqual({ removed: 1, kept: 0 });

  // A fresh (< 35 days) set-aside model-limits file stays.
  const freshOldLimits = marker(path.join(state, "model-limits.jsonl.old"), 20 * DAY);
  const second = pruneMarkers(state, { now: NOW, storeDir: store });
  expect(existsSync(freshOldLimits)).toBe(true);
  expect(second.dirs["model-limits"]).toEqual({ removed: 0, kept: 1 });
});
