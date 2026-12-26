// The hidden field in OpenCode's terminal: what it draws, at any size.
import { expect, test } from "bun:test";
import { secretWords } from "@/packages/workit-core/src/secret/words";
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
    const { rows } = fieldRows(long, { ...SMALL, offset });
    const from = Math.min(offset, last);
    rows
      .filter((row) => row.startsWith("  "))
      .forEach((row, at) => seen.set(from + at, row.slice(2)));
  }
  expect(seen.size).toBe(last + view);
  expect([...seen.values()].join("")).toBe(LONG);
});

test("a short command stands whole, with air around it and no sign of a scroll", () => {
  const { rows, last } = fieldRows(words("npm publish", "en", "npm asks"), {
    width: 72,
    height: 40,
    offset: 3,
    typed: 0,
  });
  expect(last).toBe(0);
  expect(rows).toContain("  npm publish");
  expect(rows).toContain("");
  expect(rows.join("\n")).not.toContain("↑↓");
});

test("what is typed never shows, only a dot for each character", () => {
  expect(fieldRows(words("x"), { ...SMALL, typed: 6 }).rows).toContain("> ••••••▏");
});

test("wide letters count two cells, and nothing is lost at a cut", () => {
  const text = "漢字".repeat(20);
  const rows = wrapped(text, 7);
  expect(Math.max(...rows.map(displayWidth))).toBeLessThanOrEqual(7);
  expect(rows.join("")).toBe(text);
});
