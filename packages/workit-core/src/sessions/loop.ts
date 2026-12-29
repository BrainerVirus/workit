// Outer driver for `workit sessions loop` (#1138): runs a headless host in a
// linked git worktree for up to `--max-rounds` (default 3), runs configured
// checks after each round, records every round in the ledger, feeds a bounded
// failing log tail into the next round's prompt, and stops as soon as all
// checks pass or a host/budget boundary is hit. Never merges or loosens grants.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { planSpawn, redactLog, StreamRedactor, TailBuffer, tailLines } from "../checks";
import { isProtectedTarget } from "../core/branch";
import { gitDirs } from "../git/facts";
import { currentBranch } from "../git/rev";
import { actorFromEnv, appendObserved, codeKey, MAX_LINE_BYTES } from "../ledger";
import type { SessionHost } from "../store/index-db/schema";
import { headlessArgv } from "./launch";

export const DEFAULT_MAX_ROUNDS = 3;
export const DEFAULT_TAIL_LINES = 80;
export const DEFAULT_TAIL_BYTES = 4096;
export const DEFAULT_TIMEOUT_MS = 600_000;
export const LOOP_PROMPT_PREFIX = "Workit sessions loop ";

const MAX_HOST_OUTPUT_BYTES = 256 * 1024;
const DRAIN_MS = 250;
const KILL_GRACE_MS = 2_000;
const TASKKILL_MS = 5_000;
const FORWARDED_SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

export type LoopWorktreeCheck =
  | { ok: true; worktree: string; branch: string | null }
  | { ok: false; code: "blocked"; error: string; unblock: string };

export type LoopHostRunInput = {
  host: SessionHost;
  model?: string;
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  prompt: string;
  round: number;
  maxRounds: number;
  timeoutMs: number;
};

export type LoopHostRunResult = {
  exitCode: number | null;
  timedOut: boolean;
  signal: string | null;
  spawnError?: string;
  output: string;
  durationMs: number;
};

export type LoopCheckResult = {
  name: string;
  passed: boolean;
  exitCode: number;
  timedOut: boolean;
  interrupted?: string | null;
  code: string;
  error?: string;
  durationMs: number;
  ledgerRowId: string | null;
  logPath: string | null;
  output: string;
};

export type LoopRoundStatus =
  | "passed"
  | "check_failed"
  | "check_blocked"
  | "check_interrupted"
  | "host_failed"
  | "host_timed_out";

export type LoopCheckSummary = Omit<LoopCheckResult, "output">;

export type LoopRoundRecord = {
  round: number;
  hostExitCode: number | null;
  hostTimedOut: boolean;
  hostSignal: string | null;
  hostError?: string;
  hostDurationMs: number;
  checks: LoopCheckSummary[];
  status: LoopRoundStatus;
  failingCheck?: {
    name: string;
    exitCode: number;
    timedOut: boolean;
    logPath: string | null;
  };
  ledgerRowId: string | null;
  durationMs: number;
};

export type LoopStatus = "passed" | "failed" | "blocked" | "unavailable";

export type LoopFailureSummary = {
  kind: "check" | "host";
  round: number;
  check?: string;
  exitCode: number | null;
  timedOut: boolean;
  logPath?: string | null;
  message: string;
};

export type LoopOutcome = {
  ok: boolean;
  status: LoopStatus;
  loopId: string;
  host: SessionHost;
  model: string | null;
  worktree: string;
  branch: string | null;
  checks: string[];
  maxRounds: number;
  roundsRun: number;
  rounds: LoopRoundRecord[];
  lastFailure: LoopFailureSummary | null;
  nextStep: string;
  error?: string;
};

export type LoopPreviousFailure = {
  round: number;
  check: string;
  exitCode: number;
  timedOut: boolean;
  tail: string;
  truncated: boolean;
};

export type LoopOptions = {
  worktree: string;
  branch: string | null;
  host: SessionHost;
  model?: string;
  brief: string;
  checks: readonly string[];
  maxRounds?: number;
  tailLines?: number;
  tailBytes?: number;
  timeoutMs?: number;
  env: NodeJS.ProcessEnv;
  loopId?: string;
};

export type LoopDeps = {
  runHost?: (input: LoopHostRunInput) => Promise<LoopHostRunResult>;
  runCheck: (checkName: string, round: number) => Promise<LoopCheckResult>;
  onRoundStart?: (round: number, maxRounds: number) => void;
  onRoundEnd?: (record: LoopRoundRecord) => void;
};

const realOrNull = (file: string): string | null => {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return null;
  }
};

const samePath = (left: string, right: string): boolean =>
  process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;

/**
 * `workit sessions loop` edits code through a headless host, so it runs only
 * inside a linked git worktree on a non-protected branch (never in the main
 * checkout, inside a `.git` admin dir, or on `main`).
 */
export function checkLoopWorktree(cwd: string): LoopWorktreeCheck {
  const dirs = gitDirs(cwd);
  if (!dirs || !dirs.top) {
    return {
      ok: false,
      code: "blocked",
      error: dirs
        ? "not inside a working tree (inside a git admin or bare directory); sessions loop requires a linked git worktree"
        : "not inside a git repository; sessions loop requires a linked git worktree",
      unblock:
        "workit fanout worktree create <slice>  # or git worktree add -b feature/<slug> <dir> origin/main, then rerun with --cwd <worktree>",
    };
  }
  const gitDir = realOrNull(dirs.gitDir) ?? path.resolve(dirs.gitDir);
  const commonDir = realOrNull(dirs.commonDir) ?? path.resolve(dirs.commonDir);
  const worktree = realOrNull(dirs.top) ?? path.resolve(dirs.top);
  if (samePath(gitDir, commonDir)) {
    return {
      ok: false,
      code: "blocked",
      error: `sessions loop must run inside a linked git worktree, not the main checkout (${worktree})`,
      unblock:
        "workit fanout worktree create <slice>  # or git worktree add -b feature/<slug> <dir> origin/main, then rerun with --cwd <worktree>",
    };
  }
  const branch = currentBranch(worktree);
  if (branch && isProtectedTarget(worktree, branch)) {
    return {
      ok: false,
      code: "blocked",
      error: `sessions loop refuses to run on protected branch "${branch}"`,
      unblock: `workit git branch --cwd ${worktree} feature/<slug>  # switch to a non-protected branch in this worktree`,
    };
  }
  return { ok: true, worktree, branch };
}

/**
 * Redacted, line- and byte-bounded tail of a failing check's output, keeping
 * the newest lines so the next round sees the actual failure without blowing up
 * prompt context.
 */
export function boundFailureTail(
  raw: string,
  maxLines: number = DEFAULT_TAIL_LINES,
  maxBytes: number = DEFAULT_TAIL_BYTES,
): { text: string; lines: number; truncated: boolean } {
  const redacted = redactLog(raw);
  const all = tailLines(redacted, Number.MAX_SAFE_INTEGER);
  if (all.length === 0) return { text: "(no output)", lines: 0, truncated: false };
  let truncated = all.length > maxLines;
  let kept = all.slice(-Math.max(1, maxLines)).join("\n");
  const buf = Buffer.from(kept, "utf8");
  if (buf.length > maxBytes) {
    truncated = true;
    const sliced = new TextDecoder()
      .decode(buf.subarray(buf.length - maxBytes))
      .replace(/^\uFFFD+/u, "");
    const newline = sliced.indexOf("\n");
    kept = newline >= 0 && newline < sliced.length - 1 ? sliced.slice(newline + 1) : sliced;
  }
  const finalText = kept.trim() ? kept : "(no output)";
  return {
    text: finalText,
    lines: finalText === "(no output)" ? 0 : finalText.split("\n").length,
    truncated,
  };
}

/** Builds the round 1 brief or a round 2+ retry prompt carrying the exact failing check tail. */
export function buildLoopPrompt(options: {
  loopId: string;
  round: number;
  maxRounds: number;
  worktree: string;
  checks: readonly string[];
  brief: string;
  previousFailure?: LoopPreviousFailure;
}): string {
  const lines = [
    `${LOOP_PROMPT_PREFIX}${options.loopId} (round ${options.round}/${options.maxRounds})`,
    `worktree: ${options.worktree}`,
    `checks: ${options.checks.join(", ")}`,
    "rules: edit only inside this linked worktree; never merge, push, or loosen workspace grants. Workit runs the configured check(s) after you finish.",
    "",
    "Goal:",
    options.brief.trim(),
  ];
  if (options.previousFailure) {
    const prev = options.previousFailure;
    lines.push(
      "",
      `Previous round (round ${prev.round}) failed check "${prev.check}" (exit ${prev.exitCode}${prev.timedOut ? ", timed out" : ""}):`,
      ...(prev.truncated ? ["... (earlier lines omitted; bounded tail follows)"] : []),
      prev.tail,
      "",
      `Fix the failure above so check "${prev.check}" passes while fulfilling the original goal.`,
    );
  }
  return lines.join("\n");
}

const HOST_FAMILY_BY_SESSION_HOST: Record<SessionHost, string> = {
  "claude-code": "claude_code",
  codex: "codex",
  opencode: "opencode",
  antigravity: "antigravity",
};

const normalizeHostFamily = (value: string | undefined): string | null =>
  value?.trim().replace(/_(?:cli|desktop|t3)$/u, "") || null;

/**
 * Environment for the headless host child: preserves worker session identity,
 * tokens and Workit config/state/hooks while stripping nested-launch blockers
 * and foreign host variables that would disagree with the target host.
 */
export function buildLoopChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  options: { host: SessionHost; loopId: string; round: number },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, PATH: baseEnv.PATH ?? "" };
  delete env.WORKIT_WORKSPACE_ROOT;
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.WORKIT_AGENT_ID;
  const targetFamily = HOST_FAMILY_BY_SESSION_HOST[options.host];
  if (normalizeHostFamily(env.WORKIT_HOST) !== targetFamily) delete env.WORKIT_HOST;
  if (options.host !== "opencode") delete env.OPENCODE_SESSION_ID;
  if (options.host !== "codex") delete env.CODEX_THREAD_ID;
  if (options.host !== "antigravity") delete env.ANTIGRAVITY_CONVERSATION_ID;
  env.WORKIT_LOOP_ID = options.loopId;
  env.WORKIT_LOOP_ROUND = String(options.round);
  return env;
}

/**
 * Runs the headless host binary directly as an argv array (no shell), bounded
 * by `timeoutMs`. Mirrors `runCheckCommand` (checks.ts): resolves `.cmd`/`.bat`
 * shims on Windows via `planSpawn`, kills the entire process tree on timeout
 * or exit, forwards `SIGINT`/`SIGTERM`/`SIGHUP` on POSIX, and decodes/redacts
 * streams with `StringDecoder` + `StreamRedactor`.
 */
export function spawnHeadlessHost(input: LoopHostRunInput): Promise<LoopHostRunResult> {
  const started = Date.now();
  const windows = process.platform === "win32";
  const buffer = new TailBuffer(MAX_HOST_OUTPUT_BYTES);
  const redactor = new StreamRedactor((text) => buffer.push(text));
  const env: NodeJS.ProcessEnv = {
    ...input.env,
    PATH: input.env.PATH ?? "",
    PWD: path.resolve(input.cwd),
  };
  const plan = planSpawn(input.argv, {
    platform: process.platform,
    env,
    cwd: input.cwd,
    shell: false,
  });
  return new Promise((resolve) => {
    let settled = false;
    let exited = false;
    let timedOut = false;
    let openPipes = 0;
    let child: ReturnType<typeof spawn> | undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let drain: ReturnType<typeof setTimeout> | null = null;
    const flushDecoders: Array<() => void> = [];
    const forwarders = new Map<NodeJS.Signals, () => void>();

    const killTree = (signal: NodeJS.Signals) => {
      if (!child?.pid) return;
      if (windows) {
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
          timeout: TASKKILL_MS,
        });
        return;
      }
      try {
        process.kill(-child.pid, signal);
      } catch {
        if (!exited && child.exitCode === null && child.signalCode === null)
          try {
            process.kill(child.pid, signal);
          } catch {
            // Already gone.
          }
      }
    };

    const finish = (result: Omit<LoopHostRunResult, "durationMs" | "output">) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (settleTimer) clearTimeout(settleTimer);
      if (drain) clearTimeout(drain);
      for (const [name, handler] of forwarders) process.off(name, handler);
      for (const flush of flushDecoders) flush();
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      child?.unref();
      redactor.end();
      resolve({ ...result, output: buffer.text(), durationMs: Date.now() - started });
    };

    try {
      child = spawn(plan.file, plan.args, {
        cwd: input.cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: !windows,
        windowsVerbatimArguments: plan.verbatim,
        shell: plan.shell,
      });
    } catch (error) {
      finish({
        exitCode: null,
        timedOut: false,
        signal: null,
        spawnError: (error as NodeJS.ErrnoException).code ?? (error as Error).message,
      });
      return;
    }

    if (!windows) {
      for (const name of FORWARDED_SIGNALS) {
        const handler = () => {
          if (child?.pid)
            try {
              process.kill(-child.pid, name);
            } catch {
              // Already gone.
            }
        };
        forwarders.set(name, handler);
        process.on(name, handler);
      }
    }

    const forward = (name: string, stream: NodeJS.ReadableStream | null) => {
      if (!stream) return;
      const decoder = new StringDecoder("utf8");
      stream.on("data", (chunk: Buffer) => redactor.write(name, decoder.write(chunk)));
      const flush = () => {
        const rest = decoder.end();
        if (rest) redactor.write(name, rest);
      };
      flushDecoders.push(flush);
      stream.on("end", flush);
      stream.on("error", () => {
        // Destroyed pipe after drain; captured output stands.
      });
    };
    forward("stdout", child.stdout);
    forward("stderr", child.stderr);

    if (input.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (exited) return;
        timedOut = true;
        killTree("SIGTERM");
        killTimer = setTimeout(() => {
          killTree("SIGKILL");
          settleTimer = setTimeout(() => {
            finish({
              exitCode: child?.exitCode ?? null,
              timedOut: true,
              signal: child?.signalCode ?? (child?.exitCode === null ? "SIGKILL" : null),
            });
          }, KILL_GRACE_MS);
          settleTimer.unref?.();
        }, KILL_GRACE_MS);
        killTimer.unref?.();
      }, input.timeoutMs);
      timer.unref?.();
    }

    const pipeClosed = () => {
      openPipes = Math.max(0, openPipes - 1);
      if (exited && openPipes === 0 && !settled)
        finish({
          exitCode: child?.exitCode ?? null,
          timedOut,
          signal: child?.signalCode ?? null,
        });
    };
    for (const stream of [child.stdout, child.stderr]) {
      if (stream && !stream.closed) {
        openPipes += 1;
        stream.on("close", pipeClosed);
      }
    }

    const ended = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exited || settled) return;
      if (!windows) killTree("SIGKILL");
      exited = true;
      if (openPipes === 0) {
        finish({ exitCode: code, timedOut, signal });
        return;
      }
      drain = setTimeout(() => finish({ exitCode: code, timedOut, signal }), DRAIN_MS);
      drain.unref?.();
    };

    child.on("error", (error: NodeJS.ErrnoException) =>
      finish({
        exitCode: null,
        timedOut: false,
        signal: null,
        spawnError: error.code ?? error.message,
      }),
    );
    child.on("exit", ended);
    child.on("close", (code, signal) => finish({ exitCode: code, timedOut, signal }));

    if (child.pid && (child.exitCode !== null || child.signalCode !== null))
      ended(child.exitCode, child.signalCode);
  });
}

function recordRoundLedger(
  worktree: string,
  env: NodeJS.ProcessEnv,
  row: {
    loopId: string;
    round: number;
    maxRounds: number;
    host: SessionHost;
    model?: string;
    hostExitCode: number | null;
    hostTimedOut: boolean;
    hostError?: string;
    checks: LoopCheckSummary[];
    status: LoopRoundStatus;
    failingCheck?: { name: string; exitCode: number; timedOut: boolean };
    durationMs: number;
  },
): string | null {
  const key = codeKey(worktree);
  const actor = actorFromEnv(env);
  const compactChecks = row.checks.map((c) => ({
    name: c.name,
    passed: c.passed,
    exitCode: c.exitCode,
    ...(c.timedOut ? { timedOut: true } : {}),
    ...(c.ledgerRowId ? { checkRowId: c.ledgerRowId } : {}),
  }));
  const payload: Record<string, unknown> & { type: string; actor: typeof actor } = {
    type: "sessions.loop.round",
    actor,
    ...key,
    loopId: row.loopId,
    round: row.round,
    maxRounds: row.maxRounds,
    host: row.host,
    ...(row.model ? { model: row.model } : {}),
    hostExitCode: row.hostExitCode,
    ...(row.hostTimedOut ? { hostTimedOut: true } : {}),
    ...(row.hostError ? { hostError: row.hostError.slice(0, 200) } : {}),
    checks: compactChecks,
    status: row.status,
    ...(row.failingCheck
      ? {
          failingCheck: row.failingCheck.name,
          failingExitCode: row.failingCheck.exitCode,
          ...(row.failingCheck.timedOut ? { failingTimedOut: true } : {}),
        }
      : {}),
    durationMs: row.durationMs,
  };
  const safePayload =
    Buffer.byteLength(JSON.stringify(payload)) + 256 > MAX_LINE_BYTES
      ? { ...payload, checks: compactChecks.slice(0, 8), hostError: undefined }
      : payload;
  const written = appendObserved(worktree, safePayload);
  return written.ok ? String(written.value.id) : null;
}

const DECIDER_NEXT_STEP =
  "hand off to a decider or human: inspect the failing check log, run workit handoff, and decide whether to refine the brief or split the change";

/**
 * Runs the headless host + configured check loop for `1..maxRounds`, recording
 * every round in the ledger and stopping immediately when all checks pass or a
 * host/check blocker occurs.
 */
export async function runSessionsLoop(options: LoopOptions, deps: LoopDeps): Promise<LoopOutcome> {
  const maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS;
  const tailLineLimit = options.tailLines ?? DEFAULT_TAIL_LINES;
  const tailByteLimit = options.tailBytes ?? DEFAULT_TAIL_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const loopId = options.loopId ?? `loop-${randomBytes(4).toString("hex")}`;
  const runHost = deps.runHost ?? spawnHeadlessHost;

  const rounds: LoopRoundRecord[] = [];
  let previousFailure: LoopPreviousFailure | undefined;
  let lastFailure: LoopFailureSummary | null = null;

  for (let round = 1; round <= maxRounds; round += 1) {
    const roundStarted = Date.now();
    deps.onRoundStart?.(round, maxRounds);
    const prompt = buildLoopPrompt({
      loopId,
      round,
      maxRounds,
      worktree: options.worktree,
      checks: options.checks,
      brief: options.brief,
      previousFailure,
    });
    const argv = headlessArgv(options.host, prompt, options.model);
    const childEnv = buildLoopChildEnv(options.env, { host: options.host, loopId, round });
    const hostResult = await runHost({
      host: options.host,
      model: options.model,
      argv,
      cwd: options.worktree,
      env: childEnv,
      prompt,
      round,
      maxRounds,
      timeoutMs,
    });

    if (hostResult.spawnError || hostResult.timedOut || hostResult.exitCode !== 0) {
      const status: LoopRoundStatus = hostResult.timedOut ? "host_timed_out" : "host_failed";
      const message = hostResult.spawnError
        ? `could not start ${argv[0]}: ${hostResult.spawnError}`
        : hostResult.timedOut
          ? `${options.host} timed out after ${Math.ceil(timeoutMs / 1000)}s in round ${round}/${maxRounds}`
          : `${options.host} exited ${hostResult.exitCode ?? "unknown"}${hostResult.signal ? ` (${hostResult.signal})` : ""} in round ${round}/${maxRounds}`;
      const durationMs = Date.now() - roundStarted;
      const ledgerRowId = recordRoundLedger(options.worktree, options.env, {
        loopId,
        round,
        maxRounds,
        host: options.host,
        model: options.model,
        hostExitCode: hostResult.exitCode,
        hostTimedOut: hostResult.timedOut,
        hostError: message,
        checks: [],
        status,
        durationMs,
      });
      const record: LoopRoundRecord = {
        round,
        hostExitCode: hostResult.exitCode,
        hostTimedOut: hostResult.timedOut,
        hostSignal: hostResult.signal,
        hostError: message,
        hostDurationMs: hostResult.durationMs,
        checks: [],
        status,
        ledgerRowId,
        durationMs,
      };
      rounds.push(record);
      deps.onRoundEnd?.(record);
      const failure: LoopFailureSummary = {
        kind: "host",
        round,
        exitCode: hostResult.exitCode,
        timedOut: hostResult.timedOut,
        message,
      };
      const nextStep = hostResult.spawnError
        ? `install ${argv[0]} or rerun with --host <claude-code|codex|opencode|antigravity>`
        : hostResult.timedOut
          ? `rerun with a larger --timeout <s>, or ${DECIDER_NEXT_STEP}`
          : DECIDER_NEXT_STEP;
      return {
        ok: false,
        status: hostResult.spawnError ? "unavailable" : "failed",
        loopId,
        host: options.host,
        model: options.model ?? null,
        worktree: options.worktree,
        branch: options.branch,
        checks: [...options.checks],
        maxRounds,
        roundsRun: round,
        rounds,
        lastFailure: failure,
        nextStep,
        error: `loop ${loopId} stopped in round ${round}/${maxRounds}: ${message}`,
      };
    }

    const roundChecks: LoopCheckSummary[] = [];
    let failedCheck: LoopCheckResult | null = null;
    for (const checkName of options.checks) {
      const checkResult = await deps.runCheck(checkName, round);
      const { output: _output, ...summary } = checkResult;
      roundChecks.push(summary);
      if (!checkResult.passed) {
        failedCheck = checkResult;
        break;
      }
    }

    const durationMs = Date.now() - roundStarted;
    if (!failedCheck) {
      const ledgerRowId = recordRoundLedger(options.worktree, options.env, {
        loopId,
        round,
        maxRounds,
        host: options.host,
        model: options.model,
        hostExitCode: hostResult.exitCode,
        hostTimedOut: false,
        checks: roundChecks,
        status: "passed",
        durationMs,
      });
      const record: LoopRoundRecord = {
        round,
        hostExitCode: hostResult.exitCode,
        hostTimedOut: false,
        hostSignal: hostResult.signal,
        hostDurationMs: hostResult.durationMs,
        checks: roundChecks,
        status: "passed",
        ledgerRowId,
        durationMs,
      };
      rounds.push(record);
      deps.onRoundEnd?.(record);
      return {
        ok: true,
        status: "passed",
        loopId,
        host: options.host,
        model: options.model ?? null,
        worktree: options.worktree,
        branch: options.branch,
        checks: [...options.checks],
        maxRounds,
        roundsRun: round,
        rounds,
        lastFailure: null,
        nextStep:
          "review the diff in this worktree, commit with workit git commit, and have a non-author verify before opening or merging a PR",
      };
    }

    const interruptedSignal = failedCheck.interrupted ?? null;
    const blockedCheck = failedCheck.code === "busy" || failedCheck.code === "unavailable";
    const roundStatus: LoopRoundStatus = interruptedSignal
      ? "check_interrupted"
      : blockedCheck
        ? "check_blocked"
        : "check_failed";
    const ledgerRowId = recordRoundLedger(options.worktree, options.env, {
      loopId,
      round,
      maxRounds,
      host: options.host,
      model: options.model,
      hostExitCode: hostResult.exitCode,
      hostTimedOut: false,
      checks: roundChecks,
      status: roundStatus,
      failingCheck: {
        name: failedCheck.name,
        exitCode: failedCheck.exitCode,
        timedOut: failedCheck.timedOut,
      },
      durationMs,
    });
    const record: LoopRoundRecord = {
      round,
      hostExitCode: hostResult.exitCode,
      hostTimedOut: false,
      hostSignal: hostResult.signal,
      hostDurationMs: hostResult.durationMs,
      checks: roundChecks,
      status: roundStatus,
      failingCheck: {
        name: failedCheck.name,
        exitCode: failedCheck.exitCode,
        timedOut: failedCheck.timedOut,
        logPath: failedCheck.logPath,
      },
      ledgerRowId,
      durationMs,
    };
    rounds.push(record);
    deps.onRoundEnd?.(record);

    const checkMessage = interruptedSignal
      ? `check "${failedCheck.name}" interrupted by ${interruptedSignal} (exit ${failedCheck.exitCode})`
      : (failedCheck.error ??
        `check "${failedCheck.name}" exited ${failedCheck.exitCode}${failedCheck.timedOut ? " (timed out)" : ""}`);
    lastFailure = {
      kind: "check",
      round,
      check: failedCheck.name,
      exitCode: failedCheck.exitCode,
      timedOut: failedCheck.timedOut,
      logPath: failedCheck.logPath,
      message: checkMessage,
    };

    if (interruptedSignal) {
      return {
        ok: false,
        status: "blocked",
        loopId,
        host: options.host,
        model: options.model ?? null,
        worktree: options.worktree,
        branch: options.branch,
        checks: [...options.checks],
        maxRounds,
        roundsRun: round,
        rounds,
        lastFailure,
        nextStep: `rerun workit sessions loop when ready (background long checks if a tool timeout interrupted it), or ${DECIDER_NEXT_STEP}`,
        error: `loop ${loopId} interrupted in round ${round}/${maxRounds}: ${checkMessage}`,
      };
    }

    if (blockedCheck) {
      return {
        ok: false,
        status: "blocked",
        loopId,
        host: options.host,
        model: options.model ?? null,
        worktree: options.worktree,
        branch: options.branch,
        checks: [...options.checks],
        maxRounds,
        roundsRun: round,
        rounds,
        lastFailure,
        nextStep: `resolve the check blocker (${checkMessage}) and rerun workit sessions loop, or ${DECIDER_NEXT_STEP}`,
        error: `loop ${loopId} blocked in round ${round}/${maxRounds}: check "${failedCheck.name}" could not complete (${checkMessage})`,
      };
    }

    const bounded = boundFailureTail(failedCheck.output, tailLineLimit, tailByteLimit);
    previousFailure = {
      round,
      check: failedCheck.name,
      exitCode: failedCheck.exitCode,
      timedOut: failedCheck.timedOut,
      tail: bounded.text,
      truncated: bounded.truncated,
    };
  }

  const failingLabel = lastFailure?.check
    ? `last failing check "${lastFailure.check}" (exit ${lastFailure.exitCode ?? "?"}${lastFailure.timedOut ? ", timed out" : ""})`
    : "checks still failing";
  return {
    ok: false,
    status: "failed",
    loopId,
    host: options.host,
    model: options.model ?? null,
    worktree: options.worktree,
    branch: options.branch,
    checks: [...options.checks],
    maxRounds,
    roundsRun: maxRounds,
    rounds,
    lastFailure,
    nextStep: DECIDER_NEXT_STEP,
    error: `loop ${loopId} exhausted ${maxRounds}/${maxRounds} round(s): ${failingLabel}`,
  };
}
