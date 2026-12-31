// The hidden field in OpenCode's terminal: what it draws at any size, and which keys it takes.
import { expect, test } from "bun:test";
import { secretWords } from "@/packages/workit-core/src/core/secret/words";
import { watchSecrets } from "@/packages/workit-opencode/src/tui/secret";
import { fieldRows, wrapped } from "@/packages/workit-opencode/src/tui/secret-layout";
import { displayWidth } from "@/packages/workit-opencode/src/tui/sessions";

const words = (command: string, locale = "es", why = "w ".repeat(100).trim()) =>
  secretWords(
    {
      name: "n".repeat(60),
      why,
      command,
      cwd: `/srv/${"deep/".repeat(20)}`,
      env: "NPM_CONFIG_OTP",
      asker: { kind: "agent", session: "s".repeat(60) },
    },
    locale,
  );
/** 80x24, less what the app keeps at the sides. */
const SMALL = { width: 72, height: 24, offset: 0, typed: 200 };
const LONG = Array.from({ length: 500 }, (_, at) => `f${at}.sql`)
  .join(" ")
  .slice(0, 4_000);

test.each(["en", "es", "pt"])(
  "in %s the longest question fits 80x24, with the field and both answers in view",
  (locale) => {
    const long = words(LONG, locale);
    const { rows, last } = fieldRows(long, SMALL);
    expect(rows.length).toBeLessThanOrEqual(SMALL.height - 4);
    expect(Math.max(...rows.map(displayWidth))).toBeLessThanOrEqual(SMALL.width);
    const text = rows.join("\n");
    for (const part of ["> ••", long.run, long.decline, "NPM_CONFIG_OTP"])
      expect(text).toContain(part);
    expect(last).toBeGreaterThan(0);
  },
);

test.each(["en", "es", "pt"])(
  "in %s it fits a terminal of 40x24 and one of 30x31, less 8 columns: the reason gives way",
  (locale) => {
    const long = { ...words(LONG, locale), place: "In /home/person/projects/some/place" };
    for (const [width, height] of [
      [32, 24],
      [22, 31],
    ]) {
      const { rows, view } = fieldRows(long, { width, height, offset: 400, typed: 200 });
      expect(rows.length).toBeLessThanOrEqual(height - 4);
      expect(Math.max(...rows.map(displayWidth))).toBeLessThanOrEqual(width);
      expect(view).toBeGreaterThanOrEqual(3);
      const text = rows.join("\n");
      for (const part of ["> ••", long.run, long.decline, "w…"]) expect(text).toContain(part);
    }
  },
);

test("scrolling shows every character of the command, and stops at its end", () => {
  const long = words(LONG);
  const { last, view } = fieldRows(long, SMALL);
  const seen = new Map<number, string>();
  for (let offset = 0; offset <= last + 5; offset += 1) {
    const from = Math.min(offset, last);
    const { rows } = fieldRows(long, { ...SMALL, offset });
    const above = rows.findIndex((row) => row.startsWith(long.only));
    rows.slice(above + 1, above + 1 + view).forEach((row, at) => seen.set(from + at, row.slice(2)));
  }
  expect(seen.size).toBe(last + view);
  expect([...seen.values()].join("")).toBe(LONG);
});

test("a short command stands whole, with air around it and no sign of a scroll", () => {
  const size = { width: 72, height: 40, offset: 3, typed: 0 };
  const { rows, last } = fieldRows(words("npm publish", "en", "npm asks"), size);
  expect(last).toBe(0);
  expect(rows).toContain("  npm publish");
  // First Workit's own words, then who asks, and only then the agent's, each under its label.
  expect(rows.slice(0, 7)).toEqual([
    "An agent asks for a secret",
    "The agent of",
    `  "${"s".repeat(60)}" asks`,
    "What to type, in the agent's words:",
    `  "${"n".repeat(60)}"`,
    "Why, in the agent's words:",
    '  "npm asks"',
  ]);
  expect(rows).toContain("");
  expect(rows.join("\n")).not.toContain("↑↓");
});

test("Given a name, a reason and a title that copy a line of Workit's, Then no row of theirs starts where Workit's do", () => {
  const line = "Only this command gets it, once:";
  // At each length another word is the first of a row; a title is cut to 60 characters.
  for (const width of [40, 72])
    for (const pad of Array.from({ length: 80 }, (_, length) => "x".repeat(length))) {
      const copied = secretWords(
        {
          name: `${pad.slice(0, 27)} ${line}`,
          why: `${pad} ${line} npm whoami`,
          command: "npm publish",
          cwd: "/srv",
          asker: { kind: "helper", session: `${pad.slice(0, 27)} ${line}` },
        },
        "en",
      );
      const { rows } = fieldRows(copied, { width, height: 40, offset: 0, typed: 0 });
      expect(rows.filter((row) => /^"?Only/u.test(row))).toEqual([line]);
    }
});

test("wide letters count two cells, and nothing is lost at a cut", () => {
  const text = "漢字".repeat(20);
  const rows = wrapped(text, 7);
  expect(Math.max(...rows.map(displayWidth))).toBeLessThanOrEqual(7);
  expect(rows.join("")).toBe(text);
});

type Listener = (event: { details: { type: string; data?: unknown; location?: unknown } }) => void;
/** A terminal that shows `sessionID`; the server hands the question out once. */
const terminal = ({ sessionID = "ses_a", draws = true, serves = true, mayOpen = true } = {}) => {
  /** The newest first, as `prependListener` puts them; one that stops a key keeps it from the app. */
  const keys = new Map<string, ((event: any) => void)[]>();
  const calls: [string, Record<string, any>][] = [];
  let listener: Listener | undefined;
  let drawn: { content: string } | null = null;
  let line: { at: string; text: string } | null = null;
  let onClose: (() => void) | undefined;
  let isShown = 0;
  const stop = watchSecrets(
    {
      renderer: {
        width: 80,
        height: 24,
        on: () => {},
        off: () => {},
        keyInput: {
          prependListener: (name: string, fn: (event: any) => void) =>
            void keys.set(name, [fn, ...(keys.get(name) ?? [])]),
          off: (name: string, fn: unknown) => {
            const left = (keys.get(name) ?? []).filter((one) => one !== fn);
            if (left.length > 0) keys.set(name, left);
            else keys.delete(name);
          },
        },
      },
      theme: { text: { base: "white" } },
      client: {
        rpc: () => ({
          take: async (input: object) => {
            calls.push(["take", input]);
            return serves && !("busy" in input)
              ? { key: "k", words: words("npm publish", "en", "npm asks") }
              : {};
          },
          open: async (input: object) => {
            calls.push(["open", input]);
            return { open: mayOpen };
          },
          answer: async (input: object) => void calls.push(["answer", input]),
        }),
      },
      data: {
        listen: (fn: Listener) => {
          listener = fn;
          return () => void (listener = undefined);
        },
      },
      ui: {
        router: { current: () => ({ sessionID }) },
        slot: ({ append, render }: { append: string; render: () => unknown }) => {
          const drawnLine = render() as { content: string };
          line = {
            at: append,
            get text() {
              return drawnLine.content;
            },
          };
          return () => void (line = null);
        },
        dialog: {
          show: (render: () => unknown, close?: () => void) => {
            // As the app does it: the dialog that stands there is told first.
            onClose?.();
            drawn = render() as typeof drawn;
            onClose = close;
            isShown += 1;
          },
          set: () => {},
          clear: () => {
            onClose?.();
            drawn = null;
            onClose = undefined;
          },
        },
      },
    },
    async () => {
      if (!draws) throw new Error("no such module");
      return {
        TextRenderable: class {
          content: string;
          constructor(_renderer: unknown, options: object) {
            this.content = (options as { content: string }).content;
          }
        },
      };
    },
  );
  const tell = async (type: string, data: object) => {
    listener?.({ details: { type: `rpc.workit-secret.${type}`, data, location: "here" } });
    await Bun.sleep(1);
  };
  const press = (name: string, sequence = name, more: object = {}) => {
    let wasStopped = false;
    const preventDefault = () => void (wasStopped = true);
    const event = { name, sequence, ctrl: false, meta: false, preventDefault, ...more };
    for (const fn of keys.get("keypress") ?? []) fn({ ...event, stopPropagation: () => {} });
    return wasStopped;
  };
  const asked = (id: string, anywhere = false) =>
    tell("asked", { id, sessions: ["ses_a"], anywhere });
  const chord = () => press("y", "\u0019", { ctrl: true });
  return {
    calls,
    stop,
    line: () => line,
    chord,
    /** A question whose field the person opened. */
    opened: async (id: string) => {
      await asked(id);
      expect(chord()).toBe(true);
    },
    screen: () => drawn?.content ?? null,
    listens: () => keys.size > 0,
    asked,
    over: (id: string) => tell("over", { id }),
    /** The app closes the dialog, as at a click beside it; with a text it opens one of its own there. */
    closes: (own?: string) => {
      onClose?.();
      onClose = undefined;
      drawn = own ? { content: own } : null;
    },
    shows: () => isShown,
    press,
    paste: (text: string) => {
      for (const fn of keys.get("paste") ?? []) fn({ text, preventDefault: () => {} });
    },
    answers: () => calls.filter(([method]) => method === "answer").map(([, input]) => input),
  };
};

test("Given a question, When the person types and presses Enter, Then dots show, no key goes on, and the value goes once", async () => {
  const app = terminal();
  expect(app.listens()).toBe(false);
  await app.opened("q1");
  app.press("return", "\r");
  expect(app.answers()).toEqual([]);
  for (const letter of "Zq7") expect(app.press(letter)).toBe(true);
  app.press("backspace", "\u007F");
  app.press("left", "\u001B[D");
  app.paste("-pasted\n");
  expect(app.screen()).toContain(`> ${"•".repeat(9)}▏`);
  expect(app.screen()).not.toMatch(/Zq|pasted/u);
  app.press("return", "\r");
  expect(app.answers()).toEqual([{ id: "q1", key: "k", value: "Zq-pasted" }]);
  expect(app.screen()).toBeNull();
  expect(app.listens()).toBe(false);
});

const DECLINES: [string, (app: ReturnType<typeof terminal>) => unknown][] = [
  ["Escape", (app) => app.press("escape", "\u001B")],
  ["Ctrl+C", (app) => app.press("c", "\u0003", { ctrl: true })],
];
test.each(DECLINES)("Given %s, Then an answer without a value goes, once", async (_what, act) => {
  const app = terminal();
  await app.opened("q1");
  app.press("x");
  act(app);
  expect(app.answers()).toEqual([{ id: "q1", key: "k" }]);
  expect(app.screen()).toBeNull();
  expect(app.listens()).toBe(false);
});

/** The question has ended under an open field: every key is held and thrown away until they close it. */
const holds = async (app: ReturnType<typeof terminal>, line: string, answers: object[] = []) => {
  expect(app.screen()).toStartWith(line);
  for (const letter of "made-up") expect(app.press(letter)).toBe(true);
  app.paste("made-up");
  app.press("backspace", "\u007F");
  expect(app.screen()).toStartWith(line);
  expect(app.press("return", "\r")).toBe(true);
  await Bun.sleep(40);
  expect(app.screen()).toBeNull();
  expect(app.listens()).toBe(false);
  expect(app.answers()).toEqual(answers);
};
const TYPED: [string, (app: ReturnType<typeof terminal>) => void][] = [
  ["empty", () => {}],
  ["typed into", (app) => void app.press("x")],
  ["typed into and emptied", (app) => void (app.press("x"), app.press("backspace", "\u007F"))],
];

test.each(TYPED)(
  "Given a field that is %s, When its question ends, Then it says so, and no key goes on until they close it",
  async (_what, type) => {
    const app = terminal();
    await app.opened("q1");
    type(app);
    await app.over("q1");
    await holds(app, "Too late: ");
  },
);

test.each(TYPED)(
  "Given a field that is %s, When the server says no to the chord, as when they are away, Then it says that the question is closed, not late, and holds the keys",
  async (_what, type) => {
    const app = terminal({ mayOpen: false });
    await app.opened("q1");
    type(app);
    // The server tells the end by an event too, before its answer or after it.
    await app.over("q1");
    await app.over("q1");
    await holds(app, "This question is closed: ");
  },
);

test.each(TYPED)(
  "Given a field that is %s, When the plugin is stopped, as at a reload, Then the question is declined, and the field holds the keys",
  async (_what, type) => {
    const app = terminal();
    await app.opened("q1");
    type(app);
    app.stop();
    expect(app.answers()).toEqual([{ id: "q1", key: "k" }]);
    await holds(app, "This question is closed: ", [{ id: "q1", key: "k" }]);
  },
);

test.each([
  ["closes the field, as at a click beside it", undefined],
  ["opens a dialog of its own", "What is new"],
])(
  "Given an app that %s, Then no key goes on meanwhile, and the field is back with what they typed",
  async (_what, own) => {
    const app = terminal();
    await app.opened("q1");
    app.press("Z");
    app.closes(own);
    expect(app.press("q")).toBe(true);
    await Bun.sleep(40);
    expect(app.screen()).toContain("> ••▏");
    // Once: a field that takes its own place would do so for ever.
    await Bun.sleep(60);
    expect(app.shows()).toBe(2);
    app.press("7");
    app.press("return", "\r");
    expect(app.answers()).toEqual([{ id: "q1", key: "k", value: "Zq7" }]);
    await Bun.sleep(40);
    expect(app.screen()).toBeNull();
    expect(app.listens()).toBe(false);
  },
);

test("Given a question of another session, or a second one, Then this terminal leaves it, until any may take it", async () => {
  const app = terminal({ sessionID: "ses_b" });
  await app.asked("q1");
  expect(app.calls).toEqual([]);
  await app.asked("q1", true);
  await app.asked("q2", true);
  expect(app.calls.map(([method, { id, busy }]) => [method, id, busy])).toEqual([
    ["take", "q1", undefined],
    ["take", "q2", true],
  ]);
});

test("Given a second question while the first one's line, field or end stands, Then it says so, the server hears that it is busy, and the second one's line comes when the first is closed", async () => {
  for (const stage of ["line", "field", "end"]) {
    const app = terminal();
    await app.asked("q1");
    if (stage !== "line") app.chord();
    if (stage === "end") await app.over("q1");
    const seen = () => app.screen() ?? app.line()?.text;
    expect(seen()).not.toContain("one more question came");
    // Told of twice, as the server does it, and the first one again too.
    for (const [id, anywhere] of [
      ["q2", false],
      ["q1", true],
      ["q2", true],
    ] as const)
      await app.asked(id, anywhere);
    expect(seen()).toContain("one more question came");
    const busy = () => app.calls.filter(([, input]) => input.busy).map(([, { id }]) => id);
    expect(busy()).toEqual(["q2", "q2"]);
    if (stage === "line") app.chord();
    app.press("escape", "\u001B");
    await Bun.sleep(1);
    expect(app.screen()).toBeNull();
    expect(app.line()?.text).toBe("An agent asks for a secret. Ctrl+Y opens the field.");
    app.chord();
    app.press("Z");
    app.press("return", "\r");
    expect(app.answers().at(-1)).toEqual({ id: "q2", key: "k", value: "Z" });
  }
});

test("Given an app that cannot draw it, Then the question is not taken; one that got none is free for the next", async () => {
  const blind = terminal({ draws: false });
  await blind.asked("q1");
  expect(blind.calls).toEqual([]);
  const late = terminal({ serves: false });
  await late.asked("q1");
  await late.asked("q2");
  expect(late.calls.map(([, { id }]) => id)).toEqual(["q1", "q2"]);
  expect(late.screen()).toBeNull();
});

test("Given a question, Then one line shows, and no key or paste but the chord is touched, for however long", async () => {
  const app = terminal();
  await app.asked("q1");
  const line = "An agent asks for a secret. Ctrl+Y opens the field.";
  expect(app.line()?.at).toBe("session.composer.top");
  expect(app.line()?.text).toBe(line);
  for (const [name, more] of [
    ...Array.from("and then test it, y or n?", (letter) => [letter, {}] as const),
    ...["return", "escape", "space", "backspace"].map((key) => [key, {}] as const),
    ["y", { meta: true }],
    ["y", { ctrl: true, meta: true }],
    ["g", { ctrl: true }],
    ["c", { ctrl: true }],
  ] as const)
    expect(app.press(name, name, more)).toBe(false);
  // No listener of the plugin's is there for a paste.
  app.paste("made-up");
  expect(app.screen()).toBeNull();
  expect(app.calls.map(([method]) => method)).toEqual(["take"]);
  expect(app.chord()).toBe(true);
  expect(app.line()).toBeNull();
  expect(app.calls.map(([method]) => method)).toEqual(["take", "open"]);
  // The next key is the first of the value, before the server has said a word.
  expect(app.press("Z")).toBe(true);
  expect(app.screen()).toContain("> •▏");
  app.press("return", "\r");
  expect(app.answers()).toEqual([{ id: "q1", key: "k", value: "Z" }]);
});

test("Given no session on the screen, Then the line stands on the home screen", async () => {
  const app = terminal({ sessionID: "" });
  await app.asked("q1", true);
  expect(app.line()?.at).toBe("home.footer");
});

test("Given a question that ends or an app that closes before the chord, Then the line goes, and the chord is the app's again", async () => {
  const over = terminal();
  await over.asked("q1");
  await over.over("q1");
  expect(over.answers()).toEqual([]);
  const closed = terminal();
  await closed.asked("q1");
  closed.stop();
  expect(closed.answers()).toEqual([{ id: "q1", key: "k" }]);
  for (const app of [over, closed]) {
    expect(app.line()).toBeNull();
    expect(app.listens()).toBe(false);
    expect(app.chord()).toBe(false);
    expect(app.screen()).toBeNull();
  }
  await over.opened("q2");
  expect(over.screen()).not.toBeNull();
});

test("Given a paste with a line break or a NUL in it, Then none of it is taken, and the field says so until the next key", async () => {
  const app = terminal();
  await app.opened("q1");
  app.press("Z");
  for (const text of ["made\0up", "made\nup"]) {
    app.paste(text);
    expect(app.screen()).toContain("> •▏");
    expect(app.screen()).toContain("Not taken: ");
  }
  app.press("q");
  expect(app.screen()).not.toContain("Not taken: ");
  app.press("return", "\r");
  expect(app.answers()).toEqual([{ id: "q1", key: "k", value: "Zq" }]);
});
