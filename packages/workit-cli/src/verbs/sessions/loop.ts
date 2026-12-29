// `workit sessions loop` (#1138): outer driver that runs a headless host in a
// linked git worktree, executes configured checks via `workit check <name>`
// after each round, records each round in the ledger, and feeds a bounded
// failing log tail into the next round until checks pass or `--max-rounds`
// (default 3) is exhausted. Never merges or loosens workspace grants.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CHECKS_FILE, gateCheckNames, loadCheckConfig } from "@workit-dev/core/src/check-config";
import { hostSessionFromEnv } from "@workit-dev/core/src/host-session";
import {
  checkLoopWorktree,
  DEFAULT_MAX_ROUNDS,
  DEFAULT_TAIL_LINES,
  DEFAULT_TIMEOUT_MS,
  runSessionsLoop,
  type LoopCheckResult,
} from "@workit-dev/core/src/sessions/loop";
import {
  isSessionHost,
  SESSION_HOSTS,
  type SessionHost,
} from "@workit-dev/core/src/store/index-db/schema";
import { emit, fail, ok, type EnvelopeCode, type Io } from "../../output";
import { run as runCheckVerb } from "../check";

export const USAGE =
  "workit sessions loop [<brief>] [--prompt <text> | --brief <text> | --file <path>] [--check <name>…] [--host <host>] [--model <model>] [--max-rounds <n>] [--tail <lines>] [--timeout <s>]";

type ParsedLoopArgs = {
  words: string[];
  prompt: string | null;
  brief: string | null;
  file: string | null;
  checks: string[];
  host: SessionHost | null;
  model: string | null;
  maxRounds: number;
  tailLines: number;
  timeoutMs: number;
};

/** Parses `workit sessions loop` flags; scanned by test/workit-cli/help.test.ts. */
function parseLoopArgs(argv: string[], cwd: string): ParsedLoopArgs | { bad: string } {
  const parsed: ParsedLoopArgs = {
    words: [],
    prompt: null,
    brief: null,
    file: null,
    checks: [],
    host: null,
    model: null,
    maxRounds: DEFAULT_MAX_ROUNDS,
    tailLines: DEFAULT_TAIL_LINES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") continue;
    if (arg === "--") {
      parsed.words.push(...argv.slice(i + 1));
      break;
    }
    const flag = [
      "--prompt",
      "--brief",
      "--file",
      "--check",
      "--host",
      "--model",
      "--max-rounds",
      "--tail",
      "--timeout",
    ].find((name) => arg === name || arg.startsWith(`${name}=`));
    if (flag === undefined) {
      if (arg.startsWith("-")) return { bad: `unknown argument ${arg}` };
      parsed.words.push(arg);
      continue;
    }
    const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[++i];
    if (value === undefined) return { bad: `${flag} requires a value` };
    if (flag === "--prompt") {
      if (parsed.prompt !== null) return { bad: "--prompt may only be given once" };
      parsed.prompt = value;
    } else if (flag === "--brief") {
      if (parsed.brief !== null) return { bad: "--brief may only be given once" };
      parsed.brief = value;
    } else if (flag === "--file") {
      if (parsed.file !== null) return { bad: "--file may only be given once" };
      if (!value.trim()) return { bad: "--file takes a path" };
      parsed.file = path.resolve(cwd, value);
    } else if (flag === "--check") {
      const name = value.trim();
      if (!name || name.startsWith("-"))
        return { bad: `--check takes a configured check name, got ${JSON.stringify(value)}` };
      parsed.checks.push(name);
    } else if (flag === "--host") {
      if (!isSessionHost(value))
        return { bad: `--host takes one of ${SESSION_HOSTS.join(", ")}, got ${value}` };
      parsed.host = value;
    } else if (flag === "--model") {
      const model = value.trim();
      if (!model || model.startsWith("-"))
        return { bad: `--model takes a model name, got ${JSON.stringify(value)}` };
      parsed.model = model;
    } else if (flag === "--max-rounds") {
      const num = Number(value);
      if (!/^\d+$/u.test(value) || !Number.isInteger(num) || num < 1)
        return { bad: `--max-rounds takes a positive integer, got ${value}` };
      parsed.maxRounds = num;
    } else if (flag === "--tail") {
      const num = Number(value);
      if (!/^\d+$/u.test(value) || !Number.isInteger(num) || num < 1)
        return { bad: `--tail takes a positive integer, got ${value}` };
      parsed.tailLines = num;
    } else {
      const seconds = Number(value);
      if (!Number.isFinite(seconds) || seconds <= 0)
        return { bad: `--timeout takes a positive number of seconds, got ${value}` };
      parsed.timeoutMs = Math.max(1, Math.round(seconds * 1000));
    }
  }
  return parsed;
}

const defaultHostFor = (env: NodeJS.ProcessEnv): SessionHost => {
  const host = hostSessionFromEnv(env).host;
  if (host === "opencode") return "opencode";
  if (host === "codex_cli" || host === "codex_desktop") return "codex";
  if (host === "antigravity_cli" || host === "antigravity_t3") return "antigravity";
  return "claude-code";
};

function readBriefFile(cwd: string, filePath: string): { brief: string } | { bad: string } {
  const full = path.resolve(cwd, filePath);
  let text: string;
  try {
    text = fs.readFileSync(full, "utf8");
  } catch (error) {
    return { bad: `cannot read --file ${filePath}: ${(error as Error).message}` };
  }
  if (!text.trim()) return { bad: `--file ${filePath} is empty` };
  return { brief: text };
}

function resolveBrief(parsed: ParsedLoopArgs, cwd: string): { brief: string } | { bad: string } {
  const positional = parsed.words.join(" ").trim();
  const sources = [
    positional ? "positional" : null,
    parsed.prompt !== null ? "--prompt" : null,
    parsed.brief !== null ? "--brief" : null,
    parsed.file !== null ? "--file" : null,
  ].filter((item): item is string => item !== null);
  if (sources.length > 1)
    return {
      bad: `pass only one brief source (got ${sources.join(" and ")}): positional text, --prompt, --brief or --file`,
    };
  if (sources.length === 0)
    return { bad: "loop needs a brief (positional text, --prompt, --brief or --file)" };
  if (parsed.file !== null) return readBriefFile(cwd, parsed.file);
  const text = (parsed.prompt ?? parsed.brief ?? positional).trim();
  if (!text) return { bad: "brief cannot be empty" };
  return { brief: text };
}

function resolveChecks(
  worktree: string,
  requested: readonly string[],
): { checks: string[] } | { code: "invalid_input" | "not_found"; error: string; unblock?: string } {
  const config = loadCheckConfig(worktree);
  if (config.error)
    return { code: "invalid_input", error: `check config is invalid: ${config.error}` };
  const configured = config.checks.map((item) => item.name);
  const groups = Object.keys(config.groups);
  const available = [...configured, ...groups].join(", ") || "none";
  if (requested.length === 0) {
    const defaults = gateCheckNames(config, "testing");
    if (defaults.length === 0)
      return {
        code: "invalid_input",
        error: `missing --check <name>: no default "test" check is configured (configured: ${available})`,
        unblock: configured.length
          ? `pass --check ${configured[0]} (configured: ${available})`
          : `add {"checks":{"test":"<command>"}} to ${CHECKS_FILE} and rerun with --check test`,
      };
    return { checks: defaults };
  }
  const configuredSet = new Set(configured);
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const name of requested) {
    if (configuredSet.has(name)) {
      if (!seen.has(name)) {
        seen.add(name);
        resolved.push(name);
      }
      continue;
    }
    const members = config.groups[name];
    if (members) {
      for (const member of members) {
        if (!seen.has(member)) {
          seen.add(member);
          resolved.push(member);
        }
      }
      continue;
    }
    return {
      code: "not_found",
      error: `no configured check named "${name}"; configured: ${available}`,
      unblock: configured.length
        ? `pass --check ${configured.join("|")}`
        : `add {"checks":{"${name}":"<command>"}} to ${CHECKS_FILE}`,
    };
  }
  return { checks: resolved };
}

type CheckEnvelope = {
  ok?: boolean;
  code?: string;
  error?: string;
  data?: {
    exitCode?: number;
    timedOut?: boolean;
    interrupted?: string | null;
    durationMs?: number;
    ledgerRowId?: string | null;
    logPath?: string | null;
    logTail?: string[];
  };
};

async function runConfiguredCheck(
  checkName: string,
  worktree: string,
  timeoutMs: number,
  io: Io,
): Promise<LoopCheckResult> {
  let stdout = "";
  let stderr = "";
  const env: NodeJS.ProcessEnv = { ...io.env };
  delete env.WORKIT_WORKSPACE_ROOT;
  const checkIo: Io = {
    json: true,
    cwd: worktree,
    env,
    agentFrom: io.agentFrom,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  };
  const timeoutSec = timeoutMs > 0 ? Math.max(1, Math.ceil(timeoutMs / 1000)) : 0;
  const checkArgv = timeoutSec > 0 ? [checkName, "--timeout", String(timeoutSec)] : [checkName];
  const started = Date.now();
  const exitCode = await runCheckVerb(checkArgv, checkIo);
  const elapsed = Date.now() - started;

  let envelope: CheckEnvelope | null = null;
  const trimmed = stdout.trim();
  if (trimmed) {
    const lastLine = trimmed.split("\n").at(-1) ?? trimmed;
    try {
      envelope = JSON.parse(lastLine) as CheckEnvelope;
    } catch {
      envelope = null;
    }
  }
  const data = envelope?.data;
  const logPath = typeof data?.logPath === "string" ? data.logPath : null;
  let output = "";
  if (logPath) {
    try {
      output = fs.readFileSync(logPath, "utf8");
    } catch {
      output = "";
    }
  }
  if (!output && Array.isArray(data?.logTail) && data.logTail.length > 0)
    output = data.logTail.join("\n");
  if (!output) output = [stderr.trim(), envelope?.error ?? ""].filter(Boolean).join("\n");

  const code = envelope?.code ?? (exitCode === 0 ? "ok" : "failed");
  return {
    name: checkName,
    passed: exitCode === 0 && envelope?.ok === true,
    exitCode: typeof data?.exitCode === "number" ? data.exitCode : exitCode,
    timedOut: data?.timedOut === true,
    interrupted: typeof data?.interrupted === "string" ? data.interrupted : null,
    code,
    error: envelope?.error,
    durationMs: typeof data?.durationMs === "number" ? data.durationMs : elapsed,
    ledgerRowId: typeof data?.ledgerRowId === "string" ? data.ledgerRowId : null,
    logPath,
    output,
  };
}

export async function loop(argv: string[], io: Io): Promise<number> {
  const parsed = parseLoopArgs(argv, io.cwd);
  if ("bad" in parsed)
    return emit(io, fail("invalid_input", `${parsed.bad}: ${USAGE}`, { unblock: USAGE }));

  const briefResult = resolveBrief(parsed, io.cwd);
  if ("bad" in briefResult)
    return emit(io, fail("invalid_input", briefResult.bad, { unblock: USAGE }));

  const worktreeCheck = checkLoopWorktree(io.cwd);
  if (!worktreeCheck.ok)
    return emit(
      io,
      fail(worktreeCheck.code, worktreeCheck.error, { unblock: worktreeCheck.unblock }),
    );

  const checkResult = resolveChecks(worktreeCheck.worktree, parsed.checks);
  if ("error" in checkResult)
    return emit(
      io,
      fail(
        checkResult.code,
        checkResult.error,
        checkResult.unblock ? { unblock: checkResult.unblock } : {},
      ),
    );

  const host = parsed.host ?? defaultHostFor(io.env);
  const loopId = `loop-${randomBytes(4).toString("hex")}`;

  const outcome = await runSessionsLoop(
    {
      worktree: worktreeCheck.worktree,
      branch: worktreeCheck.branch,
      host,
      model: parsed.model ?? undefined,
      brief: briefResult.brief,
      checks: checkResult.checks,
      maxRounds: parsed.maxRounds,
      tailLines: parsed.tailLines,
      timeoutMs: parsed.timeoutMs,
      env: io.env,
      loopId,
    },
    {
      runCheck: (checkName) =>
        runConfiguredCheck(checkName, worktreeCheck.worktree, parsed.timeoutMs, io),
      onRoundStart: (round, maxRounds) => {
        if (!io.json)
          io.stderr(
            `workit sessions loop ${loopId}: round ${round}/${maxRounds} (${host}${parsed.model ? `/${parsed.model}` : ""})\n`,
          );
      },
      onRoundEnd: (record) => {
        if (io.json) return;
        if (record.status === "passed")
          io.stderr(
            `workit sessions loop ${loopId}: round ${record.round}/${parsed.maxRounds} passed (${record.checks.map((c) => c.name).join(", ")})\n`,
          );
        else if (record.failingCheck)
          io.stderr(
            `workit sessions loop ${loopId}: round ${record.round}/${parsed.maxRounds} failed check "${record.failingCheck.name}" (exit ${record.failingCheck.exitCode})\n`,
          );
        else
          io.stderr(
            `workit sessions loop ${loopId}: round ${record.round}/${parsed.maxRounds} stopped (${record.hostError ?? record.status})\n`,
          );
      },
    },
  );

  if (outcome.ok) {
    return emit(io, ok(outcome), (data) => [
      `loop ${data.loopId}: passed in ${data.roundsRun}/${data.maxRounds} round(s) (${data.checks.join(", ")}) on ${data.branch ?? "(detached)"}`,
      `next: ${data.nextStep}`,
    ]);
  }

  const code: EnvelopeCode =
    outcome.status === "blocked"
      ? "blocked"
      : outcome.status === "unavailable"
        ? "unavailable"
        : "failed";
  const logNote = outcome.lastFailure?.logPath ? ` (log: ${outcome.lastFailure.logPath})` : "";
  return emit(
    io,
    fail(code, `${outcome.error ?? "sessions loop failed"}${logNote}`, {
      data: outcome,
      unblock: outcome.nextStep,
    }),
  );
}
