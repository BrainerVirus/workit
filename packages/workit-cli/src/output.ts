// Shared CLI conventions (design §2.0): one output envelope, one exit-code
// table, `--json` for machines and plain lines for humans. Every verb under
// verbs/ reports through `emit` so agents can rely on the same shape and the
// same exit codes everywhere. Kept dependency-free: the router loads it on the
// cold path.

import type { AgentFrom } from "@workit-dev/core/src/agent-stamp";
import { createStyle, type TerminalStream } from "./style";

export type EnvelopeCode =
  | "ok"
  | "failed"
  | "blocked"
  | "busy"
  | "invalid_input"
  | "unavailable"
  | "not_found"
  | "pending"
  | "not_implemented";

export type Envelope<T = Record<string, unknown>> = {
  ok: boolean;
  code: EnvelopeCode;
  data: T;
  error?: string;
  /** The exact command or user action that clears a `blocked`/`unavailable`. */
  unblock?: string;
  /** Things that went through but deserve attention (also printed on stderr). */
  warnings?: string[];
};

/** 0 ok · 1 failed · 2 usage · 3 blocked · 4 busy/pending · 5 unavailable. */
const EXIT = {
  ok: 0,
  failed: 1,
  usage: 2,
  blocked: 3,
  busy: 4,
  unavailable: 5,
} as const;

const EXIT_BY_CODE: Record<EnvelopeCode, number> = {
  ok: EXIT.ok,
  failed: EXIT.failed,
  not_found: EXIT.failed,
  invalid_input: EXIT.usage,
  // A planned verb is a usage error today, not a failure of the user's code.
  not_implemented: EXIT.usage,
  blocked: EXIT.blocked,
  busy: EXIT.busy,
  pending: EXIT.busy,
  unavailable: EXIT.unavailable,
};

const exitCodeFor = (code: EnvelopeCode): number => EXIT_BY_CODE[code];

/** What a verb gets besides its argv: resolved global flags and the streams. */
export type Io = {
  /** `--json` was passed anywhere on the command line. */
  json: boolean;
  /** `--cwd <dir>` resolved to an absolute path (default: process.cwd()). */
  cwd: string;
  env: NodeJS.ProcessEnv;
  /**
   * Where `env`'s WORKIT_AGENT_ID came from (#972): a claimed hook stamp, the
   * caller's environment (no host), or nowhere. Unset: a verb run without main.
   */
  agentFrom?: AgentFrom;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /**
   * The real streams behind stdout/stderr, when they are the process's own:
   * human output colors only for a terminal. Absent (a capture, a test) = plain.
   */
  terminals?: {
    stdout?: TerminalStream;
    stderr?: TerminalStream & { write?: (text: string) => unknown };
  };
};

export type Verb = { run: (argv: string[], io: Io) => Promise<number> };

export const ok = <T>(data: T): Envelope<T> => ({ ok: true, code: "ok", data });

export const fail = <T = Record<string, unknown>>(
  code: Exclude<EnvelopeCode, "ok">,
  error: string,
  extra: { data?: T; unblock?: string } = {},
): Envelope<T> => ({
  ok: false,
  code,
  data: (extra.data ?? {}) as T,
  error,
  ...(extra.unblock ? { unblock: extra.unblock } : {}),
});

let lastEnvelope: Envelope<unknown> | null = null;

/** The envelope this process emitted last, for the CLI's end-of-run event write (main.ts). */
export const lastEmitted = (): Envelope<unknown> | null => lastEnvelope;

/**
 * Print an envelope and return its exit code. `--json` prints the envelope as
 * one JSON document on stdout. Human mode prints `human(data)` on success and
 * `error` plus the unblock hint on stderr otherwise.
 */
export function emit<T>(
  io: Io,
  envelope: Envelope<T>,
  human?: (data: T) => string | readonly string[],
): number {
  lastEnvelope = envelope;
  if (io.json) {
    io.stdout(`${JSON.stringify(envelope)}\n`);
  } else if (envelope.ok) {
    const text = human?.(envelope.data);
    const lines = typeof text === "string" ? [text] : (text ?? []);
    for (const value of lines) io.stdout(`${value}\n`);
  } else {
    io.stderr(`workit: ${envelope.error ?? envelope.code}\n`);
    if (envelope.unblock) io.stderr(`  unblock: ${envelope.unblock}\n`);
  }
  return exitCodeFor(envelope.code);
}

const EXIT_NAMES: Record<number, EnvelopeCode> = {
  1: "failed",
  2: "invalid_input",
  3: "blocked",
  4: "busy",
  5: "unavailable",
};

/**
 * Run a verb so that a non-zero exit always prints a line naming it (#533).
 * With an `outcome` (a delivery verb: "PR not merged"), every non-zero exit,
 * refused before the verb ran or inside it, ends with
 * `workit: error: <outcome> (<reason>, exit N)`: agents filter output with
 * `grep -E '^merged|error'`, and a refusal such as `workit: not_ready: …`
 * slipped through and read as a silent no-op. Without one, a verb that fails
 * without writing anything still leaves `workit: error: <command> failed (exit N)`.
 */
export async function withFailureLine(
  io: Io,
  command: string,
  run: (io: Io) => Promise<number>,
  outcome?: string | (() => string | undefined),
): Promise<number> {
  let wrote = false;
  let reason: string | null = null;
  const code = await run({
    ...io,
    stdout: (text) => {
      wrote ||= text.length > 0;
      io.stdout(text);
    },
    stderr: (text) => {
      wrote ||= text.length > 0;
      reason ??= /^workit: ([a-z][a-z_]*):/u.exec(text)?.[1] ?? null;
      io.stderr(text);
    },
  });
  if (code === 0) return code;
  const red = createStyle({ stream: io.terminals?.stderr, env: io.env, json: io.json }).fail;
  const undone = typeof outcome === "function" ? outcome() : outcome;
  if (undone)
    io.stderr(
      `${red(`workit: error: ${undone} (${reason ?? EXIT_NAMES[code] ?? "failed"}, exit ${code})`)}\n`,
    );
  else if (!wrote) io.stderr(`${red(`workit: error: ${command} failed (exit ${code})`)}\n`);
  return code;
}

type Flushable = {
  write: (chunk: string, done: (error?: Error | null) => void) => boolean;
};

/** Writes a tracked stream has queued whose callback has not run yet, and who waits for none. */
const queued = new WeakMap<object, { count: number; idle: Array<() => void> }>();

type Trackable = {
  write: (...args: never[]) => boolean;
  on: (event: "error" | "close", listener: () => void) => unknown;
};

/**
 * Count each write on `streams` until its callback runs, for flushStreams.
 * Bun calls an empty write's callback at once and reports `writableLength` 0
 * while a pipe still holds the rest of a large write, so `write("", cb)`
 * alone let `process.exit` cut piped output at 64 KiB. An error or close
 * ends the wait: a reader that is gone takes nothing more.
 */
export function trackWrites(
  streams: readonly Trackable[] = [process.stdout, process.stderr],
): void {
  for (const stream of streams) {
    if (queued.has(stream)) continue;
    const state = { count: 0, idle: [] as Array<() => void> };
    queued.set(stream, state);
    const settle = () => {
      if (state.count > 0) return;
      for (const waiter of state.idle.splice(0)) waiter();
    };
    const release = () => {
      state.count = 0;
      settle();
    };
    stream.on("error", release);
    stream.on("close", release);
    const write = stream.write.bind(stream) as (...args: unknown[]) => boolean;
    stream.write = (...args: unknown[]) => {
      const last = args.length - 1;
      const callback =
        typeof args[last] === "function" ? (args[last] as (e?: unknown) => void) : null;
      state.count++;
      const done = (error?: unknown) => {
        state.count = Math.max(0, state.count - 1);
        settle();
        callback?.(error);
      };
      return write(...(callback ? args.slice(0, last) : args), done);
    };
  }
}

/**
 * Resolve once everything queued on `streams` is handed to the OS, so a
 * `process.exit` after it loses no output when stdout or stderr is a pipe.
 * A tracked stream (trackWrites) waits for its queued writes' callbacks; any
 * other for an empty write's. A stream that never drains (its reader gone)
 * is given up after `timeoutMs`.
 */
export const flushStreams = async (
  streams: readonly Flushable[] = [process.stdout, process.stderr],
  timeoutMs = 2_000,
): Promise<void> => {
  await Promise.all(
    streams.map(
      (stream) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, timeoutMs);
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          const state = queued.get(stream);
          if (state) {
            if (state.count === 0) done();
            else state.idle.push(done);
            return;
          }
          try {
            stream.write("", done);
          } catch {
            done();
          }
        }),
    ),
  );
};

type ErrorSource = {
  on: (event: "error", listener: (error: NodeJS.ErrnoException) => void) => unknown;
};

/**
 * A reader gone: EPIPE on a pipe; ECONNRESET when the stream is a socket (a
 * Node or Bun parent's stdio pipe is a UNIX socket pair on Linux, and a
 * reader that closes it mid-write resets it).
 */
const BROKEN_PIPE = new Set(["EPIPE", "ECONNRESET", "ERR_STREAM_DESTROYED"]);

/**
 * A reader that goes away (`workit … | head -1`) ends the output, not the
 * verb: an EPIPE (or a socket's ECONNRESET) on stdout or stderr is dropped instead of crashing the
 * process or logging an uncaught failure, later writes go nowhere, and the
 * verb still finishes with its own exit code. Any other stream error throws
 * as it did without a listener.
 */
export function ignoreBrokenPipes(
  streams: readonly ErrorSource[] = [process.stdout, process.stderr],
): void {
  for (const stream of streams)
    stream.on("error", (error) => {
      if (!BROKEN_PIPE.has(error.code ?? "")) throw error;
    });
}
