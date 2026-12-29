// `workit test-affected` (#1136): run only the tests affected by changed
// modules using the repository's own test runner (Vitest, Jest, or Bun),
// falling back to the full test suite and stating why whenever a change cannot
// be mapped. Fits directly into `.workit/checks.json` as
// `"test-affected": ["workit", "test-affected"]`.
import path from "node:path";
import { runCheckCommand, tailLines, TAIL_LINES } from "@workit-dev/core/src/checks";
import {
  AFFECTED_RUNNERS,
  planTestAffected,
  type AffectedPlan,
  type RunnerChoice,
} from "@workit-dev/core/src/test-affected";
import { emit, fail, ok, type Io } from "../output";

const USAGE =
  "workit test-affected [--base <ref>] [--runner auto|vitest|jest|bun] [--dry-run] [-- <runner args…>]";

const ACTIVE_ENV = "WORKIT_TEST_AFFECTED_ACTIVE";

type Options = {
  base: string | null;
  runner: RunnerChoice;
  dryRun: boolean;
  extraArgs: string[];
};

const VALID_RUNNERS = new Set<string>(["auto", ...AFFECTED_RUNNERS]);

function parse(argv: readonly string[]): Options | string {
  const options: Options = {
    base: null,
    runner: "auto",
    dryRun: false,
    extraArgs: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === "--") {
      options.extraArgs.push(...argv.slice(index + 1));
      break;
    }
    const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);
    if (flag === "--json") continue;
    if (flag === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (flag === "--base") {
      const value = inline ?? argv[++index];
      if (!value || (inline === undefined && value.startsWith("--")))
        return "--base requires a branch or ref";
      options.base = value;
      continue;
    }
    if (flag === "--runner") {
      const value = inline ?? argv[++index];
      if (!value || !VALID_RUNNERS.has(value)) {
        return `--runner must be one of: auto, ${AFFECTED_RUNNERS.join(", ")}`;
      }
      options.runner = value as RunnerChoice;
      continue;
    }
    if (raw.startsWith("-")) return `unknown option ${raw}`;
    return `unexpected argument ${raw}`;
  }
  return options;
}

function summaryLine(plan: AffectedPlan, dryRun: boolean): string {
  const tag = plan.runner ? `test-affected (${plan.runner})` : "test-affected";
  const prefix = dryRun ? `${tag} [dry-run]` : tag;
  if (plan.mode === "none") {
    return `${prefix}: 0 affected tests — ${plan.reason}`;
  }
  if (plan.mode === "full") {
    return `${prefix}: running full test suite — ${plan.reason} (${plan.argv?.join(" ") ?? ""})`;
  }
  return `${prefix}: ${plan.reason} (${plan.argv?.join(" ") ?? ""})`;
}

function runnerEnv(baseEnv: NodeJS.ProcessEnv, binDirs: readonly string[]): NodeJS.ProcessEnv {
  const existingPath =
    baseEnv.PATH ??
    Object.entries(baseEnv).find(([key]) => key.toUpperCase() === "PATH")?.[1] ??
    "";
  const mergedPath = [...binDirs, existingPath].filter(Boolean).join(path.delimiter);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.toUpperCase() !== "PATH") env[key] = value;
  }
  env.CI = env.CI ?? "true";
  env[ACTIVE_ENV] = "1";
  env.PATH = mergedPath;
  return env;
}

export async function run(argv: string[], io: Io): Promise<number> {
  const options = parse(argv);
  if (typeof options === "string") {
    return emit(io, fail("invalid_input", `${options}\nusage: ${USAGE}`));
  }

  if (io.env[ACTIVE_ENV] === "1") {
    return emit(
      io,
      fail(
        "failed",
        "recursive `workit test-affected` invocation detected (WORKIT_TEST_AFFECTED_ACTIVE=1); configure `checks.test` or `scripts.test` to run the underlying test runner directly",
        {
          unblock:
            'set "test" in .workit/checks.json (or package.json scripts.test) to the underlying runner command (e.g. "vitest run", "jest", or "bun test")',
        },
      ),
    );
  }

  const planned = planTestAffected(io.cwd, {
    base: options.base,
    runner: options.runner,
    extraArgs: options.extraArgs,
  });
  if (!planned.ok) {
    return emit(
      io,
      fail(planned.code, planned.error, planned.unblock ? { unblock: planned.unblock } : undefined),
    );
  }

  const { plan } = planned;
  if (options.dryRun || plan.mode === "none") {
    const data = { ...plan, dryRun: options.dryRun, ran: false, exitCode: 0 };
    return emit(io, ok(data), () => [summaryLine(plan, options.dryRun)]);
  }

  if (!plan.argv || plan.argv.length === 0) {
    return emit(
      io,
      fail("unavailable", "no test command could be resolved", {
        data: plan,
        unblock: 'configure a "test" check in .workit/checks.json or pass --runner vitest|jest|bun',
      }),
    );
  }

  if (!io.json) io.stdout(`${summaryLine(plan, false)}\n`);

  const result = await runCheckCommand(plan.argv, {
    name: "test-affected",
    cwd: plan.root,
    env: runnerEnv(io.env, plan.binDirs),
    ...(io.json ? {} : { onStdout: io.stdout, onStderr: io.stderr }),
  });

  const data = {
    ...plan,
    dryRun: false,
    ran: !result.spawnError,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    ...(result.spawnError ? { spawnError: result.spawnError } : {}),
    ...(io.json ? { logTail: tailLines(result.log, TAIL_LINES) } : {}),
  };

  if (result.spawnError) {
    return emit(
      io,
      fail("unavailable", `cannot start ${plan.argv[0]}: ${result.spawnError}`, {
        data,
        unblock: `install ${plan.argv[0]} in this repository or configure a "test" check in .workit/checks.json`,
      }),
    );
  }

  if (io.json) {
    if (result.exitCode === 0) return emit(io, ok(data));
    return emit(io, fail("failed", `test-affected failed (exit ${result.exitCode})`, { data }));
  }

  return result.exitCode;
}
