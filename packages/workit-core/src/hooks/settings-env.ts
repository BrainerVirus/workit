// Claude Code gives its hooks the variables under `env` in its settings files. How the hooks start is
// the person's to set, so an agent's write that gives one of these names a new value is refused.
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type { HookDecision } from "./protocol";

const SETTINGS = /^settings(?:\.local)?\.json$/i;
const STEERS =
  "(?:WORKIT_\\w+|XDG_\\w+|(?:DY)?LD_\\w+|MALLOC_\\w+|GLIBC_TUNABLES|NODE_(?:OPTIONS|PATH|CHANNEL_FD)|BUN_(?:OPTIONS|BE_BUN)|(?:BUN_)?JSC_\\w*|OPENSSL_CONF|BASH_ENV|BASH_FUNC_[\\w%()-]+|ENV|SHELLOPTS|BASHOPTS|OPTIND|POSIXLY_CORRECT|FNM_DIR|NVM_(?:DIR|HOME)|VOLTA_HOME|(?:MISE|ASDF)_DATA_DIR|TZ|PATH|HOME)";

/** A folder as the files are given: where it really is. */
const real = (dir: string): string => {
  try {
    return realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
};

/** A file of the project's settings, or of the person's. */
const isSettings = (file: string): boolean => {
  const own = process.env.CLAUDE_CONFIG_DIR;
  const dir = path.dirname(file);
  return (
    SETTINGS.test(path.basename(file)) &&
    (/^\.claude/i.test(path.basename(dir)) || (!!own && real(own) === real(dir)))
  );
};

// Where a name is given a value: `"NAME": "x"`, `["NAME"] = "x"`, `.NAME = "x"`, `{NAME: "x"}`. Not where
// it is only named, nor in front of a command (`PATH=/x jq …`) or in a script's own environment.
const SIGN = "(?:[+|*]|//|\\?\\?|\\|\\|)?=(?![=>~])";
const GIVEN = new RegExp(
  `(?:(?<!environ\\[|process\\.env\\[)(?:"(${STEERS})"|'(${STEERS})')\\s*(?::|(?:\\]\\s*)?${SIGN})|` +
    `(?<!process\\.env)\\.(${STEERS})\\s*${SIGN}|[{,]\\s*(${STEERS})\\s*:)` +
    `\\s*(?:"([^"]*)|'([^']*)|[\\w$({[-]|\\.(?!\\*))`,
  "g",
);

/**
 * The steering variables that `text`, JSON or a command, gives a value, each with it. A time zone
 * by its name steers nothing; one that is a file can keep a hook waiting.
 */
const given = (text: string): string[] =>
  [...text.replace(/(?<!\\)\\+"/g, '"').matchAll(GIVEN)].flatMap((found) => {
    const [name, value] = found.slice(1).filter((part) => part !== undefined);
    if (name === "TZ" && value !== undefined && !/^[:/]|\.\./.test(value)) return [];
    return [`${name} ${value?.replaceAll("\\", "")}`];
  });

const read = (file: string): string => {
  try {
    return JSON.stringify(readFileSync(file, "utf8"));
  } catch {
    return "";
  }
};

/**
 * Refuses a write to one of `files` (absolute) that gives a steering variable a value that is not in
 * the file yet. `text`: an edit's input, or the command.
 */
export const settingsEnvGate = (files: readonly string[], text: string): HookDecision => {
  const file = files.find(isSettings);
  if (!file) return { kind: "none" };
  const has = new Set(given(read(file)));
  const added = given(text).find((one) => !has.has(one));
  if (!added) return { kind: "none" };
  const [name] = added.split(" ");
  const unblock = `Leave it out, or ask the person: who wants it writes ${name} under \`env\` in ${file} themselves.`;
  return {
    kind: "deny",
    reason: `workit settings guard: ${name} decides how the host's hooks run, so an agent does not set it. ${unblock}`,
    unblock,
  };
};
