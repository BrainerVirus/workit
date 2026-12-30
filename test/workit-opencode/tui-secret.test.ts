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
    fieldRows(long, { ...SMALL, offset })
      .rows.filter((row) => row.startsWith("  "))
      .forEach((row, at) => seen.set(from + at, row.slice(2)));
  }
  expect(seen.size).toBe(last + view);
  expect([...seen.values()].join("")).toBe(LONG);
});

test("a short command stands whole, with air around it and no sign of a scroll", () => {
  const size = { width: 72, height: 40, offset: 3, typed: 0 };
  const { rows, last } = fieldRows(words("npm publish", "en", "npm asks"), size);
  expect(last).toBe(0);
  expect(rows).toContain("  npm publish");
  // First Workit's own words, then who asks, and only then the agent's.
  expect(rows.slice(0, 5)).toEqual([
    "An agent asks for a secret",
    "The agent of",
    `"${"s".repeat(60)}" asks`,
    "n".repeat(60),
    "npm asks",
  ]);
  expect(rows).toContain("");
  expect(rows.join("\n")).not.toContain("↑↓");
});

test("wide letters count two cells, and nothing is lost at a cut", () => {
  const text = "漢字".repeat(20);
  const rows = wrapped(text, 7);
  expect(Math.max(...rows.map(displayWidth))).toBeLessThanOrEqual(7);
  expect(rows.join("")).toBe(text);
});

type Listener = (event: { details: { type: string; data?: unknown; location?: unknown } }) => void;
/** A terminal that shows `sessionID`; the server hands the question out once. */
const terminal = ({
  sessionID = "ses_a",
  draws = true,
  serves = true,
  quiet = 0,
  mayOpen = true,
} = {}) => {
  /** The newest first, as `prependListener` puts them; one that stops a key keeps it from the app. */
  const keys = new Map<string, ((event: any) => void)[]>();
  const calls: [string, Record<string, any>][] = [];
  let listener: Listener | undefined;
  let drawn: { content: string } | null = null;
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
    quiet,
  );
  const tell = async (type: string, data: object) => {
    listener?.({ details: { type: `rpc.workit-secret.${type}`, data, location: "here" } });
    await Bun.sleep(1);
  };
  return {
    calls,
    stop,
    screen: () => drawn?.content ?? null,
    listens: () => keys.size > 0,
    asked: (id: string, anywhere = false) => tell("asked", { id, sessions: ["ses_a"], anywhere }),
    over: (id: string) => tell("over", { id }),
    close: () => onClose?.(),
    press: (name: string, sequence = name, more: object = {}) => {
      let wasStopped = false;
      const preventDefault = () => void (wasStopped = true);
      const event = { name, sequence, ctrl: false, meta: false, preventDefault, ...more };
      for (const fn of keys.get("keypress") ?? []) fn({ ...event, stopPropagation: () => {} });
      return wasStopped;
    },
    paste: (text: string) => {
      for (const fn of keys.get("paste") ?? []) fn({ text, preventDefault: () => {} });
    },
    answers: () => calls.filter(([method]) => method === "answer").map(([, input]) => input),
  };
};

test("Given a question, When the person types and presses Enter, Then dots show, no key goes on, and the value goes once", async () => {
  const app = terminal();
  expect(app.listens()).toBe(false);
  await app.asked("q1");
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
  await app.asked("q1");
  app.press("x");
  act(app);
  expect(app.answers()).toEqual([{ id: "q1", key: "k" }]);
  expect(app.screen()).toBeNull();
  expect(app.listens()).toBe(false);
});

test("Given a question that ends while the person types, Then what they typed is gone, and no key goes on until they close it", async () => {
  const app = terminal();
  await app.asked("q1");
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
  await app.asked("q1");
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

test("Given a person who types in the message box, Then every key goes there, and the field opens empty only after they stop", async () => {
  const app = terminal({ quiet: 120 });
  await app.asked("q1");
  for (const letter of "and then test it") {
    expect(app.press(letter)).toBe(false);
    await Bun.sleep(20);
  }
  expect(app.press("return", "\r")).toBe(false);
  app.paste("made-up");
  expect(app.screen()).toBeNull();
  expect(app.calls.map(([method]) => method)).toEqual(["take"]);
  while (app.screen() === null) await Bun.sleep(10);
  expect(app.screen()).toContain("> ▏");
  expect(app.press("return", "\r")).toBe(true);
  expect(app.answers()).toEqual([]);
  expect(app.screen()).not.toBeNull();
});

test("Given a question that ends, a closed app or a person who left while it waits for them to stop, Then no field opens and no key is kept", async () => {
  const over = terminal({ quiet: 60 });
  await over.asked("q1");
  await over.over("q1");
  const closed = terminal({ quiet: 60 });
  await closed.asked("q1");
  closed.stop();
  const away = terminal({ quiet: 60, mayOpen: false });
  await away.asked("q1");
  await Bun.sleep(150);
  for (const app of [over, closed, away]) {
    expect(app.screen()).toBeNull();
    expect(app.listens()).toBe(false);
  }
  expect(over.answers()).toEqual([]);
  expect(closed.answers()).toEqual([{ id: "q1", key: "k" }]);
  expect(away.answers()).toEqual([]);
});

test("Given a paste with a line break or a NUL in it, Then none of it is taken, and the field says so until the next key", async () => {
  const app = terminal();
  await app.asked("q1");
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
