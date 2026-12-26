// The catch-up as a panel in OpenCode Desktop (docs/specs/catch-up-panel.md): the
// data that the message carries, and the shipped window part run against a small
// host that keeps what the app's API (contract 1.22) keeps, with a clock of its own.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileFunction } from "node:vm";
import type { CatchUp } from "@/packages/workit-core/src/catch-up";
import { personTabs, type PersonRequest } from "@/packages/workit-core/src/catch-up-tabs";
import { sshSeam } from "@/packages/workit-core/src/core/remotes";
import { createPanels, panelData } from "@/packages/workit-opencode/src/v2/catch-up-panel";

setDefaultTimeout(60_000);

const PART = path.join(import.meta.dir, "../../packages/workit-opencode/gui-experimental");
const HOME = "https://github.com/example/made-up";

let root = "";
const git = (...args: string[]): string =>
  spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    encoding: "utf8",
    timeout: 30_000,
  }).stdout.trim();
beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "wk-panel-"));
  git("init", "-q");
  git("remote", "add", "origin", "git@github.com:example/made-up.git");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const NOW = "2026-03-04T15:00:00.000Z";
const ago = (minutes: number): string => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const merged = (pr: number, title: string, isNew: boolean, sha: string | null = null) => ({
  pr,
  title,
  isNew,
  sha,
  branch: null,
  at: ago(30),
});
const fact = (pr: number, state: string, checks: string | null, more = {}) => ({
  pr,
  state,
  checks,
  branch: null,
  url: `${HOME}/pull/${pr}`,
  ...more,
});
/** One of everything. */
const FULL = {
  view: "session",
  session: "ses_a",
  now: NOW,
  away: { from: ago(100), to: NOW, workedMs: 95 * 60_000, working: true, lastStep: ago(2) },
  needsYou: [
    { item: "a1b2c3d4e5f6", text: "Release 2.4.0?", recommend: "yes, today", via: "list" },
    { item: "b1b2c3d4e5f6", text: "Change the lab password", via: "text", piece: "storage" },
  ],
  elsewhere: [],
  expired: [],
  settled: [],
  done: {
    since: ago(100),
    cut: false,
    merged: [
      merged(4, "fix(cli): before", false),
      merged(5, "feat(report): a chart", true),
      merged(6, "feat(report): a table", true),
    ],
    released: [{ tag: "v2.3.0", head: null, isNew: true, at: ago(20) }],
    commits: 9,
  },
  running: [
    { kind: "check", name: "test", title: "installer", since: ago(40), branch: "x", ref: "r1" },
    { kind: "work", name: "chart", title: "the chart", since: ago(4), branch: "chart", ref: "r2" },
  ],
  trouble: [
    {
      id: "t",
      kind: "review",
      title: "import",
      name: "review",
      since: ago(20),
      pr: 11,
      branch: "i",
    },
  ],
  next: { id: "n", text: "2.4.0, then the storage work", at: ago(5) },
  ready: [],
  rules: [],
  decisions: [],
  decided: [
    {
      id: "d",
      text: "Kept the old name",
      undo: "git revert --no-edit abc",
      at: ago(9),
      isNew: true,
    },
  ],
  noted: [{ item: "c1b2c3d4e5f6", kind: "rule", text: "No work on a Friday", isNew: true }],
  prs: [
    fact(5, "merged", "passing"),
    fact(11, "open", "failing"),
    fact(12, "open", "passing", { branch: "chart" }),
  ],
} as unknown as CatchUp;
const REQUESTS: PersonRequest[] = [
  { id: "w1", words: "A small form", state: "released" },
  { id: "w2", words: "A quote with a comment", state: "review" },
  { id: "w3", words: "A table", state: "asked" },
  { id: "w4", words: "Colors", state: "main" },
  { id: "w5", words: "A list", state: "released" },
];
type State = Partial<Record<keyof CatchUp, unknown>>;
const tabsOf = (more: State = {}, options: { locale?: string; requests?: PersonRequest[] } = {}) =>
  personTabs(root, { ...FULL, ...more } as CatchUp, { locale: "en", ...options })!;
const itemsOf = (id: string, more: State = {}) =>
  tabsOf(more).tabs.find((tab) => tab.id === id)!.items;

test("Given a catch-up with one of everything, Then three tabs have it with counts, signs, times and what can be done with it", () => {
  const { away, title, tabs } = tabsOf();
  expect(away).toBe("Back after 1 h 40 min");
  expect(title).toStartWith("You were away 1 h 40 min. The agent worked");
  expect(tabs.map(({ name, count }) => [name, count])).toEqual([
    ["Needs you", "2"],
    ["Now", "4"],
    ["What’s new", "5"],
  ]);
  expect(itemsOf("needs")).toEqual([
    {
      id: "a1b2c3d4e5f6",
      sign: "open",
      text: "Release 2.4.0?",
      advice: "yes, today",
      acts: [
        {
          label: "Agree",
          say: "Agreed with the recommendation: yes, today [a1b2c3]",
          card: "Agreed",
          main: true,
        },
      ],
      quote: "Release 2.4.0?\nI recommend: yes, today",
    },
    {
      id: "b1b2c3d4e5f6",
      sign: "open",
      text: "Change the lab password",
      note: "Blocks storage · Maybe not a question for you",
      guess: true,
      quote: "Change the lab password",
    },
  ]);
  expect(itemsOf("now").map(({ sign, text, meta, note }) => [sign, text, meta ?? note])).toEqual([
    ["run", "installer: tests", "40 min"],
    ["run", "the chart", "4 min"],
    ["bad", "import", "The review found a problem · nothing is running on it"],
    ["open", "Next: 2.4.0, then the storage work", undefined],
  ]);
  const news = itemsOf("news");
  expect(news.map(({ sign, text, note }) => [sign, text, note])).toEqual([
    ["done", "2.3.0 is released", undefined],
    ["done", "A table", undefined],
    ["done", "A chart", undefined],
    ["done", "Kept the old name", "Decided for you"],
    ["open", "No work on a Friday", "Noted from the conversation: rule"],
    // What was done before is there too, behind the button.
    ["done", "Before", undefined],
  ]);
  expect(tabsOf().tabs[2]).toMatchObject({ first: 5, more: "Show 1 more" });
  expect(news[3].acts).toEqual([
    { label: "Undo", say: "Undo this: `git revert --no-edit abc`", undo: true },
  ]);
  expect(news[4].acts!.map(({ label }) => label)).toEqual(["Keep as rule", "Drop"]);
});

test("Given a list of what the person asked for, Then its tab comes with it, what is open first, and without it there is none", () => {
  expect(tabsOf().tabs.map(({ id }) => id)).toEqual(["needs", "now", "news"]);
  const { tabs } = tabsOf({}, { requests: REQUESTS });
  expect(tabs.map(({ id }) => id)).toEqual(["needs", "requests", "now", "news"]);
  const [, tab] = tabs;
  expect([tab.name, tab.count, tab.first, tab.more]).toEqual([
    "Your requests",
    "3/5",
    4,
    "Show 1 more",
  ]);
  expect(tab.items.map(({ sign, text, meta, struck }) => [sign, text, meta, struck])).toEqual([
    ["work", "A quote with a comment", "In review", undefined],
    ["open", "A table", "Not started", undefined],
    ["done", "A small form", "Released", true],
    ["done", "Colors", "Merged", true],
    ["done", "A list", "Released", true],
  ]);
  expect(tab.roll).toEqual([{ text: "1 in review, 1 not started" }]);
});

test("Given items with and without a recorded pull request, Then only the first have a link, with its state", () => {
  const links = [...itemsOf("now"), ...itemsOf("news")].flatMap(({ text, link }) =>
    link ? [[text, link.label, link.url, link.help]] : [],
  );
  expect(links).toEqual([
    [
      "the chart",
      "#12",
      `${HOME}/pull/12`,
      "Pull request 12: in review, all checks passed. Opens in the browser",
    ],
    [
      "import",
      "#11",
      `${HOME}/pull/11`,
      "Pull request 11: in review, checks failed. Opens in the browser",
    ],
    [
      "2.3.0 is released",
      "2.3.0",
      `${HOME}/releases/tag/v2.3.0`,
      "Release 2.3.0. Opens in the browser",
    ],
    ["A chart", "#5", `${HOME}/pull/5`, "Pull request 5: merged. Opens in the browser"],
  ]);
  const text = "see https://github.com/example/made-up/pull/77 and #78";
  expect(
    itemsOf("needs", { needsYou: [{ item: "a", text, via: "list" }] })[0].link,
  ).toBeUndefined();
});

test("Given a recorded address of another forge, or one that is no web page, Then there is no link", () => {
  for (const url of [
    "https://evil.example/example/made-up/pull/5",
    "https://github.com@evil.example/a/b/pull/5",
    "https://github.com.evil.example/a/b/pull/5",
    "javascript:alert(1)//github.com/a/b/pull/5",
    "file:///github.com/a/b/pull/5",
    "https://github.com/example/made-up",
  ]) {
    const news = itemsOf("news", { prs: [fact(5, "merged", null, { url })] });
    expect(
      news.flatMap(({ link }) => link ?? []),
      url,
    ).toEqual([]);
  }
  // A GitLab page has another form, and its release too.
  const lab = "https://gitlab.example/group/sub/made-up";
  git("remote", "set-url", "origin", "git@gitlab.example:group/sub/made-up.git");
  try {
    const prs = [fact(5, "merged", null, { url: `${lab}/-/merge_requests/5` })];
    expect(itemsOf("news", { prs }).flatMap(({ link }) => link?.url ?? [])).toEqual([
      `${lab}/-/releases/v2.3.0`,
      `${lab}/-/merge_requests/5`,
    ]);
  } finally {
    git("remote", "set-url", "origin", "git@github.com:example/made-up.git");
  }
});

test("Given an origin by a name of the ssh configuration, Then the links are those of the host it stands for", () => {
  const saved = sshSeam.read;
  sshSeam.read = () => ({ text: "Host work\n  HostName github.com\n", home: os.tmpdir() });
  git("remote", "set-url", "origin", "git@work:example/made-up.git");
  try {
    expect(itemsOf("news").flatMap(({ link }) => link?.label ?? [])).toEqual(["2.3.0", "#5"]);
    sshSeam.read = () => ({ text: "", home: os.tmpdir() });
    expect(itemsOf("news").flatMap(({ link }) => link?.label ?? [])).toEqual([]);
  } finally {
    sshSeam.read = saved;
    git("remote", "set-url", "origin", "git@github.com:example/made-up.git");
  }
});

test("Given a merged pull request that a release has, Then the point shows the version, the first that has it", () => {
  const commit = (text: string): string => {
    git("commit", "-q", "--allow-empty", "-m", text);
    return git("rev-parse", "HEAD");
  };
  const [one, first, two, second, three] = ["one", "2.3.0", "two", "2.4.0", "three"].map(commit);
  const released = [
    { tag: "v2.3.0", head: first, isNew: false, at: ago(20) },
    { tag: "v2.4.0", head: second, isNew: false, at: ago(10) },
  ];
  const all = [
    merged(5, "one", true, one),
    merged(6, "two", true, two),
    merged(7, "three", true, three),
  ];
  const prs = [5, 6, 7].map((pr) => fact(pr, "merged", null));
  const news = itemsOf("news", { prs, done: { ...FULL.done, merged: all, released } });
  expect(news.slice(0, 3).map(({ link }) => link!.label)).toEqual(["#7", "2.4.0", "2.3.0"]);
  expect(news[1].link).toEqual({
    label: "2.4.0",
    url: `${HOME}/releases/tag/v2.4.0`,
    help: "Release 2.4.0, with pull request 6. Opens in the browser",
  });
});

test("Given more than a screen holds, Then the panel has each question whole, at most 30 a tab and 48 KB, and counts the rest", () => {
  const long = "a sentence that goes on about many things ".repeat(7).trim();
  const many = (count: number, text: string) => ({
    needsYou: Array.from({ length: count }, (_, at) => ({
      ...FULL.needsYou[0],
      item: `${at}`,
      text: `${at} ${text}`,
    })),
  });
  expect(itemsOf("needs", many(12, long)).map(({ text }) => text)).toEqual(
    Array.from({ length: 12 }, (_, at) => `${at} ${long}`),
  );
  const items = itemsOf("needs", many(45, "short"));
  expect(items).toHaveLength(30);
  expect(items.at(-1)).toMatchObject({ sign: "open", text: "16 more", quiet: true });
  const huge = tabsOf(many(45, "ñ".repeat(3000)));
  expect(Buffer.byteLength(JSON.stringify(huge))).toBeLessThanOrEqual(48_000);
  expect(huge.tabs[0].count).toBe("45");
  expect(huge.tabs[0].items.at(-1)!.text).toBe(`${45 - huge.tabs[0].items.length + 1} more`);
  // An undo command is never cut: too much of it is left out, or there is no panel and the line stays.
  const undo = "x".repeat(50_000);
  const state = { ...FULL, decided: [{ ...FULL.decided[0], undo }] };
  expect(JSON.stringify(panelData(root, { state, locale: "en" }))).not.toContain("xx");
  const lone = { ...state, done: { ...FULL.done, merged: [], released: [] }, noted: [] };
  expect(panelData(root, { state: lone, locale: "en" })).toBeUndefined();
});

test("Given commit ids, markup and control characters in what an agent wrote, Then the panel has them in plain words", () => {
  const text = "Merge at 0123abc4567 the <b>fix</b>\u0007 now";
  const [item] = itemsOf("needs", { needsYou: [{ ...FULL.needsYou[0], text }] });
  expect(item.text).toBe("Merge the ‹b›fix‹/b› now");
});

test("Given one question in two wordings, or two of one title, Then a row has the newest words and recommendation, and Agree and a quote name each with its id", () => {
  const ask = (item: string, text: string, at: number, recommend?: string) => ({
    ...FULL.needsYou[0],
    item,
    text,
    at: ago(at),
    session: "ses_a",
    recommend,
  });
  const rows = (old: [string, string?], now: [string, string?]) =>
    tabsOf({
      needsYou: [ask("a1b2c3d4e5f6", old[0], 9, old[1]), ask("b1b2c3d4e5f6", now[0], 5, now[1])],
    }).tabs[0].items;
  const [cli, server] = ["License: which one for the CLI?", "License: which one for the server?"];
  for (const advice of ["MIT", undefined]) {
    const [row, ...more] = rows([cli, advice], [server, "MIT"]);
    expect(more).toEqual([]);
    expect([row.advice, row.note]).toEqual(["MIT", `Also asked: “${cli}”`]);
    expect(row.acts![0].say).toBe(`Agreed with the recommendation: MIT [b1b2c3]\n${cli} [a1b2c3]`);
    expect(row.quote).toBe(`${server}\nI recommend: MIT\n${cli}\n[b1b2c3] [a1b2c3]`);
  }
  // Two different choices are two rows, each with its own Agree.
  const two = rows([cli, "Apache"], [server, "MIT"]);
  expect(two.map(({ acts }) => acts![0].say)).toEqual([
    "Agreed with the recommendation: Apache [a1b2c3]",
    "Agreed with the recommendation: MIT [b1b2c3]",
  ]);
  // Told again it is one, whatever was recommended before.
  const [again, ...none] = rows(
    ["Boat name: what name do you want?", "Heron"],
    ["Boat name: what should it be called?", "Kestrel"],
  );
  expect(none).toEqual([]);
  expect(again.note).toBe("Also asked: “Boat name: what name do you want?”");
  // The newest words have no recommendation: the older one is only shown.
  const [open] = rows([cli, "MIT"], [server]);
  expect(open.acts).toBeUndefined();
  expect(open.note).toBe(`Also asked: “${cli}” (I recommend: MIT)`);
});

test("Given hidden questions, one that blocks a branch, and what can be undone or dropped, Then nothing that the person reads has an id, a command or a path", () => {
  const ask = { ...FULL.needsYou[0], piece: "feature/the-new-panel" };
  const expired = [{ ...ask, answered: true }, ask];
  const lines = {
    en: "1 earlier question, not asked again",
    es: "1 pregunta anterior que no se repitió",
    pt: "1 pergunta anterior que não se repetiu",
  };
  for (const [locale, line] of Object.entries(lines)) {
    const options = { locale, requests: REQUESTS };
    const { tabs, title, away } = tabsOf({ needsYou: [ask], expired }, options);
    expect(tabs[0].items.at(-1)!.text).toBe(line);
    expect(tabs[0].items[0].note).toContain(" the new panel");
    const read = tabs.flatMap(({ items, roll, name, none, more = "" }) => [
      name,
      none,
      more,
      ...roll.map(({ text }) => text),
      ...items.flatMap(({ text, note = "", meta = "", link, acts = [] }) => [
        text,
        note,
        meta,
        link?.label ?? "",
        link?.help ?? "",
        ...acts.map(({ label, card = "" }) => `${label} ${card}`),
      ]),
    ]);
    for (const text of [title, away, ...read])
      expect(text, locale).not.toMatch(/workit|--\w|git |ledger|[0-9a-f]{6}|\w\/\w/iu);
  }
});

test("Given Spanish or Portuguese, Then no word of the panel is English", () => {
  const english = JSON.stringify(tabsOf({}, { requests: REQUESTS })).match(
    /Needs you|Your requests|Now|What’s new|Agree\b|Undo\b|Drop\b|Opens|In review|Not started/gu,
  )!;
  expect(new Set(english).size).toBe(10);
  for (const locale of ["es-CL", "pt"]) {
    const text = JSON.stringify(panelData(root, { state: FULL, locale, requests: REQUESTS }));
    for (const word of new Set(english))
      expect(text, locale).not.toMatch(new RegExp(`\\b${word}\\b`, "u"));
  }
});

type Node = {
  kind: string;
  props: Record<string, any>;
  children: Node[];
  text?: string;
  /** The pieces of a text that is only partly struck through. */
  parts?: { text: string; strike?: boolean }[];
};
type Listener = (event: any) => void;

type Said = { id: string; type: string; [more: string]: unknown };
/** The session on the server, by the store of its app: it goes on while no window is there. */
const conversations = new WeakMap<object, { inbox: Said[]; said: Said[]; down: boolean }>();
const conversationOf = (saved: Saved) => {
  const known = conversations.get(saved) ?? { inbox: [], said: [], down: false };
  conversations.set(saved, known);
  return known;
};
/** The agent wrote and came to rest. */
const rests = (saved: Saved): void => {
  const { said } = conversationOf(saved);
  for (const type of ["assistant", "idle"]) said.push({ id: `${type}-${said.length}`, type });
};
/** What an event that the windows hear says of the session. */
const happens = (saved: Saved, name: string, event: any): void => {
  const session = conversationOf(saved);
  const { data } = event ?? {};
  if (!data) return;
  const at = session.inbox.findIndex(({ id }) => id === data.inboxID);
  if (
    name === "session.inbox.enqueued" &&
    at < 0 &&
    !session.said.some(({ id }) => id === data.inboxID)
  )
    session.inbox.push({ id: data.inboxID, ...data.item });
  if (name === "session.inbox.delivered" && at >= 0) {
    const [{ id, type, payload }] = session.inbox.splice(at, 1) as [any];
    session.said.push({ id, type, ...payload });
  }
  if (name === "session.inbox.cancelled" && at >= 0) session.inbox.splice(at, 1);
  if (name === "session.revert.staged") {
    const from = session.said.findIndex(({ id }) => id === data.revert.messageID);
    if (from >= 0) session.said.splice(from);
  }
  if (name === "rpc.workit.changed" && data.ended.includes("ses_a")) rests(saved);
};

let windowCount = 0;
/** What the app saves over a restart. */
type Saved = Record<string, unknown>;
/** The app: its services as far as the part uses them, and what it draws. */
/** `memory`: what the windows of one app share, until it ends. */
const app = (saved: Saved = {}, memory: Saved = {}, locale = "en") => {
  const listeners: [string, Listener][] = [];
  const slots: Record<string, (view: unknown, props: unknown) => Node | null> = {};
  const popovers: Record<string, (view: unknown, props: unknown) => Node> = {};
  const commands: {
    slash: { name: string };
    enabled: () => boolean;
    run: () => Promise<void>;
  }[] = [];
  const signal = (name: string) => ({
    Connect: (fn: Listener) => void listeners.push([name, fn]),
  });
  const fire = (name: string, event: unknown) => {
    happens(saved, name, event);
    return Promise.all(listeners.filter(([on]) => name.startsWith(on)).map(([, fn]) => fn(event)));
  };
  const value = (values: Saved) => (name: string, initial: unknown) => ({
    Get: () => values[name] ?? initial,
    Set: (next: unknown) => void (values[name] = structuredClone(next)),
    Version: () => JSON.stringify(values[name]),
    Changed: signal(`store-${name}`),
  });
  const sessionValue = (values: Saved) => (name: string, initial: unknown) => {
    const all = (): Saved => (values[name] ?? {}) as Saved;
    return {
      Get: (sessionId: string) => structuredClone(all()[sessionId] ?? initial),
      Set: (sessionId: string, next: unknown) =>
        void (values[name] = { ...all(), [sessionId]: structuredClone(next) }),
      Version: () => JSON.stringify(values[name]),
    };
  };
  /** What the part did to the app, in order. */
  const did: unknown[][] = [];
  const note =
    (name: string) =>
    (...args: unknown[]) =>
      void did.push([name, ...structuredClone(args)]);
  let cards = 0;
  const is = {
    reduced: false,
    quotable: true,
    composer: true,
    /** The app's cards by the ids that it knows, and whether anything is in the message box. */
    cards: [] as string[],
    filled: false,
    typed: "",
    /** The text of each card by its id. */
    notes: {} as Record<string, string>,
    /** The field takes the keyboard. */
    focus: true,
    routed: "ses_a",
    stepped: false,
  };
  /** What the server part answers; undefined: it is not there. */
  const server = {
    answer: undefined as unknown,
    /** To a click that writes. */
    mark: { saved: false } as unknown,
    asked: [] as unknown[],
    read: [] as string[],
  };
  const session = conversationOf(saved);
  const editor = { text: "" };
  const hooks = { onFocus: undefined as (() => void) | undefined };
  /** The popover that is open, as the app knows it. */
  const field = { open: false };
  let drawn = 0;
  let time = 0;
  let timers: { at: number; fn: () => void }[] = [];
  let frames: ((seconds: number) => void)[] = [];
  const task = {
    defer: (fn: () => void) => fn(),
    spawn: (fn: () => unknown) => void fn(),
    /** The next frame: at once and late, or when a test lets it come (`frame`). */
    wait: () =>
      is.stepped ? new Promise<number>((next) => frames.push(next)) : Promise.resolve(1),
    delay: (seconds: number, fn: () => void) => {
      const timer = { at: time + seconds, fn };
      timers.push(timer);
      return timer;
    },
    cancel: (timer: unknown) => void (timers = timers.filter((each) => each !== timer)),
  };
  const services: Record<string, unknown> = {
    Server: {
      OnEvent: signal,
      RequestAsync: async (method: string, at: string) => {
        server.read.push(`${method} ${at}`);
        const [, , , , what, id] = at.split(/[/?]/u);
        if (session.down) return { ok: false, status: 0 };
        if (what === "inbox") return { ok: true, status: 200, json: { data: session.inbox } };
        const isOne = at.includes("/message/");
        const data = isOne
          ? session.said.find((each) => each.id === id)
          : session.said.toReversed().slice(0, 50);
        return data ? { ok: true, status: 200, json: { data } } : { ok: false, status: 404 };
      },
      Connected: signal("connected"),
      RpcAsync: async (...args: unknown[]) => {
        server.asked.push(args);
        if (args[1] === "mark") return { ok: true, json: { output: server.mark } };
        return server.answer === undefined
          ? { ok: false }
          : { ok: true, json: { output: server.answer } };
      },
    },
    Composer: {
      Submitted: signal("submitted"),
      FocusChanged: signal("box-focus"),
      Quotable: () => is.quotable,
      Active: () => is.composer,
      Focus: note("focus the message box"),
      AttachQuote: note("quote"),
      AttachNote: (spec: unknown) => {
        did.push(["note", structuredClone(spec)]);
        if (!is.composer) return null;
        is.filled = true;
        is.cards.push(`card-${++cards}`);
        is.notes[`card-${cards}`] = (spec as { text: string }).text;
        return `card-${cards}`;
      },
      DetachAttachment: (id: string) => {
        did.push(["take out", id]);
        const known = is.cards.includes(id);
        is.cards = is.cards.filter((each) => each !== id);
        return known;
      },
      IsEmpty: () => !is.filled,
      Text: () => is.typed,
      SetText: note("write the message box"),
      InsertText: note("write the message box"),
      /** It changes nothing on a card that it does not know. */
      UpdateAttachment: (id: string) => is.cards.includes(id),
    },
    Store: { Memory: value(memory), Value: value(saved), SessionValue: sessionValue(saved) },
    App: {
      Locale: () => locale,
      ReducedMotion: () => is.reduced,
      ReducedMotionChanged: signal("reduced"),
      VisibilityChanged: signal("visible"),
      RouteChanged: signal("route"),
    },
    Sessions: {
      // Not at work, whatever waits in the queue: as after Stop.
      Get: () => ({ directory: "/work", busy: false }),
      Routed: () => ({ id: is.routed }),
      Changed: signal("session-changed"),
    },
    Layout: { Focus: note("focus") },
    Popover: {
      Open: (spec: unknown) => {
        did.push(["open", structuredClone(spec)]);
        field.open = true;
      },
      Close: () => {
        did.push(["close"]);
        field.open = false;
      },
      IsOpen: () => field.open,
    },
    Theme: { Current: () => ({ id: "oc-2" }), IsDark: () => false, Resolve: () => "#5c5c5cff" },
    Tabs: { Open: note("tab") },
    Toast: { Info: note("toast") },
    System: {
      RandomId: () => `window-${++windowCount}`,
      OpenExternal: note("browser"),
      CopyText: note("copy"),
    },
  };
  const node =
    (kind: string) =>
    (props: Record<string, any> = {}, children: Array<Node | null> = []): Node => ({
      kind,
      props,
      children: children.filter((child) => child !== null),
    });
  const ui = {
    text: (text: string, props = {}): Node => ({ kind: "text", props, children: [], text }),
    icon: (name: string, props = {}): Node => ({
      kind: "icon",
      props: { ...props, name },
      children: [],
    }),
    rich: (parts: { text: string; strike?: boolean }[], props = {}): Node => ({
      kind: "rich",
      props: { ...props, strike: parts.every(({ strike }) => strike) },
      children: [],
      text: parts.map(({ text }) => text).join(""),
      parts,
    }),
    hex: (color: string) => color,
    ...Object.fromEntries(
      [
        "row",
        "col",
        "frame",
        "box",
        "canvas",
        "image",
        "field",
        "button",
        "iconButton",
        "spacer",
      ].map((kind) => [kind, node(kind)]),
    ),
  };
  const module = { exports: {} as unknown };
  const load = compileFunction(readFileSync(path.join(PART, "init.js"), "utf8"), [
    "require",
    "module",
    "task",
    "Date",
  ]);
  load(
    (name: string) => (name === "@opencode/ui" ? ui : { defineWindow: (setup: unknown) => setup }),
    module,
    task,
    { now: () => time * 1000 },
  );
  (module.exports as (ctx: unknown) => void)({
    GetService: (name: string) => services[name],
    CreateSignal: () => {
      let version = 0;
      return { Fire: () => void version++, Version: () => version };
    },
    CreateEditor: () => ({
      KeyPressed: signal("comment-key"),
      Changed: signal("comment-changed"),
      FocusChanged: signal("comment-focus"),
      Focused: () => is.focus,
      Text: () => editor.text,
      Focus: () => hooks.onFocus?.(),
      SetText: (text: string) => void (editor.text = text),
    }),
    FocusChanged: signal("window-active"),
    Disposing: signal("disposing"),
    AddSlot: ({ at, render }: { at: string; render: (typeof slots)[string] }) => {
      slots[at] = render;
    },
    AddPopover: ({ id, render }: { id: string; render: (typeof popovers)[string] }) => {
      popovers[id] = render;
    },
    AddCommand: (spec: (typeof commands)[number]) => void commands.push(spec),
  });
  const memo = new Map<string, { version: string; node: Node | null }>();
  const view = {
    /** As the app does: it builds again only for another version. */
    Memo: (key: string, version: string, build: () => Node | null) => {
      if (memo.get(key)?.version !== version) {
        drawn += 1;
        memo.set(key, { version, node: build() });
      }
      return memo.get(key)!.node;
    },
    Handler: (fn: unknown) => fn,
  };
  const draw = (sessionId?: string): Node | null => slots["composer.before"](view, { sessionId });
  let count = 0;
  return {
    draw,
    services,
    fire,
    did,
    is,
    server,
    editor,
    commands,
    popover: (data: unknown) => popovers.quote(view, { data }),
    field,
    set onFocus(fn: () => void) {
      hooks.onFocus = fn;
    },
    /** How often the panel was built. */
    drawn: () => drawn,
    /** How many timers wait. */
    waits: () => timers.length,
    /** One frame of a sixtieth of a second, with `stepped`; false: the part waits for none. */
    async frame(sessionId = "ses_a"): Promise<boolean> {
      const waiting = frames;
      frames = [];
      for (const next of waiting) next(1 / 60);
      for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
      draw(sessionId);
      return waiting.length > 0;
    },
    /** The clock goes on, and the session on the screen is drawn after each step. */
    pass(seconds: number, sessionId = "ses_a") {
      const end = time + seconds;
      for (;;) {
        draw(sessionId);
        const next = timers.toSorted((a, b) => a.at - b.at)[0];
        if (!next || next.at > end) break;
        time = next.at;
        task.cancel(next);
        next.fn();
      }
      time = end;
    },
    /** The event of a message with `metadata`, as the 2.6.7 server sends it. */
    message(sessionID: string, metadata: unknown, inboxID = `msg_${++count}`) {
      const item = { type: "synthetic", delivery: "steer", payload: { text: "t", metadata } };
      void fire("session.inbox.enqueued", {
        type: "session.inbox.enqueued",
        data: { inboxID, sessionID, item },
      });
    },
    size: (size: { width?: number; height?: number }) => slots["window.overlay"](view, size),
  };
};
const all = (node: Node | null): Node[] => (node ? [node, ...node.children.flatMap(all)] : []);
/** What goes: the text that was there before, a row that is over, and the quiet name under a button of the same name. */
const goes = ({ props }: Node): boolean =>
  ["was", "last", "name", "rests"].includes(props.key) ||
  (props.key?.startsWith("item-") && props.role === "none");
const readable = (node: Node | null): Node[] =>
  node && !goes(node) ? [node, ...node.children.flatMap(readable)] : [];
/** What the person can read: not the unseen words that keep a column free, nor the spaces that fill a last line. */
const texts = (node: Node | null): string[] =>
  !node || (node.props.opacity === 0 && !node.props.offset) || goes(node)
    ? []
    : [node.text?.trimEnd() ?? (node.props.text || []), ...node.children.map(texts)].flat();
const press = (node: Node | null, label: string): void =>
  all(node)
    .find(({ props }) => (props.text || props.label) === label && props.onPress)!
    .props.onPress();
const dataOf = (more: State = {}, requests?: PersonRequest[]) =>
  panelData(root, { state: { ...FULL, ...more } as CatchUp, locale: "en", requests })!;
/** What is struck through. */
const struckIn = (host: Host): string[] =>
  all(host.draw("ses_a")).flatMap(({ parts = [] }) =>
    parts.flatMap(({ text, strike }) => (strike ? text : [])),
  );
const keyed = (node: Node | null, key: string): Node =>
  all(node).find(({ props }) => props.key === key)!;
const NONE = {
  needsYou: [],
  running: [],
  trouble: [],
  next: null,
  decided: [],
  noted: [],
  done: { ...FULL.done, merged: [], released: [] },
};
type Host = ReturnType<typeof app>;
const big = (data: unknown = dataOf(), saved: Saved = {}): Host => {
  const host = app(saved);
  host.message("ses_a", data);
  host.draw("ses_a");
  return host;
};
/** As `big`, with a theme whose strong, quiet and faint text differ. */
const themed = (data: unknown): Host => {
  const colors: Record<string, string> = {
    "text-chrome": "#161616ff",
    "text-muted": "#5c5c5cff",
    "text-faint": "#808080ff",
  };
  const host = app();
  host.services.Theme = {
    Current: () => ({ id: "plain" }),
    IsDark: () => false,
    Resolve: (name: string) => colors[name] ?? "#ffffffff",
  };
  host.message("ses_a", data);
  host.draw("ses_a");
  return host;
};
const small = (data: unknown = dataOf()): Host => big(data, { small: true });
const shown = (host: Host): string => texts(host.draw("ses_a")).join(" | ");
const go = (host: Host, key: string): void => keyed(host.draw("ses_a"), key).props.onPress();
/** The next frames: what the part animates itself is over then. */
const settle = async (host?: Host): Promise<void> => {
  // What changed is seen once it is drawn, and moves from there.
  host?.draw("ses_a");
  for (let turn = 0; turn < 300; turn += 1) await Promise.resolve();
};
let changes = 0;
/** What the server part tells: something changed in `ses_a`, or its turn is over. */
const change = (host: Host, ended: string[] = ["ses_a"], at = ++changes): Promise<unknown> =>
  host.fire("rpc.workit.changed", { data: { at, sessionIDs: ["ses_a"], ended } });
const turn = async (host: Host, answer: unknown): Promise<void> => {
  host.server.answer = answer;
  await change(host);
};

test("Given a message with a catch-up, Then its session shows the tab that matters, right above the tabs, and no other session does; the same event again changes nothing", () => {
  const host = app();
  expect(host.draw("ses_a")).toBeNull();
  host.message("ses_a", dataOf(), "msg_x");
  expect(host.draw("ses_b")).toBeNull();
  expect(host.draw()).toBeNull();
  const text = shown(host);
  expect(text).toStartWith(
    "Release 2.4.0? | Recommended: yes, today | Agree | Reply | Change the lab password",
  );
  expect(text).toEndWith("Needs you | 2 | Now | 4 | What’s new | 5 | Back after 1 h 40 min");
  host.message("ses_a", dataOf({ needsYou: [] }), "msg_x");
  expect(shown(host)).toBe(text);
  // The next absence, in which nothing needs the person.
  host.message("ses_a", dataOf({ needsYou: [] }), "msg_y");
  expect(shown(host)).toStartWith("installer: tests | 40 min");
});

test("Given a tab, When it is pressed, Then its content comes; one with nothing says so", () => {
  const host = big(dataOf({ needsYou: [] }));
  go(host, "tab-news");
  expect(shown(host)).toStartWith("2.3.0 is released | 2.3.0 | A table");
  go(host, "tab-needs");
  expect(shown(host)).toStartWith("Nothing needs you | Needs you | Now");
});

test("Given a tab of a kind that comes later, Then this part draws it from the data alone, with so many at first as they say", () => {
  const host = big(dataOf({}, REQUESTS));
  go(host, "tab-requests");
  expect(shown(host)).toStartWith("A quote with a comment | In review | A table | Not started");
  expect(shown(host)).not.toContain("A list");
  expect(struckIn(host)).toEqual(["A small form", "Colors"]);
  press(host.draw("ses_a"), "Show 1 more");
  expect(shown(host)).toContain("A list");
});

test("Given the big panel, When its button is pressed or Escape in it, Then the bar with the tabs stays, small, also after a restart; there is no close", async () => {
  for (const by of ["button", "Escape"]) {
    const saved = {};
    const host = big(dataOf(), saved);
    expect(all(host.draw("ses_a")).some(({ props }) => /close/iu.test(props.label ?? ""))).toBe(
      false,
    );
    const panel = keyed(host.draw("ses_a"), "panel").props;
    expect(panel).toMatchObject({ role: "region", keys: ["Escape"] });
    if (by === "button") go(host, "size");
    else panel.onKey();
    await settle();
    // The person goes on typing.
    expect(host.did).toEqual([["focus the message box"]]);
    expect(shown(host)).toBe("Needs you | 2 | Now | 4 | What’s new | 5 | Release 2.4.0?");
    // There Escape does nothing.
    expect(keyed(host.draw("ses_a"), "panel").props.keys).toBeUndefined();
    const later = big(dataOf(), saved);
    expect(shown(later)).toBe(shown(host));
    go(later, "size");
    expect(shown(later)).toStartWith("Release 2.4.0? | Recommended: yes, today");
    expect(saved).toEqual({ small: false });
  }
});

test("Given the small bar, When news come or the person sends a message, Then it stays small, and the big one stays big", async () => {
  for (const [host, isSmall] of [
    [small(), true],
    [big(), false],
  ] as const) {
    host.message("ses_a", dataOf({ next: null }));
    void host.fire("submitted", { sessionId: "ses_a" });
    await turn(host, dataOf());
    expect(shown(host).includes("Agree")).toBe(!isSmall);
    expect(shown(host)).toContain("What’s new");
  }
});

test("Given no items at all, Then there is no bar, unless the person asks for it", async () => {
  const host = small(dataOf(NONE));
  expect(host.draw("ses_a")).toBeNull();
  host.server.answer = dataOf(NONE);
  await host.commands[0].run();
  await settle();
  expect(shown(host)).toStartWith("Nothing needs you | Needs you | Now | What’s new");
  // What was left of an open one is over: the bar goes.
  const other = big();
  await turn(other, dataOf(NONE));
  expect(other.draw("ses_a")).toBeNull();
});

test("Given no data, damaged data or a version the part does not know, Then it shows nothing and does not throw", () => {
  const good = dataOf().workitCatchUp;
  const [tab] = good.tabs;
  const first = tab.items[0];
  const withItem = (more: object) => ({
    ...good,
    tabs: [{ ...tab, items: [{ ...first, ...more }] }],
  });
  // A later field is no new version.
  expect(big({ workitCatchUp: { ...good, later: 1 } }).draw("ses_a")).not.toBeNull();
  const bad = [
    null,
    "text",
    { ...good, version: 1 },
    { ...good, title: 7 },
    { ...good, words: undefined },
    { ...good, words: { ...good.words, reply: 1 } },
    { ...good, tabs: { name: "Now" } },
    { ...good, tabs: [] },
    { ...good, tabs: [null] },
    { ...good, tabs: [{ ...tab, items: undefined }] },
    { ...good, tabs: [{ ...tab, roll: [{}] }] },
    withItem({ text: { html: "<b>" } }),
    withItem({ note: 1 }),
    withItem({ acts: [{ label: "Agree" }] }),
  ];
  for (const data of bad) {
    const host = big({ workitCatchUp: data });
    expect(host.draw("ses_a"), JSON.stringify(data)).toBeNull();
  }
  const host = app();
  for (const event of [{}, { data: null }, { data: { sessionID: "ses_a", item: null } }])
    void host.fire("session.inbox.enqueued", event);
  expect(host.draw("ses_a")).toBeNull();
  // A sign it does not know, a link without an address: the words still show.
  const odd = big({ workitCatchUp: withItem({ sign: "later", link: { label: "#1" } }) });
  expect(shown(odd)).toContain("Release 2.4.0?");
  // With the ring of what is open, not with a gap.
  const ring = (of: Host) => all(of.draw("ses_a")).find(({ kind }) => kind === "canvas");
  expect(ring(odd)).toEqual(ring(big({ workitCatchUp: withItem({}) })));
});

test("Given a prompt that carries the data, Then nothing shows: only a synthetic message brings a panel", () => {
  const host = app();
  for (const type of ["user", undefined]) {
    const item = { type, payload: { text: "t", metadata: dataOf() } };
    void host.fire("session.inbox.enqueued", { data: { inboxID: "m", sessionID: "ses_a", item } });
    expect(host.draw("ses_a")).toBeNull();
  }
});

test("Given a link, When it is pressed, Then the browser opens it; one that is not of the repository's forge is not there", () => {
  const data = dataOf();
  const linked = (link: unknown, hosts: unknown = ["https://github.com/"]) => {
    const { workitCatchUp: good } = data;
    const [tab] = good.tabs;
    const host = big({
      workitCatchUp: { ...good, hosts, tabs: [{ ...tab, items: [{ ...tab.items[0], link }] }] },
    });
    return { host, node: keyed(host.draw("ses_a"), "link") };
  };
  const { host, node } = linked({ label: "#5", url: `${HOME}/pull/5`, help: "Merged" });
  expect(node.props).toMatchObject({ role: "link", help: "Merged" });
  node.props.onPress();
  expect(host.did).toEqual([["browser", `${HOME}/pull/5`]]);
  for (const [url, hosts] of [
    ["https://evil.example/pull/5"],
    ["https://github.com.evil.example/pull/5"],
    ["file:///etc/passwd"],
    ["javascript:alert(1)"],
    [`${HOME}/pull/5 x`],
    ["https://github.com/\\evil.example"],
    ["file:///etc/passwd", ["file:///"]],
    ["https://evil.example/x", ["https:"]],
    [`${HOME}/pull/5`, null],
    [`${HOME}/pull/5`, "https://github.com/"],
  ] as [string, unknown?][])
    expect(linked({ label: "#5", url }, hosts).node, url).toBeUndefined();
});

test("Given the part's files, Then no color in them is fixed: all are names of the app's theme, and what is drawn has one", () => {
  const code = readFileSync(path.join(PART, "init.js"), "utf8");
  expect(code.match(/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch)\(/giu)).toBeNull();
  // The one color made here is the theme's own, cut to clear for a fade.
  // Another is between two of the theme's, on the way from the one to the other.
  expect(code.match(/ui\.hex\(.{0,12}/gu)).toEqual(["ui.hex(`#${mixed.ma", "ui.hex(color), ui.h"]);
  for (const icon of readdirSync(path.join(PART, "icons")))
    expect(readFileSync(path.join(PART, "icons", icon), "utf8")).not.toMatch(
      /(?:fill|stroke)="(?!currentColor|none)/u,
    );
  const NAMES =
    /^(?:bg-base|surface-(?:1|2|hover|press)|text-(?:chrome|muted|faint|interactive)|icon-(?:base|weak|weaker)|border-weak|status-(?:warning|danger))$/u;
  const host = big(dataOf({}, REQUESTS));
  for (const tab of ["needs", "requests", "now", "news"]) {
    go(host, `tab-${tab}`);
    for (const { kind, props } of all(host.draw("ses_a"))) {
      const shapes = (props.shapes ?? []) as { fill?: string; stroke?: string }[];
      const { fill, border, hover, press: down, color, hoverGroupColor } = props;
      const used = [fill, border, hover, down, color, hoverGroupColor].concat(
        shapes.flatMap((shape) => [shape.fill, shape.stroke]),
      );
      for (const name of used) if (name !== undefined) expect(name).toMatch(NAMES);
      // Text without a color of its own would take another one.
      if (["text", "rich", "icon"].includes(kind)) expect(color).toBeDefined();
    }
  }
});

test("Given an open panel, When the app's theme or its light and dark change, Then it is drawn again; without a theme service it still shows", () => {
  const host = app();
  let theme = { id: "oc-2", dark: false };
  host.services.Theme = { Current: () => ({ id: theme.id }), IsDark: () => theme.dark };
  host.message("ses_a", dataOf());
  const first = host.draw("ses_a");
  expect(host.draw("ses_a")).toBe(first);
  theme = { id: "catppuccin", dark: false };
  const second = host.draw("ses_a");
  expect(second).not.toBe(first);
  theme = { id: "catppuccin", dark: true };
  expect(keyed(host.draw("ses_a"), "panel").props.fill).not.toBe(keyed(second, "panel").props.fill);
  const broken = () => {
    throw new Error("not in this app");
  };
  for (const service of [undefined, {}, { Current: broken, IsDark: broken }]) {
    host.services.Theme = service;
    expect(host.draw("ses_a")).not.toBeNull();
  }
});

test("Given windows of any size, Then the content takes at most 344 points and the panel 40% of the height, it scrolls, and a narrow one has only the tabs in its bar", () => {
  const host = big();
  for (const [height, most] of [
    [500, 160],
    [1200, 344],
  ]) {
    host.size({ height });
    expect(keyed(host.draw("ses_a"), "scroll").props).toMatchObject({
      maxH: most,
      scrollY: true,
      focusable: true,
    });
  }
  host.size({ width: 420 });
  expect(shown(host)).toEndWith("Needs you | 2 | Now | 4 | What’s new | 5");
  go(host, "size");
  expect(shown(host)).toBe("Needs you | 2 | Now | 4 | What’s new | 5");
  expect(host.waits()).toBe(0);
  // Wider again, the texts are back.
  host.size({ width: 900 });
  expect(shown(host)).toEndWith("5 | Release 2.4.0?");
});

test("Given markup, a link or a placeholder in an item, Then it is drawn as the text it is", () => {
  const text = "[run](command:x) <b>{1}</b> https://example.com";
  const data = structuredClone(dataOf());
  data.workitCatchUp.tabs[0].items[0].text = text;
  const nodes = all(big(data).draw("ses_a"));
  expect(nodes.find((node) => node.text?.trimEnd() === text)!.kind).toBe("text");
  expect(nodes.some(({ props }) => "onLink" in props)).toBe(false);
});

test("Given a question with a recommendation, When the person agrees, Then both stand in the message as a quote, nothing is sent, and it stays open, struck through, until the message is", async () => {
  const host = big();
  press(host.draw("ses_a"), "Agree");
  await settle();
  expect(host.did.splice(0)).toEqual([
    [
      "note",
      {
        title: "Agreed · Workit",
        text: "Release 2.4.0?\nAgreed with the recommendation: yes, today [a1b2c3]",
      },
    ],
    ["focus the message box"],
  ]);
  const struck = () => struckIn(host);
  await settle(host);
  expect(struck()).toEqual(["Release 2.4.0?"]);
  // It counts no more, and the small bar leaves it out.
  expect(shown(host)).toContain("Needs you | 1 |");
  go(host, "size");
  await settle();
  expect(rolls(host)[1]).toBe("Change the lab password");
  go(host, "size");
  await settle();
  host.did.splice(0);
  // Taken back, its card leaves the message.
  press(host.draw("ses_a"), "Take back");
  expect(host.did.splice(0)).toEqual([["take out", "card-1"]]);
  await settle(host);
  expect(struck()).toEqual([]);
  expect(shown(host)).toContain("Needs you | 2 |");
  press(host.draw("ses_a"), "Agree");
  void host.fire("submitted", { sessionId: "ses_b" });
  host.draw("ses_a");
  await settle();
  expect(struck()).toEqual(["Release 2.4.0?"]);
  void host.fire("submitted", { sessionId: "ses_a" });
  expect(shown(host)).toStartWith("Change the lab password");
  expect(shown(host)).toContain("Needs you | 1 |");
  // The server part knows better: what is still open when the turn that read it is over comes back.
  await turn(host, dataOf());
  expect(shown(host)).toStartWith("Release 2.4.0? | Recommended: yes, today | Change");
  void enqueue(host, ["Release 2.4.0?\nAgreed with the recommendation: yes, today [a1b2c3]"]);
  void inbox(host, "delivered");
  await turn(host, dataOf());
  expect(shown(host)).toStartWith("Release 2.4.0? | Recommended: yes, today | Agree");
});

/** The pointer comes to the panel: then the part looks what became of its cards. */
const point = (host: Host): void => {
  for (const entered of [true, false])
    keyed(host.draw("ses_a"), "panel").props.onHover({ entered });
};
/** Another page and back: the app gives its cards new ids and tells nobody. */
const leave = async (host: Host): Promise<void> => {
  await host.fire("route", { kind: "home" });
  host.is.cards = host.is.cards.map((id) => `new-${id}`);
  await host.fire("route", { kind: "session", sessionId: "ses_a" });
  host.pass(3);
  await settle();
};

test("Given an agreed question, When the person takes its card out of the message by hand, Then it is open again once the pointer comes to the panel or the message box is empty, and no timer waits for it", async () => {
  for (const by of ["pointer", "empty"]) {
    const host = big();
    press(host.draw("ses_a"), "Agree");
    await settle();
    host.pass(10);
    expect(host.waits()).toBe(0);
    point(host);
    expect(shown(host)).toContain("Needs you | 1 |");
    host.is.cards = [];
    if (by === "pointer") point(host);
    else {
      host.is.filled = false;
      host.pass(1);
    }
    expect(shown(host), by).toStartWith("Release 2.4.0? | Recommended: yes, today | Agree");
    expect(shown(host), by).toContain("Needs you | 2 |");
  }
});

test("Given an agreed question, When the person goes to another page and back or starts the app again, Then it stays agreed until the message is sent, and its answer is never there twice", async () => {
  const saved = {};
  const host = big(dataOf(), saved);
  const before = structuredClone(host.did);
  press(host.draw("ses_a"), "Agree");
  await settle();
  const notes = (of: Host) => of.did.filter(([name]) => name === "note").length;
  await leave(host);
  point(host);
  host.pass(20);
  expect(before).toEqual([]);
  const again = big(dataOf(), saved);
  again.is.filled = true;
  again.pass(1);
  for (const each of [host, again]) {
    // Only the person can take that card out now, and the row says so.
    expect(shown(each)).toStartWith(
      "Release 2.4.0? | Should be in your message. To take it back, remove its card there | Change",
    );
    expect(shown(each)).toContain("Needs you | 1 |");
  }
  expect([notes(host), notes(again)]).toEqual([1, 0]);
  void again.fire("submitted", { sessionId: "ses_a" });
  expect(shown(again)).toStartWith("Change the lab password");
  expect(saved).toMatchObject({ given: { ses_a: { form: 1, value: {} } } });
});

test("Given a message box that is empty only while a session comes, Then an agreed question keeps its mark", async () => {
  const host = big();
  press(host.draw("ses_a"), "Agree");
  await settle();
  host.is.filled = false;
  host.draw("ses_a");
  await host.fire("route", { kind: "home" });
  await host.fire("route", { kind: "session", sessionId: "ses_a" });
  host.draw("ses_a");
  host.is.filled = true;
  host.pass(3);
  expect(shown(host)).toContain("Needs you | 1 |");
});

/** Two windows of one app on one session; only the first has the card. */
const twoWindows = async (saved: Saved = {}) => {
  const memory: Saved = {};
  const [one, two] = [app(saved, memory), app(saved, memory)];
  one.message("ses_a", dataOf());
  for (const host of [one, two]) host.pass(1);
  press(one.draw("ses_a"), "Agree");
  await settle();
  for (const host of [two, one]) host.pass(2);
  return { one, two, memory };
};
const sendIn = (host: Host): void => {
  host.is.filled = false;
  host.is.cards = [];
  void host.fire("submitted", { sessionId: "ses_a" });
  host.pass(2);
};

test("Given two windows on one session, When only one has the card, Then the other says where it is, and neither its empty box nor its own message ends the mark; sent or closed, the one with the card does", async () => {
  for (const by of ["sent", "closed"]) {
    const { one, two } = await twoWindows();
    expect(shown(two)).toStartWith("Release 2.4.0? | In your message in another window | Change");
    two.is.filled = true;
    two.pass(1);
    sendIn(two);
    point(two);
    for (const host of [one, two]) expect(shown(host), by).toContain("Needs you | 1 |");
    expect(shown(one)).toContain("Take back");
    if (by === "sent") {
      sendIn(one);
      expect(shown(two)).toStartWith("Change the lab password");
    } else {
      await one.fire("disposing", "window-close");
      expect(shown(two)).toStartWith("Release 2.4.0? | Recommended: yes, today | Agree");
      expect(shown(two)).toContain("Needs you | 2 |");
    }
  }
});

test("Given two windows, When the one without the card closes, Then the mark stays", async () => {
  const { one, two } = await twoWindows();
  await two.fire("disposing", "window-close");
  one.pass(2);
  expect(shown(one)).toContain("Take back");
});

test("Given an app with two windows that starts again, Then the mark goes with the window whose box has something, in either order, and ends with its message", async () => {
  for (const cardFirst of [true, false]) {
    const saved = {};
    const before = await twoWindows(saved);
    for (const host of [before.one, before.two]) await host.fire("disposing", "quit");
    const memory: Saved = {};
    const [card, other] = [app(saved, memory), app(saved, memory)];
    card.is.filled = true;
    card.message("ses_a", dataOf());
    for (const host of cardFirst ? [card, other] : [other, card]) {
      host.draw("ses_a");
      host.pass(2);
    }
    sendIn(other);
    for (const host of [card, other]) expect(shown(host)).toContain("Needs you | 1 |");
    expect(shown(card)).toContain("remove its card there");
    sendIn(card);
    expect(shown(other)).toStartWith("Change the lab password");
  }
});

test("Given a mark of a window that is gone, Then it ends when the only window has an empty box, or after a day", async () => {
  const saved = {};
  const before = await twoWindows(saved);
  for (const host of [before.one, before.two]) await host.fire("disposing", "quit");
  const old = structuredClone(saved);
  const only = big(dataOf(), saved);
  only.pass(2);
  expect(shown(only)).toContain("Needs you | 2 |");
  const memory: Saved = {};
  const [one] = [app(old, memory), app(old, memory)];
  one.message("ses_a", dataOf());
  one.draw("ses_a");
  one.pass(2);
  expect(shown(one)).toContain("Needs you | 1 |");
  const later = app(old, memory);
  later.pass(25 * 60 * 60, "ses_b");
  later.message("ses_a", dataOf());
  later.draw("ses_a");
  later.pass(2);
  expect(shown(later)).toContain("Needs you | 2 |");
});

test("Given questions that came while the person was on another page, When they come back to the same session, Then they are there at once", async () => {
  const host = big(dataOf({ needsYou: [] }));
  host.server.answer = dataOf();
  host.pass(5);
  await host.fire("route", { kind: "home" });
  await host.fire("route", { kind: "session", sessionId: "ses_a" });
  await settle();
  expect(shown(host)).toContain("Needs you | 2 |");
});

test("Given a question that is answered elsewhere while its card waits, Then its row says so and keeps Take back until the card is sent or gone", async () => {
  const answered = async () => {
    const host = big();
    press(host.draw("ses_a"), "Agree");
    await turn(host, dataOf({ needsYou: FULL.needsYou.slice(1) }));
    await settle();
    expect(shown(host)).toStartWith(
      "Release 2.4.0? | Already answered elsewhere | Take back | Change",
    );
    expect(shown(host)).toContain("Needs you | 1 |");
    return host;
  };
  const ends: Record<string, (host: Host) => void> = {
    "taken back": (host) => press(host.draw("ses_a"), "Take back"),
    sent: (host) => void host.fire("submitted", { sessionId: "ses_a" }),
    "taken out": (host) => {
      host.is.cards = [];
      point(host);
    },
  };
  for (const [name, end] of Object.entries(ends)) {
    const host = await answered();
    end(host);
    expect(shown(host), name).toStartWith("Change the lab password");
    expect(shown(host), name).toContain("Needs you | 1 |");
  }
});

test("Given a session that had nothing when it was opened, When something comes, Then it gets its bar at the end of its turn or when it is opened again", async () => {
  for (const by of ["turn", "opened"]) {
    const host = app({ small: true });
    host.server.answer = dataOf(NONE);
    host.draw("ses_a");
    await settle();
    await turn(host, dataOf(NONE));
    expect(host.draw("ses_a")).toBeNull();
    if (by === "turn") await turn(host, dataOf());
    else {
      host.server.answer = dataOf();
      host.draw("ses_b");
      host.draw("ses_a");
      await settle();
    }
    expect(shown(host), by).toContain("Needs you | 2 |");
  }
  // A turn of a session that is not on the screen asks nothing.
  const other = app();
  other.server.answer = dataOf(NONE);
  other.draw("ses_b");
  await settle();
  const before = other.server.asked.length;
  await turn(other, dataOf());
  expect(other.server.asked).toHaveLength(before);
});

test("Given a list of requests with buttons, a line under the words, no link or nothing at all, Then this part draws it, and its count stays the data's own", async () => {
  const requests: PersonRequest[] = [
    {
      id: "q1",
      words: "A table",
      state: "review",
      note: "waits for your word",
      acts: [{ label: "Agree", say: "Agreed with the plan", card: "Agreed", main: true }],
    },
    {
      id: "q2",
      words: "A list",
      state: "planned",
      acts: [{ label: "Drop it", say: "Drop this." }],
    },
    ...["One", "Two", "Three", "Four"].map((words, at): PersonRequest => ({
      id: `d${at}`,
      words,
      state: "main",
    })),
  ];
  const host = big(dataOf({}, requests));
  go(host, "tab-requests");
  expect(shown(host)).toStartWith(
    "A table | waits for your word | In review | Agree | Reply | A list | Planned | Drop it | One | Merged | Two | Merged | Show 2 more",
  );
  // What waits for the person is there without the pointer.
  const hidden = (label: string): boolean =>
    all(host.draw("ses_a")).some(
      (node) =>
        node.props.revealOnHover === true && all(node).some(({ props }) => props.text === label),
    );
  expect([hidden("Agree"), hidden("Drop it")]).toEqual([false, true]);
  press(host.draw("ses_a"), "Agree");
  await settle();
  expect(shown(host)).toContain("Your requests | 4/6 |");
  press(host.draw("ses_a"), "Drop it");
  expect((host.did.at(-2) as [string, { text: string }])[1].text).toBe("A list\nDrop this.");
  press(host.draw("ses_a"), "Show 2 more");
  expect(shown(host)).toContain("Four | Merged");
  void host.fire("submitted", { sessionId: "ses_a" });
  expect(shown(host)).toContain("Your requests | 4/6 |");
  const none = big(dataOf({}, []));
  go(none, "tab-requests");
  expect(shown(none)).toStartWith(
    "Nothing you asked for is open | Needs you | 2 | Your requests | Now",
  );
});

test("Given a word longer than the row, an address say, Then it has places to break at, and what goes to the message has none", () => {
  const address = `https://example.com/${"abcdefgh".repeat(20)}`;
  const host = big(
    dataOf({ needsYou: [{ item: "a", text: address, recommend: address, via: "list" }] }),
  );
  const [text, advice] = texts(host.draw("ses_a"));
  for (const part of [text, advice.replace("Recommended: ", "")]) {
    expect(part.replaceAll("\u200B", "")).toBe(address);
    expect(Math.max(...part.split("\u200B").map((piece) => piece.length))).toBeLessThanOrEqual(8);
  }
  // Marked with the pointer it would be copied with those places: a button copies it without.
  for (const { text: drawn, props } of all(host.draw("ses_a")))
    if (drawn?.includes("\u200B")) expect(props.selectable).toBe(false);
  // On the first line, before the other buttons.
  const buttons = all(keyed(host.draw("ses_a"), "item-a")).filter(({ props }) => props.onPress);
  expect(buttons.map(({ props }) => props.text || props.label)).toEqual(["Copy", "Agree", "Reply"]);
  press(host.draw("ses_a"), "Copy");
  expect(host.did).toEqual([["copy", `${address}\n${address}`]]);
  press(host.draw("ses_a"), "Agree");
  expect(JSON.stringify(host.did)).not.toContain("\u200B");
  expect(shown(big())).not.toContain("\u200B");
  const usual = all(big().draw("ses_a"));
  const words = usual.find(({ props }) => props.key === "text")!;
  expect(words.props).toMatchObject({ w: "full", selectable: true });
  expect(usual.some(({ props }) => props.label === "Copy")).toBe(false);
});

test("Given no message box that takes a card, When the person agrees, Then the question stays as it was", () => {
  const host = big();
  host.is.composer = false;
  press(host.draw("ses_a"), "Agree");
  expect(shown(host)).toContain("Release 2.4.0? | Recommended: yes, today | Agree");
  host.is.quotable = false;
  expect(shown(host)).not.toContain("Agree");
});

test("Given what the agent decided or noted, When a button of it is pressed, Then the message asks for that, with the command as it was written", () => {
  const host = big();
  go(host, "tab-news");
  const said = (label: string) => {
    press(host.draw("ses_a"), label);
    return (host.did.splice(0)[0] as [string, { text: string }])[1].text;
  };
  expect(said("Undo")).toBe("Kept the old name\nUndo this: `git revert --no-edit abc`");
  expect(said("Drop")).toBe("No work on a Friday\nDrop this note: `workit catch-up --done c1b2c3`");
  // It stays: nothing says yet that it is done.
  void host.fire("submitted", { sessionId: "ses_a" });
  expect(shown(host)).toContain("Kept the old name | Decided for you | Undo");
});

const ASK = "a1b2c3d4e5f6";
const QUOTE = "Release 2.4.0?\nI recommend: yes, today";
/** Opens the field of an item, writes `say` and presses Enter; what the app was told, but for the field itself. */
const reply = (host: Host, say: string, item = ASK): unknown[][] => {
  host.editor.text = "a draft that Escape left";
  go(host, `reply-${item}`);
  const [, spec] = host.did.at(-1) as [string, { data: unknown }];
  const box = host.popover(spec.data);
  host.did.splice(0);
  host.editor.text = say;
  keyed(box, "comment").props.onSubmit();
  return host.did.splice(0).filter(([name]) => name !== "close");
};
const card = (text: string) => ["note", { title: "Your reply · Workit", text }];
const FOCUS = ["focus the message box"];
/** The sign of an item: which of the app's own it is, by its color and what fills its ring. */
const signIn = (host: Host, item = ASK): string => {
  const [{ stroke }, ...fills] = readable(keyed(host.draw("ses_a"), `item-${item}`)).find(
    ({ kind }) => kind === "canvas",
  )!.props.shapes as { stroke?: string }[];
  return `${stroke} ${fills.length}`;
};
const OPEN = "icon-weaker 0";
const HALF = "status-warning 1";
const FULL_SIGN = "icon-weak 1";

test("Given any item, When the person replies, Then its quote opens with an empty comment, and goes to the message with it or alone", () => {
  const host = big();
  go(host, `reply-${ASK}`);
  const [name, spec] = host.did.at(-1) as [string, { anchorKey: string }];
  expect([name, spec.anchorKey]).toEqual(["open", `item-${ASK}`]);
  expect(host.editor.text).toBe("");
  // One Escape closes the box: the field hands it over instead of taking it.
  void host.fire("comment-key", "Escape");
  expect(host.did.at(-1)).toEqual(["close"]);
  expect(reply(host, "  ")).toEqual([card(QUOTE), FOCUS]);
  expect(shown(host)).toStartWith("Release 2.4.0? | In your message | Edit | Take back");
  const other = big();
  expect(reply(other, "not before Monday")).toEqual([
    card(`${QUOTE}\n\nMy reply: not before Monday`),
    FOCUS,
  ]);
  go(host, "tab-now");
  expect(keyed(host.draw("ses_a"), "reply-r1").props.label).toBe("Reply");
});

test("Given a question, When the person opens its field, Then its row stays lit, its word stays underlined and its sign is half full until the field closes", async () => {
  const host = big();
  expect(signIn(host)).toBe(OPEN);
  const row = () => keyed(host.draw("ses_a"), `item-${ASK}`);
  const before = all(host.draw("ses_a")).filter(({ props }) => props.fill === "surface-press");
  expect([row().props.fill, before]).toEqual([undefined, []]);
  go(host, `reply-${ASK}`);
  host.draw("ses_a");
  await settle();
  expect([row().props.fill, signIn(host)]).toEqual(["surface-hover", HALF]);
  // The word stays as it is under the pointer, without a ground.
  const held = keyed(row(), `reply-${ASK}`);
  expect([held.props.fill, keyed(held, "underline").props.revealOnHover]).toEqual([
    undefined,
    undefined,
  ]);
  expect(shown(host)).toContain("Needs you | 2 |");
  // Escape or a press beside it: the app tells nothing, it is only closed.
  host.field.open = false;
  host.draw("ses_a");
  await settle();
  expect([row().props.fill, signIn(host)]).toEqual([undefined, OPEN]);
});

test("Given a reply in the message, Then the row has the person's words and no Agree, can be changed and taken back, and there is never a second card", async () => {
  const host = big();
  reply(host, "first");
  await settle();
  expect(shown(host)).toStartWith("Release 2.4.0? | Your reply: first | Edit | Take back | Change");
  expect(signIn(host)).toBe(HALF);
  expect(all(host.draw("ses_a")).some(({ props }) => props.strike)).toBe(false);
  // It is the person's no more: neither counted nor in the rolling texts.
  expect(shown(host)).toContain("Needs you | 1 |");
  go(host, "size");
  await settle();
  expect(rolls(host)[1]).toBe("Change the lab password");
  go(host, "size");
  await settle();
  host.did.splice(0);
  go(host, `reply-${ASK}`);
  // The field has the words of the first.
  expect(host.editor.text).toBe("first");
  expect(reply(host, "second\nline")).toEqual([
    card(`${QUOTE}\n\nMy reply: second\nline`),
    ["take out", "card-1"],
    FOCUS,
  ]);
  expect(host.is.cards).toEqual(["card-2"]);
  expect(shown(host)).toContain("Your reply: second line");
  press(host.draw("ses_a"), "Take back");
  await settle();
  expect(host.is.cards).toEqual([]);
  expect(shown(host)).toStartWith("Release 2.4.0? | Recommended: yes, today | Agree | Reply");
  expect(signIn(host)).toBe(OPEN);
  press(host.draw("ses_a"), "Agree");
  await settle(host);
  expect([signIn(host), host.is.cards]).toEqual([FULL_SIGN, ["card-3"]]);
});

const inbox = (host: Host, what: string, inboxID = "m1", more = {}): unknown =>
  host.fire(`session.inbox.${what}`, {
    type: `session.inbox.${what}`,
    data: { sessionID: "ses_a", inboxID, ...more },
  });
/** The app puts a message into the session's inbox, with the texts of its cards. */
const enqueue = (host: Host, comments = [`${QUOTE}\n\nMy reply: not yet`], id = "m1"): unknown =>
  inbox(host, "enqueued", id, {
    item: {
      type: "user",
      payload: {
        text: "t and the cards",
        metadata: { displayText: "t", comments: comments.map((comment) => ({ comment })) },
      },
    },
  });

test("Given a reply that was sent, Then its row waits without buttons until the turn that read it is over: gone when it was settled, else open again with its newest words", async () => {
  const sent = async () => {
    const host = big();
    reply(host, "not yet");
    sendIn(host);
    void enqueue(host);
    expect(shown(host)).toStartWith("Release 2.4.0? | Your reply: not yet | Change");
    expect(shown(host)).toContain("Needs you | 1 |");
    return host;
  };
  const waits = "Release 2.4.0? | Your reply: not yet | Change";
  const queued = await sent();
  // Another turn ends before the agent had it.
  await turn(queued, dataOf());
  expect(shown(queued)).toStartWith(waits);
  void inbox(queued, "delivered", "of something else");
  await turn(queued, dataOf());
  expect(shown(queued)).toStartWith(waits);
  void inbox(queued, "delivered");
  // A helper's run or another open item is not the end of the turn.
  queued.server.answer = dataOf();
  await change(queued, []);
  expect(shown(queued)).toStartWith(waits);
  const [ask, ...others] = FULL.needsYou;
  await turn(queued, dataOf({ needsYou: [{ ...ask, text: "Release 2.4.1?" }, ...others] }));
  expect(shown(queued)).toStartWith("Release 2.4.1? | Recommended: yes, today | Agree | Reply");
  expect(shown(queued)).toContain("Needs you | 2 |");

  const settled = await sent();
  void inbox(settled, "delivered");
  await turn(settled, dataOf({ needsYou: others }));
  expect(shown(settled)).toStartWith("Change the lab password");
  expect(shown(settled)).toContain("Needs you | 1 |");

  // Taken out of the queue, or undone, it was never said.
  for (const undo of [
    (host: Host) => inbox(host, "cancelled"),
    (host: Host) =>
      host.fire("session.revert.staged", {
        data: { sessionID: "ses_a", revert: { messageID: "m1" } },
      }),
  ]) {
    const host = await sent();
    host.server.answer = dataOf();
    void undo(host);
    await settle();
    expect(shown(host)).toStartWith("Release 2.4.0? | Recommended: yes, today | Agree | Reply");
  }
});

test("Given a reply in the message, When the person goes to another page, starts the app again or has a second window, Then its mark lasts as that of Agree does", async () => {
  const saved = {};
  const host = big(dataOf(), saved);
  reply(host, "not yet");
  await leave(host);
  point(host);
  const again = big(dataOf(), saved);
  again.is.filled = true;
  again.pass(1);
  for (const each of [host, again]) {
    expect(shown(each)).toStartWith(
      "Release 2.4.0? | Your reply: not yet | Should be in your message. To take it back, remove its card there | Change",
    );
    expect(shown(each)).toContain("Needs you | 1 |");
  }
  sendIn(again);
  void enqueue(again);
  void inbox(again, "delivered");
  // Sent, an empty box or a day says nothing any more; the agent's answer does.
  again.pass(5);
  expect(shown(again)).toStartWith("Release 2.4.0? | Your reply: not yet | Change");
  // The turn that read it ended while no window was there.
  rests(saved);
  const later = app(saved);
  later.message("ses_a", dataOf());
  later.draw("ses_a");
  await settle();
  expect(shown(later)).toStartWith("Release 2.4.0? | Recommended: yes, today | Agree");
  expect(JSON.stringify(saved)).not.toContain("not yet");

  const memory: Saved = {};
  const both: Saved = {};
  const [one, two] = [app(both, memory), app(both, memory)];
  one.message("ses_a", dataOf());
  for (const each of [one, two]) each.pass(1);
  reply(one, "here");
  two.pass(2);
  expect(shown(two)).toStartWith(
    "Release 2.4.0? | Your reply: here | In your message in another window | Change",
  );
  sendIn(one);
  expect(shown(two)).toStartWith("Release 2.4.0? | Your reply: here | Change");
});

test("Given every tab in every state and language, Then each row has a sign, and what is only said has no button and is not counted", () => {
  const one = FULL.needsYou[0];
  const hidden = [
    { ...one, item: "x", answered: true },
    { ...one, item: "y" },
  ];
  const elsewhere = [{ session: "s", text: "Which port?", count: 2 }];
  const many = Array.from({ length: 40 }, (_, at) => ({ ...one, item: `i${at}`, text: `n ${at}` }));
  const old = Array.from({ length: 40 }, (_, at) => merged(100 + at, `feat: number ${at}`, false));
  const states: State[] = [
    {},
    NONE,
    { ...NONE, expired: hidden, elsewhere },
    { ...NONE, done: { ...FULL.done, merged: old, released: [] } },
    { expired: hidden, elsewhere, done: { ...FULL.done, merged: old } },
    { needsYou: many, noted: many.map((each) => ({ ...each, kind: "wish", isNew: true })) },
  ];
  for (const locale of ["en", "es", "pt"])
    for (const state of states)
      for (const { id, items, none, count, roll } of tabsOf(state, { locale, requests: REQUESTS })
        .tabs) {
        for (const { sign } of items)
          expect(["open", "work", "done", "bad", "run"]).toContain(sign);
        // No sentence with a full stop among rows without one.
        const said = items.filter((item) => item.quiet).map(({ text }) => text);
        for (const text of [none, ...said]) expect(text).not.toEndWith(".");
        const quiet = items.filter((item) => item.quiet);
        for (const { acts, quote } of quiet) expect([acts, quote]).toEqual([undefined, undefined]);
        const spoken = new Set(quiet.map((item) => item.id));
        expect(roll.some(({ item }) => item && spoken.has(item))).toBe(false);
        if (id === "needs" && items.length < 30)
          expect(count).toBe(String(items.length - quiet.length || ""));
      }
  const host = big(dataOf({ ...NONE, expired: hidden, elsewhere }));
  expect(shown(host)).toStartWith(
    "Nothing needs you | 1 earlier question, not asked again | 2 wait in another session: “Which port?” | Needs you | Now",
  );
  expect(["nothing", "hidden"].map((item) => signIn(host, item))).toEqual([FULL_SIGN, OPEN]);
  // Nothing answers a press on a row, so none lights up under the pointer.
  for (const { props } of all(big().draw("ses_a")))
    if (props.role === "listitem")
      expect([props.hover, props.cursor]).toEqual([undefined, undefined]);
});

/** An undo puts the text and the cards of a message back into the box, with new ids, before its event. */
const undo = (host: Host, message = "m1"): unknown => {
  host.is.filled = true;
  host.is.typed = "t";
  host.is.cards = ["new-1"];
  return host.fire("session.revert.staged", {
    data: { sessionID: "ses_a", revert: { messageID: message } },
  });
};
const HELD = "Should be in your message. To take it back, remove its card there";

test("Given an answer that was sent and is undone, Then the question has it in the message again and offers no second one, for Agree and for a reply, also after the turn and a restart", async () => {
  const agreed = "Release 2.4.0?\nAgreed with the recommendation: yes, today [a1b2c3]";
  for (const by of ["Agree", "Reply"])
    for (const restarts of [false, true]) {
      const saved = {};
      const host = big(dataOf(), saved);
      if (by === "Agree") press(host.draw("ses_a"), "Agree");
      else reply(host, "not yet");
      sendIn(host);
      void enqueue(host, by === "Agree" ? [agreed] : undefined);
      void inbox(host, "delivered");
      const rest = dataOf({ needsYou: FULL.needsYou.slice(by === "Agree" ? 1 : 0) });
      await turn(host, rest);
      const now = restarts ? big(rest, saved) : host;
      void undo(now);
      await settle();
      expect(shown(now), by).toStartWith(`Release 2.4.0? | ${HELD} | Change`);
      expect(buttonsIn(now, ASK), by).toEqual([]);
      expect(signIn(now), by).toBe(by === "Agree" ? FULL_SIGN : HALF);
      // The words are in the message and nowhere in the app's store.
      expect(JSON.stringify(saved)).not.toContain("not yet");
      // Taken out by hand, with all the rest: open again.
      now.is.filled = false;
      now.is.cards = [];
      now.pass(2);
      await turn(now, dataOf());
      expect(shown(now), by).toStartWith(
        "Release 2.4.0? | Recommended: yes, today | Agree | Reply",
      );
    }
  // Another box, or one with other words, did not get it.
  const other = big();
  reply(other, "not yet");
  sendIn(other);
  void enqueue(other);
  void inbox(other, "delivered");
  await turn(other, dataOf());
  other.is.filled = true;
  other.is.typed = "something else";
  void other.fire("session.revert.staged", {
    data: { sessionID: "ses_a", revert: { messageID: "m1" } },
  });
  other.pass(2);
  expect(shown(other)).toStartWith("Release 2.4.0? | Recommended: yes, today | Agree");
});

test("Given an answer that waits in the queue, When a refresh comes or the person changes the message there, Then the question keeps it", async () => {
  const agreed = "Release 2.4.0?\nAgreed with the recommendation: yes, today [a1b2c3]";
  const host = big();
  press(host.draw("ses_a"), "Agree");
  sendIn(host);
  void enqueue(host, [agreed]);
  await turn(host, dataOf());
  expect(shown(host)).toStartWith("Release 2.4.0? | Recommended: yes, today | Change");
  expect(shown(host)).toContain("Needs you | 1 |");
  // The new message comes before the old one is cancelled.
  void enqueue(host, [agreed], "m2");
  void inbox(host, "cancelled", "m1");
  await settle();
  expect(buttonsIn(host, ASK)).toEqual([]);
  void inbox(host, "cancelled", "m2");
  await settle();
  expect(buttonsIn(host, ASK)).toEqual(["raised Agree", "link Reply"]);
});

/** A reply waits in the queue, and is taken out there; `box`: what is in the message box then. */
const takenOut = async (box: object, saved: Saved = {}): Promise<Host> => {
  const before = big(dataOf(), saved);
  reply(before, "not yet");
  sendIn(before);
  void enqueue(before);
  const host = big(dataOf(), saved);
  Object.assign(host.is, box);
  host.server.answer = dataOf();
  void inbox(host, "cancelled");
  host.pass(2);
  await settle();
  return host;
};
const hasWords = (host: Host): void => {
  expect(shown(host)).toStartWith("Release 2.4.0? | Recommended: yes, today | Agree | Reply");
  go(host, `reply-${ASK}`);
  expect(host.editor.text).toBe("not yet");
  void host.fire("comment-key", "Escape");
};

test("Given a reply in the queue, When it is taken out and the box shows that no card came, Then the question is open and Reply has the words", async () => {
  // Removed; the button added the text to other text, or to nothing but there was none.
  for (const box of [
    { filled: false, typed: "" },
    { filled: true, typed: "own words\n\nt" },
  ])
    hasWords(await takenOut(box));
});

test("Given a message out of the queue whose cards nobody can see, Then the message box is never written, and the question is closed with the person's words until the box is empty or a message tells", async () => {
  const doubt = { filled: true, typed: "t" };
  const closed = (host: Host): void => {
    expect(shown(host)).toStartWith(`Release 2.4.0? | Your reply: not yet | ${HELD} | Change`);
    expect(buttonsIn(host, ASK)).toEqual([]);
    expect(host.did.some(([name]) => name === "write the message box")).toBe(false);
    expect(host.is.typed).toBe("t");
  };
  // Emptied by hand.
  const emptied = await takenOut(doubt);
  closed(emptied);
  Object.assign(emptied.is, { filled: false, typed: "" });
  emptied.pass(2);
  hasWords(emptied);
  // Sent without the card: it was not there.
  const without = await takenOut(doubt);
  sendIn(without);
  void enqueue(without, [], "m2");
  await settle();
  hasWords(without);
  // Sent with it: the reply goes its way.
  const withIt = await takenOut(doubt);
  closed(withIt);
  sendIn(withIt);
  void enqueue(withIt, undefined, "m2");
  expect(shown(withIt)).toStartWith("Release 2.4.0? | Your reply: not yet | Change");
  void inbox(withIt, "delivered", "m2");
  await turn(withIt, dataOf());
  expect(buttonsIn(withIt, ASK)).toEqual(["raised Agree", "link Reply"]);
});

test("Given a reply in the queue of a session that was stopped, When the person goes to another session and back, starts the app again or opens a second window, Then it is not offered again until the agent has read it and rests", async () => {
  const isWaiting = (host: Host): void => {
    expect(shown(host)).toStartWith("Release 2.4.0? | Your reply: not yet | Change");
    expect(buttonsIn(host, ASK)).toEqual([]);
  };
  const saved: Saved = {};
  const memory: Saved = {};
  const host = app(saved, memory);
  host.message("ses_a", dataOf());
  host.draw("ses_a");
  host.server.answer = dataOf();
  reply(host, "not yet");
  sendIn(host);
  void enqueue(host);
  // Stop.
  await turn(host, dataOf());
  isWaiting(host);
  host.draw("ses_b");
  await settle();
  host.draw("ses_a");
  await settle();
  isWaiting(host);
  await host.fire("connected", true);
  isWaiting(host);
  const second = app(saved, memory);
  second.draw("ses_a");
  await settle();
  isWaiting(second);
  // Nothing answers: nothing is known, nothing changes.
  const later = big(dataOf(), saved);
  conversationOf(saved).down = true;
  later.draw("ses_b");
  later.draw("ses_a");
  await settle();
  isWaiting(later);
  conversationOf(saved).down = false;
  // The agent has it, and has not written yet when another run's end is told.
  void inbox(later, "delivered");
  conversationOf(saved).said.push({ id: "x", type: "synthetic" });
  await later.fire("connected", true);
  isWaiting(later);
  await turn(later, dataOf());
  expect(buttonsIn(later, ASK)).toEqual(["raised Agree", "link Reply"]);
  // Without a sent answer nothing is read from the server.
  later.server.read.length = 0;
  await turn(later, dataOf());
  expect(later.server.read).toEqual([]);
});

test("Given a sent reply, When its message was taken out, changed, read long ago or never came while no window was there, Then the row is what the server has", async () => {
  const start = async (
    change_: (saved: Saved) => void,
    enqueued = true,
    seconds = 0,
  ): Promise<Host> => {
    const saved: Saved = {};
    const before = big(dataOf(), saved);
    reply(before, "not yet");
    sendIn(before);
    if (enqueued) void enqueue(before);
    change_(saved);
    const host = app(saved);
    host.pass(seconds);
    host.message("ses_a", dataOf());
    host.server.answer = dataOf();
    host.draw("ses_a");
    await settle();
    return host;
  };
  const event = { data: { sessionID: "ses_a", inboxID: "m1" } };
  hasWords(await start((saved) => happens(saved, "session.inbox.cancelled", event)));
  // Changed: another message has the same card.
  const changed = await start((saved) => {
    const [item] = conversationOf(saved).inbox;
    item.id = "m2";
  });
  expect(shown(changed)).toStartWith("Release 2.4.0? | Your reply: not yet | Change");
  // Read, more messages ago than are looked at.
  const read = await start((saved) => {
    happens(saved, "session.inbox.delivered", event);
    for (let nth = 0; nth < 40; nth += 1) rests(saved);
  });
  expect(buttonsIn(read, ASK)).toEqual(["raised Agree", "link Reply"]);
  go(read, `reply-${ASK}`);
  expect(read.editor.text).toBe("");
  // Its sending may still come, but not for ever.
  expect(buttonsIn(await start(() => undefined, false), ASK)).toEqual([]);
  hasWords(await start(() => undefined, false, 100));
});

test("Given an answer in one window's message, When an undo brings another into the second window and that box is emptied, Then the question keeps the first", async () => {
  const [saved, memory]: Saved[] = [{}, {}];
  const [one, two] = [app(saved, memory), app(saved, memory)];
  one.message("ses_a", dataOf());
  for (const host of [one, two]) host.draw("ses_a");
  reply(two, "first");
  sendIn(two);
  for (const host of [one, two]) void enqueue(host, [`${QUOTE}\n\nMy reply: first`]);
  void inbox(two, "delivered");
  await turn(two, dataOf());
  reply(one, "second");
  void undo(two);
  await settle();
  Object.assign(two.is, { filled: false, typed: "", cards: [] });
  two.pass(2);
  expect(shown(two)).toStartWith("Release 2.4.0? | Your reply: second");
  expect(buttonsIn(two, ASK)).not.toContain("raised Agree");
});

test("Given a sent answer that is undone while another waits in the queue, Then its row says so in each language, and the question has the other one when the box is emptied", async () => {
  const lines = {
    en: "Another answer waits in the queue",
    es: "Otra respuesta espera en la cola",
    pt: "Outra resposta espera na fila",
  };
  for (const [locale, line] of Object.entries(lines)) {
    const data = panelData(root, { state: FULL, locale })!;
    const host = big(data);
    reply(host, "first");
    sendIn(host);
    const { mine } = data.workitCatchUp.words;
    const [first, second] = ["first", "second"].map(
      (say) => `${data.workitCatchUp.tabs[0].items[0].quote}\n\n${mine}: ${say}`,
    );
    void enqueue(host, [first]);
    void inbox(host, "delivered");
    await turn(host, data);
    expect(shown(host)).not.toContain(line);
    reply(host, "second");
    sendIn(host);
    void enqueue(host, [second], "m2");
    expect(shown(host)).not.toContain(line);
    void undo(host);
    expect(shown(host)).toContain(`. ${line} |`);
    Object.assign(host.is, { filled: false, typed: "", cards: [] });
    host.pass(2);
    expect(shown(host)).not.toContain(line);
    expect(shown(host)).toContain("second");
    expect(buttonsIn(host, ASK)).toEqual([]);
  }
});

/** The field of an item with `typed` in it, on the screen. */
const typing = async (host: Host, typed: string, item = ASK): Promise<void> => {
  go(host, `reply-${item}`);
  host.draw("ses_a");
  await settle();
  host.editor.text = typed;
  void host.fire("comment-changed", typed);
};
const fieldOf = (host: Host) =>
  host.popover(
    (host.did.findLast(([name]) => name === "open") as [string, { data: unknown }])[1].data,
  );
const enter = (host: Host): void => keyed(fieldOf(host), "comment").props.onSubmit();

test("Given an open field, When a refresh brings another list, another tab's news or the question's end, Then its row, its words and the keyboard stay, and Enter adds the reply to its question", async () => {
  const others = FULL.needsYou.slice(1);
  for (const next of [
    dataOf({ needsYou: [{ ...FULL.needsYou[0], text: "Release 2.4.1?" }, ...others] }),
    dataOf({ needsYou: others }),
    dataOf(NONE),
  ]) {
    const host = big();
    await typing(host, "not before Monday");
    await turn(host, next);
    host.pass(3);
    await settle();
    expect([host.field.open, host.editor.text]).toEqual([true, "not before Monday"]);
    expect(shown(host)).toContain("Release 2.4.0?");
    expect(keyed(host.draw("ses_a"), `item-${ASK}`).props.fill).toBe("surface-hover");
    enter(host);
    await settle();
    expect(host.is.notes["card-1"]).toBe(`${QUOTE}\n\nMy reply: not before Monday`);
    expect(shown(host)).toContain("Your reply: not before Monday");
    expect([host.field.open, host.editor.text]).toEqual([false, ""]);
  }
});

test("Given an open field, When it closes in any way but Escape, Then its words are there the next time; Escape drops them", async () => {
  const ways: Record<string, (host: Host) => unknown> = {
    "a press beside it": (host) => (host.field.open = false),
    "the panel folds": (host) => go(host, "size"),
    "another window folds": (host) =>
      (
        host.services.Store as {
          Value: (name: string, initial: boolean) => { Set: (to: boolean) => void };
        }
      )
        .Value("small", false)
        .Set(true),
    "another tab": (host) => go(host, "tab-news"),
    "another page": (host) => host.fire("route", { kind: "home" }),
    "another session": (host) => host.draw("ses_b"),
    "the window closes": (host) => host.fire("disposing", "window-close"),
    "the app is killed": (host) => host.pass(1),
    Escape: (host) => host.fire("comment-key", "Escape"),
  };
  for (const reduced of [false, true])
    for (const [name, way] of Object.entries(ways)) {
      const saved = {};
      const host = big(dataOf(), saved);
      host.is.reduced = reduced;
      await typing(host, "half a sentence");
      await way(host);
      host.draw(name === "another session" ? "ses_b" : "ses_a");
      await settle();
      if (name !== "the app is killed")
        expect([host.field.open, host.editor.text], name).toEqual([false, ""]);
      (saved as { small?: boolean }).small = false;
      const later = big(dataOf(), saved);
      go(later, `reply-${ASK}`);
      expect(later.editor.text, name).toBe(name === "Escape" ? "" : "half a sentence");
    }
  // Its question may be over meanwhile: the row stays as long as the words.
  const host = big();
  await typing(host, "half a sentence");
  host.field.open = false;
  host.draw("ses_a");
  await settle();
  await turn(host, dataOf(NONE));
  expect(shown(host)).toStartWith("Release 2.4.0? | Already answered elsewhere | Reply");
  go(host, `reply-${ASK}`);
  expect(host.editor.text).toBe("half a sentence");
  void host.fire("comment-key", "Escape");
  expect(host.draw("ses_a")).toBeNull();
});

test("Given one question's field open in two windows, Then the second Enter keeps its words and says why, and both windows' words are kept when they close", async () => {
  const memory: Saved = {};
  const saved: Saved = {};
  const [one, two] = [app(saved, memory), app(saved, memory)];
  one.message("ses_a", dataOf());
  await typing(one, "from one");
  await typing(two, "from two");
  enter(one);
  await settle();
  enter(two);
  await settle();
  expect([two.field.open, two.editor.text, two.is.cards]).toEqual([true, "from two", []]);
  expect(texts(fieldOf(two))).toContain("In your message in another window");
  press(one.draw("ses_a"), "Take back");
  enter(two);
  expect(two.is.notes["card-1"]).toContain("My reply: from two");
  // A message box that takes no card now.
  const shell = big();
  await typing(shell, "a word");
  shell.is.composer = false;
  enter(shell);
  expect([shell.field.open, shell.editor.text]).toEqual([true, "a word"]);
  expect(texts(fieldOf(shell)).join()).toContain("Your words stay here");

  const both: Saved = {};
  const shared: Saved = {};
  const [left, right] = [app(both, shared), app(both, shared)];
  left.message("ses_a", dataOf());
  await typing(left, "left");
  await typing(right, "right");
  for (const host of [left, right]) {
    host.pass(1);
    host.field.open = false;
    host.draw("ses_a");
    await settle();
  }
  go(left, `reply-${ASK}`);
  expect(left.editor.text).toBe("left\nright");
});

/** What the published 4.2.0 left in the app's stores, taken from its own files run by its own tests. */
const OLD = JSON.parse(
  readFileSync(path.join(import.meta.dir, "../fixtures/opencode-panel/stores-4.2.0.json"), "utf8"),
) as Record<string, { memory: Saved; saved: Saved }>;

test("Given an app that stays open while 4.2.0 becomes this version, Then its data are asked for anew and the panel shows, small as it was, and an answer that is in the message is not offered again", async () => {
  for (const [name, stores] of Object.entries(OLD)) {
    const { memory, saved } = structuredClone(stores);
    const host = app(saved, memory);
    host.is.filled = name !== "open" && name !== "sent";
    host.server.answer = dataOf();
    host.draw("ses_a");
    await settle();
    host.pass(2);
    expect(host.server.asked, name).toHaveLength(1);
    const text = shown(host);
    expect(text, name).toContain("Needs you |");
    expect(text, name).not.toContain("Restart");
    expect(text.includes("Reply"), name).toBe(!stores.saved.small);
    if (!host.is.filled) continue;
    if (stores.saved.small) go(host, "size");
    expect(buttonsIn(host, ASK), name).toEqual([]);
    // Its message ends that, although 4.2.0 kept no print of the card.
    sendIn(host);
    void enqueue(host, ["Release 2.4.0?\nAgreed with the recommendation: yes, today [a1b2c3]"]);
    void inbox(host, "delivered");
    await turn(host, dataOf());
    expect(buttonsIn(host, ASK), name).toEqual(["raised Agree", "link Reply"]);
  }
});

test("Given stores with broken values or a newer form, Then the panel shows as if they were empty, but the person's words that can be read are there", async () => {
  const session = (value: unknown) => ({ ses_a: value });
  const mark = { item: { id: ASK, text: "x" }, tab: "needs", by: ["w"], at: 1, main: true };
  const bad: unknown[] = [
    null,
    7,
    "text",
    [],
    [null, 7, {}],
    { form: 2 },
    { form: 99, value: { ses_a: 1, [ASK]: mark } },
    { form: 1 },
    { form: 1, value: null },
    { form: 1, value: [{ marks: null }, { marks: { [ASK]: 1 } }] },
    { [ASK]: null },
    { [ASK]: { ...mark, item: null } },
    { [ASK]: { ...mark, item: { id: ASK } } },
    { [ASK]: { ...mark, tab: 3 } },
    { [ASK]: { ...mark, item: { id: ASK, text: "x", acts: [{}] } } },
  ];
  for (const value of bad) {
    const why = JSON.stringify(value);
    const saved: Saved = {
      small: value === null ? null : { form: 9 },
      given: session(value),
      sent: session(value),
      drafts: session(value),
    };
    const memory: Saved = Object.fromEntries(
      ["open", "seen", "marked", "windows", "told"].map((name) => [name, value]),
    );
    const host = app(saved, memory);
    host.server.answer = dataOf();
    host.draw("ses_a");
    await settle();
    host.pass(2);
    expect(shown(host), why).toStartWith(
      "Release 2.4.0? | Recommended: yes, today | Agree | Reply",
    );
    reply(host, "no");
    sendIn(host);
    void enqueue(host, [`${QUOTE}\n\nMy reply: no`]);
    void inbox(host, "delivered");
    void undo(host);
    host.pass(2);
    expect(shown(host), why).not.toContain("Restart");
  }
  // The words, from any form, also without an item that can be drawn.
  const item = { id: ASK, text: "Release 2.4.0?" };
  for (const draft of [
    "half a sentence",
    { text: "half a sentence" },
    { text: "half a sentence", item: 3, tab: {} },
    { text: "half a sentence", item, tab: "later" },
  ])
    for (const value of [{ [ASK]: draft }, { form: 99, value: { [ASK]: draft, other: 4 } }]) {
      const host = big(dataOf(), { drafts: session(value) });
      go(host, `reply-${ASK}`);
      expect(host.editor.text, JSON.stringify(value)).toBe("half a sentence");
    }
});

test("Given a part that throws while it is drawn, Then a plain bar says what to do, in the person's language", () => {
  const lines = {
    en: "Restart the app to see the panel",
    es: "Reinicia la app para ver el panel",
    pt: "Reinicie o app para ver o painel",
    ja: "Restart the app to see the panel",
  };
  const { error } = console;
  console.error = () => undefined;
  try {
    for (const [locale, line] of Object.entries(lines)) {
      const host = app({}, {}, locale);
      host.message("ses_a", dataOf());
      Object.defineProperty(host.services.Composer, "Quotable", {
        value: () => {
          throw new Error("another app");
        },
      });
      for (let round = 0; round < 2; round += 1) expect(texts(host.draw("ses_a"))).toEqual([line]);
    }
  } finally {
    console.error = error;
  }
});

/** The same numbers for the same seed. */
const dice = (seed: number) => {
  let state = seed * 7919;
  return (sides: number): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % sides;
  };
};

/**
 * Two windows of an app on one session, its queue and its undo as 2.6.7 has them. Each
 * thing the person types is a word of its own, so it can be looked for afterwards.
 */
/** `first`: the steps to begin with, by their place in `ways`, all in one window and for one question. */
const world = async (seed: number, first: number[] = []) => {
  const roll = dice(seed);
  const saved: Saved = {};
  let memory: Saved = {};
  const asks = ["a1b2c3d4e5f6", "b1b2c3d4e5f6"].map((item, at) => ({
    item,
    text: `Question ${at}?`,
    recommend: "yes",
    via: "list",
  }));
  let list = asks;
  const [helper] = FULL.running as unknown as Record<string, unknown>[];
  const running = [{ ...helper, helper: "ses_child" }];
  /** Back for its day, so its row has Done and Later. */
  let isDue = false;
  const due = () => (isDue ? { session: "ses_a", due: ago(-60) } : {});
  const data = () =>
    panelOf({ ...NONE, needsYou: list.map((each) => ({ ...each, ...due() })), running });
  type Sent = { id: string; cards: string[]; typed: string };
  const queue: Sent[] = [];
  const past: Sent[] = [];
  let [words, messages, pressed] = [0, 0, 0];
  /** The questions that a press gave a second answer. */
  let added: string[] = [];
  const doubles = (): string[] => {
    const cards = hosts.flatMap(cardsOf).concat(queue.flatMap((sent) => sent.cards));
    return asks.flatMap(({ text }) =>
      cards.filter((each) => each.startsWith(text)).length > 1 ? [text] : [],
    );
  };
  /** The questions whose card may be in a box or not. */
  const doubted = new Set<string>();
  /** What the person let go themselves. */
  const dropped = new Set<string>();
  const start = (): Host[] => {
    const both = [app(saved, memory), app(saved, memory)];
    for (const host of both) host.server.answer = data();
    both[0].message("ses_a", data());
    return both;
  };
  let hosts = start();
  const rest = async (): Promise<void> => {
    for (let round = 0; round < 2; round += 1)
      for (const host of hosts) {
        host.server.answer = data();
        host.pass(0.7);
        await settle();
      }
  };
  const everywhere = async (event: (host: Host) => unknown): Promise<void> => {
    for (const host of hosts) await event(host);
  };
  const cardsOf = (host: Host) => host.is.cards.map((id) => host.is.notes[id]);
  const inWords = (text: string) => text.match(/word\d+/gu) ?? [];
  const drop = (host: Host): void => {
    for (const word of cardsOf(host).flatMap(inWords)) dropped.add(word);
  };
  const button = (host: Host, label: string, item: string) => {
    const row = keyed(host.draw("ses_a"), `item-${item}`);
    return row && all(row).find(({ kind, props }) => kind === "button" && props.text === label);
  };
  /** A press beside an open field only closes that. */
  const free = async (host: Host): Promise<void> => {
    if (!host.field.open) return;
    host.field.open = false;
    host.draw("ses_a");
    await settle();
  };
  const pressIn = async (host: Host, label: string, item: string): Promise<boolean> => {
    await free(host);
    const found = button(host, label, item);
    found?.props.onPress();
    return found !== undefined;
  };
  const send = (host: Host, id: string, cards: string[], typed: string) => {
    queue.push({ id, cards, typed });
    return everywhere((each) =>
      inbox(each, "enqueued", id, {
        item: {
          type: "user",
          payload: {
            metadata: { displayText: typed, comments: cards.map((comment) => ({ comment })) },
          },
        },
      }),
    );
  };
  const empty = (host: Host): void => {
    Object.assign(host.is, { cards: [], filled: false, typed: "" });
  };
  const back = (host: Host, { cards, typed }: Sent): void => {
    // What was in the box gives way: the app's own doing, and not always to be seen.
    for (const each of cardsOf(host)) doubted.add(each.split("\n")[0]);
    drop(host);
    Object.assign(host.is, {
      filled: cards.length > 0 || typed !== "",
      typed,
      cards: cards.map(() => `back-${++messages}`),
    });
    host.is.cards.forEach((id, at) => (host.is.notes[id] = cards[at]));
  };
  /** Another page and back: the app gives the cards new ids. */
  const leaveTo = async (host: Host, route: object): Promise<void> => {
    await host.fire("route", route);
    for (const [at, id] of host.is.cards.entries()) {
      host.is.notes[`moved-${++messages}`] = host.is.notes[id];
      host.is.cards[at] = `moved-${messages}`;
    }
    await host.fire("route", { kind: "session", sessionId: "ses_a" });
  };
  const ways: ((host: Host, item: string) => unknown)[] = [
    async (host, item) => (await pressIn(host, "Reply", item)) || pressIn(host, "Edit", item),
    (host) => {
      if (!host.field.open) return;
      host.editor.text += ` word${++words}`;
      return host.fire("comment-changed", host.editor.text);
    },
    (host) => host.field.open && enter(host),
    (host) => host.field.open && enter(host),
    (host) => {
      if (!host.field.open) return;
      // Dropped are the words that nothing else has.
      const said = inWords(host.editor.text);
      const kept = new Set(
        hosts
          .flatMap(cardsOf)
          .concat(queue.flatMap(({ cards }) => cards))
          .flatMap(inWords),
      );
      for (const word of said) if (!kept.has(word)) dropped.add(word);
      return host.fire("comment-key", "Escape");
    },
    free,
    (host, item) => pressIn(host, "Agree", item),
    async (host, item) => {
      const before = new Set(host.is.cards);
      if (!(await pressIn(host, "Take back", item))) return;
      for (const id of before)
        if (!host.is.cards.includes(id))
          for (const word of inWords(host.is.notes[id])) dropped.add(word);
    },
    async (host) => {
      await free(host);
      if (!host.is.filled) return;
      const [cards, typed] = [cardsOf(host), host.is.typed];
      empty(host);
      await host.fire("submitted", { sessionId: "ses_a" });
      if (roll(3) === 0) await rest();
      await send(host, `m${++messages}`, cards, typed || `said ${messages}`);
    },
    async () => {
      const next = queue.shift();
      if (!next) return;
      past.push(next);
      await everywhere((host) => inbox(host, "delivered", next.id));
      if (roll(2) === 0) await everywhere((host) => change(host, []));
      await everywhere((host) => change(host, ["ses_a"], ++messages + 1000));
    },
    async (host) => {
      await free(host);
      const last = past.pop();
      if (!last) return;
      back(host, last);
      await everywhere((each) =>
        each.fire("session.revert.staged", {
          data: { sessionID: "ses_a", revert: { messageID: last.id } },
        }),
      );
    },
    async (host) => {
      await free(host);
      const taken = queue.pop();
      if (!taken) return;
      // `/undo` brings it back whole, the button there adds the text alone, Remove nothing.
      const how = roll(3);
      if (how === 0) {
        back(host, taken);
      }
      if (how === 1) {
        // With nothing before it nobody can tell this from `/undo`.
        if (host.is.typed === "") for (const each of taken.cards) doubted.add(each.split("\n")[0]);
        host.is.typed = [host.is.typed, taken.typed].filter(Boolean).join("\n\n");
        host.is.filled = host.is.cards.length > 0 || host.is.typed !== "";
      }
      await everywhere((each) => inbox(each, "cancelled", taken.id));
    },
    async (host) => {
      // The person empties the box by hand.
      await free(host);
      drop(host);
      empty(host);
    },
    async (host) => {
      // Changed in the queue.
      const taken = queue.pop();
      if (!taken) return;
      await send(host, `m${++messages}`, taken.cards, `${taken.typed}!`);
      await everywhere((each) => inbox(each, "cancelled", taken.id));
    },
    async () => {
      list = asks.filter(() => roll(3) > 0);
      await everywhere((host) => {
        host.server.answer = data();
        return change(host, [], ++messages + 1000);
      });
    },
    async (host) => {
      // The keyboard goes to another tab without a press.
      const bar = host.draw("ses_a");
      const tab = bar && keyed(bar, roll(2) ? "tab-news" : "tab-needs");
      tab?.props.onPress();
    },
    (host) => host.draw("ses_a") && go(host, "size"),
    (host) => leaveTo(host, { kind: "home" }),
    async (host) => {
      // A helper's chat, and back.
      await free(host);
      keyed(host.draw("ses_a"), "tab-now").props.onPress();
      keyed(host.draw("ses_a"), "item-r1")?.props.onPress();
      if (host.did.at(-1)?.[0] !== "tab") return;
      await leaveTo(host, { kind: "session", sessionId: "ses_child" });
    },
    async (host, item) => {
      // Show more, or Show less.
      if (!keyed(host.draw("ses_a"), `item-${item}`)) return;
      cutIn(host, item, 2);
      await free(host);
      keyed(host.draw("ses_a"), `more-${item}`)?.props.onPress();
    },
    async () => {
      // One question more or less, while what moved before still moves.
      list = list.length > 1 ? list.slice(roll(2), 1 + roll(2)) : asks;
      await everywhere((host) => {
        host.server.answer = data();
        return change(host, [], ++messages + 1000);
      });
    },
    async (host, item) => {
      // Done or Later, and perhaps that was wrong.
      const renewed = async () => {
        await everywhere((each) => {
          each.server.answer = data();
          return change(each, [], ++messages + 1000);
        });
        await rest();
      };
      isDue = true;
      await renewed();
      host.server.mark = { saved: true };
      const isPressed = await pressIn(host, roll(2) ? "Done" : "Later", item);
      if (isPressed) {
        list = list.filter((each) => each.item !== item);
        await rest();
        pressed += 1;
        if (roll(2) && (await pressIn(host, "Take back", item)))
          list = asks.filter((each) => each.item === item || list.includes(each));
      }
      isDue = false;
      await renewed();
    },
    (host) => host.fire("connected", true),
    // Stop: the run is over, and what waits in the queue goes on waiting.
    () => everywhere((host) => change(host, ["ses_a"], ++messages + 1000)),
    async (host) => {
      await free(host);
      host.draw("ses_b");
      await settle();
      host.draw("ses_a");
    },
    async (host) => {
      host.is.reduced = !host.is.reduced;
      await host.fire("reduced", host.is.reduced);
    },
    async () => {
      // With cards in both the panel cannot tell which window has which: a limit in the spec.
      if (hosts.every(({ is }) => is.filled)) return;
      const boxes = hosts.map(({ is }) => structuredClone(is));
      for (const host of hosts) await host.fire("disposing", "quit");
      memory = {};
      // The queue goes on, or is emptied, while no window is there.
      const next = roll(3) > 0 ? queue.shift() : undefined;
      if (next) {
        const isRead = roll(2) === 0;
        const event = { data: { sessionID: "ses_a", inboxID: next.id } };
        happens(saved, `session.inbox.${isRead ? "delivered" : "cancelled"}`, event);
        if (isRead) {
          past.push(next);
          rests(saved);
        }
      }
      hosts = start();
      hosts.forEach((host, at) => {
        const { cards, notes, filled, typed } = boxes[at];
        // The same cards with new ids.
        Object.assign(host.is, { filled, typed, cards: cards.map(() => `back-${++messages}`) });
        host.is.cards.forEach((id, nth) => (host.is.notes[id] = notes[cards[nth]]));
      });
    },
  ];
  return {
    /** How often Done or Later was pressed. */
    pressed: () => pressed,
    step: async (): Promise<number> => {
      // Answers, messages and undos more often than the rest.
      const given = first.shift();
      const way = given ?? (roll(2) ? [0, 1, 2, 6, 8, 9, 10][roll(7)] : roll(ways.length));
      const [host, item] =
        given === undefined ? [hosts[roll(2)], asks[roll(2)].item] : [hosts[0], asks[0].item];
      const before = doubles();
      await ways[way](host, item);
      // An undo can put a second one into the box: that is the app's own doing.
      added = [2, 3, 6].includes(way) ? doubles().filter((each) => !before.includes(each)) : [];
      await rest();
      return way;
    },
    /** What is wrong now: a word that is nowhere, or a question with two answers on their way. */
    faults: (): string[] => {
      const cards = hosts.flatMap(cardsOf).concat(queue.flatMap((sent) => sent.cards));
      const kept = new Set(
        [
          ...cards,
          ...past.flatMap((sent) => sent.cards),
          ...hosts.map(({ editor }) => editor.text),
          JSON.stringify(saved.drafts ?? {}),
          // The row shows them, and they go into its field when no card turns up.
          JSON.stringify(saved.given ?? {}),
        ].flatMap(inWords),
      );
      const lost = Array.from({ length: words }, (_, at) => `word${at + 1}`).filter(
        (word) => !kept.has(word) && !dropped.has(word),
      );
      const twice = added.map((text) => `two answers: ${text}`);
      // After a restart it may be in the other window's box.
      const unseen = hosts.flatMap((host) =>
        asks.flatMap(({ item, text }) => {
          const row = keyed(host.draw("ses_a"), `item-${item}`);
          return row &&
            texts(row).join().includes("Should be in your message") &&
            !doubted.has(text) &&
            !hosts.flatMap(cardsOf).some((each) => each.startsWith(text))
            ? [`no card, but the row says so: ${text}`]
            : [];
        }),
      );
      const early = hosts.flatMap((host) =>
        asks.flatMap(({ item, text }) =>
          button(host, "Agree", item) &&
          queue.some((sent) => sent.cards.some((each) => each.startsWith(text)))
            ? [`open while its answer waits: ${text}`]
            : [],
        ),
      );
      const written = hosts.flatMap(({ did }) =>
        did.some(([name]) => name === "write the message box")
          ? ["the message box was written"]
          : [],
      );
      return [...lost, ...twice, ...unseen, ...early, ...written];
    },
  };
};

const play = async (seed: number, first?: number[]): Promise<number> => {
  const run = await world(seed, first);
  const steps: number[] = [];
  for (let step = 0; step < 40; step += 1) {
    steps.push(await run.step());
    expect(run.faults(), `seed ${seed}: ${steps.join(" ")}`).toEqual([]);
  }
  return run.pressed();
};

test("Given any order of what can happen in two windows, Then each typed word is in a field, kept with its question or in a message, and no question has two answers on their way", async () => {
  let pressed = 0;
  for (let seed = 1; seed < 13; seed += 1) pressed += await play(seed);
  expect(pressed).toBeGreaterThan(0);
});

test("Given the way of seed 97 (reply, sent, read, undone, sent again, out of the queue), Then no word is lost, whatever comes after it", async () => {
  // Seed 97 of a later form of `world` found it; here its steps are fixed, since a seed's
  // steps change with the list of ways. Each seed takes the message out in its own way.
  for (let seed = 97; seed < 103; seed += 1) await play(seed, [0, 1, 2, 8, 9, 10, 8, 11]);
});

test("Given a reply that the agent read, When it is undone, sent again and taken out of the queue, Then Reply has its words, whatever its quote and its words look like", async () => {
  for (const say of ["not yet", "two: parts\n\nMy reply: and more"]) {
    const host = big();
    const text = `${QUOTE}\n\nMy reply: ${say}`;
    reply(host, say);
    sendIn(host);
    void enqueue(host, [text]);
    void inbox(host, "delivered");
    await turn(host, dataOf());
    void undo(host);
    await settle();
    sendIn(host);
    void enqueue(host, [text], "m2");
    expect(shown(host)).toContain("Your reply: ");
    void inbox(host, "cancelled", "m2");
    await settle();
    go(host, `reply-${ASK}`);
    expect(host.editor.text).toBe(say);
  }
});

test("Given a field that gets the keyboard late, Then the part asks for it until it has it", async () => {
  const host = big();
  host.is.focus = false;
  let asked = 0;
  host.onFocus = () => {
    asked += 1;
    host.is.focus = asked === 3;
  };
  go(host, `reply-${ASK}`);
  for (let round = 0; round < 5; round += 1) await settle();
  expect(asked).toBe(3);
  // The message box takes it while the field is open: the field takes it back, but not once it is closed.
  host.draw("ses_a");
  [asked, host.is.focus] = [0, false];
  await host.fire("box-focus", true);
  for (let round = 0; round < 5; round += 1) await settle();
  expect(asked).toBe(3);
  // Lost right after new data came: taken back. Later it was the Tab key.
  for (const [seconds, times] of [
    [0, 3],
    [2, 0],
  ]) {
    await host.fire("store-open", {});
    host.pass(seconds);
    [asked, host.is.focus] = [0, false];
    await host.fire("comment-focus", false);
    for (let round = 0; round < 5; round += 1) await settle();
    expect(asked).toBe(times);
  }
  void host.fire("comment-key", "Escape");
  [asked, host.is.focus] = [0, false];
  await host.fire("box-focus", true);
  await settle();
  expect(asked).toBe(0);
});

test("Given a server that comes back, Then what was closed meanwhile goes without a turn; one whose part is late is asked again a few times", async () => {
  const host = big();
  host.server.answer = undefined;
  void host.fire("connected", false);
  await host.fire("connected", true);
  for (let round = 0; round < 8; round += 1) {
    if (round === 2) host.server.answer = dataOf({ needsYou: FULL.needsYou.slice(1) });
    host.pass(5);
    await settle();
  }
  expect(host.server.asked).toHaveLength(3);
  expect(shown(host)).toStartWith("Change the lab password");
});

/**
 * The buttons of a row, as they stand: `raised` (`quiet`: only while the pointer or the keyboard is
 * in the row), or a `link`, a word without a ground.
 */
const buttonsIn = (host: Host, item: string): string[] => {
  const row = keyed(host.draw("ses_a"), `item-${item}`);
  const stand = all(row).find(({ props }) => props.key === "are") ?? null;
  return all(stand).flatMap(({ kind, props }) => {
    if (!props.onPress) return [];
    if (kind !== "button") return [`link ${props.label}`];
    const isHidden = all(stand).some((node) => node.props.key === "quiet");
    return [`${isHidden ? "quiet" : "raised"} ${props.text}`];
  });
};
/** For which names the buttons of a row have room, whichever of them stand there now. */
const roomIn = (host: Host, item: string): string[] =>
  keyed(keyed(host.draw("ses_a"), `item-${item}`), "room").children.map((row) =>
    all(row)
      .flatMap(({ text }) => text ?? [])
      .join("/"),
  );

test("Given the buttons of any row, Then the main one is raised, every other one is a link, and what comes in their place has its room already", async () => {
  const sure = { ...FULL.needsYou[1], item: "e9b2c3d4e5f6", text: "Which name?", via: "list" };
  const host = big(dataOf({ needsYou: [...FULL.needsYou, sure] }));
  expect(buttonsIn(host, ASK)).toEqual(["raised Agree", "link Reply"]);
  // Without a recommendation the reply is the main one, but not of what may be no question.
  expect(buttonsIn(host, "e9b2c3d4e5f6")).toEqual(["raised Reply"]);
  expect(buttonsIn(host, "b1b2c3d4e5f6")).toEqual(["link Reply"]);
  const room = ["Agree/Reply/Reply", "Edit/Take back"];
  for (const id of [ASK, "e9b2c3d4e5f6", "b1b2c3d4e5f6"])
    expect(roomIn(host, id).slice(0, 2)).toEqual(room);
  reply(host, "no");
  await settle();
  expect(buttonsIn(host, ASK)).toEqual(["link Edit", "link Take back"]);
  expect(roomIn(host, ASK).slice(0, 2)).toEqual(room);
  press(host.draw("ses_a"), "Take back");
  press(host.draw("ses_a"), "Agree");
  await settle();
  expect(buttonsIn(host, ASK)).toEqual(["link Take back"]);
  expect(roomIn(host, ASK).slice(0, 2)).toEqual(room);
  go(host, "tab-news");
  expect(buttonsIn(host, "d")).toEqual(["link Undo"]);
  expect(roomIn(host, "d")).toContain("Take back");
  expect(buttonsIn(host, "c1b2c3d4e5f6")).toEqual(["raised Keep as rule", "link Drop"]);
});

test("Given a link in a row, Then it has no ground, ever, and under the pointer or the keyboard its word is strong and underlined", async () => {
  const host = themed(panelOf({ expired: EARLIER }));
  go(host, "item-hidden");
  reply(host, "no");
  await settle(host);
  let seen = 0;
  for (const tab of ["needs", "news"]) {
    go(host, `tab-${tab}`);
    for (const link of all(host.draw("ses_a"))) {
      if (link.kind === "button" || !link.children.some(({ props }) => props.key === "word"))
        continue;
      if (link.props.key?.startsWith("more-")) continue;
      seen += 1;
      const { fill, hover, press: down, focusable, role, px, mx } = link.props;
      expect([fill, hover, down, focusable, role]).toEqual([
        undefined,
        undefined,
        undefined,
        true,
        "button",
      ]);
      // What can be pressed around the word takes no room, so each word ends at the same edge.
      expect(px + mx).toBe(0);
      const [word, line] = link.children[0].children;
      expect(word.props).toMatchObject({ hoverGroupColor: "text-chrome" });
      expect(word.props.color).not.toBe("text-chrome");
      expect(line.props).toMatchObject({ h: 1, revealOnHover: true, pin: { left: 0, right: 0 } });
      expect(keyed(link, link.props.key).props.hoverGroup).toBe(true);
    }
  }
  // Edit, Take back, Reply, twice Done, Undo and Drop.
  expect(seen).toBe(7);
});

test("Given nothing new since the person was here, Then What's new says so above the newest things done today, uncounted, with the others behind its button", () => {
  const old = Array.from({ length: 7 }, (_, at) => merged(at + 1, `feat: number ${at + 1}`, false));
  const lines = {
    en: ["Nothing new since you were last here", "Show 3 more"],
    es: ["Nada nuevo desde tu última visita", "Mostrar 3 más"],
    pt: ["Nada de novo desde a sua última visita", "Mostrar mais 3"],
  };
  for (const [locale, [line, more]] of Object.entries(lines)) {
    const state = { ...NONE, done: { ...FULL.done, merged: old, released: [] } };
    const news = tabsOf(state, { locale }).tabs[2];
    expect(news).toMatchObject({ count: "", roll: [], first: 5, more });
    expect(news.items.map(({ text }) => text)).toEqual([
      line,
      ...[7, 6, 5, 4, 3, 2, 1].map((at) => `Number ${at}`),
    ]);
  }
});

test("Given a change that the server part tells, Then one of the windows asks, and the same data again draws nothing", async () => {
  const memory: Saved = {};
  const saved: Saved = {};
  const windows = [app(saved, memory), app(saved, memory)];
  windows[0].message("ses_a", dataOf());
  for (const host of windows) {
    host.server.answer = dataOf({ needsYou: [] });
    host.pass(1);
  }
  await settle();
  const asked = () => windows.reduce((sum, { server }) => sum + server.asked.length, 0);
  const before = asked();
  await Promise.all(windows.map((host) => change(host, [], 900)));
  expect(asked()).toBe(before + 1);
  for (const host of windows) expect(shown(host)).toStartWith("installer: tests | 40 min");
  // The light is at its tab.
  for (const host of windows) {
    host.pass(1);
    await settle();
    host.pass(1);
  }
  const drawn = windows.map((host) => host.drawn());
  await Promise.all(windows.map((host) => change(host, ["ses_a"], 901)));
  expect(asked()).toBe(before + 2);
  for (const host of windows) host.draw("ses_a");
  expect(windows.map((host) => host.drawn())).toEqual(drawn);
});

test("Given a hidden window, When something changes, Then nothing is asked until the window is seen again", async () => {
  const host = big();
  await host.fire("visible", false);
  await turn(host, dataOf({ needsYou: [] }));
  await change(host);
  expect(host.server.asked).toEqual([]);
  await host.fire("visible", true);
  await settle();
  expect(host.server.asked).toHaveLength(1);
  expect(shown(host)).toStartWith("installer: tests");
});

/** What the panel does in 10 s in which nothing changes: timers that wait, drawings, questions to the server part. */
const rest = async (host: Host): Promise<number[]> => {
  // What moves is over by then.
  for (let round = 0; round < 3; round += 1) {
    host.pass(1);
    await settle();
  }
  const before = [host.drawn(), host.server.asked.length];
  host.pass(10);
  await settle();
  const after = [host.drawn(), host.server.asked.length];
  return [host.waits(), ...after.map((count, at) => count - before[at])];
};

const MORE = [{ item: "c9b2c3d4e5f6", text: "A third one?", via: "list" }, ...FULL.needsYou];

test("Given any change, When it is over, Then no timer waits and nothing is drawn or asked", async () => {
  const quiet = dataOf({ running: [] });
  const ways: Record<string, (host: Host) => unknown> = {
    opened: () => undefined,
    "a refresh": (host) => turn(host, dataOf({ running: [], next: null })),
    "the same again": (host) => turn(host, quiet),
    "another tab": (host) => go(host, "tab-news"),
    agreed: (host) => press(host.draw("ses_a"), "Agree"),
    "taken back": (host) => {
      press(host.draw("ses_a"), "Agree");
      press(host.draw("ses_a"), "Take back");
    },
    "a row that comes": (host) => turn(host, dataOf({ running: [], needsYou: MORE })),
    "a row that goes": (host) => turn(host, dataOf({ running: [], needsYou: [] })),
    folded: (host) => go(host, "size"),
    "folded and opened": (host) => {
      go(host, "size");
      go(host, "size");
    },
    "a reply": (host) => reply(host, "no"),
    "a reply that was sent": (host) => {
      reply(host, "no");
      sendIn(host);
    },
    "a field that was closed": (host) => {
      go(host, `reply-${ASK}`);
      host.draw("ses_a");
      host.field.open = false;
    },
  };
  for (const [name, way] of Object.entries(ways)) {
    const host = big(quiet);
    // One text alone stands when it is small: with more of them the next one is a change.
    host.is.reduced = false;
    if (name === "folded") void host.fire("window-active", false);
    host.server.answer = quiet;
    host.pass(1);
    await way(host);
    await settle();
    expect(await rest(host), name).toEqual([0, 0, 0]);
  }
});

test("Given one or six things that run, Then their sign stands: no timer waits and nothing is drawn or asked for a minute, and the minutes come with the next refresh", async () => {
  const [one] = FULL.running as unknown as Record<string, unknown>[];
  for (const count of [1, 6]) {
    const running = Array.from({ length: count }, (_, at) => ({ ...one, ref: `r${at}` }));
    const host = big(dataOf({ needsYou: [], running }));
    host.server.answer = dataOf({ needsYou: [], running });
    host.pass(3);
    await settle();
    // The ring of the other signs, with three dots in it, in the ink of the words.
    const sign = all(keyed(host.draw("ses_a"), "item-r0")).find(({ kind }) => kind === "canvas");
    expect(sign!.props.shapes).toEqual([
      { kind: "circle", center: [8, 8], radius: 6.5, strokeWidth: 1, stroke: "text-chrome" },
      ...[5, 8, 11].map((x) => ({
        kind: "circle",
        center: [x, 8],
        radius: 0.95,
        fill: "text-chrome",
      })),
    ]);
    const before = [host.drawn(), host.server.asked.length];
    host.pass(60);
    await settle();
    expect([host.waits(), host.drawn(), host.server.asked.length]).toEqual([0, ...before]);
    expect(shown(host)).toContain("40 min");
    await turn(host, dataOf({ needsYou: [], running: [{ ...running[0], since: ago(41) }] }));
    expect(shown(host)).toContain("41 min");
  }
});

/** The app tells the size of what a ruler lies in; it does so once for each ruler. */
const toldTo = new WeakMap<Host, Set<string>>();
const tellSizes = (host: Host, high: (key: string) => number): void => {
  const known = toldTo.get(host) ?? new Set<string>();
  toldTo.set(host, known);
  const visit = (node: Node, where: string): void => {
    const trail = `${where}/${node.props.key ?? ""}`;
    const isRuler = node.props.onScroll && node.props.opacity === 0 && node.props.pin;
    if (isRuler && !known.has(trail)) {
      known.add(trail);
      const size = high(trail);
      node.props.onScroll({ maxX: 4000 - size, maxY: 4000 - size });
    }
    for (const child of node.children) visit(child, trail);
  };
  visit(host.draw("ses_a")!, "");
};
/** Tabs of 100, rows of 49, numbers of 14. */
const sizeOf = (trail: string): number =>
  /under-/u.test(trail) ? (/wide-\d/u.test(trail) ? 14 : 100) : /item-/u.test(trail) ? 49 : 200;
/** A panel whose frames come one by one, with the sizes that the app would tell. */
const stepped = async (data: unknown = dataOf(), saved: Saved = {}): Promise<Host> => {
  const host = big(data, saved);
  tellSizes(host, sizeOf);
  await settle();
  host.pass(1);
  host.is.stepped = true;
  return host;
};
/** Every frame until nothing moves any more: what `look` finds in each, the first one too. */
const film = async <T>(host: Host, look: () => T): Promise<T[]> => {
  const found: T[] = [];
  for (let nth = 0; nth < 200; nth += 1) {
    tellSizes(host, sizeOf);
    found.push(look());
    if (!(await host.frame()) && nth > 0) return found;
  }
  throw new Error("it never ends");
};
const isRising = (values: number[]): boolean =>
  values.every((value, at) => at === 0 || value >= values[at - 1]);

test("Given another tab, Then the light stretches on its way, its front edge ahead, and in every frame each tab's word is there with nothing over it", async () => {
  const host = await stepped();
  for (const [tab, from, to] of [
    ["news", 0, 200],
    ["needs", 200, 0],
  ] as const) {
    go(host, `tab-${tab}`);
    const frames = await film(host, (): [number, number] | undefined => {
      const tabs = keyed(host.draw("ses_a"), "tabs");
      const light = all(tabs).find(({ props }) => props.key === "moving");
      // The words come after the light, so they are drawn over it.
      expect(tabs.children.at(-1)!.props.key).toBe("over");
      expect(texts(tabs)).toEqual(["Needs you", "2", "Now", "4", "What’s new", "5"]);
      for (const { props } of all(tabs))
        expect([props.matched, props.raise]).toEqual([undefined, undefined]);
      return light && ([light.props.pin.left, light.props.w] as [number, number]);
    });
    const moves = frames.filter((each) => each !== undefined);
    expect(moves.length).toBeGreaterThan(15);
    expect(moves[0]).toEqual([from, 100]);
    expect(Math.max(...moves.map(([, wide]) => wide))).toBeGreaterThan(150);
    const front = moves.map(([left, wide]) => (to > from ? left + wide - 100 : left));
    const back = moves.map(([left, wide]) => (to > from ? left : left + wide - 100));
    const gone = (at: number) => Math.abs(at - from);
    expect(front.slice(1, 12).every((edge, at) => gone(edge) > gone(back[at + 1]))).toBe(true);
    // At rest it lies in the tab itself.
    expect(
      all(keyed(host.draw("ses_a"), `under-${tab}`)).some(({ props }) => props.key === "light"),
    ).toBe(true);
  }
});

test("Given another tab, Then the old content is gone at once and the new one can be read from its first frame, comes from the side of its tab, and the height glides", async () => {
  const host = await stepped();
  for (const [tab, first, side] of [
    ["now", "installer: tests", 1],
    ["needs", "Release 2.4.0?", -1],
  ] as const) {
    go(host, `tab-${tab}`);
    const frames = await film(host, () => {
      const row = all(host.draw("ses_a")).find(({ props }) => props.key?.startsWith("slot-"))!;
      expect(shown(host)).toStartWith(first);
      return { x: row.props.offset?.x ?? 0, seen: row.props.opacity ?? 1 };
    });
    expect(frames[0]).toEqual({ x: 18 * side, seen: 0.6 });
    expect(isRising(frames.map(({ x }) => -x * side))).toBe(true);
    expect(isRising(frames.map(({ seen }) => seen))).toBe(true);
    expect(frames.at(-1)).toEqual({ x: 0, seen: 1 });
  }
});

test("Given a refresh, When a question comes, Then its row makes its room little by little and is lit for a moment; when it goes, it fades where it was and the gap closes", async () => {
  const host = await stepped();
  const slot = () => keyed(host.draw("ses_a"), "slot-c9b2c3d4e5f6");
  const lit = () => slot() && all(slot()).some(({ props }) => props.key === "new");
  await turn(host, dataOf({ needsYou: MORE }));
  const comes = await film(host, () => slot().props.h as number | undefined);
  expect(comes[0]).toBe(0);
  expect(isRising(comes.filter((high) => high !== undefined))).toBe(true);
  expect(comes.length).toBeGreaterThan(20);
  expect(comes.at(-1)).toBeUndefined();
  expect(lit()).toBe(true);
  host.pass(1);
  expect(lit()).toBe(false);
  // The others were there and are not lit.
  await turn(host, dataOf());
  const going = await film(host, () => {
    const row = slot();
    return row && [row.props.h, row.children[0].props.opacity, row.children[0].props.pin.bottom];
  });
  const there = going.filter(Boolean);
  expect(there[0]).toEqual([49, 1, 0]);
  expect(isRising(there.map(([high]) => -high))).toBe(true);
  expect(there.at(-1)![1]).toBe(0);
  expect(going.at(-1)).toBeUndefined();
  expect(shown(host)).toStartWith("Release 2.4.0?");
});

test("Given a row whose field is open, When a refresh has it no more, Then it stays with its field until that is closed, and goes then", async () => {
  const host = await stepped();
  go(host, `reply-${ASK}`);
  host.editor.text = "half a sentence";
  await turn(host, dataOf({ needsYou: FULL.needsYou.slice(1) }));
  await film(host, () => 0);
  expect(shown(host)).toStartWith("Release 2.4.0?");
  expect([host.field.open, host.editor.text]).toEqual([true, "half a sentence"]);
  // In its place: it does not go up the list under the person's hands.
  const order = () =>
    all(host.draw("ses_a")).flatMap(({ props }) => (props.role === "listitem" ? [props.key] : []));
  const second = await stepped();
  go(second, "reply-b1b2c3d4e5f6");
  second.editor.text = "half a sentence";
  await turn(second, dataOf({ needsYou: FULL.needsYou.slice(0, 1) }));
  await film(second, () => 0);
  expect(shown(second)).toMatch(/^Release 2\.4\.0\? .*Change the lab password \| Already/u);
  // Closed with words in it, the row stays with them; without any it goes.
  host.field.open = false;
  host.draw("ses_a");
  await film(host, () => 0);
  expect(shown(host)).toStartWith("Release 2.4.0? | Already answered elsewhere");
  go(host, `reply-${ASK}`);
  expect(host.editor.text).toBe("half a sentence");
  host.draw("ses_a");
  host.editor.text = "";
  host.field.open = false;
  host.draw("ses_a");
  await film(host, () => 0);
  expect(order()).toEqual(["item-b1b2c3d4e5f6"]);
});

test("Given a number beside a tab, When it changes, Then the old one leaves upwards for more and downwards for less, and the new one is lit for a moment", async () => {
  const host = await stepped();
  const number = () =>
    all(keyed(host.draw("ses_a"), "tab-needs")).find(({ props }) => props.key === "number")!;
  for (const [more, count, way] of [
    [{ needsYou: MORE }, "3", -1],
    [{}, "2", 1],
  ] as const) {
    await turn(host, dataOf(more));
    const frames = await film(host, () =>
      number().children.map(({ props }) => props.offset?.y ?? 0),
    );
    const old = frames.filter((each) => each.length > 1).map(([y]) => y * way);
    expect(old.length).toBeGreaterThan(10);
    expect(Math.max(...old)).toBeGreaterThan(14);
    expect(frames[0][1] * way).toBe(-16);
    const [now] = number().children;
    expect([now.children[0].text, now.children[0].props.color]).toEqual([count, "text-chrome"]);
    host.pass(1);
    expect(number().children[0].children[0].props.color).toBe("text-muted");
  }
});

test("Given a question, When the person agrees and takes it back, Then the ring, the line through the words and the buttons go over into the new state in place", async () => {
  const host = await stepped();
  const row = () => keyed(host.draw("ses_a"), `item-${ASK}`);
  const struck = (): number => {
    const words = all(row()).find(({ props }) => props.key === "over");
    return words
      ? words.parts!.reduce((sum, { text, strike }) => sum + (strike ? text.length : 0), 0)
      : 0;
  };
  const cell = () => all(row()).find(({ props }) => props.key === "back")!.props;
  press(host.draw("ses_a"), "Agree");
  const agreed = await film(host, () => ({ line: struck(), button: cell().opacity ?? 1 }));
  expect(isRising(agreed.map(({ line }) => line))).toBe(true);
  expect(new Set(agreed.map(({ line }) => line)).size).toBeGreaterThan(8);
  expect(agreed.at(-1)).toEqual({ line: "Release 2.4.0?".length, button: 1 });
  expect(agreed[0].button).toBe(0);
  press(host.draw("ses_a"), "Take back");
  const back = await film(host, struck);
  expect(isRising(back.map((line) => -line))).toBe(true);
  expect([back[0], back.at(-1)]).toEqual(["Release 2.4.0?".length, 0]);
});

test("Given the small bar, Then the next text comes from below within a tab and from the side for another one, the light with it, and at the end it goes to what it rests on", async () => {
  const host = await stepped(SHORT(), { small: true });
  const ways: string[] = [];
  let before = rolls(host)[0];
  for (let nth = 0; nth < 5; nth += 1) {
    host.pass(4);
    const text = keyed(host.draw("ses_a"), "roll").children.find(({ props }) =>
      props.key?.startsWith("text"),
    )!;
    const { x, y } = text.props.offset;
    const [tab] = rolls(host);
    const isLit = all(host.draw("ses_a")).some(({ props }) => props.key === "moving");
    expect(isLit).toBe(tab !== before);
    ways.push(`${before} ${tab} ${x} ${y}`);
    before = tab;
    await film(host, () => 0);
  }
  const round = [
    "needs now 30 0",
    "now news 30 0",
    "news news 0 14",
    "news news 0 14",
    "news needs -30 0",
  ];
  expect(ways).toEqual(round);
});

test("Given reduced motion, Then no frame is asked for, whatever changes", async () => {
  const host = await stepped();
  host.is.reduced = true;
  void host.fire("reduced", true);
  await host.frame();
  const ways = [
    () => go(host, "tab-now"),
    () => turn(host, dataOf({ needsYou: MORE })),
    () => go(host, "tab-needs"),
    () => press(host.draw("ses_a"), "Agree"),
    () => press(host.draw("ses_a"), "Take back"),
    () => turn(host, dataOf()),
    () => go(host, "size"),
    () => go(host, "size"),
  ];
  for (const way of ways) {
    await way();
    host.draw("ses_a");
    expect(await host.frame()).toBe(false);
    for (const { props } of all(host.draw("ses_a")).filter((node) => !goes(node)))
      if (props.key !== "gone")
        expect([props.offset, props.scale, props.loop]).toEqual([undefined, undefined, undefined]);
  }
});

/** The app says that the texts of `item` have `over` more lines than are shown, or 0: they fit. */
const cutIn = (host: Host, item: string, over: number): void => {
  for (const { props } of all(keyed(host.draw("ses_a"), `item-${item}`)))
    if (props.key?.startsWith("fits-"))
      props.onScroll({ maxY: 4000 - 1 + 18 * (Number(props.key.split("-")[1]) + over) });
};
/** Up to how many lines each text under the row's sign shows; "whole": all it has. */
const linesIn = (host: Host, item: string) =>
  readable(keyed(host.draw("ses_a"), `item-${item}`)).flatMap(({ text, props }) =>
    text && ["text", "over", "advice", "note"].includes(props.key)
      ? [props.maxLines ?? "whole"]
      : [],
  );

test("Given a question, Then it has up to three lines and its recommendation up to two, after a quiet word that says so, and an opened text looks as before", () => {
  const text = "Which color for the chart, ".repeat(12).trim();
  const host = themed(dataOf({ needsYou: [{ ...FULL.needsYou[0], text }, FULL.needsYou[1]] }));
  const row = () => keyed(host.draw("ses_a"), `item-${ASK}`);
  const looks = () =>
    ["text", "advice"].map((key) => {
      const { props, parts = [] } = keyed(row(), key);
      const { maxLines: _lines, ...look } = props;
      return [look, parts.map((part) => (part as { color?: string }).color)];
    });
  expect(["text", "advice"].map((key) => keyed(row(), key).props.maxLines)).toEqual([3, 2]);
  const { parts, props } = keyed(row(), "advice");
  expect(parts!.map((part) => part.text.trimEnd())).toEqual(["Recommended:", "yes, today"]);
  expect((parts![0] as { color?: string }).color).not.toBe(props.color);
  expect(keyed(row(), "text").props).toMatchObject({ weight: "medium", color: "text-chrome" });
  const closed = looks();
  cutIn(host, ASK, 1);
  go(host, `more-${ASK}`);
  expect(linesIn(host, ASK)).toEqual(["whole", "whole"]);
  expect(looks()).toEqual(closed);
  // What may be no question does not stand out.
  const guess = keyed(host.draw("ses_a"), "item-b1b2c3d4e5f6");
  expect(keyed(guess, "text").props.weight).toBeUndefined();
  expect(shown(host)).toContain("Maybe not a question for you");
});

test("Given any text of a row, Then spaces after it keep the app from moving words to the next line, and nobody gets them", async () => {
  const host = big();
  const drawn = () =>
    all(keyed(host.draw("ses_a"), `item-${ASK}`)).filter(
      ({ props }) => props.wrap === true && props.w === "full",
    );
  // The two that are seen, and an unseen copy of each that tells how long it is.
  expect(drawn()).toHaveLength(4);
  for (const { text } of drawn()) expect(text).toMatch(/\S {160}$/u);
  press(host.draw("ses_a"), "Agree");
  await settle(host);
  expect(struckIn(host)).toEqual(["Release 2.4.0?"]);
  expect(JSON.stringify(host.did)).not.toContain("  ");
});

test("Given a list longer than its room, Then its lower edge fades as long as there is more below", () => {
  const host = big();
  const fades = () => all(host.draw("ses_a")).some(({ props }) => props.key === "bottom");
  /** The app tells how high the list is. */
  const isHigh = (high: number) =>
    all(host.draw("ses_a"))
      .find(({ props }) => props.key?.startsWith("long-"))!
      .props.onScroll({ maxY: 4000 - high });
  const scroll = (y: number) => keyed(host.draw("ses_a"), "scroll").props.onScroll({ y });
  host.size({ height: 1200 });
  isHigh(300);
  expect(fades()).toBe(false);
  isHigh(500);
  expect(fades()).toBe(true);
  scroll(100);
  expect(fades()).toBe(true);
  scroll(166);
  expect(fades()).toBe(false);
  scroll(0);
  expect(fades()).toBe(true);
  // Another tab begins at its top.
  go(host, "tab-now");
  isHigh(100);
  expect(fades()).toBe(false);
});

test("Given texts longer than their lines, in any tab, Then Show more is there only where something is cut; it opens in place, stays open over a refresh, and is closed after a restart", async () => {
  const text = "Which color for the chart, ".repeat(9).trim();
  const long = { needsYou: [{ ...FULL.needsYou[0], text, recommend: text.slice(0, 150) }] };
  const saved = {};
  const host = big(dataOf(long), saved);
  expect([shown(host).includes("Show more"), linesIn(host, ASK)]).toEqual([false, [3, 2]]);
  cutIn(host, ASK, 2);
  expect(shown(host)).toContain("Show more");
  go(host, `more-${ASK}`);
  // The whole text is in the data.
  expect(shown(host)).toStartWith(
    `${text} | Recommended: ${text.slice(0, 150)} | Show less | Agree`,
  );
  expect(linesIn(host, ASK)).toEqual(["whole", "whole"]);
  await turn(host, dataOf({ ...long, running: [] }));
  await settle(host);
  expect(linesIn(host, ASK)).toEqual(["whole", "whole"]);
  go(host, `more-${ASK}`);
  expect(linesIn(host, ASK)).toEqual([3, 2]);
  // A window that is wide enough needs no button.
  cutIn(host, ASK, 0);
  expect(shown(host)).not.toContain("Show more");
  go(host, `size`);
  go(host, `size`);
  cutIn(host, ASK, 2);
  go(host, `more-${ASK}`);
  const again = big(dataOf(long), saved);
  expect(linesIn(again, ASK)).toEqual([3, 2]);
  // In another tab too.
  const { workitCatchUp: more } = dataOf(long);
  more.tabs[1].items[0].text = text;
  const other = big({ workitCatchUp: more });
  go(other, "tab-now");
  cutIn(other, "r1", 1);
  go(other, "more-r1");
  expect(linesIn(other, "r1")).toEqual(["whole"]);
});

test("Given any order of windows, side panels, tabs, sessions, folding and opened texts, Then exactly what is cut has its Show more", () => {
  const long = "Which color for the chart, ".repeat(9).trim();
  /** Cut only in a narrow window with a side panel. */
  const middle = "Which name for the report, ".repeat(5).trim();
  const [one, two] = FULL.needsYou;
  const needsYou = [
    { ...one, text: long, recommend: "yes" },
    { ...two, text: middle, piece: undefined },
  ];
  const host = big(dataOf({ needsYou }));
  host.message("ses_b", dataOf({ needsYou: needsYou.toReversed() }));
  let [session, width] = ["ses_a", 900];
  /** What the app's side panel takes: the window is as wide as before. */
  let side = 0;
  const rows = () => all(host.draw(session)).filter(({ props }) => props.role === "listitem");
  /** A text that stays is told each change; one that is drawn anew with a key it had is told nothing. */
  const told = new Map<string, number>();
  let there = new Set<string>();
  const tell = (): void => {
    // What it hears may draw another line.
    for (let round = 0; round < 2; round += 1) {
      const now = new Set<string>();
      for (const row of rows())
        for (const [nth, { props, children }] of all(row)
          .filter((node) => node.props.key?.startsWith("fits-"))
          .entries()) {
          const line = `${session}/${row.props.key}/${nth}/${props.key}`;
          const lines = Math.ceil((children[0].text!.trimEnd().length * 12) / (width - side));
          const maxY = lines * 18 + children[1].props.h - props.h;
          now.add(line);
          const isBack = told.has(line) && !there.has(line);
          const isSame = told.get(line) === maxY;
          told.set(line, maxY);
          if (!isBack && !isSame) props.onScroll({ maxY });
        }
      there = now;
    }
  };
  const has = (key: string): boolean =>
    all(host.draw(session)).some(({ props }) => props.key === key);
  const pressIn = (key: string): void =>
    void all(host.draw(session))
      .find(({ props }) => props.key === key)
      ?.props.onPress();
  const ways: [string, () => void][] = [
    ...[600, 900].map((next): [string, () => void] => [
      `${next}`,
      () => {
        width = next;
        // The rows hear of it before the part knows how wide the window is.
        tell();
        host.size({ width });
      },
    ]),
    ...["needs", "news"].map((tab): [string, () => void] => [tab, () => pressIn(`tab-${tab}`)]),
    ...["ses_a", "ses_b"].map((next): [string, () => void] => [next, () => void (session = next)]),
    ["side", () => void (side = side ? 0 : 300)],
    ["fold", () => pressIn("size")],
    [
      "open",
      () => {
        if (!has(`more-${ASK}`)) return;
        pressIn(`more-${ASK}`);
      },
    ],
  ];
  const roll = dice(7);
  const past: string[] = [];
  let seen = 0;
  tell();
  for (let step = 0; step < 4000; step += 1) {
    const [name, way] = ways[roll(ways.length)];
    past.push(name);
    way();
    tell();
    if (!has(`item-${ASK}`)) continue;
    seen += 1;
    const found = [has(`more-${ASK}`), has(`more-${two.item}`)];
    expect(found, `${width}: ${past.slice(-8).join(", ")}`).toEqual([true, width - side < 520]);
  }
  expect(seen).toBeGreaterThan(500);
  // As large to press as it was at the end of the line, and in no more room than its word.
  if (!has(`more-${ASK}`)) for (const key of ["size", "tab-needs"]) pressIn(key);
  const { h, my } = all(host.draw(session)).find(({ props }) => props.key === `more-${ASK}`)!.props;
  expect([h, h + 2 * my]).toEqual([24, 16]);
});

test("Given a row that gets longer, Then nothing at its right moves, and its new lines come out behind a clean edge, with the button under it", async () => {
  const host = await stepped();
  const row = () => keyed(host.draw("ses_a"), `item-${ASK}`);
  const fold = () => keyed(row(), "fold").props;
  const right = () => ["clear", "does"].map((key) => keyed(row(), key).props);
  const before = right();
  // All of it is on the first line, whatever is under that.
  expect(before[1]).toMatchObject({ h: 24, my: -3 });
  cutIn(host, ASK, 2);
  go(host, `more-${ASK}`);
  const frames: (number | undefined)[] = [];
  host.draw("ses_a");
  frames.push(fold().h);
  tellSizes(host, () => 97);
  for (let nth = 0; nth < 60 && fold().h !== undefined; nth += 1) {
    expect(fold().clip).toBe(true);
    expect(keyed(row(), "all").props.pin.top).toBe(0);
    // Not under the edge: it goes down with it.
    expect(all(keyed(row(), "fold")).some(({ props }) => props.key === `more-${ASK}`)).toBe(false);
    await host.frame();
    frames.push(fold().h);
  }
  expect(frames[0]).toBe(49);
  expect(isRising(frames.filter((high) => high !== undefined))).toBe(true);
  expect(frames.at(-1)).toBeUndefined();
  // About a third of a second.
  expect(frames.length / 60).toBeGreaterThan(0.2);
  expect(frames.length / 60).toBeLessThan(0.45);
  expect(right()).toEqual(before);
  // Closed again, the long text stays until the edge is over it.
  go(host, `more-${ASK}`);
  const back: [number | undefined, string[]][] = [];
  for (let nth = 0; nth < 60 && (nth === 0 || fold().h !== undefined); nth += 1) {
    back.push([fold().h, linesIn(host, ASK)]);
    tellSizes(host, () => 49);
    await host.frame();
  }
  expect(back[0]).toEqual([97, ["whole", "whole"]]);
  expect(isRising(back.map(([high]) => -(high ?? 49)))).toBe(true);
  expect(back.filter(([high]) => high! > 50).every(([, lines]) => lines[0] === "whole")).toBe(true);
  expect(linesIn(host, ASK)).toEqual([3, 2]);
});

test("Given rows of any tab, Then a row has room only for what is its own, lined up from the right edge", async () => {
  const host = big(panelOf({ expired: EARLIER }));
  go(host, "item-hidden");
  await settle(host);
  const parts = (id: string): string[] =>
    keyed(host.draw("ses_a"), `item-${id}`).children.flatMap(({ props }) =>
      ["clear", "time", "does", "ends"].includes(props.key) ? [props.key] : [],
    );
  const earlier = "earlier-e1b2c3d4e5f6";
  // No question gives room for a time that only the earlier ones have.
  expect([parts(ASK), parts(earlier)]).toEqual([
    ["clear", "does"],
    ["clear", "time", "does"],
  ]);
  // The longer names of the rows inside another take nothing from the questions.
  const [own, inner] = [roomIn(host, ASK)[0], roomIn(host, earlier)[0]];
  expect(own).toBe("Agree/Reply/Done");
  expect(inner).toBe("Still open/Reply/Done");
  const main = keyed(keyed(host.draw("ses_a"), `item-${ASK}`), "cell-main").props;
  expect(main.minW).toBe(76);
  for (const width of [420, 560, 740, 1000]) {
    host.size({ width });
    const row = keyed(host.draw("ses_a"), `item-${ASK}`);
    expect(keyed(row, "clear").props.w).toBeLessThanOrEqual(18);
    expect(keyed(row, "says").props).toMatchObject({ grow: 1, shrink: true, minW: 0 });
  }
  // Narrow, the text has the room of the time too.
  host.size({ width: 420 });
  expect(parts(earlier)).toEqual(["clear", "does"]);
});

test("Given rows without buttons, Then times, numbers and arrows have a column each, kept free only behind something of the row's own", () => {
  const [one, two] = FULL.running as unknown as Record<string, unknown>[];
  const endsIn = (host: Host, id: string) =>
    all(keyed(host.draw("ses_a"), `item-${id}`)).flatMap(({ props, children }) => {
      if (!props.key?.startsWith("end-")) return [];
      if (props.key === "end-arrow") return [`arrow ${children.length}`];
      const [names, own] = children;
      const said = own ? texts(own).join("") : "-";
      return [`${props.key} ${names.children.map(({ text }) => text).join("/")}: ${said}`];
    });
  const host = big(
    dataOf({ needsYou: [], running: [{ ...one, helper: "ses_child" }, two] }, REQUESTS),
  );
  go(host, "tab-now");
  const [time, link] = ["end-time 40 min/4 min", "end-link #12/#11"];
  expect(endsIn(host, "r1")).toEqual([`${time}: 40 min`, `${link}: -`, "arrow 1"]);
  expect(endsIn(host, "r2")).toEqual([`${time}: 4 min`, `${link}: #12`, "arrow 0"]);
  expect(endsIn(host, "t")).toEqual([`${link}: #11`, "arrow 0"]);
  // No row of these has a link or an arrow.
  go(host, "tab-requests");
  expect(endsIn(host, "w2")).toEqual(["end-time In review/Not started/Released/Merged: In review"]);
  go(host, "tab-news");
  expect(endsIn(host, "pr-5")).toEqual(["end-link 2.3.0/#5: #5"]);
});

test("Given a question that was asked before, Then it is quiet until the pointer or the keyboard is in its row, and nothing in it moves then", async () => {
  const host = big(panelOf({ needsYou: FULL.needsYou, expired: EARLIER }));
  go(host, "item-hidden");
  await settle(host);
  const row = keyed(host.draw("ses_a"), "item-earlier-e1b2c3d4e5f6");
  const lit = all(row).filter(
    ({ props }) => props.revealOnHover === true && props.key !== "underline",
  );
  // Only what lies in the place of something else shows then.
  expect(lit).toHaveLength(2);
  for (const { props } of lit) expect(props.pin).toEqual({ left: 0, right: 0, top: 0, bottom: 0 });
  expect(keyed(row, "text").props.hoverGroupColor).toBe("text-chrome");
  const open = keyed(host.draw("ses_a"), `item-${ASK}`);
  expect(
    all(open)
      .filter(({ props }) => props.revealOnHover === true)
      .map(({ props }) => props.key),
  ).toEqual(["underline"]);
  expect(keyed(open, "text").props).toMatchObject({ color: "text-chrome" });
});

test("Given a theme whose quiet text is too faint, Then small text is made as strong as it takes to be read, in light and dark", async () => {
  const light = {
    "text-chrome": "#111111ff",
    "text-muted": "#8c8fa1ff",
    "text-faint": "#bcc0ccff",
  };
  const dark = { "text-chrome": "#ffffffff", "text-muted": "#6c7086ff", "text-faint": "#45475aff" };
  const lightOf = (color: string): number => {
    const parts = [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16) / 255);
    const [red, green, blue] = parts.map((part) =>
      part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4,
    );
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  for (const [colors, ground, isDark] of [
    [light, "#eff1f5ff", false],
    [dark, "#1e1e2eff", true],
  ] as const) {
    const host = app();
    host.services.Theme = {
      Current: () => ({ id: "faint" }),
      IsDark: () => isDark,
      Resolve: (name: string) => (colors as Record<string, string>)[name] ?? ground,
    };
    host.message("ses_a", panelOf({ needsYou: FULL.needsYou, expired: EARLIER }));
    go(host, "item-hidden");
    await settle(host);
    const row = keyed(host.draw("ses_a"), "item-earlier-e1b2c3d4e5f6");
    const inks = [keyed(row, "text"), keyed(row, "meta"), keyed(row, "rests").children[0]];
    for (const { props } of inks) {
      const [one, other] = [lightOf(props.color), lightOf(ground)].toSorted((a, b) => b - a);
      expect((one + 0.05) / (other + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
  }
});

test("Given a helper at work, When its row is pressed, Then its chat opens; a row without a chat does nothing and does not light up", () => {
  const [first, second] = FULL.running as unknown as Record<string, unknown>[];
  const host = big(dataOf({ needsYou: [], running: [{ ...first, helper: "ses_child" }, second] }));
  const row = (id: string) => keyed(host.draw("ses_a"), `item-${id}`);
  expect(row("r1").props).toMatchObject({ hover: "surface-hover", cursor: "pointer" });
  // The keyboard stops at its arrow: a row that took it would keep it from the buttons inside.
  expect(row("r1").props.focusable).toBeUndefined();
  expect(keyed(row("r1"), "opens-r1").props).toMatchObject({
    role: "button",
    focusable: true,
    label: "installer: tests. Open its chat",
  });
  keyed(row("r1"), "opens-r1").props.onPress();
  expect(host.did.splice(0)).toEqual([["tab", { sessionId: "ses_child" }]]);
  expect(all(row("r1")).some(({ props }) => props.name === "go")).toBe(true);
  row("r1").props.onPress();
  expect(host.did).toEqual([["tab", { sessionId: "ses_child" }]]);
  expect([row("r2").props.hover, row("r2").props.onPress]).toEqual([undefined, undefined]);
  expect(keyed(row("r2"), "opens-r2")).toBeUndefined();
  expect(all(row("r2")).some(({ props }) => props.name === "go")).toBe(false);
});

const EARLIER = [
  {
    item: "e1b2c3d4e5f6",
    text: "Which font?",
    recommend: "Inter",
    via: "list",
    answered: true,
    at: ago(300),
    session: "ses_a",
  },
  {
    item: "e2b2c3d4e5f6",
    text: "a piece of a sentence?",
    via: "text",
    answered: true,
    at: ago(200),
    session: "ses_a",
  },
  {
    item: "e3b2c3d4e5f6",
    text: "Which port?",
    via: "tool",
    answered: true,
    at: ago(100),
    session: "ses_a",
  },
  { item: "e4b2c3d4e5f6", text: "Which guess?", via: "text", at: ago(90), session: "ses_a" },
];
const panelOf = (more: State) =>
  panelData(root, { state: { ...FULL, ...more } as CatchUp, locale: "en", here: "ses_a" })!;

test("Given any language, Then a time of another day is a short date, and the recommendation has its label", () => {
  const due = { ...FULL.needsYou[1], session: "ses_a", due: ago(-60) };
  const old = { ...EARLIER[0], at: ago(3 * 24 * 60) };
  for (const [locale, day, label] of [
    ["en", "Mar 1", "Recommended"],
    ["es", "1 mar", "Recomendación"],
    ["pt", "1 mar", "Recomendação"],
  ]) {
    const { workitCatchUp: data } = panelData(root, {
      state: { ...FULL, needsYou: [FULL.needsYou[0], due], expired: [old] } as unknown as CatchUp,
      locale,
      here: "ses_a",
    })!;
    expect(data.words.recommended).toBe(label);
    const rows = data.tabs.flatMap(({ items }) =>
      items.flatMap((item) => [item, ...(item.inside ?? [])]),
    );
    expect(rows.find(({ id }) => id === `earlier-${old.item}`)!.meta).toBe(day);
  }
});

test("Given questions that the agent did not ask again, Then a press unfolds only those it had listed, the newest first, with a button that opens one again and one that ends it", async () => {
  const host = big(panelOf({ needsYou: [], expired: EARLIER }));
  go(host, "tab-needs");
  const hidden = () => keyed(host.draw("ses_a"), "item-hidden").props;
  expect(shown(host)).toStartWith(
    "Nothing needs you | 2 earlier questions, not asked again | Needs you",
  );
  expect(hidden().hover).toBe("surface-hover");
  hidden().onPress();
  await settle(host);
  expect(shown(host)).toMatch(
    /^Nothing needs you \| 2 earlier questions, not asked again \| Which port\? \| [\w: ]+ \| Still open \| Done \| Which font\? \| Recommended: Inter \| [\w: ]+ \| Still open \| Done \| Needs you \| Now/u,
  );
  expect(buttonsIn(host, "earlier-e3b2c3d4e5f6")).toEqual(["quiet Still open", "link Done"]);
  // It stays unfolded over a refresh, and is not lit.
  await turn(host, panelOf({ needsYou: [], expired: EARLIER, running: [] }));
  expect(shown(host)).toContain("Which font?");
  expect(all(host.draw("ses_a")).some(({ props }) => props.key === "new")).toBe(false);
  // Nothing writes but the press, and once.
  expect(host.server.asked.filter((call) => (call as unknown[])[1] === "mark")).toEqual([]);
  host.server.mark = { saved: true };
  host.server.answer = panelOf({
    needsYou: [{ ...EARLIER[2], answered: undefined }],
    expired: EARLIER.slice(0, 1),
    running: [],
  });
  press(keyed(host.draw("ses_a"), "item-earlier-e3b2c3d4e5f6"), "Still open");
  press(keyed(host.draw("ses_a"), "item-earlier-e3b2c3d4e5f6"), "Still open");
  await settle(host);
  expect(host.server.asked.filter((call) => (call as unknown[])[1] === "mark")).toEqual([
    [
      "workit",
      "mark",
      { sessionID: "ses_a", item: "e3b2c3d4e5f6", how: "open" },
      { directory: "/work" },
    ],
  ]);
  expect(shown(host)).toStartWith("Which port? | Reply | 1 earlier question, not asked again");
  expect(host.did).toEqual([]);
  // Not saved: the person hears it, and the row stays.
  host.server.mark = { saved: false };
  press(keyed(host.draw("ses_a"), "item-earlier-e1b2c3d4e5f6"), "Done");
  await settle(host);
  expect(host.did).toEqual([["toast", "Workit could not save that. Nothing changed."]]);
  expect(shown(host)).toContain("Which font?");
});

test("Given rows that a press unfolds and folds, Then one edge goes over all of them, so that in no frame two lie over each other, and none fades or is lit", async () => {
  const host = await stepped(panelOf({ needsYou: [], expired: EARLIER }));
  go(host, "tab-needs");
  await film(host, () => 0);
  const inside = ["earlier-e3b2c3d4e5f6", "earlier-e1b2c3d4e5f6"];
  const rows = () => inside.map((id) => keyed(host.draw("ses_a"), `slot-${id}`)).filter(Boolean);
  const heights = () =>
    rows().map(({ props, children }) => {
      if (props.h === undefined) return 49;
      const [row] = children;
      expect([props.clip, row.props.pin.top, row.props.opacity]).toEqual([true, 0, undefined]);
      return props.h as number;
    });
  /** The second one shows only when the first is there as a whole. */
  const inOrder = ([first, second]: number[]) =>
    first === undefined || second === 0 || first === 49;
  for (const way of [1, -1]) {
    keyed(host.draw("ses_a"), "item-hidden").props.onPress();
    const frames = await film(host, heights);
    expect(frames.every(inOrder)).toBe(true);
    const sums = frames.map((each) => way * each.reduce((sum, high) => sum + high, 0));
    expect([isRising(sums), new Set(sums).size > 15]).toEqual([true, true]);
    expect(rows()).toHaveLength(way > 0 ? 2 : 0);
  }
});

test("Given a wrong Done, or Later, Then the row stays in its place, struck through, with Take back, which writes the reopening; the person's next message or another session ends that", async () => {
  const [font, , port] = EARLIER;
  const own = { ...FULL.needsYou[0], session: "ses_a", due: ago(-60) };
  const marks = (host: Host) =>
    host.server.asked.flatMap((call) => {
      const [, name, input] = call as [string, string, { item: string; how: string }];
      return name === "mark" ? [`${input.how} ${input.item}`] : [];
    });
  const order = (host: Host) =>
    all(host.draw("ses_a")).flatMap(({ props }) => (props.role === "listitem" ? [props.key] : []));
  const unfolded = async () => {
    const host = big(panelOf({ needsYou: [], expired: EARLIER }));
    go(host, "tab-needs");
    keyed(host.draw("ses_a"), "item-hidden").props.onPress();
    await settle(host);
    host.server.mark = { saved: true };
    host.server.answer = panelOf({ needsYou: [], expired: [font] });
    const places = order(host);
    press(keyed(host.draw("ses_a"), `item-earlier-${port.item}`), "Done");
    await settle(host);
    await settle(host);
    expect(order(host)).toEqual(places);
    expect(buttonsIn(host, `earlier-${port.item}`)).toEqual(["link Take back"]);
    expect(signIn(host, `earlier-${port.item}`)).toBe(FULL_SIGN);
    expect(shown(host)).toContain("1 earlier question, not asked again");
    return host;
  };
  const host = await unfolded();
  // Over a refresh too.
  await turn(host, panelOf({ needsYou: [], expired: [font], running: [] }));
  expect(buttonsIn(host, `earlier-${port.item}`)).toEqual(["link Take back"]);
  host.server.answer = panelOf({ needsYou: [{ ...port, answered: undefined }], expired: [font] });
  press(keyed(host.draw("ses_a"), `item-earlier-${port.item}`), "Take back");
  await settle(host);
  await settle(host);
  expect(marks(host)).toEqual([`done ${port.item}`, `undo ${port.item}`]);
  expect(shown(host)).toStartWith("Which port? | Reply | 1 earlier question");
  expect(keyed(host.draw("ses_a"), `item-earlier-${port.item}`)).toBeUndefined();

  for (const end of [
    (each: Host) => each.fire("submitted", { sessionId: "ses_a" }),
    (each: Host) => enqueue(each, []),
    async (each: Host) => {
      await each.fire("route", { kind: "session", sessionId: "ses_b" });
      await each.fire("route", { kind: "session", sessionId: "ses_a" });
    },
  ]) {
    const each = await unfolded();
    await end(each);
    await settle(each);
    expect(shown(each)).not.toContain("Which port?");
  }

  // The last one of its tab: the tab stays, and the bar too.
  const last = big(panelOf({ ...NONE, needsYou: [own] }));
  last.server.mark = { saved: true };
  last.server.answer = panelOf(NONE);
  press(last.draw("ses_a"), "Later");
  await settle(last);
  await settle(last);
  expect(shown(last)).toStartWith(
    "Release 2.4.0? | Recommended: yes, today | Take back | Needs you | Now",
  );
  expect(marks(last)).toEqual([`later ${ASK}`]);
});

test("Given what another session asked, or no session at all, Then nothing of it can be written from here", () => {
  const other = EARLIER.map((ask) => ({ ...ask, session: "ses_b" }));
  for (const data of [panelOf({ expired: other }), dataOf({ expired: EARLIER })]) {
    const hidden = data.workitCatchUp.tabs[0].items.find(({ id }) => id === "hidden")!;
    expect(hidden.inside!.map(({ does }) => does)).toEqual([undefined, undefined]);
  }
});

test("Given something that the person said they do themselves, and that came back for its day, Then it has Done and Later in place of Agree and Reply; every other question keeps those", () => {
  const own = { ...FULL.needsYou[0], session: "ses_a", due: ago(-60) };
  const host = big(panelOf({ needsYou: [own, FULL.needsYou[1]] }));
  expect(buttonsIn(host, ASK)).toEqual(["raised Done", "link Later"]);
  expect(buttonsIn(host, "b1b2c3d4e5f6")).toEqual(["link Reply"]);
});

test("Given what a tidy-up noted, Then the notes are one closed row at the end, neither counted nor told, and a rule that waits for the person's word is a row of its own", async () => {
  const note = (at: number, kind: string) => ({
    item: `${at}1b2c3d4e5f6`,
    kind,
    text: `note ${at}`,
    isNew: true,
  });
  const noted = [note(1, "lesson"), note(2, "rule"), note(3, "wish")];
  const [news] = panelOf({ noted }).workitCatchUp.tabs.slice(2);
  expect([news.count, news.items.at(-1)!.text, news.items.at(-1)!.quiet]).toEqual([
    "5",
    "2 notes from this conversation",
    true,
  ]);
  expect(news.items.map(({ text }) => text)).toContain("note 2");
  expect(JSON.stringify(news.roll)).not.toMatch(/note [13]|notes/u);
  const host = big(panelOf({ noted }));
  go(host, "tab-news");
  expect(shown(host)).not.toContain("note 1");
  keyed(host.draw("ses_a"), "item-notes").props.onPress();
  await settle(host);
  expect(shown(host)).toContain("note 1 | Noted from the conversation: lesson | Drop");
  press(keyed(host.draw("ses_a"), "item-11b2c3d4e5f6"), "Drop");
  expect(host.did[0]).toEqual([
    "note",
    { title: "Drop · Workit", text: "note 1\nDrop this note: `workit catch-up --done 11b2c3`" },
  ]);
  for (const [locale, one] of [
    ["en", "1 note from this conversation"],
    ["es", "1 nota de esta conversación"],
    ["pt", "1 nota desta conversa"],
  ])
    expect(tabsOf({ noted: noted.slice(0, 1) }, { locale }).tabs[2].items.at(-1)!.text).toBe(one);
});

test("Given an absence, Then the bar says that the person is back until they type again, since when they are away, and otherwise nothing", () => {
  const label = (more: State, gone?: { since: string; until: string | null }, locale = "en") =>
    personTabs(root, { ...FULL, ...more } as CatchUp, { locale, gone })!.away;
  const clock = (at: string) => new Date(at).toTimeString().slice(0, 5);
  expect(label({ typedAt: NOW })).toBe("Back after 1 h 40 min");
  expect(label({ typedAt: ago(-1) })).toBe("");
  expect(label({ away: null })).toBe("");
  const [since, until] = [ago(30), ago(-20)];
  expect(label({}, { since, until: null })).toBe(`Away since ${clock(since)}`);
  expect(label({ away: null }, { since, until })).toBe(
    `Away since ${clock(since)}, until ${clock(until)}`,
  );
  expect(label({}, { since, until }, "es")).toBe(
    `Fuera desde las ${clock(since)}, hasta las ${clock(until)}`,
  );
  // Named with its day when that is not today, and an end that is over is left out.
  const [before, later] = [ago(24 * 60), ago(-24 * 60)];
  expect(label({}, { since: before, until: ago(60) })).toBe(
    `Away since yesterday, ${clock(before)}`,
  );
  expect(label({}, { since: before, until: later }, "es")).toBe(
    `Fuera desde ayer a las ${clock(before)}, hasta mañana a las ${clock(later)}`,
  );
  expect(label({}, { since: before, until: later }, "pt")).toBe(
    `Fora desde ontem às ${clock(before)}, até amanhã às ${clock(later)}`,
  );
  const old = ago(3 * 24 * 60);
  expect(label({}, { since: old, until: null })).toMatch(/^Away since 2026-03-01, \d\d:\d\d$/u);
  expect(label({}, { since, until }, "pt")).toBe(
    `Fora desde as ${clock(since)}, até as ${clock(until)}`,
  );
});

const LONG = "a sentence that goes on ".repeat(8).trim();
const SHORT = () =>
  dataOf({ needsYou: FULL.needsYou.slice(1), running: [], trouble: [], decided: [], noted: [] });
const LONG_FIRST = () =>
  dataOf({
    ...NONE,
    needsYou: [LONG, "short"].map((text, at) => ({ item: `i${at}`, text, via: "list" })),
  });
/** The rolling text and the tab with the light. */
const rolls = (host: Host): [string, string] => {
  const drawn = host.draw("ses_a");
  const lit = all(drawn).find(
    ({ props, children }) =>
      props.key?.startsWith("tab-") && children[0]?.props.color === "text-chrome",
  )!;
  return [lit.props.key.slice(4), keyed(drawn, "roll").props.label];
};
/** The app tells how much of the text does not fit, and how wide its room is. */
const measure = (host: Host, over: number, width = 200): void => {
  const drawn = host.draw("ses_a");
  keyed(drawn, "room").props.onScroll({ maxX: 4000 - width });
  keyed(drawn, "roll")
    .children.find(({ props }) => props.key?.startsWith("text"))!
    .props.onScroll({ x: 0, maxX: over });
};
const moving = (host: Host): Node[] =>
  all(host.draw("ses_a")).filter(
    ({ props }) =>
      props.loop ||
      props.matched ||
      // A count comes with a roll only when it is another one.
      (!props.key?.startsWith("count-") && (props.enter ?? "none") !== "none"),
  );
const looped = (host: Host): string | undefined =>
  all(host.draw("ses_a")).find(({ props }) => props.loop)?.props.loop;

test("Given the small bar, Then the texts come one after the other for four seconds or more, the light at the tab of each, and then the bar rests on the question that waits", () => {
  const host = small(SHORT());
  const seen = [
    ["needs", "Change the lab password"],
    ["now", "Next: 2.4.0, then the storage work"],
    ["news", "2.3.0 is released"],
    ["news", "A table"],
    ["news", "A chart"],
  ] as [string, string][];
  for (const each of seen) {
    expect(rolls(host)).toEqual(each);
    host.pass(3.5);
    expect(rolls(host)).toEqual(each);
    host.pass(0.5);
  }
  expect(rolls(host)).toEqual(seen[0]);
  expect(host.did).toEqual([]);
});

test("Given the small bar, When a tab, the text or its button is pressed, Then the panel opens on that tab or on that of the text", () => {
  for (const [key, first] of [
    ["tab-news", "2.3.0 is released"],
    ["roll", "Next: 2.4.0"],
    ["size", "Next: 2.4.0"],
  ]) {
    const host = small(SHORT());
    host.pass(4);
    go(host, key);
    expect(shown(host), key).toStartWith(first);
  }
});

test("Given a text longer than its room, Then it stands, goes by once to its end, stands, and the next one comes", () => {
  const host = small(LONG_FIRST());
  measure(host, 800);
  expect(looped(host)).toBeUndefined();
  host.pass(1.4);
  // 80 points a second; the app counts in widths of a box of 100, and stops it itself.
  const [, seconds, across] = looped(host)!.split(":").map(Number);
  expect(seconds).toBeGreaterThan(10);
  expect(across).toBe(-8);
  host.pass(10);
  expect(looped(host)).toBeUndefined();
  expect(keyed(host.draw("ses_a"), "gone").props.offset.x).toBe(-800);
  host.pass(1.3);
  expect(rolls(host)[1]).toBe("short");
});

test("Given the pointer, a pause, a hidden window or one that is not the active one, Then the text stands where it is and no timer waits, and goes on afterwards", () => {
  const hover = (host: Host, entered: boolean): void =>
    keyed(host.draw("ses_a"), "panel").props.onHover({ entered });
  const halts: Record<string, [(host: Host) => unknown, (host: Host) => unknown]> = {
    pointer: [(host) => hover(host, true), (host) => hover(host, false)],
    pause: [
      (host) => press(host.draw("ses_a"), "Stop here"),
      (host) => press(host.draw("ses_a"), "Go on"),
    ],
    inactive: [
      (host) => host.fire("window-active", false),
      (host) => host.fire("window-active", true),
    ],
    hidden: [(host) => host.fire("visible", false), (host) => host.fire("visible", true)],
  };
  for (const [name, [stop, start]] of Object.entries(halts)) {
    const host = small(LONG_FIRST());
    measure(host, 800);
    host.pass(1.3 + 5);
    expect(looped(host), name).toBeDefined();
    stop(host);
    expect(host.waits(), name).toBe(0);
    expect(looped(host), name).toBeUndefined();
    // About half of the way after half of the time.
    const { x } = keyed(host.draw("ses_a"), "gone").props.offset;
    expect(x, name).toBeLessThan(-300);
    expect(x, name).toBeGreaterThan(-500);
    host.pass(60);
    expect(keyed(host.draw("ses_a"), "gone").props.offset.x, name).toBe(x);
    start(host);
    host.pass(1.4);
    expect(looped(host), name).toBeDefined();
    host.pass(8);
    expect(rolls(host)[1], name).toBe("short");
  }
});

/** Two questions and something that runs, small; its first round is over. */
const rested = async (more: State = {}): Promise<Host> => {
  const host = small(dataOf({ ...NONE, ...more }));
  for (let nth = 0; nth < 12; nth += 1) host.pass(4);
  await settle(host);
  return host;
};
/** Nothing waits, and in a minute nothing is drawn or asked. */
const staysAtRest = async (host: Host): Promise<void> => {
  await settle(host);
  // What was new is lit for a moment.
  host.pass(1);
  await settle(host);
  const before = [host.drawn(), host.server.asked.length];
  expect(host.waits()).toBe(0);
  host.pass(60);
  await settle(host);
  expect([host.waits(), host.drawn(), host.server.asked.length]).toEqual([0, ...before]);
};
const [CHECK] = FULL.running;
const restText = (host: Host) => keyed(host.draw("ses_a"), "roll").props.label;

test("Given the small bar after its first round, Then it rests on a question that waits, else on what runs without its minutes, else on nothing, and for a minute no timer waits and nothing is drawn", async () => {
  for (const [more, text] of [
    [{ needsYou: FULL.needsYou, running: [CHECK] }, "Release 2.4.0?"],
    [{ running: [CHECK], decided: FULL.decided }, "installer: tests"],
    [{ decided: FULL.decided, trouble: FULL.trouble }, undefined],
    [{ needsYou: FULL.needsYou.slice(0, 1) }, "Release 2.4.0?"],
  ] as const) {
    const host = await rested(more);
    expect(restText(host)).toBe(text);
    await staysAtRest(host);
  }
  // A long one went by once and stands cut.
  const host = small(LONG_FIRST());
  measure(host, 40);
  host.pass(1.3);
  expect(looped(host)).toBeDefined();
  host.pass(1 + 1.3 + 4.1);
  expect(keyed(host.draw("ses_a"), "cut").props.fadeOut).toBe(true);
  await staysAtRest(host);
});

test("Given a small bar that rests, When something new comes, Then it is told at once and once, and the bar rests again; a time that went on or an answer tells nothing", async () => {
  const state = { needsYou: FULL.needsYou, running: [CHECK] };
  const host = await rested(state);
  await turn(host, dataOf({ ...NONE, ...state, decided: FULL.decided }));
  expect(rolls(host)).toEqual(["news", "Kept the old name"]);
  host.pass(4.1);
  expect(rolls(host)).toEqual(["needs", "Release 2.4.0?"]);
  await staysAtRest(host);
  const later = { ...CHECK, since: ago(55) };
  await turn(host, dataOf({ ...NONE, ...state, decided: FULL.decided, running: [later] }));
  expect(restText(host)).toBe("Release 2.4.0?");
  await staysAtRest(host);
  await turn(host, dataOf({ ...NONE, needsYou: FULL.needsYou.slice(1), running: [later] }));
  expect(restText(host)).toBe("Change the lab password");
  await staysAtRest(host);
});

test("Given more questions than the small bar takes, When a new one comes, Then it is told at once, stays among the texts, and an older one is never told as new", async () => {
  const ask = (nth: number) => ({
    item: `${nth}`.padStart(12, "a"),
    text: `Question ${nth}?`,
    via: "list",
  });
  const memory = { seen: null, bar: new Set<string>() };
  const send = (...ids: number[]) =>
    panelData(root, {
      state: { ...FULL, ...NONE, needsYou: ids.map(ask) } as unknown as CatchUp,
      locale: "en",
      here: "ses_a",
      memory,
    })!;
  const bar = (data: ReturnType<typeof send>) =>
    data.workitCatchUp.tabs[0].roll.map(({ text }) => text.match(/\d/u)![0]).join("");
  const host = small(send(1, 2, 3, 4, 5, 6));
  for (let nth = 0; nth < 7; nth += 1) host.pass(4.1);
  await settle(host);
  expect(rolls(host)[1]).toBe("Question 1?");
  const next = send(1, 2, 3, 4, 5, 6, 7);
  expect(bar(next)).toBe("123457");
  await turn(host, next);
  expect(rolls(host)[1]).toBe("Question 7?");
  host.pass(4.1);
  await staysAtRest(host);
  // For another window, and when one is answered or one more comes.
  expect(bar(send(1, 2, 3, 4, 5, 6, 7))).toBe("123457");
  expect(bar(send(1, 3, 4, 5, 6, 7))).toBe("13457");
  expect(bar(send(1, 3, 4, 5, 6, 7, 8))).toBe("134578");
  // Without a last send it is the first five.
  expect(bar(dataOf({ ...NONE, needsYou: [1, 2, 3, 4, 5, 6, 7].map(ask) }))).toBe("12345");
});

test("Given a small bar that rests, When something comes while nobody looks or the pointer is on it, Then it stands, and tells it afterwards", async () => {
  for (const [stop, start] of [
    ["window-active", "window-active"],
    ["visible", "visible"],
  ]) {
    const host = await rested({ needsYou: FULL.needsYou });
    const next = dataOf({ ...NONE, needsYou: FULL.needsYou, decided: FULL.decided });
    await host.fire(stop, false);
    host.server.answer = next;
    if (stop === "visible") await change(host);
    else await turn(host, next);
    host.pass(30);
    expect(restText(host)).toBe("Release 2.4.0?");
    await host.fire(start, true);
    await settle(host);
    host.pass(0.1);
    expect(rolls(host)).toEqual(["news", "Kept the old name"]);
    host.pass(4.1);
    await staysAtRest(host);
  }
});

test("Given a small bar that rests, When its button is pressed, Then all of them come once more, and it rests again", async () => {
  const host = await rested({ needsYou: FULL.needsYou, decided: FULL.decided });
  press(host.draw("ses_a"), "Go on");
  const seen: string[] = [];
  for (let nth = 0; nth < 3; nth += 1) {
    seen.push(rolls(host)[1]);
    host.pass(4.1);
  }
  expect(seen).toEqual(["Release 2.4.0?", "Change the lab password", "Kept the old name"]);
  await staysAtRest(host);
  // While they come it holds the text, as before.
  press(host.draw("ses_a"), "Go on");
  press(host.draw("ses_a"), "Stop here");
  host.pass(30);
  expect([host.waits(), rolls(host)[1]]).toEqual([0, "Release 2.4.0?"]);
});

test("Given reduced motion, Then a long text goes on by what is in view, and nothing moves, big or small", async () => {
  const host = small(LONG_FIRST());
  host.is.reduced = true;
  void host.fire("reduced", true);
  measure(host, 300, 200);
  const at: number[] = [];
  while (rolls(host)[1] !== "short") {
    expect(moving(host)).toEqual([]);
    at.push(-(keyed(host.draw("ses_a"), "gone")?.props.offset.x ?? 0));
    host.pass(1);
  }
  // Each step leaves something of the last one in view.
  expect([...new Set(at)]).toEqual([0, 160, 300]);
  go(host, "size");
  expect(moving(host)).toEqual([]);
  expect(keyed(host.draw("ses_a"), "frame").props.h).toBeUndefined();
});

test("Given the panel at rest, big or small, also after a change, Then nothing in it is turned, scaled or raised: every frame of the window pays for it, also those of a blinking caret", async () => {
  for (const host of [big(), small()])
    for (const more of [{}, { needsYou: [] }]) {
      await turn(host, dataOf(more));
      await rest(host);
      for (const { props } of all(host.draw("ses_a")))
        expect([props.rotate, props.scale, props.raise]).toEqual([undefined, undefined, undefined]);
    }
});

test("Given a request with a link to the issue tracker, Then it is there only when the configuration names that tracker", () => {
  const link = { label: "MU-1", url: "https://tracker.example/issue/MU-1", help: "Open" };
  const asked: PersonRequest[] = [{ id: "q", words: "A table", state: "asked", link }];
  const linkIn = () => tabsOf({}, { requests: asked }).tabs[1].items[0].link;
  expect(linkIn()).toBeUndefined();
  const config = mkdtempSync(path.join(os.tmpdir(), "wk-panel-config-"));
  const before = process.env.WORKIT_CONFIG_DIR;
  process.env.WORKIT_CONFIG_DIR = config;
  try {
    writeFileSync(
      path.join(config, "youtrack.json"),
      JSON.stringify({ baseUrl: "https://tracker.example" }),
    );
    expect(linkIn()).toEqual(link);
    const host = big(dataOf({}, asked));
    go(host, "tab-requests");
    keyed(host.draw("ses_a"), "link").props.onPress();
    expect(host.did).toEqual([["browser", link.url]]);
  } finally {
    if (before === undefined) delete process.env.WORKIT_CONFIG_DIR;
    else process.env.WORKIT_CONFIG_DIR = before;
    rmSync(config, { recursive: true, force: true });
  }
});

test("Given a bar that opens, folds or gets another tab, Then its height goes from the one it has to the one the app tells, and is the content's own afterwards", async () => {
  const host = small();
  const height = () => keyed(host.draw("ses_a"), "frame").props.h;
  /** The app tells the height of a box once: of the one that was there before it says nothing. */
  const told = new Set<string>();
  const tell = (high: number) => {
    const { key, onScroll } = all(host.draw("ses_a")).find(({ props }) =>
      props.key?.startsWith("tall-"),
    )!.props;
    if (!told.has(key)) onScroll({ maxY: 4000 - high });
    told.add(key);
  };
  expect(height()).toBeUndefined();
  go(host, "size");
  expect(height()).toBe(40);
  tell(148);
  await settle();
  expect(height()).toBeUndefined();
  go(host, "tab-now");
  expect(height()).toBe(148);
  // Without a word of the app it does not stay at the old height.
  host.pass(0.4);
  expect(height()).toBeUndefined();
  go(host, "size");
  expect(height()).toBe(148);
  expect(shown(host)).toContain("the chart | 4 min");
  await settle();
  expect(height()).toBeUndefined();
  expect(shown(host)).not.toContain("the chart | 4 min");
  // Opened again, it glides again.
  go(host, "size");
  expect(height()).toBe(40);
  tell(148);
  await settle();
  expect(height()).toBeUndefined();
});

test("Given the pointer on the panel, When it is made small under it, Then the text stands until the pointer goes", () => {
  const host = big(SHORT());
  keyed(host.draw("ses_a"), "panel").props.onHover({ entered: true });
  host.is.reduced = true;
  go(host, "size");
  host.pass(20);
  expect(rolls(host)[1]).toBe("Change the lab password");
  keyed(host.draw("ses_a"), "panel").props.onHover({ entered: false });
  host.pass(4);
  expect(rolls(host)[0]).toBe("now");
});

test("Given one text alone, Then no timer waits; a long one goes by once", () => {
  const alone = (text: string) =>
    small(dataOf({ ...NONE, needsYou: [{ item: "a", text, via: "list" }] }));
  const short = alone("x");
  short.pass(4.1);
  expect([short.waits(), rolls(short)[1]]).toEqual([0, "x"]);
  const host = alone(LONG);
  measure(host, 80);
  host.pass(1.4);
  expect(looped(host)).toBeDefined();
  host.pass(60);
  host.draw("ses_a");
  expect(host.waits()).toBe(0);
  expect(keyed(host.draw("ses_a"), "gone")).toBeUndefined();
});

test("Given a bar that is no longer drawn, or big, Then no timer goes on; small and drawn again it does", () => {
  const host = small(SHORT());
  keyed(host.draw("ses_a"), "panel").props.onHover({ entered: true });
  expect(host.waits()).toBe(0);
  // Another session, from under the pointer.
  host.draw("ses_b");
  host.draw("ses_a");
  expect(host.waits()).toBe(1);
  host.pass(20, "ses_b");
  expect(host.waits()).toBe(0);
  // The light moved meanwhile, for a moment.
  host.pass(1);
  expect(host.waits()).toBe(1);
  host.is.reduced = true;
  go(host, "size");
  expect(host.waits()).toBe(0);
});

test("Given a turn that ends, Then what is new comes and what was answered goes, the person reads on where they are, and an answer for an older panel is dropped", async () => {
  const host = small();
  host.pass(4);
  press(host.draw("ses_a"), "Stop here");
  expect(rolls(host)[1]).toBe("Change the lab password");
  await turn(host, dataOf({ needsYou: FULL.needsYou.slice(1), trouble: [] }));
  expect(rolls(host)[1]).toBe("Change the lab password");
  host.pass(1);
  expect(host.waits()).toBe(0);
  expect(shown(host)).toStartWith("Needs you | 1 | Now | 3");
  // The server part cannot tell: what is there stays.
  await turn(host, {});
  expect(shown(host)).toStartWith("Needs you | 1 | Now | 3");
  expect(host.server.asked.at(-1)).toEqual([
    "workit",
    "catchUp",
    { sessionID: "ses_a", left: true },
    { directory: "/work" },
  ]);
  host.server.answer = dataOf({ needsYou: [] });
  const answered = change(host);
  host.message("ses_a", dataOf());
  await answered;
  expect(shown(host)).toStartWith("Needs you | 2 |");
});

test("Given a panel older than half a minute, When the person opens it or another tab, Then it asks for the newest", async () => {
  const host = big();
  host.server.answer = dataOf({ running: [] });
  go(host, "tab-now");
  expect(host.server.asked).toEqual([]);
  host.pass(31);
  go(host, "tab-news");
  await settle();
  expect(shown(host)).toContain("Now | 2");
});

test("Given an app that starts again, When a session is opened, Then its bar comes back as it was left, small or big, without the person's doing; one with nothing to show has none", async () => {
  for (const isSmall of [true, false]) {
    const host = app({ small: isSmall });
    host.server.answer = dataOf();
    expect(host.draw("ses_a")).toBeNull();
    await settle();
    expect(shown(host).includes("Agree")).toBe(!isSmall);
    expect(shown(host)).toContain("Needs you | 2 |");
    expect(host.server.asked).toEqual([
      ["workit", "catchUp", { sessionID: "ses_a", left: true }, { directory: "/work" }],
    ]);
    expect(host.did).toEqual([]);
  }
  const empty = app();
  empty.server.answer = dataOf(NONE);
  empty.draw("ses_a");
  await settle();
  empty.pass(60);
  await settle();
  expect(empty.draw("ses_a")).toBeNull();
  expect(empty.server.asked).toHaveLength(1);
});

test("Given a server part that is not there yet at the start, Then it is asked again a few times and no more, and a panel that came meanwhile stays", async () => {
  const wait = async (host: Host): Promise<void> => {
    host.draw("ses_a");
    for (let round = 0; round < 8; round += 1) {
      await settle();
      host.pass(6);
    }
  };
  const never = app();
  await wait(never);
  expect(never.server.asked).toHaveLength(4);
  const late = app();
  late.draw("ses_a");
  await settle();
  late.server.answer = dataOf();
  await wait(late);
  expect(shown(late)).toContain("Needs you | 2 |");
  const other = app();
  other.draw("ses_a");
  await settle();
  other.message("ses_a", dataOf({ needsYou: [] }));
  other.server.answer = dataOf();
  await wait(other);
  expect(shown(other)).not.toContain("Release 2.4.0?");
});

test("Given no panel, When the person asks for it, Then the server part says what is open now and it shows big; without an answer a short notice says so", async () => {
  const host = app({ small: true });
  const [command] = host.commands;
  expect(command.slash.name).toBe("workit-catch-up");
  // A subagent's session has no message box, above which it would stand.
  expect(command.enabled()).toBe(true);
  host.is.composer = false;
  expect(command.enabled()).toBe(false);
  await command.run();
  expect(host.did).toEqual([["toast", "Workit cannot tell now what is open."]]);
  host.server.answer = dataOf();
  await command.run();
  expect(host.server.asked.at(-1)).toEqual([
    "workit",
    "catchUp",
    { sessionID: "ses_a", left: false },
    { directory: "/work" },
  ]);
  expect(shown(host)).toStartWith("Release 2.4.0? | Recommended: yes, today | Agree");
});

test("Given a repository, When the window part asks, Then it gets what is open now, and of a panel that is there the newest, with what is new since the same absence", () => {
  const own = mkdtempSync(path.join(os.tmpdir(), "wk-panel-"));
  try {
    spawnSync("git", ["init", "-q", own], { timeout: 30_000 });
    const panels = createPanels(own);
    const ask = (left: boolean) =>
      (panels.answer({ sessionID: "s", left }) as ReturnType<typeof dataOf>).workitCatchUp;
    // Nothing was shown yet, as after a restart: then it is all of now.
    expect(ask(true).tabs.map(({ items }) => items)).toEqual([[], [], []]);
    expect(ask(false).tabs.map(({ items }) => items)).toEqual([[], [], []]);
    const file = path.join(own, ".git/workit/ledger/ledger.jsonl");
    mkdirSync(path.dirname(file), { recursive: true });
    let rows = "";
    const at = (age: number) => new Date(Date.now() - age * 1000).toISOString();
    const row = (type: string, age: number, more: object) => {
      const actor = { host: "opencode", session: "s", agentId: null };
      const base = {
        v: 1,
        id: `${type}-${age}`,
        at: at(age),
        type,
        actor,
        branch: null,
        head: null,
      };
      rows += `${JSON.stringify({ ...base, observer: "workit_cli", ...more })}\n`;
      writeFileSync(file, rows);
    };
    row("needs.asked", 60, { item: "a1b2c3d4e5f6", text: "Release 2.4.0?", via: "list" });
    const now = ask(false);
    // Nobody was away: there is nothing to say.
    expect(now.away).toBe("");
    expect(now.tabs[0].count).toBe("1");
    const away = { from: at(6000), to: at(50), workedMs: 0, working: false, lastStep: null };
    panels.sent("s", { state: { ...FULL, away } });
    row("pr.merged", 40, { pr: 5, title: "feat: a chart", mergeSha: null });
    row("needs.settled", 30, { item: "a1b2c3d4e5f6", how: "answered" });
    row("needs.asked", 20, { item: "b1b2c3d4e5f6", text: "Pick a color", via: "list" });
    const left = ask(true);
    const words = left.tabs.map(({ items }) => items.map(({ text }) => text));
    expect(words).toEqual([["Pick a color"], [], ["A chart"]]);
    expect(left.away).toBe("Back after 1 h 39 min");
    // Said once, an item stays while later lists have only what is new, until an answer settles it.
    const needs = (of: boolean) => ask(of).tabs[0].items.map(({ text }) => text);
    const once = { once: true, via: "list", by: "list" };
    row("needs.asked", 19, { ...once, item: "c1b2c3d4e5f6", text: "Which name?" });
    for (const age of [18, 17, 16]) row("person.seen", age, {});
    // They typed again since: they are here.
    expect(ask(true).away).toBe("");
    row("needs.asked", 15, { ...once, item: "d1b2c3d4e5f6", text: "Which license?" });
    for (const of of [true, false]) expect(needs(of)).toContain("Which name?");
    // An agent's word closed it: a click of the person says what is true, for this very item only.
    row("needs.settled", 10, { item: "c1b2c3d4e5f6", how: "said" });
    const mark = (item: string, how: string, sessionID = "s") =>
      panels.mark({ sessionID, item, how }).saved;
    const rowsNow = () => readFileSync(file, "utf8").trim().split("\n").length;
    const before = rowsNow();
    for (const [item, how, session] of [
      ["c1b2c3d4e5f6", "open", "another"],
      ["c1b2c3", "open"],
      ["ffffffffffff", "done"],
      // It waits: Agree and Reply are for that.
      ["d1b2c3d4e5f6", "done"],
      // The question tool's answer closed it.
      ["a1b2c3d4e5f6", "open"],
      ["c1b2c3d4e5f6", "later"],
    ])
      expect(mark(item, how, session), item).toBe(false);
    expect(rowsNow()).toBe(before);
    const hidden = () => ask(true).tabs[0].items.find(({ id }) => id === "hidden")?.inside ?? [];
    expect(hidden().map(({ text, does }) => [text, does!.map(({ label }) => label)])).toEqual([
      ["Which name?", ["Still open", "Done"]],
      // A later list left it out.
      ["Pick a color", ["Still open", "Done"]],
    ]);
    expect(mark("c1b2c3d4e5f6", "open")).toBe(true);
    expect(needs(true)).toContain("Which name?");
    expect(hidden().map(({ text }) => text)).toEqual(["Pick a color"]);
    rows = readFileSync(file, "utf8");
    row("needs.settled", -1, { item: "c1b2c3d4e5f6", how: "said" });
    expect(mark("c1b2c3d4e5f6", "undo")).toBe(false);
    expect(mark("c1b2c3d4e5f6", "done")).toBe(true);
    // Only what a click closed, and only from its session.
    expect(mark("c1b2c3d4e5f6", "undo", "another")).toBe(false);
    expect(mark("a1b2c3d4e5f6", "undo")).toBe(false);
    expect(mark("c1b2c3d4e5f6", "undo")).toBe(true);
    expect(mark("c1b2c3d4e5f6", "undo")).toBe(false);
    expect(needs(true)).toContain("Which name?");
    rows = readFileSync(file, "utf8");
    row("needs.settled", -2, { item: "c1b2c3d4e5f6", how: "said" });
    expect(mark("c1b2c3d4e5f6", "done")).toBe(true);
    expect([needs(true).includes("Which name?"), hidden().length]).toEqual([false, 1]);
    for (const of of [true, false]) {
      expect(needs(of)).toContain("Which license?");
      expect(needs(of)).not.toContain("Which name?");
    }
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
});

// OpenCode Desktop asks the person to enable the part again after each change of
// these files. Change them, and this hash, only when that is worth the question.
const HASH = "5e305d6c059c805fdec28efa794455e9b675ce2ff09717da4c489658fb888d47";

test("Given the shipped files of the part, Then they are the ones the person was asked about, and ask for no capability but the one to ask Workit's server part", () => {
  const files = readdirSync(PART, { recursive: true }).map(String).toSorted();
  expect(files).toEqual(["icons", "icons/go.svg", "init.js", "plugin.toml"]);
  const hash = createHash("sha256");
  for (const file of files.slice(1)) hash.update(readFileSync(path.join(PART, file), "utf8"));
  expect(hash.digest("hex")).toBe(HASH);
  // The one it asks for: to ask Workit's server part what is open.
  const [, capabilities] = /^capabilities = (.*)$/mu.exec(
    readFileSync(path.join(PART, "plugin.toml"), "utf8"),
  )!;
  expect(JSON.parse(capabilities)).toEqual(["server-rpc"]);
});
