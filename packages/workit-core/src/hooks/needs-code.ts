// The exact things an ask names in code marks: a whole command or a path
// (docs/specs/say-once.md). The same one in two asks is a fact, whatever the
// words around it. Alone it proves nothing: two questions may name one file. So
// it only makes a hint for the agent, and a shared row for two to-dos.

/** A tool and its verb (`git push`, `bun test`) come up for many reasons; with a third word a command says what it does. */
const COMMAND_WORDS = 3;
const LETTERS = /\p{L}{2}/u;
/** `docs/plan.md`, `/srv/data`, `~/x/y`, `a/b/c`; not `origin/main`, `yes/no` or `1.5/2.0`. */
const isPath = (code: string): boolean => {
  const parts = code.split("/").filter(Boolean);
  return (
    parts.length > 1 &&
    LETTERS.test(code) &&
    (parts.length > 2 || /^(?:~|\.{0,2})\//u.test(code) || /\.\p{L}[\p{L}\d]*$/u.test(code))
  );
};

type Exact = { commands: string[]; paths: string[] };

export const exactIn = (text: string): Exact => {
  const found: Exact = { commands: [], paths: [] };
  for (const [, , inner] of text.matchAll(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/gsu)) {
    const code = inner
      .replace(/\s+/gu, " ")
      .trim()
      .replace(/^[$%>] /u, "");
    // A cut one may go on in another way.
    if (code.includes("…")) continue;
    const words = code.split(" ").filter((word) => /[\p{L}\d]/u.test(word));
    if (words.length === 1 && !code.includes(" ")) {
      if (isPath(code)) found.paths.push(code.replace(/^\.\//u, "").replace(/\/$/u, ""));
    } else if (LETTERS.test(code) && (words.length >= COMMAND_WORDS || words.some(isPath)))
      found.commands.push(code);
  }
  return found;
};

/** The first command or path that both texts name; null without one. */
export const sharedExact = (one: string, two: string): string | null => {
  const [a, b] = [exactIn(one), exactIn(two)];
  return (
    a.commands.find((each) => b.commands.includes(each)) ??
    a.paths.find((each) => b.paths.includes(each)) ??
    null
  );
};

/**
 * Two things to do with the same command. No question: "is it safe?" and "should
 * I run it?" name one command and need two answers. No path either: "delete" and
 * "translate" one file are two things to do, and a row closes as one.
 */
export const sameToDo = (one: string, two: string): boolean =>
  !/[?？]/u.test(one + two) &&
  exactIn(one).commands.some((each) => exactIn(two).commands.includes(each));
