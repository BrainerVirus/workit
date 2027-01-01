// The mod's engine test for the catch-up above the prompt, run by
// test/workit-claude-code/catch-up-band.test.ts through `claude plugin test`, as
// sessions-pane.tsx is.
import { expect, mock, test } from "claude-code/testing";

const absence = { away: { from: "2026-12-25T08:00:00.000Z" }, view: "session" };
const item = (id: string, sign: string, text: string, more = {}) => ({ id, sign, text, ...more });
const DATA = {
  version: 1,
  words: { small: "Make small", open: "Open", all: "Show all", more: "{count} more" },
  absence,
  title: "You were away 2 h.",
  away: "2 h away",
  hosts: ["https://github.com/"],
  tabs: [
    {
      id: "needs",
      name: "Needs you",
      count: "12",
      none: "Nothing needs you.",
      items: Array.from({ length: 12 }, (_, at) =>
        item(`q${at}`, "open", `Question ${at}?`, { note: "yes" }),
      ),
    },
    { id: "now", name: "Now", count: "", none: "Nothing is running.", items: [] },
    {
      id: "news",
      name: "New",
      count: "2",
      none: "Nothing new.",
      items: [
        item("a", "done", "A result", {
          link: { label: "#7", url: "https://github.com/acme/shop/pull/7" },
        }),
        item("b", "done", "Another", { link: { label: "#8", url: "https://evil.example/8" } }),
      ],
    },
  ],
};
const TEXT = "You were away 2 h.\n\nNeeds you\n  1. Question 0?";

type World = {
  files: Map<string, string>;
  asked: any[];
  logged: string[];
  opened: string[];
  sent: string[];
};
/** What is beneath the mod; its prompt hook leaves `left` when the mod says that the band shows. */
const world = (on: never, { answer = JSON.stringify(DATA), left = "" } = {}): World => {
  const files = new Map<string, string>();
  const asked: any[] = [];
  const logged: string[] = [];
  const opened: string[] = [];
  const sent: string[] = [];
  const hook = on as (event: string, handler: (_: unknown, e: any) => unknown) => void;
  hook("prompt.submit", async (_, e) => {
    sent.push(e.text);
    // The hook is a process of its own, which takes its time to start.
    for (let nth = 0; nth < 50 && files.size === 0; nth++) await Promise.resolve();
    const seen = [...files].find(([file]) => file.endsWith(".seen.json"));
    // One absence is told once.
    if (seen && files.size === 1 && JSON.parse(seen[1]).shows)
      files.set(
        seen[0].replace(".seen.", ".back."),
        left || JSON.stringify({ ...absence, text: TEXT }),
      );
    return { text: e.text };
  });
  hook("turn.complete", () => ({ text: "" }));
  hook("process.hookEnv", () => ({
    value: { CLAUDE_PLUGIN_ROOT: "/plugin", CLAUDE_PLUGIN_DATA: "/data", CLAUDE_PID: "7" },
  }));
  hook("session.id", () => ({ value: "s-a" }));
  hook("session.cwd", () => ({ value: "/repo" }));
  hook("session.model", () => ({ value: "claude-opus-5-6" }));
  hook("session.messages", () => ({ value: [] }));
  hook("fs.read", (_, e) =>
    files.has(e.path) ? { value: files.get(e.path) } : { deny: "ENOENT" },
  );
  hook("fs.write", (_, e) => {
    files.set(e.path, e.data ?? e.content ?? e.text);
    return { value: undefined };
  });
  hook("process.run", (_, e) => {
    const payload = JSON.parse(e.stdin ?? e.init?.stdin);
    const isOurs = payload.hook_event_name === "WorkitCatchUp";
    if (isOurs) asked.push(payload);
    return {
      value: {
        exitCode: 0,
        stdout: isOurs ? answer : "{}",
        stderr: "",
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    };
  });
  hook("ui.log", (_, e) => {
    logged.push(e.text);
    return { value: undefined };
  });
  hook("ui.open", (_, e) => {
    opened.push(e.id);
    return { value: { isPlaced: true } };
  });
  return { files, asked, logged, opened, sent };
};

const band = (surface: "terminal" | "desktop" | "vscode", more = {}) =>
  ({
    plugin: "workit",
    component: "AbovePrompt",
    surface,
    viewport: { columns: 100, rows: 40 },
    props: {
      hasSurvey: false,
      isCollapsed: false,
      isWorking: false,
      maxRows: 12,
      bodyColumns: 95,
      scroll: { offset: 0, bodyRows: 11 },
      view: {},
      ...more,
    },
  }) as const;
const typed = (kind = "composer") =>
  ({ text: "I am back", wait: false, origin: { kind } }) as never;
/** Until what the mod began beside the turn is over: its calls take turns with these. */
const settle = async ($: any) => {
  for (let nth = 0; nth < 40; nth++) await $.prompt.submit(typed("sdk"));
};

for (const surface of ["terminal", "desktop", "vscode"] as const)
  test(`${surface}: it comes at the return, gets small by its button and by the next message`, async ($, on) => {
    const { asked, logged, opened } = world(on as never);
    const ui = await $.ui.mount(band(surface));
    expect(await ui.find({ type: "Text", text: /away/ })).toBeUndefined();

    await $.prompt.submit(typed());
    await settle($);
    expect(asked[0].last).toEqual(absence);
    expect(await ui.find({ type: "Text", text: "You were away 2 h." })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /Question 0\? · yes/ })).toBeDefined();
    // Ten rows: the title, the head, seven questions and the line for the rest.
    expect(await ui.find({ type: "Text", text: /Question 7/ })).toBeUndefined();
    expect(await ui.find({ type: "Text", text: /7 more/ })).toBeDefined();

    await ui.press({ key: "small" });
    expect(await ui.find({ type: "Text", text: "2 h away · Needs you 12 · New 2" })).toBeDefined();
    await ui.press({ key: "open" });
    await ui.press({ key: "all" });
    expect(opened).toEqual(["wk-catch-up"]);

    // The band makes place for the next message.
    await $.prompt.submit(typed());
    await settle($);
    expect(await ui.find({ key: "open" })).toBeDefined();
    expect(asked).toHaveLength(2);
    expect(logged).toEqual([]);
    await ui.unmount();
  });

test("no button has a key: a digit or a letter is the start of a message", async ($, on) => {
  world(on as never);
  const ui = await $.ui.mount(band("terminal"));
  await $.prompt.submit(typed());
  await settle($);
  const keys = async () => JSON.stringify(await ui.drawn());
  expect(await keys()).not.toContain("hotkey");
  await ui.press({ key: "small" });
  expect(await keys()).not.toContain("hotkey");
});

test("a narrow band leaves the command out of the line for the rest", async ($, on) => {
  world(on as never);
  const ui = await $.ui.mount(band("terminal", { bodyColumns: 35 }));
  await $.prompt.submit(typed());
  await settle($);
  expect(await ui.find({ key: "all" })).toBeDefined();
  expect(await ui.find({ type: "Text", text: "/wk-catch-up" })).toBeUndefined();
  await ui.redraw({ ...band("terminal").props, bodyColumns: 45 });
  expect(await ui.find({ type: "Text", text: "/wk-catch-up" })).toBeDefined();
});

test("the pane has all of it, with links only to the hosts of the catch-up", async ($, on) => {
  world(on as never);
  const ui = await $.ui.mount(band("terminal"));
  await $.prompt.submit(typed());
  await settle($);
  await ui.press({ key: "all" });
  const pane = await $.ui.mount({
    plugin: "workit",
    component: "Pane",
    surface: "terminal",
    requestId: "wk-catch-up",
    props: {
      title: "Workit",
      isFocused: true,
      bodyColumns: 60,
      placement: "dock",
      scroll: { offset: 0, bodyRows: 30 },
      view: {},
    },
  });
  expect(await pane.find({ type: "Text", text: /Question 11/ })).toBeDefined();
  expect(await pane.find({ type: "Text", text: /Nothing is running/ })).toBeDefined();
  const drawn = JSON.stringify(await pane.drawn());
  expect(drawn).toContain("https://github.com/acme/shop/pull/7");
  expect(drawn).not.toContain("evil.example");
});

test("the command: an app that cannot show a pane gets the text, and no pane opens", async ($, on) => {
  const { asked, opened } = world(on as never, { answer: '{"text":"Needs you (1)"}' });
  await settle($);
  const ran = await $.command.run({ command: "wk-catch-up", args: "" });
  expect(ran).toMatchObject({ text: "Needs you (1)" });
  expect(asked[0].isAsked).toBe(true);
  expect(opened).toEqual([]);
});

test("the command in an app that draws the card: the agent gets what asks for it, once the command is over", async ($, on) => {
  const clock = mock.clock(on);
  const { opened, sent } = world(on as never, { answer: '{"prompt":"Workit: draw it"}' });
  await settle($);
  const ran = await $.command.run({ command: "wk-catch-up", args: "" });
  expect(ran).toMatchObject({ text: "The catch-up comes as a card." });
  expect(sent).not.toContain("Workit: draw it");
  await clock.advance(50);
  expect(sent.filter((text) => text === "Workit: draw it")).toHaveLength(1);
  expect(opened).toEqual([]);
});

test("a collapsed band, a survey or a program's prompt: the hook is not told that it shows", async ($, on) => {
  const { files, asked } = world(on as never);
  for (const more of [{ isCollapsed: true }, { hasSurvey: true }, { maxRows: 5 }]) {
    const ui = await $.ui.mount(band("terminal", more));
    await $.prompt.submit(typed());
    await settle($);
    expect(JSON.parse([...files.values()][0]).shows).toBe(false);
    await ui.unmount();
  }
  expect(asked).toEqual([]);
});

test("no screen: no word to the hook, and no file", async ($, on) => {
  const { files } = world(on as never);
  await $.prompt.submit(typed());
  await settle($);
  expect(files.size).toBe(0);
});

test("what cannot be drawn stands in the conversation, whole", async ($, on) => {
  const { logged } = world(on as never, { answer: '{"version":2}' });
  const ui = await $.ui.mount(band("terminal"));
  await $.prompt.submit(typed());
  await settle($);
  expect(logged).toEqual(["You were away 2 h.", "Needs you", "  1. Question 0?"]);
  expect(await ui.find({ type: "Button" })).toBeUndefined();
});

test("a damaged file of the hook: the band shows what is open now", async ($, on) => {
  const { asked } = world(on as never, { left: '{"away":' });
  const ui = await $.ui.mount(band("terminal"));
  await $.prompt.submit(typed());
  await settle($);
  expect(asked[0].last).toBeNull();
  expect(await ui.find({ key: "small" })).toBeDefined();
});

const other = {
  name: "other",
  register(on: any) {
    on("ui.render", { component: "AbovePrompt" }, async ($: any, e: any) =>
      $.ui.resolve(e).Text({ children: ["the row of another plugin"] }),
    );
  },
};
test("another plugin's row stays as it is", { plugins: [other] }, async ($, on) => {
  world(on as never);
  const ours = await $.ui.mount(band("terminal"));
  const theirs = await $.ui.mount({ ...band("terminal"), plugin: "other" });
  await $.prompt.submit(typed());
  await settle($);
  expect(await ours.find({ key: "small" })).toBeDefined();
  expect(await theirs.find({ type: "Text", text: "the row of another plugin" })).toBeDefined();
});
