// The hidden field's part of the window in OpenCode Desktop (packages/workit-opencode/gui-workit).
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { compileFunction } from "node:vm";

const PART = path.join(import.meta.dir, "../../packages/workit-opencode/gui-workit");
const source = readFileSync(path.join(PART, "init.js"), "utf8");

test("Given the part's files, Then they are the ones that people enabled: a change of one asks each of them again", () => {
  const files = readdirSync(PART).toSorted();
  expect(files).toEqual(["catch-up.js", "init.js", "plugin.toml"]);
  const hash = createHash("sha256");
  for (const file of files)
    hash.update(`${file}\0${readFileSync(path.join(PART, file), "utf8")}\0`);
  // Changed on purpose? Then take the new hash, and say in the changelog that OpenCode Desktop asks again.
  expect(hash.digest("hex")).toBe(
    "7a1b4fd2aa5a2fe124ee6e3333fec35c5cbbb4a79dfee15f91846eaa66fa3e15",
  );
});

test("Given the part's source, Then it adds one dialog and nothing else, asks for one capability, and has no words of its own", () => {
  expect(source.match(/ctx\.Add\w+/gu)).toEqual(["ctx.AddDialog"]);
  expect(readFileSync(path.join(PART, "plugin.toml"), "utf8")).toContain(
    'capabilities = ["server-rpc"]\n',
  );
  expect(source).not.toMatch(/ui\.text\("|text: "|placeholder: "/u);
});

type Node = { kind: string; props: Record<string, any>; children: Node[]; text?: string };
const WORDS = {
  invite: "invite",
  title: "title",
  nameLabel: "what",
  name: "npm login code",
  asker: "who",
  whyLabel: "because",
  why: "why",
  only: "only",
  scroll: "",
  command: "npm publish",
  place: "place",
  placeholder: "type",
  promise: "promise",
  odd: "not taken",
  late: "too late",
  decline: "No",
  run: "Yes",
};

/** A window that shows `routed`, on a server here or elsewhere. */
const open = ({ routed = "ses_a", local = true, composer = "signals" } = {}) => {
  const listeners: Record<string, (event: object) => unknown> = {};
  const calls: [string, Record<string, unknown>][] = [];
  const editors: { text: string }[] = [];
  const typed: (() => void)[] = [];
  const signals = Object.fromEntries(
    ["TextChanged", "Submitted"].map((name) => [
      name,
      { Connect: (fn: () => void) => void typed.push(fn) },
    ]),
  );
  let focused = 0;
  let spec: { render: (view: object) => Node | null; onDismiss: () => void };
  let shown = false;
  const services: Record<string, object> = {
    Server: {
      IsLocal: () => local,
      OnEvent: (type: string) => ({
        Connect: (fn: (event: object) => unknown) => void (listeners[type] = fn),
      }),
      RpcAsync: async (_id: string, method: string, input: Record<string, unknown>) => {
        calls.push([method, input]);
        const output =
          method === "take" ? (input.local ? { key: "k", words: WORDS } : {}) : { open: true };
        return { ok: true, json: { output } };
      },
    },
    // The app may tell the part of a close that the part asked for.
    Dialog: {
      Open: () => void (shown = true),
      Close: () => {
        shown = false;
        spec.onDismiss();
      },
    },
    Sessions: { Routed: () => ({ id: routed }) },
    ...(composer === "none" ? {} : { Composer: composer === "signals" ? signals : {} }),
  };
  const node =
    (kind: string) =>
    (props = {}, children: Node[] = []): Node => ({ kind, props, children });
  const ui = {
    ...Object.fromEntries(
      ["row", "col", "box", "field", "button"].map((kind) => [kind, node(kind)]),
    ),
    text: (text: string, props = {}): Node => ({ kind: "text", props, children: [], text }),
  };
  const modules: Record<string, object> = {
    "@opencode/ui": ui,
    "@opencode/plugin": { defineWindow: (setup: unknown) => setup },
  };
  const module = { exports: {} as (ctx: object) => void };
  compileFunction(source, ["require", "module", "task"])((name: string) => modules[name], module, {
    defer: (fn: () => void) => fn(),
    wait: (seconds: number) => Bun.sleep(seconds * 1_000),
  });
  module.exports({
    GetService: (name: string) => services[name],
    CreateSignal: () => ({ Fire: () => {}, Version: () => 0 }),
    CreateEditor: () => {
      const editor = { text: "" };
      editors.push(editor);
      return {
        Text: () => editor.text,
        SetText: (text: string) => void (editor.text = text),
        Version: () => 0,
        Focus: () => void (focused += 1),
      };
    },
    AddDialog: (given: typeof spec) => void (spec = given),
  });
  const view = {
    Memo: (_k: string, _v: string, build: () => Node) => build(),
    Handler: (fn: unknown) => fn,
  };
  const all = (at: Node | null): Node[] => (at ? [at, ...at.children.flatMap(all)] : []);
  const nodes = () => (shown ? all(spec.render(view)) : []);
  return {
    calls,
    editors,
    /** A key in the message box. */
    types: () => typed[0](),
    focused: () => focused,
    nodes,
    dismiss: () => spec.onDismiss(),
    press: (key: string) =>
      nodes()
        .find(({ props }) => props.key === key)!
        .props.onPress(),
    answers: () => calls.filter(([method]) => method === "answer").map(([, input]) => input),
    asked: (id: string, anywhere = false) =>
      listeners["rpc.workit-secret.asked"]({ data: { id, sessions: ["ses_a"], anywhere } }),
    over: (id: string) => listeners["rpc.workit-secret.over"]({ data: { id } }),
  };
};

test("Given a question of the session on the screen, Then the field is hidden, and Run it sends what was typed once and forgets it", async () => {
  const host = open();
  expect(host.nodes()).toEqual([]);
  await host.asked("q1");
  expect(host.nodes().find(({ kind }) => kind === "field")!.props.secure).toBe(true);
  // The person clicks it: what they write elsewhere must not go into it.
  expect(host.focused()).toBe(0);
  expect(host.nodes().flatMap(({ text }) => text ?? [])).toEqual(
    "title,who,what,npm login code,because,why,only,npm publish,place,promise".split(","),
  );
  host.press("run");
  expect(host.answers()).toEqual([]);
  host.editors[0].text = "made-up";
  host.press("run");
  expect(host.answers()).toEqual([{ id: "q1", key: "k", value: "made-up" }]);
  expect(host.editors[0].text).toBe("");
  expect(host.nodes()).toEqual([]);
});

test("Given Decline or Escape, Then an answer without a value goes, also when something was typed", async () => {
  const host = open();
  for (const [id, act] of [
    ["q1", () => host.press("decline")],
    ["q2", () => host.dismiss()],
  ] as const) {
    await host.asked(id);
    host.editors.at(-1)!.text = "made-up";
    act();
  }
  expect(host.answers()).toEqual([
    { id: "q1", key: "k" },
    { id: "q2", key: "k" },
  ]);
});

test("Given a question of another session, or a second one, Then this window leaves it, until any window may take it", async () => {
  const host = open({ routed: "ses_b" });
  await host.asked("q1");
  expect(host.calls).toEqual([]);
  await host.asked("q1", true);
  await host.asked("q2", true);
  expect(host.calls.map(([method, { id }]) => [method, id])).toEqual([
    ["take", "q1"],
    ["open", "q1"],
  ]);
});

test("Given a question that is over, Then the field closes; another one's end changes nothing", async () => {
  const host = open();
  await host.asked("q1");
  host.over("q0");
  expect(host.nodes()).not.toEqual([]);
  host.over("q1");
  expect(host.nodes()).toEqual([]);
  expect(host.answers()).toEqual([]);
});

test("Given a question that ends while the person types, Then what they typed is gone, and the field stays for the rest until they close it", async () => {
  const host = open();
  await host.asked("q1");
  host.editors[0].text = "made";
  host.over("q1");
  expect(host.editors[0].text).toBe("");
  expect(host.nodes().map(({ text }) => text)).toContain("too late");
  host.editors[0].text = "-up";
  host
    .nodes()
    .find(({ kind }) => kind === "field")!
    .props.onSubmit();
  expect(host.nodes()).toEqual([]);
  expect(host.editors[0].text).toBe("");
  expect(host.answers()).toEqual([]);
});

test("Given a server on another machine, Then no field opens", async () => {
  const host = open({ local: false });
  await host.asked("q1");
  expect(host.calls).toEqual([["take", { id: "q1", local: false }]]);
  expect(host.nodes()).toEqual([]);
});

test("Given a person who types in the message box, Then the field opens only 2 seconds after they stop; a question that ends before opens none", async () => {
  const host = open();
  host.types();
  const asked = host.asked("q1") as Promise<void>;
  await Bun.sleep(1_200);
  host.types();
  await Bun.sleep(1_200);
  expect(host.nodes()).toEqual([]);
  expect(host.calls).toHaveLength(1);
  await asked;
  expect(host.nodes()).not.toEqual([]);
  host.press("decline");
  host.types();
  const next = host.asked("q2") as Promise<void>;
  await Bun.sleep(10);
  host.over("q2");
  await next;
  expect(host.nodes()).toEqual([]);
  expect(host.answers()).toEqual([{ id: "q1", key: "k" }]);
}, 15_000);

test("Given a value with a control character, Then it is not sent, and the field says so and is empty", async () => {
  const host = open();
  await host.asked("q1");
  host.editors[0].text = "made\0up";
  host.press("run");
  expect(host.answers()).toEqual([]);
  expect(host.editors[0].text).toBe("");
  expect(host.nodes().map(({ text }) => text)).toContain("not taken");
});

test.each(["none", "empty"])(
  "Given an app whose message box says nothing (%s), Then the part loads and asks",
  async (composer) => {
    const host = open({ composer });
    await host.asked("q1");
    expect(host.nodes()).not.toEqual([]);
  },
);
