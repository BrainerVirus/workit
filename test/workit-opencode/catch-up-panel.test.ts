// The catch-up as a panel in OpenCode Desktop (docs/specs/catch-up.md): the data
// that the message carries, and the shipped window part run against a small host
// that keeps what the app's API (contract 1.22) keeps.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { compileFunction } from "node:vm";
import type { CatchUp } from "@/packages/workit-core/src/catch-up";
import { personLines, personPanel } from "@/packages/workit-core/src/catch-up-person";
import { wordsFor } from "@/packages/workit-core/src/catch-up-words";
import { panelData } from "@/packages/workit-opencode/src/v2/catch-up-panel";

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
    needsYou: Array.from({ length: count }, (_, at) => ({ item: `${at}`, text, via: "list" })),
    noted: Array.from({ length: count }, (_, at) => ({ ...FULL.noted[0], item: `n${at}` })),
  });
  const itemsOf = (state: unknown, name = "Needs you") => {
    const data = panelData({ state: state as CatchUp, locale: "en" })!;
    expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThanOrEqual(16_384);
    return data.workitCatchUp.sections.find((section) => section.name === name)!.items;
  };
  expect(itemsOf(many(12, long)).map(({ text }) => text)).toEqual(Array(12).fill(long));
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

/** The app's memory, one for all its windows. */
const sharedMemory = () => {
  const values: Record<string, unknown> = {};
  const changed: Array<() => void> = [];
  return (name: string, initial: unknown) => ({
    Get: () => values[name] ?? initial,
    Set: (next: unknown) => {
      values[name] = structuredClone(next);
      for (const fn of changed) fn();
    },
    Version: () => JSON.stringify(values[name]),
    Changed: { Connect: (fn: () => void) => changed.push(fn) },
  });
};

/** The app: its services as far as the part uses them, and what it draws. */
const app = (memory = sharedMemory()) => {
  const listeners: Record<string, Listener[]> = {};
  const slots: Record<string, (view: unknown, props: unknown) => Node | null> = {};
  const signal = (name: string) => ({
    Connect: (fn: Listener) => (listeners[name] ??= []).push(fn),
  });
  let redraws = 0;
  const services: Record<string, unknown> = {
    Server: { OnEvent: signal },
    Composer: { Submitted: signal("submitted") },
    Store: { Memory: memory },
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
    ...Object.fromEntries(["row", "col", "frame"].map((kind) => [kind, node(kind)])),
  };
  const module = { exports: {} as unknown };
  const load = compileFunction(readFileSync(path.join(PART, "init.js"), "utf8"), [
    "require",
    "module",
    "task",
  ]);
  load(
    (name: string) => (name === "@opencode/ui" ? ui : { defineWindow: (setup: unknown) => setup }),
    module,
    { defer: (fn: () => void) => fn() },
  );
  (module.exports as (ctx: unknown) => void)({
    GetService: (name: string) => services[name],
    CreateSignal: () => {
      let version = 0;
      return {
        Fire: () => {
          version += 1;
          redraws += 1;
        },
        Version: () => version,
      };
    },
    AddSlot: ({ at, render }: { at: string; render: (typeof slots)[string] }) => {
      slots[at] = render;
    },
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
    /** How often the part asked its window to draw again. */
    redraws: () => redraws,
    services,
    fire: (name: string, event: unknown) => listeners[name]?.forEach((fn) => fn(event)),
    /** The event of a message with `metadata`, as the 2.6.7 server sends it. */
    message(sessionID: string, metadata: unknown, id = `msg_${++count}`) {
      const item = { id, sessionID, type: "synthetic", payload: { text: "t", metadata } };
      this.fire("session.inbox.enqueued", {
        type: "session.inbox.enqueued",
        data: { sessionID, item },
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
  host.message("ses_a", DATA);
  host.fire("submitted", { sessionId: "ses_b", mode: "default" });
  host.fire("submitted", { mode: "default" });
  expect(host.draw("ses_a")).not.toBeNull();
  host.fire("submitted", { sessionId: "ses_a", mode: "default" });
  expect(host.draw("ses_a")).toBeNull();
  host.message("ses_a", DATA);
  const root = host.draw("ses_a")!;
  expect(root.props).toMatchObject({ role: "region", keys: ["Escape"] });
  root.props.onKey();
  expect(host.draw("ses_a")).toBeNull();
});

test("Given no data, damaged data or a version the part does not know, Then it shows nothing and does not throw", () => {
  const host = app();
  const good = DATA.workitCatchUp;
  // A later field is no new version.
  host.message("ses_a", { workitCatchUp: { ...good, later: 1 } });
  expect(host.draw("ses_a")).not.toBeNull();
  host.fire("submitted", { sessionId: "ses_a" });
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
    host.fire("session.inbox.enqueued", event);
  host.message("ses_a", undefined);
  host.message("ses_a", { source: "workit" });
  expect(host.draw("ses_a")).toBeNull();
});

test("Given an open panel, Then all its colors are the app's own, which follow its theme, and it has one control: Close", () => {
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
  expect(nodes.filter(({ props }) => props.onPress).map(({ props }) => props.label)).toEqual([
    "Close",
  ]);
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

test("Given two windows on the session, When one closes the panel, Then the other is asked to draw again and has none", () => {
  const memory = sharedMemory();
  const [one, two] = [app(memory), app(memory)];
  for (const host of [one, two]) host.message("ses_a", DATA, "msg_same");
  expect(two.draw("ses_a")).not.toBeNull();
  const before = two.redraws();
  press(one.draw("ses_a"), "Close");
  expect(two.redraws()).toBeGreaterThan(before);
  expect(two.draw("ses_a")).toBeNull();
});

test("Given a prompt that carries the data, Then nothing shows: only a synthetic message brings a panel", () => {
  const host = app();
  for (const type of ["user", undefined]) {
    const item = { id: `msg_${type}`, type, payload: { text: "t", metadata: DATA } };
    host.fire("session.inbox.enqueued", { data: { sessionID: "ses_a", item } });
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

// OpenCode Desktop asks the person to enable the part again after each change of
// these files. Change them, and this hash, only when that is worth the question.
const HASH = "feddd8c2c73590c2a2be763025c6a0a1ce1881c6e39b772bc5496ac5fffccb68";

test("Given the shipped files of the part, Then they are the ones the person was asked about, and ask for no capability", () => {
  const files = readdirSync(PART).toSorted();
  expect(files).toEqual(["init.js", "plugin.toml"]);
  const hash = createHash("sha256");
  for (const file of files) hash.update(readFileSync(path.join(PART, file), "utf8"));
  expect(hash.digest("hex")).toBe(HASH);
  expect(readFileSync(path.join(PART, "plugin.toml"), "utf8")).not.toContain("capabilities");
});
