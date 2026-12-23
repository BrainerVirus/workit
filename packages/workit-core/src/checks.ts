// Check runs for `workit check` (design §2.1 S9, §2.2; D5, D14): no shell
// (unless the caller passes one string with --shell), the child's output
// streams through while a bounded, redacted copy is kept for the log blob
// (the clone's store.db and `<store>/blobs/logs/<sha256>.log`) and the tail.
// Named-check config lives in check-config.ts.
//
// Plain TS over node built-ins: no zod, no task store. It reaches SQLite
// (core/blob-store.ts), so no hook imports it; ledger.ts takes captures from
// core/blob-file.ts.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { storeFileBlob } from "./core/blob-file";
import { putStoreBlob } from "./core/blob-store";
import { redactText } from "./forge/redact";

// ---------------------------------------------------------------------------
// bounded, redacted capture

/** Bytes of combined output kept for the log blob (the newest bytes win). */
export const MAX_LOG_BYTES = 2 * 1024 * 1024;
export const TAIL_LINES = 80;
const MAX_LINE_CHARS = 400;

/**
 * Mask secrets and strip terminal escapes from captured output with the forge
 * redaction (tokens, key=value and quoted secrets, URL credentials, private
 * keys, signed URLs, credential-looking base64). The logger's redaction is not
 * used: it rewrites Windows backslashes and home paths, which would alter the
 * observed output.
 */
export const redactLog = (text: string): string => redactText(text);

/** The last `lines` non-empty lines, each cut to a bounded width. */
export function tailLines(text: string, lines: number = TAIL_LINES): string[] {
  const all = text.replace(/\r\n?/gu, "\n").split("\n");
  while (all.length && !all.at(-1)?.trim()) all.pop();
  return all
    .slice(-lines)
    .map((line) => (line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line));
}

/** Keeps the newest `max` bytes of already-redacted text. */
export class TailBuffer {
  private chunks: string[] = [];
  private size = 0;
  total = 0;
  constructor(private readonly max: number) {}
  push(text: string): void {
    const bytes = Buffer.byteLength(text);
    this.total += bytes;
    this.chunks.push(text);
    this.size += bytes;
    while (this.chunks.length > 1 && this.size - Buffer.byteLength(this.chunks[0]) >= this.max)
      this.size -= Buffer.byteLength(this.chunks.shift()!);
  }
  text(): string {
    const joined = Buffer.from(this.chunks.join(""));
    if (joined.length <= this.max) return joined.toString("utf8");
    const value = joined.subarray(joined.length - this.max).toString("utf8");
    // The head was cut: drop the partial first line.
    const newline = value.indexOf("\n");
    return newline >= 0 ? value.slice(newline + 1) : value;
  }
}

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/u;
const PEM_END = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/u;
const BATCH_BYTES = 64 * 1024;
const MAX_PENDING = 64 * 1024;

/** Lines that can belong to a PEM body: base64 (or blank), or an RFC 1421 encapsulated header. */
const PEM_BODY = /^(?:[A-Za-z0-9+/=]*|(?:Proc-Type|DEK-Info|Comment): .*)\s*$/u;
/** Suppression bounds for a key whose END never appears (truncated output). */
const MAX_KEY_LINES = 4096;
const MAX_KEY_BYTES = 256 * 1024;

/**
 * Redacts output as it streams, before anything is bounded: complete lines
 * are redacted in batches, and a private key block is replaced as a whole
 * while its BEGIN line is still in view, so trimming the log to its newest
 * bytes can never cut a key loose from its header. Key state spans the merged
 * stdout+stderr log: while a key is open, base64-looking lines from either
 * stream are dropped. The key ends at its END line, at the first non-base64
 * line from the stream that began it, or after MAX_KEY_LINES/MAX_KEY_BYTES, so
 * a key without an END never swallows the rest of the log. Non-key lines from
 * the other stream pass through. A line longer than 64 KB is treated as complete.
 */
export class StreamRedactor {
  private pending = new Map<string, string>();
  private key: { stream: string; lines: number; bytes: number } | null = null;
  private batch: string[] = [];
  private batchBytes = 0;
  constructor(private readonly sink: (text: string) => void) {}
  write(stream: string, text: string): void {
    let rest = (this.pending.get(stream) ?? "") + text;
    for (let newline = rest.indexOf("\n"); newline >= 0; newline = rest.indexOf("\n")) {
      this.line(stream, rest.slice(0, newline + 1));
      rest = rest.slice(newline + 1);
    }
    if (rest.length > MAX_PENDING) {
      this.line(stream, rest);
      rest = "";
    }
    this.pending.set(stream, rest);
  }
  end(): void {
    for (const [stream, rest] of this.pending) if (rest) this.line(stream, `${rest}\n`);
    this.pending.clear();
    this.flush();
  }
  private line(stream: string, line: string): void {
    if (this.key) {
      if (PEM_END.test(line)) {
        this.key = null;
        return;
      }
      const body = PEM_BODY.test(line);
      if (body) {
        this.key.lines += 1;
        this.key.bytes += line.length;
        if (this.key.lines > MAX_KEY_LINES || this.key.bytes > MAX_KEY_BYTES) this.key = null;
        return;
      }
      if (stream === this.key.stream) this.key = null;
    }
    const begin = line.search(PEM_BEGIN);
    if (begin >= 0) {
      if (!PEM_END.test(line.slice(begin))) this.key = { stream, lines: 0, bytes: 0 };
      this.push(`${line.slice(0, begin)}[REDACTED PRIVATE KEY]\n`);
      return;
    }
    this.push(line);
  }
  private push(line: string): void {
    this.batch.push(line);
    this.batchBytes += line.length;
    if (this.batchBytes >= BATCH_BYTES) this.flush();
  }
  private flush(): void {
    if (!this.batch.length) return;
    this.sink(redactLog(this.batch.join("")));
    this.batch = [];
    this.batchBytes = 0;
  }
}

export type CheckRun = {
  /** The child's exit code; 128+n when killed by signal n; 127 when it could not start. */
  exitCode: number;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  /** Redacted, bounded combined output. */
  log: string;
  /** Total bytes of redacted output (before bounding). */
  outputBytes: number;
  truncated: boolean;
  /** Set when the command could not be started. */
  spawnError: string | null;
  /** User plus system CPU of the command's reaped process tree (Linux; else null). */
  cpuMs: number | null;
  /** The command tree's peak resident memory, sampled every 200 ms (Linux; else null). */
  maxRssKb: number | null;
};

export type RunOptions = {
  /** The check's name, kept with its usage for the CLI's event write. */
  name?: string;
  cwd: string;
  shell?: boolean;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Receives the child's stdout as it arrives. */
  onStdout?: (text: string) => void;
  onStderr?: (text: string) => void;
  /** For tests: the platform whose spawn rules apply (default: process.platform). */
  platform?: NodeJS.Platform;
  /**
   * POSIX only: argv that runs the command (e.g. a `systemd-run … --` scope
   * prefix). A --shell command then runs as `<wrapper> /bin/sh -c <cmd>`.
   */
  wrapper?: readonly string[];
  /** Called with the child's pid once it started (on POSIX also its process group id). */
  onSpawn?: (pid: number) => void;
  /** For tests: the spawn function (default: node:child_process spawn). */
  spawn?: typeof spawn;
};

// cmd.exe metacharacters (the cross-spawn set).
const CMD_META = /([()\][%!^"`<>&|;, *?])/gu;

/** One argument for a `cmd /d /s /c "…"` line; `double` for node_modules/.bin shims, which re-parse. */
export function cmdArgument(arg: string, double = false): string {
  let out = arg.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\*)$/u, "$1$1");
  out = `"${out}"`.replace(CMD_META, "^$1");
  return double ? out.replace(CMD_META, "^$1") : out;
}

export type SpawnPlan = {
  file: string;
  args: string[];
  /** Pass the args to CreateProcess verbatim (cmd.exe lines carry their own quoting). */
  verbatim: boolean;
  shell: boolean;
};

/**
 * How to start argv without a shell. On Windows, argv[0] is resolved through
 * PATH and PATHEXT (CreateProcess finds only .exe/.com); a .cmd/.bat shim
 * (npm, pnpm, yarn, node_modules/.bin) runs as `cmd.exe /d /s /c "<line>"`
 * with every argument escaped, so the observed argv (and `configured`) stay
 * the configured ones. Null `isFile` uses the real filesystem.
 */
export function planSpawn(
  argv: readonly string[],
  options: {
    platform: NodeJS.Platform;
    env: NodeJS.ProcessEnv;
    cwd: string;
    shell?: boolean;
    isFile?: (file: string) => boolean;
  },
): SpawnPlan {
  if (options.shell) return { file: argv[0], args: [], verbatim: false, shell: true };
  if (options.platform !== "win32")
    return { file: argv[0], args: argv.slice(1), verbatim: false, shell: false };
  const win = path.win32;
  const isFile =
    options.isFile ??
    ((file: string) => {
      try {
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    });
  // Windows names are case-insensitive; an exact upper-case key wins over a duplicate.
  const env = (name: string): string | undefined =>
    options.env[name] ??
    Object.entries(options.env).find(([key]) => key.toUpperCase() === name)?.[1];
  const exts = (env("PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const command = argv[0];
  const hasDir = /[\\/]/u.test(command);
  const dirs = hasDir ? [""] : (env("PATH") ?? "").split(";").filter(Boolean);
  const candidates = (base: string) =>
    win.extname(base) ? [base, ...exts.map((ext) => base + ext)] : exts.map((ext) => base + ext);
  let resolved: string | null = null;
  for (const dir of dirs) {
    const base = hasDir ? win.resolve(options.cwd, command) : win.join(dir, command);
    resolved = candidates(base).find(isFile) ?? null;
    if (resolved) break;
  }
  if (!resolved) return { file: command, args: argv.slice(1), verbatim: false, shell: false };
  if (!/\.(?:cmd|bat)$/iu.test(resolved))
    return { file: resolved, args: argv.slice(1), verbatim: false, shell: false };
  const double = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/iu.test(resolved);
  const line = [
    win.normalize(resolved).replace(CMD_META, "^$1"),
    ...argv.slice(1).map((arg) => cmdArgument(arg, double)),
  ].join(" ");
  return {
    file: env("COMSPEC") ?? "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    verbatim: true,
    shell: false,
  };
}

/** Is `pid` still a process (ESRCH: gone; EPERM: exists but not ours)? */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** After the child exits, how long its pipes may stay open (held by leftovers) before they are cut. */
const DRAIN_MS = 250;
/** Once both pipes closed without an `exit` event, how often the child's own status is read. */
const STATUS_POLL_MS = 100;
/** After the timeout's kill, how long the command's end may take to be reported before the run settles without it. */
const KILL_GRACE_MS = 2_000;
/** How long Windows' taskkill may take, so it cannot hold up the timeout either. */
const TASKKILL_MS = 5_000;
const FORWARDED_SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
/** How often a running check's process tree has its resident memory summed (Linux). */
const RSS_SAMPLE_MS = 200;
/** Where each finished run leaves its usage for the CLI's end-of-run event write (store/events). */
const CHECK_USAGE_SLOT = Symbol.for("workit.checkUsage");

/**
 * User plus system CPU, in ms, of the children this process has waited for:
 * a check child's whole tree once it is reaped (each process counts the
 * descendants it reaped). Linux only (/proc/self/stat cutime + cstime, at
 * the kernel's 100 ticks a second); null elsewhere.
 */
const reapedChildCpuMs = (): number | null => {
  if (process.platform !== "linux") return null;
  try {
    const stat = fs.readFileSync("/proc/self/stat", "utf8");
    // Fields after the parenthesised name start at field 3; cutime is 16, cstime 17.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ticks = Number(fields[13]) + Number(fields[14]);
    return Number.isFinite(ticks) ? ticks * 10 : null;
  } catch {
    return null;
  }
};

/** Resident memory, in KiB, of `pid` and every descendant it still has (Linux); null when unreadable. */
const treeRssKb = (pid: number): number | null => {
  let total = 0;
  let read = false;
  const seen = new Set<number>();
  const stack = [pid];
  while (stack.length && seen.size < 1024) {
    const next = stack.pop()!;
    if (seen.has(next)) continue;
    seen.add(next);
    try {
      const status = fs.readFileSync(`/proc/${next}/status`, "utf8");
      total += Number(/^VmRSS:\s+(\d+)/mu.exec(status)?.[1] ?? 0);
      read = true;
      for (const task of fs.readdirSync(`/proc/${next}/task`))
        for (const child of fs
          .readFileSync(`/proc/${next}/task/${task}/children`, "utf8")
          .split(" "))
          if (child.trim()) stack.push(Number(child));
    } catch {
      // Gone meanwhile.
    }
  }
  return read ? total : null;
};

/**
 * Run one command, streaming its output to the callbacks while a redacted,
 * bounded copy is captured. With `shell`, argv must be a single command
 * string. On POSIX the child leads its own process group (stdin is not
 * inherited), so a timeout, or the exit of the command, kills every process
 * it started; Ctrl-C and SIGTERM sent to workit are forwarded to the group.
 * On Windows the tree is killed with `taskkill /T /F`. The run settles on
 * the child's exit plus a short drain, so a leftover holding the pipes open
 * cannot hang it. With `timeoutMs` it settles at that limit plus
 * KILL_GRACE_MS (on Windows also taskkill's own limit), whatever events the
 * runtime loses.
 */
export function runCheckCommand(argv: readonly string[], options: RunOptions): Promise<CheckRun> {
  const started = Date.now();
  const cpuBefore = reapedChildCpuMs();
  const platform = options.platform ?? process.platform;
  const windows = process.platform === "win32";
  const buffer = new TailBuffer(MAX_LOG_BYTES);
  const redactor = new StreamRedactor((text) => buffer.push(text));
  // The child's PWD names its own cwd, so a tool that reads $PWD (make's $(PWD)) sees the checkout the command runs in.
  const baseEnv = options.env ?? process.env;
  const env = options.cwd ? { ...baseEnv, PWD: path.resolve(options.cwd) } : baseEnv;
  const wrapped = Boolean(options.wrapper?.length) && platform !== "win32";
  const command = wrapped
    ? [...options.wrapper!, ...(options.shell ? ["/bin/sh", "-c", argv[0]] : argv)]
    : argv;
  const shell = wrapped ? false : options.shell;
  const plan = planSpawn(command, { platform, env, cwd: options.cwd, shell });
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let drain: NodeJS.Timeout | null = null;
    let child: ReturnType<typeof spawn>;
    let timer: NodeJS.Timeout | null = null;
    let poll: NodeJS.Timeout | null = null;
    let exited = false;
    let openPipes = 0;
    const flushDecoders: Array<() => void> = [];
    let sampler: NodeJS.Timeout | null = null;
    let maxRssKb: number | null = null;
    const killTree = () => {
      if (!child?.pid) return;
      if (windows)
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
          timeout: TASKKILL_MS,
        });
      else
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // The group is gone or refuses the signal. An unreaped child still owns its pid.
          if (!exited && child.exitCode === null && child.signalCode === null)
            try {
              process.kill(child.pid, "SIGKILL");
            } catch {
              // Already gone.
            }
        }
    };
    /** Pass on output while the run settles: a sink that throws must not stop it. */
    const lastWords = (sink: ((text: string) => void) | undefined, text: string) => {
      try {
        sink?.(text);
      } catch {
        // The captured log still has it.
      }
    };
    /** One line of Workit's own, at the end of the captured log and on the stderr stream. */
    const note = (text: string) => {
      redactor.write("workit", `workit: ${text}\n`);
      lastWords(options.onStderr, `workit: ${text}\n`);
    };
    const forwarders = new Map<NodeJS.Signals, () => void>();
    const finish = (code: number | null, signal: NodeJS.Signals | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (drain) clearTimeout(drain);
      if (poll) clearInterval(poll);
      if (sampler) clearInterval(sampler);
      for (const [name, handler] of forwarders) process.off(name, handler);
      for (const flush of flushDecoders) flush();
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      // A child the runtime never reports as ended must not keep workit alive.
      child?.unref();
      if (spawnError) redactor.write("workit", `workit: cannot start ${argv[0]}: ${spawnError}\n`);
      redactor.end();
      const cpuAfter = reapedChildCpuMs();
      const run: CheckRun = {
        exitCode: spawnError
          ? 127
          : code !== null
            ? code
            : 128 + (signal ? (os.constants.signals[signal] ?? 1) : 1),
        signal: signal ?? null,
        timedOut,
        durationMs: Date.now() - started,
        log: buffer.text(),
        outputBytes: buffer.total,
        truncated: buffer.total > MAX_LOG_BYTES,
        spawnError: spawnError ?? null,
        cpuMs: cpuBefore === null || cpuAfter === null ? null : Math.max(0, cpuAfter - cpuBefore),
        maxRssKb,
      };
      const slot = globalThis as Record<symbol, unknown>;
      const usages = (slot[CHECK_USAGE_SLOT] ??= []) as unknown[];
      usages.push({
        name: options.name ?? null,
        exitCode: run.exitCode,
        durationMs: run.durationMs,
        cpuMs: run.cpuMs,
        maxRssKb: run.maxRssKb,
      });
      resolve(run);
    };
    const spawnOptions = {
      cwd: options.cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: !windows,
      windowsVerbatimArguments: plan.verbatim,
      shell: plan.shell,
    };
    try {
      child = (options.spawn ?? spawn)(plan.file, plan.args, spawnOptions);
    } catch (error) {
      finish(null, null, (error as NodeJS.ErrnoException).code ?? (error as Error).message);
      return;
    }
    if (child.pid) options.onSpawn?.(child.pid);
    if (child.pid && process.platform === "linux") {
      const pid = child.pid;
      sampler = setInterval(() => {
        const rss = treeRssKb(pid);
        if (rss !== null) maxRssKb = Math.max(maxRssKb ?? 0, rss);
      }, RSS_SAMPLE_MS);
      sampler.unref?.();
    }
    if (!windows)
      for (const name of FORWARDED_SIGNALS) {
        const handler = () => {
          if (child.pid)
            try {
              process.kill(-child.pid, name);
            } catch {
              // Already gone.
            }
        };
        forwarders.set(name, handler);
        process.on(name, handler);
      }
    if (options.timeoutMs && options.timeoutMs > 0)
      timer = setTimeout(() => {
        // The command already ended: its drain settles the run.
        if (exited) return;
        timedOut = true;
        // Armed before the kill, so nothing the kill does can leave the run unbounded.
        timer = setTimeout(() => {
          killTree();
          note(
            `the command's end was not reported within ${KILL_GRACE_MS} ms of the timeout's kill; its output may be incomplete`,
          );
          finish(child.exitCode, child.signalCode ?? (child.exitCode === null ? "SIGKILL" : null));
        }, KILL_GRACE_MS);
        killTree();
      }, options.timeoutMs);
    const forward = (
      name: string,
      stream: NodeJS.ReadableStream | null,
      sink?: (text: string) => void,
    ) => {
      if (!stream) return;
      const decoder = new StringDecoder("utf8");
      stream.on("data", (chunk: Buffer) => {
        const text = decoder.write(chunk);
        redactor.write(name, text);
        if (sink) sink(text);
      });
      const flush = () => {
        const rest = decoder.end();
        if (rest) {
          redactor.write(name, rest);
          lastWords(sink, rest);
        }
      };
      flushDecoders.push(flush);
      stream.on("end", flush);
      stream.on("error", () => {
        // A destroyed pipe after the drain: the captured output stands.
      });
    };
    forward("stdout", child.stdout, options.onStdout);
    forward("stderr", child.stderr, options.onStderr);
    child.on("error", (error: NodeJS.ErrnoException) =>
      finish(null, null, error.code ?? error.message),
    );
    const ended = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exited || settled) return;
      // Leftovers of the command die with it; then give the pipes a moment.
      if (!windows) killTree();
      exited = true;
      if (openPipes === 0) {
        finish(code, signal);
        return;
      }
      drain = setTimeout(() => {
        if (openPipes > 0)
          note(
            `the command's output was still open ${DRAIN_MS} ms after it exited; output may be incomplete`,
          );
        finish(code, signal);
      }, DRAIN_MS);
    };
    // The run must not hang on a lost `exit` event (#730: a 30 s stall on
    // macOS CI that `exit` and `close` never ended): once both pipes closed,
    // read the child's own status; a child that is gone without one settles
    // as a failure that says so. A live child keeps waiting (the timeout and
    // the normal events still apply).
    const pipeClosed = () => {
      openPipes -= 1;
      if (openPipes > 0 || exited || settled || poll) return;
      poll = setInterval(() => {
        if (exited || settled) return;
        if (child.exitCode !== null || child.signalCode !== null) {
          ended(child.exitCode, child.signalCode);
          return;
        }
        if (child.pid && !alive(child.pid)) {
          note("the command ended without reporting its exit status");
          finish(1, null);
        }
      }, STATUS_POLL_MS);
    };
    for (const stream of [child.stdout, child.stderr])
      if (stream && !stream.closed) {
        openPipes += 1;
        stream.on("close", pipeClosed);
      }
    child.on("exit", ended);
    child.on("close", (code, signal) => finish(code, signal));
    // Bun on macOS can emit `exit` and `close` before spawn() returns
    // (oven-sh/bun#45483), so no listener above ever hears them: the status
    // the child already has is then the only report of its end.
    if (child.pid && (child.exitCode !== null || child.signalCode !== null)) {
      note("the command ended before its output could be read; output may be incomplete");
      ended(child.exitCode, child.signalCode);
    }
  });
}

/**
 * Store a redacted log in the clone's store.db (zstd, by digest) and as
 * `<storeRoot>/blobs/logs/<hex>.log`, the file `workit check` prints and gc
 * prunes under LOG_RETENTION; store.db keeps it while a ledger row names it.
 * Null when the file cannot be written; store.db is best effort.
 */
export const storeLog = (
  storeRoot: string,
  log: string,
): { digest: string; ref: string } | null => {
  const stored = storeFileBlob(storeRoot, "logs", log, ".log");
  if (stored) putStoreBlob(storeRoot, stored.digest, log);
  return stored;
};

export { CAPTURE_MAX_BYTES } from "./core/blob-file";

export type LogPruneReport = { removed: number; removedBytes: number; kept: number };

/** Check-log retention for `workit gc`: newest 200, at most 30 days old, at most 256 MB. */
export const LOG_RETENTION = {
  maxCount: 200,
  maxAgeMs: 30 * 86_400_000,
  maxBytes: 256 * 1024 * 1024,
};

type PruneOptions = {
  dryRun?: boolean;
  now?: number;
  retention?: Partial<typeof LOG_RETENTION>;
};

/**
 * Prune `<storeRoot>/blobs/logs`: keep the newest logs within the count, age
 * and size caps, and drop leftover temp files. Evidence keeps its logDigest
 * when its blob is pruned. `dryRun` only reports.
 */
export const pruneCheckLogs = (storeRoot: string, options: PruneOptions = {}): LogPruneReport =>
  pruneBlobs(path.join(storeRoot, "blobs", "logs"), options);

/**
 * Prune `<storeRoot>/blobs/captures` (verdict captures) under the same caps as
 * check logs; a verdict keeps each capture's digest when its blob is pruned.
 */
export const pruneCaptures = (storeRoot: string, options: PruneOptions = {}): LogPruneReport =>
  pruneBlobs(path.join(storeRoot, "blobs", "captures"), options);

function pruneBlobs(dir: string, options: PruneOptions): LogPruneReport {
  const limits = { ...LOG_RETENTION, ...options.retention };
  const now = options.now ?? Date.now();
  const report: LogPruneReport = { removed: 0, removedBytes: 0, kept: 0 };
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return report;
  }
  const files = names
    .flatMap((name) => {
      try {
        const stat = fs.statSync(path.join(dir, name));
        return stat.isFile() ? [{ name, size: stat.size, mtimeMs: stat.mtimeMs }] : [];
      } catch {
        return [];
      }
    })
    .toSorted((a, b) => b.mtimeMs - a.mtimeMs);
  let keptBytes = 0;
  for (const file of files) {
    const temp = file.name.endsWith(".tmp");
    const keep =
      !temp &&
      report.kept < limits.maxCount &&
      now - file.mtimeMs <= limits.maxAgeMs &&
      keptBytes + file.size <= limits.maxBytes;
    if (keep) {
      report.kept += 1;
      keptBytes += file.size;
      continue;
    }
    if (temp && now - file.mtimeMs < 3_600_000) continue;
    if (!options.dryRun)
      try {
        // Stored again since it was listed: it is new now.
        if (fs.statSync(path.join(dir, file.name)).mtimeMs !== file.mtimeMs) continue;
        fs.rmSync(path.join(dir, file.name), { force: true });
      } catch {
        continue;
      }
    report.removed += 1;
    report.removedBytes += file.size;
  }
  return report;
}
