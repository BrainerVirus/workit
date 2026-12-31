// The catch-up's part of the window in OpenCode Desktop (packages/workit-opencode/gui-workit/catch-up.js).
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { compileFunction } from "node:vm";

const PART = path.join(import.meta.dir, "../../packages/workit-opencode/gui-workit");
const read = (file: string) => readFileSync(path.join(PART, file), "utf8");
const TYPE = "rpc.workit-catch-up.changed";
/** The part listens all the time: when the person writes (both parts), and for them to come back. */
const LISTENERS = 6;
afterEach(() => {
  setSystemTime();
});

type Node = { kind: string; props: Record<string, any>; children: Node[]; text?: string };
type Slot = { at: string; render: (view: object, props: object) => Node | null };
const CARD = {
  name: "Catch-up",
  close: "Dismiss",
  quote: "Quote",
  comment: "Add an optional comment...",
  add: "Add comment",
  title: "Needs you (2)",
  line: "Pick a color",
  away: "Away 5 h",
  asks: [
    { text: "Pick a color", advice: "I recommend: blue", quote: "Pick a color\nI recommend: blue" },
    { text: "Tabs?", advice: "", quote: "Tabs?" },
  ],
  rows: [{ label: "Done", text: "3 today" }],
};

const SECRET = { key: "k", words: { title: "An agent asks for a secret", name: "npm login code" } };

/** A window that shows `routed`; `cards`: what the server part has, by id. */
const open = (
  cards: Record<string, object>,
  routed: object | null = { id: "ses_a" },
  { isQuotable = true, owed = () => undefined as string | undefined } = {},
) => {
  const calls: unknown[] = [];
  /** The sessions for which the window asked whether a catch-up is owed; `owed` is the id it gets. */
  const asked: string[] = [];
  const noted: { title: string; text: string }[] = [];
  let hasServer = true;
  const loaded: string[] = [];
  const quoted: string[] = [];
  const slots = new Set<Slot>();
  const live = { listeners: 0, waits: 0, fires: 0, focus: 0, dialogs: 0 };
  let field: ((view: object) => Node | null) | undefined;
  const signal = () => {
    const connected = new Set<(value?: unknown) => void>();
    return {
      Connect: (fn: () => void) => {
        connected.add(fn);
        live.listeners += 1;
      },
      fire: (value?: unknown) => connected.forEach((fn) => fn(value)),
    };
  };
  const signals = {
    focus: signal(),
    visible: signal(),
    routed: signal(),
    typed: signal(),
    submitted: signal(),
  };
  /** The box that is open, and its field. */
  let popover: { id: string; anchorKey: string } | null = null;
  let drawBox: ((view: object) => Node) | undefined;
  type Field = { text: string; keyed: (key: string) => void; focused: (is: boolean) => void };
  const heard: Record<string, (event: object) => unknown> = {};
  const services: Record<string, object> = {
    Server: {
      IsLocal: () => true,
      OnEvent: (type: string) => ({
        Connect: (fn: (event: object) => unknown) => void (heard[type] = fn),
      }),
      RpcAsync: async (
        rpc: string,
        method: string,
        input: { id: string; session: string },
        options: object,
      ) => {
        if (method === "back") {
          asked.push(input.session);
          // What 2.6.7 answers while it starts; without any connection the status is 0.
          if (!hasServer) return { ok: false, status: 503 };
          const id = owed();
          return { ok: true, status: 200, json: { output: id ? { id } : {} } };
        }
        calls.push([rpc, method, input, options]);
        if (rpc === "workit-secret")
          return { ok: true, json: { output: method === "open" ? { open: true } : SECRET } };
        return { ok: true, json: { output: cards[input.id] ?? {} } };
      },
    },
    Dialog: {
      Open: () => void (live.dialogs += 1),
      Close: () => void (live.dialogs -= 1),
    },
    Sessions: { Routed: () => routed, RoutedChanged: signals.routed },
    App: { VisibilityChanged: signals.visible },
    Popover: {
      Open: (spec: { id: string; anchorKey: string }) => void (popover = spec),
      Close: () => void (popover = null),
      IsOpen: (id: string) => popover?.id === id,
    },
    Layout: { Focus: () => {} },
    Composer: {
      TextChanged: signals.typed,
      Submitted: signals.submitted,
      AttachNote: (note: { title: string; text: string }) => void noted.push(note),
      Quotable: () => isQuotable,
      AttachQuote: ({ text }: { text: string }) => void quoted.push(text),
      Focus: () => void (live.focus += 1),
    },
  };
  const node =
    (kind: string) =>
    (props = {}, children: Node[] = []): Node => ({ kind, props, children });
  const ui = {
    ...Object.fromEntries(
      ["row", "col", "box", "frame", "spacer", "divider", "iconButton", "button", "field"].map(
        (kind) => [kind, node(kind)],
      ),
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
  const task = new Proxy<Record<string, unknown>>(
    {},
    {
      get: (_all, name) =>
        name === "defer" ? (fn: () => void) => fn() : async () => void (live.waits += 1),
    },
  );
  /** Whatever could wake the part later. */
  const timer = () => void (live.waits += 1);
  const load = (name: string): any => {
    if (name === "@opencode/ui") return ui;
    if (name === "@opencode/plugin") return { defineWindow: (setup: unknown) => setup };
    loaded.push(name);
    const module = { exports: {} };
    compileFunction(read(name), ["require", "module", "task", "setTimeout", "setInterval"])(
      load,
      module,
      task,
      timer,
      timer,
    );
    return module.exports;
  };
  load("init.js")({
    Disposing: { Connect: () => {} },
    GetService: (name: string) => services[name],
    CreateSignal: () => ({ Fire: () => void (live.fires += 1), Version: () => live.fires }),
    FocusChanged: signals.focus,
    CreateEditor: () => {
      const of: Field = { text: "", keyed: () => {}, focused: () => {} };
      return {
        of,
        KeyPressed: { Connect: (fn: Field["keyed"]) => void (of.keyed = fn) },
        FocusChanged: { Connect: (fn: Field["focused"]) => void (of.focused = fn) },
        Version: () => 0,
        Text: () => of.text,
        SetText: (text: string) => void (of.text = text),
        Focus: () => {},
      };
    },
    AddPopover: (spec: { render: (view: object) => Node }) => void (drawBox = spec.render),
    AddDialog: (dialog: { render: (view: object) => Node | null }) => void (field = dialog.render),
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
  const box = () => all(drawBox!(view));
  const comment = () => box().find(({ kind }) => kind === "field")!.props;
  const drawn = () => comment().editor.of as Field;
  const nodes = (sessionId = "ses_a") =>
    [...slots]
      .filter(({ at }) => at === "composer.before")
      .flatMap(({ render }) => all(render(view, { sessionId })));
  return {
    calls,
    asked,
    noted,
    signals,
    shows: (session: object | null) => {
      routed = session;
      signals.routed.fire(session);
    },
    server: (is: boolean) => void (hasServer = is),
    /** At which item the field stands, or null. */
    field: () => popover?.anchorKey ?? null,
    comment,
    boxTexts: () => box().flatMap(({ text }) => text ?? []),
    tick: () => box().find(({ kind }) => kind === "iconButton")!.props,
    types: (text: string) => void (drawn().text += text),
    fieldText: () => drawn().text,
    key: (name: string) => {
      const at = drawn();
      if (name === "Enter") comment().onSubmit();
      else at.keyed(name);
      at.focused(false);
    },
    /** A press beside it: the app closes it, and tells the part only that the keyboard is elsewhere. */
    pressBeside: () => {
      const at = drawn();
      popover = null;
      at.focused(false);
    },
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
    /** What the dialog of the password field shows. */
    dialog: () => all(field!(view)).flatMap(({ text }) => text ?? []),
    ask: () => heard["rpc.workit-secret.asked"]({ data: { id: "s", sessions: ["ses_a"] } }),
    places: () => [...slots].map(({ at }) => at),
    /** The app draws what depends on the height of its window. */
    resizes: (height: number) => {
      for (const { at, render } of slots)
        if (at === "window.bottom") expect(render(view, { height })).toBeNull();
    },
    offer: async (data: object) =>
      heard[TYPE]({ data: { ...data, eventLocation: { directory: "/made/up" } } }),
  };
};

test("Given no catch-up, Then the part has no place in the window, no timer and no request but the one at its start, and its code is not even loaded", async () => {
  const { slots, live, calls, loaded, offer } = open({ 1: { ...CARD, id: "1" } });
  const idle = { listeners: LISTENERS, waits: 0, fires: 0, focus: 0, dialogs: 0 };
  expect(loaded).toEqual(["init.js"]);
  expect({ ...live }).toEqual(idle);
  expect([slots.size, calls]).toEqual([0, []]);
  await offer({ session: "ses_a", id: "1" });
  await offer({ session: "ses_a" });
  expect(loaded).toEqual(["init.js", "./catch-up.js"]);
  // And again so after one was there.
  expect([slots.size, live.listeners, live.waits, calls.length]).toEqual([0, LISTENERS, 0, 1]);
});

test("Given a card, Then it comes open; a click folds it to one line with the first question and the absence, and only while it is open does it learn the window's height", async () => {
  const { places, live, texts, press, offer, resizes, find } = open({
    1: { ...CARD, id: "1" },
  });
  await offer({ session: "ses_a", id: "1" });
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
  expect(places()).toEqual(["composer.before", "window.bottom"]);
  const before = live.fires;
  resizes(860);
  expect(find("body")!.props.maxH).toBe(320);
  expect(live.fires).toBe(before);
  // The window got lower: the list makes room for the message box.
  resizes(440);
  expect(find("body")!.props.maxH).toBe(150);
  resizes(200);
  expect(find("body")!.props.maxH).toBe(60);
  expect(live.fires).toBe(before + 2);
  press("line");
  expect(places()).toEqual(["composer.before"]);
  expect(texts()).toEqual(["Needs you (2)", "Pick a color", "Away 5 h"]);
  expect(live.listeners).toBe(LISTENERS);
});

const MINUTE = 60_000;
const later = (minutes: number) => setSystemTime(new Date(Date.now() + minutes * MINUTE));
const LEAD = { id: "ses_a", directory: "/made/up" };

test("Given the open card, When the person quotes two questions, Then each has the comment box under it, Enter or the tick adds the question with their words, and the message box has the keyboard", async () => {
  const at = open({ 1: { ...CARD, id: "1" } });
  await at.offer({ session: "ses_a", id: "1" });
  expect(at.find("quote-0")!.props).toMatchObject({ help: "Quote", label: "Quote" });
  expect(at.find("quote-0")!.props.revealOnHover).toBeUndefined();
  at.press("quote-0");
  // Under the whole question, by a key that the app has for nothing of its own.
  expect(at.field()).toBe("catch-up-ask-0");
  expect(at.find("catch-up-ask-0")).toBeDefined();
  expect(at.boxTexts()).toEqual(["Pick a color\nI recommend: blue"]);
  expect(at.comment()).toMatchObject({
    keys: ["Escape"],
    placeholder: "Add an optional comment...",
  });
  at.types(" green ");
  at.key("Enter");
  expect([at.field(), at.live.focus]).toEqual([null, 1]);
  at.press("quote-1");
  expect([at.field(), at.fieldText()]).toEqual(["catch-up-ask-1", ""]);
  at.types("no");
  expect(at.tick()).toMatchObject({ icon: "check", label: "Add comment" });
  at.tick().onPress();
  expect(at.noted).toEqual([
    { title: "Pick a color\nI recommend: blue", text: "green" },
    { title: "Tabs?", text: "no" },
  ]);
  expect(at.quoted).toEqual([]);
  expect(at.texts()).toContain("Tabs?");
});

test("Given an empty field, Then Enter adds the question alone; and Escape adds nothing and drops the words", async () => {
  const at = open({ 1: { ...CARD, id: "1" } });
  await at.offer({ session: "ses_a", id: "1" });
  at.press("quote-0");
  at.types("  ");
  at.key("Enter");
  expect([at.quoted, at.noted]).toEqual([["Pick a color\nI recommend: blue"], []]);
  at.press("quote-1");
  at.types("no");
  at.key("Escape");
  expect([at.field(), at.quoted.length, at.noted]).toEqual([null, 1, []]);
  at.press("quote-1");
  expect(at.fieldText()).toBe("");
});

test("Given words in an open field, When the card is redrawn, replaced or taken away, Then both stay until the field closes, and then it happens", async () => {
  const at = open({
    1: { ...CARD, id: "1" },
    2: { ...CARD, id: "2", title: "Needs you (1)" },
  });
  await at.offer({ session: "ses_a", id: "1" });
  at.press("quote-1");
  at.types("not ");
  at.resizes(440);
  await at.offer({ session: "ses_a", id: "2" });
  await at.offer({ session: "ses_a" });
  expect([at.field(), at.fieldText(), at.texts()[0]]).toEqual([
    "catch-up-ask-1",
    "not ",
    "Needs you (2)",
  ]);
  at.types("yet");
  at.key("Enter");
  expect(at.noted).toEqual([{ title: "Tabs?", text: "not yet" }]);
  expect(at.texts()).toEqual([]);
});

test("Given a press beside the box, Then the words are there when the same question is quoted again, and never on another one", async () => {
  const at = open({ 1: { ...CARD, id: "1" } });
  await at.offer({ session: "ses_a", id: "1" });
  at.press("quote-1");
  at.types("maybe");
  at.pressBeside();
  at.press("quote-1");
  expect(at.fieldText()).toBe("maybe");
  at.pressBeside();
  at.press("quote-0");
  expect(at.fieldText()).toBe("");
});

test("Given a window that comes to the front, Then after a short gap it asks nothing, and after half an hour once", async () => {
  for (const [name, back, value] of [
    ["focus", "focus", true],
    ["shown again", "visible", true],
    ["first key", "typed", "h"],
  ] as const) {
    const at = open({ 1: { ...CARD, id: "1" } }, LEAD);
    // At its start nobody knows how long they were gone.
    expect(at.asked, name).toEqual(["ses_a"]);
    later(29);
    at.signals.focus.fire(false);
    later(29);
    at.signals[back].fire(value);
    expect(at.asked, name).toHaveLength(1);
    at.signals.focus.fire(false);
    later(30);
    at.signals[back].fire(value);
    at.signals.typed.fire("he");
    at.signals.visible.fire(true);
    expect(at.asked, name).toHaveLength(2);
  }
});

test("Given a window that stood in front all night, When it is left first and then used, Then it still asks", () => {
  const at = open({}, LEAD);
  later(500);
  at.signals.focus.fire(false);
  expect(at.asked).toHaveLength(1);
  later(1);
  at.signals.focus.fire(true);
  expect(at.asked).toHaveLength(2);
});

test("Given a clock that was set back, Then the next sign of the person asks", () => {
  const at = open({}, LEAD);
  later(-300);
  at.signals.typed.fire("h");
  expect(at.asked).toHaveLength(2);
});

test("Given no session or a helper's in the window, Then it asks once they open a lead's", () => {
  const at = open({}, null);
  at.signals.focus.fire(true);
  at.shows({ id: "ses_h", parentId: "ses_a", directory: "/made/up" });
  expect(at.asked).toEqual([]);
  at.shows(LEAD);
  expect(at.asked).toEqual(["ses_a"]);
});

test("Given a catch-up that is owed, Then the answer brings the card, open, and leaves the keyboard; while it stands the window asks for no other", async () => {
  const at = open({ 1: { ...CARD, id: "1" } }, LEAD, { owed: () => "1" });
  await Bun.sleep(5);
  expect(at.texts()).toContain("Tabs?");
  expect(at.live.focus).toBe(0);
  // The event names it too, a little later: a card that they folded meanwhile stays so.
  at.press("line");
  await at.offer({ session: "ses_a", id: "1" });
  expect(at.texts()).not.toContain("Tabs?");
  later(300);
  at.signals.focus.fire(true);
  expect(at.asked).toHaveLength(1);
  at.press("dismiss");
  later(300);
  at.signals.focus.fire(true);
  expect(at.asked).toHaveLength(2);
});

test("Given the session off the screen for a moment while the card comes, as at the app's start, When it is back, Then the card opens", async () => {
  const at = open({ 1: { ...CARD, id: "1" } }, LEAD, { owed: () => "1" });
  at.shows(null);
  await Bun.sleep(5);
  expect(at.texts()).toEqual([]);
  at.shows(LEAD);
  await Bun.sleep(5);
  expect(at.texts()).toContain("Tabs?");
  expect(at.asked).toHaveLength(2);
});

test("Given a server that is not ready yet, Then the next sign of the person asks again", async () => {
  const at = open({}, LEAD);
  later(60);
  at.server(false);
  at.signals.focus.fire(true);
  await Bun.sleep(5);
  at.server(true);
  at.signals.typed.fire("h");
  await Bun.sleep(5);
  at.signals.typed.fire("he");
  expect(at.asked).toHaveLength(3);
});

test("Given the cross, or Escape twice, Then it is gone and the message box has the keyboard", async () => {
  for (const isEscape of [false, true]) {
    const { slots, live, press, escape, offer, calls } = open({ 1: { ...CARD, id: "1" } });
    await offer({ session: "ses_a", id: "1" });
    if (isEscape) {
      escape();
      expect([slots.size, live.focus]).toEqual([1, 0]);
      escape();
    } else press("dismiss");
    expect([slots.size, live.focus, live.listeners]).toEqual([0, 1, LISTENERS]);
    // A part that loads again must not bring it back.
    expect(calls.at(-1)).toEqual([
      "workit-catch-up",
      "close",
      { id: "1" },
      { directory: "/made/up" },
    ]);
  }
});

test("Given another session, a helper's one, or one that the line already told, Then the window asks for nothing or draws nothing", async () => {
  for (const routed of [{ id: "ses_b" }, { id: "ses_a", parentId: "ses_b" }, null]) {
    const { calls, slots, offer } = open({ 1: CARD }, routed);
    await offer({ session: "ses_a", id: "1" });
    expect([calls, slots.size]).toEqual([[], 0]);
  }
  const late = open({});
  await late.offer({ session: "ses_a", id: "1" });
  expect(late.calls).toEqual([["workit-catch-up", "take", { id: "1" }, { directory: "/made/up" }]]);
  expect(late.slots.size).toBe(0);
});

test("Given it is asked for again, Then the new one takes its place; and it stands only above its own session", async () => {
  const { places, texts, offer } = open({
    1: { ...CARD, id: "1" },
    2: { ...CARD, id: "2", isOpen: true, title: "Needs you (1)" },
  });
  await offer({ session: "ses_a", id: "1" });
  await offer({ session: "ses_a", id: "2" });
  expect(places()).toEqual(["composer.before", "window.bottom"]);
  expect(texts()[0]).toBe("Needs you (1)");
  expect(texts("ses_b")).toEqual([]);
  await offer({ session: "ses_b" });
  expect(places()).toEqual(["composer.before", "window.bottom"]);
});

test("Given a command that needs a password while the card is open, Then both stand, and neither takes the other away", async () => {
  const { ask, dialog, live, texts, press, places, offer } = open({
    1: { ...CARD, id: "1" },
  });
  await offer({ session: "ses_a", id: "1" });
  await ask();
  expect(live.dialogs).toBe(1);
  expect(dialog()).toContain("npm login code");
  expect(texts()).toContain("Tabs?");
  press("dismiss");
  expect(places()).toEqual([]);
  expect(live.dialogs).toBe(1);
  expect(dialog()).toContain("npm login code");
});

test("Given a message box that takes no quote, Then the button opens no field", async () => {
  const { field, press, offer } = open({ 1: { ...CARD, id: "1" } }, undefined, {
    isQuotable: false,
  });
  await offer({ session: "ses_a", id: "1" });
  press("quote-0");
  expect(field()).toBeNull();
});
