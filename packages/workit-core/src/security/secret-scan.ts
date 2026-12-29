// Fast diff-file secret scan for `workit git commit` and `workit pr create` (#1246).
// Scans added lines of staged files (commit) or branch diff files (`pr create`),
// skipping binary files, using the high-signal provider-format rules from
// `forge/outgoing.ts` + `forge/redact.ts`. Never prints or returns secret values.
//
// Lasting false-positive suppression lives in `.workit/security-allow`, read
// STRICTLY from the base revision (`HEAD` for commit, PR base rev for `pr create`)
// so a staged edit or PR can never allowlist its own leaked secret.
import { createHash } from "node:crypto";
import { changedLines } from "../core/policy/line-diff";
import { findProviderSecrets } from "../forge/outgoing";
import {
  diffCachedRaw,
  diffRaw,
  fileAt,
  headSha,
  readBlobs,
  worktreeTop,
  type RawEntry,
} from "../git/rev";

const SECURITY_ALLOW_PATH = ".workit/security-allow";
const ABSENT = /^0+$/u;
const REGULAR = new Set(["100644", "100755"]);
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_SHOWN = 10;
const HEX_SHA256 = /^(?:sha256:)?([0-9a-f]{64})$/iu;
const LINE_ALLOW = /^(?:sha256:)?([0-9a-f]{64})\s+(.+)$/iu;

type SecretDiffHit = {
  file: string;
  line: number;
  rule: string;
  kind: string;
  fingerprint: string;
};

type SecretScanResult = {
  status: "clean" | "blocked" | "unavailable";
  hits: SecretDiffHit[];
  suppressed: number;
  files: number;
  durationMs: number;
};

const toPosix = (file: string): string => file.replaceAll("\\", "/").replace(/^\.\//u, "");

const normalizeLine = (line: string): string => line.trim().replace(/\s+/gu, " ");

const fingerprintOf = (rule: string, filePath: string, lineText: string): string =>
  createHash("sha256")
    .update(`${rule}\0${toPosix(filePath)}\0${normalizeLine(lineText)}`, "utf8")
    .digest("hex");

/** Parse `.workit/security-allow` (JSON or `<sha256> <reason>` lines), lenient on unknown keys. */
function parseSecurityAllow(raw: string): Set<string> {
  const allowed = new Set<string>();
  const trimmed = raw.trim();
  if (!trimmed) return allowed;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const items: unknown[] = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object"
          ? Array.isArray((parsed as Record<string, unknown>).entries)
            ? ((parsed as Record<string, unknown>).entries as unknown[])
            : Array.isArray((parsed as Record<string, unknown>).allow)
              ? ((parsed as Record<string, unknown>).allow as unknown[])
              : []
          : [];
      for (const item of items) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const record = item as Record<string, unknown>;
        if (typeof record.fingerprint !== "string" || typeof record.reason !== "string") continue;
        if (!record.reason.trim()) continue;
        const hex = HEX_SHA256.exec(record.fingerprint.trim())?.[1];
        if (hex) allowed.add(hex.toLowerCase());
      }
      return allowed;
    } catch {
      return allowed;
    }
  }
  for (const line of raw.split(/\r?\n/u)) {
    const clean = line.trim();
    if (!clean || clean.startsWith("#")) continue;
    const match = LINE_ALLOW.exec(clean);
    if (match && match[2].trim()) allowed.add(match[1].toLowerCase());
  }
  return allowed;
}

/**
 * Load `.workit/security-allow` STRICTLY from the committed git revision `rev`.
 * Never reads from the working tree or index.
 */
function loadBaseAllowlist(repoRoot: string, rev: string | null): Set<string> {
  if (!rev) return new Set<string>();
  const content = fileAt(repoRoot, rev, SECURITY_ALLOW_PATH);
  return content === null ? new Set<string>() : parseSecurityAllow(content);
}

function scanEntries(
  repoRoot: string,
  raw: readonly RawEntry[],
  allowlist: ReadonlySet<string>,
  started: number,
): SecretScanResult {
  const entries = raw.filter((entry) => REGULAR.has(entry.newMode));
  const blobIds = entries
    .flatMap((entry) => [
      ABSENT.test(entry.oldMode) || !REGULAR.has(entry.oldMode) ? null : entry.oldBlob,
      entry.newBlob,
    ])
    .filter((id): id is string => id !== null && !ABSENT.test(id));
  const blobs = blobIds.length > 0 ? readBlobs(repoRoot, blobIds) : new Map<string, Buffer>();
  if (!blobs)
    return {
      status: "unavailable",
      hits: [],
      suppressed: 0,
      files: 0,
      durationMs: Math.round(performance.now() - started),
    };

  const hits: SecretDiffHit[] = [];
  let suppressed = 0;
  let files = 0;

  for (const entry of entries) {
    const rel = toPosix(entry.path);
    const afterBuf = blobs.get(entry.newBlob);
    if (!afterBuf || afterBuf.length > MAX_FILE_BYTES || afterBuf.includes(0)) continue;
    const after = afterBuf.toString("utf8").replaceAll("\r\n", "\n");
    const afterLines = after.split("\n");

    const beforeBuf =
      ABSENT.test(entry.oldMode) || !REGULAR.has(entry.oldMode)
        ? null
        : (blobs.get(entry.oldBlob) ?? null);
    let added: Set<number> | "all";
    if (!beforeBuf || beforeBuf.includes(0)) {
      added = "all";
    } else {
      const before = beforeBuf.toString("utf8").replaceAll("\r\n", "\n");
      const addedList = changedLines(before.split("\n"), afterLines).added;
      if (addedList.length === 0) continue;
      added = new Set(addedList);
    }

    files += 1;
    const matches = findProviderSecrets(after);
    for (const match of matches) {
      let touched = added === "all";
      if (!touched && added !== "all") {
        for (let line = match.line; line <= match.endLine; line += 1) {
          if (added.has(line)) {
            touched = true;
            break;
          }
        }
      }
      if (!touched) continue;
      const lineText = afterLines.slice(match.line - 1, match.endLine).join("\n");
      const fingerprint = fingerprintOf(match.rule, rel, lineText);
      if (allowlist.has(fingerprint)) {
        suppressed += 1;
        continue;
      }
      hits.push({
        file: rel,
        line: match.line,
        rule: match.rule,
        kind: match.kind,
        fingerprint,
      });
    }
  }

  hits.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule),
  );
  return {
    status: hits.length > 0 ? "blocked" : "clean",
    hits,
    suppressed,
    files,
    durationMs: Math.round(performance.now() - started),
  };
}

/**
 * Scan added lines of staged files before `workit git commit`.
 * Allowlist `.workit/security-allow` is read strictly from `HEAD`.
 */
export function scanStagedSecrets(
  cwd: string,
  options: { paths?: readonly string[]; env?: NodeJS.ProcessEnv } = {},
): SecretScanResult {
  const started = performance.now();
  const repoRoot = worktreeTop(cwd);
  if (!repoRoot)
    return {
      status: "unavailable",
      hits: [],
      suppressed: 0,
      files: 0,
      durationMs: Math.round(performance.now() - started),
    };
  const head = headSha(repoRoot);
  const raw = diffCachedRaw(cwd, head, options);
  if (!raw)
    return {
      status: "unavailable",
      hits: [],
      suppressed: 0,
      files: 0,
      durationMs: Math.round(performance.now() - started),
    };
  const allowlist = loadBaseAllowlist(repoRoot, head);
  return scanEntries(repoRoot, raw, allowlist, started);
}

/**
 * Scan added lines of `fork..HEAD` before `workit pr create`.
 * Allowlist `.workit/security-allow` is read strictly from the base revision
 * (`baseRev ?? fork`), never from `HEAD` or the working tree.
 */
export function scanDiffSecrets(
  cwd: string,
  fork: string | null,
  baseRev: string | null,
): SecretScanResult {
  const started = performance.now();
  if (!fork)
    return {
      status: "unavailable",
      hits: [],
      suppressed: 0,
      files: 0,
      durationMs: Math.round(performance.now() - started),
    };
  const repoRoot = worktreeTop(cwd);
  if (!repoRoot)
    return {
      status: "unavailable",
      hits: [],
      suppressed: 0,
      files: 0,
      durationMs: Math.round(performance.now() - started),
    };
  const raw = diffRaw(repoRoot, fork, "HEAD");
  if (!raw)
    return {
      status: "unavailable",
      hits: [],
      suppressed: 0,
      files: 0,
      durationMs: Math.round(performance.now() - started),
    };
  const allowlist = loadBaseAllowlist(repoRoot, baseRev ?? fork);
  return scanEntries(repoRoot, raw, allowlist, started);
}

/** Format a blocking secret scan refusal naming file, line, kind and fingerprint — NEVER the value. */
export function formatSecretDiffRefusal(
  result: SecretScanResult,
  context: "commit" | "pr",
): { error: string; unblock: string } {
  const shown = result.hits
    .slice(0, MAX_SHOWN)
    .map((hit) => `${hit.file}:${hit.line} (${hit.kind})`)
    .join("; ");
  const extra = result.hits.length > MAX_SHOWN ? `; +${result.hits.length - MAX_SHOWN} more` : "";
  const what =
    context === "commit" ? "nothing was committed; staged diff" : "opened nothing; branch diff";
  const first = result.hits[0];
  const baseHint =
    context === "commit"
      ? "on HEAD (committed before this change)"
      : "on the PR base branch (never in the PR itself)";
  return {
    error: `secret_in_diff: ${what} adds a secret: ${shown}${extra}`,
    unblock: first
      ? `remove the secret from the file (and rotate it if it was real), or replace it with a stand-in such as <token>. For a verified non-secret, add "${first.fingerprint} <reason>" to ${SECURITY_ALLOW_PATH} ${baseHint}`
      : "remove the secret from the file (and rotate it if it was real), or replace it with a stand-in such as <token>",
  };
}
