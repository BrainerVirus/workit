// #1442: reverse tail-reading (`readLedgerTail`, `tailListedRows`) and 30-day
// post-merge retention for `check` rows (`pruneLedgerChecks`, `workit gc`).
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import {
  appendObserved,
  checkVerdicts,
  ledgerPath,
  readLedger,
  sealed,
  type LedgerResult,
  type ReadRow,
  type StoredRow,
} from "@/packages/workit-core/src/ledger";
import {
  CHECK_RETENTION_DAYS,
  pruneLedgerChecks,
  pruneLedgerChecksAt,
  readLedgerTail,
} from "@/packages/workit-core/src/ledger-file";
import {
  branchRecorded,
  checksAt,
  listedRows,
  newestCheckOnTree,
  releaseRows,
  tailListedRows,
  verdictRows,
} from "@/packages/workit-core/src/ledger-queries";

setDefaultTimeout(30_000);

const DAY = 86_400_000;
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const okValue = <T>(result: LedgerResult<T>): T => {
  if (!result.ok) throw new Error(result.error);
  return result.value;
};

const git = (cwd: string, ...args: string[]): string => {
  const run = spawnSync(
    "git",
    [
      "-c",
      "user.email=t@example.invalid",
      "-c",
      "user.name=t",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] },
  );
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
};

const makeRepo = (): { root: string; file: string; head: string } => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wk-ledger-1442-"));
  dirs.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-q", "--allow-empty", "-m", "base");
  git(root, "switch", "-q", "-c", "feature/active");
  fs.writeFileSync(path.join(root, "app.ts"), "export const x = 1;\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "active work");
  const head = git(root, "rev-parse", "HEAD");
  const file = okValue(ledgerPath(root));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return { root, file, head };
};

const settle = (file: string): void => {
  const past = new Date(Date.now() - 5_000);
  fs.utimesSync(file, past, past);
};

const stripMeta = ({
  seq: _s,
  superseded: _d,
  supersedeIgnored: _i,
  integrity: _c,
  integrityReason: _r,
  ...row
}: ReadRow): StoredRow => row;

const runCli = async (cwd: string, argv: string[], extraEnv: Record<string, string> = {}) => {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    cwd,
    env: {
      ...process.env,
      WORKIT_SESSION_ID: "lead-session",
      WORKIT_WORKSPACE_ROOT: "",
      WORKIT_STATE_DIR: path.join(cwd, ".git", "wk-state"),
      ...extraEnv,
    },
    stdout: (chunk) => void (stdout += chunk),
    stderr: (chunk) => void (stderr += chunk),
  });
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

// ---------------------------------------------------------------------------
// readLedgerTail & tailListedRows

test("Given a multi-chunk ledger with UTF-8 multi-byte chars across chunk boundaries, blank lines, corrupt lines, and JSON escapes, When readLedgerTail reads from EOF, Then it matches readLedger().rows.slice(-N) exactly", () => {
  const { root, file } = makeRepo();
  const baseMs = Date.now() - 10 * DAY;
  let prev: string | null = null;
  const lines: string[] = [];
  const add = (id: string, row: Record<string, unknown>, offsetMs: number) => {
    const { line } = sealed(
      {
        actor: { host: "opencode", session: "lead", agentId: null },
        observer: "workit_cli",
        ...row,
      },
      id,
      new Date(baseMs + offsetMs).toISOString(),
      prev,
    );
    prev = line.trim();
    lines.push(prev);
  };

  // Build > 220 KB so multiple 64 KB reverse chunks are crossed, with multi-byte
  // UTF-8 sequences (é, 日本語, 🚀) landing across raw chunk boundaries.
  for (let i = 1; i <= 260; i += 1) {
    const branch = i % 5 === 0 ? "feature/café-🚀" : `feature/b-${i % 4}`;
    const type =
      i % 13 === 0
        ? "decision"
        : i % 17 === 0
          ? "release.started"
          : i % 19 === 0
            ? "person.seen"
            : "check";
    add(
      `row-${i}`,
      {
        type,
        branch,
        head: `${i.toString(16).padStart(8, "0")}${"a".repeat(32)}`,
        ...(i % 7 === 0 ? { pr: 42 } : {}),
        what: `note-${i}-${"日本語é🚀".repeat(55)}`,
        name: "test",
        result: "passed",
      },
      i * 1000,
    );
    if (i === 80) lines.push("", "   \t  ", '{"id":"torn', "[1,2,3]");
    if (i === 180) {
      lines.push(
        JSON.stringify({
          id: "esc-check",
          at: new Date(baseMs + i * 1000 + 500).toISOString(),
          type: "check",
          branch: "feature/x",
          actor: { host: "opencode", session: "lead", agentId: null },
        })
          .replace('"check"', '"\\u0063heck"')
          .replace('"feature/x"', '"feature\\/x"'),
      );
    }
  }
  fs.writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  settle(file);

  const whole = okValue(readLedger(root)).rows.map(stripMeta);
  const cold = () => {
    const at = new Date(fs.statSync(file).mtimeMs - 1_000);
    fs.utimesSync(file, at, at);
  };

  for (const limit of [1, 5, 50, whole.length + 10]) {
    cold();
    expect(okValue(readLedgerTail(file, { limit }))).toEqual(whole.slice(-limit));
  }
  cold();
  expect(okValue(readLedgerTail(file, { limit: 3, newestFirst: true }))).toEqual(
    whole.slice(-3).toReversed(),
  );
  cold();
  expect(okValue(readLedgerTail(file, { types: ["decision"], limit: 4 }))).toEqual(
    whole.filter((r) => r.type === "decision").slice(-4),
  );
  cold();
  expect(okValue(readLedgerTail(file, { excludeTypes: ["person.seen"], limit: 15 }))).toEqual(
    whole.filter((r) => r.type !== "person.seen").slice(-15),
  );
  cold();
  expect(okValue(readLedgerTail(file, { branch: "feature/café-🚀", limit: 6 }))).toEqual(
    whole.filter((r) => r.branch === "feature/café-🚀").slice(-6),
  );
  cold();
  expect(okValue(readLedgerTail(file, { branch: "feature/x", types: ["check"] }))).toEqual(
    whole.filter((r) => r.branch === "feature/x" && r.type === "check"),
  );
  cold();
  expect(okValue(readLedgerTail(file, { pr: 42, limit: 5 }))).toEqual(
    whole.filter((r) => r.pr === 42).slice(-5),
  );
  cold();
  expect(releaseRows(root)).toEqual(whole.filter((r) => r.type.startsWith("release.")));
  cold();
  expect(okValue(branchRecorded(root, "feature/café-🚀"))).toBe(true);
  cold();
  expect(okValue(branchRecorded(root, "feature/does-not-exist"))).toBe(false);
});

test("Given a >64KB ledger where a recent verdict is superseded and another is voided, When workit ledger list --last runs, Then tail-reading preserves superseded, voided, and exact row order", async () => {
  const { root, file, head } = makeRepo();
  const baseMs = Date.now() - 2 * DAY;
  let prev: string | null = null;
  const lines: string[] = [];
  const add = (id: string, row: Record<string, unknown>, offsetMs: number) => {
    const { line } = sealed(
      {
        actor: { host: "opencode", session: "lead", agentId: null },
        observer: "workit_cli",
        ...row,
      },
      id,
      new Date(baseMs + offsetMs).toISOString(),
      prev,
    );
    prev = line.trim();
    lines.push(prev);
  };

  // Push size well past 64 KB so tailListAt takes the reverse-tail path (not small-file selectRows).
  for (let i = 1; i <= 180; i += 1) {
    add(
      `pad-${i}`,
      {
        type: "check",
        branch: "feature/old",
        head: "1".repeat(40),
        name: "test",
        result: "passed",
        summary: "p".repeat(500),
      },
      i * 1000,
    );
  }
  const judge = { host: "opencode", session: "lead:verifier", agentId: "v1" };
  add(
    "v-first",
    {
      type: "verdict",
      actor: judge,
      observer: "agent_asserted",
      kind: "review",
      result: "failed",
      branch: "feature/active",
      head,
      base: "main",
      how: "first run",
    },
    200_000,
  );
  add(
    "v-second",
    {
      type: "verdict",
      actor: judge,
      observer: "agent_asserted",
      kind: "review",
      result: "verified",
      branch: "feature/active",
      head,
      base: "main",
      how: "second run",
      supersedes: "v-first",
    },
    201_000,
  );
  add(
    "void-1",
    {
      type: "verdict.voided",
      branch: "feature/active",
      target: "v-second",
      reason: "wrong branch",
    },
    202_000,
  );
  add(
    "dec-last",
    {
      type: "decision",
      branch: "feature/active",
      what: "final decision",
      why: "needed",
    },
    203_000,
  );
  fs.writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  settle(file);

  expect(fs.statSync(file).size).toBeGreaterThan(64 * 1024);

  const last1 = await runCli(root, ["ledger", "list", "--last", "1", "--json"]);
  expect(last1.code).toBe(0);
  expect(last1.json().data.rows.map((r: { id: string }) => r.id)).toEqual(["dec-last"]);

  const tail = okValue(tailListedRows(root, { last: 4 }));
  expect(tail.rows.map((r) => r.id)).toEqual(["v-first", "v-second", "void-1", "dec-last"]);
  expect(tail.rows[0].superseded).toBe(true);
  expect(tail.rows[1].superseded).toBe(false);
  expect(tail.voids.get("v-second")?.reason).toBe("wrong branch");

  const cliVerdicts = await runCli(root, ["ledger", "list", "--type", "verdict", "--last", "2"]);
  expect(cliVerdicts.code).toBe(0);
  expect(cliVerdicts.stdout).toContain("v-first");
  expect(cliVerdicts.stdout).toContain("(superseded)");
  expect(cliVerdicts.stdout).toContain("(voided: wrong branch)");
});

// ---------------------------------------------------------------------------
// 30-day post-merge retention for `check` rows

test("Given merged >30d checks alongside decisions, verdicts, unmerged/recent/trunk/reused/cited checks, When pruneLedgerChecks runs, Then only >30d merged checks go, chain stays intact, and gates still find recent checks", () => {
  const { root, file, head } = makeRepo();
  const now = Date.now();
  const judge = { host: "opencode", session: "lead:verifier", agentId: "v1" };
  let prev: string | null = null;
  const lines: string[] = [];

  const add = (id: string, row: Record<string, unknown>, atMs: number) => {
    const { line } = sealed(
      {
        actor: { host: "opencode", session: "lead", agentId: null },
        observer: "workit_cli",
        ...row,
      },
      id,
      new Date(atMs).toISOString(),
      prev,
    );
    prev = line.trim();
    lines.push(prev);
  };

  // Legacy (pre-chain) row at the top: must stay legacy and untouched.
  lines.push(
    JSON.stringify({
      v: 1,
      id: "legacy-dec",
      at: new Date(now - 90 * DAY).toISOString(),
      type: "decision",
      what: "legacy decision",
      branch: "main",
    }),
  );

  // Branch 1: merged 45 days ago via pr.merged -> checks before merge MUST be pruned.
  add(
    "chk-old-merged-1",
    {
      type: "check",
      branch: "feature/merged-old",
      head: "a".repeat(40),
      name: "test",
      result: "passed",
    },
    now - 50 * DAY,
  );
  add(
    "dec-old-merged",
    { type: "decision", branch: "feature/merged-old", what: "keep forever", why: "history" },
    now - 48 * DAY,
  );
  add(
    "chk-old-merged-2",
    {
      type: "check",
      branch: "feature/merged-old",
      head: "a".repeat(40),
      name: "lint",
      result: "passed",
    },
    now - 46 * DAY,
  );
  add(
    "verdict-old-merged",
    {
      type: "verdict",
      actor: judge,
      observer: "agent_asserted",
      kind: "review",
      result: "verified",
      branch: "feature/merged-old",
      head: "a".repeat(40),
      base: "main",
      how: "all green",
    },
    now - 46 * DAY + 1000,
  );
  add(
    "merge-old-1",
    { type: "pr.merged", branch: "feature/merged-old", head: "a".repeat(40), pr: 10, base: "main" },
    now - 45 * DAY,
  );

  // Branch 2: merged 40 days ago via pr.status state=merged -> check pruned.
  add(
    "chk-old-status-merged",
    {
      type: "check",
      branch: "feature/status-merged",
      head: "b".repeat(40),
      name: "test",
      result: "passed",
    },
    now - 42 * DAY,
  );
  add(
    "status-merged-2",
    {
      type: "pr.status",
      branch: "feature/status-merged",
      head: "b".repeat(40),
      pr: 11,
      state: "merged",
    },
    now - 40 * DAY,
  );

  // Branch 3: merged 35 days ago via delivery.verified expect=merged, THEN reused 2 days ago!
  // Pre-merge check (>30d) is pruned; post-merge reused-branch check MUST be kept!
  add(
    "chk-reused-before",
    {
      type: "check",
      branch: "feature/reused",
      head: "c".repeat(40),
      name: "test",
      result: "passed",
    },
    now - 38 * DAY,
  );
  add(
    "delivery-merged-3",
    { type: "delivery.verified", branch: "feature/reused", pr: 12, expect: "merged" },
    now - 35 * DAY,
  );
  add(
    "chk-reused-after",
    {
      type: "check",
      branch: "feature/reused",
      head: "d".repeat(40),
      name: "test",
      result: "passed",
    },
    now - 2 * DAY,
  );

  // Branch 4: check is 45 days old, BUT branch merged only 10 days ago (<= 30 days after merge) -> MUST KEEP!
  add(
    "chk-merged-recently",
    {
      type: "check",
      branch: "feature/merged-recent",
      head: "e".repeat(40),
      name: "test",
      result: "passed",
    },
    now - 45 * DAY,
  );
  add(
    "merge-recent-4",
    {
      type: "pr.merged",
      branch: "feature/merged-recent",
      head: "e".repeat(40),
      pr: 13,
      base: "main",
    },
    now - 10 * DAY,
  );

  // Branch 5: unmerged branch with a 60-day-old check -> MUST KEEP!
  add(
    "chk-unmerged-old",
    {
      type: "check",
      branch: "feature/unmerged",
      head: "f".repeat(40),
      name: "test",
      result: "passed",
    },
    now - 60 * DAY,
  );

  // Trunk branch (`main`) with a 60-day-old check -> MUST KEEP!
  add(
    "chk-trunk-old",
    { type: "check", branch: "main", head: "0".repeat(40), name: "test", result: "passed" },
    now - 60 * DAY,
  );

  // Old merged check explicitly cited by a recent active verdict -> MUST KEEP!
  add(
    "chk-cited-old",
    {
      type: "check",
      branch: "feature/merged-old",
      head: "a".repeat(40),
      name: "test",
      result: "passed",
    },
    now - 47 * DAY,
  );

  // Hand-appended unverified row after chain started: MUST remain unverified (never laundered!).
  lines.push(
    JSON.stringify({
      v: 1,
      id: "unverified-hand",
      at: new Date(now - 5 * DAY).toISOString(),
      type: "decision",
      what: "hand appended",
      branch: "feature/active",
    }),
  );

  // Active branch: recent check + passing verdict on current HEAD.
  add(
    "chk-active-recent",
    {
      type: "check",
      branch: "feature/active",
      head,
      tree: "tree-active",
      dirty: false,
      name: "test",
      result: "passed",
    },
    now - 1 * DAY,
  );
  add(
    "verdict-active",
    {
      type: "verdict",
      actor: judge,
      observer: "agent_asserted",
      kind: "review",
      result: "verified",
      branch: "feature/active",
      head,
      base: "main",
      how: "ran tests",
      evidenceRefs: ["chk-cited-old", "chk-active-recent"],
    },
    now - 12 * 3_600_000,
  );
  add(
    "handoff-keep",
    { type: "handoff", branch: "feature/active", head, next: "ship it", nextGiven: true },
    now - 6 * 3_600_000,
  );

  fs.writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  settle(file);

  const beforeBytes = fs.readFileSync(file, "utf8");
  const dry = okValue(pruneLedgerChecks(root, { dryRun: true, now }));
  expect(dry.dryRun).toBe(true);
  expect(dry.retentionDays).toBe(CHECK_RETENTION_DAYS);
  expect(dry.pruned).toBe(4);
  expect(fs.readFileSync(file, "utf8")).toBe(beforeBytes);

  const applied = okValue(pruneLedgerChecks(root, { dryRun: false, now }));
  expect(applied.dryRun).toBe(false);
  expect(applied.pruned).toBe(4);
  expect(applied.bytesAfter).toBeLessThan(applied.bytesBefore);

  // File permissions preserved (0600 on POSIX).
  if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);

  // Verify exact rows kept and pruned.
  const after = okValue(readLedger(root, { integrity: true }));
  const ids = new Set(after.rows.map((r) => r.id));
  for (const dropped of [
    "chk-old-merged-1",
    "chk-old-merged-2",
    "chk-old-status-merged",
    "chk-reused-before",
  ]) {
    expect(ids.has(dropped)).toBe(false);
  }
  for (const preserved of [
    "legacy-dec",
    "dec-old-merged",
    "verdict-old-merged",
    "merge-old-1",
    "status-merged-2",
    "delivery-merged-3",
    "chk-reused-after",
    "chk-merged-recently",
    "merge-recent-4",
    "chk-unmerged-old",
    "chk-trunk-old",
    "chk-cited-old",
    "unverified-hand",
    "chk-active-recent",
    "verdict-active",
    "handoff-keep",
  ]) {
    expect(ids.has(preserved)).toBe(true);
  }

  // Chain integrity: only the original hand-appended row is unverified (never laundered);
  // zero broken_link or hash_mismatch rows!
  expect(after.integrity?.legacy).toBe(1);
  expect(after.integrity?.unverified.map((r) => ({ id: r.id, reason: r.reason }))).toEqual([
    { id: "unverified-hand", reason: "unsigned" },
  ]);

  // Gates still find the recent check and accept the active branch's verdict.
  expect(okValue(checksAt(root, [head])).map((r) => r.id)).toEqual(["chk-active-recent"]);
  expect(okValue(newestCheckOnTree(root, "test", "tree-active", () => true))?.id).toBe(
    "chk-active-recent",
  );
  const verdictCheck = checkVerdicts(root, "feature/active", okValue(verdictRows(root)));
  expect(verdictCheck.accepted.accepted).toBe(true);
  expect(verdictCheck.accepted.verdict?.id).toBe("verdict-active");

  // Idempotent on second run: pruned === 0, file untouched.
  const second = okValue(pruneLedgerChecks(root, { dryRun: false, now }));
  expect(second.pruned).toBe(0);
  expect(second.bytesAfter).toBe(second.bytesBefore);
});

test("Given a ledger with >30d merged check rows, When workit gc --dry-run and workit gc run, Then gc reports and applies ledger check retention", async () => {
  const { root, file } = makeRepo();
  const now = Date.now();
  let prev: string | null = null;
  const lines: string[] = [];
  const add = (id: string, row: Record<string, unknown>, atMs: number) => {
    const { line } = sealed(
      {
        actor: { host: "opencode", session: "lead", agentId: null },
        observer: "workit_cli",
        ...row,
      },
      id,
      new Date(atMs).toISOString(),
      prev,
    );
    prev = line.trim();
    lines.push(prev);
  };
  add(
    "old-check",
    { type: "check", branch: "feature/done", head: "a".repeat(40), name: "test", result: "passed" },
    now - 45 * DAY,
  );
  add(
    "old-merge",
    { type: "pr.merged", branch: "feature/done", head: "a".repeat(40), pr: 99, base: "main" },
    now - 40 * DAY,
  );
  add(
    "keep-dec",
    { type: "decision", branch: "feature/done", what: "kept", why: "always" },
    now - 41 * DAY,
  );
  fs.writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });

  const dry = await runCli(root, ["gc", "--dry-run", "--json"]);
  expect(dry.code).toBe(0);
  expect(dry.json().data.ledgerChecks).toMatchObject({ dryRun: true, pruned: 1, kept: 2 });

  const apply = await runCli(root, ["gc", "--json"]);
  expect(apply.code).toBe(0);
  expect(apply.json().data.ledgerChecks).toMatchObject({ dryRun: false, pruned: 1, kept: 2 });

  const intact = await runCli(root, ["ledger", "verify-integrity", "--json"]);
  expect(intact.code).toBe(0);
  expect(intact.json().data.intact).toBe(true);
  expect(intact.json().data.unverified_rows).toEqual([]);
});

test("Given a missing or empty ledger file, When pruneLedgerChecksAt runs, Then it returns ok with zero pruned", () => {
  const { file } = makeRepo();
  expect(okValue(pruneLedgerChecksAt(file))).toMatchObject({ pruned: 0, kept: 0, bytesBefore: 0 });
  fs.writeFileSync(file, "", { mode: 0o600 });
  expect(okValue(pruneLedgerChecksAt(file))).toMatchObject({ pruned: 0, kept: 0, bytesBefore: 0 });
});

// ---------------------------------------------------------------------------
// Regression tests for review findings (blockers 1-2, major 3, minor 4)

test("Given a >30d merged signed check followed by an unsigned row, and a replayed duplicate check id, When pruneLedgerChecks runs, Then neither unsigned nor duplicate_id is laundered", () => {
  const { root, file } = makeRepo();
  const now = Date.now();
  let prev: string | null = null;
  const lines: string[] = [];
  const add = (id: string, row: Record<string, unknown>, atMs: number) => {
    const { line } = sealed(
      {
        actor: { host: "opencode", session: "lead", agentId: null },
        observer: "workit_cli",
        ...row,
      },
      id,
      new Date(atMs).toISOString(),
      prev,
    );
    prev = line.trim();
    lines.push(prev);
    return prev;
  };

  // First signed row in the file is an old merged check; it starts the chain.
  add(
    "chk-first-signed",
    { type: "check", branch: "feature/done", head: "a".repeat(40), name: "test", result: "passed" },
    now - 50 * DAY,
  );
  // Hand-appended unsigned row right after the first signed row -> unverified: unsigned.
  lines.push(
    JSON.stringify({
      v: 1,
      id: "hand-unsigned",
      at: new Date(now - 49 * DAY).toISOString(),
      type: "decision",
      what: "sneaky unsigned",
      branch: "feature/done",
    }),
  );
  // Second old merged check with a duplicate copy later -> second copy is unverified: duplicate_id.
  const dupLine = add(
    "chk-dup",
    { type: "check", branch: "feature/done", head: "a".repeat(40), name: "lint", result: "passed" },
    now - 48 * DAY,
  );
  lines.push(dupLine);
  // Third old merged check with no anchor/dup obligations -> SHOULD be pruned.
  add(
    "chk-prunable",
    {
      type: "check",
      branch: "feature/done",
      head: "a".repeat(40),
      name: "build",
      result: "passed",
    },
    now - 47 * DAY,
  );
  add(
    "merge-done",
    { type: "pr.merged", branch: "feature/done", head: "a".repeat(40), pr: 50, base: "main" },
    now - 40 * DAY,
  );

  fs.writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  settle(file);

  const before = okValue(readLedger(root, { integrity: true }));
  expect(before.integrity?.unverified.map((r) => ({ id: r.id, reason: r.reason }))).toEqual([
    { id: "hand-unsigned", reason: "unsigned" },
    { id: "chk-dup", reason: "duplicate_id" },
  ]);

  const result = okValue(pruneLedgerChecks(root, { dryRun: false, now }));
  expect(result.pruned).toBe(1);

  const after = okValue(readLedger(root, { integrity: true }));
  const ids = after.rows.map((r) => r.id);
  expect(ids).not.toContain("chk-prunable");
  expect(ids).toContain("chk-first-signed");
  expect(after.integrity?.legacy).toBe(0);
  expect(after.integrity?.unverified.map((r) => ({ id: r.id, reason: r.reason }))).toEqual([
    { id: "hand-unsigned", reason: "unsigned" },
    { id: "chk-dup", reason: "duplicate_id" },
  ]);
});

test("Given a concurrent write to the old inode during compaction rename and a stale-inode appendLine, When pruneLedgerChecks runs, Then no row is lost, no duplicate is written, and the hash chain stays intact", () => {
  const { root, file } = makeRepo();
  const now = Date.now();
  let prev: string | null = null;
  const lines: string[] = [];
  const add = (id: string, row: Record<string, unknown>, atMs: number) => {
    const { line } = sealed(
      {
        actor: { host: "opencode", session: "lead", agentId: null },
        observer: "workit_cli",
        ...row,
      },
      id,
      new Date(atMs).toISOString(),
      prev,
    );
    prev = line.trim();
    lines.push(prev);
  };
  add(
    "chk-old-1",
    { type: "check", branch: "feature/old", head: "a".repeat(40), name: "test", result: "passed" },
    now - 50 * DAY,
  );
  add(
    "merge-old-1",
    { type: "pr.merged", branch: "feature/old", head: "a".repeat(40), pr: 10, base: "main" },
    now - 40 * DAY,
  );
  fs.writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  settle(file);

  // Case 1 (POSIX): another writer opened the old inode before renameSync and
  // wrote a row into it right as renameSync completed; pruneLedgerChecks drains it.
  if (process.platform !== "win32") {
    const racingFd = fs.openSync(file, "a+", 0o600);
    const racingLine = sealed(
      {
        type: "decision",
        actor: { host: "opencode", session: "lead", agentId: null },
        observer: "workit_cli",
        branch: "feature/active",
        what: "raced with rename",
        why: "concurrent hook",
      },
      "race-during-rename",
      new Date(now).toISOString(),
      prev,
    ).line;
    // Trigger the concurrent old-inode write right inside `writeFileAtomic` (after
    // pre-write drain has run and while compaction is creating/renaming the temp file).
    const origOpen = fs.openSync;
    let raced = false;
    const spy = spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof origOpen>) => {
      const target = String(args[0]);
      if (!raced && target.endsWith(".tmp")) {
        raced = true;
        fs.writeSync(racingFd, `\n${racingLine}`);
      }
      return origOpen(...args);
    });
    try {
      const pruned = okValue(pruneLedgerChecks(root, { dryRun: false, now }));
      expect(pruned.pruned).toBe(1);
    } finally {
      spy.mockRestore();
      fs.closeSync(racingFd);
    }
    const after = okValue(readLedger(root, { integrity: true }));
    expect(after.rows.filter((r) => r.id === "race-during-rename")).toHaveLength(1);
    expect(after.integrity?.unverified).toEqual([]);
  }

  // Case 2: appendObserved runs while the ledger was swapped between openSync and writeSync;
  // stale-inode detection recovers it under the lock without losing or duplicating it.
  if (process.platform !== "win32") {
    const realFile = fs.realpathSync(file);
    const origWrite = fs.writeSync;
    let swapped = false;
    const spy = spyOn(fs, "writeSync").mockImplementation(((
      ...args: Parameters<typeof origWrite>
    ) => {
      const res = origWrite(...args);
      if (!swapped) {
        swapped = true;
        // Atomically replace `file` with a copy of its pre-write contents (new inode).
        const pre = fs.readFileSync(realFile, "utf8").split("\n").slice(0, -2).join("\n") + "\n";
        const tmp = `${realFile}.swap-test`;
        fs.writeFileSync(tmp, pre, { mode: 0o600 });
        fs.renameSync(tmp, realFile);
      }
      return res;
    }) as typeof origWrite);
    let appendedId = "";
    try {
      const written = okValue(
        appendObserved(root, {
          type: "decision",
          actor: { host: "opencode", session: "lead", agentId: null },
          branch: "feature/active",
          what: "recovered after inode swap",
          why: "concurrent compaction",
        }),
      );
      appendedId = String(written.id);
    } finally {
      spy.mockRestore();
    }
    const after = okValue(readLedger(root, { integrity: true }));
    expect(after.rows.filter((r) => r.id === appendedId)).toHaveLength(1);
    expect(after.integrity?.unverified).toEqual([]);
  }
});

test("Given a >64KB uncached ledger with valid, cross-window, self, backward, invalid-type, and missing-target supersedes, When tailListedRows runs, Then superseded and supersedeIgnored match listedRows exactly", () => {
  const { root, file, head } = makeRepo();
  const baseMs = Date.now() - 5 * DAY;
  let prev: string | null = null;
  const lines: string[] = [];
  const add = (id: string, row: Record<string, unknown>, offsetMs: number) => {
    const { line } = sealed(
      {
        actor: { host: "opencode", session: "lead", agentId: null },
        observer: "workit_cli",
        ...row,
      },
      id,
      new Date(baseMs + offsetMs).toISOString(),
      prev,
    );
    prev = line.trim();
    lines.push(prev);
  };

  // Early decision before the >64KB padding (cross-window supersede target).
  add(
    "dec-early",
    { type: "decision", branch: "feature/active", what: "early choice", why: "v1" },
    1_000,
  );
  for (let i = 1; i <= 180; i += 1) {
    add(
      `pad-${i}`,
      {
        type: "check",
        branch: "feature/old",
        head: "1".repeat(40),
        name: "test",
        result: "passed",
        summary: "x".repeat(500),
      },
      (i + 1) * 1_000,
    );
  }
  const judge = { host: "opencode", session: "lead:verifier", agentId: "v1" };
  // In-window valid supersede.
  add(
    "v-old",
    {
      type: "verdict",
      actor: judge,
      observer: "agent_asserted",
      kind: "review",
      result: "failed",
      branch: "feature/active",
      head,
      base: "main",
      how: "first",
    },
    200_000,
  );
  add(
    "v-new",
    {
      type: "verdict",
      actor: judge,
      observer: "agent_asserted",
      kind: "review",
      result: "verified",
      branch: "feature/active",
      head,
      base: "main",
      how: "second",
      supersedes: "v-old",
    },
    201_000,
  );
  // Self-supersede (must be ignored, must NOT mark itself superseded).
  add(
    "dec-self",
    {
      type: "decision",
      branch: "feature/active",
      what: "self",
      why: "bug",
      supersedes: "dec-self",
    },
    202_000,
  );
  // Backward supersede (targets a row that appears later -> must be ignored).
  add(
    "dec-back",
    {
      type: "decision",
      branch: "feature/active",
      what: "backward",
      why: "bug",
      supersedes: "dec-future",
    },
    203_000,
  );
  add(
    "dec-future",
    { type: "decision", branch: "feature/active", what: "later", why: "exists later" },
    204_000,
  );
  // Invalid-type supersede (decision targeting a verdict -> must be ignored).
  add(
    "dec-wrong-type",
    {
      type: "decision",
      branch: "feature/active",
      what: "wrong type",
      why: "bug",
      supersedes: "v-new",
    },
    205_000,
  );
  // Missing-target supersede -> must be ignored.
  add(
    "dec-missing",
    {
      type: "decision",
      branch: "feature/active",
      what: "missing target",
      why: "bug",
      supersedes: "does-not-exist",
    },
    206_000,
  );
  // Cross-window valid supersede (targets dec-early before the 64 KB padding -> must NOT be ignored).
  add(
    "dec-cross",
    {
      type: "decision",
      branch: "feature/active",
      what: "replaces early",
      why: "v2",
      supersedes: "dec-early",
    },
    207_000,
  );

  fs.writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  settle(file);
  expect(fs.statSync(file).size).toBeGreaterThan(64 * 1024);

  // Invalidate index cache so tailListedRows takes the cold >64KB reverse path.
  const cold = () => {
    const at = new Date(fs.statSync(file).mtimeMs - 1_000);
    fs.utimesSync(file, at, at);
  };

  cold();
  const tail = okValue(tailListedRows(root, { last: 8 })).rows;
  cold();
  const full = okValue(listedRows(root, { last: 8 })).rows;

  const shape = (rows: readonly ReadRow[]) =>
    rows.map(({ id, superseded, supersedeIgnored }) => ({ id, superseded, supersedeIgnored }));
  expect(shape(tail)).toEqual(shape(full));
  expect(shape(tail)).toEqual([
    { id: "v-old", superseded: true, supersedeIgnored: false },
    { id: "v-new", superseded: false, supersedeIgnored: false },
    { id: "dec-self", superseded: false, supersedeIgnored: true },
    { id: "dec-back", superseded: false, supersedeIgnored: true },
    { id: "dec-future", superseded: false, supersedeIgnored: false },
    { id: "dec-wrong-type", superseded: false, supersedeIgnored: true },
    { id: "dec-missing", superseded: false, supersedeIgnored: true },
    { id: "dec-cross", superseded: false, supersedeIgnored: false },
  ]);
});

test("Given an unreadable ledger path (non-regular file), When workit gc runs, Then gc succeeds and surfaces ledgerChecksError instead of silently returning null", async () => {
  const { root, file } = makeRepo();
  fs.mkdirSync(file, { recursive: true });

  const jsonRun = await runCli(root, ["gc", "--json"]);
  expect(jsonRun.code).toBe(0);
  expect(jsonRun.json().data.ledgerChecks).toBeNull();
  expect(jsonRun.json().data.ledgerChecksError).toContain("not a regular file");

  const humanRun = await runCli(root, ["gc"]);
  expect(humanRun.code).toBe(0);
  expect(humanRun.stdout).toContain("ledger checks: skipped (");
});
