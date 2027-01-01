// The values a command itself sets to plain text (`D=~/x; rm $D/y`), put in the words that read
// them, for each reader of where a command writes: the stores, a live checkout, a host's settings
// and git's folder. One rule: a value is known only if it is plain text or built from known ones,
// and its name is set once, before its use, where the command surely runs. Anything else is
// unknown and stays as written: each reader answers as for any variable it does not know.
import type { Segment } from "./shell-words";
import { unwrap, wrapperName } from "./shell-wrappers";
import type { ValueOf } from "./write-reach";

/** Longer than a path someone means. */
const MAX_VALUE = 1024;
const MAX_LOOP = 16;
/** The text the values of one command may add, so many reads of a long one stay cheap. */
const MAX_ADDED = 200_000;

const ASSIGNMENT = /^[A-Za-z_]\w*=/;
const READ = /\$(?:\{(\w+)\}|(\w+))/g;
/** Words before a command: what opens a loop or a condition, and what closes one. */
const LEADS =
  /^(?:(if|for|while|until|select|case|function|\{)|(fi|done|esac|\})|then|else|elif|do)$/;

/** How often `command` names each name but to read it (`$D`, `${D…`) or as a part of a path or an option. */
const mentions = (command: string): Map<string, number> => {
  const found = new Map<string, number>();
  for (const [, name] of command.matchAll(/(?<![\w$./-]|\$\{)(?:-[av])?([A-Za-z_]\w*)(?![\w./-])/g))
    found.set(name, (found.get(name) ?? 0) + 1);
  return found;
};

/** `env -C DIR cmd > file` as `> file; (cd DIR; cmd)`; any other segment as it is. */
const inFolder = (segment: Segment, folder: (text: string) => string[]): Segment[] => {
  const { words, redirects } = segment;
  const env = words.findIndex((word) => wrapperName(word) === "env");
  if (env < 0 || env >= unwrap(words).at) return [segment];
  const [chdir] = folder(unwrap(words.slice(env)).chdir ?? "");
  if (!chdir) return [segment];
  const part = (at: Partial<Segment>) => ({ words: [], redirects: [], ...at });
  const cd = part({ words: ["cd", chdir] });
  const run = { ...segment, redirects: [] };
  return [part({ redirects }), part({ group: "open" }), cd, run, part({ group: "close" })];
};

/**
 * The `segments` of `command` with each known value in place of its name, a command that reads a
 * loop's name once for each of its words, and `env -C` as a `cd`. `outer` is what a name the
 * command does not set holds.
 */
export const withKnown = (segments: Segment[], command: string, outer: ValueOf): Segment[] => {
  if (!/=|\bfor\b|\benv\b/.test(command)) return segments;
  const named = mentions(command);
  const known = new Map<string, readonly string[]>();
  let depth = 0;
  /** The loops being read: each one's name, known in its body, and the depth it stands at. */
  const loops: Array<[name: string, depth: number]> = [];
  const ended = (at: number) => depth <= at || depth === Infinity;
  let spare = MAX_ADDED;
  const put = (text: string, value: (name: string) => string | null | undefined) =>
    text.replace(READ, (whole, braced?: string, bare?: string) => {
      const found = spare > 0 ? value(braced ?? bare ?? "") : null;
      spare -= found?.length ?? 0;
      return found ?? whole;
    });
  const single = (name: string) => (known.get(name)?.length === 1 ? known.get(name)![0] : null);
  const plain = (text: string): string[] => {
    const value = put(text.replace(/^~(?=\/|$)/, "$HOME"), (name) =>
      named.has(name) ? single(name) : outer(name),
    );
    return value && value.length <= MAX_VALUE && !/[\s$`*?[\]]/.test(value) ? [value] : [];
  };
  /** Notes what `name` holds, if each of `texts` is plain; a second value makes it unknown. */
  const set = (name: string, texts: readonly string[]) => {
    const values = texts.flatMap(plain);
    const sure = named.get(name) === 1 && values.length === texts.length;
    known.set(name, sure ? values : []);
  };
  return segments.flatMap((segment, index) => {
    const { words } = segment;
    let lead = 0;
    for (let word = LEADS.exec(words[0] ?? ""); word; word = LEADS.exec(words[++lead] ?? "")) {
      // The ends of these two are not followed: nothing after one surely runs.
      if (/^(?:case|function)$/.test(word[0])) depth = Infinity;
      depth += word[1] ? 1 : word[2] ? -1 : 0;
    }
    if (segment.group) depth += segment.group === "open" ? 1 : -1;
    while (loops.length && ended(loops.at(-1)![1])) known.set(loops.pop()![0], []);
    const loop = words.slice(0, lead).lastIndexOf("for");
    if (loop >= 0) {
      const [name, keyword, ...texts] = words.slice(loop + 1);
      if (keyword === "in" && texts.length <= MAX_LOOP && depth !== Infinity) {
        set(name, texts);
        loops.push([name, depth - 1]);
      }
      return [segment];
    }
    // What runs there is not in the command, and may set any name.
    if (/^(?:source|\.|eval)$/.test(words[lead] ?? "")) {
      known.clear();
      depth = Infinity;
    }
    const from = /^(?:export|readonly|declare|typeset)$/.test(words[0] ?? "") ? 1 : 0;
    if (words.length > from && words.slice(from).every((word) => ASSIGNMENT.test(word))) {
      // Left as written: a reader with values of its own would keep this one for longer.
      if (depth === 0 && !segment.conditional)
        for (const word of words.slice(from)) {
          const at = word.indexOf("=");
          set(word.slice(0, at), [word.slice(at + 1)]);
        }
      return [segment];
    }
    const piped = Boolean(segment.pipe || segments[index - 1]?.pipe);
    const names = [...words, ...segment.redirects].flatMap((word) =>
      [...word.matchAll(READ)].map((found) => found[1] ?? found[2]),
    );
    const many = new Set(names.filter((name) => (known.get(name)?.length ?? 0) > 1));
    const [spread] = many.size === 1 && !piped ? many : [];
    const expands = new Set(segment.expands);
    return (known.get(spread ?? "") ?? [null]).flatMap((value) => {
      const own = (name: string) => (name === spread ? value : single(name));
      const texts = words.map((word, at) => (expands.has(at) ? put(word, own) : word));
      const redirects = segment.redirects.map((file) => put(file, own));
      const had = [...words, ...segment.redirects];
      const changed = [...texts, ...redirects].filter((text, at) => text !== had[at]);
      const reads = (word: string) =>
        [...word.matchAll(READ)].some((found) => (found[1] ?? found[2]) === spread);
      const looped =
        typeof value === "string" ? [value, ...texts.filter((_, at) => reads(words[at]))] : null;
      const read = {
        ...segment,
        words: texts,
        redirects,
        named: changed,
        ...(looped && { looped }),
      };
      return piped ? [read] : inFolder(read, plain);
    });
  });
};
