// The tool calls a hook past its host's hard limit denies unjudged (deadline.ts):
// only those where the hook is the sole gate. A raw merge, push, forge API
// write or ytrack call has no forge or CLI gate behind it, a write naming a
// Workit registry no other guard, and a confined subagent's write no fence but
// the hook. Every other call keeps the plain skip.
//
// Cheap on purpose: regular expressions over the call's text, no tokenizer and
// no file system, so it runs when the host is already starving the hook.
// Over-inclusive within the class is fine (a denied call is retried once); a
// `workit …` verb is never in it, so the retry the reason names cannot loop.
//
// The Claude Code launcher keeps a copy between the markers, types removed
// (test/workit-core/hooks/deadline-class.test.ts holds them equal).

// With its extension: the Rust parity test runs this file under plain Node.
import { STATE_STORES } from "./write-reach.ts";

/** What a call is: a shell command, a file write or edit, or another tool. */
export type DeadlineCallKind = "shell" | "write" | "tool";

// deadline-class:begin
/** A late tool call's deny, when it falls in the class. */
const LATE_DENY_REASON =
  "workit: host under load, this call was not judged. Retry once; if it repeats, stop and report (lead: run the workit verb, e.g. workit pr merge).";

/**
 * A `workit` call, from its segment start (after any `NAME=value` prefix) to the next separator.
 * Only where a word begins is it read whole, and of a prefix only so much: from each sign in
 * them, they would be read again.
 */
const WORKIT_SEGMENT =
  /(^|[;&|(`\n]|\$\()([^\S\n]*(?:\w+=\S{0,999}[^\S\n]+){0,32})(?:(?<=^|\s)\S*[\\/]|[^\s;&|(`]*[\\/])?workit(?:-cli)?(?:\.exe|\.cmd)?(?=\s|$)[^;&|`)\n]*/g;
const FORGE = /\b(?:gh|glab)\b/i;
const API_WRITE =
  /\s(?:-X\s*|--method[\s=]+)(?!GET\b)\w|\s-[a-zA-Z]*[fF](?=\s|$|=)|\s--(?:field|raw-field|input)\b/i;
const YTRACK = /ytrack(?![\w/-]|\.(?!exe|cmd))/i;
// What write-reach.ts guards, by name: a repo ledger or store, the config dir and
// each of the state dir's STATE_STORES. Not the state dir itself: Workit
// worktrees live under it.
const STORE_NAMES = STATE_STORES.filter((store) => !store.includes("/"))
  .join("|")
  .replaceAll(".", "\\.")
  .replaceAll("*", "[^\\s\\\\/\"'=<>;&|()]*")
  .replaceAll("#", "\\d+");
const REGISTRY = new RegExp(
  `[\\\\/]workit[\\\\/](?:ledger|store\\.db|folders[\\\\/])|(?:^|[\\s\\\\/"'=<>;&|()])(?:${STORE_NAMES})(?:[\\s\\\\/"'=<>;&|()]|$)|workspaces\\.json|\\.config[\\\\/]workit(?:[\\\\/\\s"']|$)`,
  "i",
);
// A shell command that may write or run a script (launcher MAYBE_GATED and IMPLEMENTER_GATED).
const FD_ONLY_REDIRECT =
  /\d{0,9}>&(?:\d+|-)(?![^\s;&|()<>])|[\d&]{0,9}>>?\s*\/dev\/(?:null|stdout|stderr|tty)(?![^\s;&|()<>])/g;
const MAY_WRITE =
  />|\b(?:git|gh|glab|tee|sponge|touch|mkdir|rm|rmdir|mv|cp|truncate|install|ln|patch|dd|sed|perl|set-content|add-content|out-file|new-item|ni|remove-item|del|copy-item|move-item|unlink|chmod|chown|chgrp|shred|chattr|setfacl|rsync|find|xargs|g?awk|python[\d.]*|node|bunx?|deno|npx|tsx|ruby|php|sh|bash|zsh|dash|ksh|pwsh|powershell|mkfifo|wget|curl|tar|unzip|eval|source|exec)\b|\$\(|`|<\(|\/dev\/(?:stdin|fd)|(?:^|[;&|(\n])[^\S\n]*(?:\.\s+\S|\.{0,2}\/)/i;
const CONFINED = /(?:^|[:/-])(?:implementer|verifier|reviewer)$/i;

/** Each part of `text` between two separators, from its first `tool` on: read once, however many there are. */
const callsOf = (text: string, tool: RegExp): string[] =>
  text.split(/[\n;&|]/).flatMap((part) => {
    const at = part.search(tool);
    return at < 0 ? [] : [part.slice(at)];
  });

/** `text` with `pr` and `merge` in one part, also where a line ends between them. */
const mergeInOne = (text: string): string => text.replace(/\b([pm]r)\s+merge\b/gi, "$1 merge");

/** The command with every `workit …` call blanked, as written and with quotes and backslashes gone. */
const spellings = (text: string): string[] => {
  const joined = text.replace(/\\\r?\n/g, "");
  return [joined, joined.replace(/['"\\]/g, "")].map((form) =>
    form.replace(WORKIT_SEGMENT, (_all, start, prefix) => `${start}${prefix}`),
  );
};

/** How the folders that hold a store, and the files of a host's settings, are named. */
const PLACES = ["~", "HOME", "/home/", "/Users/", ".local", ".config", ".git"];
/** Some of what hooks/settings-env.ts guards, as it stands where it gets a value. */
const HOOK_VARIABLES = [
  "NODE_OPTIONS",
  "BUN_OPTIONS",
  "BUN_BE_BUN",
  "JSC_",
  "BASH_ENV",
  "WORKIT_",
  "XDG_",
  "LD_",
].concat(['"', ".", "{"].flatMap((mark) => [`${mark}PATH`, `${mark}HOME`]));
const holdsOne = (text: string, words: readonly string[]): boolean =>
  words.some((word) => text.includes(word));
const setsHooks = (text: string): boolean =>
  holdsOne(text, ["settings.json", "settings.local.json"]) && holdsOne(text, HOOK_VARIABLES);

/**
 * Whether a tool call past the hard limit is denied unjudged: `kind` the call
 * (shell, write, other tool), `text` its command or, for a write, its paths
 * and input, `agentType` the subagent's type (null for the lead).
 */
const deniedUnjudged = (
  kind: DeadlineCallKind,
  text: string,
  agentType: string | null,
): boolean => {
  const confined = typeof agentType === "string" && CONFINED.test(agentType);
  if (kind === "write") return confined || REGISTRY.test(text) || setsHooks(text);
  if (kind !== "shell") return false;
  return spellings(text).some(
    (form) =>
      callsOf(mergeInOne(form), /\bgh\b/i).some((call) => /\bpr merge\b/i.test(call)) ||
      callsOf(mergeInOne(form), /\bglab\b/i).some((call) => /\bmr merge\b/i.test(call)) ||
      callsOf(form, /\bgit\b/i).some((call) => /\bpush\b/i.test(call)) ||
      callsOf(form, FORGE).some((call) => /\bapi\b/i.test(call) && API_WRITE.test(call)) ||
      callsOf(form, FORGE).some((call) => /\brelease\s+(?:create|delete)\b/i.test(call)) ||
      (holdsOne(form, PLACES) &&
        callsOf(form, /\bfind\b/i).some((call) => /-delete|\brm\b/i.test(call))) ||
      setsHooks(form) ||
      YTRACK.test(form) ||
      YTRACK.test(form.replace(/`/g, "")) ||
      REGISTRY.test(form) ||
      (confined && MAY_WRITE.test(form.replace(FD_ONLY_REDIRECT, " "))),
  );
};
// deadline-class:end

export { deniedUnjudged, LATE_DENY_REASON };
