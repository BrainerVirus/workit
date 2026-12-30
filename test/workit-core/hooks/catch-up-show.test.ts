// The catch-up shows by itself, once and in at most eight lines, at the first message the person
// types after four hours without them on this machine or on a new day (docs/specs/catch-up.md);
// and all of it when they ask (`catchUpNow`).
import { afterAll, afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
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
import { isReturn } from "@/packages/workit-core/src/hooks/person-seen";
import { sessionMarkerFile } from "@/packages/workit-core/src/hooks/session-marker";
import { catchUpNow } from "@/packages/workit-core/src/hooks/catch-up-show";
import { readCatchUp, type CatchUp } from "@/packages/workit-core/src/catch-up";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { fixture, tempRoot } from "./hook-fixtures";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

// The suite may itself run in an agent's shell (`sdk-ts`), which would silence the hook.
const entry = process.env.CLAUDE_CODE_ENTRYPOINT;
const state = process.env.WORKIT_STATE_DIR;
let home: ConfigHome;
let uptime: { mockRestore: () => void };
beforeEach(() => {
  process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
  home = useConfigHome("workit-show-home-");
  process.env.WORKIT_STATE_DIR = mkdtempSync(path.join(os.tmpdir(), "workit-show-state-"));
  roots.push(process.env.WORKIT_STATE_DIR);
  // The clock stands: a slow runner must not reach the time limit.
  setSystemTime(new Date());
  // A machine that is up for a month: a runner has often just booted.
  uptime = spyOn(os, "uptime").mockReturnValue(30 * 86_400);
});
afterEach(() => {
  uptime.mockRestore();
  setSystemTime();
  home.restore();
  process.env.WORKIT_STATE_DIR = state;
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

/** The stamps of the person's last message, `ago` minutes back: here, and for the machine. */
const wasHere = (root: string, ago: number, elsewhere = ago): void => {
  for (const [stamp, minutes] of [
    [path.join(root, ".git", "workit", "hooks", "person.seen"), ago],
    [path.join(process.env.WORKIT_STATE_DIR!, "person.seen"), elsewhere],
  ] as const) {
    writeFileSync(stamp, "");
    const at = new Date(Date.now() - minutes * MINUTE);
    utimesSync(stamp, at, at);
  }
};
/** `ago` in minutes. */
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
  if (Number.isFinite(last)) wasHere(root, last);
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

const AWAY = [seen(300), ...work(300, 0), ask(50, "Pick a color")];

for (const host of HOSTS)
  test(`${host.host}: Given five hours away with work, When the person types, Then the screen has the overview, the model one line without it, and the next message nothing`, () => {
    const cwd = repo(AWAY);
    const { screen, model } = types(cwd, "s-a", {}, host);
    expect(screen).toBe("Needs you (1)  1. Pick a color\nAway           5 h");
    const told = model.split("\n").filter((line) => line.includes("away"));
    expect(told).toEqual([expect.stringContaining("the user was away 5 h;")]);
    expect(told[0].length).toBeLessThanOrEqual(180);
    expect(told[0]).toContain(
      "a summary of 2 lines, the first question on top, is on their screen;",
    );
    expect(model).not.toContain("Needs you ");
    expect(types(cwd, "s-a", {}, host).screen).toBeUndefined();
  });

/** The clock at noon of today, so that four hours ago is the same day. */
const atNoon = () => setSystemTime(new Date(new Date().setHours(12, 0, 0, 0)));

test("Given 3 h 59 min away, Then nothing shows; given 4 h, or a message in another folder of the machine meanwhile, Then it shows, or not", () => {
  atNoon();
  const rows = (ago: number) => [seen(ago), ...work(ago, 0), ask(50, "Pick a color")];
  expect(types(repo(rows(239))).screen).toBeUndefined();
  expect(types(repo(rows(240))).screen).toEndWith("\nAway           4 h");
  const cwd = repo(rows(600));
  wasHere(cwd, 600, 5);
  expect(types(cwd).screen).toBeUndefined();
});

test("Given a message in a folder where Workit keeps nothing, Then the person is here for every other one", () => {
  const cwd = repo(AWAY);
  const other = tempRoot("workit-show-other-");
  roots.push(other);
  types(other);
  expect(types(cwd).screen).toBeUndefined();
});

test("Given a host that never stamped the machine, Then the stamp of the repository counts, and without both the ledger", () => {
  atNoon();
  for (const [ago, shown] of [
    [300, true],
    [100, false],
  ] as const)
    for (const isStamped of [true, false]) {
      const cwd = repo([seen(ago), ...work(ago, 0)]);
      rmSync(path.join(process.env.WORKIT_STATE_DIR!, "person.seen"));
      if (!isStamped) rmSync(path.join(cwd, ".git", "workit", "hooks", "person.seen"));
      expect(types(cwd).screen !== undefined, `${ago} ${isStamped}`).toBe(shown);
    }
});

test("Given a new day, Then half an hour away is enough, and less is none", () => {
  const at = (day: number, hour: number, minute: number) =>
    new Date(2026, 4, day, hour, minute).getTime();
  expect(isReturn(at(4, 23, 50), at(5, 0, 20))).toBe(true);
  expect(isReturn(at(4, 23, 50), at(5, 0, 19))).toBe(false);
  expect(isReturn(at(5, 0, 1), at(5, 4, 0))).toBe(false);
  expect(isReturn(at(5, 0, 0), at(5, 4, 0))).toBe(true);
});

test("Given silence without work, or 15 minutes of work, When the person types, Then nothing shows", () => {
  for (const rows of [
    [seen(300)],
    [seen(300), ...work(300, 295)],
    [seen(300), ...work(400, 300)],
    // Two steps nine hours apart.
    [seen(600), ...work(590, 585), ...work(45, 40)],
  ])
    expect(types(repo(rows)).screen).toBeUndefined();
});

test("Given more of everything than eight lines hold, Then it has eight, the first question with its recommendation on top, and counts the rest", () => {
  const more = ["One", "Two", "Three", "Four"].map((text, at) => ({
    ...ask(40 + at, `${text} thing to choose`),
    item: `${at}1b2c3d4e5f6`,
    recommend: "yes",
  }));
  const rows = [
    seen(300),
    ...work(300, 0),
    ...more,
    ...[1, 2, 3].map((pr) => ({ ...merged(60 + pr), pr, title: `fix: number ${pr}` })),
    { ...merged(50), type: "released", tag: "v2.4.0" },
    { type: "handoff", ago: 30, session: "s-a", next: "write the guide", nextGiven: true },
    ...[1, 2].map((n) => ({
      type: "decided",
      ago: 20 + n,
      session: "s-a",
      what: `chose ${n}`,
      undo: `git revert --no-edit ${"a1".repeat(20)}`,
    })),
    seen(310, "s-b"),
    { ...ask(45, "Paint the fence?", "s-b"), item: "b1b2c3d4e5f6" },
  ];
  const lines = types(repo(rows)).screen!.split("\n");
  expect(lines).toHaveLength(8);
  expect(lines[0]).toMatch(/^Needs you \(4\) +1\. Four thing to choose {3}I recommend: yes$/u);
  expect(lines[2]).toMatch(/^ +3\. Two thing to choose {3}I recommend: yes$/u);
  expect(lines[3]).toMatch(/^Done +2\.4\.0 released; 3 fixes$/u);
  expect(lines[4]).toMatch(/^Next +write the guide$/u);
  expect(lines[5]).toMatch(
    /^Decided for you +chose 1 {3}undo: git revert --no-edit (?:a1){20} \(\+1\)$/u,
  );
  expect(lines[6]).toMatch(/^Away +5 h, 6 things are new$/u);
  expect(lines[7]).toBe("1 more waits in another session: “Paint the fence?”");
  expect(rows.length).toBeGreaterThan(8);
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
    ["merge", [seen(300), merged(50)], true],
    ["release", [seen(300), release], true],
    ["question", [seen(300), ask(50, "Pick a color")], true],
    ["another session's merge", [seen(300), merged(50, "s-b")], true],
    ["guess", [seen(300), guess], false],
    ["older", [merged(350), ask(340, "Pick a color"), seen(300)], false],
    ["ten minutes", [seen(10), merged(5), ask(5, "Pick a color")], false],
  ] as const)
    expect(types(repo(rows)).screen !== undefined, name).toBe(shown);
});

test("Given a night of short steps forty minutes apart with merges and no question, Then it shows, and its first line has the absence and how much is new", () => {
  const night = Array.from({ length: 12 }, (_, at) => ({ ...merged(5 + at * 40), pr: at + 1 }));
  const { screen = "" } = types(repo([seen(480), ...night]));
  expect(screen).toStartWith("You were away 8 h. 12 things are new.\nDone  12 fixes");
});

test("Given two sessions, When the person comes back to one, Then only that one shows it; to type in the other one was to be here", () => {
  const cwd = repo(AWAY);
  expect(types(cwd, "s-b").screen).toStartWith("You were away 5 h.\n");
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
  expect(types(cwd).screen).toContain("\nAway           5 h");
});

test("Given a program's prompt, a background result, a relayed message or a subagent, Then nothing shows, and the person still gets it after", () => {
  const cwd = repo(AWAY);
  process.env.CLAUDE_CODE_ENTRYPOINT = "sdk-ts";
  expect(types(cwd).screen).toBeUndefined();
  process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
  const result = "<task-notification>\ndone\n</task-notification>";
  expect(types(cwd, "s-a", { prompt: result }).screen).toBeUndefined();
  expect(types(cwd, "s-a", { agent_id: "a1", agent_type: "Explore" }).screen).toBeUndefined();
  expect(types(cwd).screen).toContain("\nAway           5 h");
});

test("Given a question asked within ten minutes of the person's last message, Then it was probably read and shows nothing by itself; a later one does", () => {
  const show = (minutes: number) => types(repo([seen(300), ask(300 - minutes, "Pick a color")]));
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

test("Given OpenCode, whose Desktop app folds all but the first line, Then that line is the first question, nothing stands twice, and the model hears that it is folded", () => {
  const cwd = repo([...AWAY, { ...ask(40, "Second"), item: "b1b2c3d4e5f6" }]);
  const { text, note } = overviewOnReturn(input(cwd), recordPersonSeen(input(cwd), "hi"), {
    hostStart: 0,
  })!;
  expect(text).toBe("Needs you (2)  1. Pick a color\n               2. Second\nAway           5 h");
  expect(note).toContain("is on their screen, folded to its first line in OpenCode Desktop;");
});

test("Given a host that started again during the absence, Then the time around that is no work", () => {
  const step = (ago: number): Row => ({ ...work(ago, ago - 5)[0], ago });
  const show = (minutesAgo: number) => {
    const cwd = repo([seen(300), step(290), step(265)]);
    const hostStart = Date.now() - minutesAgo * MINUTE;
    return overviewOnReturn(input(cwd), recordPersonSeen(input(cwd), "hi"), { hostStart });
  };
  // From step to step it worked for more than 20 minutes, unless the host ended all work between them.
  expect(show(1000)?.text).toStartWith("You were away 5 h.");
  expect(show(280)).toBeNull();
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
  expect(screen).toBe("You were away 5 h. Needs you: Pick a color");
  const left = JSON.parse(readFileSync(back, "utf8"));
  expect(left.view).toBe("session");
  expect(Date.parse(left.away.to) - Date.parse(left.away.from)).toBe(300 * MINUTE);
  expect(left.text).toBe("Needs you (1)  1. Pick a color\nAway           5 h");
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
    expect(screen, JSON.stringify(said)).toStartWith("Needs you (1)  1. Pick a color\n");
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
  expect(data).toMatchObject({ away: "De vuelta tras 5 h", words: { open: "Abrir" } });
  expect(data.absence.away).toEqual(absence.away);
  expect(data.tabs[0].items.map(({ text }) => text)).toContain("Pick a color");
  expect(JSON.stringify(data)).not.toContain(secret);
});

const FENCE = { ...ask(45, "Paint the fence?", "s-b"), item: "b1b2c3d4e5f6" };
/** What the stop hook leaves once a session asked something. */
const askedIn = (cwd: string, session: string) => {
  const marker = sessionMarkerFile(
    { ...input(cwd), host: "claude_code" },
    session,
    path.join(cwd, ".git", "workit"),
  );
  writeFileSync(`${marker}.asks`, '{"due":true}');
};
/** What a band of `session` reads now. */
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

test("Given a session without news of its own, When the person comes back to it, Then what another one asks is one line there, and at their next message there the other shows its own, once", () => {
  const cwd = repo([seen(300), seen(310, "s-b"), ...work(300, 0, "s-b"), FENCE]);
  askedIn(cwd, "s-b");
  const { screen = "" } = types(cwd, "s-a");
  expect(screen).toStartWith("You were away 5 h.\n");
  expect(screen).toEndWith("\n1 waits in another session: “Paint the fence?”");
  expect(screen.match(/Paint the fence/gu)).toHaveLength(1);
  expect(stateIn(cwd, "s-a", true)).toMatchObject({
    needsYou: [],
    elsewhere: [{ text: "Paint the fence?", count: 1 }],
  });

  const own = types(cwd, "s-b");
  expect(own.screen).toBe("Needs you (1)  1. Paint the fence?");
  expect(own.model).toContain("what this session still asks the user is on their screen; if they");
  expect(own.model).not.toContain("1. Paint the fence");
  expect(types(cwd, "s-b").screen).toBeUndefined();
  // Told there: no window names it any more, nor has it in full.
  expect(stateIn(cwd, "s-a", true)).toMatchObject({ needsYou: [], elsewhere: [] });
});

test("Given the person asks for it, Then they get what `workit catch-up` says under the same first line, whatever there is, and it does not come by itself for the same absence", () => {
  const cwd = repo([...AWAY, { ...ask(40, "Second"), item: "b1b2c3d4e5f6" }]);
  const { text, note } = catchUpNow(input(cwd), () => [])!;
  expect(text).toStartWith("Needs you (2)  1. Pick a color\n               2. Second\nDone ");
  expect(text).toContain("\nRunning        nothing\n");
  expect(text).toEndWith("\nAway           5 h");
  expect(note).toContain("the user ran /workit-catch-up");
  expect(note).not.toContain("Pick a color");
  for (const session of ["s-a", "s-b"]) expect(types(cwd, session).screen).toBeUndefined();
  // Nothing is new, and nobody was away: it still answers.
  expect(catchUpNow(input(repo([seen(1)])), () => [])!.text).toStartWith("Needs you  nothing\n");
});

// On Windows a directory in the place of the ledger has no size: it reads as an empty one.
test.skipIf(process.platform === "win32")(
  "Given a ledger that cannot be read, When the person asks, Then there is no text to show",
  () => {
    const cwd = repo([]);
    const ledger = path.join(cwd, ".git", "workit", "ledger", "ledger.jsonl");
    rmSync(ledger);
    mkdirSync(ledger);
    expect(catchUpNow(input(cwd), () => [])).toBeNull();
  },
);

test("Given a question open in another repository, When the person comes back here, Then nothing here names it, and at their first message there it shows once, whole", () => {
  const here = repo(AWAY);
  const there = repo([
    seen(300, "s-b"),
    ...[1, 2, 3, 4, 5].map((n) => ({
      ...ask(200 + n, `Question ${n} of the other one?`, "s-b"),
      item: `${n}1b2c3d4e5f6`,
    })),
  ]);
  askedIn(there, "s-b");
  const { screen } = types(here, "s-a");
  expect(screen).toContain("Pick a color");
  expect(screen).not.toContain("of the other one");
  const lines = types(there, "s-b").screen!.split("\n");
  expect(lines).toHaveLength(5);
  for (const n of [1, 2, 3, 4, 5])
    expect(lines.filter((line) => line.includes(`Question ${n} of`))).toHaveLength(1);
  expect(types(there, "s-b").screen).toBeUndefined();
  expect(types(here, "s-a").screen).toBeUndefined();
});

test("Given a return to a folder where Workit keeps nothing, to one without news, or one that the eight lines cut, Then the session that asks still shows its own", () => {
  const asks = () => {
    const cwd = repo([seen(300, "s-b"), FENCE]);
    askedIn(cwd, "s-b");
    return cwd;
  };
  const bare = tempRoot("workit-show-bare-");
  roots.push(bare);
  for (const [name, first] of [
    ["nothing kept", () => bare],
    ["no news", () => repo([seen(300)])],
  ] as const) {
    const cwd = asks();
    expect(types(first(), "s-a").screen, name).toBeUndefined();
    expect(types(cwd, "s-b").screen, name).toContain("Paint the fence?");
  }
  // Four sessions wait: two are named, two only counted, and each tells its own.
  const others = ["s-c", "s-d", "s-e", "s-f"];
  const cwd = repo([
    ...AWAY,
    ...others.flatMap((session, nth) => [
      seen(310, session),
      { ...ask(50 + nth, `What about ${session}?`, session), item: `${nth}2b2c3d4e5f6` },
    ]),
  ]);
  for (const session of others) askedIn(cwd, session);
  expect(types(cwd, "s-a").screen).toEndWith("“What about s-c?”, “What about s-d?”, 2 more");
  for (const session of others)
    expect(types(cwd, session).screen, session).toContain(`What about ${session}?`);
});

test("Given nobody was away, When the person changes the session, Then it shows nothing", () => {
  const cwd = repo([seen(20), seen(20, "s-b"), FENCE]);
  askedIn(cwd, "s-b");
  types(cwd, "s-a");
  expect(types(cwd, "s-b").screen).toBeUndefined();
});

test("Given more own questions than seven lines hold, Then the first line has the full count", () => {
  const cwd = repo([
    seen(300, "s-b"),
    ...Array.from({ length: 9 }, (_, n) => ({
      ...ask(100 + n, `Thing ${n} to choose?`, "s-b"),
      item: `${n}3b2c3d4e5f6`,
    })),
  ]);
  askedIn(cwd, "s-b");
  types(repo(AWAY), "s-a");
  const lines = types(cwd, "s-b").screen!.split("\n");
  expect(lines).toHaveLength(7);
  expect(lines[0]).toStartWith("Needs you (9)  1. ");
});

/** What a list of the stop hook no longer has. */
const leaves = (ago: number, item: string, session = "s-a"): Row => ({
  type: "needs.settled",
  ago,
  session,
  item,
  how: "left",
  keeps: true,
});
const GONE = { ...ask(80, "Approve the release text?"), item: "f1b2c3d4e5f6" };

test("Given a question that the newest list left out, Then the short one has a row for it after the questions, and the command the same place", () => {
  const rows = [...AWAY, GONE, leaves(50, GONE.item), { ...merged(40), pr: 9 }];
  const row = "Left out of the newest list (1): Approve the release text?";
  expect(types(repo(rows)).screen!.split("\n").slice(0, 2)).toEqual([
    "Needs you (1)  1. Pick a color",
    row,
  ]);
  expect(catchUpNow(input(repo(rows)), () => [])!.text.split("\n")[1]).toBe(
    `${" ".repeat(15)}${row}`,
  );
});

test("Given a session in another repository whose only question a newer list left out, When the person types there after a return, Then it shows it", () => {
  const cwd = repo([seen(300, "s-b"), { ...GONE, session: "s-b" }, leaves(50, GONE.item, "s-b")]);
  askedIn(cwd, "s-b");
  types(repo(AWAY), "s-a");
  expect(types(cwd, "s-b").screen).toBe(
    "Left out of the newest list (1): Approve the release text?",
  );
});
