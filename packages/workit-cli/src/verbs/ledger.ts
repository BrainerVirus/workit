// `workit ledger` (design §2.1 S13, D18): record and query the repo-wide run ledger.
//
//   workit ledger decision "<what>" --why "<why>" [--ref <path|url>…]
//   workit ledger decision "<what>" --by decider --why "<why>" [--view "<a decider's view>"]…
//                          # a tie-breaker agent's call: listed as (decider), never the
//                          # user's product-choice answer and never a verdict
//   workit ledger decision "<what>" --why "<the user's words>" --keep branch:<name>|worktree:<path>|proc:<id>…
//                          # the user's keep: cleanup at the end of work leaves
//                          # that branch, worktree or registered process (#835)
//   workit ledger ruling   "<what>" --why "<why>" --cost-if-wrong "<…>" [--ref …]
//   workit ledger risk     high|normal --why "<why>"   # raises the checked-out branch's lane to full;
//                          # normal takes that back, never below what the diff asks
//   workit ledger verdict  <result> --how "<method/evidence>" --head <commit judged> [--kind unit|live|perf|review]
//                          [--pr n|--branch b] [--base <ref>] [--surface ui|cli|api]
//                          [--evidence <ref>…] [--capture <file>…] [--self]
//                          [--session <id> [--token <t>] | --as <role>]
//                          # an independent live verified verdict stores a
//                          # --capture (≤5 MB each, blobs/captures and store.db) or cites a
//                          # passing check run on the head with --evidence
//                          # (the evidence id `workit check` printed, or the
//                          # check's ledger row id)
//                          [--set <name>]   # also a set verdict (#891): every PR on this
//                                           # machine whose diff is the same accepts it
//   workit ledger verdict  [<branch>]                 # current + accepted verdicts
//   workit ledger list|show [--branch b] [--pr n] [--type t] [--last|--limit n]
//   workit ledger finding …                         # runs workit finding record|list|resolve
//   workit ledger check    [--pr n|--branch b]
//   workit ledger verify-integrity                    # rows outside the CLI's hash chain
//                          # both also import ledger.jsonl into store.db and
//                          # warn when that copy differs (reads stay on the JSONL)
//   workit ledger void <verdict id|#n> --reason "<why>"
//                          # the user, at a terminal, voids a verdict that is
//                          # wrong on its face (wrong repo or branch, #759); the
//                          # gates stop counting it. An agent shell is refused.
//   workit ledger standing add "<order>" | list | clear [<id>]  [--fanout <name>]
//                          # the lead's standing orders for a fanout's workers,
//                          # recorded only by the session that first made the
//                          # plan; `workit fanout brief` pastes those in force,
//                          # and running workers get each change on their next
//                          # hooked tool call (hooks/standing.ts)
//   workit ledger standing add --stop ["<note>"] | add --clear
//                          # the stop line: running workers stop and report;
//                          # --clear lifts it and keeps the other orders
//   workit ledger add decision|ruling|verdict …       # same as the bare forms
//
// Every write accepts --supersedes <id> (same type, same session only), plus
// --branch/--pr to key it. Verdicts are agent-asserted; the acting session is
// WORKIT_SESSION_ID or the host's own shell session (host-session.ts), and
// without one a verdict is refused unless it is --self (#505). `--session
// <id>` names the acting session explicitly; `--as <role>` mints a fresh one
// (`<session or host>:<role>:<random>`) for a verifier or reviewer subagent
// that shares its lead's environment. An independent verdict is refused
// unless its session is this shell's real host session or a host-derived
// child of it (`<lead>:<child>`, sessionClaimRefusal): a hand-minted
// `<lead>-v1` is a forged id. A `--session` verdict is recorded as
// `sessionSource: "flag"` and `ledger check` names it; `--session` equal to an
// author session is refused like the author. On a host, `--session` takes
// only an id a SubagentStart hook issued, with the `--token` (or
// WORKIT_SESSION_TOKEN) it gave that subagent; the row then carries
// `sessionBound: true`. A pass that is not --self names the commit it judged
// with --head (head_required, audit V1). Every recorded verdict prints what the gates read
// for its branch (accepted, or not and why). `--pr`
// must resolve to a branch through the CLI's own PR rows or the PR's head ref,
// asked of the remote (#1184); it is never guessed from other rows, and a
// read moves no ref. A `--pr` verdict is for this checkout's HEAD (or --head)
// and only while that is the PR's head. A verdict names a branch this
// repo has (branch_not_in_repo otherwise, #759), and a `--pr` verdict without
// `--branch` is refused while the checkout is on another branch.
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { proofOf, withProof } from "@workit-dev/core/src/core/pr-proof";
import { editPullRequest } from "@workit-dev/core/src/forge/pr-edit";
import { failure, success } from "@workit-dev/core/src/forge/types";
import { sessionRanOn } from "@workit-dev/core/src/core/ledger-model";
import { prStatusReport } from "@workit-dev/core/src/forge/report";
import {
  VERDICT_KINDS,
  VERDICT_RESULTS,
  VERDICT_SURFACES,
  actorFromEnv,
  appendObserved,
  authorVerdict,
  branchForPr,
  branchHead,
  branchScope,
  activeStanding,
  carryLabel,
  checkVerdicts,
  clearStanding,
  commitLine,
  liftStop,
  namedHead,
  passes,
  parseKeepTarget,
  recordDecision,
  recordRuling,
  recordStanding,
  recordVerdict,
  recordVerdictVoid,
  verdictToVoid,
  branchNotInRepo,
  verdictCheckouts,
  summarizeRow,
  supersedeAllowed,
  unboundRecovery,
  personVoidCommand,
  voidCommand,
  dirtyRunRemedy,
  type LedgerRead,
  type DecisionRow,
  type LedgerResult,
  type RecordContext,
  type VerdictRow,
} from "@workit-dev/core/src/ledger";
import { checkVerdictsCovered, type CoveredCheck } from "@workit-dev/core/src/verdict-cover";
import {
  derivedSession,
  recordSetVerdict,
  isSetVerdict,
  recordSetVoid,
  SET_NAME,
  SET_SESSION_UNBLOCK,
  setCoverLabel,
  setSessionError,
} from "@workit-dev/core/src/core/verdict-set";
import { planLeads, readFanout, selectFanout, type FanoutFile } from "@workit-dev/core/src/fanout";
import { confirmNotes } from "@workit-dev/core/src/catch-up-notes";
import { isCheckName, loadCheckConfig } from "@workit-dev/core/src/check-config";
import {
  currentBranch,
  diffRaw,
  headSha,
  mergeBase,
  resolveRef,
} from "@workit-dev/core/src/git/rev";
import {
  foreignHostSessionRefusal,
  issuedTokenMatches,
  namesOwnDerivedSession,
  sessionClaimRefusal,
} from "@workit-dev/core/src/host-session";
import {
  localCheckRows,
  preExistingNote,
  verdictEvidence,
  type CheckEvidenceDoc,
} from "@workit-dev/core/src/core/policy/check-evidence";
import { branchLane, JUDGE_TIERS } from "@workit-dev/core/src/core/policy/lane";
import { recordedCi } from "@workit-dev/core/src/core/policy/pr-lane";
import { planReview } from "@workit-dev/core/src/core/policy/review-plan";
import { keepDecisions, underKeeps } from "@workit-dev/core/src/core/cleanup";
import { keepProc, openProcs, unkeepProc } from "@workit-dev/core/src/core/procs";
import { readProc } from "@workit-dev/core/src/store/threads/procs";
import { checkLedgerCopy, type LedgerParity } from "@workit-dev/core/src/store/clone-db/ledger";
import {
  checkoutPrHead,
  fileUnder,
  localBranchesAt,
  readPrHead,
  standsTo,
  type PrHead,
} from "@workit-dev/core/src/forge/pr-branch";
import { defaultBase } from "@workit-dev/core/src/git/default-base";
import { closest } from "../help";
import { connect, forgeDeps, rulingUnblock } from "./forge-common";
import { agentMarker } from "./grant";
import { inlineAskSession } from "@workit-dev/core/src/approvals/ask-session";
import { consumeInlineAsk, INLINE_TICKET_ENV } from "@workit-dev/core/src/approvals/store";
import { VOID_ASK_HOST, verdictVoidAsk } from "@workit-dev/core/src/approvals/void-ask";
import { ensureImplicitTask } from "./implicit-task";
import { emit, fail, ok, type Io } from "../output";
import { askInWindow, type WindowAnswer } from "../person-window";
import { WINDOW_STEP, shellLine } from "@workit-dev/core/src/core/person-command";
import { ledgerKeys } from "@workit-dev/core/src/ledger-file";
import {
  branchRecorded,
  checksAt,
  pieceRows,
  rowNamed,
  standingRows,
  tailListedRows,
  verdictRows,
} from "@workit-dev/core/src/ledger-queries";

/** The registered process ids a decision's `--keep proc:<id>` names; an Error naming one the registry lacks. */
function keptProcs(io: Io, keep: string[]): string[] | Error {
  const ids = keep.flatMap((value) => {
    const parsed = parseKeepTarget(value, io.cwd);
    return parsed?.kind === "proc" ? [parsed.target] : [];
  });
  if (!ids.length) return [];
  const store = openProcs(io.env);
  try {
    const missing = ids.find((id) => !readProc(store, id));
    return missing ? new Error(`--keep proc:${missing}: no such registered process`) : ids;
  } finally {
    store.close();
  }
}

/** Mark each kept process in the registry with the decision that keeps it. */
function markKept(io: Io, ids: string[], decision: string): void {
  if (!ids.length) return;
  const store = openProcs(io.env);
  try {
    for (const id of ids) keepProc(store, id, `decision ${decision}`);
  } finally {
    store.close();
  }
}

/**
 * Lift the process keeps of the decision `superseded` names, except the ones
 * the new decision keeps again; returns the lifted process ids.
 */
function liftSuperseded(
  io: Io,
  superseded: string | undefined,
  keptAgain: readonly string[],
): string[] {
  const named = superseded ? rowNamed(io.cwd, superseded) : null;
  const target = named?.ok ? named.value : null;
  if (!target || !Array.isArray(target.keep)) return [];
  const again = new Set(keptAgain);
  const ids = target.keep.flatMap((value) => {
    const parsed = parseKeepTarget(String(value), io.cwd);
    return parsed?.kind === "proc" && !again.has(parsed.target) ? [parsed.target] : [];
  });
  if (!ids.length) return [];
  // Another live decision that still keeps a process takes over its keep.
  const live = keepDecisions(io.cwd);
  const store = openProcs(io.env);
  try {
    return ids.filter((id) => {
      const other = live.findLast((keep) => keep.kind === "proc" && keep.target === id);
      const ref = `decision ${target.id}`;
      if (!other) return unkeepProc(store, id, ref);
      if (readProc(store, id)?.keepRef === ref) keepProc(store, id, `decision ${other.decision}`);
      return false;
    });
  } finally {
    store.close();
  }
}

const USAGE =
  "workit ledger decision|ruling|risk|verdict|void|standing|list|check ... (workit help ledger for the grammar)";
const VOID_USAGE = 'workit ledger void <verdict id|#n> --reason "<why>" [--json]';
const STANDING_USAGE =
  'workit ledger standing add "<order>" | add --stop ["<note>"] | add --clear | list | clear [<id>]  [--fanout <name>] [--json]';

const OPTIONS = {
  why: { type: "string" },
  reason: { type: "string" },
  "cost-if-wrong": { type: "string" },
  ref: { type: "string", multiple: true },
  by: { type: "string" },
  view: { type: "string", multiple: true },
  keep: { type: "string", multiple: true },
  how: { type: "string" },
  kind: { type: "string" },
  surface: { type: "string" },
  evidence: { type: "string", multiple: true },
  capture: { type: "string", multiple: true },
  tier: { type: "string" },
  escalate: { type: "boolean" },
  self: { type: "boolean" },
  set: { type: "string" },
  branch: { type: "string" },
  head: { type: "string" },
  base: { type: "string" },
  pr: { type: "string" },
  type: { type: "string" },
  last: { type: "string" },
  limit: { type: "string" },
  supersedes: { type: "string" },
  session: { type: "string" },
  token: { type: "string" },
  as: { type: "string" },
  fanout: { type: "string" },
  stop: { type: "boolean" },
  clear: { type: "boolean" },
  json: { type: "boolean" },
} as const;

type Values = {
  why?: string;
  reason?: string;
  "cost-if-wrong"?: string;
  ref?: string[];
  by?: string;
  view?: string[];
  keep?: string[];
  how?: string;
  kind?: string;
  surface?: string;
  evidence?: string[];
  capture?: string[];
  tier?: string;
  model?: string;
  escalate?: boolean;
  self?: boolean;
  set?: string;
  branch?: string;
  head?: string;
  base?: string;
  pr?: string;
  type?: string;
  last?: string;
  limit?: string;
  supersedes?: string;
  session?: string;
  token?: string;
  as?: string;
  fanout?: string;
  stop?: boolean;
  clear?: boolean;
};

const SESSION_SAFE = /^[A-Za-z0-9_.:@/+-]{1,128}$/;
const ROLE_SAFE = /^[a-z][a-z0-9-]{0,31}$/;

type Acting = {
  actor: RecordContext["actor"];
  source: NonNullable<RecordContext["sessionSource"]>;
  derivedFrom?: string | null;
};

/**
 * The acting identity: --session, a fresh --as role id, else the environment.
 * An --as id remembers the session it was derived from: with none it is self,
 * and an author's derived id is refused like the author (D18).
 */
const actorFor = (io: Io, values: Values): Acting | Error => {
  const actor = actorFromEnv(io.env);
  if (values.session !== undefined && values.as !== undefined)
    return new Error("pass --session or --as, not both");
  // The environment's id meets the --session grammar too: a lookalike
  // (`lead:аgent` with a Cyrillic а) never records as another id (#975).
  if (values.session === undefined && actor.session !== null && !SESSION_SAFE.test(actor.session))
    return new Error(
      "WORKIT_SESSION_ID must be 1-128 characters of [A-Za-z0-9_.:@/+-] (ASCII, no spaces)",
    );
  if (values.session !== undefined) {
    if (!SESSION_SAFE.test(values.session))
      return new Error("--session must be 1-128 characters of [A-Za-z0-9_.:@/+-]");
    // The shell's own derived session named by hand is no override: act as the env.
    if (namesOwnDerivedSession(io.env, values.session)) return { actor, source: "env" };
    return { actor: { ...actor, session: values.session }, source: "flag" };
  }
  if (values.as !== undefined) {
    if (!ROLE_SAFE.test(values.as)) return new Error("--as takes a lowercase role, e.g. verifier");
    const prefix = (actor.session ?? actor.host).slice(0, 96);
    return {
      actor: {
        ...actor,
        session: `${prefix}:${values.as}:${randomBytes(4).toString("hex")}`,
      },
      source: "as",
      derivedFrom: actor.session,
    };
  }
  return { actor, source: "env" };
};

const NO_SESSION_ERROR =
  "no_session: this verdict cannot bind a host session (WORKIT_SESSION_ID is unset or empty and no --session was named), so it would be stored as a self verdict that no gate accepts; nothing was recorded";
const NO_SESSION_UNBLOCK =
  "a Claude Code verifier or reviewer passes exactly the `--session <lead>:<agent id> --token=<token>` its SubagentStart hook put in its context; none there means that hook did not bind it (check `workit doctor`: hook_runs lists SubagentStart, hook_issued_sessions passes), so the lead spawns a fresh workit:verifier or workit:reviewer. A likely cause on Claude Code and Codex: the PATH node is below Node 24 so every Workit hook is off (it prints `[workit] <host> hook unavailable: needs Node >=24` on stderr and never issues a session); run `workit doctor` and read the hook_node check, then install Node 24 or run `workit setup` from a Node 24 shell. On Codex and OpenCode record from the agent's own shell, where the host sets its session. The author records `--self` instead (never accepted as independent)";

/** The session a verdict claims to act as: an --as id is checked by the session it derives from. */
const claimedSession = (acting: Acting): string | null =>
  acting.source === "as" ? (acting.derivedFrom ?? null) : acting.actor.session;

const positiveInt = (value: string | undefined, flag: string): number | undefined | Error => {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0
    ? parsed
    : new Error(`${flag} must be a positive integer`);
};

const failed = (io: Io, result: Extract<LedgerResult<unknown>, { ok: false }>): number =>
  emit(io, fail(result.code, result.error, result.unblock ? { unblock: result.unblock } : {}));

const fromResult = <T>(io: Io, result: LedgerResult<T>, human: (value: T) => string): number =>
  result.ok ? emit(io, ok(result.value), human) : failed(io, result);

const usage = (io: Io, error: string): number =>
  emit(io, fail("invalid_input", error, { unblock: USAGE }));

const SUBCOMMANDS = [
  "decision",
  "ruling",
  "risk",
  "verdict",
  "standing",
  "list",
  "show",
  "check",
  "verify-integrity",
  "void",
];

/** Words a judge uses for a result that no spelling distance reaches (#1173). */
const RISK_USAGE = 'workit ledger risk high|normal --why "<why>"';

/**
 * The checked-out branch's risk as its people judge it (`policy.judged`, read
 * by policy/current-judgment.ts): `high` raises the review lane to full,
 * `normal` leaves it to the diff.
 */
function recordRisk(
  io: Io,
  actor: RecordContext["actor"],
  rest: readonly string[],
  why: string | undefined,
): number {
  const [riskTier] = rest;
  if (rest.length !== 1 || (riskTier !== "high" && riskTier !== "normal") || !why?.trim())
    return emit(
      io,
      fail("invalid_input", "ledger risk takes high or normal, and --why", { unblock: RISK_USAGE }),
    );
  const branch = currentBranch(io.cwd);
  if (!branch)
    return emit(
      io,
      fail("invalid_input", "HEAD is detached; a risk is recorded on a branch", {
        unblock: "git switch <branch>",
      }),
    );
  const row = appendObserved(io.cwd, {
    type: "policy.judged",
    actor,
    branch,
    head: headSha(io.cwd),
    judgment: { riskTier },
    why: why.trim(),
  });
  if (!row.ok) return failed(io, row);
  const { lane, reasons } = branchLane(io.cwd, {
    head: null,
    workingTree: true,
    judgment: { riskTier },
  });
  return emit(
    io,
    ok({ ...row.value, lane, reasons }),
    () => `recorded risk ${riskTier} on ${branch}: lane ${lane} (${reasons.join("; ")})`,
  );
}

const RESULT_WORDS: Readonly<Record<string, string>> = {
  rejected: "failed",
  approved: "verified",
  accepted: "verified",
};

const nearestResult = (word: string): string | null =>
  (Object.hasOwn(RESULT_WORDS, word) ? RESULT_WORDS[word] : null) ??
  closest(word.toLowerCase(), VERDICT_RESULTS);

/**
 * The error for a verdict value nothing takes, naming the nearest one that is
 * (#1173), or null. `ledger verdict <word>` alone reads branch <word>, so a
 * word is a misspelt result only with --how or when no such branch is known.
 */
function misspeltVerdict(cwd: string, values: Values, word: string | undefined): string | null {
  const known = (branch: string): boolean => {
    if (branchNotInRepo(cwd, branch) === null) return true;
    const recorded = branchRecorded(cwd, branch);
    return recorded.ok && recorded.value;
  };
  if (word !== undefined && !(VERDICT_RESULTS as readonly string[]).includes(word)) {
    const near = nearestResult(word);
    if (near && (values.how !== undefined || !known(word)))
      return `unknown verdict "${word}"; did you mean ${near}? (one of ${VERDICT_RESULTS.join("|")})`;
  }
  for (const [flag, value, valid] of [
    ["--kind", values.kind, VERDICT_KINDS],
    ["--surface", values.surface, VERDICT_SURFACES],
    ["--tier", values.tier, JUDGE_TIERS],
  ] as const) {
    if (value === undefined || (valid as readonly string[]).includes(value)) continue;
    const near = closest(value, valid);
    if (near) return `${flag} must be ${valid.join("|")} (got "${value}"; did you mean ${near}?)`;
  }
  return null;
}

/** The CLI observed a passing `workit check test` on the verdict's branch and clean head. */
const passedTestOn = (cwd: string, verdict: VerdictRow): boolean => {
  const runs = verdict.head ? checksAt(cwd, [verdict.head]) : null;
  return Boolean(
    runs?.ok &&
    runs.value.some(
      (row) =>
        row.observer === "workit_cli" &&
        row.name === "test" &&
        row.result === "passed" &&
        row.dirty !== true &&
        row.branch === verdict.branch,
    ),
  );
};

/** Prose by extension, agent-instruction Markdown included: nothing a test check could exercise. */
const PROSE = /\.(?:md|mdx|markdown|rst|adoc)$/iu;

/**
 * Whether a --self verdict should have a passing `workit check test` behind
 * it (#1012): not when the repository configures no `test` check and the
 * judged change is prose only. An unreadable config or change keeps the ask.
 */
const testCheckExpected = (cwd: string, verdict: VerdictRow): boolean => {
  const config = loadCheckConfig(cwd);
  if (config.error !== null || config.checks.some((check) => check.name === "test")) return true;
  const fork =
    verdict.baseSha && verdict.head ? mergeBase(cwd, verdict.baseSha, verdict.head) : null;
  const files = fork && verdict.head ? diffRaw(cwd, fork, verdict.head) : null;
  return !files?.length || !files.every((file) => PROSE.test(file.path));
};

const verdictLines = (check: CoveredCheck, cwd: string): string[] => {
  const lines = [
    `${check.branch} @ ${(check.head ?? "no commit").slice(0, 12)}: current: ${check.current.basis}${typeof check.current.verdict?.result === "string" ? ` (${check.current.verdict.result})` : ""}; ${check.accepted.accepted ? "accepted" : `not accepted (${check.accepted.reasons.join(", ")})`}; review: ${check.review}`,
  ];
  if (check.set) lines.push(`  covered by ${setCoverLabel(check.set)}`);
  else if (check.setNote) lines.push(`  set verdict: ${check.setNote}`);
  if (check.cover)
    lines.push(
      `  covered by stack verdict ${check.cover.verdictId} on ${check.cover.branch} @ ${check.cover.head.slice(0, 12)} (stack ${check.cover.stack})`,
    );
  for (const entry of check.verdicts)
    lines.push(
      `  ${entry.kind}: ${entry.carry ? carryLabel(entry.carry) : entry.basis}${entry.accepted ? ", accepted" : ` (${entry.reasons.join(", ")})`}  ${summarizeRow(entry.verdict).summary}`,
    );
  if (check.reverify)
    lines.push(
      `reverify: focused (${check.reverify.files.join(", ")}): re-check only the change since ${check.reverify.since.slice(0, 12)}`,
    );
  for (const warning of check.warnings) lines.push(`warning: ${warning}`);
  const failing = check.accepted.verdict?.id;
  if (check.accepted.reasons.includes("failing_verdict") && typeof failing === "string")
    lines.push(
      `void: only if ${failing} is wrong on its face (wrong repo or branch) and the user wants it, ${WINDOW_STEP}: ${personVoidCommand(failing, cwd)}`,
    );
  if (!check.accepted.accepted && check.accepted.reasons.includes("no_verdict"))
    lines.push(
      `next: workit ledger verdict verified|failed --head <commit judged> --how "<what you ran>" --branch ${check.branch}  # a non-author session records it`,
    );
  return lines;
};

/**
 * Why a just-recorded verdict is not the one its kind now reads, or null
 * when it is (a shadowed verdict was silently ignored before).
 */
const shadowedWhy = (cwd: string, row: VerdictRow): string | null => {
  const ledger = verdictRows(cwd);
  if (!ledger.ok || !row.branch) return null;
  const entry = checkVerdicts(cwd, row.branch, ledger.value).verdicts.find(
    (candidate) => candidate.kind === row.kind,
  );
  if (!entry || entry.verdict.id === row.id) return null;
  const effective = entry.verdict;
  if (effective.actor.session === row.actor.session) {
    // The same rule `--supersedes` applies on write and read (renames followed).
    const scope = branchScope(cwd, row.branch);
    const problem = supersedeAllowed(row, effective, (target) =>
      typeof target.at === "string"
        ? scope({
            branch: typeof target.branch === "string" ? target.branch : null,
            at: target.at,
          })
        : false,
    );
    const stands = `your ${String(effective.result)} verdict ${effective.id} on the same code still stands, so this ${row.result} verdict is not the one ${row.branch} reads`;
    return problem
      ? `${stands}; it cannot be superseded by this verdict (${problem})`
      : `${stands}; to replace it, re-record with --supersedes ${effective.id}`;
  }
  return `${row.branch} still reads verdict ${effective.id} (${String(effective.result)} by ${effective.actor.session ?? "no session"})${row.self ? ": a self verdict never displaces an independent one" : ""}`;
};

/** The warning a store.db ledger copy that differs from ledger.jsonl earns, or null. */
const copyWarning = (store: LedgerParity): string | null =>
  store.parity === "mismatch" && store.mismatch
    ? `store.db's ledger copy differs from ledger.jsonl at row #${store.mismatch.seq} (${store.mismatch.reason}); reads stay on ledger.jsonl and the next import rebuilds the copy`
    : null;

const copyLine = (store: LedgerParity): string =>
  store.parity === "unavailable"
    ? `store.db copy: not checked (${store.error})`
    : store.parity === "match"
      ? `store.db copy: ${store.jsonl_rows} row(s) match ledger.jsonl`
      : `warning: ${copyWarning(store) ?? "store.db's ledger copy differs from ledger.jsonl"}`;

const integrityLines = (data: {
  intact: boolean;
  chained: number;
  legacy: number;
  unverified_rows: NonNullable<LedgerRead["integrity"]>["unverified"];
  store: LedgerParity;
}): string[] => [
  ...(data.intact
    ? [
        `ledger intact: ${data.chained} chained row(s)${data.legacy ? `, ${data.legacy} from before the chain` : ""}`,
      ]
    : [
        `${data.unverified_rows.length} unverified row(s) (not written by the workit CLI, or changed afterwards):`,
        ...data.unverified_rows.map(
          (row) =>
            `  #${row.seq} ${row.id} ${row.type}${row.branch ? ` [${row.branch}]` : ""}: ${row.reason}`,
        ),
      ]),
  copyLine(data.store),
];

/**
 * The PR's branch by name: the remote's one branch at the PR's head, else what
 * the forge says (a fork's branch, or several at that commit). `flag` settles
 * it only when neither can.
 */
function prBranchName(
  io: Io,
  number: number,
  pr: PrHead,
  flag: string | undefined,
): LedgerResult<string> {
  const { branches } = pr;
  if (branches.length === 1) return { ok: true, value: branches[0] };
  const connected = connect(io);
  const meta = connected.ok ? connected.data.forge.prMeta(number) : null;
  if (meta?.ok && meta.data.headBranch) return { ok: true, value: meta.data.headBranch };
  if (flag !== undefined && (!branches.length || branches.includes(flag)))
    return { ok: true, value: flag };
  return {
    ok: false,
    code: "invalid_input",
    error: `cannot resolve PR ${number} to a branch: ${pr.remote} has its head at ${pr.head.slice(0, 12)}, where ${branches.length ? `several branches are (${branches.join(", ")})` : `no branch on ${pr.remote} is`}, and the forge could not be asked`,
    unblock: "add --branch <the PR's branch>",
  };
}

const notBranch = (pr: number, branch: string, flag: string): LedgerResult<never> => ({
  ok: false,
  code: "invalid_input",
  error: `PR ${pr} is branch ${branch}, not ${flag}`,
});

/**
 * The branch a command targets: --branch, else the branch --pr resolves to
 * (refused when unknown or when it disagrees with --branch), else HEAD's. The
 * remote is asked when no pr row names the branch; no ref here moves.
 */
function targetBranch(
  io: Io,
  branch: string | undefined,
  pr: number | undefined,
): LedgerResult<string | null> {
  if (pr === undefined) return { ok: true, value: branch ?? null };
  const known = branchForPr(io.cwd, pr);
  const named = (value: string): LedgerResult<string | null> =>
    branch !== undefined && branch !== value ? notBranch(pr, value, branch) : { ok: true, value };
  if (known.ok && known.source === "pr_row") return named(known.branch);
  const asked = readPrHead(io.cwd, pr);
  if (!asked.ok) {
    // A PR ref fetched earlier still names a branch when the remote cannot.
    if (known.ok) return named(known.branch);
    return {
      ok: false,
      code: "invalid_input",
      error: `cannot resolve PR ${pr} to a branch: ${known.reason === "ambiguous" ? `ambiguous (${known.candidates.join(", ")})` : `no workit pr row records it, and ${asked.error}`}`,
      unblock: asked.unblock,
    };
  }
  const name = prBranchName(io, pr, asked.pr, branch);
  if (name.ok) return named(name.value);
  const here = localBranchesAt(io.cwd, asked.pr.head);
  return here.length === 1 ? named(here[0]) : name;
}

/** The refusal of a read of PR `pr` whose `branch` this checkout lacks, with the fetch that gets it. */
function missingPrBranch(io: Io, pr: number, branch: string): ReturnType<typeof fail> | null {
  if (branchHead(io.cwd, branch) !== null) return null;
  const asked = readPrHead(io.cwd, pr);
  const remote = asked.ok ? asked.pr.remote : "origin";
  const source = asked.ok && !asked.pr.branches.includes(branch) ? asked.pr.ref : branch;
  return fail(
    "not_found",
    `PR ${pr} is branch ${branch}, which this checkout does not have; a read fetches nothing`,
    { unblock: `git fetch ${remote} ${source}:refs/remotes/origin/${branch}  # then retry` },
  );
}

type Judged = { branch: string; head: string; pr: PrHead };

/**
 * What a `--pr` verdict is recorded for: the commit that was judged, which is
 * this checkout's HEAD or --head, and only while it is the PR's head. The
 * branch is the PR's, whatever the local one is called, so the gate finds it.
 * Null without a remote: there is no PR head to hold the verdict to.
 */
function judgedPr(io: Io, values: Values, number: number): LedgerResult<Judged> | null {
  const asked = readPrHead(io.cwd, number);
  if (!asked.ok)
    return asked.reason === "no_remote"
      ? null
      : {
          ok: false,
          code: asked.reason === "unreachable" ? "unavailable" : "invalid_input",
          error: `a verdict on PR ${number} needs its current head: ${asked.error}; nothing was recorded`,
          unblock: asked.unblock,
        };
  const { pr } = asked;
  const wanted = values.head?.trim().toLowerCase();
  if (wanted !== undefined && !/^[0-9a-f]{4,64}$/u.test(wanted))
    return { ok: false, code: "invalid_input", error: `--head ${values.head} is not a commit id` };
  const judged = wanted === undefined ? headSha(io.cwd) : resolveRef(io.cwd, wanted);
  if (judged !== pr.head) {
    const said = wanted === undefined ? "this checkout stands on" : "the commit named by --head is";
    const at = judged ?? (wanted === undefined ? "no commit" : `${wanted}, not in this checkout`);
    const relation = judged
      ? standsTo(io.cwd, judged, pr, values.base ?? defaultBase(io.cwd))
      : "foreign";
    const shortAt = judged ? judged.slice(0, 12) : at;
    const now = `PR ${number} is at ${pr.head.slice(0, 12)} on ${pr.remote}`;
    const why = {
      older: `head_moved: ${now}, but ${said} ${shortAt}, an older commit of it`,
      ahead: `head_moved: ${now}, but ${said} ${shortAt}, which has commits the PR does not`,
      foreign: `pr_not_here: ${said} ${shortAt}, which is no commit of PR ${number}; ${now}`,
    }[relation];
    return {
      ok: false,
      code: "blocked",
      error: `${why}. A verdict binds only the commit that was judged, so nothing was recorded`,
      unblock:
        relation === "ahead"
          ? `workit git push  # so the PR has ${shortAt}, then record again; or judge what it has: ${checkoutPrHead(pr)}`
          : `${checkoutPrHead(pr)}  # judge ${pr.head.slice(0, 12)}, then record again`,
    };
  }
  const known = branchForPr(io.cwd, number);
  const name: LedgerResult<string> =
    known.ok && known.source === "pr_row"
      ? { ok: true, value: known.branch }
      : prBranchName(io, number, pr, values.branch);
  if (!name.ok) return name;
  if (values.branch !== undefined && values.branch !== name.value)
    return notBranch(number, name.value, values.branch);
  return { ok: true, value: { branch: name.value, head: judged, pr } };
}

/** What `--head` takes on a verdict: a commit id, never a name that moves with the branch. */
const COMMIT_ID = /^[0-9a-f]{7,64}$/u;

/** `12 min`, `3 h` or `5 days`: how long ago an epoch second was. */
const ago = (seconds: number): string => {
  const minutes = Math.max(0, Math.floor((Date.now() / 1000 - seconds) / 60));
  if (minutes < 120) return `${minutes} min`;
  return minutes < 2880 ? `${Math.floor(minutes / 60)} h` : `${Math.floor(minutes / 1440)} days`;
};

/** A verdict that does not say which commit it judged; no command here carries the tip, so none is pasted unread. */
function headRequired(io: Io, branch: string, tip: string | null): number {
  const shown = tip ? commitLine(io.cwd, tip) : null;
  return emit(
    io,
    fail(
      "invalid_input",
      `head_required: say which commit you judged${tip ? `; the tip of ${branch} is ${tip.slice(0, 12)}${shown ? ` ${JSON.stringify(shown.subject.slice(0, 72))}, landed ${ago(shown.at)} ago` : ""}` : ""}`,
      {
        unblock:
          "add --head <sha>, the id (7 or more characters) of the commit you read; if the tip moved since, the answer says what changed",
      },
    ),
  );
}

/** The refs a verdict borrows are given back however the command ends. */
export async function run(argv: string[], io: Io): Promise<number> {
  const filing: Held = { recorded: false, done: null, after: null };
  try {
    const code = await runLedger(argv, io, filing);
    filing.after?.();
    return code;
  } finally {
    filing.done?.(filing.recorded);
  }
}

type Held = {
  recorded: boolean;
  done: ((recorded: boolean) => void) | null;
  /** What waits until the answer is printed. */
  after: (() => void) | null;
};

async function runLedger(argv: string[], ioIn: Io, filing: Held): Promise<number> {
  let io = ioIn;
  const findingAt = argv[0] === "add" ? 1 : 0;
  if (argv[findingAt] === "finding") return ledgerFinding(argv.slice(findingAt + 1), io);
  let parsed: { values: Values; positionals: string[] };
  try {
    parsed = parseArgs({
      args: argv,
      options: OPTIONS,
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    return usage(io, (error as Error).message);
  }
  const { values } = parsed;
  let positionals = parsed.positionals;
  if (positionals[0] === "add") {
    positionals = positionals.slice(1);
    if (!["decision", "ruling", "verdict"].includes(positionals[0] ?? ""))
      return usage(io, "ledger add takes decision|ruling|verdict");
  }
  const [sub, ...rest] = positionals;
  const pr = positiveInt(values.pr, "--pr");
  if (pr instanceof Error) return usage(io, pr.message);
  // `--limit n` is `--last n`, the name `gh` and most list commands use.
  const last = positiveInt(values.last ?? values.limit, values.last ? "--last" : "--limit");
  if (last instanceof Error) return usage(io, last.message);
  const text = rest.join(" ");
  if (sub === undefined) return usage(io, "missing subcommand");
  if (!SUBCOMMANDS.includes(sub)) {
    const near = closest(sub, SUBCOMMANDS);
    return usage(io, `unknown ledger subcommand "${sub}"${near ? `; did you mean ${near}?` : ""}`);
  }
  if (sub === "standing") return standing(io, values, rest);
  if (
    sub === "verdict" &&
    values.branch !== undefined &&
    (values.how !== undefined || (VERDICT_RESULTS as readonly string[]).includes(rest[0] ?? ""))
  ) {
    const routed = verdictCheckout(io, values.branch);
    if (typeof routed === "number") return routed;
    io = routed;
  }

  const misspelt = sub === "verdict" ? misspeltVerdict(io.cwd, values, rest[0]) : null;
  if (misspelt) return usage(io, misspelt);

  // Reports, never refuses (D18): the chain catches a hand edit made by
  // mistake, it does not stop a forger.
  if (sub === "verify-integrity") {
    if (rest.length) return usage(io, `unexpected argument: ${rest[0]}`);
    const ledger = ledgerKeys(io.cwd);
    if (!ledger.ok) return failed(io, ledger);
    const integrity = ledger.value.integrity ?? {
      chained: 0,
      legacy: 0,
      unverified: [],
    };
    return emit(
      io,
      ok({
        path: ledger.value.path,
        intact: integrity.unverified.length === 0,
        chained: integrity.chained,
        legacy: integrity.legacy,
        unverified_rows: integrity.unverified,
        store: checkLedgerCopy(ledger.value.path, ledger.value.rows),
      }),
      integrityLines,
    );
  }

  if (sub === "list" || sub === "show") {
    if (rest.length) return usage(io, `unexpected argument: ${rest[0]}`);
    // A voided verdict stays listed, with who voided it and why (#759).
    const ledger = tailListedRows(io.cwd, {
      branch: values.branch,
      pr,
      type: values.type,
      last: last ?? 50,
    });
    if (!ledger.ok) return failed(io, ledger);
    const { voids, hidden } = ledger.value;
    const listed = ledger.value.rows.map((row) => {
      const voided = voids.get(row.id);
      return voided ? { ...row, voided } : row;
    });
    // Findings live in the task record, not the ledger: say so instead of a bare empty list.
    const note =
      values.type === "finding" && listed.length === 0
        ? "findings are not ledger rows; they live in the task: workit finding list [--branch <b>] [--status open|resolved]"
        : hidden > 0
          ? `no step is recorded; ${hidden} ${hidden === 1 ? "row is" : "rows are"} hidden (what waits for the user, and when they wrote): workit catch-up, or workit ledger list --type needs.asked (needs.settled, person.seen)`
          : undefined;
    return emit(
      io,
      ok({
        path: ledger.value.path,
        skipped: ledger.value.skipped,
        rows: listed,
        ...(note ? { note } : {}),
      }),
      (data) =>
        note
          ? note
          : data.rows.length
            ? data.rows.map((row) => {
                const line = summarizeRow(row);
                const voidedBy = voids.get(row.id);
                const voided = voidedBy ? ` (voided: ${voidedBy.reason})` : "";
                const prefix = line.seq > 0 ? `#${line.seq}` : line.id;
                return `${prefix} ${line.at} ${line.type}${line.branch ? ` [${line.branch}]` : ""}${line.labels.length ? ` (${line.labels.join(", ")})` : ""}${voided}${line.summary === line.type ? "" : `  ${line.summary}`}`;
              })
            : "ledger is empty",
    );
  }

  if (sub === "void") return voidVerdict(io, values, rest);

  const isRead =
    sub === "check" ||
    (sub === "verdict" &&
      values.how === undefined &&
      !(VERDICT_RESULTS as readonly string[]).includes(rest[0] ?? ""));
  if (isRead) {
    if (rest.length > (sub === "verdict" ? 1 : 0))
      return usage(io, `unexpected argument: ${rest.at(-1)}`);
    const target = targetBranch(io, rest[0] ?? values.branch, pr);
    if (!target.ok) return failed(io, target);
    const branch = target.value ?? currentBranch(io.cwd);
    if (!branch)
      return emit(
        io,
        fail("invalid_input", "HEAD is detached; name the branch", {
          unblock: "pass --branch <branch>",
        }),
      );
    const missing = pr === undefined ? null : missingPrBranch(io, pr, branch);
    if (missing) return emit(io, missing);
    // First: the one pass over the file also answers the reads after it.
    const ledger = sub === "check" ? ledgerKeys(io.cwd) : null;
    if (ledger && !ledger.ok) return failed(io, ledger);
    const judging = verdictRows(io.cwd);
    if (!judging.ok) return failed(io, judging);
    const covered = checkVerdictsCovered(io.cwd, branch, judging.value);
    if (!ledger) return emit(io, ok(covered), (check) => verdictLines(check, io.cwd));
    const store = checkLedgerCopy(ledger.value.path, ledger.value.rows);
    const warning = copyWarning(store);
    return emit(
      io,
      ok({ ...covered, warnings: [...covered.warnings, ...(warning ? [warning] : [])], store }),
      (check) => verdictLines(check, io.cwd),
    );
  }

  const wanted = values.head?.trim().toLowerCase();
  const namesCommit = wanted !== undefined && COMMIT_ID.test(wanted);
  // A --head that is no commit id is refused below, once the session is known not to be the author's.
  const named = sub !== "verdict" || namesCommit ? values : { ...values, head: undefined };
  const judged = sub === "verdict" && pr !== undefined ? judgedPr(io, named, pr) : null;
  if (judged && !judged.ok) return failed(io, judged);
  const target: LedgerResult<string | null> = judged
    ? { ok: true, value: judged.value.branch }
    : targetBranch(io, values.branch, pr);
  if (!target.ok) return failed(io, target);
  if (sub === "verdict" && !judged) {
    const misfiled = misfiledVerdict(io.cwd, target.value, values.branch, pr);
    if (misfiled)
      return emit(io, fail("invalid_input", misfiled.error, { unblock: misfiled.unblock }));
  }
  const verdictBranch = target.value ?? currentBranch(io.cwd);
  let commit: ReturnType<typeof namedHead> =
    judged && namesCommit ? { ok: true, head: judged.value.head, note: null } : null;
  // A detached checkout with no --branch is asked for one below.
  const placed = sub !== "verdict" || (namesCommit && verdictBranch !== null);
  if (wanted !== undefined && !judged && placed) {
    const actual = target.value === null ? headSha(io.cwd) : branchHead(io.cwd, target.value);
    if (sub === "verdict" && actual && verdictBranch)
      commit = namedHead(io.cwd, {
        branch: verdictBranch,
        tip: actual,
        wanted,
        base: values.base ?? null,
        result: rest[0],
      });
    if (
      !commit &&
      (sub === "verdict" || !actual || wanted.length < 4 || !actual.startsWith(wanted))
    )
      return emit(
        io,
        fail(
          "invalid_input",
          `--head ${values.head} is not the head of ${target.value ?? "this checkout"}${actual ? ` (${actual.slice(0, 12)})` : ""}`,
          {
            unblock:
              "a verdict is keyed to the branch head: check out the commit to judge and name it with --head (and its branch with --branch/--pr)",
          },
        ),
      );
  }
  const acting = actorFor(io, values);
  if (acting instanceof Error) return usage(io, acting.message);
  const { actor } = acting;
  if (sub === "risk") return recordRisk(io, actor, rest, values.why);
  const context: RecordContext = {
    cwd: io.cwd,
    actor,
    sessionSource: acting.source,
    branch: target.value,
    base: values.base ?? null,
    ...(pr === undefined ? {} : { pr }),
    ...(values.supersedes ? { supersedes: values.supersedes } : {}),
  };

  // A recording on the checked-out branch creates its implicit task (D3).
  const recorded = async <T>(result: LedgerResult<T>): Promise<LedgerResult<T>> => {
    if (result.ok) await ensureImplicitTask(io, target.value ?? null);
    return result;
  };
  if (sub === "decision") {
    const procs = keptProcs(io, values.keep ?? []);
    if (procs instanceof Error)
      return emit(
        io,
        fail("not_found", procs.message, { unblock: "workit ps lists the registered processes" }),
      );
    let absent: string[] = [];
    const decision = await recorded(
      underKeeps<LedgerResult<DecisionRow>>(
        io.cwd,
        values.keep ?? [],
        (missing) => {
          absent = missing;
          return recordDecision(context, {
            what: text,
            why: values.why,
            refs: values.ref,
            by: values.by,
            views: values.view,
            keep: values.keep,
          });
        },
        (why, busy) => ({
          ok: false,
          code: busy ? "busy" : "blocked",
          error: `${busy ? "the keep has to wait" : "the keep came too late"}, nothing was recorded: ${why}`,
        }),
      ),
    );
    const lifted: string[] = [];
    if (decision.ok) {
      confirmNotes(
        io.cwd,
        context.actor,
        [text, values.why, ...(values.ref ?? [])],
        /^\s*\[user\]/i.test(text) ? "user" : "agent",
      );
      markKept(io, procs, decision.value.id);
      lifted.push(...liftSuperseded(io, decision.value.supersedes, procs));
    }
    const shown =
      decision.ok && absent.length
        ? { ...decision, value: { ...decision.value, absent } }
        : decision;
    return fromResult(io, shown, (row) =>
      [
        `recorded decision ${row.id}`,
        ...(row.keep ?? []).map((item) => `keep ${item}: cleanup leaves it (decision ${row.id})`),
        ...absent.map(
          (item) => `${item}: nothing by that name is here now; the keep holds once there is`,
        ),
        ...lifted.map(
          (id) => `proc:${id} is no longer kept (decision ${row.supersedes} superseded)`,
        ),
      ].join("\n"),
    );
  }
  if (sub === "ruling")
    return fromResult(
      io,
      await recorded(
        recordRuling(context, {
          what: text,
          why: values.why,
          costIfWrong: values["cost-if-wrong"],
          refs: values.ref,
        }),
      ),
      (row) => `recorded ruling ${row.id}`,
    );
  if (rest.length !== 1)
    return usage(io, `ledger verdict takes one result: ${VERDICT_RESULTS.join("|")}`);
  if (values.set !== undefined && (values.self === true || values.as !== undefined))
    return usage(
      io,
      "--set shares a host-derived non-author verdict: never with --self, nor with --as (an id any session can mint)",
    );
  if (values.set !== undefined && !SET_NAME.test(values.set))
    return usage(
      io,
      `--set ${values.set}: a set name is letters, digits, ".", "_" or "-" (at most 64)`,
    );
  // An independent verdict acts only as this shell's own host session or a
  // host-derived child of it; a self verdict is never accepted, so it is not checked.
  const claimed = values.self === true ? null : claimedSession(acting);
  // No session to act as: the row would be a (self: no session) verdict that
  // never counts, so a judge whose binding never arrived is told so (#505).
  if (values.self !== true && claimed === null)
    return emit(io, fail("blocked", NO_SESSION_ERROR, { unblock: NO_SESSION_UNBLOCK }));
  if (values.set !== undefined && !derivedSession(claimed))
    return emit(io, fail("blocked", setSessionError(claimed), { unblock: SET_SESSION_UNBLOCK }));
  const token = values.token ?? io.env.WORKIT_SESSION_TOKEN ?? null;
  // A self verdict is not checked as a claim, but disagreeing host variables
  // would still record it under a session nothing vouches for (#986).
  const refusal =
    claimed === null
      ? foreignHostSessionRefusal(io.env, null)
      : sessionClaimRefusal(io.env, claimed, io.cwd, {
          token,
          flag: acting.source === "flag",
        });
  if (refusal)
    return emit(
      io,
      fail("blocked", refusal.error, {
        unblock: refusal.error.startsWith("unbound_session")
          ? `${refusal.unblock}; ${unboundRecovery(claimed, target.value)}`
          : refusal.unblock,
      }),
    );
  if (verdictBranch !== null) {
    const tip = judged?.value.head ?? branchHead(io.cwd, verdictBranch);
    const judging = values.self === true ? null : verdictRows(io.cwd);
    if (judging && !judging.ok) return failed(io, judging);
    const authored =
      judging === null
        ? null
        : authorVerdict(io.cwd, judging.value, {
            branch: verdictBranch,
            base: values.base ?? defaultBase(io.cwd),
            head: tip,
            session: actor.session,
            ...("derivedFrom" in acting ? { derivedFrom: acting.derivedFrom } : {}),
          });
    if (authored) return failed(io, authored);
    // A pass names what it judged: the branch may have moved while the judge read (audit V1).
    const unsaid = wanted === undefined && values.self !== true && passes(rest[0]);
    if (tip && ((unsaid && values.how?.trim()) || (wanted !== undefined && !namesCommit)))
      return headRequired(io, verdictBranch, tip);
    if (commit && !commit.ok) return failed(io, commit);
  } else if (headSha(io.cwd) !== null)
    return emit(
      io,
      fail("invalid_input", "HEAD is detached; name the branch the verdict is for", {
        unblock: "pass --branch <branch>",
      }),
    );
  // A verified verdict needs the configured checks: a red or missing one refuses it (#509).
  const evidence =
    values.self !== true && (rest[0] === "verified" || rest[0] === "tests-verified")
      ? verdictCheckEvidence(io.cwd, target.value, values.base ?? null, judged?.value.head)
      : null;
  const redCheck = evidence?.needed.find((item) => item.status === "failing");
  if (redCheck) {
    // No run on the merge base: name the run that tells a pre-existing red (#771).
    const unknownBase = redCheck.base?.result === "missing" ? redCheck.base.sha : null;
    return emit(
      io,
      fail(
        "blocked",
        `check_failing: the configured check "${redCheck.name}" is failing on ${evidence?.head.slice(0, 12)} (${redCheck.via ?? "local"} run)${unknownBase ? `, and no run on the merge base ${unknownBase.slice(0, 12)} tells whether it was red there already` : ""}; a ${rest[0]} verdict cannot be recorded`,
        {
          unblock: `${unknownBase ? `${baseRunCommand(unknownBase, redCheck.name)}, then record again (red there too is pre-existing and does not refuse); or ` : ""}fix it, then workit check ${rerunName(redCheck.name)} on this head, or record failed/blocked${dirtyRunHint(evidence?.head, evidence?.dirtyRuns.has(redCheck.name) ? [redCheck.name] : [])}`,
        },
      ),
    );
  }
  const missingChecks = evidence?.needed.filter((item) => item.status === "missing") ?? [];
  // A check with no local run is covered when the head's forge CI is green, as the merge gate reads it.
  // #1261: when CI on the head is recorded red (`pr.status`), check live CI in case it recovered;
  // unless live CI is passing, refuse verified / tests-verified with `ci_red`.
  const strongNonSelf =
    values.self !== true && (rest[0] === "verified" || rest[0] === "tests-verified");
  const checkHead =
    evidence?.head ??
    judged?.value.head ??
    (verdictBranch ? branchHead(io.cwd, verdictBranch) : null);
  const storedCi = strongNonSelf && checkHead ? recordedCi(io.cwd, checkHead) : null;
  let ci: HeadCi | null = null;
  if (missingChecks.length && evidence) {
    ci = ledgerDeps.headCi(io, target.value, evidence.head);
  } else if (strongNonSelf && checkHead && storedCi === "failing") {
    try {
      ci = ledgerDeps.headCi(io, target.value, checkHead);
    } catch {
      ci = { green: false, state: "unreadable", pr: null };
    }
  }
  const ciRed =
    strongNonSelf &&
    checkHead !== null &&
    (ci?.state === "failing" || (storedCi === "failing" && ci?.state !== "passing"));
  if (ciRed && (missingChecks.length === 0 || storedCi === "failing"))
    return emit(
      io,
      fail(
        "blocked",
        `ci_red: CI is failing on ${checkHead.slice(0, 12)}${ci?.pr ? ` (PR #${ci.pr})` : ""}; a ${rest[0]} verdict cannot be recorded while CI is red`,
        {
          unblock: `fix the failing CI check${ci?.pr ? ` on PR #${ci.pr}` : ""}, wait for green CI (${ci?.pr ? `workit ci wait --pr ${ci.pr}` : "workit pr status"}), or record failed/blocked`,
        },
      ),
    );
  if (missingChecks.length && !ci?.green)
    return emit(
      io,
      fail(
        "blocked",
        `check_missing: no fresh run on ${evidence?.head.slice(0, 12)} of the configured check${missingChecks.length === 1 ? "" : "s"} ${missingChecks.map((item) => item.name).join(", ")}, and CI on that head is ${ci?.state ?? "unreadable"}; a ${rest[0]} verdict cannot be recorded`,
        {
          unblock: `${checkCommands(missingChecks.map((item) => item.name))} on this head, or wait for CI: ${ci?.pr ? `workit ci wait --pr ${ci.pr}` : "workit ci wait --pr <n>"}; then record again${dirtyRunHint(
            evidence?.head,
            missingChecks.map((item) => item.name).filter((name) => evidence?.dirtyRuns.has(name)),
          )}`,
        },
      ),
    );
  const covered =
    ci?.green && evidence
      ? evidence.needed.map((item) =>
          item.status === "missing"
            ? { ...item, status: "fresh" as const, via: "ci" as const }
            : item,
        )
      : (evidence?.needed ?? []);
  // Auto-tag judge tier on non-self verdicts when --tier is omitted (#1261),
  // matching `planReview` (sealed risk overrides, history escalations, verification mode).
  let verdictTier = values.tier;
  if (verdictTier === undefined && values.self !== true && verdictBranch !== null) {
    const headForTier = commit?.ok ? commit.head : (checkHead ?? branchHead(io.cwd, verdictBranch));
    if (headForTier) {
      verdictTier = planReview(io.cwd, {
        branch: verdictBranch,
        head: headForTier,
        base: values.base ?? null,
        lightweight: true,
      }).tier;
    }
  }
  // Bound: the id's own subagent presented the token its hook gave it.
  const bound = claimed !== null && issuedTokenMatches(io.cwd, claimed, token);
  if (judged) {
    const filed = fileUnder(io.cwd, judged.value.branch, judged.value.head, judged.value.pr);
    if (!filed.ok)
      return emit(
        io,
        fail("blocked", `${filed.error}; nothing was recorded`, { unblock: filed.unblock }),
      );
    filing.done = filed.done;
  }
  const verdict = await recorded(
    recordVerdict(
      { ...context, ...(bound ? { sessionBound: true } : {}) },
      {
        result: rest[0],
        kind: values.kind,
        how: values.how,
        surface: values.surface ?? null,
        self: values.self === true,
        ...(commit?.ok && passes(rest[0]) ? { head: commit.head } : {}),
        evidenceRefs: await evidenceRows(io, values.evidence),
        ...(values.capture?.length ? { captures: values.capture } : {}),
        ...(verdictTier !== undefined ? { tier: verdictTier } : {}),
        ...sessionRanOn(io.env, actor, io.agentFrom),
        ...(values.escalate === true ? { escalate: true } : {}),
        ...(ci ? { headCi: ci.state } : {}),
        ...(covered.length
          ? {
              checkEvidence: covered.map(({ name, status, via, base }) => {
                const relied = via === "local" ? evidence?.runs.get(name) : undefined;
                return {
                  name,
                  status,
                  via,
                  ...(status === "pre-existing" && base ? { base: base.sha } : {}),
                  ...(relied ? { rowId: relied.id, logDigest: relied.logDigest } : {}),
                };
              }),
            }
          : {}),
        ...("derivedFrom" in acting ? { derivedFrom: acting.derivedFrom } : {}),
      },
    ),
  );
  if (
    verdict.ok &&
    verdict.value.selfReason === "flag" &&
    !passedTestOn(io.cwd, verdict.value) &&
    testCheckExpected(io.cwd, verdict.value)
  )
    io.stderr(
      `warning: no passing \`workit check test\` observed on ${(verdict.value.head ?? "this head").slice(0, 12)}; run it before a --self verdict\n`,
    );
  filing.recorded = verdict.ok;
  if (verdict.ok) filing.after = () => refreshProof(io, verdict.value, pr);
  if (verdict.ok && commit?.ok && commit.note) io.stderr(`workit: ${commit.note}\n`);
  // A set verdict (#891): the same row, shared by its set hash with every repository here.
  const shared =
    verdict.ok && values.set !== undefined
      ? recordSetVerdict(io.cwd, verdict.value, values.set)
      : null;
  if (shared && !shared.ok && verdict.ok)
    return emit(
      io,
      fail(
        shared.code,
        `${shared.error}; verdict ${verdict.value.id} was recorded on ${verdict.value.branch ?? "the branch"} only`,
        shared.unblock ? { unblock: shared.unblock } : {},
      ),
    );
  const shadowed = verdict.ok ? shadowedWhy(io.cwd, verdict.value) : null;
  if (shadowed) io.stderr(`warning: ${shadowed}\n`);
  // What the gates read now, so a verdict that does not count never passes silently.
  const withGate: LedgerResult<
    VerdictRow & { gate: GateReading | null; set?: { name: string; hash: string; expires: string } }
  > = verdict.ok
    ? {
        ok: true,
        value: {
          ...verdict.value,
          gate: gateReading(io.cwd, verdict.value),
          ...(shared?.ok
            ? {
                set: {
                  name: shared.value.set,
                  hash: shared.value.setHash,
                  expires: shared.value.expires,
                },
              }
            : {}),
        },
      }
    : verdictBranch !== null && verdict.error.startsWith("rounds_exhausted")
      ? { ...verdict, unblock: `${rulingUnblock(verdictBranch)}; or record failed/blocked` }
      : verdict;
  return fromResult(io, withGate, (row) =>
    [
      `recorded verdict ${row.id}: ${row.result} [${row.kind}] for ${row.branch} @ ${(row.head ?? "").slice(0, 12)} as ${actor.session ?? "no session"}${row.self ? ` (self${row.selfReason === "no_session" ? ": WORKIT_SESSION_ID unset" : ""}; never accepted)` : ""}`,
      ...covered.filter((item) => item.status === "pre-existing").map(preExistingNote),
      row.gate
        ? `gate: ${row.branch} ${row.gate.accepted ? `accepted (verdict ${row.gate.verdictId ?? "?"})` : `not accepted (${row.gate.reasons.join(", ")})`}`
        : "gate: unknown (ledger unreadable)",
      ...(row.set
        ? [
            `set: ${row.set.name} on diff ${row.set.hash.slice(7, 19)} until ${row.set.expires}: a PR in any repository here whose diff is the same accepts it`,
          ]
        : []),
    ].join("\n"),
  );
}

/** The PR of `branch` the ledger last saw open; null when it knows none, or saw it merged or closed since. */
function knownOpenPr(cwd: string, branch: string): number | null {
  const rows = pieceRows(cwd, new Set([branch]));
  const last = rows.ok
    ? rows.value.findLast((row) => typeof row.pr === "number" && row.type !== "verdict")
    : undefined;
  const open = last?.type === "pr.created" || (last?.type === "pr.status" && last.state === "open");
  return open ? (last.pr ?? null) : null;
}

/** All forge calls of one refresh together: a forge that hangs holds a verdict no longer. */
const PROOF_BUDGET_MS = 6_000;

/**
 * Write the proof block of the judged head's open PR again, now that the
 * verdict is stored and printed. Whatever goes wrong is one line: the verdict stands.
 */
function refreshProof(io: Io, verdict: VerdictRow, named: number | undefined): void {
  const { branch, head } = verdict;
  if (!branch || !head) return;
  const attempt = (pr: number): string | null => {
    const connected = connect(io, branch, { deadline: forgeDeps.now() + PROOF_BUDGET_MS });
    if (!connected.ok) return connected.error;
    const edited = editPullRequest(io.cwd, connected.data, {
      pr,
      edit: { addLabels: [], removeLabels: [], addReviewers: [] },
      // The ledger is read after the forge's body, so a verdict recorded meanwhile counts.
      rewrite: (now) =>
        now.headSha === head
          ? success(withProof(now.body, proofOf(io.cwd, { branch, head })))
          : failure(
              "blocked",
              `the PR is at ${(now.headSha ?? "an unknown head").slice(0, 12)}, not ${head.slice(0, 12)}`,
            ),
    });
    return edited.ok ? null : edited.error;
  };
  let number: number | null = null;
  let why: string | null = null;
  try {
    number = named ?? knownOpenPr(io.cwd, branch);
    if (number !== null) why = attempt(number);
  } catch (error) {
    why = error instanceof Error ? error.message : String(error);
  }
  if (why)
    io.stderr(
      `note: the verdict is stored; the proof block of PR ${number ?? "?"} may be out of date: ${why.split("\n")[0]} (once that is solved: workit pr edit --pr ${number ?? "<n>"})\n`,
    );
}

type HeadCi = { green: boolean; state: string; pr: number | null };

/**
 * CI on `head` of `branch`'s PR, read as `workit pr status` reads it: green
 * only when the PR's head is `head` and its gating checks pass. No PR, an
 * unreadable forge or another head is not green.
 */
function headCi(io: Io, branch: string | null, head: string): HeadCi {
  const connected = connect(io, branch);
  if (!connected.ok) return { green: false, state: "unreadable", pr: null };
  const report = prStatusReport(io.cwd, connected.data, {
    branch,
    logLines: 0,
    behind: false,
  });
  if (!report.ok) return { green: false, state: "unreadable", pr: null };
  const doc = report.data.doc;
  if (doc.head.sha !== head)
    return {
      green: false,
      state: `not run (PR #${doc.number} is at ${doc.head.sha.slice(0, 12)})`,
      pr: doc.number,
    };
  return {
    green: doc.checks.state === "passing",
    state: doc.checks.state,
    pr: doc.number,
  };
}

/** Test seams: the forge read of a head's CI, and whether a person is at the terminal. */
export const ledgerDeps: {
  headCi: (io: Io, branch: string | null, head: string) => HeadCi;
  interactive: () => boolean;
} = {
  headCi,
  interactive: () => process.stdin.isTTY === true && process.stdout.isTTY === true,
};

/**
 * Why a verdict for `target` would be filed in the wrong place (#759), or
 * null: a branch this repo does not have, or a `--pr` without `--branch`
 * while this checkout is on another branch.
 */
function misfiledVerdict(
  cwd: string,
  target: string | null,
  branchFlag: string | undefined,
  pr: number | undefined,
): { error: string; unblock?: string } | null {
  if (target === null) return null;
  const missing = branchNotInRepo(cwd, target);
  if (missing) return missing;
  const here = currentBranch(cwd);
  if (pr === undefined || branchFlag !== undefined || here === null || here === target) return null;
  return {
    error: `branch_mismatch: PR ${pr} is branch ${target}, but this checkout is on ${here}; a --pr verdict names its branch when recorded from another branch's checkout, so nothing was recorded`,
    unblock: `if you judged ${target} of this repo, add --branch ${target}; if PR ${pr} belongs to another repo, record it there: workit --cwd <that repo's checkout> ledger verdict <result> --how "<what you ran>" --pr ${pr}`,
  };
}

const FINDING_ACTIONS = new Set(["record", "list", "resolve"]);

/**
 * `workit ledger finding …`: findings live in the task store, not the run
 * ledger, so this runs `workit finding <action> …` (record when no action is
 * named) and says so. Free text with no --payload has no claim shape to
 * guess, so it is refused with the full `finding record` call carrying it.
 */
async function ledgerFinding(argv: string[], io: Io): Promise<number> {
  const named = FINDING_ACTIONS.has(argv[0] ?? "");
  const action = named ? argv[0] : "record";
  const rest = named ? argv.slice(1) : argv;
  const text = rest.filter((arg) => !arg.startsWith("-")).join(" ");
  if (action === "record" && !rest.some((arg) => arg.startsWith("--payload")) && text !== "") {
    const payload = JSON.stringify({
      claim: text,
      consequence: "<what goes wrong because of it>",
      scope: { description: "checkout", paths: ["."], exclusions: [] },
      refs: [],
    }).replaceAll("'", "'\\''");
    return emit(
      io,
      fail("invalid_input", "a finding is recorded with workit finding record, not the ledger", {
        unblock: `Retry as: workit finding record --payload '${payload}'`,
      }),
    );
  }
  if (!io.json)
    io.stderr(`workit: findings live in the task store; running workit finding ${action}\n`);
  const { runTaskCommand } = await import("../task");
  return runTaskCommand(["finding", action, ...rest], {
    cwd: io.cwd,
    out: { write: io.stdout },
    err: { write: io.stderr },
  });
}

/**
 * The Io a `--branch` verdict is recorded with: this checkout when cwd is
 * one, else (cwd is the parent of the workspace's repos) the one checkout
 * under it that has the branch, said on stderr. Two or more, or one from a
 * scan cut short, are refused naming each; none falls through to the usual
 * refusal.
 */
function verdictCheckout(io: Io, branch: string): Io | number {
  const found = verdictCheckouts(io.cwd, branch);
  if (found.here || found.candidates.length === 0) return io;
  if (found.candidates.length > 1 || found.truncated)
    return emit(
      io,
      fail(
        "invalid_input",
        found.truncated
          ? `branch_ambiguous: ${io.cwd} has too many folders to scan them all for a branch ${branch} (found in ${found.candidates.join(", ")}), so nothing was recorded`
          : `branch_ambiguous: ${found.candidates.length} checkouts under ${io.cwd} have a branch ${branch} (${found.candidates.join(", ")}), so nothing was recorded`,
        {
          unblock: `Retry as: workit --cwd ${found.candidates[0]} ledger verdict …  # the checkout whose ${branch} you judged`,
        },
      ),
    );
  const [there] = found.candidates;
  if (!io.json)
    io.stderr(
      `workit: ${io.cwd} is not a checkout; recording in ${there}, the one checkout under it with branch ${branch}\n`,
    );
  return { ...io, cwd: there };
}

/**
 * The user's yes from OpenCode's prompt on this very call (#1130): its
 * ticket, minted only by the OpenCode plugin, bound to this id, reason and
 * checkout and used once. A refusal when the ticket does not cover the call;
 * null when it does.
 */
function voidTicketRefusal(io: Io, values: Values, id: string, ticket: string): number | null {
  const ask = verdictVoidAsk(id, values.reason ?? "", io.cwd);
  const used = ask
    ? consumeInlineAsk({
        ticket,
        kind: ask.kind,
        argvHash: ask.argvHash,
        contentHash: ask.contentHash,
        verb: "ledger void",
        session: inlineAskSession(io.env),
      })
    : { ok: false as const, reason: "Workit cannot read this checkout or the call has no reason" };
  const why = !used.ok
    ? used.reason
    : used.asked.host !== VOID_ASK_HOST
      ? `only OpenCode's prompt approves a void, not ${used.asked.host}'s`
      : null;
  if (why === null && used.ok) {
    try {
      appendObserved(io.cwd, {
        type: "approval.consumed",
        actor: actorFromEnv(io.env),
        kind: used.asked.kind,
        verb: "ledger void",
        via: "inline",
        host: used.asked.host,
        contentHash: used.asked.contentHash,
        session: io.env.WORKIT_SESSION_ID || null,
        askSession: used.asked.session,
      });
    } catch {
      // The yes is used either way; the store keeps the consumed record.
    }
    return null;
  }
  return emit(
    io,
    fail(
      "blocked",
      `approval_not_bound: nothing was voided; the yes from the host's prompt does not cover this call: ${why}`,
      {
        unblock: `run \`${voidCommand(id, io.cwd)}\` again as its own plain call and OpenCode asks the user again`,
      },
    ),
  );
}

/** The window for a void from an agent's shell; the exit code when there is nothing to void. */
const voidInWindow = async (
  io: Io,
  input: { target: string; reason?: string },
): Promise<WindowAnswer | number> => {
  const found = verdictToVoid(io.cwd, input);
  if (!found.ok) return failed(io, found);
  const { target, reason } = found.value;
  return askInWindow(
    io,
    {
      title: "stop counting this check result?",
      change: [
        `The result "${String(target.result)}"${typeof target.branch === "string" ? ` of ${target.branch}` : ""}: counts \u2192 no longer counts`,
        ...(isSetVerdict(io.cwd, input.target)
          ? ["It also stops counting for pull requests of other repositories."]
          : []),
        `Reason: ${reason}`,
      ],
      same: ["ledger void", input.target],
      command: `workit ledger void ${shellLine([input.target, "--reason", reason])}`,
      holds: "It cannot be undone; a new check can take its place.",
    },
    { interactive: ledgerDeps.interactive() },
  );
};

/**
 * `workit ledger void <id> --reason "<why>"`: the user's act, like approving
 * release notes: never headless (#759). In an agent shell only OpenCode's own
 * prompt on the call gives the yes (#1130); in every other agent shell a window
 * asks, and without one it refuses.
 */
async function voidVerdict(io: Io, values: Values, args: string[]): Promise<number> {
  if (args.length !== 1)
    return emit(
      io,
      fail("invalid_input", "ledger void takes one verdict id", {
        unblock: VOID_USAGE,
      }),
    );
  const ticket = io.env[INLINE_TICKET_ENV];
  const refused = ticket ? voidTicketRefusal(io, values, args[0], ticket) : null;
  if (refused !== null) return refused;
  const agent = agentMarker(io.env);
  // OpenCode asks the user on the plain call itself (#1130): no window or terminal step there.
  const hostAsks = agent === "OPENCODE" && Boolean(io.env.OPENCODE_SESSION_ID);
  const said =
    ticket || !agent || hostAsks
      ? null
      : await voidInWindow(io, { target: args[0], reason: values.reason });
  if (typeof said === "number") return said;
  if (!ticket && (!ledgerDeps.interactive() || agent) && !said?.yes)
    return emit(
      io,
      fail(
        "blocked",
        `void_refused: voiding a verdict needs the user at an interactive terminal${agent ? ` (this shell belongs to an agent: ${agent} is set)` : ""}; a verdict is never voided headless${said?.why ? `; ${said.why}` : ""}`,
        {
          unblock: said?.why
            ? said.unblock
            : hostAsks
              ? `retry it as its own plain call (no cd, chain, pipe or env prefix around it) with the real reason, so OpenCode asks the user on it: ${voidCommand(args[0], io.cwd)}`
              : `ask the user to run, in a terminal outside the agent host (not Claude Code's \`!\` prefix or an agent shell): ${personVoidCommand(args[0], io.cwd)}`,
        },
      ),
    );
  const voided = recordVerdictVoid(
    { cwd: io.cwd, actor: actorFromEnv(io.env) },
    { target: args[0], reason: values.reason },
  );
  if (!voided.ok) return failed(io, voided);
  // A verdict shared as a set verdict (#891) stops covering other repositories' PRs too.
  const retired = recordSetVoid(io.cwd, {
    target: voided.value.target,
    reason: voided.value.reason,
    actor: voided.value.actor,
  });
  if (!retired.ok)
    return failed(io, {
      ...retired,
      error: `${retired.error}; verdict ${voided.value.target} was voided here, but its set verdict still covers matching PRs elsewhere`,
    });
  const { branch } = voided.value;
  const row = {
    ...voided.value,
    setRetired: retired.value,
    gate: gateReading(io.cwd, { branch }),
  };
  return emit(io, ok(row), (data) =>
    [
      `voided verdict ${data.target} (${data.targetResult ?? "?"} on ${branch ?? "no branch"}): ${data.reason}`,
      data.gate
        ? `gate: ${branch} ${data.gate.accepted ? `accepted (verdict ${data.gate.verdictId ?? "?"})` : `not accepted (${data.gate.reasons.join(", ")})`}`
        : "gate: unknown",
      ...(data.setRetired
        ? ["set verdict retired: it no longer covers PRs in other repositories"]
        : []),
    ].join("\n"),
  );
}

/**
 * The commands that record a run of `name` on the merge base `sha`, in a
 * disposable worktree. Raw git: no workit verb makes a detached worktree at a
 * commit (`fanout worktree create` makes a slice branch).
 */
/** `name` as it goes into a suggested command: a valid check name, else a placeholder. */
const rerunName = (name: string): string => (isCheckName(name) ? name : "<name>");

const baseRunCommand = (sha: string, name: string): string =>
  `run it on the merge base: git worktree add --detach <new dir> ${sha.slice(0, 12)}; workit check --cwd <new dir> ${rerunName(name)}; git worktree remove --force <new dir>`;

/** The exact commands that run `names`, one `workit check` each. */
const checkCommands = (names: readonly string[]): string =>
  names.map((name) => `workit check ${rerunName(name)}`).join("; ");

/**
 * The evidence of the target branch's head, or null when its head or the
 * ledger cannot be read. Only clean runs count (#1007); `dirtyRuns` names
 * the checks with a run on uncommitted changes at the head, which only a
 * rerun on a clean tree turns into evidence. `runs` is each check's last
 * clean run on the head (the one its local evidence reads), by name.
 */
function verdictCheckEvidence(
  cwd: string,
  branch: string | null,
  base: string | null,
  judged?: string,
):
  | (CheckEvidenceDoc & {
      dirtyRuns: ReadonlySet<string>;
      runs: ReadonlyMap<string, { id: string; logDigest: string | null }>;
    })
  | null {
  const head = judged ?? (branch === null ? headSha(cwd) : resolveRef(cwd, branch));
  if (!head) return null;
  const read = checksAt(cwd, [head]);
  if (!read.ok) return null;
  const rows = read.value;
  const dirtyRuns = new Set(
    localCheckRows(rows)
      .filter((row) => row.head === head && row.dirty)
      .map((row) => row.name),
  );
  const runs = new Map<string, { id: string; logDigest: string | null }>();
  for (const row of rows)
    if (
      row.type === "check" &&
      row.observer === "workit_cli" &&
      row.result !== "interrupted" &&
      row.head === head &&
      row.dirty !== true &&
      typeof row.name === "string"
    )
      runs.set(row.name, {
        id: row.id,
        logDigest: typeof row.logDigest === "string" ? row.logDigest : null,
      });
  return { ...verdictEvidence(cwd, { head, base }), dirtyRuns, runs };
}

const EVIDENCE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * `--evidence` refs with each evidence id `workit check` printed (a task
 * evidence uuid) replaced by the ledger check row it observed, so the verdict
 * cites the row the ledger's head and pass rules read. Any other ref is kept.
 */
async function evidenceRows(io: Io, refs: string[] | undefined): Promise<string[] | undefined> {
  if (!refs?.some((ref) => EVIDENCE_UUID.test(ref))) return refs;
  // The task store pulls the engine; load it only for a printed evidence id.
  const [{ TaskStore }, { workspaceRootFor }] = await Promise.all([
    import("@workit-dev/core/src/core/task-store"),
    import("../task"),
  ]);
  const tasks = new TaskStore(
    io.env.WORKIT_WORKSPACE_ROOT || workspaceRootFor({ cwd: io.cwd }),
  ).listTasks();
  if (!tasks.ok) return refs;
  const rows = new Map<string, string>();
  for (const task of tasks.data)
    for (const entry of task.evidence) {
      const row = entry.data.observation?.ledgerRowId;
      if (row) rows.set(entry.id, row);
    }
  return refs.map((ref) => rows.get(ref) ?? ref);
}

/** The remedy for checks whose only runs on `head` were on uncommitted changes. */
const dirtyRunHint = (head: string | undefined, names: readonly string[]): string =>
  head && names.length ? `; ${dirtyRunRemedy(head, names.map(rerunName))}` : "";

type GateReading = {
  accepted: boolean;
  reasons: string[];
  verdictId: string | null;
};

/** The merge gates' reading of `row`'s branch right after it was recorded. */
const gateReading = (cwd: string, row: { branch: string | null }): GateReading | null => {
  const ledger = verdictRows(cwd);
  if (!ledger.ok || !row.branch) return null;
  const { accepted } = checkVerdicts(cwd, row.branch, ledger.value);
  return {
    accepted: accepted.accepted,
    reasons: accepted.reasons,
    verdictId: typeof accepted.verdict?.id === "string" ? accepted.verdict.id : null,
  };
};

/**
 * The fanout a standing order belongs to: --fanout, else the plan `fanout`
 * commands would pick. `plan` is null only for a --fanout with no plan file
 * (its orders can still be listed and cleared).
 */
function standingFanout(
  io: Io,
  values: Values,
): { name: string; plan: FanoutFile | null } | (Error & { candidates?: string[] }) {
  if (values.fanout !== undefined) {
    const name = values.fanout.trim();
    if (!name) return new Error("--fanout needs a plan name");
    const read = readFanout(io.cwd, name);
    return { name, plan: read.ok ? read.data : null };
  }
  const selected = selectFanout(
    io.cwd,
    null,
    currentBranch(io.cwd),
    io.env.WORKIT_SESSION_ID?.trim() || null,
  );
  if (selected.ok) return { name: selected.data.name, plan: selected.data };
  const candidates = selected.data?.candidates;
  return Object.assign(
    new Error(
      selected.error.includes("--fanout")
        ? selected.error
        : `${selected.error}; pass --fanout <name>`,
    ),
    Array.isArray(candidates) && candidates.length ? { candidates: candidates.map(String) } : {},
  );
}

/** The order as one shell word: double-quoted unless the text would expand there. */
const quoteOrder = (text: string): string =>
  /[$`\\"!]/u.test(text) ? `'${text.replaceAll("'", "'\\''")}'` : `"${text}"`;

async function standing(io: Io, values: Values, args: string[]): Promise<number> {
  const [action, ...rest] = args;
  if (action !== "add" && action !== "list" && action !== "clear")
    return emit(
      io,
      fail(
        "invalid_input",
        action ? `unknown standing action "${action}"` : "missing add, list or clear",
        { unblock: STANDING_USAGE },
      ),
    );
  if ((values.stop || values.clear) && action !== "add")
    return usage(io, `--stop and --clear go with standing add, not standing ${action}`);
  if (values.stop && values.clear) return usage(io, "pass --stop or --clear, not both");
  const target = standingFanout(io, values);
  if (target instanceof Error) {
    const order = action === "add" && !values.stop && !values.clear ? rest.join(" ").trim() : "";
    const first = target.candidates?.[0];
    return emit(
      io,
      fail("invalid_input", target.message, {
        unblock:
          order && first
            ? `workit ledger standing add ${quoteOrder(order)} --fanout ${first}  # or another of: ${target.candidates?.join(", ")}`
            : STANDING_USAGE,
      }),
    );
  }
  const fanout = target.name;
  const lead = target.plan?.leadSession ?? null;
  const leads = target.plan ? planLeads(target.plan) : null;
  if (action === "list") {
    if (rest.length) return usage(io, `unexpected argument: ${rest[0]}`);
    const recorded = standingRows(io.cwd);
    if (!recorded.ok) return failed(io, recorded);
    const orders = activeStanding(recorded.value, fanout, leads).map((row) => ({
      id: row.id,
      at: row.at,
      what: row.what as string,
    }));
    return emit(io, ok({ fanout, orders }), (data) =>
      data.orders.length
        ? [
            `standing orders for fanout ${fanout}:`,
            ...data.orders.map((o) => `  ${o.id}  ${o.what}`),
          ]
        : `no standing orders for fanout ${fanout}`,
    );
  }
  const acting = actorFor(io, values);
  if (acting instanceof Error) return usage(io, acting.message);
  const context: RecordContext = {
    cwd: io.cwd,
    actor: acting.actor,
    ...(values.supersedes ? { supersedes: values.supersedes } : {}),
  };
  if (action === "add" && target.plan === null)
    return emit(
      io,
      fail("not_found", `no fanout plan named ${fanout}`, {
        unblock: "workit fanout plan <plan.json> first, or name an existing plan with --fanout",
      }),
    );
  if (action === "add" && values.clear) {
    if (rest.length) return usage(io, `unexpected argument: ${rest[0]}`);
    return fromResult(
      io,
      liftStop(context, { fanout, lead, leads }),
      (rows) =>
        `lifted the stop line for fanout ${fanout} (cleared ${rows.map((row) => row.target).join(", ")}); running workers are told on their next tool call`,
    );
  }
  if (action === "add") {
    const order = recordStanding(context, {
      fanout,
      lead,
      what: rest.join(" "),
      stop: values.stop === true,
    });
    if (order.ok) confirmNotes(io.cwd, context.actor, rest, "user");
    return fromResult(io, order, (row) =>
      row.stop
        ? `recorded stop line ${row.id} for fanout ${fanout}; running workers stop and report on their next tool call`
        : `recorded standing order ${row.id} for fanout ${fanout}; running workers get it on their next tool call`,
    );
  }
  if (rest.length > 1) return usage(io, `unexpected argument: ${rest[1]}`);
  return fromResult(
    io,
    clearStanding(context, { fanout, lead, leads, target: rest[0] ?? null }),
    (row) =>
      row.target
        ? `cleared standing order ${row.target} for fanout ${fanout}`
        : `cleared every standing order for fanout ${fanout}`,
  );
}
