// The catch-up above the prompt in Claude Code (docs/specs/catch-up.md): which
// lines fit, when it comes and gets small, and, where a `claude` binary is on PATH,
// the mod's own hooks in the engine's test kit.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createBandFlow,
  typedHere,
  type BandPort,
} from "@/packages/workit-claude-code/hooks/catch-up-flow";
import {
  elsewhereIn,
  linesIn,
  parseBand,
  roomOf,
  type BandData,
  type Item,
  type Tab,
} from "@/packages/workit-claude-code/hooks/catch-up-view";
import { runClaudeHook } from "@/packages/workit-claude-code/src/hook";
import { PLUGIN_DIR } from "./plugin-helpers";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const tab = (id: string, count: number, sign: Item["sign"] = "open"): Tab => ({
  id,
  name: id,
  count: String(count || ""),
  none: "nothing",
  items: Array.from({ length: count }, (_, at) => ({
    id: `${id}${at}`,
    sign,
    text: `${id} ${at}`,
  })),
});
const absence = { away: { from: "2026-12-25T08:00:00.000Z" }, view: "session" };
const data = (...tabs: Tab[]): BandData => ({
  version: 1,
  words: { small: "s", open: "o", all: "a", more: "{count} more" },
  absence,
  title: "Away",
  away: "2 h",
  hosts: [],
  tabs,
});
const shown = (tabs: Tab[], rows: number) => {
  const { lines, rest } = linesIn(tabs, rows);
  return [...lines.map((line) => ("head" in line ? line.head.id : line.item.text)), rest];
};

test("Given more than fits, Then the first tab goes first, no head stands alone, and the rest is counted without the gaps", () => {
  expect(shown([tab("needs", 2), tab("now", 0), tab("news", 1)], 6)).toEqual([
    "needs",
    "needs 0",
    "needs 1",
    "news",
    "news 0",
    0,
  ]);
  // Title, three lines, the line for the rest: the head of `news` would be the last one.
  expect(shown([tab("needs", 2), tab("news", 3)], 5)).toEqual(["needs", "needs 0", "needs 1", 3]);
  expect(shown([tab("needs", 9), tab("news", 1, "none")], 5)).toEqual([
    "needs",
    "needs 0",
    "needs 1",
    7,
  ]);
});

test("Given a line on other sessions, Then it is no line of its tab and nothing of the rest: the band has it last", () => {
  const needs = tab("needs", 2);
  needs.items.push({ id: "elsewhere", sign: "none", text: "1 more waits" });
  expect(elsewhereIn([needs])).toBe("1 more waits");
  expect(shown([needs], 9)).toEqual(["needs", "needs 0", "needs 1", 0]);
  expect(elsewhereIn([tab("needs", 1)])).toBeUndefined();
});

test("Given the rows of the host, Then the band leaves two to other plugins, half of a low screen, and never takes more than 14", () => {
  expect(roomOf(10, 30)).toBe(8);
  expect(roomOf(30, 24)).toBe(12);
  expect(roomOf(60, 60)).toBe(14);
});

test("Given damaged data or another version, Then there is no band", () => {
  const whole = data(tab("needs", 1));
  expect(parseBand(whole)).toBe(whole);
  for (const bad of [
    null,
    "text",
    {},
    { ...whole, version: 2 },
    { ...whole, title: 1 },
    { ...whole, words: {} },
    { ...whole, absence: null },
    { ...whole, tabs: [{ id: "needs" }] },
    { ...whole, tabs: [{ ...whole.tabs[0], items: [{ id: "a", sign: "open", text: {} }] }] },
    { ...whole, tabs: [{ ...whole.tabs[0], items: [{ ...whole.tabs[0].items[0], note: {} }] }] },
  ])
    expect(parseBand(bad)).toBeNull();
});

const TYPED = { origin: { kind: "composer" } };
const PHONE = { origin: { kind: "bridge" } };
const BACK = "/data/catch-up-s-a.back.json";
const SEEN = "/data/catch-up-s-a.seen.json";
/** A session with a band on the screen; `answers`: what the plugin's process says, one after the other. */
const screen = (answers: unknown[]) => {
  const files = new Map<string, string>();
  const asked: unknown[] = [];
  const logged: string[] = [];
  const port: BandPort = {
    env: async () => ({ CLAUDE_PLUGIN_DATA: "/data", CLAUDE_PID: "7" }),
    session: async () => "s-a",
    read: async (file) => files.get(file) ?? Promise.reject(new Error("ENOENT")),
    write: async (file, text) => void files.set(file, text),
    ask: async (last) => {
      asked.push(last);
      return answers.shift();
    },
    log: (text) => void logged.push(text),
    redraw: () => {},
  };
  const flow = createBandFlow();
  flow.seen(true);
  return {
    asked,
    files,
    flow,
    port,
    logged,
    comeBack: (prompt = TYPED) => {
      files.set(BACK, JSON.stringify({ ...absence, text: "Away\n\nDone  3 commits" }));
      return flow.entered(port, prompt);
    },
  };
};

test("Given an end of a turn, Then the band is read anew for the same absence, stays as small as it was, and goes when nothing is left", async () => {
  const { asked, comeBack, flow, port } = screen([
    data(tab("needs", 2)),
    data(tab("needs", 1)),
    data(tab("needs", 0)),
  ]);
  await flow.turnEnded(port);
  expect(asked).toEqual([]);
  await comeBack();
  expect(flow.of("s-a")).toMatchObject({ isSmall: false });
  flow.resize(port, true);
  await flow.turnEnded(port);
  expect(asked).toEqual([absence, absence]);
  expect(flow.of("s-a")).toMatchObject({ isSmall: true, data: { tabs: [{ count: "1" }] } });
  await flow.turnEnded(port);
  expect(flow.of("s-a")).toBeNull();
});

test("Given one absence, Then its file is taken once, and another conversation does not have the band", async () => {
  const { asked, comeBack, files, flow, port } = screen([data(tab("needs", 1))]);
  await comeBack();
  await flow.entered(port, TYPED);
  expect(asked).toHaveLength(1);
  // Nothing of the person's text stays there.
  expect(files.get(BACK)).toBe("");
  expect(flow.of("s-b")).toBeNull();
});

test("Given the questions of a session after another window showed the catch-up, Then the band asks for now, without an absence", async () => {
  const { asked, files, flow, port } = screen([data(tab("needs", 1))]);
  files.set(BACK, JSON.stringify({ away: null, view: "session", text: "Needs you" }));
  await flow.entered(port, TYPED);
  expect(asked).toEqual([{ away: null, view: "session" }]);
  expect(flow.of("s-a")).not.toBeNull();
});

const WHOLE = ["Away", "Done  3 commits"];

test("Given an absence with nothing to draw, as with commits alone, Then the conversation has the whole text", async () => {
  const { comeBack, flow, logged } = screen([data(tab("needs", 0))]);
  await comeBack();
  expect(flow.of("s-a")).toBeNull();
  expect(logged).toEqual(WHOLE);
});

test("Given a band that goes out of sight after the word to the hook, before its file or while it is read, Then the conversation has the whole text, and the band waits", async () => {
  const before = screen([data(tab("needs", 1))]);
  before.flow.seen(false);
  await before.comeBack();
  expect(before.logged).toEqual(WHOLE);
  expect(before.flow.of("s-a")).not.toBeNull();

  const meanwhile = screen([]);
  meanwhile.port.ask = async () => {
    meanwhile.flow.seen(false);
    return data(tab("needs", 1));
  };
  await meanwhile.comeBack();
  expect(meanwhile.logged).toEqual(WHOLE);

  const inSight = screen([data(tab("needs", 1))]);
  await inSight.comeBack();
  expect(inSight.logged).toEqual([]);
});

test("Given a message from the phone, Then the hook is told that no band shows, also right after one from here", async () => {
  const { files, flow, port } = screen([]);
  const told = async (prompt: typeof TYPED) => {
    files.delete(SEEN);
    flow.submitted(port, prompt);
    await Bun.sleep(1);
    return JSON.parse(files.get(SEEN)!);
  };
  expect(await told(TYPED)).toMatchObject({ shows: true, pid: "7" });
  expect(await told(PHONE)).toMatchObject({ shows: false, pid: "7" });
});

test("Given the setting off, When a turn ends, Then the band goes", async () => {
  const { comeBack, flow, port } = screen([data(tab("needs", 1)), { isOff: true }]);
  await comeBack();
  await flow.turnEnded(port);
  expect(flow.of("s-a")).toBeNull();
});

test("Given two reads that end in the other order, Then the one asked for last stands; when that one fails, the other does", async () => {
  for (const [last, count] of [
    [data(tab("needs", 1)), "1"],
    [{}, "3"],
  ] as const) {
    const { comeBack, flow, port } = screen([data(tab("needs", 2))]);
    await comeBack();
    const older = Promise.withResolvers<unknown>();
    const newer = Promise.withResolvers<unknown>();
    const reads = [older.promise, newer.promise];
    port.ask = () => reads.shift()!;
    const ends = [flow.turnEnded(port), flow.turnEnded(port)];
    newer.resolve(last);
    await ends[1];
    older.resolve(data(tab("needs", 3)));
    await ends[0];
    expect(flow.of("s-a")).toMatchObject({ data: { tabs: [{ count }] } });
  }
});

test("Given an answer that fails at the end of a turn, Then the band stays as it was", async () => {
  const { comeBack, flow, port } = screen([data(tab("needs", 1)), {}]);
  await comeBack();
  await flow.turnEnded(port);
  expect(flow.of("s-a")).toMatchObject({ data: { tabs: [{ count: "1" }] } });
});

test("Given the mod asks the plugin's process, Then it answers with a band that the mod accepts; with the setting off, a band that stands ends", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-band-"));
  dirs.push(dir);
  spawnSync("git", ["init", "-q"], { cwd: dir, timeout: 30_000 });
  const ledger = path.join(dir, ".git", "workit", "ledger");
  mkdirSync(ledger, { recursive: true });
  writeFileSync(path.join(ledger, "ledger.jsonl"), "");
  const ask = async (more = {}): Promise<unknown> => {
    let out = "";
    const payload = { hook_event_name: "WorkitCatchUp", session_id: "s-a", cwd: dir, last: null };
    await runClaudeHook([JSON.stringify({ ...payload, ...more })], {
      write: (chunk: string) => (out += chunk),
    });
    return JSON.parse(out);
  };
  const ids = ["needs", "now", "news"];
  expect(parseBand(await ask())?.tabs.map(({ id }) => id)).toEqual(ids);

  const saved = process.env.WORKIT_CONFIG;
  process.env.WORKIT_CONFIG = dir;
  try {
    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ catchUp: "off" }));
    expect(await ask({ isStanding: true })).toEqual({ isOff: true });
    // The person's own command still shows it.
    expect(parseBand(await ask())?.tabs.map(({ id }) => id)).toEqual(ids);
  } finally {
    if (saved === undefined) delete process.env.WORKIT_CONFIG;
    else process.env.WORKIT_CONFIG = saved;
  }
});

const SPAWN = { encoding: "utf8", timeout: 50_000 } as const;
const hasClaude = spawnSync("claude", ["--version"], SPAWN).status === 0;
test.skipIf(!hasClaude)(
  "Given the installed Claude Code, Then the band passes its test kit on the terminal, the Desktop app and VS Code",
  () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "wk-band-"));
    dirs.push(dir);
    for (const part of [".claude-plugin", "hooks", "types"])
      cpSync(path.join(PLUGIN_DIR, part), path.join(dir, part), { recursive: true });
    cpSync(
      path.join(PLUGIN_DIR, "mod-tests", "catch-up-band.tsx"),
      path.join(dir, "hooks", "catch-up-band.test.tsx"),
    );
    const run = spawnSync("claude", ["plugin", "test", dir], SPAWN);
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stdout).toContain("12 pass");
  },
  60_000,
);

test("Given a prompt, Then only what the person typed here or on their phone counts", () => {
  expect(typedHere({ origin: { kind: "composer" } })).toBe(true);
  expect(typedHere({ origin: { kind: "bridge" } })).toBe(true);
  for (const kind of ["sdk", "plugin", "scheduled-trigger", "peer", "task-notification"])
    expect(typedHere({ origin: { kind } }), kind).toBe(false);
  expect(typedHere({ origin: { kind: "composer" }, command: { name: "review" } })).toBe(false);
  expect(typedHere({})).toBe(false);
});
