// The call a refusal names for a docker start inside a chain (#1248). The
// stack compose means depends on where it runs and on its variables, so the
// call carries every literal `cd` and assignment that reaches the start. What
// cannot be told (a variable, `source`, `popd`, a compose file on stdin) gives
// no call: a guess could start or replace somebody else's stack.
import { commandName, SHELLS, shellScript } from "../hooks/raw-git";
import { MAX_SCRIPT_DEPTH, unwrap } from "../hooks/shell-wrappers";
import { segmentsOf, type Segment } from "../hooks/shell-words";

export type ChainCall =
  | { call: string }
  /** No call can be named; `stdin`: its compose file would come on standard input. */
  | { unknown: string; stdin?: true };

type State = {
  /** The `cd`s that ran, as written. */
  cds: string[];
  /** Exported assignments, as written, by name. */
  exported: Map<string, string>;
  /** Names the chain sets: a word that uses one means nothing outside it. */
  names: Map<string, string | null>;
  unknown: string | null;
};

const KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{"]);
/** Wrappers that change nothing the stack is found by. */
const PLAIN_WRAPPERS = new Set(
  "env nohup setsid time nice ionice timeout stdbuf command exec flock".split(" "),
);
const ASSIGNMENT = /^([A-Za-z_]\w*)=/u;
const CHANGES_VARIABLES = new Set(
  "source . eval unset declare typeset local readonly alias".split(" "),
);
const SAFE_SET = /^(?:[-+][euxoE]+|pipefail|errexit|nounset|xtrace)$/u;

const copy = (state: State): State => ({
  ...state,
  cds: [...state.cds],
  exported: new Map(state.exported),
  names: new Map(state.names),
});

/** Does `text` use a variable the chain set? */
const usesOwn = (text: string, state: State): boolean =>
  [...text.matchAll(/\$\{?([A-Za-z_]\w*)/gu)].some(([, name]) => state.names.has(name));

/** Is a compose or env file read from standard input or a `<(…)`? */
const readsStdin = (words: readonly string[], raw: string): boolean =>
  /<\(/u.test(raw) ||
  words.some(
    (word, index) =>
      /^(?:-f|--file=|--env-file=)(?:-|\/dev\/stdin)$/u.test(word) ||
      (/^(?:-f|--file|--env-file)$/u.test(word) && /^(?:-|\/dev\/stdin)$/u.test(words[index + 1])),
  );

/** One segment's words as they are written, a brace expansion's once. */
const rawWords = (text: string, segment: Segment, from: number, to?: number): string[] => {
  const spans = (segment.spans ?? []).slice(from, to);
  return spans
    .filter(([start], index) => index === 0 || start !== spans[index - 1][0])
    .map(([start, end]) => text.slice(start, end));
};

/** Follow `text` to its first docker start, `state` being what ran before it; null when it has none. */
function follow(
  text: string,
  before: State,
  starts: (words: string[]) => boolean,
  depth: number,
): ChainCall | null {
  if (depth > MAX_SCRIPT_DEPTH) return { unknown: "it is nested too deep to read" };
  let state = before;
  const stack: State[] = [];
  const segments = segmentsOf(text, "posix", { spans: true });
  let end = 0;
  for (const [index, segment] of segments.entries()) {
    if (segment.unanalyzable) return { unknown: "it cannot be read" };
    if (segment.group === "open") stack.push(copy(state));
    if (segment.group === "close") state = stack.pop() ?? state;
    if (segment.group || !segment.words.length) continue;
    const spans = segment.spans ?? [];
    const joint = text.slice(end, spans[0]?.[0] ?? end);
    end = Math.max(end, spans.at(-1)?.[1] ?? end);

    for (const script of segment.subs ?? []) {
      const found = follow(script, copy(state), starts, depth + 1);
      if (found) return found;
    }
    let head = 0;
    while (KEYWORDS.has(segment.words[head])) head += 1;
    const words = segment.words.slice(head);
    const { at, wrappers } = unwrap(words);
    const inner = words.slice(at);
    const own = copy(state);
    for (const [offset, word] of words.slice(0, at).entries()) {
      const name = ASSIGNMENT.exec(word)?.[1];
      if (!name) continue;
      const [raw] = rawWords(text, segment, head + offset, head + offset + 1);
      if (/`|\$\(/u.test(raw) || usesOwn(raw, state))
        own.unknown ??= `the value of ${name} is known only inside it`;
      own.exported.set(name, raw);
    }
    const name = commandName(inner[0]);

    if (starts(inner)) {
      const call = rawWords(text, segment, head + at);
      const raw = call.join(" ");
      if (
        readsStdin(inner, raw) ||
        /^COMPOSE_FILE=["']?-/u.test(own.exported.get("COMPOSE_FILE") ?? "")
      )
        return { unknown: "its compose file comes on standard input", stdin: true };
      const odd = wrappers.find((wrapper) => !PLAIN_WRAPPERS.has(wrapper));
      const cleared = words
        .slice(0, at)
        .some((word, i, all) => all[i - 1] === "env" && word.startsWith("-"));
      const why =
        own.unknown ??
        (odd ? `it runs under ${odd}` : null) ??
        (cleared ? "`env` changes its variables" : null) ??
        (usesOwn(raw, own) ? "it uses a variable set in the chain" : null);
      if (why) return { unknown: why };
      const run = [...own.exported.values(), "workit run --bg --", raw].join(" ");
      return { call: [...own.cds, run].join(" && ") };
    }
    const script = SHELLS.has(name) ? shellScript(inner, undefined) : undefined;
    if (script) {
      const expanded = segment.expands?.some((word) => segment.words[word] === script);
      if (expanded) own.unknown ??= "its script has variables";
      const found = follow(script, own, starts, depth + 1);
      if (found) return found;
      continue;
    }

    if (!inner.length || name === "export") {
      const args = inner.length ? inner.slice(1) : words;
      for (const [offset, word] of args.entries()) {
        const variable = ASSIGNMENT.exec(word)?.[1] ?? word;
        const place = head + (words.length - args.length) + offset;
        const raw =
          word === variable ? state.names.get(word) : rawWords(text, segment, place, place + 1)[0];
        if (inner.length) {
          if (!raw || /`|\$\(/u.test(raw) || usesOwn(raw, state) || /\|\|/u.test(joint))
            state.unknown ??= `the value of ${variable} is known only inside it`;
          else state.exported.set(variable, raw);
        } else if (variable.startsWith("COMPOSE_"))
          // Exported or not depends on the shell it runs in.
          state.unknown ??= `the value of ${variable} is known only inside it`;
        if (raw) state.names.set(variable, raw);
      }
      continue;
    }
    if (name === "for" || name === "read") {
      for (const word of name === "for" ? inner.slice(1, 2) : inner.slice(1))
        state.names.set(word, null);
      continue;
    }
    if (name === "cd" || name === "pushd") {
      const [raw] = rawWords(text, segment, head + at + 1);
      const next = segments[index + 1]?.spans?.[0]?.[0];
      const literal =
        inner.length === 2 &&
        head + at === 0 &&
        !inner[1].startsWith("-") &&
        !/[$`*?[]/u.test(raw) &&
        !/\|\|/u.test(joint) &&
        !segment.pipe &&
        !segments[index - 1]?.pipe &&
        !/^\s*&(?!&)/u.test(text.slice(end, next));
      if (literal) state.cds.push(`cd ${raw}`);
      else state.unknown ??= "its directory cannot be told";
      continue;
    }
    if (name === "popd") state.unknown ??= "its directory cannot be told";
    if (
      CHANGES_VARIABLES.has(name) ||
      (name === "set" && !inner.slice(1).every((word) => SAFE_SET.test(word)))
    )
      state.unknown ??= `\`${name}\` can change its variables`;
  }
  return null;
}

/** The call that starts the first docker start of `command` alone, or why none can be named. */
export function chainCall(command: string, starts: (words: string[]) => boolean): ChainCall {
  const state: State = { cds: [], exported: new Map(), names: new Map(), unknown: null };
  try {
    return follow(command, state, starts, 0) ?? { unknown: "it cannot be read" };
  } catch {
    return { unknown: "it cannot be read" };
  }
}
