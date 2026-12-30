// The catch-up's part of the window in OpenCode Desktop (packages/workit-opencode/gui-workit/catch-up.js).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { compileFunction } from "node:vm";

const PART = path.join(import.meta.dir, "../../packages/workit-opencode/gui-workit");
const read = (file: string) => readFileSync(path.join(PART, file), "utf8");
const TYPE = "rpc.workit-catch-up.changed";

type Node = { kind: string; props: Record<string, any>; children: Node[]; text?: string };
type Slot = { at: string; render: (view: object, props: object) => Node | null };
const CARD = {
  name: "Catch-up",
  close: "Dismiss",
  quote: "Quote",
  title: "Needs you (2)",
  line: "Pick a color",
  away: "Away 5 h",
  asks: [
    { text: "Pick a color", advice: "I recommend: blue", quote: "Pick a color\nI recommend: blue" },
    { text: "Tabs?", advice: "", quote: "Tabs?" },
  ],
  rows: [{ label: "Done", text: "3 today" }],
};

/** A window that shows `routed`; `cards`: what the server part has, by id. */
const open = (cards: Record<string, object>, routed: object = { id: "ses_a" }) => {
  const calls: unknown[] = [];
  const loaded: string[] = [];
  const quoted: string[] = [];
  const slots = new Set<Slot>();
  const live = { listeners: 0, waits: 0, fires: 0, focus: 0, height: 900 };
  const connected = new Set<() => void>();
  const signal = () => ({
    Connect: (fn: () => void) => {
      connected.add(fn);
      live.listeners += 1;
      return {
        Disconnect: () => {
          connected.delete(fn);
          live.listeners -= 1;
        },
      };
    },
  });
  const heard: Record<string, (event: object) => unknown> = {};
  const services: Record<string, object> = {
    Server: {
      OnEvent: (type: string) => ({
        Connect: (fn: (event: object) => unknown) => void (heard[type] = fn),
      }),
      RpcAsync: async (rpc: string, method: string, input: { id: string }, options: object) => {
        calls.push([rpc, method, input, options]);
        return { ok: true, json: { output: cards[input.id] ?? {} } };
      },
    },
    Dialog: {},
    Sessions: { Routed: () => routed },
    Windows: { ParentBounds: () => ({ height: live.height }) },
    Composer: {
      TextChanged: signal(),
      FocusChanged: signal(),
      Submitted: signal(),
      Quotable: () => true,
      AttachQuote: ({ text }: { text: string }) => void quoted.push(text),
      Focus: () => void (live.focus += 1),
    },
  };
  const node =
    (kind: string) =>
    (props = {}, children: Node[] = []): Node => ({ kind, props, children });
  const ui = {
    ...Object.fromEntries(
      ["row", "col", "box", "frame", "spacer", "divider", "iconButton"].map((kind) => [
        kind,
        node(kind),
      ]),
    ),
    icon: (_name: string, props = {}) => node("icon")(props),
    text: (text: string, props = {}): Node => ({ kind: "text", props, children: [], text }),
    markdown: (props: { source: string }): Node => ({
      kind: "markdown",
      props,
      children: [],
      text: props.source,
    }),
  };
  const task = {
    wait: async () => void (live.waits += 1),
    defer: () => void (live.waits += 1),
  };
  const load = (name: string): any => {
    if (name === "@opencode/ui") return ui;
    if (name === "@opencode/plugin") return { defineWindow: (setup: unknown) => setup };
    loaded.push(name);
    const module = { exports: {} };
    compileFunction(read(name), ["require", "module", "task"])(load, module, task);
    return module.exports;
  };
  load("init.js")({
    GetService: (name: string) => services[name],
    CreateSignal: () => ({ Fire: () => void (live.fires += 1), Version: () => live.fires }),
    CreateEditor: () => ({}),
    AddDialog: () => {},
    AddSlot: (slot: Slot) => {
      slots.add(slot);
      return { Withdraw: () => void slots.delete(slot) };
    },
  });
  const view = {
    Memo: (_k: string, _v: string, build: () => Node) => build(),
    Handler: (fn: unknown) => fn,
  };
  const all = (at: Node | null): Node[] => (at ? [at, ...at.children.flatMap(all)] : []);
  const nodes = (sessionId = "ses_a") =>
    [...slots].flatMap(({ render }) => all(render(view, { sessionId })));
  return {
    calls,
    loaded,
    quoted,
    live,
    slots,
    texts: (session?: string) => nodes(session).flatMap(({ text }) => text ?? []),
    find: (key: string) => nodes().find(({ props }) => props.key === key),
    press: (key: string) =>
      nodes()
        .find(({ props }) => props.key === key)!
        .props.onPress(),
    escape: () =>
      nodes()
        .find(({ props }) => props.key === "card")!
        .props.onKey("Escape"),
    writes: () => [...connected].forEach((fn) => fn()),
    offer: async (data: object) =>
      heard[TYPE]({ data: { ...data, eventLocation: { directory: "/made/up" } } }),
  };
};

test("Given no catch-up, Then the part has no place in the window, no listener of its own, no timer and no request, and its code is not even loaded", async () => {
  const { slots, live, calls, loaded, offer } = open({ 1: { ...CARD, id: "1", isOpen: false } });
  const idle = { listeners: 2, waits: 0, fires: 0, focus: 0, height: 900 };
  expect(loaded).toEqual(["init.js"]);
  // Both are of the password field, which looks at when the person last wrote.
  expect({ ...live }).toEqual(idle);
  expect([slots.size, calls]).toEqual([0, []]);
  await offer({ session: "ses_a", id: "1" });
  await offer({ session: "ses_a" });
  expect(loaded).toEqual(["init.js", "./catch-up.js"]);
  // And again so after one was there.
  expect([slots.size, live.listeners, live.waits, calls.length]).toEqual([0, 2, 0, 1]);
});

test("Given one that comes by itself, Then it is one line with the first question and the absence; a click opens it, and only while it is open does it look at the window's height", async () => {
  const { slots, live, texts, press, offer, writes, find } = open({
    1: { ...CARD, id: "1", isOpen: false },
  });
  await offer({ session: "ses_a", id: "1" });
  expect([...slots].map(({ at }) => at)).toEqual(["composer.before"]);
  expect(texts()).toEqual(["Needs you (2)", "Pick a color", "Away 5 h"]);
  expect(live.listeners).toBe(2);
  press("line");
  expect(texts()).toEqual([
    "Needs you (2)",
    "1.",
    "Pick a color",
    "I recommend: blue",
    "2.",
    "Tabs?",
    "Done",
    "3 today",
  ]);
  expect(live.listeners).toBe(4);
  expect(find("body")!.props.maxH).toBe(320);
  const before = live.fires;
  writes();
  expect(live.fires).toBe(before);
  // The window got lower: the next key makes room for the message box.
  live.height = 480;
  writes();
  expect(live.fires).toBeGreaterThan(before);
  expect(find("body")!.props.maxH).toBe(150);
  press("line");
  expect(live.listeners).toBe(2);
});

test("Given the open card, Then each question has its quote in sight, which adds the whole question and leaves the card", async () => {
  const { quoted, texts, press, find, offer } = open({ 1: { ...CARD, id: "1", isOpen: true } });
  await offer({ session: "ses_a", id: "1" });
  expect(find("quote-0")!.props).toMatchObject({ help: "Quote", label: "Quote" });
  expect(find("quote-0")!.props.revealOnHover).toBeUndefined();
  press("quote-0");
  press("quote-1");
  expect(quoted).toEqual(["Pick a color\nI recommend: blue", "Tabs?"]);
  expect(texts()).toContain("Tabs?");
});

test("Given the cross, or Escape twice, Then it is gone and the message box has the keyboard", async () => {
  for (const isEscape of [false, true]) {
    const { slots, live, press, escape, offer } = open({ 1: { ...CARD, id: "1", isOpen: true } });
    await offer({ session: "ses_a", id: "1" });
    if (isEscape) {
      escape();
      expect([slots.size, live.focus]).toEqual([1, 0]);
      escape();
    } else press("dismiss");
    expect([slots.size, live.focus, live.listeners]).toEqual([0, 1, 2]);
  }
});

test("Given another session, a helper's one, or one that the line already told, Then the window asks for nothing or draws nothing", async () => {
  for (const routed of [{ id: "ses_b" }, { id: "ses_a", parentId: "ses_b" }, null]) {
    const { calls, slots, offer } = open({ 1: CARD }, routed as object);
    await offer({ session: "ses_a", id: "1" });
    expect([calls, slots.size]).toEqual([[], 0]);
  }
  const late = open({});
  await late.offer({ session: "ses_a", id: "1" });
  expect(late.calls).toEqual([["workit-catch-up", "take", { id: "1" }, { directory: "/made/up" }]]);
  expect(late.slots.size).toBe(0);
});

test("Given it is asked for again, Then the new one takes its place; and it stands only above its own session", async () => {
  const { slots, texts, offer } = open({
    1: { ...CARD, id: "1", isOpen: false },
    2: { ...CARD, id: "2", isOpen: true, title: "Needs you (1)" },
  });
  await offer({ session: "ses_a", id: "1" });
  await offer({ session: "ses_a", id: "2" });
  expect(slots.size).toBe(1);
  expect(texts()[0]).toBe("Needs you (1)");
  expect(texts("ses_b")).toEqual([]);
  await offer({ session: "ses_b" });
  expect(slots.size).toBe(1);
});
