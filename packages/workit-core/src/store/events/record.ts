// The once-per-run event write (docs/specs/events-db.md#the-run-write): the
// CLI calls recordRun after main() returns. One transaction holds the run row,
// its verdict and check rows, and the hook denials the spool collected since
// the last run. Best effort: a short busy timeout, and every failure is
// swallowed, so a run's exit code and output never depend on workit.db.
import fs from "node:fs";
import path from "node:path";
import { denySpoolFile } from "../../hooks/deny-spool";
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

/** Moves the spool aside (atomic: a hook appending later starts a new one) and parses its lines. */
const takeSpool = (env: NodeJS.ProcessEnv): { file: string; denials: Denial[] } | null => {
  const spool = denySpoolFile(env);
  const taken = `${spool}.${process.pid}`;
  try {
    fs.renameSync(spool, taken);
  } catch {
    return null;
  }
  const denials: Denial[] = [];
  for (const line of (readText(taken) ?? "").split("\n")) {
    const fields = line.split(" ").map(Number);
    if (fields.length === 3 && fields.every((value) => Number.isSafeInteger(value) && value >= 0))
      denials.push({ at: fields[0], host: fields[1], rule: fields[2] });
  }
  return { file: taken, denials };
};

/** A write that failed puts the taken lines back for the next run. */
const returnSpool = (taken: string, env: NodeJS.ProcessEnv): void => {
  try {
    fs.appendFileSync(denySpoolFile(env), readText(taken) ?? "", { mode: 0o600 });
    fs.rmSync(taken, { force: true });
  } catch {
    // Lost: only counts.
  }
};

/** Writes one run; never throws. Returns whether the write committed. */
export const recordRun = (event: RunEvent, env: NodeJS.ProcessEnv = process.env): boolean => {
  let spool: ReturnType<typeof takeSpool> = null;
  let store: ReturnType<typeof openEventsStore> | null = null;
  try {
    store = openEventsStore({ env, busyTimeoutMs: EVENT_BUSY_TIMEOUT_MS });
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
      for (const denial of spool?.denials ?? [])
        db.run("INSERT INTO hook_denials (at, host, rule) VALUES ($at, $host, $rule)", denial);
    });
    if (spool) fs.rmSync(spool.file, { force: true });
    return true;
  } catch {
    if (spool) returnSpool(spool.file, env);
    return false;
  } finally {
    try {
      store?.close();
    } catch {
      // Nothing to close.
    }
  }
};
