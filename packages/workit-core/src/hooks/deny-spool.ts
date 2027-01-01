// The hook-denial spool (docs/specs/events-db.md#hook-denials): a hook that
// denies a call writes one numeric line, `<epoch ms> <host id> <rule id>`,
// into a per-burst O_EXCL file under `<state>/hook-denials/` (written to a
// hidden temp file first, then atomically renamed to `<ts>-<pid>-<rand>.jsonl`);
// the next CLI run imports the files with INSERT OR IGNORE and unlinks them
// only after COMMIT. Hooks never load the store, so this module imports
// nothing beyond node:crypto, node:fs, node:path and the state-dir resolver.
// The allow path never reaches it.
import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stateDir } from "../core/workit-paths.mjs";
import type { HostId } from "./protocol";

/** Legacy single-file spool kept for backward-compatible draining. */
export const DENY_SPOOL_FILE = "hook-denials.spool";
/** Directory holding per-burst immutable `<ts>-<pid>-<rand>.jsonl` spool files. */
export const DENY_SPOOL_DIR = "hook-denials";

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
  ["skipped hooks", /^workit: .* skips? the repository's git hooks/u],
  ["protected branch commit", /^workit: raw .* a protected branch(?:\.|, commits there)/u],
  ["grant", /^workit: raw .* needs the \w+ grant:/u],
  ["raw merge", /bypasses the merge grant and the verdict gate/u],
  ["raw push", /^workit: raw `git push/u],
  ["raw forge write", /^workit: raw `(?:gh|glab)/u],
  [
    "youtrack",
    /^(?:A raw ytrack write|Workit could not analyse this command, which names ytrack|youtrack\.autoHosts|OpenCode cannot show)/u,
  ],
  ["approval", /^(?:Only the host's prompt adds an approval|Run `workit approve)/u],
  ["not judged in time", /^workit: (?:host under load|git .* could not check this call)/u],
  ["named call", /^(?:Run `|workit: no `cd|workit (?:npx|cwd|heavy|dev-server):)/u],
  ["parked question", /^Workit: the user is away since/u],
  ["worker launch", /^recovery_required:/u],
  ["settings guard", /^workit settings guard:/u],
];

/** Closed count of deny rule ids (0..DENY_RULE_COUNT - 1). */
export const DENY_RULE_COUNT = DENY_RULES.length;

const denyHostId = (host: string): number => {
  const id = (DENY_HOSTS as readonly string[]).indexOf(host);
  return id < 0 ? 0 : id;
};

export const denyRuleId = (reason: string): number => {
  const id = DENY_RULES.findIndex(([, pattern]) => pattern.test(reason));
  return id < 0 ? 0 : id;
};

/** The guard's name behind a deny reason, `other` when none of these is its. */
export const denyRuleName = (reason: string): string => DENY_RULES[denyRuleId(reason)][0];

export const denySpoolFile = (env: NodeJS.ProcessEnv = process.env): string =>
  path.join(stateDir(env), DENY_SPOOL_FILE);

export const denySpoolDir = (env: NodeJS.ProcessEnv = process.env): string =>
  path.join(stateDir(env), DENY_SPOOL_DIR);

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
    const dir = denySpoolDir({ ...process.env, ...env });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const ts = Math.trunc(now);
    const line = `${ts} ${denyHostId(host)} ${denyRuleId(reason)}\n`;
    const stamp = String(Math.max(0, ts)).padStart(16, "0");
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const id = `${stamp}-${process.pid}-${randomBytes(6).toString("hex")}`;
      const tmp = path.join(dir, `.tmp-${id}`);
      const final = path.join(dir, `${id}.jsonl`);
      try {
        writeFileSync(tmp, line, { flag: "wx", mode: 0o600 });
        renameSync(tmp, final);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        try {
          rmSync(tmp, { force: true });
        } catch {
          // Best-effort cleanup of a partial temp file.
        }
        return;
      }
    }
  } catch {
    // The deny still reached the host; only its count is lost.
  }
};
