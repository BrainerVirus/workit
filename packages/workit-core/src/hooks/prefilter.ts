// The Codex and Antigravity launchers' pre-filter: can a shell command matter
// to any gate? A false yes only costs a runtime load. The binary answers with
// the same rules (crates/wk-core/src/hook/prefilter.rs) and the Claude Code
// launcher (bin/workit-hook.mjs) still holds a copy, since it cannot import
// TypeScript; test/fixtures/hook-prefilter.json holds this file and the binary
// to the same answers. Free of the runtime, so a launcher's quiet path stays small.
import { maybeHeavy, stateDir } from "../core/heavy-words";
import { configDir } from "../core/workit-paths.mjs";
import { hasTaskStore, mayReach } from "./write-reach";

const RAW_TOOLS = /\b(?:git|gh|glab)\b/;
/** A writer verb or a redirect. */
const MAY_WRITE =
  /\b(?:git|gh|glab)\b|>|\b(?:tee|sponge|touch|mkdir|rm|rmdir|mv|cp|truncate|install|ln|patch|dd|sed|perl|set-content|add-content|out-file|new-item|ni|remove-item|del|copy-item|move-item)\b/i;
/** Redirects that write no file: an fd duplication (`2>&1`, `>&2`) or a device (`>/dev/null`). */
const NO_FILE_REDIRECT =
  /\d*>&(?:\d+|-)(?![^\s;&|()<>])|[\d&]*>>?\s*\/dev\/(?:null|stdout|stderr|tty)(?![^\s;&|()<>])/g;
const REGISTRY = /issued|approvals|agent-stamps|workspaces\.json|\.config\/workit/;
/** The agents' own folders in the state dir. */
const AGENT_FOLDER = /^\/(?:worktrees|scratch)(?=[/\s"'`;&|()<>=:,}]|$)/;
/** A `..` that can be a path's parent step: not part of `...` or of `a..b`. */
const PARENT_STEP = /\.\.\/|(?<!\.)\.\.(?![\w.])/;

const flat = (text: string): string => text.replaceAll("\\", "/").toLowerCase();

/**
 * Whether `text` names the state dir `dir` for anything but its `worktrees`
 * and `scratch` folders: they hold no registry, and every command of an agent
 * at work names one. A `..` anywhere may lead back out of them, so then every
 * mention counts. Both are given in lower case with `/` separators.
 */
const namesStateDir = (text: string, dir: string): boolean => {
  const after = text.split(dir).slice(1);
  if (after.length === 0) return false;
  return PARENT_STEP.test(text) || after.some((rest) => !AGENT_FOLDER.test(rest));
};

/**
 * Text that may name a state registry, the config dir or its workspaces.json
 * (the guards in write-gate.ts judge it); `.config/workit` and `state/workit`
 * catch `~` and `$HOME` spellings of the default dirs. Read as written, and
 * with quotes and backslashes gone (`work""spaces.json`).
 */
export const namesGuarded = (text: string, env: NodeJS.ProcessEnv = process.env): boolean =>
  [flat(text), text.replace(/['"\\]/g, "").toLowerCase()].some(
    (all) =>
      REGISTRY.test(all) ||
      all.includes(flat(configDir(env))) ||
      ["state/workit", flat(stateDir(env))].some((dir) => namesStateDir(all, dir)),
  );

/**
 * Whether shell `text` run in `cwd` goes to the runtime: it names git, gh,
 * glab or a guarded path, writes in a checkout with a task store (always on
 * Windows, whose paths mayReach does not spell), may reach a guarded path or
 * may be heavy. The launcher adds what its host alone needs.
 */
export const shellMayMatter = (text: string, cwd: string): boolean =>
  RAW_TOOLS.test(text) ||
  namesGuarded(text) ||
  (MAY_WRITE.test(text.replace(NO_FILE_REDIRECT, " ")) &&
    (process.platform === "win32" || hasTaskStore(cwd))) ||
  mayReach(text, cwd) ||
  maybeHeavy(text, cwd);
