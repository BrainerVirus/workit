// The once-per-run event write (docs/specs/events-db.md#the-run-write): the
// CLI calls recordRun after main() returns (or on exit, when a verb exits
// inside it). One transaction holds the run row, its verdict and check rows,
// and the hook denials the spool collected since the last run, with those of
// a run killed before its commit. Best effort: a short busy timeout, and every failure is
// swallowed, so a run's exit code and output never depend on workit.db.
import fs from "node:fs";
import path from "node:path";
import { denySpoolDir, denySpoolFile } from "../../hooks/deny-spool";
import { handoffSpoolDir } from "../../hooks/handoff-spool";
import type { ThreadsStore } from "../threads/store";
import {
  CODE_IDS,
  HANDOFF_REASONS,
  REASON_IDS,
  SUBCOMMAND_IDS,
  VERB_IDS,
  VERDICT_IDS,
  idOf,
} from "./enums";
import { hashKey, keyedHash, openEventsStore } from "./store";

/** How long the writer waits for another writer's lock before it gives up. */
const EVENT_BUSY_TIMEOUT_MS = 50;

/** One check child's measurements, taken when it ended (checks.ts). */
export type CheckUsage = {
  /** The check's own name (a group member's), when the caller gave one. */
  name?: string | null;
  exitCode: number;
  durationMs: number;
  cpuMs: number | null;
  maxRssKb: number | null;
};

export type RunEvent = {
  /** Epoch ms the run started. */
  at: number;
  durationMs: number;
  /** The canonical verb and subcommand names (aliases resolved), or null. */
  verb: string | null;
  sub: string | null;
  /** The last envelope's code; null when the verb emitted none. */
  code: string | null;
  /** The refusal reason: `data.reason`, else the error's `<reason>:` prefix. */
  reason: string | null;
  exit: number;
  /** Where the run started, and its `--cwd` (resolved against it): hashed as its git repository and branch. */
  cwd: string;
  cwdFlag?: string | null;
  /** A recorded verdict's result (`ledger verdict`). */
  verdict?: string | null;
  /** `workit check`'s check name from argv: hashed for each of `checks` that has no name of its own. */
  checkName?: string | null;
  checks?: readonly CheckUsage[];
};

/** A refusal's reason: `data.reason`, else the error's leading `<snake_case>:` code. */
export const reasonOf = (data: unknown, error: string | undefined): string | null => {
  const named = (data as { reason?: unknown } | null)?.reason;
  if (typeof named === "string") return named;
  return (error && /^([a-z]+(?:_[a-z]+)+):/u.exec(error)?.[1]) || null;
};

const isHandoff = (reason: string | null): boolean =>
  (HANDOFF_REASONS as readonly string[]).includes(reason ?? "");

const readText = (file: string): string | null => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

/**
 * The repository (its git common dir) and branch `cwd` is in, read from the
 * files under `.git` without running git; nulls outside a repository.
 */
export const repoOf = (cwd: string): { repo: string | null; branch: string | null } => {
  for (let dir = path.resolve(cwd); ;) {
    const dotgit = path.join(dir, ".git");
    let gitDir: string | null = null;
    try {
      if (fs.statSync(dotgit).isDirectory()) gitDir = dotgit;
      else {
        const pointer = /^gitdir: (.+)$/mu.exec(readText(dotgit) ?? "")?.[1]?.trim();
        if (pointer) gitDir = path.resolve(dir, pointer);
      }
    } catch {
      // No .git here: look one level up.
    }
    if (gitDir) {
      const common = readText(path.join(gitDir, "commondir"))?.trim();
      const head = readText(path.join(gitDir, "HEAD")) ?? "";
      return {
        repo: common ? path.resolve(gitDir, common) : gitDir,
        branch: /^ref: refs\/heads\/(.+)$/mu.exec(head)?.[1]?.trim() ?? null,
      };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return { repo: null, branch: null };
    dir = parent;
  }
};

type Denial = { at: number; host: number; rule: number };
type BurstDenial = Denial & { source: string };
type SpooledHandoff = { at: number; host: number; sessionHash: string; eventHash: string };

const HEX16 = /^[0-9a-f]{16}$/u;

/** Age past which an abandoned `.tmp-*` file from a crashed hook writer is pruned. */
const STALE_TMP_MS = 60_000;

/**
 * Reads immutable per-burst `<ts>-<pid>-<rand>.jsonl` hand-off spool files in
 * sorted order without renaming or unlinking them. Each row carries its own
 * deterministic event hash, keyed into `agent_handoffs.dedup_key` for
 * `INSERT OR IGNORE`, and files are unlinked only after SQLite `COMMIT`.
 */
const readHandoffSpool = (
  env: NodeJS.ProcessEnv,
): { files: string[]; handoffs: SpooledHandoff[] } | null => {
  const dir = handoffSpoolDir(env);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const files: string[] = [];
  const handoffs: SpooledHandoff[] = [];
  const now = Date.now();
  for (const name of names.toSorted()) {
    if (name.startsWith(".tmp-")) {
      const tmp = path.join(dir, name);
      try {
        if (now - fs.statSync(tmp).mtimeMs > STALE_TMP_MS) fs.rmSync(tmp, { force: true });
      } catch {
        // Gone or unreadable.
      }
      continue;
    }
    if (name.startsWith(".") || !name.endsWith(".jsonl")) continue;
    const file = path.join(dir, name);
    const text = readText(file);
    if (text === null) continue;
    files.push(file);
    for (const line of text.split("\n")) {
      const parts = line.split(" ");
      if (parts.length !== 4) continue;
      const at = Number(parts[0]);
      const host = Number(parts[1]);
      const [, , sessionHash, eventHash] = parts;
      if (
        Number.isSafeInteger(at) &&
        at >= 0 &&
        Number.isSafeInteger(host) &&
        host >= 0 &&
        HEX16.test(sessionHash) &&
        HEX16.test(eventHash)
      )
        handoffs.push({ at, host, sessionHash, eventHash });
    }
  }
  return files.length > 0 ? { files, handoffs } : null;
};

/**
 * Drains pending `<state>/agent-handoffs/*.jsonl` files into an already-open
 * `workit.db` store. Skips taking a write lock when no spool files exist.
 */
export const drainHandoffSpool = (
  store: ThreadsStore,
  env: NodeJS.ProcessEnv = process.env,
): void => {
  const pending = readHandoffSpool(env);
  if (!pending) return;
  store.write((db) => {
    const key = hashKey(store);
    for (const item of pending.handoffs)
      db.run(
        "INSERT OR IGNORE INTO agent_handoffs (at, host, session, dedup_key) " +
          "VALUES ($at, $host, $session, $dedupKey)",
        {
          at: item.at,
          host: item.host,
          session: keyedHash(key, `session:${item.host}:${item.sessionHash}`),
          dedupKey: keyedHash(key, `handoff:${item.eventHash}`),
        },
      );
  });
  unlinkBurstSpool(pending.files);
};

/**
 * Reads immutable per-burst `<ts>-<pid>-<rand>.jsonl` spool files in sorted
 * order without renaming or unlinking them. Concurrent drainers may read the
 * same files; each row's deterministic `source` (`<filename>:<line>`) is hashed
 * into `hook_denials.dedup_key` for `INSERT OR IGNORE`, and files are unlinked
 * only after SQLite `COMMIT`.
 */
const readBurstSpool = (
  env: NodeJS.ProcessEnv,
): { files: string[]; denials: BurstDenial[] } | null => {
  const dir = denySpoolDir(env);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const files: string[] = [];
  const denials: BurstDenial[] = [];
  const now = Date.now();
  for (const name of names.toSorted()) {
    if (name.startsWith(".tmp-")) {
      const tmp = path.join(dir, name);
      try {
        if (now - fs.statSync(tmp).mtimeMs > STALE_TMP_MS) fs.rmSync(tmp, { force: true });
      } catch {
        // Gone or unreadable.
      }
      continue;
    }
    if (name.startsWith(".") || !name.endsWith(".jsonl")) continue;
    const file = path.join(dir, name);
    const text = readText(file);
    if (text === null) continue;
    files.push(file);
    let lineIndex = 0;
    for (const line of text.split("\n")) {
      const fields = line.split(" ").map(Number);
      if (fields.length === 3 && fields.every((value) => Number.isSafeInteger(value) && value >= 0))
        denials.push({
          at: fields[0],
          host: fields[1],
          rule: fields[2],
          source: `${name}:${lineIndex}`,
        });
      lineIndex += 1;
    }
  }
  return files.length > 0 ? { files, denials } : null;
};

/** Unlinks drained per-burst spool files after COMMIT; a failure is safe because INSERT OR IGNORE is idempotent. */
const unlinkBurstSpool = (files: readonly string[]): void => {
  for (const file of files)
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // Next drain re-reads and ignores duplicates via dedup_key, then unlinks.
    }
};

/** Whether process `pid` still runs: signal 0 reaches it, or it runs as another user. */
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

/** A taken spool's suffix after `hook-denials.spool`: `.<pid>` or `.<pid>.<n>`, `<pid>` its taker. */
const TAKEN = /^\.(\d+)(?:\.\d+)?$/u;

/**
 * Takes the spool lines for this run: claims each spool a run took and never
 * drained (its taker is gone: killed between taking and committing), then
 * moves the spool aside (atomic: a hook appending later starts a new one).
 * A claim is a rename to this run's own `<spool>.<pid>.<n>`, so two runs
 * sweeping at once never both read one file. A file already under this pid
 * (an earlier run with the same pid, or this one's failed cleanup) is this run's.
 */
const takeSpool = (env: NodeJS.ProcessEnv): { files: string[]; denials: Denial[] } | null => {
  const spool = denySpoolFile(env);
  const dir = path.dirname(spool);
  const base = path.basename(spool);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const files: string[] = [];
  let next = 0;
  const claim = (name: string): void => {
    let to = "";
    do {
      next += 1;
      to = `${base}.${process.pid}.${next}`;
    } while (names.includes(to));
    try {
      fs.renameSync(path.join(dir, name), path.join(dir, to));
      files.push(path.join(dir, to));
    } catch {
      // Gone: another run claimed it first, or no hook has spooled since the last run.
    }
  };
  for (const name of names) {
    const taker = name.startsWith(base) ? TAKEN.exec(name.slice(base.length))?.[1] : undefined;
    if (taker === undefined) continue;
    if (Number(taker) === process.pid) files.push(path.join(dir, name));
    else if (!isAlive(Number(taker))) claim(name);
  }
  claim(base);
  if (files.length === 0) return null;
  const denials: Denial[] = [];
  for (const file of files)
    for (const line of (readText(file) ?? "").split("\n")) {
      const fields = line.split(" ").map(Number);
      if (fields.length === 3 && fields.every((value) => Number.isSafeInteger(value) && value >= 0))
        denials.push({ at: fields[0], host: fields[1], rule: fields[2] });
    }
  return { files, denials };
};

/** Removes a taken spool, else empties it, so no later sweep reads its lines a second time. */
const discard = (file: string): void => {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    try {
      fs.truncateSync(file, 0);
    } catch {
      // Neither: the next run with this pid, or the first sweep after it, reads it again.
    }
  }
};

/** A write that failed puts the taken lines back for the next run. */
const returnSpool = (files: readonly string[], env: NodeJS.ProcessEnv): void => {
  for (const file of files)
    try {
      fs.appendFileSync(denySpoolFile(env), readText(file) ?? "", { mode: 0o600 });
      discard(file);
    } catch {
      // Kept under this pid: the next run that finds it claims it.
    }
};

/** Writes one run; never throws. Returns whether the write committed. */
export const recordRun = (event: RunEvent, env: NodeJS.ProcessEnv = process.env): boolean => {
  let burst: ReturnType<typeof readBurstSpool> = null;
  let handoffSpool: ReturnType<typeof readHandoffSpool> = null;
  let spool: ReturnType<typeof takeSpool> = null;
  let store: ReturnType<typeof openEventsStore> | null = null;
  try {
    store = openEventsStore({ env, busyTimeoutMs: EVENT_BUSY_TIMEOUT_MS });
    burst = readBurstSpool(env);
    handoffSpool = readHandoffSpool(env);
    spool = takeSpool(env);
    const { repo, branch } = repoOf(path.resolve(event.cwd, event.cwdFlag ?? "."));
    const reason = event.reason;
    store.write((db) => {
      const key = hashKey(store!);
      const repoHash = keyedHash(key, repo);
      const branchHash = keyedHash(key, branch);
      db.run(
        "INSERT INTO runs (at, verb, sub, code, reason, handoff, exit, duration_ms, repo, branch) " +
          "VALUES ($at, $verb, $sub, $code, $reason, $handoff, $exit, $duration, $repo, $branch)",
        {
          at: Math.trunc(event.at),
          verb: idOf(VERB_IDS, event.verb),
          sub: idOf(SUBCOMMAND_IDS, event.sub),
          code: idOf(CODE_IDS, event.code),
          reason: idOf(REASON_IDS, reason),
          handoff: isHandoff(reason) ? 1 : 0,
          exit: Math.trunc(event.exit),
          duration: Math.max(0, Math.round(event.durationMs)),
          repo: repoHash,
          branch: branchHash,
        },
      );
      const run = Number(db.get("SELECT last_insert_rowid() AS id")?.id);
      if (event.verdict)
        db.run(
          "INSERT INTO verdicts (run, at, result, repo, branch) VALUES ($run, $at, $result, $repo, $branch)",
          {
            run,
            at: Math.trunc(event.at),
            result: idOf(VERDICT_IDS, event.verdict),
            repo: repoHash,
            branch: branchHash,
          },
        );
      for (const check of event.checks ?? [])
        db.run(
          "INSERT INTO checks (run, at, name, exit, duration_ms, cpu_ms, max_rss_kb, repo) " +
            "VALUES ($run, $at, $name, $exit, $duration, $cpu, $rss, $repo)",
          {
            run,
            at: Math.trunc(event.at),
            name: keyedHash(key, check.name ?? event.checkName ?? "") ?? 0n,
            exit: Math.trunc(check.exitCode),
            duration: Math.max(0, Math.round(check.durationMs)),
            cpu: check.cpuMs === null ? null : Math.round(check.cpuMs),
            rss: check.maxRssKb === null ? null : Math.round(check.maxRssKb),
            repo: repoHash,
          },
        );
      for (const denial of burst?.denials ?? [])
        db.run(
          "INSERT OR IGNORE INTO hook_denials (at, host, rule, dedup_key) VALUES ($at, $host, $rule, $dedupKey)",
          {
            at: denial.at,
            host: denial.host,
            rule: denial.rule,
            dedupKey: keyedHash(key, `deny:${denial.source}`),
          },
        );
      for (const denial of spool?.denials ?? [])
        db.run("INSERT INTO hook_denials (at, host, rule) VALUES ($at, $host, $rule)", denial);
      for (const item of handoffSpool?.handoffs ?? [])
        db.run(
          "INSERT OR IGNORE INTO agent_handoffs (at, host, session, dedup_key) " +
            "VALUES ($at, $host, $session, $dedupKey)",
          {
            at: item.at,
            host: item.host,
            session: keyedHash(key, `session:${item.host}:${item.sessionHash}`),
            dedupKey: keyedHash(key, `handoff:${item.eventHash}`),
          },
        );
    });
    if (burst) unlinkBurstSpool(burst.files);
    if (handoffSpool) unlinkBurstSpool(handoffSpool.files);
    for (const file of spool?.files ?? []) discard(file);
    return true;
  } catch {
    if (spool) returnSpool(spool.files, env);
    return false;
  } finally {
    try {
      store?.close();
    } catch {
      // Nothing to close.
    }
  }
};
