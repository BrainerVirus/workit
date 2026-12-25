// The catch-up above the prompt in Claude Code (docs/specs/catch-up.md): which
// lines fit, when it comes and gets small, and, where a `claude` binary is on PATH,
// the mod's own hooks in the engine's test kit.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBandFlow, type BandPort } from "@/packages/workit-claude-code/hooks/catch-up-flow";
import {
  linesIn,
  parseBand,
  roomOf,
  type BandData,
  type Tab,
} from "@/packages/workit-claude-code/hooks/catch-up-view";
import { runClaudeHook } from "@/packages/workit-claude-code/src/hook";
import { PLUGIN_DIR } from "./plugin-helpers";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const tab = (id: string, count: number, sign = "open"): Tab =>
  ({
    id,
    name: id,
    count: String(count || ""),
    none: "nothing",
    items: Array.from({ length: count }, (_, at) => ({
      id: `${id}${at}`,
      sign,
      text: `${id} ${at}`,
    })),
    roll: [],
  }) as unknown as Tab;
const absence = { away: { from: "2026-12-25T08:00:00.000Z" }, view: "session" };
const data = (...tabs: Tab[]): BandData =>
  ({
    version: 1,
    words: { small: "s", open: "o", all: "a", more: "{count} more" },
    absence,
    title: "Away",
    away: "2 h",
    hosts: [],
    tabs,
  }) as unknown as BandData;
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
/** A session with a band on the screen; `answers`: what the plugin's process says, one after the other. */
const screen = (answers: unknown[]) => {
  const files = new Map<string, string>();
  const asked: unknown[] = [];
  const port: BandPort = {
    env: async () => ({ CLAUDE_PLUGIN_DATA: "/data", CLAUDE_PID: "7" }),
    session: async () => "s-a",
    read: async (file) => files.get(file) ?? Promise.reject(new Error("ENOENT")),
    write: async (file, text) => void files.set(file, text),
    ask: async (last) => {
      asked.push(last);
      return answers.shift();
    },
    log: () => {},
    redraw: () => {},
  };
  const flow = createBandFlow();
  flow.seen(true);
  return {
    asked,
    files,
    flow,
    port,
    comeBack: () => {
      files.set("/data/catch-up-s-a.back.json", JSON.stringify({ ...absence, text: "Away" }));
      return flow.entered(port, TYPED);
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
  expect(files.get("/data/catch-up-s-a.back.json")).toBe("");
  expect(flow.of("s-b")).toBeNull();
});

test("Given an answer that fails at the end of a turn, Then the band stays as it was", async () => {
  const { comeBack, flow, port } = screen([data(tab("needs", 1)), {}]);
  await comeBack();
  await flow.turnEnded(port);
  expect(flow.of("s-a")).toMatchObject({ data: { tabs: [{ count: "1" }] } });
});

test("Given the mod asks the plugin's process, Then it answers with a band that the mod accepts", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-band-"));
  dirs.push(dir);
  spawnSync("git", ["init", "-q"], { cwd: dir, timeout: 30_000 });
  const ledger = path.join(dir, ".git", "workit", "ledger");
  mkdirSync(ledger, { recursive: true });
  writeFileSync(path.join(ledger, "ledger.jsonl"), "");
  let out = "";
  const payload = { hook_event_name: "WorkitCatchUp", session_id: "s-a", cwd: dir, last: null };
  await runClaudeHook([JSON.stringify(payload)], { write: (chunk: string) => (out += chunk) });
  expect(parseBand(JSON.parse(out))?.tabs.map(({ id }) => id)).toEqual(["needs", "now", "news"]);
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
    expect(run.stdout).toContain("9 pass");
  },
  60_000,
);
