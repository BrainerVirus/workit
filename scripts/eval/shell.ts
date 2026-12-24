// Reads a shell command far enough to say which `>` are its redirects
// (`redirect: true` in a case's pattern, docs/agents/eval.md). It follows the
// shell's own words: comments, the three kinds of quotes, `$(…)`, backticks and
// heredocs. It runs nothing and expands nothing.

/** Text that a shell runs as a command: the argument of `sh -c` or `eval`. */
const RUNS_NEXT =
  /(?:\b(?:ba|z|da|k)?sh\s(?:[^;|&\n]*\s)?(?:-\w*c(?:\s+--)?|<<<)\s*|\beval\s+(?:--\s+)?)$/u;
/** A shell at the end of a pipe: it runs what the pipe prints. */
const PIPED_SHELL =
  /^\|&?\s*(?:\w+=\S*\s+)*(?:sudo\s+|env\s+)?(?:\/\S*\/)?(?:ba|z|da|k)?sh(?![\w./-])/u;
/** `2>&1`, `>&-`: a copy or a close of an open file, no write. */
const COPIES = /^>&(?:\d+-?|-)(?![\w./-])/u;
/** A line whose heredoc a shell runs: `bash <<EOF`. */
const SHELL_READS = /(?:^|[\s;|&(/])(?:ba|z|da|k)?sh(?:\s|$)/u;
const HEREDOC = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;|&<>()'"\\]+))/u;
/** `((…))` and `[[ … ]]`: there `>` compares. */
const COMPARES = /^(?:\(\((?:(?!\)\))[^\n])*\)\)|\[\[\s(?:(?!\]\])[^\n])*\]\])/u;

/** A quote that never closes: no shell runs such a command as it stands. */
class Unbalanced extends Error {}

/** The word a redirect writes to is still going on at the end of `out`. */
const IN_TARGET = /> \S*$/u;

/**
 * A quoted text as the word it is part of: quotes that hold no space are only
 * glue (`RESU"ME".md`), and in a redirect's target any text is.
 */
const glued = (text: string, out: string, quote: string): string =>
  /^[^\s;|&<>()`]+$/u.test(text) || (IN_TARGET.test(out) && !/\$\(|`/u.test(text))
    ? text.replaceAll(/[\s;|&<>()"']/gu, "_")
    : `${quote}${text}${quote}`;

const plain = (text: string): string => text.replaceAll(">", " ");

/** Where the quote that opens at `from - 1` closes; a backslash escapes when `escapes`. */
const closing = (text: string, from: number, quote: string, escapes: boolean): number => {
  for (let at = from; at < text.length; at += 1) {
    if (escapes && text[at] === "\\") at += 1;
    else if (text[at] === quote) return at;
  }
  throw new Unbalanced();
};

type Scanned = { out: string; end: number };

/** Text the shell expands but does not split (double quotes, an open heredoc): only its `$(…)` and backticks are code. */
const scanText = (text: string, from: number, quote: string | null): Scanned => {
  let out = "";
  let at = from;
  while (at < text.length) {
    const char = text[at] ?? "";
    if (char === quote) return { out, end: at };
    if (char === "\\") {
      out += plain(text.slice(at, at + 2));
      at += 2;
    } else if (char === "$" && text[at + 1] === "(") {
      const inner = scanCode(text, at + 2, ")");
      out += `$(${inner.out})`;
      at = inner.end + 1;
    } else if (char === "`") {
      const end = closing(text, at + 1, "`", true);
      out += `\`${redirects(text.slice(at + 1, end))}\``;
      at = end + 1;
    } else {
      out += plain(char);
      at += 1;
    }
  }
  if (quote !== null) throw new Unbalanced();
  return { out, end: at };
};

type Heredoc = { end: string; tabs: boolean; open: boolean; runs: boolean };

/** The heredoc's body from `from`: what of it is code, and where the line after it starts. */
const scanBody = (text: string, from: number, doc: Heredoc): Scanned => {
  let at = from;
  while (at < text.length) {
    const newline = text.indexOf("\n", at);
    const stop = newline === -1 ? text.length : newline;
    const line = text.slice(at, stop);
    if ((doc.tabs ? line.replace(/^\t+/u, "") : line) === doc.end) break;
    at = stop + 1;
  }
  const body = text.slice(from, at);
  const next = text.indexOf("\n", at);
  const end = at >= text.length || next === -1 ? text.length : next + 1;
  if (doc.runs) return { out: `${redirects(body)}\n`, end };
  // A quoted end word keeps the body as it is; an open one still runs its `$(…)`.
  const run = doc.open ? [...scanText(body, 0, null).out.matchAll(/\$\([\s\S]*\)|`[^`]*`/gu)] : [];
  return { out: run.map((match) => `${match[0]}\n`).join(""), end };
};

/** Commands up to `stop` (the `)` of a substitution) or the end. */
const scanCode = (text: string, from: number, stop: string | null): Scanned => {
  let out = "";
  let at = from;
  let depth = 0;
  let docs: Heredoc[] = [];
  /** The quoted texts of the pipeline so far: a shell at its end runs them. */
  let said: string[] = [];
  const quoted = (content: string, kept: string, quote: string): string => {
    said.push(content);
    return RUNS_NEXT.test(out) ? ` ${redirects(content)} ` : glued(kept, out, quote);
  };
  while (at < text.length) {
    const char = text[at] ?? "";
    const rest = text.slice(at);
    const compares = COMPARES.exec(rest)?.[0];
    const heredoc = rest.startsWith("<<<") ? null : HEREDOC.exec(rest);
    if (char === stop && depth === 0) return { out, end: at };
    if (char === "\\") {
      out += plain(text.slice(at, at + 2));
      at += 2;
    } else if (char === "#" && /(?:^|[\s;|&()])$/u.test(out)) {
      const newline = text.indexOf("\n", at);
      at = newline === -1 ? text.length : newline;
    } else if (char === "'" || (char === "$" && text[at + 1] === "'")) {
      const ansi = char === "$";
      const start = at + (ansi ? 2 : 1);
      const end = closing(text, start, "'", ansi);
      const content = text.slice(start, end);
      out += quoted(ansi ? content.replaceAll(/\\(['"\\])/gu, "$1") : content, plain(content), "'");
      at = end + 1;
    } else if (char === '"') {
      const inner = scanText(text, at + 1, '"');
      const content = text.slice(at + 1, inner.end).replaceAll(/\\(["\\$`])/gu, "$1");
      out += quoted(content, inner.out, '"');
      at = inner.end + 1;
    } else if (compares) {
      out += plain(compares);
      at += compares.length;
    } else if (heredoc) {
      const [intro, dash, single, double, bare] = heredoc;
      docs.push({
        end: single ?? double ?? bare ?? "",
        tabs: dash === "-",
        open: bare !== undefined && !intro.includes("\\"),
        runs: false,
      });
      out += intro;
      at += intro.length;
    } else if (char === "\n" && docs.length > 0) {
      const line = out.slice(out.lastIndexOf("\n") + 1);
      out += char;
      at += 1;
      for (const doc of docs) {
        const body = scanBody(text, at, { ...doc, runs: SHELL_READS.test(line) });
        out += body.out;
        at = body.end;
      }
      docs = [];
      said = [];
    } else if (char === ">") {
      // One form for every redirect (`1>`, `&>`, `>|`, `>>`): a word of its own.
      const copies = COPIES.exec(rest)?.[0];
      const [whole = char, body = char] = /^(>>?)[|&!]?[ \t]*/u.exec(rest) ?? [];
      if (copies) at += copies.length;
      else if (text[at + 1] === "(") at += 1;
      else {
        out += ` ${body} `;
        at += whole.length;
      }
    } else {
      if (char === "|" && PIPED_SHELL.test(rest))
        out += said.map((each) => `\n${redirects(each)}\n`).join("");
      if (/[;&\n]/u.test(char) || rest.startsWith("||")) said = [];
      if (char === "(") depth += 1;
      if (char === ")") depth -= 1;
      out += char;
      at += 1;
    }
  }
  if (stop !== null) throw new Unbalanced();
  return { out, end: at };
};

/**
 * `command` with only the `>` its shell reads as redirects: comments and
 * heredoc bodies go, a `>` in quotes becomes a space, and what a shell runs
 * from a text (`sh -c`, `eval`, `$(…)`, a heredoc into a shell) is read the same
 * way. A command whose quotes do not close stays as written: then every `>`
 * counts, so a doubt never passes a write.
 */
export function redirects(command: string): string {
  try {
    return scanCode(command, 0, null).out;
  } catch (error) {
    if (!(error instanceof Unbalanced)) throw error;
    return command;
  }
}
