// Diff-based test-kind guidance and cheap-fact checks (#1247).
//
// Classifies a PR diff (or a fanout slice's scope/branch/goal) by the kind of
// code changed and names the test recipe it needs:
//   - parsing            -> generated cases compared with a real parser
//   - state-order        -> exhaustive or model checking
//   - host-events        -> a captured real payload through the registered entry point
//   - cleanup-locks      -> crash and race cases
//   - bug-fix            -> a test seen failing first (red check before green in ledger)
//
// Warn-first policy: `pr create` emits concise advisory/warning lines (never
// blocking) and stays 100% silent on ordinary PRs and on `fix:` PRs that
// recorded a failing check before a passing check and changed a test file.
import { changedLines } from "./policy/line-diff";
import { concurrencyDiffSignals } from "./policy/signals";
import { diffRaw, readBlobs, worktreeTop } from "../git/rev";
import { checksOnBranch } from "../ledger-queries";

type TestKindId = "parsing" | "state-order" | "host-events" | "cleanup-locks" | "bug-fix";

export type TestKindRecipe = {
  kind: TestKindId;
  label: string;
  recipe: string;
  evidence: string[];
};

type BugFixFact = {
  isBugFix: boolean;
  sawRed: boolean;
  sawGreen: boolean;
  redBeforeGreen: boolean;
};

type PrTestGuidance = {
  kinds: TestKindRecipe[];
  testFilesChanged: string[];
  bugFix: BugFixFact;
  warnings: string[];
  notes: string[];
};

const RECIPES: Record<TestKindId, { label: string; recipe: string }> = {
  parsing: {
    label: "parsing",
    recipe: "generated cases compared with a real parser",
  },
  "state-order": {
    label: "state and order of events",
    recipe: "exhaustive or model checking",
  },
  "host-events": {
    label: "host events",
    recipe: "a captured real payload through the registered entry point",
  },
  "cleanup-locks": {
    label: "cleanup and locks",
    recipe: "crash and race cases",
  },
  "bug-fix": {
    label: "bug fix",
    recipe: "a test seen failing first",
  },
};

const ABSENT = /^0+$/u;
const REGULAR = new Set(["100644", "100755"]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;

const TEST_FILE =
  /(?:^|\/)(?:test|tests|__tests__|spec|specs)\/|\.(?:test|spec)\.[^./]+$|_test\.[^./]+$/iu;
const DOC_OR_META =
  /\.(?:md|mdx|rst|adoc|txt|json|lock|ya?ml|toml|svg|png|webp|jpg|jpeg|gif|ico|css|scss|map)$/iu;

const PARSING_PATH =
  /(?:^|\/|[-_])(?:parse|parser|lex|lexer|tokenize|tokenizer|grammar|ast|args|workflow-edit|frontmatter)[^/]*\.[^/]+$/iu;
const PARSING_CODE =
  /\b(?:function\s+(?:parse|lex|tokenize)[A-Za-z0-9_]*|(?:const|let)\s+(?:parse|lex|tokenize)[A-Za-z0-9_]*\s*=)/u;

const STATE_ORDER_PATH =
  /(?:^|\/|[-_])(?:state[-_]?machine|fsm|scheduler|transition|readiness|lifecycle|spool|drain|retry|backoff|queue|machine)[^/]*\.[^/]+$/iu;

const HOST_EVENTS_PATH =
  /(?:^|\/)(?:hooks?|adapters?|events?|webhooks?)\/|(?:^|\/|[-_])(?:hook|adapter|event-handler|plugin|webhook)[^/]*\.[^/]+$|^packages\/workit-(?:claude-code|opencode|codex|antigravity)\//iu;
const HOST_EVENTS_CODE =
  /\b(?:PreToolUse|PostToolUse|SessionStart|SubagentStart|PreCompact|permission\.evaluate|hook_event_name|dispatchHook|handleHook)\b/u;

const CLEANUP_LOCKS_PATH =
  /(?:^|\/|[-_])(?:cleanup|gc|lock|lease|reap|flock|mutex|atomic|trash|prune|procs?)[^/]*\.[^/]+$/iu;
const CLEANUP_LOCKS_CODE =
  /\b(?:O_EXCL|flock|withLock|withOwnedLock|withLedgerLock|writeFileAtomic|rmSync|unlinkSync|SIGTERM|SIGKILL)\b|\.reclaim\b/u;

const FIX_TITLE = /^fix(?:\([^)]*\))?!?:/iu;
const FIX_BRANCH = /^(?:fix|bugfix|hotfix)\//iu;
const FIX_GOAL = /\b(?:fix|bug|regression|broken|crash(?:es|ing)?)\b/iu;

const toPosix = (file: string): string => file.replaceAll("\\", "/").replace(/^\.\//u, "");

const isTestFile = (rel: string): boolean => TEST_FILE.test(rel);
const isNonCodeFile = (rel: string): boolean => isTestFile(rel) || DOC_OR_META.test(rel);

const summarizeEvidence = (items: readonly string[]): string => {
  const unique = [...new Set(items)];
  if (unique.length <= 2) return unique.join(", ");
  return `${unique.slice(0, 2).join(", ")} (+${unique.length - 2} more)`;
};

/** Inspect the ledger on `branch` for whether a failing check preceded a passing check. */
function checkRedBeforeGreen(cwd: string, branch: string | null): BugFixFact {
  if (!branch) return { isBugFix: true, sawRed: false, sawGreen: false, redBeforeGreen: false };
  const read = checksOnBranch(cwd, branch);
  if (!read.ok) return { isBugFix: true, sawRed: false, sawGreen: false, redBeforeGreen: false };
  const rows = read.value;
  const firstRed = rows.findIndex((row) => row.result === "failed");
  const lastGreen = rows.findLastIndex((row) => row.result === "passed");
  const sawRed = firstRed >= 0;
  const sawGreen = lastGreen >= 0;
  return {
    isBugFix: true,
    sawRed,
    sawGreen,
    redBeforeGreen: sawRed && sawGreen && firstRed < lastGreen,
  };
}

/**
 * Classify a PR diff (`fork..HEAD`) into the test-kind recipes it needs and
 * run cheap fact checks (changed test files, and for `fix:` PRs whether a
 * failing check preceded a passing check in the ledger).
 *
 * Returns `null` when no test kind applies so ordinary PRs see zero noise.
 */
export function prTestGuidance(
  cwd: string,
  input: {
    fork: string | null;
    title: string;
    branch: string | null;
  },
): PrTestGuidance | null {
  if (!input.fork) return null;
  const repoRoot = worktreeTop(cwd);
  if (!repoRoot) return null;
  const raw = diffRaw(repoRoot, input.fork, "HEAD");
  if (!raw) return null;

  const testFilesChanged: string[] = [];
  const codeEntries = [];
  for (const entry of raw) {
    const rel = toPosix(entry.path);
    if (isTestFile(rel)) {
      testFilesChanged.push(rel);
      continue;
    }
    if (isNonCodeFile(rel)) continue;
    if (!REGULAR.has(entry.newMode) && !REGULAR.has(entry.oldMode)) continue;
    codeEntries.push({ entry, rel });
  }

  const evidence = new Map<TestKindId, string[]>();
  const addEvidence = (kind: TestKindId, item: string) => {
    const list = evidence.get(kind) ?? [];
    if (!list.includes(item)) list.push(item);
    evidence.set(kind, list);
  };

  if (codeEntries.length > 0) {
    const blobIds = codeEntries
      .flatMap(({ entry }) => [
        ABSENT.test(entry.oldMode) || !REGULAR.has(entry.oldMode) ? null : entry.oldBlob,
        ABSENT.test(entry.newMode) || !REGULAR.has(entry.newMode) ? null : entry.newBlob,
      ])
      .filter((id): id is string => id !== null && !ABSENT.test(id));
    const blobs = blobIds.length > 0 ? readBlobs(repoRoot, blobIds) : new Map<string, Buffer>();

    for (const { entry, rel } of codeEntries) {
      if (PARSING_PATH.test(rel)) addEvidence("parsing", rel);
      if (STATE_ORDER_PATH.test(rel)) addEvidence("state-order", rel);
      if (HOST_EVENTS_PATH.test(rel)) addEvidence("host-events", rel);
      if (CLEANUP_LOCKS_PATH.test(rel)) addEvidence("cleanup-locks", rel);

      if (!blobs) continue;
      const afterBuf =
        ABSENT.test(entry.newMode) || !REGULAR.has(entry.newMode)
          ? null
          : (blobs.get(entry.newBlob) ?? null);
      if (!afterBuf || afterBuf.length > MAX_FILE_BYTES || afterBuf.includes(0)) continue;
      const after = afterBuf.toString("utf8").replaceAll("\r\n", "\n");
      const beforeBuf =
        ABSENT.test(entry.oldMode) || !REGULAR.has(entry.oldMode)
          ? null
          : (blobs.get(entry.oldBlob) ?? null);
      const before =
        beforeBuf && beforeBuf.length <= MAX_FILE_BYTES && !beforeBuf.includes(0)
          ? beforeBuf.toString("utf8").replaceAll("\r\n", "\n")
          : "";

      const addedLineNumbers = before
        ? changedLines(before.split("\n"), after.split("\n")).added
        : after.split("\n").map((_, idx) => idx + 1);
      if (addedLineNumbers.length > 0) {
        const lines = after.split("\n");
        const addedText = addedLineNumbers.map((n) => lines[n - 1] ?? "").join("\n");
        if (PARSING_CODE.test(addedText)) addEvidence("parsing", rel);
        if (HOST_EVENTS_CODE.test(addedText)) addEvidence("host-events", rel);
        if (CLEANUP_LOCKS_CODE.test(addedText)) addEvidence("cleanup-locks", rel);
      }

      const concurrency = concurrencyDiffSignals(rel, before, after);
      if (!concurrency.unread && concurrency.score > 0) {
        if (
          concurrency.families.includes("state_machine") ||
          concurrency.families.includes("queues") ||
          concurrency.score >= 2
        ) {
          addEvidence("state-order", rel);
        }
        if (concurrency.families.includes("locks") || concurrency.families.includes("toctou")) {
          addEvidence("cleanup-locks", rel);
        }
      }
    }
  }

  const isBugFix = FIX_TITLE.test(input.title.trim()) || FIX_BRANCH.test(input.branch ?? "");
  if (isBugFix) {
    addEvidence(
      "bug-fix",
      FIX_TITLE.test(input.title.trim()) ? "fix: PR title" : (input.branch ?? "fix branch"),
    );
  }

  if (evidence.size === 0) return null;

  const bugFix: BugFixFact = isBugFix
    ? checkRedBeforeGreen(cwd, input.branch)
    : { isBugFix: false, sawRed: false, sawGreen: false, redBeforeGreen: false };

  const order: TestKindId[] = ["parsing", "state-order", "host-events", "cleanup-locks", "bug-fix"];
  const kinds: TestKindRecipe[] = [];
  for (const kind of order) {
    const items = evidence.get(kind);
    if (!items || items.length === 0) continue;
    kinds.push({
      kind,
      label: RECIPES[kind].label,
      recipe: RECIPES[kind].recipe,
      evidence: items,
    });
  }

  const warnings: string[] = [];
  const notes: string[] = [];
  const testFact =
    testFilesChanged.length > 0
      ? `test file(s) changed: ${summarizeEvidence(testFilesChanged)}`
      : "no test file changed in this diff";

  for (const item of kinds) {
    if (item.kind === "bug-fix") {
      if (!bugFix.sawRed) {
        warnings.push(
          `test-kind: bug fix needs ${item.recipe}, but no failing check run was recorded in the ledger on this branch (${testFact})`,
        );
      } else if (!bugFix.redBeforeGreen) {
        warnings.push(
          `test-kind: bug fix needs ${item.recipe}, but no passing check run followed the failing check on this branch (${testFact})`,
        );
      } else if (testFilesChanged.length === 0) {
        warnings.push(
          `test-kind: bug fix recorded a failing check before green, but no test file changed in this diff`,
        );
      }
      continue;
    }
    const line = `test-kind: ${item.label} (${summarizeEvidence(item.evidence)}) -> ${item.recipe} (${testFact})`;
    if (testFilesChanged.length === 0) warnings.push(line);
    else notes.push(line);
  }

  return {
    kinds,
    testFilesChanged: testFilesChanged.toSorted(),
    bugFix,
    warnings,
    notes,
  };
}

/**
 * Lightweight test-kind classification for a `workit fanout brief` slice based
 * on its SCOPE paths, branch name, and goal. Returns `[]` for ordinary slices.
 */
export function sliceTestGuidance(input: {
  scope: readonly string[];
  branch: string;
  goal: string;
}): TestKindRecipe[] {
  const evidence = new Map<TestKindId, string[]>();
  const add = (kind: TestKindId, item: string) => {
    const list = evidence.get(kind) ?? [];
    if (!list.includes(item)) list.push(item);
    evidence.set(kind, list);
  };

  for (const raw of input.scope) {
    const rel = toPosix(raw);
    if (isTestFile(rel) || DOC_OR_META.test(rel)) continue;
    if (PARSING_PATH.test(rel)) add("parsing", rel);
    if (STATE_ORDER_PATH.test(rel)) add("state-order", rel);
    if (HOST_EVENTS_PATH.test(rel)) add("host-events", rel);
    if (CLEANUP_LOCKS_PATH.test(rel)) add("cleanup-locks", rel);
  }
  if (FIX_BRANCH.test(input.branch) || FIX_GOAL.test(input.goal)) {
    add("bug-fix", FIX_BRANCH.test(input.branch) ? input.branch : "goal");
  }

  const order: TestKindId[] = ["parsing", "state-order", "host-events", "cleanup-locks", "bug-fix"];
  const out: TestKindRecipe[] = [];
  for (const kind of order) {
    const items = evidence.get(kind);
    if (!items || items.length === 0) continue;
    out.push({
      kind,
      label: RECIPES[kind].label,
      recipe: RECIPES[kind].recipe,
      evidence: items,
    });
  }
  return out;
}

/** Concise `VERIFY:` sub-line naming the recommended test kind(s) for a fanout slice. */
export function formatSliceTestKindLine(kinds: readonly TestKindRecipe[]): string | null {
  if (kinds.length === 0) return null;
  const parts = kinds.map((item) => `${item.label} -> ${item.recipe}`);
  return `  test-kind: ${parts.join("; ")}`;
}

/** Concise verifier-checklist clause for `verifier SPAWN` when a slice matches special test kinds. */
export function formatVerifierTestKindClause(kinds: readonly TestKindRecipe[]): string | null {
  if (kinds.length === 0) return null;
  const parts = kinds.map((item) => `${item.label} (${item.recipe})`);
  return `verify test kind: ${parts.join("; ")}`;
}
