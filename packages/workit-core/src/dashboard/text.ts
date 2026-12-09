// Transcript text the dashboard shows (a title, a cwd, a branch) is hostile
// input: a host stores what the session wrote. Every string in a sessions
// reply loses its terminal escapes and control characters, then is
// HTML-escaped, so the page can draw it and a raw JSON reader sees no markup.
import { stripAnsi } from "../forge/redact";

// C0 and C1 control characters, keeping tab and newline.
const CONTROL = new RegExp(String.raw`[\u0000-\u0008\u000b-\u001f\u007f-\u009f]`, "gu");
const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** `text` stripped of ANSI sequences and control characters, then HTML-escaped. */
export const shownText = (text: string): string =>
  stripAnsi(text)
    .replace(CONTROL, "")
    .replace(/[&<>"']/gu, (char) => ENTITIES[char] ?? char);

/** `value` with shownText applied to every string in it, at any depth. */
export const shownTexts = (value: unknown): unknown => {
  if (typeof value === "string") return shownText(value);
  if (Array.isArray(value)) return value.map(shownTexts);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, shownTexts(inner)]),
    );
  return value;
};
