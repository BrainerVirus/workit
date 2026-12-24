// The catch-up as a panel in OpenCode Desktop (docs/specs/catch-up-panel.md): the
// data that the message carries, and the shipped window part run against a small
// host that keeps what the app's API (contract 1.22) keeps, with a clock of its own.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileFunction } from "node:vm";
import type { CatchUp } from "@/packages/workit-core/src/catch-up";
import { personLines, personPanel } from "@/packages/workit-core/src/catch-up-person";
import { wordsFor } from "@/packages/workit-core/src/catch-up-words";
import { createPanels, panelData } from "@/packages/workit-opencode/src/v2/catch-up-panel";

const PART = path.join(import.meta.dir, "../../packages/workit-opencode/gui-experimental");

const NOW = "2026-03-04T15:00:00.000Z";
const ago = (minutes: number): string => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const merged = (pr: number, title: string, isNew: boolean) => ({ pr, title, isNew, at: ago(30) });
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
  expired: [],
  settled: [],
  done: {
    since: ago(100),
    cut: false,
    merged: [
      ...["one", "two", "three", "four"].map((word, at) =>
        merged(at + 1, `fix(cli): ${word}`, true),
      ),
      merged(5, "feat(report): a chart", true),
      merged(6, "feat(report): a table", true),
      merged(7, "fix(cli): before", false),
    ],
    released: [],
    commits: 9,
  },
  running: [{ kind: "check", name: "test", title: "installer", since: ago(40) }],
  trouble: [{ kind: "review", title: "installer", name: "review", since: ago(20), inHand: true }],
  next: { text: "2.4.0, then the storage work", at: ago(5) },
  ready: [],
  rules: [],
  decisions: [],
  decided: [
    { text: "Kept the old name", undo: "git revert --no-edit abc", at: ago(9), isNew: true },
  ],
  noted: [{ item: "c1b2c3d4e5f6", kind: "rule", text: "No work on a Friday", isNew: true }],
} as unknown as CatchUp;
const textOf = (state: CatchUp, locale = "en"): string =>
  personLines(state, wordsFor(locale))
    .map(({ label, text }) => label + text)
    .join("\n");

test("Given a catch-up with every section, Then its data have them in the order of the text, with marks, recommendations and undo commands apart", () => {
  const { title, sections } = personPanel(FULL, wordsFor("en"))!;
  expect(title).toStartWith("You were away 1 h 40 min. The agent worked");
  expect(sections.map(({ name }) => name)).toEqual([
    "Needs you",
    "Done",
    "Running",
    "Trouble",
    "Next",
    "Decided for you",
    "Noted",
  ]);
  const items = Object.fromEntries(sections.map((section) => [section.name, section.items]));
  expect(items["Needs you"]).toEqual([
    { mark: "1.", text: "Release 2.4.0?", note: "I recommend: yes, today" },
    { mark: "2.", text: "? Change the lab password · blocks storage" },
  ]);
  expect(items.Done.map(({ mark, text }) => [mark, text])).toEqual([
    [undefined, "7 today, 6 new (+)"],
    ["+", "4 fixes: cli 4"],
    ["+", "2 new: a table; a chart"],
    [undefined, "earlier: 1 merged"],
  ]);
  expect(items.Running).toEqual([{ text: "installer: tests · 40 min" }]);
  expect(items["Decided for you"]).toEqual([
    { mark: "1.", text: "Kept the old name", note: "undo: git revert --no-edit abc" },
  ]);
  expect(items.Noted).toHaveLength(2);
});

test("Given any locale, Then no word of the text is lost in the data", () => {
  const words = (text: string): string[] => text.match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const locale of ["en", "es", "pt"]) {
    const text = textOf(FULL, locale);
    const { title, sections } = personPanel(FULL, wordsFor(locale))!;
    const all = sections.flatMap(({ name, items }) => [
      name,
      ...items.flatMap(({ mark = "", text: own, note = "" }) => [mark, own, note]),
    ]);
    expect(words([title, ...all].join(" "))).toEqual(words(text));
  }
});

test("Given more than a screen holds, Then the panel has each question whole, at most 30 lines a section and 16 KB, and counts the rest", () => {
  const long = "a sentence that goes on about many things ".repeat(7).trim();
  const many = (count: number, text: string) => ({
    ...FULL,
    needsYou: Array.from({ length: count }, (_, at) => ({
      ...FULL.needsYou[0],
      item: `${at}`,
      text: `${at} ${text}`,
    })),
    noted: Array.from({ length: count }, (_, at) => ({ ...FULL.noted[0], item: `n${at}` })),
  });
  const itemsOf = (state: unknown, name = "Needs you") => {
    const data = panelData({ state: state as CatchUp, locale: "en" })!;
    expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThanOrEqual(16_384);
    return data.workitCatchUp.sections.find((section) => section.name === name)!.items;
  };
  expect(itemsOf(many(12, long)).map(({ text }) => text)).toEqual(
    Array.from({ length: 12 }, (_, at) => `${at} ${long}`),
  );
  for (const name of ["Needs you", "Noted"]) {
    const items = itemsOf(many(45, "short"), name);
    expect(items).toHaveLength(30);
    expect(items.at(-1)).toEqual({ text: name === "Noted" ? "17 more" : "16 more" });
  }
  const huge = itemsOf(many(45, "ñ".repeat(3000)));
  expect(huge.length).toBeLessThan(30);
  expect(huge.at(-1)!.text).toBe(`${45 - huge.length + 1} more`);
  // An undo command is never cut: too much of it means no panel, and the line stays.
  const undo = "x".repeat(20_000);
  const state = { ...FULL, decided: [{ ...FULL.decided[0], undo }] };
  expect(panelData({ state, locale: "en" })).toBeUndefined();
});

test("Given commit ids, markup and control characters in what an agent wrote, Then the panel has them as the text does", () => {
  const text = "Merge at 0123abc4567 the <b>fix</b>\u0007 now";
  const state = {
    ...FULL,
    needsYou: [{ ...FULL.needsYou[0], text }],
    next: { ...FULL.next!, text },
  };
  const { sections } = personPanel(state, wordsFor("en"))!;
  expect(textOf(state)).toContain("Merge the ‹b›fix‹/b› now");
  for (const name of ["Needs you", "Next"])
    expect(sections.find((section) => section.name === name)!.items[0].text).toBe(
      "Merge the ‹b›fix‹/b› now",
    );
});

type Node = { kind: string; props: Record<string, any>; children: Node[]; text?: string };
type Listener = (event: any) => void;

/** What the app saves over a restart. */
type Saved = Record<string, unknown>;
/** The app: its services as far as the part uses them, and what it draws. */
const app = (saved: Saved = {}) => {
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
  const fire = (name: string, event: unknown) =>
    Promise.all(listeners.filter(([on]) => name.startsWith(on)).map(([, fn]) => fn(event)));
  const value = (values: Saved) => (name: string, initial: unknown) => ({
    Get: () => values[name] ?? initial,
    Set: (next: unknown) => void (values[name] = structuredClone(next)),
    Version: () => JSON.stringify(values[name]),
  });
  /** What the part did to the app, in order. */
  const did: unknown[][] = [];
  const note =
    (name: string) =>
    (...args: unknown[]) =>
      void did.push([name, ...structuredClone(args)]);
  const is = {
    reduced: false,
    quotable: true,
    composer: true,
    inbox: [] as { delivery: string }[],
  };
  /** What the server part answers; undefined: it is not there. */
  const server = { answer: undefined as unknown, asked: [] as unknown[] };
  const editor = { text: "" };
  let time = 0;
  let timers: { at: number; fn: () => void }[] = [];
  const task = {
    defer: (fn: () => void) => fn(),
    spawn: (fn: () => unknown) => void fn(),
    wait: async () => 0,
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
      Resource: () => ({ json: { data: is.inbox } }),
      RpcAsync: async (...args: unknown[]) => {
        server.asked.push(args);
        return server.answer === undefined
          ? { ok: false }
          : { ok: true, json: { output: server.answer } };
      },
    },
    Composer: {
      Submitted: signal("submitted"),
      Quotable: () => is.quotable,
      Active: () => is.composer,
      Focus: note("focus the message box"),
      AttachQuote: note("quote"),
      AttachNote: note("note"),
    },
    Store: { Memory: value({}), Value: value(saved) },
    App: {
      Locale: () => "en",
      ReducedMotion: () => is.reduced,
      ReducedMotionChanged: signal("reduced"),
      VisibilityChanged: signal("visible"),
    },
    Sessions: {
      Get: () => ({ directory: "/work" }),
      Routed: () => ({ id: "ses_a" }),
      Changed: signal("session-changed"),
    },
    Layout: { Focus: note("focus") },
    Popover: { Open: note("open"), Close: note("close") },
    Toast: { Info: note("toast") },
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
    hex: (color: string) => color,
    ...Object.fromEntries(
      ["row", "col", "frame", "box", "canvas", "field"].map((kind) => [kind, node(kind)]),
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
      Text: () => editor.text,
      SetText: (text: string) => void (editor.text = text),
    }),
    FocusChanged: signal("window-active"),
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
      if (memo.get(key)?.version !== version) memo.set(key, { version, node: build() });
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
    /** How many timers wait. */
    waits: () => timers.length,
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
    height: (height: number) => slots["window.overlay"](view, { height }),
  };
};
const all = (node: Node | null): Node[] => (node ? [node, ...node.children.flatMap(all)] : []);
const texts = (node: Node | null): string[] => all(node).flatMap(({ text }) => text ?? []);
const press = (node: Node | null, label: string): void =>
  all(node)
    .find(({ props }) => props.label === label && props.onPress)!
    .props.onPress();
const DATA = panelData({ state: FULL, locale: "en" })!;
/** Without a question that waits. */
const IDLE = panelData({ state: { ...FULL, needsYou: [] }, locale: "en" })!;

test("Given a message with a catch-up, Then its session shows all of it and no other session does; the same event again after Close shows nothing", () => {
  const host = app();
  expect(host.draw("ses_a")).toBeNull();
  host.message("ses_a", DATA, "msg_x");
  expect(host.draw("ses_b")).toBeNull();
  expect(host.draw()).toBeNull();
  const shown = texts(host.draw("ses_a")).join("\n");
  for (const { name, items } of DATA.workitCatchUp.sections)
    for (const text of [name, ...items.flatMap((item) => [item.text, item.note ?? item.text])])
      expect(shown).toContain(text);
  press(host.draw("ses_a"), "Close");
  expect(host.draw("ses_a")).toBeNull();
  host.message("ses_a", DATA, "msg_x");
  expect(host.draw("ses_a")).toBeNull();
  // The next absence.
  host.message("ses_a", DATA, "msg_y");
  expect(host.draw("ses_a")).not.toBeNull();
});

test("Given an open panel, When the person sends the next message there or presses Escape in it, Then it is gone; a message elsewhere leaves it", () => {
  const host = app();
  host.message("ses_a", IDLE);
  void host.fire("submitted", { sessionId: "ses_b", mode: "default" });
  void host.fire("submitted", { mode: "default" });
  expect(host.draw("ses_a")).not.toBeNull();
  void host.fire("submitted", { sessionId: "ses_a", mode: "default" });
  expect(host.draw("ses_a")).toBeNull();
  host.message("ses_a", IDLE);
  const root = host.draw("ses_a")!;
  expect(root.props).toMatchObject({ role: "region", keys: ["Escape"] });
  root.props.onKey();
  expect(host.draw("ses_a")).toBeNull();
});

test("Given no data, damaged data or a version the part does not know, Then it shows nothing and does not throw", () => {
  const host = app();
  const good = DATA.workitCatchUp;
  // A later field is no new version.
  host.message("ses_a", { workitCatchUp: { ...good, waiting: 0, later: 1 } });
  expect(host.draw("ses_a")).not.toBeNull();
  void host.fire("submitted", { sessionId: "ses_a" });
  for (const data of [
    null,
    "text",
    { ...good, version: 2 },
    { ...good, title: 7 },
    { ...good, words: undefined },
    { ...good, words: { close: 1 } },
    { ...good, sections: { name: "Done" } },
    { ...good, sections: [null] },
    { ...good, sections: [{ name: "Done", items: [{ text: { html: "<b>" } }] }] },
    { ...good, sections: [{ name: "Done", items: [{ text: "x", note: 1 }] }] },
  ]) {
    host.message("ses_a", { workitCatchUp: data });
    expect(host.draw("ses_a"), JSON.stringify(data)).toBeNull();
  }
  for (const event of [{}, { data: null }, { data: { sessionID: "ses_a", item: null } }])
    void host.fire("session.inbox.enqueued", event);
  host.message("ses_a", undefined);
  host.message("ses_a", { source: "workit" });
  expect(host.draw("ses_a")).toBeNull();
});

test("Given an open panel, Then all its colors are the app's own, which follow its theme, and its controls have names", () => {
  const host = app();
  host.message("ses_a", DATA);
  const nodes = all(host.draw("ses_a"));
  const colors = nodes.flatMap(({ props: { fill, border, hover, color } }) =>
    [fill, border, hover, color].filter((each) => each !== undefined),
  );
  expect(new Set(colors)).toEqual(
    new Set(["surface-1", "border-base", "text-strong", "surface-hover"]),
  );
  // Text without a color of its own would take the weaker default.
  for (const { kind, props } of nodes)
    if (kind === "text" || kind === "icon") expect(props.color).toBe("text-strong");
  const names = nodes.filter(({ props }) => props.onPress).map(({ props }) => props.label);
  expect(names.slice(0, 2)).toEqual(["Make it small", "Close"]);
  const items = DATA.workitCatchUp.sections.flatMap((section) => section.items);
  expect(names.slice(2)).toEqual(items.map(() => "Quote in the message"));
});

test("Given an open panel, When the app's theme or its light and dark change, Then it is drawn again; without a theme service it still shows", () => {
  const host = app();
  let theme = { id: "oc-2", dark: false };
  host.services.Theme = { Current: () => ({ id: theme.id }), IsDark: () => theme.dark };
  host.message("ses_a", DATA);
  const first = host.draw("ses_a");
  expect(host.draw("ses_a")).toBe(first);
  theme = { id: "catppuccin", dark: false };
  const second = host.draw("ses_a");
  expect(second).not.toBe(first);
  theme = { id: "catppuccin", dark: true };
  expect(host.draw("ses_a")).not.toBe(second);
  const broken = () => {
    throw new Error("not in this app");
  };
  for (const service of [undefined, {}, { Current: broken, IsDark: broken }]) {
    host.services.Theme = service;
    expect(host.draw("ses_a")).not.toBeNull();
  }
});

test("Given a prompt that carries the data, Then nothing shows: only a synthetic message brings a panel", () => {
  const host = app();
  for (const type of ["user", undefined]) {
    const item = { type, payload: { text: "t", metadata: DATA } };
    void host.fire("session.inbox.enqueued", { data: { inboxID: "m", sessionID: "ses_a", item } });
    expect(host.draw("ses_a")).toBeNull();
  }
});

test("Given a window of any height, Then the panel takes at most 40% of it and its body scrolls and takes the keyboard", () => {
  const host = app();
  host.message("ses_a", DATA);
  for (const height of [500, 1200]) {
    host.height(height);
    const root = host.draw("ses_a")!;
    expect(root.props.maxH).toBe(height * 0.4);
    expect(root.children.at(-1)!.props).toMatchObject({ scrollY: true, focusable: true });
  }
});

test("Given markup, a link or a placeholder in an item, Then it is drawn as the text it is", () => {
  const host = app();
  const text = "[run](command:x) <b>{1}</b> https://example.com";
  const sections = [{ name: "Done", items: [{ text }] }];
  host.message("ses_a", { workitCatchUp: { ...DATA.workitCatchUp, sections } });
  const nodes = all(host.draw("ses_a"));
  expect(nodes.find((node) => node.text === text)).toBeDefined();
  expect(nodes.some(({ props }) => "onLink" in props)).toBe(false);
  expect(new Set(nodes.map(({ kind }) => kind))).toEqual(
    new Set(["frame", "row", "col", "text", "icon"]),
  );
});

const words = DATA.workitCatchUp.words;
const panelOf = (sections: unknown, more = {}) => ({
  workitCatchUp: { version: 1, title: "You were away 2 h.", words, waiting: 0, sections, ...more },
});
const LONG = "a sentence that goes on ".repeat(20).trim();
const SHORT = panelOf([
  {
    name: "Needs you",
    items: [{ mark: "1.", text: "Release?", note: "I recommend: yes" }, { text: "A color?" }],
  },
  { name: "Done", items: [{ mark: "+", text: "a chart" }] },
]);
const LONG_FIRST = panelOf([{ name: "Needs you", items: [{ text: LONG }, { text: "short" }] }]);
const keyed = (node: Node | null, key: string): Node =>
  all(node).find(({ props }) => props.key === key)!;
const small = (data: unknown) => {
  const host = app({ small: true });
  host.message("ses_a", data);
  host.draw("ses_a");
  return host;
};
const shown = (host: ReturnType<typeof app>): string => texts(host.draw("ses_a")).join(" ");
/** The app tells how much of the text does not fit, and how wide its part is. */
const measure = (host: ReturnType<typeof app>, over: number, width = 200): void => {
  const root = host.draw("ses_a");
  keyed(root, "ruler").props.onScroll({ maxX: 4000 - width });
  keyed(root, "view").props.onScroll({ x: 0, maxX: over });
};
const looped = (host: ReturnType<typeof app>): string | undefined =>
  all(host.draw("ses_a")).find(({ props }) => props.loop)?.props.loop;

test("Given the first panel ever, Then it is whole; made small it is one chip in each later panel, also after a restart, until it is opened", () => {
  const saved = {};
  const host = app(saved);
  host.message("ses_a", SHORT);
  expect(keyed(host.draw("ses_a"), "whole")).toBeDefined();
  press(host.draw("ses_a"), "Make it small");
  expect(keyed(host.draw("ses_a"), "chip")).toBeDefined();
  // The person goes on typing.
  expect(host.did).toEqual([["focus the message box"]]);
  const later = app(saved);
  later.message("ses_a", SHORT);
  const chip = later.draw("ses_a");
  expect(keyed(chip, "chip").props).toMatchObject({ h: 32, radius: 8, shadow: "raised" });
  // In the app's own strip, without a height of its own, in the right half.
  expect(keyed(chip, "small").props.h).toBe(0);
  expect(keyed(chip, "place").props).toMatchObject({ w: "45%", pin: { right: 0 } });
  keyed(chip, "line").props.onPress();
  expect(keyed(later.draw("ses_a"), "whole")).toBeDefined();
  expect(saved).toEqual({ small: false });
});

test("Given a small panel, Then its items come one after the other for four seconds or more, with their place, and then from the start", () => {
  const host = small(SHORT);
  const seen = [
    "Needs you 1/2 Release? · I recommend: yes",
    "Needs you 2/2 A color?",
    "Done 1/1 + a chart",
  ];
  for (const text of [...seen, seen[0]]) {
    expect(shown(host)).toBe(text);
    host.pass(3.5);
    expect(shown(host)).toBe(text);
    host.pass(0.5);
  }
  expect(host.did).toEqual([]);
});

test("Given an item longer than the chip, Then it stands, goes by once to its end, stands, and the next one comes", () => {
  const host = small(LONG_FIRST);
  measure(host, 800);
  expect(looped(host)).toBeUndefined();
  host.pass(1.6);
  // 80 points a second; the app counts in widths of a box of 100, and stops it itself.
  const [, seconds, across] = looped(host)!.split(":").map(Number);
  expect(seconds).toBeGreaterThan(10);
  expect(across).toBe(-8);
  host.pass(10);
  expect(looped(host)).toBeUndefined();
  expect(keyed(host.draw("ses_a"), "gone").props.offset.x).toBe(-800);
  host.pass(1.5);
  expect(shown(host)).toBe("Needs you 2/2 short");
});

test("Given the pointer, a pause, a hidden window or one that is not the active one, Then the chip stands where it is and no timer waits, and goes on afterwards", () => {
  const chip = (host: ReturnType<typeof app>) => keyed(host.draw("ses_a"), "chip").props;
  const halts: Record<string, [(host: ReturnType<typeof app>) => void, typeof chip]> = {
    pointer: [
      (host) => chip(host).onHover({ entered: true }),
      (host) => chip(host).onHover({ entered: false }),
    ],
    pause: [
      (host) => press(host.draw("ses_a"), "Stop here"),
      (host) => press(host.draw("ses_a"), "Go on") as never,
    ],
    inactive: [
      (host) => void host.fire("window-active", false),
      (host) => host.fire("window-active", true) as never,
    ],
    hidden: [
      (host) => void host.fire("visible", false),
      (host) => host.fire("visible", true) as never,
    ],
  };
  for (const [name, [stop, go]] of Object.entries(halts)) {
    const host = small(LONG_FIRST);
    measure(host, 800);
    host.pass(1.5 + 5);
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
    go(host);
    host.pass(1.6);
    expect(looped(host), name).toBeDefined();
    host.pass(8);
    expect(shown(host), name).toBe("Needs you 2/2 short");
  }
});

test("Given a paused chip, When a turn takes an answered question off, Then it stays paused at its item; an arrow key pauses too, and a new panel goes", async () => {
  const host = app({ small: true });
  host.message("ses_a", SHORT);
  host.pass(4);
  press(host.draw("ses_a"), "Stop here");
  const [needs, done] = SHORT.workitCatchUp.sections as { name: string; items: object[] }[];
  host.server.answer = panelOf([{ ...needs, items: needs.items.slice(1) }, done], { waiting: 1 });
  await host.fire("session-changed", { id: "ses_a", busy: true });
  await host.fire("session-changed", { id: "ses_a", busy: false });
  expect(shown(host)).toBe("Needs you 1/1 A color?");
  expect(host.waits()).toBe(0);
  press(host.draw("ses_a"), "Go on");
  expect(host.waits()).toBe(1);
  keyed(host.draw("ses_a"), "chip").props.onKey({ keyName: "ArrowRight" });
  expect(shown(host)).toBe("Done 1/1 + a chart");
  expect(host.waits()).toBe(0);
  host.message("ses_a", SHORT);
  expect(shown(host)).toStartWith("Needs you 1/2");
  expect(host.waits()).toBe(1);
});

test("Given reduced motion, Then a long item goes on by what is in view, and nothing rolls", () => {
  const host = small(LONG_FIRST);
  host.is.reduced = true;
  void host.fire("reduced", true);
  measure(host, 300, 200);
  const at: number[] = [];
  while (!shown(host).includes("2/2")) {
    const nodes = all(host.draw("ses_a"));
    expect(nodes.some(({ props }) => props.loop || props.enter)).toBe(false);
    at.push(-(keyed(nodes[0], "gone")?.props.offset.x ?? 0));
    host.pass(5);
  }
  // Each step leaves something of the last one in view.
  expect([...new Set(at)]).toEqual([0, 160, 300]);
});

test("Given two rounds, Then a long text goes by no more but stands, cut, while the items go on; a pause that ends, an arrow key, less in the panel and a new one start two rounds anew", async () => {
  const later = () => {
    const host = small(LONG_FIRST);
    for (const round of [1, 2]) {
      measure(host, 80);
      host.pass(1.5);
      expect(looped(host), `round ${round}`).toBeDefined();
      host.pass(1 + 1.5 + 4);
    }
    return host;
  };
  const cut = (host: ReturnType<typeof app>) => keyed(host.draw("ses_a"), "cut");
  const host = later();
  for (let round = 3; round < 6; round += 1) {
    expect(cut(host).props.truncate).toBe(true);
    expect(looped(host)).toBeUndefined();
    host.pass(4);
    expect(shown(host)).toBe("Needs you 2/2 short");
    host.pass(4);
  }
  const anew: Record<string, (host: ReturnType<typeof app>) => unknown> = {
    pause: (each) => {
      press(each.draw("ses_a"), "Stop here");
      press(each.draw("ses_a"), "Go on");
    },
    arrow: (each) => {
      for (const keyName of ["ArrowRight", "ArrowLeft"])
        keyed(each.draw("ses_a"), "chip").props.onKey({ keyName });
      press(each.draw("ses_a"), "Go on");
    },
    "less in it": async (each) => {
      each.server.answer = panelOf([{ name: "Needs you", items: [{ text: LONG }] }]);
      await each.fire("session-changed", { id: "ses_a", busy: true });
      await each.fire("session-changed", { id: "ses_a", busy: false });
    },
    "a new one": (each) => each.message("ses_a", LONG_FIRST),
  };
  for (const [name, act] of Object.entries(anew)) {
    const each = later();
    expect(cut(each), name).toBeDefined();
    await act(each);
    measure(each, 80);
    each.pass(1.5);
    expect(looped(each), name).toBeDefined();
  }
});

test("Given one item alone, Then no timer waits; a long one goes by once", () => {
  expect(small(panelOf([{ name: "Done", items: [{ text: "x" }] }])).waits()).toBe(0);
  const host = small(panelOf([{ name: "Done", items: [{ text: LONG }] }]));
  measure(host, 80);
  host.pass(1.6);
  expect(looped(host)).toBeDefined();
  host.pass(60);
  measure(host, 80);
  expect(host.waits()).toBe(0);
  expect(keyed(host.draw("ses_a"), "gone")).toBeUndefined();
});

test("Given a chip that is no longer drawn, or closed, Then no timer goes on; drawn again it does", () => {
  const host = small(SHORT);
  host.pass(20, "ses_b");
  expect(host.waits()).toBe(0);
  host.draw("ses_a");
  expect(host.waits()).toBe(1);
  press(host.draw("ses_a"), "Close");
  expect(host.waits()).toBe(0);
  expect(host.draw("ses_a")).toBeNull();
});

test("Given a narrow window, Then the chip shows the section and the place without a rest of the text", () => {
  const host = small(LONG_FIRST);
  measure(host, 800, 20);
  expect(shown(host)).toBe("Needs you 1/2");
  host.pass(4.1);
  expect(shown(host)).toBe("Needs you 2/2");
});

test("Given messages that wait in the queue, which stand where the chip would, Then it has a row of its own", () => {
  const host = small(SHORT);
  host.is.inbox = [{ delivery: "steer" }];
  void host.fire("session.inbox.delivered", { data: { sessionID: "ses_a" } });
  expect(keyed(host.draw("ses_a"), "small").props.h).toBe(0);
  host.is.inbox = [{ delivery: "queue" }];
  void host.fire("session.inbox.enqueued", { data: { sessionID: "ses_a" } });
  expect(keyed(host.draw("ses_a"), "small").props.h).toBe(32);
});

test("Given the chip, When it is pressed or the arrows are, Then the panel opens at that item, or the item before or after comes", () => {
  const host = small(SHORT);
  const key = (keyName: string) => keyed(host.draw("ses_a"), "chip").props.onKey({ keyName });
  key("ArrowRight");
  expect(shown(host)).toStartWith("Needs you 2/2");
  key("ArrowLeft");
  key("ArrowUp");
  expect(shown(host)).toStartWith("Done 1/1");
  keyed(host.draw("ses_a"), "line").props.onPress();
  expect(keyed(host.draw("ses_a"), "item-1-0").props.focusable).toBe(true);
  expect(keyed(host.draw("ses_a"), "item-0-0").props.focusable).toBeUndefined();
});

test("Given the data of 4.1.0, Then the new part shows them whole, without what has no words", () => {
  const host = small(panelOf(SHORT.workitCatchUp.sections, { words: { close: "Close" } }));
  const labels = all(host.draw("ses_a")).flatMap(({ props }) => (props.onPress ? props.label : []));
  expect(labels).toEqual(["Close"]);
  void host.fire("submitted", { sessionId: "ses_a" });
  expect(host.draw("ses_a")).toBeNull();
});

test("Given an item, When it is quoted, Then it goes whole and without marks to the message, with the comment under which it stands", () => {
  const host = app();
  host.message("ses_a", SHORT);
  const quote = (comment: string) => {
    host.editor.text = "a draft that Escape left";
    keyed(host.draw("ses_a"), "quote-0-0").props.onPress();
    const [name, spec] = host.did.at(-1) as [string, { anchorKey: string; data: unknown }];
    expect([name, spec.anchorKey]).toEqual(["open", "item-0-0"]);
    const box = host.popover(spec.data);
    // The last draft is not in it.
    expect(host.editor.text).toBe("");
    host.editor.text = comment;
    keyed(box, "comment").props.onSubmit();
    return host.did.splice(0).slice(1);
  };
  expect(quote("  ")).toEqual([
    ["close"],
    [
      "quote",
      { text: "Release?\nI recommend: yes", label: "Workit", source: "the Workit catch-up" },
    ],
    ["focus the message box"],
  ]);
  expect(quote("not before Monday")).toEqual([
    ["close"],
    [
      "note",
      { title: "the Workit catch-up", text: "not before Monday\n\n> Release?\n> I recommend: yes" },
    ],
    ["focus the message box"],
  ]);
  // One Escape closes the box: the field hands it over instead of taking it.
  const box = host.popover({ text: "x", words });
  expect(keyed(box, "comment").props.keys).toEqual(["Escape"]);
  void host.fire("comment-key", "Escape");
  expect(host.did.splice(0)).toEqual([["close"]]);
  expect(host.draw("ses_a")).not.toBeNull();
  host.is.quotable = false;
  expect(keyed(host.draw("ses_a"), "quote-0-0")).toBeUndefined();
});

test("Given questions that wait, When the person sends a message, Then the panel becomes the chip and goes when a turn ends with none open; the choice for later panels stays", async () => {
  const saved = {};
  const host = app(saved);
  host.message("ses_a", DATA);
  void host.fire("submitted", { sessionId: "ses_a" });
  expect(keyed(host.draw("ses_a"), "chip")).toBeDefined();
  expect(saved).toEqual({});
  const turn = async (answer: unknown) => {
    host.server.answer = answer;
    await host.fire("session-changed", { id: "ses_a", busy: true });
    await host.fire("session-changed", { id: "ses_a", busy: false });
  };
  const one = { ...FULL, needsYou: FULL.needsYou.slice(1) };
  await turn(panelData({ state: one, locale: "en" }));
  expect(shown(host)).toStartWith("Needs you 1/1 ? Change the lab password");
  // The server part cannot tell: what is there stays.
  await turn({});
  expect(shown(host)).toStartWith("Needs you 1/1");
  await turn(IDLE);
  expect(host.draw("ses_a")).toBeNull();
  // Closed, it stays closed.
  await turn(DATA);
  expect(host.draw("ses_a")).toBeNull();
});

test("Given the item that the chip opened, Then the next panel does not point it out", async () => {
  const host = small(SHORT);
  const aimed = () =>
    all(host.draw("ses_a")).filter(({ props }) => props.role === "listitem" && props.focusable);
  keyed(host.draw("ses_a"), "line").props.onPress();
  expect(aimed()).toHaveLength(1);
  host.message("ses_a", SHORT);
  expect(aimed()).toHaveLength(0);
});

test("Given an answer of the server part that comes after a new panel, Then the new one stays as it is", async () => {
  const host = app();
  host.message("ses_a", SHORT);
  host.server.answer = panelOf([{ name: "Done", items: [{ text: "old" }] }]);
  await host.fire("session-changed", { id: "ses_a", busy: true });
  const answered = host.fire("session-changed", { id: "ses_a", busy: false });
  host.message("ses_a", LONG_FIRST);
  await answered;
  expect(shown(host)).toContain(LONG);
});

test("Given a sent message and a panel that the person made small by hand, When a turn ends with nothing open, Then it goes too", async () => {
  const host = app();
  host.message("ses_a", DATA);
  void host.fire("submitted", { sessionId: "ses_a" });
  keyed(host.draw("ses_a"), "line").props.onPress();
  press(host.draw("ses_a"), "Make it small");
  host.server.answer = IDLE;
  await host.fire("session-changed", { id: "ses_a", busy: true });
  await host.fire("session-changed", { id: "ses_a", busy: false });
  expect(host.draw("ses_a")).toBeNull();
});

test("Given the pointer on the chip, When another session is shown and then this one again, Then the chip goes on", () => {
  const host = small(SHORT);
  keyed(host.draw("ses_a"), "chip").props.onHover({ entered: true });
  expect(host.waits()).toBe(0);
  host.draw("ses_b");
  host.draw("ses_a");
  expect(host.waits()).toBe(1);
});

test("Given no panel, When the person asks for it, Then the server part says what is open now and it shows whole; without an answer a short notice says so", async () => {
  const host = app({ small: true });
  const [command] = host.commands;
  expect(command.slash.name).toBe("workit-catch-up");
  expect(words.back).toContain("/workit-catch-up");
  // A subagent's session has no message box, above which it would stand.
  expect(command.enabled()).toBe(true);
  host.is.composer = false;
  expect(command.enabled()).toBe(false);
  await command.run();
  expect(host.did).toEqual([["toast", "Workit cannot tell now what is open."]]);
  host.server.answer = SHORT;
  await command.run();
  expect(host.server.asked.at(-1)).toEqual([
    "workit",
    "catchUp",
    { sessionID: "ses_a", left: false },
    { directory: "/work" },
  ]);
  expect(keyed(host.draw("ses_a"), "whole")).toBeDefined();
  host.server.answer = panelOf([], { title: "Nothing waits for you." });
  await command.run();
  expect(texts(host.draw("ses_a"))).toEqual(["Nothing waits for you."]);
});

test("Given a repository, When the window part asks, Then it gets what is open now with the time, one line when there is nothing, and of an open panel what is left", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-panel-"));
  try {
    spawnSync("git", ["init", "-q", root], { timeout: 30_000 });
    const panels = createPanels(root);
    const ask = (left: boolean) =>
      (panels.answer({ sessionID: "s", left }) as typeof DATA).workitCatchUp;
    // Nothing was shown yet.
    expect(panels.answer({ sessionID: "s", left: true })).toEqual({});
    const none = ask(false);
    expect([none.sections, none.waiting]).toEqual([[], 0]);
    expect(none.title).toMatch(/^Nothing waits for you|^Nada /u);
    const file = path.join(root, ".git/workit/ledger/ledger.jsonl");
    mkdirSync(path.dirname(file), { recursive: true });
    let rows = "";
    const row = (type: string, age: number, more: object) => {
      const at = new Date(Date.now() - age * 1000).toISOString();
      const actor = { host: "opencode", session: "s", agentId: null };
      const base = { v: 1, id: `${type}-${age}`, at, type, actor, branch: null, head: null };
      rows += `${JSON.stringify({ ...base, observer: "workit_cli", ...more })}\n`;
      writeFileSync(file, rows);
    };
    row("needs.asked", 60, { item: "a1b2c3d4e5f6", text: "Release 2.4.0?", via: "list" });
    row("needs.asked", 50, { item: "b1b2c3d4e5f6", text: "Pick a color", via: "list" });
    const now = ask(false);
    expect(now.title).toMatch(/\d{1,2}:\d\d/u);
    expect(now.waiting).toBe(2);
    row("needs.settled", 1, { item: "a1b2c3d4e5f6", how: "answered" });
    const left = ask(true);
    expect(left.title).toBe(now.title);
    expect(left.waiting).toBe(1);
    expect(left.sections[0].items.map(({ text }) => text)).toEqual(["Pick a color"]);
    // Said once, an item stays while later lists have only what is new, until an answer settles it.
    const once = { once: true, via: "list", by: "list" };
    row("needs.asked", 40, { ...once, item: "c1b2c3d4e5f6", text: "Which name?" });
    for (const age of [39, 38, 37]) row("person.seen", age, {});
    row("needs.asked", 36, { ...once, item: "d1b2c3d4e5f6", text: "Which license?" });
    for (const own of [true, false])
      expect(ask(own).sections[0].items.map(({ text }) => text)).toContain("Which name?");
    row("needs.settled", 0, { item: "c1b2c3d4e5f6", how: "said" });
    for (const own of [true, false]) {
      const items = ask(own).sections[0].items.map(({ text }) => text);
      expect(items).toContain("Which license?");
      expect(items).not.toContain("Which name?");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Given a question that may be none, Then its sign stands with the marks, which a quote leaves out", () => {
  const [, item] = DATA.workitCatchUp.sections[0].items;
  expect(item).toEqual({ mark: "2. ?", text: "Change the lab password · blocks storage" });
});

// OpenCode Desktop asks the person to enable the part again after each change of
// these files. Change them, and this hash, only when that is worth the question.
const HASH = "c1a3f8ad12a473a9ef9c05db0b1f657c0c23b7b51bd58757c8d8f685c5563448";

test("Given the shipped files of the part, Then they are the ones the person was asked about, and ask for no capability but the one to ask Workit's server part", () => {
  const files = readdirSync(PART).toSorted();
  expect(files).toEqual(["init.js", "plugin.toml"]);
  const hash = createHash("sha256");
  for (const file of files) hash.update(readFileSync(path.join(PART, file), "utf8"));
  expect(hash.digest("hex")).toBe(HASH);
  // The one it asks for: to ask Workit's server part what is open.
  const [, capabilities] = /^capabilities = (.*)$/mu.exec(
    readFileSync(path.join(PART, "plugin.toml"), "utf8"),
  )!;
  expect(JSON.parse(capabilities)).toEqual(["server-rpc"]);
});
