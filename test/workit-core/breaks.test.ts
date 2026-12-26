// The moment of a break (docs/specs/smart-breaks.md), as numbers in and out.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  breakBegins,
  breakDone,
  askLines,
  breakLines,
  stoppedLines,
  breakMode,
  nextMoment,
  writeBreakMode,
  type BreakFacts,
  type BreakState,
} from "@/packages/workit-core/src/breaks";

const NOW = Date.now();
const SECOND = 1_000;
/** The run just ended; the person typed ten minutes ago; nothing runs, nothing landed. */
const facts = (rest: Partial<BreakFacts> = {}): BreakFacts => ({
  tokens: 250_000,
  window: 1_000_000,
  idle: NOW,
  answered: NOW,
  typed: NOW - 600 * SECOND,
  runs: false,
  piece: null,
  since: null,
  ...rest,
});
/** Seconds from the end of the run to the moment, and its kind. */
const moment = (rest: Partial<BreakFacts>, state: BreakState = {}, after = 0) => {
  const next = nextMoment(facts(rest), state, NOW + after * SECOND);
  return next && [(next.at - NOW) / SECOND, next.why];
};

test.each<[string, Partial<BreakFacts>, unknown]>([
  ["a piece landed", { piece: "#12" }, [0, "piece"]],
  ["a piece landed, typed 100 s ago", { piece: "#12", typed: NOW - 100_000 }, [80, "piece"]],
  ["a piece landed and a helper runs", { piece: "#12", runs: true }, null],
  ["a piece landed at 200,000 tokens", { piece: "#12", tokens: 200_000 }, null],
  ["nothing landed: the pause", {}, [240, "pause"]],
  ["a pause with a command running", { runs: true }, null],
  ["over 300,000, also with helpers", { tokens: 300_001, runs: true }, [0, "large"]],
  ["over 300,000, typed 100 s ago", { tokens: 310_000, typed: NOW - 100_000 }, [80, "large"]],
  ["a window of 128,000", { piece: "#12", window: 128_000, tokens: 120_000 }, null],
  ["a window of 200,000", { piece: "#12", window: 200_000, tokens: 190_000 }, null],
  [
    "a window of 280,000, over half",
    { piece: "#12", window: 280_000, tokens: 141_000 },
    [0, "piece"],
  ],
])("Given %s, Then the moment is right", (_name, rest, expected) => {
  expect(moment(rest)).toEqual(expected as never);
});

test("Given a clock that comes back after the prompt cache went cold, Then there is no moment any more", () => {
  for (const rest of [{ piece: "#12" }, { tokens: 400_000 }, {}]) {
    expect(moment(rest, {}, 280)).not.toBeNull();
    expect(moment(rest, {}, 291)).toBeNull();
    expect(moment(rest, {}, 3 * 3600)).toBeNull();
  }
});

test("Given a break at a moment, Then the same moment has no second one, and the next run may have its own", () => {
  const large = facts({ tokens: 400_000 });
  const state = breakBegins(large, {}, NOW);
  expect(nextMoment(large, state, NOW + SECOND)).toBeNull();
  // The break did not happen (a crash): the session is as large after its next run, but not at once.
  const later = (minutes: number) => {
    const at = NOW + minutes * 60_000;
    return nextMoment({ ...large, idle: at, answered: at }, state, at)?.why;
  };
  expect([later(1), later(29), later(31)]).toEqual([undefined, undefined, "large"]);
});

test("Given a break that left more than 70 percent, or a second one within 50 requests, Then it is quiet until the next piece landed", () => {
  const state: BreakState = { idle: 1, before: 400_000 };
  const poor = { tokens: 350_000, since: { requests: 9, first: 290_000 } };
  const good = { tokens: 350_000, since: { requests: 9, first: 270_000 } };
  expect(moment(poor, state)).toBeNull();
  expect(moment({ ...poor, piece: "#13" }, state)).toEqual([0, "piece"]);
  expect(moment(good, state)).toEqual([0, "large"]);
  const second = breakDone(breakBegins(facts(good), state, 1));
  expect(moment({ ...good, idle: NOW + SECOND }, second)).toBeNull();
  expect(moment({ ...good, idle: NOW + SECOND, piece: "#13" }, second)).toEqual([1, "piece"]);
  const small = { tokens: 350_000, since: { requests: 50, first: 90_000 } };
  const late = breakDone(breakBegins(facts(small), state, 1));
  expect(moment({ ...small, idle: NOW + SECOND }, late)).toEqual([1, "large"]);
});

test("Given the lines after a break, Then they say when, after what and how much, one thought each, and every line fits a window of 700 points in each language", () => {
  const at = new Date(2026, 0, 31, 16, 5).getTime();
  const own = { at, before: 412_000, summary: 9_000, piece: "#1364" };
  expect(breakLines(own, "en")).toEqual([
    "This session was tidied up at 16:05, after #1364. All of it still stands above.",
    "412,000 tokens before, now a summary of 9,000. What runs and what is open stays.",
    "Not by itself: workit breaks --set ask",
  ]);
  expect(breakLines({ ...own, first: true }, "en")).toEqual([
    "This session was tidied up at 16:05, after #1364. All of it still stands above.",
    "412,000 tokens before, now a summary of 9,000. What runs and what is open stays.",
    "Workit did this so that answers come quicker and cheaper. Never again: workit breaks --set off",
    "Not by itself: workit breaks --set ask",
  ]);
  expect(breakLines({ ...own, piece: null }, "es-CL")[0]).toContain("a las 16:05.");
  for (const locale of ["en", "es-CL", "pt"])
    for (const line of [
      ...breakLines({ ...own, first: true }, locale),
      ...askLines(412_000, locale),
      ...stoppedLines(locale),
    ])
      // 105 letters fit, measured in OpenCode Desktop.
      expect(line.length, line).toBeLessThanOrEqual(100);
});

const before = { config: process.env.WORKIT_CONFIG_DIR, legacy: process.env.WORKIT_CONFIG };
afterEach(() => {
  for (const [key, value] of [
    ["WORKIT_CONFIG_DIR", before.config],
    ["WORKIT_CONFIG", before.legacy],
  ] as const)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

test("Given one mode for all and one for a workspace, Then each folder has its own, other keys stay, nothing set reads as auto, and what cannot be read as ask", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "workit-breaks-"));
  const [dir, own] = [path.join(root, "config"), path.join(root, "own", "app")];
  for (const each of [dir, own]) mkdirSync(each, { recursive: true });
  delete process.env.WORKIT_CONFIG;
  process.env.WORKIT_CONFIG_DIR = dir;
  const file = path.join(dir, "config.json");
  writeFileSync(
    path.join(dir, "workspaces.json"),
    JSON.stringify({ workspaces: [{ name: "own", glob: `${path.join(root, "own")}/**` }] }),
  );
  expect([breakMode(root), breakMode(own)]).toEqual(["auto", "auto"]);
  writeFileSync(file, JSON.stringify({ locale: "en", somethingNew: 1 }));
  expect(breakMode(root)).toBe("auto");
  for (const mode of ["ask", "off"] as const) {
    writeFileSync(file, JSON.stringify({ breaks: mode }));
    expect([breakMode(root), breakMode(own)]).toEqual([mode, mode]);
    writeFileSync(file, JSON.stringify({ breaks: { workspaces: { own: mode } } }));
    expect([breakMode(root), breakMode(own)]).toEqual(["auto", mode]);
  }
  writeFileSync(file, JSON.stringify({ locale: "en", somethingNew: 1 }));
  writeBreakMode("auto", null);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    locale: "en",
    somethingNew: 1,
    breaks: "auto",
    breaksSetAt: expect.any(String),
  });
  writeBreakMode("off", "own");
  expect([breakMode(root), breakMode(own)]).toEqual(["auto", "off"]);
  writeBreakMode("ask", null);
  expect([breakMode(root), breakMode(own)]).toEqual(["ask", "off"]);
  writeFileSync(file, JSON.stringify({ breaks: "always" }));
  expect(breakMode(root)).toBe("ask");
  // Somebody set something here, and nobody can tell what.
  for (const text of ['{"breaks": "off"', '{"breaks": {"workspaces": {"own": "of"}}}']) {
    writeFileSync(file, text);
    expect(breakMode(own)).toBe("ask");
  }
  writeFileSync(file, JSON.stringify({ breaks: { workspaces: { own: "off" } } }));
  writeFileSync(path.join(dir, "workspaces.json"), "{");
  expect(breakMode(own)).toBe("ask");
});
