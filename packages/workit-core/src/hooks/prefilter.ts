// The Codex and Antigravity launchers' pre-filter: can a shell command matter
// to any gate? A false yes only costs a runtime load. The binary answers with
// the same rules (crates/wk-core/src/hook/prefilter.rs) and the Claude Code
// launcher (bin/workit-hook.mjs) still holds a copy, since it cannot import
// TypeScript; test/fixtures/hook-prefilter.json holds this file and the binary
// to the same answers. Free of the runtime, so a launcher's quiet path stays small.
import { maybeHeavy, stateDir } from "../core/heavy-words";
import { configDir } from "../core/workit-paths.mjs";
import { guardedForms, hasTaskStore, mayReach } from "./write-reach";
import { unquoted } from "./ytrack-word";

const RAW_TOOLS = /\b(?:git|gh|glab)\b/;
/** A writer verb or a redirect. */
const MAY_WRITE =
  /\b(?:git|gh|glab)\b|>|\b(?:tee|sponge|touch|mkdir|rm|rmdir|mv|cp|truncate|install|ln|patch|dd|sed|perl|set-content|add-content|out-file|new-item|ni|remove-item|del|copy-item|move-item)\b/i;
/** Redirects that write no file: an fd duplication (`2>&1`, `>&2`) or a device (`>/dev/null`). */
const NO_FILE_REDIRECT =
  /\d*>&(?:\d+|-)(?![^\s;&|()<>])|[\d&]*>>?\s*\/dev\/(?:null|stdout|stderr|tty)(?![^\s;&|()<>])/g;
const REGISTRY = /issued|approvals|agent-stamps|workspaces\.json|\.config\/workit|state\/workit/;

/**
 * Text that may name a state registry, the config dir or its workspaces.json
 * (the guards in write-gate.ts judge it); `.config/workit` and `state/workit`
 * catch `~` and `$HOME` spellings of the default dirs.
 */
export const namesGuarded = (text: string, env: NodeJS.ProcessEnv = process.env): boolean => {
  const dirs = [stateDir, configDir].map((dir) => guardedForms(dir(env))[0]);
  return guardedForms(text).some(
    (all) => REGISTRY.test(all) || dirs.some((dir) => all.includes(dir)),
  );
};

const mayWrite = (text: string): boolean => MAY_WRITE.test(text.replace(NO_FILE_REDIRECT, " "));

/** A write after a move to another directory: its relative path may be a guarded one. */
const movesAndWrites = (text: string): boolean => {
  const bare = unquoted(text);
  return /\b(?:cd|chdir|pushd)\b|--cwd\b/.test(bare) && mayWrite(bare);
};

/**
 * Whether shell `text` run in `cwd` goes to the runtime: it names git, gh,
 * glab or a guarded path, writes in a checkout with a task store (always on
 * Windows, whose paths mayReach does not spell) or after a `cd`, may reach a guarded path or
 * may be heavy. A command word counts as written and as the shell reads it, unquoted.
 * The launcher adds what its host alone needs.
 */
export const shellMayMatter = (text: string, cwd: string): boolean => {
  const forms = [text, unquoted(text)];
  return (
    forms.some((form) => RAW_TOOLS.test(form)) ||
    namesGuarded(text) ||
    (forms.some(mayWrite) && (process.platform === "win32" || hasTaskStore(cwd))) ||
    movesAndWrites(text) ||
    mayReach(text, cwd) ||
    maybeHeavy(text, cwd)
  );
};
