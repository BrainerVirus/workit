// Bounded gh/glab invocation (design §0 #8: `gh api` / `glab api` only, never
// porcelain whose flags vary by CLI version). Every call has a timeout, runs
// with prompts and update checks disabled, and targets the API host derived
// from the push remote (GH_HOST / GITLAB_HOST). Failures map to the envelope
// codes; stderr is redacted before it reaches a message.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ForgeKind } from "../git/rev";
import { writeRefusal, type SecretRefusal } from "./outgoing";
import { redactText } from "./redact";
import { failure, type ForgeResult } from "./types";
import { noteChange } from "../git/run";

export type CliBin = "gh" | "glab";

export type CliRun = {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The binary is not on PATH. */
  missing: boolean;
  /** The timeout actually applied (a deadline may have shortened it). */
  timeoutMs?: number;
  /** What is left of the verb's time limit after this call; absent when it has none. */
  remainingMs?: number;
  /** The status line and headers of an `api` answer, read before its body. */
  http?: HttpHead;
  /** Workit did not send it: the text holds a secret. */
  refusal?: SecretRefusal;
  /** How often the request was sent, when it was retried. */
  attempts?: number;
};

/** An answer's HTTP status and its headers, by lower-case name. */
export type HttpHead = { status: number; headers: Readonly<Record<string, string>> };

/** Runs one gh/glab command. Injected in tests to replay recorded API fixtures. */
export type ForgeRunner = (
  bin: CliBin,
  args: readonly string[],
  options: {
    timeoutMs: number;
    /** Credential for this call (GH_TOKEN / GITLAB_TOKEN); never logged. */
    token?: string;
    /** Written to stdin (a JSON body for `api --input -`); argv has a size limit. */
    input?: string;
  },
) => CliRun;

/** Default per-call bounds (ms). */
export const FORGE_TIMEOUTS = { api: 20_000, log: 30_000 } as const;

const MAX_BUFFER = 64 * 1024 * 1024;

/** Locate `bin` on `env.PATH` without running a shell. */
export function findExecutable(bin: string, env: NodeJS.ProcessEnv): string | null {
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  // Only real executables: spawning a .cmd/.bat shim would need a shell.
  const exts = process.platform === "win32" ? [".exe"] : [""];
  for (const dir of dirs)
    for (const ext of exts) {
      const candidate = path.join(dir, `${bin}${ext}`);
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) return candidate;
      } catch {
        // not here
      }
    }
  return null;
}

/**
 * Splits what `gh api --include` and `glab api --include` print: the status
 * line and headers, then the body. An answer without that head is all body.
 */
export function splitHttpHead(stdout: string): { http?: HttpHead; body: string } {
  const status = /^HTTP\/\d(?:\.\d)? (\d{3})\b/u.exec(stdout);
  const end = status ? /\r?\n\r?\n/u.exec(stdout) : null;
  if (!status || !end) return { body: stdout };
  const headers: Record<string, string> = {};
  for (const line of stdout.slice(0, end.index).split(/\r?\n/u).slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0)
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return {
    http: { status: Number(status[1]), headers },
    body: stdout.slice(end.index + end[0].length),
  };
}

/** The real gh/glab, bound to one API host (and optional folder-routed `cwd`). */
export function systemRunner(
  kind: ForgeKind,
  apiHost: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): ForgeRunner {
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    PATH: env.PATH ?? process.env.PATH ?? "",
    ...(kind === "github" ? { GH_HOST: apiHost } : { GITLAB_HOST: apiHost }),
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GLAB_CHECK_UPDATE: "false",
    NO_PROMPT: "1",
    NO_COLOR: "1",
    GH_PAGER: "",
    GLAB_PAGER: "",
    PAGER: "",
  };
  const runCwd = cwd && fs.existsSync(cwd) ? cwd : undefined;
  return (bin, args, options) => {
    const exe = findExecutable(bin, env);
    if (!exe) return { status: null, stdout: "", stderr: "", timedOut: false, missing: true };
    const token = options.token
      ? kind === "github"
        ? { GH_TOKEN: options.token, GH_ENTERPRISE_TOKEN: options.token }
        : { GITLAB_TOKEN: options.token }
      : {};
    // gh and glab parse an error body before they name its status, so an empty
    // 500 reads as a JSON error; --include prints the status first (#1167).
    const api = args[0] === "api";
    const result = spawnSync(exe, api ? [...args, "--include"] : [...args], {
      ...(runCwd ? { cwd: runCwd } : {}),
      encoding: "utf8",
      env: { ...childEnv, ...token },
      maxBuffer: MAX_BUFFER,
      timeout: options.timeoutMs,
      killSignal: "SIGKILL",
      windowsHide: true,
      ...(options.input === undefined
        ? { stdio: ["ignore", "pipe", "pipe"] as const }
        : { input: options.input, stdio: ["pipe", "pipe", "pipe"] as const }),
    });
    const error: NodeJS.ErrnoException | undefined = result.error;
    const { http, body } = api
      ? splitHttpHead(result.stdout ?? "")
      : { body: result.stdout ?? "", http: undefined };
    return {
      status: result.status,
      stdout: body,
      ...(http ? { http } : {}),
      stderr: result.stderr ?? "",
      timedOut: error?.code === "ETIMEDOUT",
      missing: error?.code === "ENOENT",
    };
  };
}

export const installHint = (bin: CliBin): string =>
  bin === "gh"
    ? "install the GitHub CLI (https://cli.github.com) and run: gh auth login"
    : "install glab (https://gitlab.com/gitlab-org/cli) and run: glab auth login";

export const loginHint = (bin: CliBin, apiHost: string): string =>
  `${bin} auth login --hostname ${apiHost}`;

/** Transport trouble (DNS, TCP, TLS, a 5xx from the forge): retryable, exit 5. */
const NETWORK =
  /error connecting|could not resolve|no such host|connection (refused|reset|timed out)|network is unreachable|i\/o timeout|tls handshake|\bEOF\b|broken pipe|server closed|goaway|stream error|closed network connection|forcibly closed|\bHTTP 5\d\d\b|bad gateway|service unavailable|gateway time-?out/iu;

export const isNetworkError = (text: string): boolean => NETWORK.test(text);

/** A 5xx in the CLI's own words, or its parse error on an empty error body. */
const SERVER_ERROR_TEXT =
  /\bHTTP 5\d\d\b|bad gateway|service unavailable|gateway time-?out|unexpected end of JSON input/iu;

/** The forge answered with a 5xx: brief as a rule, and a write may still have been applied. */
export const isServerError = (run: CliRun): boolean =>
  run.status !== 0 &&
  !run.missing &&
  !run.timedOut &&
  (run.http ? run.http.status >= 500 : SERVER_ERROR_TEXT.test(run.stderr));

/** The answer's status and request id for an error message: `HTTP 500, request id AB:12`. */
function answerLabel(run: CliRun): string {
  const status = run.http?.status ?? /\bHTTP (\d{3})\b/iu.exec(run.stderr)?.[1];
  const id = run.http?.headers["x-github-request-id"] ?? run.http?.headers["x-request-id"];
  return [
    status === undefined ? "a server error with no readable body" : `HTTP ${status}`,
    ...(id && /^[\w:.-]{1,100}$/u.test(id) ? [`request id ${id}`] : []),
    ...(run.attempts && run.attempts > 1 ? [`${run.attempts} attempts`] : []),
  ].join(", ");
}

/**
 * The forge's own reason for a refusal: `gh api`/`glab api` print the error
 * body on stdout (`message`, `errors[].message`), stderr only says "HTTP 422".
 */
export function forgeReason(run: Pick<CliRun, "stdout" | "stderr">): string {
  const parts: string[] = [];
  try {
    const body = JSON.parse(run.stdout) as {
      message?: unknown;
      error?: unknown;
      errors?: unknown;
    };
    const add = (value: unknown): void => {
      if (typeof value === "string" && value.trim()) parts.push(value.trim());
      else if (Array.isArray(value)) value.forEach(add);
      else if (value && typeof value === "object") {
        const record = value as Record<string, unknown>;
        if (typeof record.message === "string") add(record.message);
        else if (!("code" in record)) Object.values(record).forEach(add);
      }
    };
    add(body.message);
    add(body.error);
    add(body.errors);
  } catch {
    // not a JSON body
  }
  const stderr = (run.stderr.split(/\r?\n/u).find((value) => value.trim()) ?? "").trim();
  const unique = [...new Set(parts)];
  const text = unique.length
    ? `${unique.join("; ")}${stderr ? ` (${stderr.replace(/^gh: |^glab: /u, "")})` : ""}`
    : stderr || (run.stdout.split(/\r?\n/u).find((value) => value.trim()) ?? "");
  return redactText(text).slice(0, 300);
}

/** A forge rate limit: HTTP 429, or a 403 that says so (GitHub primary and secondary limits). */
const RATE_LIMIT_TEXT = /rate limit|too many requests|retry-after|abuse detection/iu;

export const isRateLimited = (
  run: Pick<CliRun, "status" | "stderr" | "stdout" | "http">,
): boolean => {
  if (run.status === 0) return false;
  const text = `${run.stderr}\n${run.stdout}`;
  return (
    isTooManyRequests(run) ||
    (run.http?.status === 403 &&
      (run.http.headers["retry-after"] !== undefined ||
        run.http.headers["x-ratelimit-remaining"] === "0")) ||
    (/HTTP 403|403 Forbidden|RATE_LIMITED/iu.test(text) && RATE_LIMIT_TEXT.test(text))
  );
};

/**
 * How long the forge asked to wait (ms): `Retry-After` seconds, else the
 * `X-RateLimit-Reset` epoch; null when the response names neither.
 */
export function rateLimitWaitMs(
  run: Pick<CliRun, "stderr" | "stdout" | "http">,
  now: number = Date.now(),
): number | null {
  const headers = run.http?.headers ?? {};
  if (/^\d+$/u.test(headers["retry-after"] ?? "")) return Number(headers["retry-after"]) * 1000;
  // Every GitHub answer names a reset; it is the wait only once the quota is spent.
  if (headers["x-ratelimit-remaining"] === "0" && /^\d+$/u.test(headers["x-ratelimit-reset"] ?? ""))
    return Math.max(0, Number(headers["x-ratelimit-reset"]) * 1000 - now);
  const text = `${run.stderr}\n${run.stdout}`;
  const after = /retry-after"?\s*[:=]\s*"?(\d+)/iu.exec(text);
  if (after) return Number(after[1]) * 1000;
  const reset = /x-ratelimit-reset"?\s*[:=]\s*"?(\d+)/iu.exec(text);
  if (reset) return Math.max(0, Number(reset[1]) * 1000 - now);
  return null;
}

/** The bounded backoff on a rate limit (#284 N4) or a 5xx (#1167); tests replace `sleep`. */
export const rateLimitDeps = {
  /** Wait used when the forge names no Retry-After / reset. */
  defaultWaitMs: 2_000,
  /** A longer requested wait is not slept: the call fails as rate_limited at once. */
  maxWaitMs: 10_000,
  /** The wait before each retry of a read the forge answered with a 5xx. */
  serverErrorWaitsMs: [500, 1_500],
  sleep: (ms: number): void => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  },
  now: (): number => Date.now(),
};

/** HTTP 429: the forge refused the request before acting on it. */
const isTooManyRequests = (run: Pick<CliRun, "stderr" | "stdout" | "http">): boolean =>
  run.http?.status === 429 ||
  /HTTP 429|429 Too Many Requests/iu.test(`${run.stderr}\n${run.stdout}`);

/** `-X POST` and the like: a call that changes something, whoever sends it. */
const namesMutation = (args: readonly string[]): boolean => {
  const at = args.indexOf("-X");
  return at >= 0 && args[at + 1] !== "GET";
};

/**
 * Run one gh/glab call; on a rate limit, wait once (Retry-After, capped) and
 * run it again; on a 5xx, run a read again after each of `serverErrorWaitsMs`.
 * A write retries only on HTTP 429, which the forge refuses before acting; a
 * 403 secondary limit or a 5xx may already have applied it, so a write is not
 * repeated there (no double comment or double merge). No wait outlasts the
 * verb's time limit.
 */
export function runLimited(
  runner: ForgeRunner,
  bin: CliBin,
  args: readonly string[],
  options: Parameters<ForgeRunner>[2],
  write = false,
): CliRun {
  const mutates = write || namesMutation(args);
  const refusal = mutates ? writeRefusal(args, options.input) : null;
  if (refusal)
    return { status: 1, stdout: "", stderr: "", timedOut: false, missing: false, refusal };
  const serverWaits = [...rateLimitDeps.serverErrorWaitsMs];
  let limitWaits = 1;
  const nextWait = (run: CliRun): number | null => {
    if (run.missing || run.timedOut) return null;
    if (isRateLimited(run)) {
      if (limitWaits === 0 || (mutates && !isTooManyRequests(run))) return null;
      limitWaits -= 1;
      const wait = rateLimitWaitMs(run, rateLimitDeps.now()) ?? rateLimitDeps.defaultWaitMs;
      return wait > rateLimitDeps.maxWaitMs ? null : wait;
    }
    return isServerError(run) && !mutates ? (serverWaits.shift() ?? null) : null;
  };
  let run = runner(bin, args, options);
  for (let attempts = 2; ; attempts += 1) {
    const wait = nextWait(run);
    if (wait === null || (run.remainingMs !== undefined && wait >= run.remainingMs)) {
      if (mutates && run.status === 0) noteChange(`${bin} ${args[0] ?? ""}`.trim());
      return run;
    }
    rateLimitDeps.sleep(wait);
    const next = runner(bin, args, options);
    // Out of time before it was sent: the forge's own answer says more.
    if (next.timedOut && next.timeoutMs === 0) return run;
    run = { ...next, attempts };
  }
}

const rateLimitFailure = <T>(
  bin: CliBin,
  apiHost: string,
  run: CliRun,
  what: string,
): ForgeResult<T> => {
  const wait = rateLimitWaitMs(run, rateLimitDeps.now());
  const seconds = wait === null ? null : Math.ceil(wait / 1000);
  return failure(
    "unavailable",
    `rate_limited: ${bin} api ${what} hit the ${apiHost} rate limit (${[forgeReason(run), ...(run.http ? [answerLabel(run)] : [])].filter(Boolean).join("; ") || "HTTP 429"})`,
    `${seconds === null ? "wait a minute" : `wait ${seconds}s`} for the rate limit to reset, then retry${bin === "gh" ? " (gh api rate_limit shows the reset)" : ""}`,
  );
};

/** Map a failed CLI run to an envelope error. */
export function cliFailure<T>(
  bin: CliBin,
  apiHost: string,
  run: CliRun,
  what: string,
  timeoutMs: number,
): ForgeResult<T> {
  if (run.refusal) return failure("blocked", run.refusal.error, run.refusal.unblock);
  if (run.missing) return failure("unavailable", `${bin} is not installed`, installHint(bin));
  if (run.timedOut)
    return failure(
      "unavailable",
      run.timeoutMs === 0
        ? `${bin} api ${what} not attempted: the command's time budget ran out`
        : `${bin} api ${what} timed out after ${run.timeoutMs ?? timeoutMs} ms`,
      `check the network to ${apiHost}, then retry`,
    );
  if (isRateLimited(run)) return rateLimitFailure(bin, apiHost, run, what);
  if (isServerError(run))
    return failure(
      "unavailable",
      `${bin} api ${what} failed: ${apiHost} answered with ${answerLabel(run)}`,
      `a server error on ${apiHost}, usually brief: wait a minute, then run it again`,
    );
  const stderr = redactText(run.stderr).trim();
  if (
    /auth login|not logged in|no token|authentication required|bad credentials|\b401\b|unauthorized/iu.test(
      stderr,
    )
  )
    return failure(
      "unavailable",
      `${bin} is not authenticated for ${apiHost}`,
      loginHint(bin, apiHost),
    );
  if (run.http?.status === 404 || /\b404\b|not found/iu.test(stderr))
    return failure("not_found", `${what} was not found`);
  const first = stderr.split(/\r?\n/u).find((value) => value.trim()) ?? `exit ${run.status}`;
  if (isNetworkError(stderr))
    return failure(
      "unavailable",
      `${bin} api ${what} failed (network): ${first.slice(0, 200)}`,
      `check the network to ${apiHost}, then retry`,
    );
  return failure(
    "failed",
    `${bin} api ${what} failed: ${first.slice(0, 200)}${run.http && !stderr.includes(String(run.http.status)) ? ` (${answerLabel(run)})` : ""}`,
  );
}

/** Run and parse a JSON response. */
export function apiJson<T>(
  runner: ForgeRunner,
  bin: CliBin,
  apiHost: string,
  args: readonly string[],
  what: string,
  timeoutMs: number = FORGE_TIMEOUTS.api,
  options: { graphql?: boolean; write?: boolean } = {},
): ForgeResult<T> {
  const run = runLimited(runner, bin, args, { timeoutMs }, options.write === true);
  if (run.status !== 0) {
    // `gh api graphql` exits 1 on GraphQL errors but still prints the
    // response; the caller reads its `errors` array.
    if (options.graphql && !run.missing && !run.timedOut)
      try {
        const body = JSON.parse(run.stdout) as { errors?: unknown };
        if (Array.isArray(body.errors) && !isRateLimited(run)) return { ok: true, data: body as T };
      } catch {
        // fall through
      }
    return cliFailure(bin, apiHost, run, what, timeoutMs);
  }
  try {
    return { ok: true, data: JSON.parse(run.stdout) as T };
  } catch {
    return failure("failed", `${bin} api ${what} returned invalid JSON`);
  }
}

/** Run and return raw text (job logs). */
export function apiText(
  runner: ForgeRunner,
  bin: CliBin,
  apiHost: string,
  args: readonly string[],
  what: string,
  timeoutMs: number = FORGE_TIMEOUTS.log,
): ForgeResult<string> {
  const run = runLimited(runner, bin, args, { timeoutMs });
  if (run.status !== 0) return cliFailure(bin, apiHost, run, what, timeoutMs);
  return { ok: true, data: run.stdout };
}

/**
 * A forge write (create, merge, retarget). Like apiJson, plus: an HTTP 409 or
 * a head-moved/SHA-mismatch message is `blocked` (`head_moved`), and 405/406/
 * 422 refusals are `blocked` with the forge's own reason, so a refused
 * mutation never reads as a transient failure.
 */
export function apiWrite<T>(
  runner: ForgeRunner,
  bin: CliBin,
  apiHost: string,
  args: readonly string[],
  what: string,
  timeoutMs: number = FORGE_TIMEOUTS.api,
  /** A request body sent on stdin (pair it with `--input -`). */
  input?: string,
): ForgeResult<T> {
  const run = runLimited(
    runner,
    bin,
    args,
    input === undefined ? { timeoutMs } : { timeoutMs, input },
    true,
  );
  if (run.status !== 0) {
    const text = redactText(`${run.stderr}\n${run.stdout}`).trim();
    const reason = forgeReason(run);
    if (
      !run.missing &&
      !run.timedOut &&
      !isServerError(run) &&
      /\b409\b|head branch was modified|sha does not match|sha.*mismatch/iu.test(text)
    )
      return failure(
        "blocked",
        `head_moved: ${what} refused because the head changed (${reason})`,
        "workit pr status  # re-check the new head, then verify it again",
      );
    if (!run.missing && !run.timedOut && !isServerError(run) && /\b(405|406|422)\b/u.test(text))
      return failure("blocked", `${what} refused by the forge: ${reason}`);
    const failed = cliFailure<T>(bin, apiHost, run, what, timeoutMs);
    // A timeout, a dropped connection or a 5xx may come after the forge
    // applied the write: look before writing again.
    if (
      !failed.ok &&
      // A 2xx whose body never came whole was applied, whatever the CLI says.
      (failed.code === "unavailable" || (run.http && run.http.status < 300)) &&
      !run.missing &&
      !isRateLimited(run) &&
      !/ is not authenticated for /u.test(failed.error)
    )
      return failure(
        "unavailable",
        failed.error,
        "workit pr status  # the write may have gone through; check it first, then retry",
        // A call the time limit kept from starting was never sent.
        run.timeoutMs === 0
          ? undefined
          : { resend: isServerError(run), remainingMs: run.remainingMs ?? null },
      );
    return failed;
  }
  if (!run.stdout.trim()) return { ok: true, data: {} as T };
  try {
    return { ok: true, data: JSON.parse(run.stdout) as T };
  } catch {
    return failure("failed", `${bin} api ${what} returned invalid JSON`, undefined, {
      resend: false,
      remainingMs: run.remainingMs ?? null,
    });
  }
}
