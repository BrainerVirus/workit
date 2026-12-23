/**
 * `value` as JSON in `original`'s layout: its indent (spaces or tabs, or none
 * for a one-line file), line ending and trailing newline. A missing or empty
 * file gets two spaces and a newline. JSON.stringify has one layout per
 * indent, so an object or list the file wrote on one line inside an indented
 * file comes back one entry per line.
 */
export const serializeLike = (original: string | null, value: unknown): string => {
  if (original === null || original.trim() === "") return `${JSON.stringify(value, null, 2)}\n`;
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const indent = /^\s*\{\s*\}\s*$/u.test(original) ? 2 : /\n([ \t]+)\S/u.exec(original)?.[1];
  const text = JSON.stringify(value, null, indent).replaceAll("\n", eol);
  return /\r?\n$/u.test(original) ? text + eol : text;
};
