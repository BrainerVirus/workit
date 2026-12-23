// Which PR the words of a `workit pr <verb>` call name (#1173). The verb and
// the host prompt that asks the user about the call share this one reading, so
// the prompt never names another PR than the verb acts on.

/** A verb's options by name: one that takes a value, a switch, or a repeatable value. */
export type PrFlagTable = Readonly<Record<string, "value" | "boolean" | "list">>;

/** The options of `workit pr merge`, `--pr` and `--json` aside. */
export const PR_MERGE_FLAGS = {
  method: "value",
  squash: "boolean",
  merge: "boolean",
  rebase: "boolean",
  "delete-branch": "boolean",
  "keep-branch": "boolean",
  unverified: "boolean",
  "base-red-ok": "boolean",
  "others-pr": "boolean",
  "allow-failing": "list",
  "unreported-ok": "boolean",
  reason: "value",
  subject: "value",
  body: "value",
  "body-file": "value",
} as const satisfies PrFlagTable;

const NUMBER = /^[1-9]\d{0,8}$/u;

export type PrArgs = {
  /** Each different PR the call names, as `--pr` gives it or without the `#` or `!` of a bare one. */
  numbers: string[];
  /** The bare words that are no PR number. */
  stray: string[];
};

/**
 * The PRs `argv` names: every `--pr <n>`, and every bare `4`, `#4` or `!4`
 * that is no option's value. Null when an option is unknown or lacks its
 * value, so what is bare cannot be told.
 */
export function prArgs(argv: readonly string[], flags: PrFlagTable): PrArgs | null {
  const numbers = new Set<string>();
  const stray: string[] = [];
  const bare = (word: string): void => {
    const number = word.replace(/^[#!]/u, "");
    if (NUMBER.test(number)) numbers.add(number);
    else stray.push(word);
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      argv.slice(index + 1).forEach(bare);
      break;
    }
    if (arg === "--json") continue;
    if (!arg.startsWith("--")) {
      bare(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq < 0 ? undefined : eq);
    const kind = name === "pr" ? "list" : Object.hasOwn(flags, name) ? flags[name] : undefined;
    if (!kind || (kind === "boolean" && eq >= 0)) return null;
    if (kind === "boolean") continue;
    const value = eq >= 0 ? arg.slice(eq + 1) : argv[(index += 1)];
    if (!value || (eq < 0 && value.startsWith("--"))) return null;
    if (name === "pr") numbers.add(value);
  }
  return { numbers: [...numbers], stray };
}

/**
 * The one PR a `workit pr merge` call acts on: its number, or a null number
 * when it names none (the branch's own PR). Null for a call the verb refuses.
 */
export function mergeTarget(argv: readonly string[]): { number: string | null } | null {
  const read = prArgs(argv, PR_MERGE_FLAGS);
  if (!read || read.stray.length || read.numbers.length > 1) return null;
  const [number] = read.numbers;
  if (number === undefined) return { number: null };
  return NUMBER.test(number) ? { number } : null;
}
