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

/** A `workit` call, from its segment start (after any `NAME=value` prefix) to the next separator. */
const WORKIT_SEGMENT =
  /(^|[;&|(`\n]|\$\()(\s*(?:\w+=\S*\s+)*)(?:\S*[\\/])?workit(?:-cli)?(?:\.exe|\.cmd)?(?=\s|$)[^;&|`)\n]*/g;
const RAW_MERGE = /\bgh\b[^\n;&|]*\bpr\s+merge\b|\bglab\b[^\n;&|]*\bmr\s+merge\b/i;
const RAW_PUSH = /\bgit\b[^\n;&|]*\bpush\b/i;
const FORGE_API = /\b(?:gh|glab)\b[^\n;&|]*\bapi\b[^\n;&|]*/gi;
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
  /\d*>&(?:\d+|-)(?![^\s;&|()<>])|[\d&]*>>?\s*\/dev\/(?:null|stdout|stderr|tty)(?![^\s;&|()<>])/g;
const MAY_WRITE =
  />|\b(?:git|gh|glab|tee|sponge|touch|mkdir|rm|rmdir|mv|cp|truncate|install|ln|patch|dd|sed|perl|set-content|add-content|out-file|new-item|ni|remove-item|del|copy-item|move-item|unlink|chmod|chown|chgrp|shred|chattr|setfacl|rsync|find|xargs|g?awk|python[\d.]*|node|bunx?|deno|npx|tsx|ruby|php|sh|bash|zsh|dash|ksh|pwsh|powershell|mkfifo|wget|curl|tar|unzip|eval|source|exec)\b|\$\(|`|<\(|\/dev\/(?:stdin|fd)|(?:^|[;&|(\n])\s*(?:\.\s+\S|\.{0,2}\/)/i;
const CONFINED = /(?:^|[:/-])(?:implementer|verifier|reviewer)$/i;

/** The command with every `workit …` call blanked, as written and with quotes and backslashes gone. */
const spellings = (text: string): string[] => {
  const joined = text.replace(/\\\r?\n/g, "");
  return [joined, joined.replace(/['"\\]/g, "")].map((form) =>
    form.replace(WORKIT_SEGMENT, (_all, start, prefix) => `${start}${prefix}`),
  );
};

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
  if (kind === "write") return confined || REGISTRY.test(text);
  if (kind !== "shell") return false;
  return spellings(text).some(
    (form) =>
      RAW_MERGE.test(form) ||
      RAW_PUSH.test(form) ||
      [...form.matchAll(FORGE_API)].some(([call]) => API_WRITE.test(call)) ||
      YTRACK.test(form) ||
      YTRACK.test(form.replace(/`/g, "")) ||
      REGISTRY.test(form) ||
      (confined && MAY_WRITE.test(form.replace(FD_ONLY_REDIRECT, " "))),
  );
};
// deadline-class:end

export { deniedUnjudged, LATE_DENY_REASON };
