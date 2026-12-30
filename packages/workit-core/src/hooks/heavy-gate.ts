// The heavy-command gate (issue #325, ruling mvid5onk): after every Workit
// gate passed on the original command, a raw heavy command (tests, builds,
// lint, typecheck, installs; core/heavy.ts) runs under the machine-wide
// heavy-check lease:
//   - one simple heavy command: rewritten to `workit check --heavy -- <cmd>`
//     where the host can replace it (Claude Code, OpenCode), else denied
//     with that exact command (Codex, and Claude Code in auto mode,
//     which refuses a hook-rewritten call, #908);
//   - a chain with heavy parts: runs, with a note that names each part's lease
//     command (#1514);
//   - a command a host permission rule names, or one whose wrapper only an
//     allow for `workit` would let through: left alone, with a note;
//   - one formatter or file-scoped linter (check-config.ts lightCommand):
//     left alone, since `workit check` would run it without the lease anyway.
// A dev server (`ng serve`, `npm run dev`, `docker compose up`; core/heavy.ts
// serverCommand) is routed the same way to `workit run --bg -- <cmd>` (#328):
// the process registry starts it detached, owned by this session. So is a
// start that leaves containers running (`up -d`, `docker run -d`, #1248), on
// this machine's daemon only. In a chain it is denied: it never returns.
import { claudeRules, codexRules, opencodeRules, type RuleRead } from "../core/heavy-rules";
import { lightCommand } from "../check-config";
import {
  heavyPlan,
  isWorkitLedgerCall,
  serverPlan,
  workitOnPath,
  type HeavyPlan,
} from "../core/heavy";
import { maybeHeavy } from "../core/heavy-words";
import { simpleCommand } from "./raw-git";
import type { HookDecision, HostId } from "./protocol";
import type { ShellDialect } from "./shell-words";

/** The host's readable permission rules (null where it keeps none the hook could read). */
const rulesFor = (host: HostId, cwd: string, env: NodeJS.ProcessEnv): RuleRead | null => {
  switch (host) {
    case "claude_code":
      return claudeRules(cwd, env);
    case "opencode":
      return opencodeRules(cwd, env);
    case "codex_cli":
    case "codex_desktop":
      return codexRules(cwd, env);
    case "antigravity_cli":
    case "antigravity_t3":
      return null;
  }
};

export type GateOptions = {
  host: HostId;
  dialect?: ShellDialect;
  /** Claude `permission_mode`: bypassPermissions skips the allowlist check. */
  permissionMode?: string | null;
  env?: NodeJS.ProcessEnv;
};

/**
 * The gate's plan for `command`, run after the Workit gates allowed it.
 * Nothing when no `workit` is on PATH (the wrapper could not run) or the
 * host sets WORKIT_HEAVY_GATE=0, and nothing for one formatter or
 * file-scoped linter. Never throws.
 */
export function heavyGate(cwd: string, command: string, options: GateOptions): HeavyPlan {
  const env = options.env ?? process.env;
  try {
    const dialect = options.dialect ?? "posix";
    if (isWorkitLedgerCall(command, dialect)) return { kind: "none" };
    // The launchers' cheap word check first: most commands stop here.
    if (env.WORKIT_HEAVY_GATE === "0" || !maybeHeavy(command, cwd, env) || !workitOnPath(env))
      return { kind: "none" };
    const single = dialect === "posix" ? simpleCommand(command, dialect, 0, true) : null;
    if (single && lightCommand(single, cwd)) return { kind: "none" };
    const plan = {
      cwd,
      env,
      dialect,
      rules: rulesFor(options.host, cwd, env),
      bypass: options.permissionMode === "bypassPermissions",
    };
    // A server wins over a heavy one (`docker compose up --build` never ends).
    const server = serverPlan(command, plan);
    if (server.kind === "rewrite" || server.kind === "split") return server;
    const heavy = heavyPlan(command, plan);
    return heavy.kind === "none" ? server : heavy;
  } catch {
    return { kind: "none" };
  }
}

/** The model-visible line after a rewrite. */
export const rewriteNote = (plan: Extract<HeavyPlan, { kind: "rewrite" }>): string =>
  plan.server
    ? `workit: this dev server (${plan.reason}) runs in the background as \`${plan.command}\`, owned by this session; \`workit stop <id>\` stops it when your work is done.`
    : `workit: this heavy command (${plan.reason}) runs under the machine-wide heavy-check lease as \`${plan.command}\`: it waits while another heavy check holds the lease (\`workit lock status\` shows who). Run heavy commands that way yourself; \`workit help lock\` explains the lease.`;

/** The deny on hosts that cannot rewrite: the exact command to run instead. */
export const heavyDenial = (
  original: string,
  plan: Extract<HeavyPlan, { kind: "rewrite" }>,
): HookDecision => ({
  kind: "deny",
  reason: plan.server
    ? `dev_server: \`${original.trim()}\` starts a dev server (${plan.reason}), which never returns. Start it in the background, owned by this session; run exactly: ${plan.command}`
    : `heavy_command: \`${original.trim()}\` is heavy (${plan.reason}) and must run under the machine-wide heavy-check lease, so parallel agents cannot exhaust this machine's memory and CPU. Run exactly: ${plan.command}`,
  unblock: plan.command,
});

/** One line of what and why, then the exact call (test/behavior/deny-shape). */
export const retryDenial = (gate: string, what: string, retry: string): HookDecision => ({
  kind: "deny",
  reason: `workit ${gate}: ${what}.\nRetry as: ${retry}\nWhy: Claude Code auto mode refuses a call whose input a hook changed.`,
  unblock: retry,
});

/** Claude Code auto mode (#908): the lease or background route as a deny naming the call. */
export const autoRouteDenial = (plan: Extract<HeavyPlan, { kind: "rewrite" }>): HookDecision =>
  plan.server
    ? retryDenial(
        "dev-server",
        "a dev server never returns, so start it in the background, owned by this session",
        plan.command,
      )
    : retryDenial(
        "heavy",
        "this heavy command runs under the machine-wide heavy-check lease",
        plan.command,
      );

/** The deny for a chain with a dev server, which never returns. */
export const splitDenial = (plan: Extract<HeavyPlan, { kind: "split" }>): HookDecision => ({
  kind: "deny",
  reason: plan.reason,
  unblock: plan.unblock,
});
