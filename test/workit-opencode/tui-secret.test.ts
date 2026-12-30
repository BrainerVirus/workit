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
            return serves ? { key: "k", words: words("npm publish", "en", "npm asks") } : {};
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
          line = { at: append, text: (render() as { content: string }).content };
          return () => void (line = null);
        },
        dialog: {
          show: (render: () => unknown, close?: () => void) => {
            drawn = render() as typeof drawn;
            onClose = close;
          },
          set: () => {},
          clear: () => {
            drawn = null;
            onClose?.();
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
    close: () => onClose?.(),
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
  ["a dialog that the app closes", (app) => app.close()],
  ["the app's end", (app) => app.stop()],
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

test("Given a question that ends while the person types, Then what they typed is gone, and no key goes on until they close it", async () => {
  const app = terminal();
  await app.opened("q1");
  app.press("x");
  await app.over("q1");
  expect(app.screen()).toStartWith("Too late: ");
  expect(app.press("y")).toBe(true);
  app.paste("made-up");
  expect(app.screen()).toStartWith("Too late: ");
  expect(app.press("return", "\r")).toBe(true);
  expect(app.screen()).toBeNull();
  expect(app.listens()).toBe(false);
  expect(app.answers()).toEqual([]);
});

test("Given a question that ends before they type, Then the field closes by itself", async () => {
  const app = terminal();
  await app.opened("q1");
  await app.over("q1");
  expect(app.screen()).toBeNull();
  expect(app.listens()).toBe(false);
  expect(app.answers()).toEqual([]);
});

test("Given a question of another session, or a second one, Then this terminal leaves it, until any may take it", async () => {
  const app = terminal({ sessionID: "ses_b" });
  await app.asked("q1");
  expect(app.calls).toEqual([]);
  await app.asked("q1", true);
  await app.asked("q2", true);
  expect(app.calls.filter(([method]) => method === "take").map(([, { id }]) => id)).toEqual(["q1"]);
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
  expect(app.line()).toEqual({ at: "session.composer.top", text: line });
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

test("Given a server that says no to the chord, as when they are away, Then the field closes, or says so when they typed already", async () => {
  const empty = terminal({ mayOpen: false });
  await empty.opened("q1");
  await Bun.sleep(1);
  expect(empty.screen()).toBeNull();
  expect(empty.listens()).toBe(false);
  const typed = terminal({ mayOpen: false });
  await typed.opened("q1");
  typed.press("Z");
  await Bun.sleep(1);
  expect(typed.screen()).toStartWith("Too late: ");
  // The server tells the end by an event too: the rest of what they type stays here.
  await typed.over("q1");
  expect(typed.press("q")).toBe(true);
  typed.press("return", "\r");
  expect(typed.screen()).toBeNull();
  expect([...empty.answers(), ...typed.answers()]).toEqual([]);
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
