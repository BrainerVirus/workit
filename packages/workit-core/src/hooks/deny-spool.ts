// The hook-denial spool (docs/specs/events-db.md#hook-denials): a hook that
// denies a call appends one numeric line, `<epoch ms> <host id> <rule id>`,
// to `<state>/hook-denials.spool`; the next CLI run moves the lines into
// workit.db and empties the file. Hooks never load the store, so this module
// imports nothing but node:fs and the state-dir resolver. The allow path never
// reaches it.
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { stateDir } from "../core/workit-paths.mjs";
import type { HostId } from "./protocol";

export const DENY_SPOOL_FILE = "hook-denials.spool";

/**
 * Host ids as stored; index = id, append-only. 0: a host this build does not
 * name. Cursor and Pi are retired hosts, kept so their stored rows still decode.
 */
export const DENY_HOSTS = [
  "other",
  "claude_code",
  "opencode",
  "codex_cli",
  "codex_desktop",
  "cursor",
  "pi",
  "antigravity_cli",
  "antigravity_t3",
] as const satisfies readonly ("other" | "cursor" | "pi" | HostId)[];

/**
 * The gate a deny reason names, matched on the reason's first words; index =
 * id, append-only. 0: a reason none of these match. Only the id is stored.
 */
const DENY_RULES: readonly (readonly [name: string, pattern: RegExp])[] = [
  ["other", /$^/u],
  ["worktree confinement", /^workit worktree confinement:/u],
  ["scratch confinement", /^workit scratch confinement:/u],
  ["identity", /^workit identity:/u],
  ["registry guard", /^workit (?:issued-)?registry guard:/u],
  ["ledger guard", /^workit ledger guard:/u],
  ["config guard", /^workit config guard:/u],
  ["approvals guard", /^workit approvals guard:/u],
  ["spawn gate", /^workit spawn (?:gate|args):/u],
  ["live-session guard", /^workit live-session guard:/u],
  ["hook guard", /^workit hook guard:/u],
  ["exit-pipe", /^workit exit-pipe:/u],
  ["before-write gate", /^workit before-write gate:/u],
  ["branch policy", /^branch_policy_denied:/u],
  ["heavy command", /^heavy_command:/u],
  ["dev server", /^dev_server:/u],
  ["loop limit", /^loop_limit:/u],
  ["user-only verb", /^Only the user runs /u],
  ["one verb per call", /^Run one workit verb per call/u],
  ["hook failure", /^(?:workit: the shell hook could not analy|hook failure:)/u],
  ["delegation lineage", /^delegation_lineage_denied:/u],
];

const denyHostId = (host: string): number => {
  const id = (DENY_HOSTS as readonly string[]).indexOf(host);
  return id < 0 ? 0 : id;
};

export const denyRuleId = (reason: string): number => {
  const id = DENY_RULES.findIndex(([, pattern]) => pattern.test(reason));
  return id < 0 ? 0 : id;
};

export const denySpoolFile = (env: NodeJS.ProcessEnv = process.env): string =>
  path.join(stateDir(env), DENY_SPOOL_FILE);

/** Best effort: a read-only or missing state dir never changes the hook's answer. */
export const spoolDenial = (
  host: string,
  reason: string,
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): void => {
  try {
    // `env` layered over the process's own: a caller passing a partial env (no
    // WORKIT_STATE_DIR) still spools where this process's state dir is, never
    // into another one its HOME would resolve. A host passes process.env itself.
    const file = denySpoolFile({ ...process.env, ...env });
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, `${Math.trunc(now)} ${denyHostId(host)} ${denyRuleId(reason)}\n`, {
      mode: 0o600,
    });
  } catch {
    // The deny still reached the host; only its count is lost.
  }
};
