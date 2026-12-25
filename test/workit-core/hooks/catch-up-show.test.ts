// The catch-up shows by itself, once, at the first message the person types
// after 30 minutes in which the agent worked 20 or more (docs/specs/catch-up.md).
import { afterAll, afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs, {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
  overviewOnReturn,
  recordPersonSeen,
  type HookInput,
} from "@/packages/workit-core/src/hooks/index";
import type { BandAbsence } from "@/packages/workit-core/src/catch-up-band";
import { bandData } from "@/packages/workit-core/src/catch-up-band-tabs";
import { sessionMarkerFile } from "@/packages/workit-core/src/hooks/session-marker";
import { readCatchUp, type CatchUp } from "@/packages/workit-core/src/catch-up";
import { appendObserved } from "@/packages/workit-core/src/ledger";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { fixture, tempRoot } from "./hook-fixtures";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

// The suite may itself run in an agent's shell (`sdk-ts`), which would silence the hook.
const entry = process.env.CLAUDE_CODE_ENTRYPOINT;
let home: ConfigHome;
let uptime: { mockRestore: () => void };
beforeEach(() => {
  process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
  home = useConfigHome("workit-show-home-");
  // The clock stands: a slow runner must not reach the time limit.
  setSystemTime(new Date());
  // A machine that is up for a month: a runner has often just booted.
  uptime = spyOn(os, "uptime").mockReturnValue(30 * 86_400);
});
afterEach(() => {
  uptime.mockRestore();
  setSystemTime();
  home.restore();
  if (entry === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT;
  else process.env.CLAUDE_CODE_ENTRYPOINT = entry;
});

const MINUTE = 60_000;
type Row = { type: string; ago: number; session?: string } & Record<string, unknown>;
const seen = (ago: number, session = "s-a"): Row => ({ type: "person.seen", ago, session });
/** A commit every five minutes, `from` to `to` minutes ago. */
const work = (from: number, to: number, session = "s-a"): Row[] =>
  Array.from({ length: Math.ceil((from - to) / 5) }, (_, at) => ({
    type: "commit.recorded",
    ago: from - at * 5 - 1,
    session,
    branch: "feat/x",
    subject: "feat: x",
  }));
const ask = (ago: number, text: string, session = "s-a"): Row => ({
  type: "needs.asked",
  ago,
  session,
  item: "a1b2c3d4e5f6",
  text,
  via: "list",
});

/** `ago` in minutes. The person's last message is also the stamp the hook keeps. */
const repo = (rows: readonly Row[]): string => {
  const root = tempRoot("workit-show-");
  roots.push(root);
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root, timeout: 30_000 });
  const store = path.join(root, ".git", "workit");
  mkdirSync(path.join(store, "ledger"), { recursive: true });
  mkdirSync(path.join(store, "hooks"));
  const now = Date.now();
  const lines = rows
    .toSorted((a, b) => b.ago - a.ago)
    .map(({ ago, session, ...row }, at) =>
      JSON.stringify({
        v: 1,
        id: `row-${at}`,
        at: new Date(now - ago * MINUTE).toISOString(),
        actor: { host: "claude_code", session, agentId: null },
        branch: null,
        head: null,
        observer: "workit_cli",
        ...row,
      }),
    );
  writeFileSync(path.join(store, "ledger", "ledger.jsonl"), lines.map((l) => `${l}\n`).join(""));
  const last = Math.min(...rows.flatMap((row) => (row.type === "person.seen" ? [row.ago] : [])));
  if (Number.isFinite(last)) {
    const stamp = path.join(store, "hooks", "person.seen");
    writeFileSync(stamp, "");
    utimesSync(stamp, new Date(now - last * MINUTE), new Date(now - last * MINUTE));
  }
  return root;
};

const HOSTS = [
  { host: "claude_code", adapter: claudeCodeAdapter, file: "claude-code" },
  { host: "codex_cli", adapter: codexAdapter, file: "codex" },
] as const;

type Shown = { screen?: string; model: string };
const types = (cwd: string, session = "s-a", extra = {}, { adapter, file } = HOSTS[0] as Host) => {
  const payload = fixture(file, "user-prompt-submit", cwd, {
    prompt: "I am back",
    session_id: session,
    ...extra,
  });
  const { json, error } = dispatchHook(adapter, payload, {});
  expect(error).toBeNull();
  const { additionalContext = "" } = (json.hookSpecificOutput ?? {}) as Record<string, string>;
  return { screen: json.systemMessage, model: additionalContext } as Shown;
};
type Host = (typeof HOSTS)[number];

const AWAY = [seen(100), ...work(100, 0), ask(50, "Pick a color")];

for (const host of HOSTS)
  test(`${host.host}: Given 100 minutes away with work, When the person types, Then the screen has the overview, the model one line without it, and the next message nothing`, () => {
    const cwd = repo(AWAY);
    const { screen, model } = types(cwd, "s-a", {}, host);
    expect(screen).toStartWith(
      "You were away 1 h 40 min. The agent worked the whole time.\n\nNeeds you\n  1. Pick a color\n",
    );
    const told = model.split("\n").filter((line) => line.includes("away"));
    expect(told).toEqual([expect.stringContaining("the user was away 1 h 40 min.")]);
    expect(told[0].length).toBeLessThanOrEqual(160);
    expect(model).not.toContain("Needs you\n");
    expect(types(cwd, "s-a", {}, host).screen).toBeUndefined();
  });

test("Given ten minutes away, silence without work, or 15 minutes of work, When the person types, Then nothing shows", () => {
  for (const rows of [
    [seen(10), ...work(10, 0)],
    [seen(100)],
    [seen(100), ...work(100, 95)],
    [seen(100), ...work(200, 100)],
    // Two steps nine hours apart.
    [seen(600), ...work(590, 585), ...work(45, 40)],
  ])
    expect(types(repo(rows)).screen).toBeUndefined();
});

const merged = (ago: number, session = "s-a"): Row => ({
  type: "pr.merged",
  ago,
  session,
  pr: 7,
  title: "fix(report): the last day counts",
});

test("Given little work and a merge, a release or a listed question during the absence, When the person types, Then it shows; a guess, an older one or ten minutes away show nothing", () => {
  const release = { ...merged(50), type: "released", tag: "v2.4.0" };
  const guess = { ...ask(50, "Pick a color?"), via: "text" };
  for (const [name, rows, shown] of [
    ["merge", [seen(100), merged(50)], true],
    ["release", [seen(100), release], true],
    ["question", [seen(100), ask(50, "Pick a color")], true],
    ["another session's merge", [seen(100), merged(50, "s-b")], true],
    ["guess", [seen(100), guess], false],
    ["older", [merged(150), ask(140, "Pick a color"), seen(100)], false],
    ["ten minutes", [seen(10), merged(5), ask(5, "Pick a color")], false],
  ] as const)
    expect(types(repo(rows)).screen !== undefined, name).toBe(shown);
});

test("Given a night of short steps forty minutes apart with merges, Then it shows, and its first line claims no more work than that", () => {
  const night = Array.from({ length: 12 }, (_, at) => ({ ...merged(5 + at * 40), pr: at + 1 }));
  const { screen = "" } = types(repo([seen(480), ...night]));
  expect(screen).toStartWith("You were away 8 h. The agent worked for short times.\n");
  expect(screen).toContain("12 ");
});

test("Given two sessions, When the person comes back to one, Then only that one shows it; to type in the other one was to be here", () => {
  const cwd = repo(AWAY);
  expect(types(cwd, "s-b").screen).toContain("You were away 1 h 40 min.");
  expect(types(cwd, "s-a").screen).toBeUndefined();
  expect(types(repo([...AWAY, seen(5, "s-b")]), "s-a").screen).toBeUndefined();
});

test("Given work of its own and of another session, Then a session shows its own; one that did nothing shows the repository's", () => {
  const rows = [...AWAY, ...work(100, 0, "s-b"), ask(40, "Not of this session", "s-b")];
  expect(types(repo(rows), "s-a").screen).not.toContain("Not of this session");
  expect(types(repo(rows.slice(0, -1)), "s-c").screen).toContain("Pick a color");
});

test("Given a prompt that Claude Code's scheduler sends, Then nothing shows, and the person still gets it after", () => {
  const cwd = repo(AWAY);
  for (const source of ["loop_wakeup", "schedule_wakeup"])
    expect(types(cwd, "s-a", { source, prompt: "check the build" }).screen, source).toBeUndefined();
  expect(types(cwd).screen).toContain("You were away 1 h 40 min.");
});

test("Given a program's prompt, a background result, a relayed message or a subagent, Then nothing shows, and the person still gets it after", () => {
  const cwd = repo(AWAY);
  process.env.CLAUDE_CODE_ENTRYPOINT = "sdk-ts";
  expect(types(cwd).screen).toBeUndefined();
  process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
  const result = "<task-notification>\ndone\n</task-notification>";
  expect(types(cwd, "s-a", { prompt: result }).screen).toBeUndefined();
  expect(types(cwd, "s-a", { agent_id: "a1", agent_type: "Explore" }).screen).toBeUndefined();
  expect(types(cwd).screen).toContain("You were away");
});

test("Given a question asked within ten minutes of the person's last message, Then it was probably read and shows nothing by itself; a later one does", () => {
  const show = (minutes: number) => types(repo([seen(100), ask(100 - minutes, "Pick a color")]));
  expect(show(9).screen).toBeUndefined();
  expect(show(11).screen).toContain("Pick a color");
});

const input = (cwd: string): HookInput => ({
  host: "opencode",
  cwd,
  session: { id: "s-a", agentId: null, agentType: null, parentId: null },
  permissionMode: null,
  transcriptPath: null,
  event: { kind: "context.turn" },
});
/** How often `run` opens the ledger to read it. */
const reads = (run: () => unknown): number => {
  const opened = spyOn(fs, "openSync");
  try {
    run();
    return opened.mock.calls.filter(
      ([file, flags]) => String(file).endsWith("ledger.jsonl") && flags === "r",
    ).length;
  } finally {
    opened.mockRestore();
  }
};

test("Given the setting off, or a person who was here a minute ago, Then nothing shows and the ledger is not read", () => {
  const show = (cwd: string) => overviewOnReturn(input(cwd), recordPersonSeen(input(cwd), "hi"));
  const cwd = repo(AWAY);
  const config = path.join(home.configDir, "config.json");
  writeFileSync(config, JSON.stringify({ catchUp: "off" }));
  expect(reads(() => expect(show(cwd)).toBeNull())).toBe(0);
  writeFileSync(config, JSON.stringify({ catchUp: "auto" }));
  expect(reads(() => expect(show(repo([seen(1)]))).toBeNull())).toBe(0);
  expect(reads(() => expect(show(repo(AWAY))).not.toBeNull())).toBe(1);
});

test("Given a time limit that is over, Then nothing shows and the prompt goes on", () => {
  const cwd = repo(AWAY);
  const at = recordPersonSeen(input(cwd), "hi");
  expect(overviewOnReturn(input(cwd), at, { limitMs: -1 })).toBeNull();
  expect(overviewOnReturn(input(cwd), at)).not.toBeNull();
});

test("Given two plugin instances, or a host that was started again, When both handle the return, Then one shows it", () => {
  const cwd = repo(AWAY);
  const at = recordPersonSeen(input(cwd), "hi");
  const shown = [0, 1, 2].map(() => overviewOnReturn(input(cwd), at));
  expect(shown.map((each) => each !== null)).toEqual([true, false, false]);
});

test("Given a host that folds all but one line, Then that line has the absence and the first question, and the rest follows once", () => {
  const cwd = repo([...AWAY, { ...ask(40, "Second"), item: "b1b2c3d4e5f6" }]);
  const { folded = "" } =
    overviewOnReturn(input(cwd), recordPersonSeen(input(cwd), "hi"), { hostStart: 0 }) ?? {};
  const [first, second] = folded.split("\n");
  expect(first).toBe("You were away 1 h 40 min. Needs you: Pick a color (+1)");
  expect(second).toBe("The agent worked the whole time.");
  expect(folded.match(/You were away/gu)).toHaveLength(1);
  expect(folded).toContain("\n  2. Second\n");
});

test("Given a host that started again during the absence, Then the agent did not work after its last step before that", () => {
  const cwd = repo([seen(300), ...work(300, 250), ask(249, "Pick a color")]);
  const at = recordPersonSeen(input(cwd), "hi");
  const { text = "" } =
    overviewOnReturn(input(cwd), at, { hostStart: Date.now() - 248 * MINUTE }) ?? {};
  expect(text).toMatch(/^You were away 5 h\. The agent stopped .* and waits for you\./u);
});

test("Given a question at the end of the last answer before an absence, Then the catch-up has it when the person is back, and a message later it is gone", () => {
  const question = { ...ask(70, "Should I paint the hull?"), via: "text", brief: true };
  const earlier = { ...question, ago: 200, item: "b1b2b3b4b5b6", text: "Should I oil the oars?" };
  const cwd = repo([seen(260), earlier, seen(150), question, ...work(140, 5)]);
  const typing: HookInput = {
    host: "claude_code",
    cwd,
    session: { id: "s-a", agentId: null, agentType: null, parentId: null },
    permissionMode: null,
    transcriptPath: null,
    event: { kind: "context.turn" },
  };
  const back = recordPersonSeen(typing, "I am back");
  const shown = overviewOnReturn(typing, back);
  expect(shown?.state.needsYou.map(({ text }) => text)).toEqual(["Should I paint the hull?"]);
  const now = readCatchUp(cwd, { session: "s-a", env: {}, running: () => [], since: 0 });
  if (!now.ok) throw new Error(now.error);
  expect(now.value.needsYou).toEqual([]);
  expect(now.value.expired).toHaveLength(2);
});

/** Claude Code with this plugin's mod; `said`: its word on the band at this message. */
const withMod = (cwd: string, said: unknown) => {
  const saved = { data: process.env.CLAUDE_PLUGIN_DATA, pid: process.env.CLAUDE_PID };
  const dir = tempRoot("workit-band-");
  roots.push(dir);
  const file = (kind: string) => path.join(dir, `catch-up-s-a.${kind}.json`);
  if (said !== undefined)
    writeFileSync(file("seen"), typeof said === "string" ? said : JSON.stringify(said));
  process.env.CLAUDE_PLUGIN_DATA = dir;
  process.env.CLAUDE_PID = "7";
  try {
    return { ...types(cwd), dir, back: file("back") };
  } finally {
    for (const [name, value] of [
      ["CLAUDE_PLUGIN_DATA", saved.data],
      ["CLAUDE_PID", saved.pid],
    ] as const)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
};

test("Given Claude Code with a band that can be seen, When the person is back, Then one line stays in the conversation and the band gets the absence and today's text, for the person alone", () => {
  const { screen, back } = withMod(repo(AWAY), { shows: true, pid: "7", at: Date.now() });
  expect(screen).toBe("You were away 1 h 40 min. Needs you: Pick a color");
  const left = JSON.parse(readFileSync(back, "utf8"));
  expect(left.view).toBe("session");
  expect(Date.parse(left.away.to) - Date.parse(left.away.from)).toBe(100 * MINUTE);
  expect(left.text).toStartWith("You were away 1 h 40 min. The agent worked the whole time.\n");
  if (process.platform !== "win32") expect(statSync(back).mode & 0o077).toBe(0);
});

test("Given a collapsed band, a mod of another process or of before, damaged words or none, Then the conversation has all of it and nothing is left for the band", () => {
  for (const said of [
    undefined,
    "{",
    "null",
    { shows: false, pid: "7", at: Date.now() },
    { shows: true, pid: "8", at: Date.now() },
    { shows: true, pid: "7", at: Date.now() - 5 * MINUTE },
  ]) {
    const { screen, back } = withMod(repo(AWAY), said);
    expect(screen, JSON.stringify(said)).toContain("\n\nNeeds you\n  1. Pick a color\n");
    expect(existsSync(back)).toBe(false);
  }
});

test("Given the band asks again, Then it has the tabs of the same absence, also after the person typed, in the words of the locale and without secrets", () => {
  const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
  const cwd = repo([...AWAY, { ...ask(45, `Use ${secret}?`), item: "b1b2c3d4e5f6" }]);
  const { back } = withMod(cwd, { shows: true, pid: "7", at: Date.now() });
  const absence = JSON.parse(readFileSync(back, "utf8")) as BandAbsence;
  setSystemTime(new Date(Date.now() + 10 * MINUTE));
  writeFileSync(path.join(home.configDir, "config.json"), JSON.stringify({ locale: "es" }));
  const data = bandData(cwd, "s-a", absence)!;
  expect(data).toMatchObject({ away: "1 h 40 min fuera", words: { open: "Abrir" } });
  expect(data.absence.away).toEqual(absence.away);
  expect(data.tabs[0].items.map(({ text }) => text)).toContain("Pick a color");
  expect(JSON.stringify(data)).not.toContain(secret);
});

const inB = (row: Row): Row => ({ ...row, session: "s-b" });
/** What the stop hook leaves once a session asked something. */
const askedIn = (cwd: string, session: string) => {
  const marker = sessionMarkerFile(
    { ...input(cwd), host: "claude_code" },
    session,
    path.join(cwd, ".git", "workit"),
  );
  writeFileSync(`${marker}.asks`, "{}");
};

test("Given two sessions that both ask, When the person comes back to one, Then it names what waits in the other, and at their next message there the other shows its own questions, once", () => {
  const cwd = repo([
    ...AWAY,
    seen(110, "s-b"),
    inB({ ...ask(45, "Paint the fence?"), item: "b1b2c3d4e5f6" }),
    merged(30, "s-b"),
  ]);
  for (const session of ["s-a", "s-b"]) askedIn(cwd, session);
  const first = types(cwd, "s-a").screen!;
  expect(first).toContain("  1. Pick a color\n");
  expect(first).toEndWith("\n1 more waits in another session: “Paint the fence?”");
  expect(types(cwd, "s-a").screen).toBeUndefined();

  const { screen, model } = types(cwd, "s-b");
  expect(screen).toBe("Needs you\n  1. Paint the fence?");
  expect(model).toContain("what this session still asks the user is on their screen");
  expect(types(cwd, "s-b").screen).toBeUndefined();
});

test("Given another window showed the catch-up, Then a session shows nothing that asks nothing, only guesses, or asked after the person typed there since; nor with the setting off", () => {
  const guess = inB({ ...ask(45, "Paint the fence?"), item: "b1b2c3d4e5f6", via: "text" });
  for (const [name, rows, asked] of [
    ["nothing", [], false],
    ["a guess", [guess], true],
  ] as const) {
    const cwd = repo([...AWAY, seen(110, "s-b"), ...rows]);
    if (asked) askedIn(cwd, "s-b");
    expect(types(cwd, "s-a").screen, name).toBeDefined();
    expect(types(cwd, "s-b").screen, name).toBeUndefined();
  }

  const add = (cwd: string) => {
    appendObserved(cwd, {
      type: "needs.asked",
      actor: { host: "claude_code", session: "s-b", agentId: null },
      item: "b1b2c3d4e5f6",
      text: "Paint the fence?",
      via: "list",
    });
    askedIn(cwd, "s-b");
  };
  const here = repo([...AWAY, seen(110, "s-b")]);
  types(here, "s-a");
  types(here, "s-b");
  add(here);
  expect(types(here, "s-b").screen).toBeUndefined();

  const off = repo([...AWAY, seen(110, "s-b")]);
  types(off, "s-a");
  add(off);
  writeFileSync(path.join(home.configDir, "config.json"), JSON.stringify({ catchUp: "off" }));
  expect(types(off, "s-b").screen).toBeUndefined();
});

const FENCE = { ...ask(45, "Paint the fence?", "s-b"), item: "b1b2c3d4e5f6" };
/** What a panel or a band of `session` reads now. */
const stateIn = (cwd: string, session: string, isAll = false): CatchUp => {
  const read = readCatchUp(cwd, {
    session: isAll ? null : session,
    here: session,
    env: process.env,
    running: () => [],
  });
  if (!read.ok) throw new Error(read.error);
  return read.value;
};

test("Given a session without news of its own, When the person comes back to it, Then what another one asks is one line there, and stands in full in the other alone", () => {
  const cwd = repo([seen(100), seen(110, "s-b"), ...work(100, 0, "s-b"), FENCE]);
  askedIn(cwd, "s-b");
  const { screen = "" } = types(cwd, "s-a");
  expect(screen).toContain("\nNeeds you  nothing\n");
  expect(screen).toEndWith("\n1 waits in another session: “Paint the fence?”");
  expect(screen.match(/Paint the fence/gu)).toHaveLength(1);
  expect(stateIn(cwd, "s-a", true)).toMatchObject({
    needsYou: [],
    elsewhere: [{ text: "Paint the fence?", count: 1 }],
  });

  expect(types(cwd, "s-b").screen).toBe("Needs you\n  1. Paint the fence?");
  // Told there: no window names it any more, nor has it in full.
  expect(stateIn(cwd, "s-a", true)).toMatchObject({ needsYou: [], elsewhere: [] });
});

test("Given a session that told its questions, When the other one shows its own, Then no line there names them, until the first one asks something new", () => {
  const cwd = repo([...AWAY, seen(110, "s-b"), FENCE]);
  for (const session of ["s-a", "s-b"]) askedIn(cwd, session);
  // Back at this moment: nothing was told yet.
  expect(types(cwd, "s-a").screen).toContain("1 more waits in another session");
  expect(stateIn(cwd, "s-a").elsewhere).toHaveLength(1);
  types(cwd, "s-b");
  expect(stateIn(cwd, "s-b")).toMatchObject({ needsYou: [{ item: FENCE.item }], elsewhere: [] });
  expect(stateIn(cwd, "s-a").elsewhere).toEqual([]);

  setSystemTime(new Date(Date.now() + MINUTE));
  appendObserved(cwd, {
    type: "needs.asked",
    actor: { host: "claude_code", session: "s-a", agentId: null },
    item: "c1b2c3d4e5f6",
    text: "Which roof?",
    via: "list",
  });
  expect(stateIn(cwd, "s-b").elsewhere).toMatchObject([{ text: "Which roof?", count: 1 }]);
});

/** A direct question at the end of an answer. */
const lastly = (row: Row): Row => ({ ...row, via: "text", brief: true });

test("Given the last answer of another session ends with a question, When the person comes back here, Then it is named here until they type there, stands there in full at that message, and waits nowhere after it", () => {
  const cwd = repo([...AWAY, seen(110, "s-b"), lastly(FENCE)]);
  for (const session of ["s-a", "s-b"]) askedIn(cwd, session);
  expect(types(cwd, "s-a").screen).toEndWith(
    "\n1 more waits in another session: “Paint the fence?”",
  );
  expect(types(cwd, "s-b").screen).toBe("Needs you\n  1. ? Paint the fence?");
  // That message answered it: also right after it no other window names or shows it.
  for (const isAll of [false, true])
    expect(stateIn(cwd, "s-a", isAll)).toMatchObject({ elsewhere: [] });
  expect(stateIn(cwd, "s-a", true).needsYou.map(({ text }) => text)).toEqual(["Pick a color"]);
  expect(stateIn(cwd, "s-b").needsYou).toEqual([]);
});

test("Given a band that comes with the person's return, Then it has the question that the last answer ended with, and the band that stands there after the turn has it no more", () => {
  const cwd = repo([...AWAY, { ...lastly(ask(45, "Paint the hull?")), item: "d1b2c3d4e5f6" }]);
  const { back } = withMod(cwd, { shows: true, pid: "7", at: Date.now() });
  const absence = JSON.parse(readFileSync(back, "utf8")) as BandAbsence;
  const needs = (isStanding: boolean) =>
    bandData(cwd, "s-a", absence, isStanding)!.tabs[0].items.map(({ text }) => text);
  expect(needs(false)).toContain("Paint the hull?");
  expect(needs(true)).not.toContain("Paint the hull?");
  expect(needs(true)).toContain("Pick a color");
});
