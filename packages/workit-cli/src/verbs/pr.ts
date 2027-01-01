// `workit pr status|create|merge|ready|edit|threads|reply` (design §2.1, S10/S11).
//
// status: PR/MR state, checks with failing job log tails, unresolved review
// threads, behind-base, and the next action.
// create: opens (or reuses) the PR for the pushed current branch, bound to and
// verified against the pushed SHA; records `pr.created`.
// merge: only when `pr status` reads READY, an accepted independent verdict
// covers the head (S13) and the merge grant allows it; head-SHA guarded.
// `--unverified --reason` (merge: true only) bypasses the verdict, recorded.
// `--unreported-ok --reason` merges a head whose CI never reported, after the
// user's yes (the host's prompt or their own terminal), recorded (#1038).
// A squash lands the PR title as its header (#1166); `--subject`/`--body`
// (squash only) set the message instead.
// A bare `<n>` after any verb but create and template is `--pr <n>` (#1173).
// ready/edit/threads/reply: the lifecycle steps `next` names (audit M13).
import {
  WINDOW_STEP,
  personLine,
  shellLine,
  shellQuote,
  workitAt,
} from "@workit-dev/core/src/core/person-command";
import { progressFor } from "../progress";
import type { ClosableFinding } from "@workit-dev/core/src/core/finding-pr";
import { endpointMismatch, resolveAutonomy } from "@workit-dev/core/src/autonomy";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  label as issueLabel,
  linkedIssues,
  planIssueLinks,
  pendingBacklinks,
  postBacklinks,
  recordIssueLinks,
  withIssueLines,
  type BacklinkOutcome,
  type IssueLink,
  type LinkedIssue,
} from "@workit-dev/core/src/forge/issue-link";
import {
  closePullRequest,
  editPullRequest,
  listThreads,
  readyPullRequest,
  replyToThread,
  type CloseOutcome,
  type EditOutcome,
  type ReadyOutcome,
  type ReplyOutcome,
  type ThreadsOutcome,
} from "@workit-dev/core/src/forge/pr-edit";
import {
  createPullRequest,
  fillFromCommits,
  mergePullRequest,
  nextHint,
  squashHeaderOf,
  type CreateOutcome,
  type MergeGrantConsent,
  type MergeInput,
  type UnreportedConsent,
} from "@workit-dev/core/src/forge/pr-ops";
import {
  MERGE_GRANT_ASK_HOST,
  mergeGrantAsk,
} from "@workit-dev/core/src/approvals/merge-grant-ask";
import { mergeGateForge, prStatusReport, selectPr } from "@workit-dev/core/src/forge/report";
import { inlineAskSession } from "@workit-dev/core/src/approvals/ask-session";
import { unreportedMergeAsk } from "@workit-dev/core/src/approvals/inline";
import {
  consumeInlineAsk,
  INLINE_TICKET_ENV,
  INLINE_UNASKED_ENV,
} from "@workit-dev/core/src/approvals/store";
import { agentMarker } from "../upgrade/agent-marker";
import { PR_MERGE_FLAGS, prArgs } from "@workit-dev/core/src/forge/pr-args";
import { landedBaseGuard } from "@workit-dev/core/src/forge/merge-gate-merged-base";
import type { MergeMethod } from "@workit-dev/core/src/forge/types";
import { presentBase } from "@workit-dev/core/src/git/ops";
import { currentBranch, GIT_TIMEOUTS, headSha } from "@workit-dev/core/src/git/rev";
import { configDir } from "@workit-dev/core/src/core/config";
import {
  workspaceChangelog,
  workspaceDeleteBranch,
  workspacePrTemplate,
  workspaceShared,
} from "@workit-dev/core/src/core/workspaces";
import {
  sharedWorkspaceWarnings,
  type SharedHit,
} from "@workit-dev/core/src/core/workspace-shared";
import { formatPrDeslopRefusal, scanPrDeslop } from "@workit-dev/core/src/deslop/pr-gate";
import {
  formatSecretDiffRefusal,
  scanDiffSecrets,
} from "@workit-dev/core/src/security/secret-scan";
import { scanPrSecuritySignals } from "@workit-dev/core/src/security/pr-signals";
import {
  checkPrBody,
  honestPrBody,
  resolvePrTemplate,
  templateLabel,
  type PrTemplate,
} from "@workit-dev/core/src/core/pr-template";
import { hasProof, pictureAdvice, proofOf, withProof } from "@workit-dev/core/src/core/pr-proof";
import {
  changelogGate,
  resolveForkPoint,
  type ChangelogGate,
  type ForkPoint,
} from "@workit-dev/core/src/core/changelog-gate";
import {
  docsGate,
  formatDocsDriftRefusal,
  formatDocsUndocumentedWarning,
  recordPrChecks,
  type DocsGate,
  type PrCheckOutcome,
} from "@workit-dev/core/src/core/docs-gate";
import { prTestGuidance } from "@workit-dev/core/src/core/test-guidance";
import {
  cleanupAfterMerge,
  cleanupLines,
  type MergeCleanup,
} from "@workit-dev/core/src/core/cleanup";
import {
  branchKindOf,
  flowMismatch,
  flowRoute,
  gitFlowOf,
  type FlowRoute,
} from "@workit-dev/core/src/core/branch";
import {
  actorFromEnv,
  appendObserved,
  carryLabel,
  codeKey,
  type CarryNote,
  type LedgerActor,
  type ReadRow,
} from "@workit-dev/core/src/ledger";
import { checkVerdictsCovered, type StackCover } from "@workit-dev/core/src/verdict-cover";
import { openParentsOf, stackParentsOf } from "@workit-dev/core/src/stack";
import { gateStands, setCoverLabel, type SetCover } from "@workit-dev/core/src/core/verdict-set";
import {
  DEPENDENCY_BUMP_EVIDENCE,
  untrackedRiskPathsWarning,
} from "@workit-dev/core/src/core/policy/lane";
import { planReview } from "@workit-dev/core/src/core/policy/review-plan";
import { prLaneGate } from "@workit-dev/core/src/core/policy/pr-lane";
import { vcsConfig, type ResolvedReleaseTrack } from "@workit-dev/core/src/core/vcs-config";
import { checkRoot } from "@workit-dev/core/src/check-config";
import { changelogApply, rolledNote } from "@workit-dev/core/src/core/changelog";
import { gitExec } from "@workit-dev/core/src/core/changelog-roll";
import { issueTarget } from "@workit-dev/core/src/forge/issue-ops";
import { closest } from "../help";
import { run as runGit } from "./git";
import { land } from "./pr-land";
import { triggerAutoGc } from "@workit-dev/core/src/hooks/auto-gc";
import { emit, fail, ok, type Io } from "../output";
import { askInWindow } from "../person-window";
import {
  announce,
  connect,
  forgeDeps,
  forgeFail,
  parseFlags,
  positiveInt,
  renderStatus,
  selector,
  unverifiedFlag,
  usage,
  type FlagSpec,
  type ParsedFlags,
} from "./forge-common";
import { gateRows, linkRows, mergeRows, verdictRows } from "@workit-dev/core/src/ledger-queries";
import { unlessStopped } from "@workit-dev/core/src/git/run";

const CONVENTIONAL_TYPES = [
  "build",
  "chore",
  "ci",
  "docs",
  "feat",
  "fix",
  "perf",
  "refactor",
  "revert",
  "style",
  "test",
];
const COMMITLINT_FILES = [
  ".commitlintrc.json",
  ".commitlintrc",
  ".commitlintrc.yaml",
  ".commitlintrc.yml",
  ".commitlintrc.js",
  ".commitlintrc.cjs",
  ".commitlintrc.mjs",
  ".commitlintrc.ts",
  "commitlint.config.js",
  "commitlint.config.cjs",
  "commitlint.config.mjs",
  "commitlint.config.ts",
];

type CaseRule = { level: number; when: "always" | "never"; cases: string[] };
type TitleRules = {
  types: { level: number; values: string[] } | null;
  maxHeader: { level: number; value: number } | null;
  format: number;
  defaultIgnores: boolean;
  subjectCase: CaseRule | null;
  typeCase: CaseRule | null;
  fullStop: { level: number; when: "always" | "never"; value: string } | null;
};

/** config-conventional's subject-case, type-case and subject-full-stop. */
const CONVENTIONAL_CASES = {
  subjectCase: {
    level: 2,
    when: "never",
    cases: ["sentence-case", "start-case", "pascal-case", "upper-case"],
  },
  typeCase: { level: 2, when: "always", cases: ["lower-case"] },
  fullStop: { level: 2, when: "never", value: "." },
} as const satisfies Pick<TitleRules, "subjectCase" | "typeCase" | "fullStop">;

/** The cases @commitlint/ensure computes exactly here (to-case.js upper/lower/upperFirst). */
const MIRRORED_CASES: Readonly<Record<string, (input: string) => string>> = {
  "lower-case": (input) => input.toLowerCase(),
  "upper-case": (input) => input.toUpperCase(),
  "sentence-case": (input) => input.charAt(0).toUpperCase() + input.slice(1),
};

/** @commitlint/ensure case(): quoted text dropped, then the target case compared. */
const ensureCase = (raw: string, target: string): boolean => {
  const input = raw
    .replace(/`.*?`|".*?"|(?<![\p{L}\p{M}\p{N}])'.*?'(?![\p{L}\p{M}\p{N}])/gu, "")
    .trim();
  const transformed = MIRRORED_CASES[target]?.(input) ?? "";
  return transformed === "" || /^\d/u.test(transformed) || transformed === input;
};

/**
 * A subject-case/type-case rule this check can mirror exactly, "off", or a
 * reason it cannot. start-case and pascal-case only ever match a subject
 * starting with a capital, so a `never` list that also holds sentence-case
 * already refuses them.
 */
const readCaseRule = (
  rules: Record<string, unknown>,
  name: string,
): CaseRule | "off" | "unmirrored" | null => {
  const rule = rules[name];
  if (rule === undefined) return null;
  if (!Array.isArray(rule) || rule[0] === 0) return "off";
  const [level, when = "always", value = []] = rule as [unknown, unknown, unknown];
  if (typeof level !== "number" || (when !== "always" && when !== "never")) return "unmirrored";
  const cases = [value].flat();
  if (!cases.every((entry) => typeof entry === "string")) return "unmirrored";
  const subsumed = (entry: string) =>
    name === "subject-case" &&
    when === "never" &&
    cases.includes("sentence-case") &&
    (entry === "start-case" || entry === "pascal-case");
  if (!cases.every((entry) => entry in MIRRORED_CASES || subsumed(entry))) return "unmirrored";
  return { level, when, cases };
};

/** Why `value` fails a subject-case/type-case rule, as commitlint reads it, or null. */
const caseProblem = (rule: CaseRule, value: string, part: "subject" | "type"): string | null => {
  const matched = rule.cases.filter((entry) => entry in MIRRORED_CASES && ensureCase(value, entry));
  const label = `PR title ${part} ${JSON.stringify(value)}`;
  if (rule.when === "never" && matched.length)
    return `${label} must not be ${matched.join(", ")} (commitlint ${part}-case)`;
  if (rule.when === "always" && !matched.length)
    return `${label} must be ${rule.cases.join(", ")} (commitlint ${part}-case)`;
  return null;
};

/** Mirror of @commitlint/is-ignored's default ignores, applied to the title. */
const DEFAULT_IGNORES: RegExp[] = [
  /^((Merge pull request)|(Merge (.*?) into (.*?)|(Merge branch (.*?)))(?:\r?\n)*$)/m,
  /^(Merge tag (.*?))(?:\r?\n)*$/m,
  /^(R|r)evert (.*)/,
  /^(R|r)eapply (.*)/,
  /^(amend|fixup|squash)!/,
  /^(Merged (.*?)(in|into) (.*)|Merged PR (.*): (.*))/,
  /^Merge remote-tracking branch(\s*)(.*)/,
  /^Automatic merge(.*)/,
  /^Auto-merged (.*?) into (.*)/,
  /^(chore(\([^)]+\))?:\s*)?v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?\s*$/,
];

type TitleRead = { rules: TitleRules | null; note: string | null };
const UNCHECKED = (what: string): TitleRead => ({
  rules: null,
  note: `commitlint config is ${what}; title not pre-checked, CI checks it`,
});

/** A JSON rule `[level, "always"|"never", value]`: its level and value, or null when unreadable or "never". */
const readRule = (
  rules: Record<string, unknown>,
  name: string,
): { level: number; value: unknown } | "off" | null => {
  const rule = rules[name];
  if (rule === undefined) return null;
  if (!Array.isArray(rule) || typeof rule[0] !== "number") return "off";
  if (rule[0] === 0 || rule[1] === "never") return "off";
  return { level: rule[0], value: rule[2] };
};

/**
 * The title rules of the repo's commitlint config. JSON configs are read
 * (extending nothing but config-conventional), a JS/TS one only for
 * config-conventional's header length; any other form is left to CI with a
 * note, so the check never refuses a title commitlint accepts.
 */
function titleRules(cwd: string): TitleRead {
  let root: string;
  try {
    root = checkRoot(cwd);
  } catch (error) {
    unlessStopped(error);
    return { rules: null, note: null };
  }
  let text: string | null = null;
  let name = "";
  for (const candidate of COMMITLINT_FILES) {
    const full = path.join(root, candidate);
    if (!existsSync(full)) continue;
    text = readFileSync(full, "utf8");
    name = candidate;
    break;
  }
  if (text === null) {
    try {
      const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
        commitlint?: unknown;
      };
      if (pkg.commitlint === undefined) return { rules: null, note: null };
      text = JSON.stringify(pkg.commitlint);
    } catch {
      return { rules: null, note: null };
    }
  }
  if (/\.[cm]?[jt]s$/u.test(name)) {
    // #939: never executed; one naming config-conventional and setting no
    // header-max-length of its own gets that preset's 100, and nothing else.
    if (!/config-conventional/u.test(text) || /header-max-length/u.test(text))
      return UNCHECKED("JS/TS");
    // The preset's case and full-stop rules too, each only while the file never names it.
    const unnamed = (rule: string) => !new RegExp(rule, "u").test(text);
    return {
      rules: {
        types: null,
        maxHeader: { level: 2, value: 100 },
        format: 0,
        defaultIgnores: true,
        subjectCase: unnamed("subject-case") ? CONVENTIONAL_CASES.subjectCase : null,
        typeCase: unnamed("type-case") ? CONVENTIONAL_CASES.typeCase : null,
        fullStop: unnamed("subject-full-stop") ? CONVENTIONAL_CASES.fullStop : null,
      },
      note: null,
    };
  }
  let config: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return UNCHECKED("not a plain JSON object");
    config = parsed as Record<string, unknown>;
  } catch {
    return UNCHECKED(/\.ya?ml$|^\.commitlintrc$/u.test(name) ? "YAML" : "unreadable");
  }
  if (config.ignores !== undefined) return UNCHECKED("using custom ignores");
  const extend = config.extends === undefined ? [] : [config.extends].flat();
  const known = (entry: unknown) =>
    typeof entry === "string" && /^(@commitlint\/)?config-conventional$/u.test(entry);
  if (!extend.every(known)) return UNCHECKED("extending a shareable config");
  const rules: TitleRules = {
    types: null,
    maxHeader: null,
    format: 0,
    defaultIgnores: config.defaultIgnores !== false,
    subjectCase: null,
    typeCase: null,
    fullStop: null,
  };
  if (extend.length) {
    rules.types = { level: 2, values: CONVENTIONAL_TYPES };
    rules.maxHeader = { level: 2, value: 100 };
    rules.format = 2;
    Object.assign(rules, CONVENTIONAL_CASES);
  }
  const own = (config.rules ?? {}) as Record<string, unknown>;
  const types = readRule(own, "type-enum");
  if (types === "off") rules.types = null;
  else if (types && Array.isArray(types.value))
    rules.types = { level: types.level, values: types.value.map(String) };
  const max = readRule(own, "header-max-length");
  if (max === "off") rules.maxHeader = null;
  else if (max && typeof max.value === "number")
    rules.maxHeader = { level: max.level, value: max.value };
  for (const rule of ["type-empty", "subject-empty"]) {
    const read = readRule(own, rule);
    if (read === "off") rules.format = 0;
    else if (read) rules.format = Math.max(rules.format, read.level);
  }
  const unmirrored: string[] = [];
  for (const [rule, key] of [
    ["subject-case", "subjectCase"],
    ["type-case", "typeCase"],
  ] as const) {
    const read = readCaseRule(own, rule);
    if (read === "off") rules[key] = null;
    else if (read === "unmirrored") {
      rules[key] = null;
      unmirrored.push(rule);
    } else if (read) rules[key] = read;
  }
  const stop = own["subject-full-stop"];
  if (Array.isArray(stop)) {
    const [level, when = "always", value = "."] = stop as [unknown, unknown, unknown];
    if (level === 0) rules.fullStop = null;
    else if (
      typeof level === "number" &&
      (when === "always" || when === "never") &&
      typeof value === "string"
    )
      rules.fullStop = { level, when, value };
    else {
      rules.fullStop = null;
      unmirrored.push("subject-full-stop");
    }
  }
  return {
    rules,
    note: unmirrored.length
      ? `commitlint ${unmirrored.join(", ")} not mirrored here; title not pre-checked against it, CI checks it`
      : null,
  };
}

/**
 * Checks a PR title against the repo's commitlint rules. `error` names the
 * rule and length a level-2 rule refuses; `notes` carry level-1 warnings and
 * the "left to CI" note. Anything not readable exactly is not enforced.
 */
export function checkPrTitle(
  cwd: string,
  title: string,
): { error: string | null; notes: string[]; maxHeader?: number } {
  const { rules, note } = titleRules(cwd);
  if (!rules) return { error: null, notes: note ? [note] : [] };
  const header = title.split("\n", 1)[0] ?? "";
  if (rules.defaultIgnores && DEFAULT_IGNORES.some((pattern) => pattern.test(title)))
    return { error: null, notes: [] };
  const problems: Array<{ level: number; message: string }> = [];
  const parsed = /^(\w*)(?:\((.*)\))?!?: (.*)$/u.exec(header);
  if (rules.format && (!parsed || !parsed[1] || !parsed[3]?.trim()))
    problems.push({
      level: rules.format,
      message: `PR title ${JSON.stringify(header)} is not a Conventional Commit "<type>(<scope>): <subject>" (commitlint type-empty/subject-empty); the squash-merge title is the commit and CI lints it`,
    });
  else if (parsed && rules.types && !rules.types.values.includes(parsed[1]))
    problems.push({
      level: rules.types.level,
      message: `PR title type "${parsed[1]}" is not allowed (commitlint type-enum: ${rules.types.values.join(", ")})`,
    });
  const [, type = "", , subject = ""] = parsed ?? [];
  const typeCase = rules.typeCase && type ? caseProblem(rules.typeCase, type, "type") : null;
  if (rules.typeCase && typeCase) problems.push({ level: rules.typeCase.level, message: typeCase });
  // subject-case skips a subject that does not open with a cased letter.
  const subjectCase =
    rules.subjectCase && /^[\p{Ll}\p{Lu}\p{Lt}]/iu.test(subject.trimStart())
      ? caseProblem(rules.subjectCase, subject, "subject")
      : null;
  if (rules.subjectCase && subjectCase) {
    // Only a plain capitalized word is lowered; `README` or `OpenCode` is left to the author.
    const lowered = subject.charAt(0).toLowerCase() + subject.slice(1);
    const retry =
      rules.subjectCase.when === "never" &&
      /^\p{Lu}\p{Ll}*(?:[\s,.:;]|$)/u.test(subject) &&
      !caseProblem(rules.subjectCase, lowered, "subject")
        ? `; e.g. ${JSON.stringify(header.slice(0, header.length - subject.length) + lowered)}`
        : "";
    problems.push({ level: rules.subjectCase.level, message: `${subjectCase}${retry}` });
  }
  if (rules.fullStop) {
    // subject-full-stop reads the header; a header ending in its colon or "..." passes.
    const colon = header.indexOf(":");
    const stop = header.at(-1) === rules.fullStop.value && !header.endsWith("...");
    const skipped = colon > 0 && colon === header.length - 1;
    if (!skipped && stop !== (rules.fullStop.when === "always"))
      problems.push({
        level: rules.fullStop.level,
        message: `PR title ${rules.fullStop.when === "never" ? "may not" : "must"} end with ${JSON.stringify(rules.fullStop.value)} (commitlint subject-full-stop)`,
      });
  }
  const limit = rules.maxHeader ? Math.max(1, rules.maxHeader.value - SQUASH_SUFFIX_RESERVE) : 0;
  const tooLong = rules.maxHeader !== null && header.length > limit;
  if (rules.maxHeader && tooLong)
    problems.push({
      level: rules.maxHeader.level,
      message: `PR title is ${header.length} characters, over the ${limit} allowed (commitlint header-max-length ${rules.maxHeader.value}, less ${SQUASH_SUFFIX_RESERVE} kept for the " (#N)" a GitHub squash merge appends); shorten it by ${header.length - limit}`,
    });
  const refused = problems.filter((problem) => problem.level >= 2);
  const warnings = problems
    .filter((problem) => problem.level < 2)
    .map((p) => `warning: ${p.message}`);
  return {
    error: refused.length ? refused.map((problem) => problem.message).join("; ") : null,
    notes: note ? [...warnings, note] : warnings,
    ...(tooLong && rules.maxHeader && rules.maxHeader.level >= 2 ? { maxHeader: limit } : {}),
  };
}

/** What create and edit keep free in the header for GitHub's squash suffix " (#n)", up to #9999 (#939). */
const SQUASH_SUFFIX_RESERVE = " (#9999)".length;

/**
 * pr merge's check of the GitHub squash header `<title> (#n)` against the
 * repo's level-2 header-max-length (#939): the refusal with a shortened
 * `pr edit` retry, or null. Undefined when the repo sets no such limit.
 */
export function squashHeaderCheck(cwd: string): MergeInput["squashHeader"] {
  const { rules } = titleRules(cwd);
  const max = rules?.maxHeader;
  if (!rules || !max || max.level < 2) return undefined;
  return (title, number) => {
    const header = squashHeaderOf(title.split("\n", 1)[0] ?? "", number);
    if (header.length <= max.value) return null;
    if (rules.defaultIgnores && DEFAULT_IGNORES.some((pattern) => pattern.test(header)))
      return null;
    const shorter = shortenTitle(title, max.value - ` (#${number})`.length);
    return {
      error: `title_too_long: the squash commit header ${JSON.stringify(header)} is ${header.length} characters, over the ${max.value} allowed (commitlint header-max-length); it is the PR title with its " (#${number})"`,
      unblock: `workit pr edit --pr ${number} --title ${shellQuote(shorter)}  # then workit pr merge again; or --subject <header of at most ${max.value} characters>`,
    };
  };
}

/** A usage refusal (exit code) when the title breaks a commitlint rule; notes and warnings go to stderr. */
function refuseTitle(
  io: Io,
  title: string,
  line: string,
  retry?: (title: string) => string,
): number | null {
  const checked = checkPrTitle(io.cwd, title);
  for (const note of checked.notes) io.stderr(`${note}\n`);
  if (!checked.error) return null;
  const shorter = checked.maxHeader ? shortenTitle(title, checked.maxHeader) : null;
  return usage(
    io,
    checked.error,
    shorter && retry
      ? `Retry as: ${retry(shorter)}  # or your own title of at most ${checked.maxHeader} characters`
      : line,
  );
}

/** `title`'s first line cut at a word to at most `max` characters. */
export function shortenTitle(title: string, max: number): string {
  const header = title.split("\n", 1)[0] ?? "";
  if (header.length <= max) return header;
  const cut = header.slice(0, max + 1);
  const colon = header.indexOf(": ");
  const minSpace = colon >= 0 ? colon + 2 : 0;
  const space = cut.lastIndexOf(" ");
  const atWord = space > minSpace ? cut.slice(0, space).replace(/[\s,;:.-]+$/u, "") : "";
  if (atWord.length > minSpace) return atWord;
  return header.slice(0, max).replace(/[\s,;:.-]+$/u, "");
}

/** `workit pr <sub> <argv>` with `--<flag>` set to `value`, quoted for a POSIX shell. */
const withValue = (sub: string, argv: readonly string[], flag: string, value: string): string => {
  const out: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === flag) {
      out.push(flag, value);
      index += 1;
    } else if (arg.startsWith(`${flag}=`)) out.push(flag, value);
    else out.push(arg);
  }
  return `workit pr ${sub} ${out.map(shellQuote).join(" ")}`;
};
const withTitle = (sub: string, argv: readonly string[], title: string): string =>
  withValue(sub, argv, "--title", title);

const STATUS_USAGE = "workit pr status [<n> | --pr <n> | --branch <b>] [--log-lines 60] [--json]";
/** Every forge call of one `pr create` together, under a typical 120 s host shell timeout (#644). */
const PR_CREATE_BUDGET_MS = 90_000;

const CREATE_USAGE =
  'workit pr create [--base <b> | --track <t>] (--title <t ≤100 chars> [--body <text> | --body-file <f|->] | --fill) [--issue <#n|ID|url>… [--refs]] [--label <l>]… [--reviewer <login>]… [--draft] [--changelog "<Section>: <entry>"… | --no-changelog <reason>] [--no-deslop <reason>] [--json]';
const MERGE_USAGE =
  "workit pr merge [<n> | --pr <n>] [--squash|--merge|--rebase | --method squash|merge|rebase] [--subject <s>] [--body <b> | --body-file <f|->] [--delete-branch | --keep-branch] [--unverified --reason <why>] [--base-red-ok --reason <why>] [--others-pr --reason <why>] [--allow-failing <check>… --reason <why>] [--unreported-ok --reason <why>] [--json]";
const READY_USAGE =
  "workit pr ready [<n> | --pr <n>] [--undo] [--others-pr --reason <why>] [--json]";
const EDIT_USAGE =
  "workit pr edit [<n> | --pr <n>] [--title <t>] [--body-file <f|->] [--add-label <l>]… [--remove-label <l>]… [--add-reviewer <login>]… [--base <b>] [--others-pr --reason <why>] [--json]";
const CLOSE_USAGE =
  "workit pr close [<n> | --pr <n>] [--comment <text> | --comment-file <f|->] [--others-pr --reason <why>] [--json]";
const THREADS_USAGE = "workit pr threads [<n> | --pr <n>] [--json]";
const REPLY_USAGE =
  "workit pr reply [<n> | --pr <n>] --thread <id> [--body-file <f|->] [--resolve] [--json]";
const TEMPLATE_USAGE = "workit pr template [--json]";
const USAGE =
  "workit pr status|create|template|merge|land|ready|edit|close|threads|reply ... (workit help pr)";

/**
 * The flags of a verb that acts on one PR, where a bare `<n>` means `--pr <n>`
 * (#1173). Two different numbers are refused; any other bare word is too,
 * naming the option it is nearest to.
 */
function parsePrFlags(argv: readonly string[], spec: FlagSpec): ParsedFlags | string {
  const flags = parseFlags(argv, { ...spec, pr: "list" });
  if (typeof flags === "string") return flags;
  const { numbers, stray } = prArgs(argv, spec) ?? { numbers: [], stray: flags.positionals };
  if (stray.length) {
    const near = closest(stray[0], Object.keys(spec));
    return `unexpected argument ${stray[0]}${near ? `; did you mean --${near}?` : ""}`;
  }
  if (numbers.length > 1) return `two PR numbers: ${numbers.join(" and ")}; pass one`;
  const [pr] = numbers;
  return {
    ...flags,
    positionals: [],
    values: pr === undefined ? flags.values : { ...flags.values, pr },
  };
}

/** The command that sets the workspace's prTemplate. */
const prTemplateHint = (workspace: string | null, value: string): string =>
  workspace
    ? personLine(["workit", "workspace", "set", workspace, `prTemplate=${value}`])
    : `workit workspace set <workspace> prTemplate=${value}`;

/**
 * The workspace's PR template, or the exit code of the refusal when its
 * setting names a template this repo does not have.
 */
function prTemplateFor(io: Io): { template: PrTemplate; workspace: string | null } | number {
  const configured = workspacePrTemplate(io.cwd);
  const resolved = resolvePrTemplate(io.cwd, configured.setting);
  if (resolved.ok) return { template: resolved.template, workspace: configured.workspace };
  const what =
    resolved.setting === "repo"
      ? `prTemplate is repo and this repo has no PR template (looked in ${resolved.lookedIn.join(", ")})`
      : `prTemplate is ${resolved.setting} and that file is not in this repo`;
  return emit(
    io,
    fail("blocked", `pr_template_missing: ${what}; opened nothing`, {
      data: {
        reason: "pr_template_missing",
        setting: resolved.setting,
        lookedIn: resolved.lookedIn,
      },
      unblock: `add the template, or ${prTemplateHint(configured.workspace, "workit")}  # or prTemplate=auto`,
    }),
  );
}

async function template(argv: string[], io: Io): Promise<number> {
  const flags = parseFlags(argv, {});
  if (typeof flags === "string") return usage(io, flags, TEMPLATE_USAGE);
  if (flags.positionals.length)
    return usage(io, `unexpected argument ${flags.positionals[0]}`, TEMPLATE_USAGE);
  const found = prTemplateFor(io);
  if (typeof found === "number") return found;
  const { template: chosen } = found;
  return emit(io, ok(chosen), (data: PrTemplate) => [
    data.path
      ? `template: ${data.path} (the repo's, prTemplate ${data.setting})`
      : `template: Workit's (prTemplate ${data.setting}${data.setting === "auto" ? ": this repo has no PR template" : ""}; guidance in the ship skill's references/pr-body.md)`,
    data.enforced
      ? `fill every heading (${data.headings.join(", ")}) and replace each <!-- --> comment; workit pr create refuses a body that does not`
      : `a suggestion: fill every heading (${data.headings.join(", ")}) and replace each <!-- --> comment; workit pr create checks it only with ${prTemplateHint(found.workspace, "workit")}`,
    "",
    data.content.trimEnd(),
  ]);
}

/**
 * The places a relative `--body-file` may name, first match wins: the shell's
 * directory (PWD), where the caller typed it, since `--cwd` moves only the
 * repository context (#643); then `--cwd` itself, for a host that starts
 * workit elsewhere than its inherited PWD.
 */
const bodyFileCandidates = (io: Io, file: string): string[] => {
  if (path.isAbsolute(file)) return [file];
  const shell = io.env.PWD;
  const dirs = shell && path.isAbsolute(shell) ? [shell, io.cwd] : [io.cwd];
  return [...new Set(dirs.map((dir) => path.resolve(dir, file)))];
};

/** CRLF or a lone CR (a Windows editor) posts as LF: forges keep the bytes they get. */
const lf = (text: string): string => text.replace(/\r\n?/gu, "\n");

/** `--body-file <path>`, or `-` for stdin. A string is the usage error. */
function readBodyFile(io: Io, file: string): { body: string } | string {
  if (file === "-")
    try {
      return { body: lf(forgeDeps.readStdin()) };
    } catch {
      return "cannot read --body-file - (stdin)";
    }
  const candidates = bodyFileCandidates(io, file);
  const found = candidates.find((candidate) => existsSync(candidate));
  try {
    if (found) return { body: lf(readFileSync(found, "utf8")) };
  } catch {
    return `cannot read --body-file ${found}`;
  }
  return `cannot read --body-file ${file}: no such file at ${candidates.join(" or ")}; pass an absolute path, or --body-file - with the body on stdin`;
}

const prLabel = (kind: string, number: number): string =>
  `${kind === "github" ? "PR #" : "MR !"}${number}`;

async function status(argv: string[], io: Io): Promise<number> {
  const flags = parsePrFlags(argv, {
    branch: "value",
    "log-lines": "value",
  });
  if (typeof flags === "string") return usage(io, flags, STATUS_USAGE);
  const picked = selector(flags);
  if (typeof picked === "string") return usage(io, picked, STATUS_USAGE);
  const { pr, branch: pickedBranch } = picked;
  const logLines =
    flags.values["log-lines"] === "0" ? 0 : positiveInt(flags.values["log-lines"], "--log-lines");
  if (typeof logLines === "string") return usage(io, logLines, STATUS_USAGE);
  if (logLines !== null && logLines > 500)
    return usage(io, "--log-lines is capped at 500", STATUS_USAGE);

  const connected = connect(io, pickedBranch);
  if (!connected.ok) return forgeFail(io, connected);
  const report = prStatusReport(io.cwd, connected.data, {
    pr,
    branch: pickedBranch,
    logLines: logLines ?? 60,
    identity: connected.data.identity,
    actor: actorFromEnv(io.env),
  });
  if (!report.ok) return forgeFail(io, report);
  const doc = report.data.doc;
  const hint = nextHint(doc.next, doc.number, `${connected.data.baseRemote}/${doc.base}`);
  const issues = issuesBlock(io.cwd, doc);
  return emit(
    io,
    ok({
      ...doc,
      nextHint: hint,
      verdict: verdictBlock(io.cwd, doc.head.branch, doc, actorFromEnv(io.env)),
      issues,
    }),
    (data) => {
      const lines = renderStatus(data);
      if (data.issues?.length)
        lines.splice(
          1,
          0,
          `issues: ${data.issues.map((entry) => `${entry.tracker === "youtrack" ? entry.issue : (entry.url ?? `${entry.repo ?? ""}#${entry.issue}`)} (${entry.relation})`).join(", ")}`,
        );
      // `next:` stays the last line.
      lines.splice(
        lines.length - 1,
        0,
        data.verdict?.merge
          ? `verdict: ${mergedVerdictLine(data.verdict.merge)}`
          : data.verdict
            ? `verdict: ${data.verdict.accepted ? `accepted (${acceptedHow(data.verdict)})` : data.verdict.review === "self-reviewed" ? "self-reviewed (author's own verdict; not independent)" : `not accepted (${data.verdict.reasons.join(", ") || data.verdict.basis})`}`
            : "verdict: unknown (ledger unreadable)",
      );
      if (data.verdict?.setNote && !data.verdict.merge)
        lines.splice(lines.length - 1, 0, `set verdict: ${data.verdict.setNote}`);
      if (data.verdict?.reverify && !data.verdict.merge)
        lines.splice(
          lines.length - 1,
          0,
          `reverify: focused (${data.verdict.reverify.files.join(", ")}): re-check only the change since ${data.verdict.reverify.since.slice(0, 12)} and reuse green CI`,
        );
      if (data.verdict?.lane)
        lines.splice(
          lines.length - 1,
          0,
          `lane: ${data.verdict.lane.lane} (${data.verdict.lane.reasons.join("; ")}); merge needs ${NEED_TEXT[data.verdict.lane.need]}${data.verdict.lane.classification === "dependency-bump" && data.verdict.lane.need === "self" ? ` with ${DEPENDENCY_BUMP_EVIDENCE}` : ""}${data.verdict.lane.verification === "proportional" ? "" : ` (verification: ${data.verdict.lane.verification})`}${data.verdict.lane.missing ? `; missing: ${data.verdict.lane.missing}` : ""}`,
        );
      if (data.verdict?.reviewPlan && !data.verdict.merge) {
        const plan = data.verdict.reviewPlan;
        if (plan.refuse)
          lines.splice(
            lines.length - 1,
            0,
            `review: refused (${plan.refuse}): ${plan.refuseReason ?? plan.refuse}`,
          );
        else if (plan.tier !== "none") {
          const scope =
            plan.scope.kind === "delta"
              ? `delta(since ${plan.scope.since.slice(0, 12)}, ${plan.scope.files.length} file${plan.scope.files.length === 1 ? "" : "s"})`
              : "full";
          lines.splice(
            lines.length - 1,
            0,
            `review: tier ${plan.tier}, round ${plan.round}/${plan.maxRounds}, scope ${scope}`,
          );
        }
      }
      for (const warning of data.verdict?.lane?.warnings ?? [])
        lines.splice(lines.length - 1, 0, `warning: ${warning}`);
      // The step that clears `next`, right above it.
      if (data.nextHint) lines.splice(lines.length - 1, 0, `do: ${data.nextHint}`);
      return lines;
    },
  );
}

/** The issues `pr.linked` rows record for this PR; null when the ledger is unreadable. */
function issuesBlock(cwd: string, doc: { number: number; repo: string }): LinkedIssue[] | null {
  const rows = linkRows(cwd);
  if (!rows.ok) return null;
  return linkedIssues(rows.value, { pr: doc.number, repo: doc.repo });
}

const NEED_TEXT = {
  none: "no verdict",
  self: "the author's own --self verdict (or an independent one)",
  "non-author": "an accepted non-author verdict",
} as const;

/** How a merged PR landed, from its `pr.merged` row ("untracked": workit did not merge it). */
type MergeRecord = {
  head: string | null;
  verdictId: string | null;
  /** How the merge was reviewed (rows before review lanes carry none). */
  review?: string;
  lane?: string;
  unverified: boolean;
  /** Only the intent row: the merge call failed, yet the forge merged. */
  intentOnly?: boolean;
};

const mergedVerdictLine = (landed: MergeRecord | "untracked"): string =>
  landed === "untracked"
    ? "merged outside workit (no merge record)"
    : landed.unverified
      ? `merged unverified at ${(landed.head ?? "?").slice(0, 12)} (recorded bypass)`
      : landed.lane === "none" && !landed.verdictId
        ? `merged at ${(landed.head ?? "?").slice(0, 12)} with no verdict (lane none)`
        : landed.review === "self-reviewed"
          ? `merged self-reviewed (lane self) with the author's verdict ${landed.verdictId ?? "?"} at ${(landed.head ?? "?").slice(0, 12)}`
          : `merged with accepted verdict ${landed.verdictId ?? "?"} at ${(landed.head ?? "?").slice(0, 12)}${landed.intentOnly ? " (merge intent recorded; the merge call itself failed)" : ""}`;

/**
 * S12: the S13 verdict for the PR's head branch (fresh, carried through a
 * rebase or restack, or stale), read-only. Null when the ledger is unreadable.
 */
function verdictBlock(
  cwd: string,
  branch: string,
  doc: {
    state: string;
    number: number;
    base: string;
    head: { sha: string };
    checks?: { state: string };
  },
  actor?: LedgerActor,
) {
  const ledger = verdictRows(cwd);
  if (!ledger.ok) return null;
  const check = checkVerdictsCovered(cwd, branch, ledger.value, {
    ci: doc.checks?.state ?? null,
  });
  // A merged PR's verdict is the one its merge was accepted on: the branch
  // has moved on or been deleted, so a fresh check would read as stale.
  let landed: MergeRecord | "untracked" | null = null;
  if (doc.state === "merged") {
    // Only the CLI's own chained merge record, for this PR on this base (one
    // clone can merge PR #N on two forge repos); else its merge intent, written
    // before a merge call that failed although the forge merged.
    const merges = mergeRows(cwd);
    const mine = (type: string) =>
      (merges.ok ? merges.value : []).findLast(
        (candidate) =>
          candidate.type === type && candidate.pr === doc.number && candidate.base === doc.base,
      );
    const merged = mine("pr.merged");
    const row = merged ?? mine("pr.merge.intent");
    landed = row
      ? {
          head: typeof row.head === "string" ? row.head : null,
          verdictId: typeof row.verdictId === "string" ? row.verdictId : null,
          ...(typeof row.review === "string" ? { review: row.review } : {}),
          ...(typeof row.lane === "string" ? { lane: row.lane } : {}),
          unverified: row.unverified !== undefined && row.unverified !== null,
          ...(merged ? {} : { intentOnly: true }),
        }
      : "untracked";
  }
  // The open PR's review lane and what the merge gate asks for it.
  const gate =
    doc.state === "merged" || !doc.head.sha
      ? null
      : prLaneGate(cwd, check, {
          branch,
          base: doc.base,
          head: doc.head.sha,
          ci: doc.checks?.state ?? null,
        });
  const met =
    gate !== null && gate.satisfied && (gate.need === "none" || check.head === doc.head.sha);
  if (met && actor)
    recordGate(cwd, ledger.value, {
      actor,
      branch,
      head: doc.head.sha,
      pr: doc.number,
      gate,
      check,
    });
  const reviewPlan =
    gate !== null && doc.state !== "merged" && doc.head.sha
      ? planReview(cwd, {
          branch,
          head: doc.head.sha,
          base: doc.base,
          ci: doc.checks?.state ?? null,
          lane: gate.lane,
          host: actor && actor.host !== "cli" ? actor.host : "claude_code",
        })
      : null;
  return {
    merge: landed,
    lane: gate
      ? {
          lane: gate.lane.lane,
          reasons: gate.lane.reasons,
          lines: gate.lane.lines,
          files: gate.lane.files,
          riskFiles: gate.lane.riskFiles,
          classification: gate.lane.classification ?? null,
          missing: gate.missing ?? null,
          base: gate.lane.base,
          verification: gate.verification,
          warnings: [untrackedRiskPathsWarning(cwd)].filter((line) => line !== null),
          need: gate.need,
          satisfied: gate.satisfied && (gate.need === "none" || check.head === doc.head.sha),
        }
      : null,
    reviewPlan: reviewPlan
      ? {
          tier: reviewPlan.tier,
          round: reviewPlan.round,
          maxRounds: reviewPlan.maxRounds,
          failedRounds: reviewPlan.failedRounds,
          scope: reviewPlan.scope,
          ...(reviewPlan.refuse
            ? { refuse: reviewPlan.refuse, refuseReason: reviewPlan.refuseReason }
            : {}),
        }
      : null,
    accepted: check.accepted.accepted,
    review: check.review,
    basis: check.current.basis,
    reasons: check.accepted.reasons as string[],
    head: check.head,
    verdictId:
      check.accepted.accepted && typeof check.accepted.verdict?.id === "string"
        ? check.accepted.verdict.id
        : null,
    carry: check.cover || check.set ? null : check.carry,
    cover: check.cover,
    set: check.set,
    setNote: check.setNote,
    reverify: check.reverify,
  };
}

/**
 * A `pr.gate` row (#891): the merge gate read as met for this head, and by
 * what. The Stop hook reads it instead of recomputing set and stack verdicts
 * or the sealed additiveRiskPaths, which its bundle cannot carry. Once per head
 * while it stands (gateStands): a void or an expired set cover lets a new one in.
 */
function recordGate(
  cwd: string,
  rows: readonly ReadRow[],
  input: {
    actor: LedgerActor;
    branch: string;
    head: string;
    pr: number;
    gate: { need: string; verdictId: string | null; lane: { lane: string } };
    check: { set: SetCover | null; cover: StackCover | null };
  },
): void {
  if (gateRows(cwd, input.branch, input.head).some((row) => gateStands(cwd, row, rows))) return;
  appendObserved(cwd, {
    type: "pr.gate",
    actor: input.actor,
    branch: input.branch,
    head: input.head,
    pr: input.pr,
    lane: input.gate.lane.lane,
    need: input.gate.need,
    verdictId: input.gate.verdictId,
    via: input.check.set ? "set" : input.check.cover ? "stack" : "own",
    // The Stop hook stops trusting a set cover when it expires.
    ...(input.check.set ? { expires: input.check.set.expires } : {}),
  });
}

/**
 * The verdict a merge went through on, said the way the gate read it (#505):
 * "accepted" only for an accepted verdict, never for the author's own (lane
 * self) or for a lane that needs none.
 */
const mergedOnLine = (verdict: {
  accepted: boolean;
  verdictId: string | null;
  review: string;
  lane: string;
  cover?: StackCover | null;
  set?: SetCover | null;
  carry?: CarryNote | null;
}): string => {
  if (verdict.review === "self-reviewed")
    return `self-reviewed (lane ${verdict.lane}): the author's verdict ${verdict.verdictId ?? "?"}; no independent verdict accepted for that head`;
  if (!verdict.verdictId) return `no verdict required (lane ${verdict.lane})`;
  if (!verdict.accepted && !verdict.cover && !verdict.set && !verdict.carry)
    return `verdict ${verdict.verdictId} satisfied lane ${verdict.lane}; not an accepted independent verdict for that head`;
  return `verdict ${verdict.verdictId} accepted for that head${verdict.cover ? ` (stack verdict on ${verdict.cover.branch} @ ${verdict.cover.head.slice(0, 12)})` : verdict.set ? ` (${setCoverLabel(verdict.set)})` : verdict.carry ? ` (${carryLabel(verdict.carry)})` : ""}`;
};

/** How the accepted verdict applies: fresh, carried (and why), a stack verdict above it, or a set verdict. */
const acceptedHow = (verdict: {
  basis: string;
  carry: CarryNote | null;
  cover: StackCover | null;
  set: SetCover | null;
}): string =>
  verdict.cover
    ? `stack verdict ${verdict.cover.verdictId} on ${verdict.cover.branch} @ ${verdict.cover.head.slice(0, 12)}`
    : verdict.set
      ? setCoverLabel(verdict.set)
      : verdict.carry
        ? carryLabel(verdict.carry)
        : verdict.basis;

/**
 * In-process options a calling verb passes; never a flag. `releasePr`: the PR
 * `workit release finish` opens, whose body Workit generates, skips the PR
 * template check.
 */
type CreateInternal = { releasePr?: boolean };

/** `pr create …` for the release PR `workit release finish` opens (no template check). */
export const runReleasePr = (argv: string[], io: Io): Promise<number> =>
  argv[0] === "create"
    ? create(argv.slice(1), io, { releasePr: true })
    : Promise.resolve(usage(io, "the release PR runs pr create only", CREATE_USAGE));

async function create(argv: string[], io: Io, internal: CreateInternal = {}): Promise<number> {
  const flags = parseFlags(argv, {
    base: "value",
    track: "value",
    title: "value",
    body: "value",
    "body-file": "value",
    fill: "boolean",
    draft: "boolean",
    label: "list",
    reviewer: "list",
    "add-label": "list",
    "add-reviewer": "list",
    issue: "list",
    refs: "boolean",
    changelog: "list",
    "no-changelog": "value",
    "no-deslop": "value",
  });
  if (typeof flags === "string") return usage(io, flags, CREATE_USAGE);
  // `pr edit`'s spellings and a bare issue id or URL mean the same on create.
  const labels = [...(flags.lists.label ?? []), ...(flags.lists["add-label"] ?? [])];
  const reviewers = [...(flags.lists.reviewer ?? []), ...(flags.lists["add-reviewer"] ?? [])];
  const stray = flags.positionals.find((word) => !ISSUE_WORD.test(word));
  if (stray !== undefined)
    return usage(
      io,
      `unexpected argument ${stray} (a bare word is read only as an issue: #12, ABC-123 or its URL)`,
      CREATE_USAGE,
    );
  const issues = [...(flags.lists.issue ?? []), ...flags.positionals];
  const skipChangelog = flags.values["no-changelog"]?.trim() ?? null;
  if (skipChangelog === "")
    return usage(io, "--no-changelog needs the reason this PR has no entry", CREATE_USAGE);
  const skipDeslop = flags.values["no-deslop"]?.trim() ?? null;
  if (skipDeslop === "")
    return usage(io, "--no-deslop needs the reason deslop is skipped", CREATE_USAGE);
  const entries: ChangelogEntry[] = [];
  for (const raw of flags.lists.changelog ?? []) {
    const entry = changelogEntry(raw);
    if ("error" in entry) return usage(io, entry.error, CREATE_USAGE);
    entries.push(entry);
  }
  if (entries.length && skipChangelog !== null)
    return usage(io, "pass --changelog or --no-changelog, not both", CREATE_USAGE);
  const fill = flags.booleans.has("fill");
  if (!fill && !flags.values.title) return usage(io, "pass --title <t> or --fill", CREATE_USAGE);
  if (flags.values.body !== undefined && flags.values["body-file"] !== undefined)
    return usage(io, "pass --body or --body-file, not both", CREATE_USAGE);
  let body = flags.values.body ?? null;
  if (flags.values["body-file"] !== undefined) {
    const read = readBodyFile(io, flags.values["body-file"]);
    if (typeof read === "string") return usage(io, read, CREATE_USAGE);
    body = read.body;
  }
  if (flags.values.base !== undefined && flags.values.track !== undefined)
    return usage(
      io,
      "pass --base or --track, not both (--track picks the base for you)",
      CREATE_USAGE,
    );
  announce(
    io,
    `pr create: checking the forge account, the changelog and docs against the base (each git fetch bounded to ${GIT_TIMEOUTS.network / 1000}s), then opening the PR (forge calls bounded to ${PR_CREATE_BUDGET_MS / 1000}s in all); a call that stalls fails naming it`,
  );
  const deadline = forgeDeps.now() + PR_CREATE_BUDGET_MS;
  let base: string | null = flags.values.base ?? null;
  const branch = currentBranch(io.cwd);
  const kind = branchKindOf(branch);
  // Without --base the target is the release track's PR target, else the
  // git-flow route of the branch's kind (release/hotfix -> production,
  // feature/bugfix -> develop), else the workspace default.
  let releaseTrack: ResolvedReleaseTrack | null = null;
  let route: FlowRoute | null = null;
  // A recorded stack's parent comes first, so a stacked child never opens on
  // the trunk; an explicit --base elsewhere is refused (#1049).
  let parents = branch && flags.values.track === undefined ? stackParentsOf(io.cwd, branch) : [];
  let connection: ReturnType<typeof connect> | null = null;
  const reach = () => (connection ??= connect(io, branch, { deadline }));
  // The record may be behind the forge: a parent whose PR merged is no base.
  let unread: string | null = null;
  if (branch && parents.length > 0) {
    const reached = reach();
    if (reached.ok) {
      const open = openParentsOf(io.cwd, reached.data, branch);
      unread = open.unread;
      if (open.merged.length > 0) {
        parents = open.parents;
        if (open.lost && parents.length === 0 && base === null)
          return emit(
            io,
            fail(
              "blocked",
              `parent_base_gone: ${open.lost.branch}, below ${branch}, merged into ${open.lost.base} (${reached.data.forge.kind === "github" ? "PR #" : "MR !"}${open.lost.pr}), and that branch is gone, so the base of this PR cannot be told`,
              { unblock: "workit pr create --base <the branch that holds its work now> …" },
            ),
          );
        if (parents.length === 0) base ??= open.trunk;
        const noun = reached.data.forge.kind === "github" ? "PR #" : "MR !";
        io.stderr(
          `note: ${open.merged.map((item) => `${item.branch} merged as ${noun}${item.pr}`).join(", ")}; the base is ${base ?? parents.join(" or ")} (workit stack sync moves the branch onto it)\n`,
        );
      }
    } else unread = reached.error;
  }
  const stacked = parents.length > 0 && (base === null || parents.includes(base));
  if (parents.length > 0 && !stacked)
    return emit(
      io,
      fail(
        "blocked",
        `not_stack_parent: a recorded stack places ${branch} on ${parents.join(" and ")}, not ${base}; its PR targets that parent (if ${parents.join(" or ")} has merged, \`workit stack sync\` records it and the base falls back)${unread ? `; whether it merged could not be looked up (${unread})` : ""}`,
        {
          unblock: parents
            .map((parent) => `Retry as: ${withValue("create", argv, "--base", parent)}`)
            .join("\n"),
        },
      ),
    );
  if (stacked) {
    if (base === null && parents.length > 1)
      return usage(
        io,
        `recorded stacks place ${branch} on ${parents.join(" and ")}; pass --base <parent>`,
        CREATE_USAGE,
      );
    base ??= parents[0];
  } else if (base) {
    const flow = gitFlowOf(io.cwd);
    const mismatch = flowMismatch(flow, kind, base, "target");
    if (mismatch && flow && kind)
      return emit(
        io,
        fail("blocked", mismatch, {
          unblock: `workit pr create …  # without --base it targets ${flowRoute(flow, kind).target}`,
        }),
      );
  } else {
    const resolved = vcsConfig("resolve", io.cwd, {
      track: flags.values.track ?? null,
    });
    if (resolved.ok === false)
      return emit(
        io,
        fail("blocked", String(resolved.error), {
          unblock: `fix ${path.join(configDir(), "vcs.json")} or pass --base <b>`,
        }),
      );
    releaseTrack = resolved.releaseTrack ?? null;
    // An undetermined release line never picks a target by guess.
    if (releaseTrack?.blocking)
      return emit(
        io,
        fail("blocked", releaseTrack.blocking, {
          unblock: "workit pr create --track <name> …  # or --base <branch>",
        }),
      );
    base = String(resolved.defaultTargetBranch ?? "") || null;
    const flow = releaseTrack?.track ? null : gitFlowOf(io.cwd, base);
    route = flow && kind ? flowRoute(flow, kind) : null;
    if (route) base = route.target;
  }
  if (!base)
    return usage(io, "no default target branch is configured; pass --base <b>", CREATE_USAGE);
  const prTemplate = internal.releasePr ? null : prTemplateFor(io);
  if (typeof prTemplate === "number") return prTemplate;

  // A given title is checked before any forge call but a stack parent's lookup; a --fill title once it is derived.
  const given = flags.values.title
    ? refuseTitle(io, flags.values.title, CREATE_USAGE, (short) => withTitle("create", argv, short))
    : null;
  if (given !== null) return given;
  const connected = reach();
  if (!connected.ok) return forgeFail(io, connected);
  // A configured target this repo does not have (git-flow's develop in a
  // trunk-only repo) gives way to the trunk, as `workit git branch` does; an
  // explicit --base, a stack parent or a release track's target is never replaced.
  let baseNote: string | null = null;
  if (flags.values.base === undefined && !releaseTrack?.track && !stacked) {
    const found = presentBase(io.cwd, base, connected.data.baseRemote);
    if (!found.ok) return forgeFail(io, found);
    const present = found.data;
    if (present.fellBack) {
      baseNote = `${base} does not exist here (no ${connected.data.baseRemote}/${base}, no local ${base}); targeting the trunk ${present.name} (pass --base <b> for another)`;
      base = present.name;
      route = null;
      io.stderr(`note: ${baseNote}\n`);
    }
  }
  let title = flags.values.title ?? "";
  if (fill) {
    const filled = fillFromCommits(io.cwd, connected.data, base);
    if (!filled.ok) return forgeFail(io, filled);
    title ||= filled.data.title;
    body ??= filled.data.body;
  }
  if (!flags.values.title) {
    const filled = refuseTitle(io, title, CREATE_USAGE);
    if (filled !== null) return filled;
  }
  const steps = workspaceChangelog(io.cwd);
  let point: ForkPoint | null = null;
  const forkPoint = () => (point ??= resolveForkPoint(io.cwd, base, connected.data.baseRemote));
  const gate = () =>
    changelogGate({
      cwd: io.cwd,
      mode: steps.changelog,
      title,
      base,
      baseRemote: connected.data.baseRemote,
      paths: steps.paths,
      pathConfigured: steps.pathConfigured,
      skipReason: skipChangelog,
      forkPoint,
    });
  let changelog = gate();
  // `--changelog "<Section>: <entry>"`: write, commit and push the missing
  // entries, then judge again, so the one call opens the PR. The branch may
  // hold some of them already, as after a run that stopped later on.
  const held = changelog.status === "has-entry" ? changelog.added : [];
  const unwritten = entries.filter(
    ({ text }) => !held.some((bullet) => bulletKey(bullet) === bulletKey(text)),
  );
  if (unwritten.length && (changelog.status === "missing" || changelog.status === "has-entry")) {
    const added = await addChangelogEntries(io, changelog.file, unwritten, title);
    if (added !== 0) return added;
    changelog = gate();
  } else if (unwritten.length && changelog.status !== "base-unknown")
    io.stderr(
      `workit: warning: --changelog was not written (${changelogLine(changelog, steps.workspace)})\n`,
    );
  const docs = docsGate({
    cwd: io.cwd,
    mode: steps.docs,
    title,
    body,
    docsPaths: steps.docsPaths,
    forkPoint,
  });
  const checks = checkOutcomes(changelog, docs, steps.workspace, steps.docs);
  const unrecorded = checks.length
    ? recordPrChecks(
        io.cwd,
        { actor: actorFromEnv(io.env), branch, head: headSha(io.cwd), base },
        checks,
      )
    : null;
  if (!io.json) {
    for (const check of checks) io.stdout(`${check.line}\n`);
    if (unrecorded) io.stdout(`ledger: checks not recorded (${unrecorded})\n`);
  }
  const checkData = {
    ...(changelog.status === "off" ? {} : { changelog }),
    ...(docs.status === "off" ? {} : { docs }),
  };
  if (docs.status === "drift-blocked") {
    const refusal = formatDocsDriftRefusal(docs.surface);
    return emit(
      io,
      fail("blocked", refusal.error, {
        data: { reason: "docs_drift_blocked", ...checkData },
        unblock: refusal.unblock,
      }),
    );
  }
  if (changelog.status === "missing")
    return emit(
      io,
      fail(
        "blocked",
        `changelog_required: the workspace's changelog step is ${changelog.mode} and this user-facing PR adds no entry under ## [Unreleased] in ${missingIn(changelog)}${
          changelog.staleBase
            ? ` (compared with this checkout's older copy of the base: the fetch failed: ${changelog.staleBase})`
            : ""
        }${
          changelog.candidates.length
            ? `; this repo has ${changelog.candidates.join(", ")}: to use it, ${pathHint(steps.workspace, changelog.candidates[0])}`
            : ""
        }`,
        {
          data: { reason: "changelog_required", ...checkData },
          unblock: `Retry as: workit pr create ${argv.map(shellQuote).join(" ")} --changelog ${shellQuote(`${changelog.category}: <what users can now do>`)}  # writes, commits and pushes the entry to ${changelog.file} (by hand: ${changelog.command}); or --no-changelog "<why this PR needs no entry>"`,
        },
      ),
    );
  if (changelog.status === "base-unknown")
    return emit(
      io,
      fail(
        "blocked",
        `changelog_base_unknown: ${changelog.remote}/${changelog.base} is not in this checkout (git fetch ${changelog.remote} ${changelog.base}: ${changelog.fetch}), so the Unreleased entry this PR adds cannot be compared with its base; opened nothing`,
        {
          data: { reason: "changelog_base_unknown", ...checkData },
          unblock: `git fetch ${changelog.remote} ${changelog.base}  # a shallow clone: git fetch --unshallow ${changelog.remote} ${changelog.base}; then rerun workit pr create`,
        },
      ),
    );
  const unfilled = prTemplate?.template.enforced
    ? checkPrBody(body ?? "", prTemplate.template)
    : null;
  if (prTemplate && unfilled && (unfilled.missingHeadings.length || unfilled.leftComments.length))
    return emit(io, unfilledTemplate(prTemplate.template, unfilled, prTemplate.workspace));
  if (changelog.status === "skipped")
    body = `${body ?? ""}${body ? "\n\n" : ""}Changelog: no entry (--no-changelog): ${changelog.reason}`;
  const forge = connected.data.forge;
  const planned = planIssueLinks(io.cwd, {
    issues,
    refs: flags.booleans.has("refs"),
    branch,
    forge: { kind: forge.kind, repo: forge.repo, host: forge.apiHost },
  });
  if (!planned.ok) return usage(io, planned.error, CREATE_USAGE);
  const links = planned.data.links;
  planned.data.warnings.push(...umbrellaWarnings(io.cwd, connected.data, links));
  const proven = internal.releasePr ? (body ?? "") : provenBody(io, body ?? "", branch);
  const pointNow = forkPoint();
  const actor = actorFromEnv(io.env);
  const secretScan = scanDiffSecrets(io.cwd, pointNow.fork, pointNow.baseRev);
  if (secretScan.status === "blocked") {
    const refusal = formatSecretDiffRefusal(secretScan, "pr");
    return emit(
      io,
      fail("blocked", refusal.error, {
        data: { reason: "secret_in_diff", hits: secretScan.hits },
        unblock: refusal.unblock,
      }),
    );
  }
  const deslopScan = scanPrDeslop(io.cwd, pointNow.fork);
  const deslopKey = codeKey(io.cwd);
  const deslopStatus = skipDeslop !== null ? "skipped" : deslopScan.status;
  const deslopSummary =
    skipDeslop !== null
      ? `deslop: skipped (--no-deslop): ${skipDeslop}`
      : deslopScan.status === "blocked"
        ? `deslop: blocked (${deslopScan.blockers.length} finding(s) in ${deslopScan.files} file(s))`
        : deslopScan.status === "unavailable"
          ? "deslop: unavailable (base fork point unknown)"
          : `deslop: clean (${deslopScan.counts.narration} narration in ${deslopScan.files} file(s))`;
  appendObserved(io.cwd, {
    type: "deslop.result",
    actor,
    ...deslopKey,
    source: "pr.create",
    status: deslopStatus,
    ...(skipDeslop !== null ? { skipped: true, reason: skipDeslop } : {}),
    what: deslopSummary,
    removed: 0,
    reshapes: 0,
    open: deslopScan.blockers.length,
    counts: deslopScan.counts,
  });
  if (deslopScan.status === "blocked" && skipDeslop === null) {
    const refusal = formatPrDeslopRefusal(deslopScan);
    return emit(
      io,
      fail("blocked", refusal.error, {
        data: { reason: "deslop_blocked", deslop: deslopScan },
        unblock: refusal.unblock,
      }),
    );
  }
  const securitySignals = scanPrSecuritySignals(io.cwd, pointNow.fork);
  const sharedWarnings = warnShared(io, { title, body: body ?? "", fork: () => pointNow.fork });
  const picture = internal.releasePr ? null : pictureAdvice(io.cwd, pointNow.fork, proven);
  const testGuidance = prTestGuidance(io.cwd, { fork: pointNow.fork, title, branch });
  const result = await progressFor(io).run(
    "Opening the pull request",
    () =>
      createPullRequest(
        io.cwd,
        connected.data,
        {
          base,
          title,
          body: withIssueLines(proven, links),
          draft: flags.booleans.has("draft"),
          actor,
          labels,
          reviewers,
        },
        forgeDeps.sleep,
      ),
    (r) => (r.ok ? "done" : "failed"),
  );
  if (!result.ok) return forgeFail(io, result);
  // Only a PR this call opened carries the lines; a reused one keeps its body.
  const opened = result.data.created;
  const linked = opened
    ? recordIssueLinks(io.cwd, result.data, links, {
        actor,
        forge: forge.kind,
        repo: forge.repo,
      })
    : [];
  // A re-run on the open PR posts the YouTrack backlinks the first run left
  // pending once the user said yes (#780).
  const backlinks: BacklinkOutcome[] =
    opened && planned.data.backlink && links.length
      ? await progressFor(io).run("Posting issue backlinks", () =>
          postBacklinks(io.cwd, connected.data, result.data, links, {
            env: io.env,
          }),
        )
      : opened
        ? []
        : await pendingBacklinks(io.cwd, connected.data, result.data, { env: io.env });
  const created = {
    ...result.data,
    issues: links.map((link) => ({
      issue: issueLabel(link),
      tracker: link.tracker,
      relation: link.relation,
      source: link.source,
      line: link.line,
    })),
    linked,
    ...((planned.data.backlink && links.length) || backlinks.length ? { backlinks } : {}),
    ...(planned.data.warnings.length ? { warnings: planned.data.warnings } : {}),
    ...(sharedWarnings.length ? { sharedWarnings } : {}),
    ...(testGuidance ? { testGuidance } : {}),
    ...(picture && result.data.created ? { pictureAdvice: picture } : {}),
    deslop: {
      status: deslopStatus,
      files: deslopScan.files,
      counts: deslopScan.counts,
      ...(skipDeslop !== null ? { skipped: true, reason: skipDeslop } : {}),
      durationMs: deslopScan.durationMs,
    },
    ...(securitySignals ? { securitySignals } : {}),
    ...(releaseTrack ? { releaseTrack } : {}),
    ...(route ? { flow: route } : {}),
    ...(baseNote ? { baseNote } : {}),
    ...checkData,
  };
  return emit(io, ok(created), (data: CreateOutcome & { releaseTrack?: ResolvedReleaseTrack }) => [
    `${data.created ? "opened" : "found open"} ${connected.data.forge.kind === "github" ? "PR #" : "MR !"}${data.number}${data.draft && data.created ? " (draft)" : ""}: ${data.branch} -> ${data.base}  ${data.url}`,
    ...(data.releaseTrack?.name
      ? [`release track: ${data.releaseTrack.name} (${data.releaseTrack.detail})`]
      : []),
    ...(data.releaseTrack?.warnings ?? []).map((warning) => `note: ${warning}`),
    ...(route?.mergeBack
      ? [
          `merge back: git-flow: once ${data.branch} lands on ${route.target}, bring ${route.target} into ${route.mergeBack} (workit pr create --base ${route.mergeBack} opens the back-merge PR from ${data.branch}, or merge locally and run workit git push --release ${route.mergeBack}); tag the release and push it with workit git push --release <tag>`,
        ]
      : []),
    `head ${data.head.slice(0, 12)} verified on the forge`,
    ...issueLines(links, opened, linked, backlinks, data.number),
    ...planned.data.warnings.map((warning) => `note: ${warning}`),
    ...(picture && opened ? [`note: ${picture}`] : []),
    ...(testGuidance ? testGuidance.notes.map((line) => `note: ${line}`) : []),
    ...(testGuidance ? testGuidance.warnings.map((line) => `warning: ${line}`) : []),
    ...(securitySignals ? securitySignals.warnings.map((line) => `warning: ${line}`) : []),
    ...("error" in data.recorded ? [`ledger: not recorded (${data.recorded.error})`] : []),
    `next: ${data.next}${endpointNote(io.cwd)}`,
  ]);
}

/**
 * In a `shared` workspace (#879), warn on stderr for each place the PR names
 * Workit: the title, the body, a doc the branch adds. Never blocks; an
 * unshared workspace resolves no fork point and prints nothing. Returns one
 * hit per line for the `--json` outcome's `sharedWarnings`.
 */
function warnShared(
  io: Io,
  input: { title?: string | undefined; body?: string | undefined; fork: () => string | null },
): SharedHit[] {
  const shared = workspaceShared(io.cwd);
  if (!shared.enabled) return [];
  const { messages, hits } = sharedWorkspaceWarnings({
    cwd: io.cwd,
    workspace: shared.workspace,
    title: input.title,
    body: input.body,
    fork: input.fork(),
  });
  for (const message of messages) io.stderr(`warning: ${message}\n`);
  return hits;
}

/** Test seam: the `workit git` verb that commits and pushes a `--changelog` entry. */
export const prCreateDeps: { git: (argv: string[], io: Io) => Promise<number> } = { git: runGit };

/** A bare `pr create` word read as an issue: `#12`, `12`, `ABC-123`, `owner/name#12` or a URL. */
const ISSUE_WORD = /^(?:#?\d+|[A-Za-z][A-Za-z0-9_]*-\d+|[\w.-]+\/[\w.-]+#\d+|https?:\/\/\S+)$/u;

const CHANGELOG_SECTIONS = ["Added", "Changed", "Deprecated", "Removed", "Fixed", "Security"];

type ChangelogEntry = { section: string; text: string };

/** A bullet's first line as `changelog apply` compares it. */
const bulletKey = (text: string): string =>
  text
    .trim()
    .split("\n", 1)[0]
    .replace(/^[-*]\s+/u, "")
    .trim()
    .toLowerCase();

/** `--changelog "<Section>: <entry>"`: a Keep a Changelog section and its bullet. */
function changelogEntry(raw: string): ChangelogEntry | { error: string } {
  const match = /^\s*([A-Za-z]+)\s*:\s*(.+?)\s*$/su.exec(raw);
  const section = CHANGELOG_SECTIONS.find(
    (name) => name.toLowerCase() === match?.[1]?.toLowerCase(),
  );
  if (section && match) return { section, text: match[2] };
  return {
    error: `--changelog takes "<Section>: <entry>" with a section of ${CHANGELOG_SECTIONS.join(", ")} (got ${JSON.stringify(raw)})`,
  };
}

/**
 * Write the missing Unreleased entries, commit them alone and push: the steps
 * the changelog_required refusal used to hand back. 0, or a refusal that
 * says what the failed step left behind: the edited changelog when the
 * commit is refused, the local commit when the push is.
 */
async function addChangelogEntries(
  io: Io,
  file: string,
  entries: readonly ChangelogEntry[],
  title: string,
): Promise<number> {
  const top = checkRoot(io.cwd);
  const one = entries.length === 1;
  const named = entries.map(({ section, text }) => `"${section}: ${text}"`).join(", ");
  const applied = changelogApply({
    entries: entries.map(({ section, text }) => ({ category: section, text })),
    path: file,
    workspace_root: top,
  });
  if (applied.error)
    return emit(
      io,
      fail(
        "failed",
        `changelog ${one ? "entry" : "entries"} not written to ${file}: ${String(applied.error)}`,
      ),
    );
  // A run whose commit was refused left them in the file: this one goes on from
  // there. Without a change there is nothing to commit, and the gate judges it as it is.
  if (!gitExec(top)("git", ["status", "--porcelain", "--", file]).trim()) return 0;
  if (applied.rolled?.warning) io.stderr(`workit: warning: ${applied.rolled.warning}\n`);
  const scope = /^\w+\(([^)]*)\)/u.exec(title)?.[1];
  const subject = `docs(${scope ? `${scope}` : "changelog"}): add the changelog ${one ? "entry" : "entries"}`;
  const quiet: Io = { ...io, cwd: top, json: false, stdout: () => {} };
  const committed = await prCreateDeps.git(["commit", "-m", subject, "--", file], quiet);
  if (committed !== 0)
    return emit(
      io,
      fail(
        "failed",
        `changelog: the commit of the ${one ? "entry" : "entries"} was refused (above), so ${file} is left edited and uncommitted with ${named}; nothing was pushed and no PR was opened`,
        {
          unblock: `fix what the commit refusal names, then run the same command again, or workit git commit -m ${shellQuote(subject)} -- ${shellQuote(file)}, workit git push, and workit pr create without --changelog`,
        },
      ),
    );
  const pushed = await prCreateDeps.git(["push"], quiet);
  if (pushed !== 0)
    return emit(
      io,
      fail(
        "failed",
        `changelog: the push was refused (above), so the ${one ? "entry is" : "entries are"} committed locally only (${subject}, at HEAD of ${top}); no PR was opened`,
        {
          unblock:
            "fix what the push refusal names, then workit git push and workit pr create without --changelog",
        },
      ),
    );
  if (!io.json)
    io.stdout(
      `changelog: added ${named} to ${file}${rolledNote(applied.rolled)}, committed (${subject}) and pushed\n`,
    );
  return 0;
}

/**
 * Closing links to an issue with open sub-issues: an umbrella that
 * "Closes #n" would close when this PR merges. Best effort; never blocks.
 */
function umbrellaWarnings(
  cwd: string,
  connected: Parameters<typeof issueTarget>[1],
  links: readonly IssueLink[],
): string[] {
  const warnings: string[] = [];
  for (const link of links) {
    if (link.relation !== "closes" || link.source !== "flag" || !/^\d+$/u.test(link.id)) continue;
    try {
      const api = issueTarget(cwd, connected, { repo: link.repo });
      const viewed = api.ok ? api.data.view(Number(link.id)) : null;
      const open = viewed?.ok ? viewed.data.openSubIssues : undefined;
      if (open)
        warnings.push(
          `${issueLabel(link)} has ${open} open sub-issue(s), and "${link.line}" closes it when this PR merges; for one slice of it, edit the body to "Refs ${issueLabel(link)}" now (workit pr edit --body-file -), and pass --refs next time`,
        );
    } catch {
      // A forge that cannot say leaves the link as asked.
    }
  }
  return warnings;
}

/** `body` as it goes out: no tick the checks of `head` do not back, and the proof block of `branch`. */
function provenBody(io: Io, body: string, branch: string | null, head = headSha(io.cwd)): string {
  const honest = honestPrBody(io.cwd, body, head);
  for (const item of honest.unchecked)
    io.stderr(`note: unticked "${item}": no fresh workit check on the head backs it\n`);
  return withProof(honest.body, proofOf(io.cwd, { branch, head }));
}

/** The refusal for a body that leaves the template's headings out or keeps its placeholder comments. */
function unfilledTemplate(
  chosen: PrTemplate,
  check: ReturnType<typeof checkPrBody>,
  workspace: string | null,
): ReturnType<typeof fail> {
  const gaps = [
    ...(check.missingHeadings.length
      ? [`it has no heading ${check.missingHeadings.map((heading) => `"${heading}"`).join(", ")}`]
      : []),
    ...(check.leftComments.length
      ? [
          `it still has ${check.leftComments.length} of the template's <!-- --> placeholder comments`,
        ]
      : []),
  ];
  return fail(
    "blocked",
    `pr_template_unfilled: the body does not fill ${templateLabel(chosen)}: ${gaps.join("; ")}; opened nothing`,
    {
      data: {
        reason: "pr_template_unfilled",
        template: chosen.path ?? "workit",
        setting: chosen.setting,
        ...check,
      },
      unblock: `workit pr template prints it: fill each heading, replace each comment, then rerun workit pr create${
        chosen.path
          ? `; to use Workit's template instead: ${prTemplateHint(workspace, "workit")}`
          : ""
      }`,
    },
  );
}

/** The command that points the workspace's changelog step at `file`. */
const pathHint = (workspace: string | null, file: string): string =>
  `workit workspace set ${workspace ?? "<workspace>"} changelogPath=${file}`;

/** Where a missing entry was expected: the package changelogs lacking one, else every file read. */
const missingIn = (gate: Extract<ChangelogGate, { status: "missing" }>): string =>
  gate.lacking?.length
    ? `${gate.lacking.join(", ")} (each changelog of a package the diff touches needs its own entry)`
    : gate.looked.join(" or ");

/**
 * One printed and recorded line per `pr create` check when either step is on;
 * nothing when both are off. A stale-base note rides on the changelog line.
 */
function checkOutcomes(
  changelog: ChangelogGate,
  docs: DocsGate,
  workspace: string | null,
  docsMode: "off" | "when-user-facing",
): PrCheckOutcome[] {
  if (changelog.status === "off" && docs.status === "off") return [];
  const surfaceOnly =
    changelog.status === "off" &&
    docsMode === "off" &&
    (docs.status === "undocumented" || docs.status === "drift-blocked");
  return [
    ...(surfaceOnly
      ? []
      : [
          {
            check: "changelog" as const,
            status: changelog.status,
            line: changelogLine(changelog, workspace),
          },
        ]),
    { check: "docs", status: docs.status, line: docsLine(docs) },
  ];
}

/** What the changelog check decided, in one line. */
function changelogLine(gate: ChangelogGate, workspace: string | null): string {
  switch (gate.status) {
    case "off":
      return "changelog: off (the workspace has no changelog step)";
    case "missing":
      return `changelog: blocked: no new Unreleased entry in ${missingIn(gate)}`;
    case "base-unknown":
      return `changelog: blocked: ${gate.remote}/${gate.base} is not in this checkout, so the entry cannot be compared`;
    case "not-user-facing":
      return `changelog: no entry needed (${gate.type} is not user-facing)`;
    case "skipped":
      return `changelog: no entry (--no-changelog: ${gate.reason}); recorded in the PR body`;
    case "no-file":
      return `changelog: update is on but this repo has no ${gate.paths.join(" or ")}; nothing to update${
        gate.candidates.length
          ? `; found ${gate.candidates.join(", ")}: to use it, ${pathHint(workspace, gate.candidates[0])}`
          : ""
      }`;
    case "has-entry":
      return `changelog: ${
        gate.files
          ? `new Unreleased entries in ${gate.files.join(", ")}`
          : `${gate.added.length} new Unreleased ${gate.added.length === 1 ? "entry" : "entries"} in ${gate.file}`
      }${
        gate.staleBase
          ? ` (compared with this checkout's older copy of the PR base: the fetch failed: ${gate.staleBase})`
          : ""
      }`;
  }
}

/** What the docs check saw, in one line. */
function docsLine(gate: DocsGate): string {
  switch (gate.status) {
    case "off":
      return "docs: off (the workspace has no docs step)";
    case "not-user-facing":
      return `docs: no check needed (${gate.type} is not user-facing)`;
    case "base-unknown":
      return `docs: not checked: ${gate.remote}/${gate.base} is not in this checkout`;
    case "updated":
      return `docs: updated ${gate.files.join(", ")}`;
    case "reported":
      return "docs: no doc changed; the PR body reports the docs pass";
    case "unconfirmed":
      return "docs: no doc changed and the PR body has no Docs line; fix any README or guide line this diff made false, or say which you checked under Docs in the body";
    case "drift-blocked":
      return `docs: blocked: removed public surface still named in user docs (${gate.surface.removedDocumented
        .slice(0, 5)
        .map((ref) => `${ref.item.name} at ${ref.file}:${ref.line}`)
        .join(", ")})`;
    case "undocumented":
      return formatDocsUndocumentedWarning(gate.surface);
  }
}

/** `; <grant/endpoint mismatch>` when the workspace grants more than its endpoint does. */
function endpointNote(cwd: string): string {
  try {
    const line = endpointMismatch(resolveAutonomy(cwd));
    return line ? `; ${line}` : "";
  } catch (error) {
    unlessStopped(error);
    return "";
  }
}

function issueLines(
  links: readonly IssueLink[],
  opened: boolean,
  linked: ReturnType<typeof recordIssueLinks>,
  backlinks: readonly BacklinkOutcome[],
  number: number,
): string[] {
  if (links.length === 0) return backlinkLines(backlinks);
  const names = links.map(issueLabel).join(", ");
  if (!opened)
    return [
      `issues not linked: the PR was already open, so its body is unchanged (${names}); add the lines with workit pr edit --pr ${number} --body-file <f>`,
      ...backlinkLines(backlinks),
    ];
  return [
    `linked ${names}`,
    ...linked.flatMap((row) =>
      "error" in row ? [`ledger: link to ${row.issue} not recorded (${row.error})`] : [],
    ),
    ...backlinkLines(backlinks),
  ];
}

const backlinkLines = (backlinks: readonly BacklinkOutcome[]): string[] =>
  backlinks.map(
    (entry) =>
      `backlink ${entry.issue}: ${entry.status.replace("_", " ")}${entry.note ? ` (${entry.note})` : ""}`,
  );

/** The `reason` of a refused `--allow-failing` waiver, for the envelope data. */
const waiverReason = (error: string): { reason?: string } => {
  const reason = /^(waiver_refused|unknown_check):/u.exec(error)?.[1];
  return reason ? { reason } : {};
};

const METHODS: ReadonlySet<string> = new Set<MergeMethod>(["squash", "merge", "rebase"]);

/** Hosts whose prompt asks the user on a plain `--unreported-ok` call (approvals/inline.ts). */
const ASKING_HOSTS: Readonly<Record<string, string>> = {
  CLAUDECODE: "Claude Code",
  OPENCODE: "OpenCode",
};

/**
 * The user's yes to `pr merge --unreported-ok` (#1038): the ticket the
 * host's prompt put on this very call, used once, or the user at their own
 * terminal outside an agent, or in a window where no host prompt asks
 * (person-window.ts). Anything else refuses, naming how the user
 * gives it: the host asks on a plain call, or `unreportedChecks: allow`
 * pre-authorizes it.
 */
async function unreportedConsent(
  io: Io,
  argv: readonly string[],
  reason: string,
  pr: number,
): Promise<UnreportedConsent> {
  const args = argv.filter((arg) => arg !== "--json");
  const call = `workit pr merge ${shellLine(args)}`;
  const { workspace } = workspacePrTemplate(io.cwd);
  const setting = `or, if the user wants it allowed from now on, ${WINDOW_STEP}: ${workspace ? personLine(["workit", "workspace", "set", workspace, "unreportedChecks=allow"]) : "workit workspace set <workspace> unreportedChecks=allow"}`;
  const ticket = io.env[INLINE_TICKET_ENV];
  if (ticket) {
    const ask = unreportedMergeAsk(argv, io.cwd);
    const used = ask
      ? consumeInlineAsk({
          ticket,
          kind: ask.kind,
          argvHash: ask.argvHash,
          contentHash: ask.contentHash,
          verb: "pr merge --unreported-ok",
          session: inlineAskSession(io.env),
        })
      : { ok: false as const, reason: "its git checkout cannot be read" };
    return used.ok
      ? { ok: true, via: "ask" }
      : {
          ok: false,
          reason: "approval_not_bound",
          error: `approval_not_bound: nothing was merged; the yes from the host's prompt does not cover this call: ${used.reason}`,
          unblock: `run it again as its own plain call (no cd, chain, pipe or env prefix around it) so the host asks the user again: ${call}`,
        };
  }
  const agent = agentMarker(io.env);
  const unasked = io.env[INLINE_UNASKED_ENV];
  if (!unasked && !agent && process.stdin.isTTY === true && process.stdout.isTTY === true)
    return { ok: true, via: "terminal" };
  const why = unasked
    ? `the host ran this call in ${unasked.startsWith("sdk") ? `the ${unasked} entrypoint` : `${unasked} mode`}, where no person sees a prompt`
    : agent
      ? `this shell belongs to an agent (${agent} is set) and no host prompt asked the user on this call`
      : "there is no interactive terminal";
  const host = unasked ? undefined : ASKING_HOSTS[agent ?? ""];
  const said =
    unasked || host
      ? null
      : await askInWindow(io, {
          title: `merge pull request #${pr} although its CI never reported?`,
          change: ["Merging without a CI result: refused \u2192 allowed", `Reason: ${reason}`],
          command: call,
          holds: "This holds for this one merge.",
          same: ["pr merge --unreported-ok", path.resolve(io.cwd), String(pr)],
        });
  if (said?.yes) return { ok: true, via: "ask" };
  return {
    ok: false,
    reason: "not_approved",
    error: `not_approved: nothing was merged; --unreported-ok needs the user's yes and ${said?.why ?? why}`,
    unblock: said?.why
      ? said.unblock
      : host
        ? `run it as its own plain call so ${host} asks the user: ${call}; ${setting}`
        : `no prompt or window can ask here: the user runs it in their own terminal: ${workitAt(io.cwd, "pr merge", args)}; ${setting}`,
  };
}

/**
 * The user's yes, from OpenCode's own prompt on this very call (#1149), to
 * one merge the workspace does not grant: its ticket, minted only by the
 * OpenCode plugin, bound to this call, checkout and branch, used once. On
 * OpenCode without a ticket, the refusal names the plain call OpenCode asks
 * on; every other host keeps the grant's own refusal (null).
 */
function mergeGrantConsent(
  io: Io,
  argv: readonly string[],
  workspace: string | null,
): MergeGrantConsent | null {
  const call = `workit pr merge ${argv
    .filter((arg) => arg !== "--json")
    .map(shellQuote)
    .join(" ")}`.trimEnd();
  const ticket = io.env[INLINE_TICKET_ENV];
  const openCode = agentMarker(io.env) === "OPENCODE" && Boolean(io.env.OPENCODE_SESSION_ID);
  const granted = `merge is not granted for ${workspace ? `workspace "${workspace}"` : "this checkout"}`;
  if (argv.includes("--unreported-ok"))
    return openCode
      ? {
          ok: false,
          reason: "grant_required",
          error: `grant_required: nothing was merged; ${granted}, and OpenCode asks to allow one merge only on a call without --unreported-ok`,
          unblock: `drop --unreported-ok and run it as its own plain call so OpenCode asks the user to allow this one merge: ${call.replace(/ --unreported-ok\b/u, "")}`,
        }
      : null;
  if (ticket) {
    const ask = mergeGrantAsk(argv, io.cwd, workspace);
    const used = ask
      ? consumeInlineAsk({
          ticket,
          kind: ask.kind,
          argvHash: ask.argvHash,
          contentHash: ask.contentHash,
          verb: "pr merge",
          session: inlineAskSession(io.env),
        })
      : { ok: false as const, reason: "its git checkout cannot be read" };
    if (used.ok && used.asked.host === MERGE_GRANT_ASK_HOST) {
      try {
        appendObserved(io.cwd, {
          type: "approval.consumed",
          actor: actorFromEnv(io.env),
          kind: used.asked.kind,
          verb: "pr merge",
          via: "inline",
          host: used.asked.host,
          contentHash: used.asked.contentHash,
          session: io.env.WORKIT_SESSION_ID || null,
          askSession: used.asked.session,
        });
      } catch {
        // The yes is used either way; the store keeps the consumed record.
      }
      return { ok: true };
    }
    const why = used.ok
      ? `only OpenCode's prompt allows a merge the workspace does not grant, not ${used.asked.host}'s`
      : used.reason;
    return {
      ok: false,
      reason: "approval_not_bound",
      error: `approval_not_bound: nothing was merged; ${granted} and the yes from the host's prompt does not cover this call: ${why}`,
      unblock: `run it again as its own plain call (no cd, chain, pipe or env prefix around it) so OpenCode asks the user again: ${call}`,
    };
  }
  if (!openCode) return null;
  return {
    ok: false,
    reason: "grant_required",
    error: `grant_required: nothing was merged; ${granted}, and OpenCode did not ask the user on this call`,
    unblock: `run it as its own plain call (no cd, chain, pipe or env prefix around it; a --cwd goes before pr) so OpenCode asks the user to allow this one merge: ${call}`,
  };
}

async function merge(argv: string[], io: Io): Promise<number> {
  const flags = parsePrFlags(argv, PR_MERGE_FLAGS);
  if (typeof flags === "string") return usage(io, flags, MERGE_USAGE);
  const baseRedOk = flags.booleans.has("base-red-ok");
  const baseRedReason = flags.values.reason?.trim();
  if (baseRedOk && !baseRedReason)
    return usage(
      io,
      "--base-red-ok needs --reason <why merging onto a red base is fine>",
      MERGE_USAGE,
    );
  const othersPr = flags.booleans.has("others-pr");
  if (othersPr && !baseRedReason)
    return usage(
      io,
      "--others-pr needs --reason <why the user asked you to merge a PR someone else authored>",
      MERGE_USAGE,
    );
  const allowFailing = (flags.lists["allow-failing"] ?? []).map((name) => name.trim());
  if (allowFailing.some((name) => !name))
    return usage(io, "--allow-failing needs a check name", MERGE_USAGE);
  if (allowFailing.length && !baseRedReason)
    return usage(
      io,
      "--allow-failing needs --reason <why the failing optional check may be ignored>",
      MERGE_USAGE,
    );
  const unreportedOk = flags.booleans.has("unreported-ok");
  if (unreportedOk && !baseRedReason)
    return usage(
      io,
      "--unreported-ok needs --reason <why CI that never reported may be merged past>",
      MERGE_USAGE,
    );
  // One --reason serves --unverified, --base-red-ok, --others-pr, --allow-failing and --unreported-ok, alone or together.
  const unverified =
    (baseRedOk || othersPr || allowFailing.length || unreportedOk) &&
    !flags.booleans.has("unverified")
      ? null
      : unverifiedFlag(flags);
  if (typeof unverified === "string") return usage(io, unverified, MERGE_USAGE);
  if (flags.booleans.has("delete-branch") && flags.booleans.has("keep-branch"))
    return usage(io, "pass --delete-branch or --keep-branch, not both", MERGE_USAGE);
  const picked = selector(flags);
  if (typeof picked === "string") return usage(io, picked, MERGE_USAGE);
  const { pr } = picked;
  const aliases = (["squash", "merge", "rebase"] as const).filter((name) =>
    flags.booleans.has(name),
  );
  if (aliases.length > 1 || (aliases.length === 1 && flags.values.method !== undefined))
    return usage(io, "pass one of --squash, --merge, --rebase or --method", MERGE_USAGE);
  const method = aliases[0] ?? flags.values.method ?? "squash";
  if (!METHODS.has(method)) {
    const near = closest(method, METHODS);
    return usage(
      io,
      `--method must be squash, merge or rebase (got "${method}"${near ? `; did you mean ${near}?` : ""})`,
      MERGE_USAGE,
    );
  }
  const { subject } = flags.values;
  if (flags.values.body !== undefined && flags.values["body-file"] !== undefined)
    return usage(io, "pass --body or --body-file, not both", MERGE_USAGE);
  let body = flags.values.body;
  if (flags.values["body-file"] !== undefined) {
    const read = readBodyFile(io, flags.values["body-file"]);
    if (typeof read === "string") return usage(io, read, MERGE_USAGE);
    body = read.body;
  }
  if ((subject !== undefined || body !== undefined) && method !== "squash")
    return usage(io, "--subject and --body set a squash message; use --method squash", MERGE_USAGE);
  if (subject !== undefined && (!subject.trim() || subject.includes("\n")))
    return usage(io, "--subject must be one non-empty line", MERGE_USAGE);

  // #638 (W2.19): a first line at once, so a host that kills a slow merge never leaves it silent.
  announce(
    io,
    `pr merge${pr ? ` #${pr}` : ""}: checking the gate (CI, threads, verdict, the base's CI), then merging and confirming the merge with the forge (a few seconds of retries); the outcome prints when it ends`,
  );
  const connected = connect(io);
  if (!connected.ok) return forgeFail(io, connected);
  const actor = actorFromEnv(io.env);
  const gated = {
    ...connected.data,
    forge: mergeGateForge(connected.data.forge, io.cwd, {
      waiver:
        allowFailing.length && baseRedReason
          ? { checks: allowFailing, reason: baseRedReason }
          : null,
      actor,
    }),
  };
  const landedBase = landedBaseGuard(gated.forge, connected.data, io.cwd);
  const squashHeader = squashHeaderCheck(io.cwd);
  const result = await progressFor(io).run(
    `Merging PR #${pr}`,
    () =>
      mergePullRequest(
        io.cwd,
        { ...gated, forge: landedBase.forge },
        {
          pr,
          method,
          deleteBranch: flags.booleans.has("delete-branch"),
          implicitDelete: !flags.booleans.has("keep-branch") && workspaceDeleteBranch(io.cwd),
          actor,
          ...(unverified ? { unverified } : {}),
          ...(baseRedOk && baseRedReason ? { baseRedOk: { reason: baseRedReason } } : {}),
          ...(othersPr && baseRedReason ? { othersPr: { reason: baseRedReason } } : {}),
          ...(unreportedOk && baseRedReason
            ? {
                unreportedOk: {
                  reason: baseRedReason,
                  consent: (found) => unreportedConsent(io, argv, baseRedReason, found),
                },
              }
            : {}),
          grantConsent: (workspace) => mergeGrantConsent(io, argv, workspace),
          ...(subject !== undefined ? { subject } : {}),
          ...(body !== undefined ? { body } : {}),
          ...(squashHeader ? { squashHeader } : {}),
          again: `workit pr merge ${argv
            .filter((arg) => arg !== "--json")
            .map(shellQuote)
            .join(" ")}`.trimEnd(),
        },
        forgeDeps.sleep,
      ),
    (r) => (r.ok ? "done" : "failed"),
  );
  if (!result.ok) {
    const refusal = "refusal" in result ? result.refusal : undefined;
    // #269 D2: still UNKNOWN after the bounded re-reads; the forge decides, not the PR.
    const forgeBusy =
      refusal?.reason === "not_ready" && refusal.blockers?.includes("mergeability_unknown");
    return emit(
      io,
      fail(result.code, result.error, {
        unblock: forgeBusy
          ? `the forge is still computing mergeability; wait a minute, then workit pr merge${pr ? ` --pr ${pr}` : ""} again (workit pr status shows when it settles)`
          : result.unblock,
        data:
          landedBase.refusal()?.data ??
          (refusal
            ? { ...refusal, ...(forgeBusy ? { babysit: "wait-forge" } : {}) }
            : "recorded" in result && result.recorded
              ? { recorded: result.recorded }
              : waiverReason(result.error)),
      }),
    );
  }
  // #653, #835: once its remote branch is gone, a merged branch leaves nothing
  // on disk and no process running. A branch kept on the remote (stack parent,
  // fork, --keep-branch) stays local too.
  const cleanup: MergeCleanup | null =
    result.data.deletedBranch !== true
      ? null
      : await cleanupAfterMerge(io.cwd, result.data.branch, result.data.head, {
          actor: actorFromEnv(io.env),
          trigger: "pr merge",
          env: io.env,
          openPr: (branch) => {
            const open = gated.forge.openPrsInto(branch);
            if (!open.ok) return `could not list the open PRs into it (${open.error})`;
            return open.data.length
              ? `open PR ${open.data.map((n) => `#${n}`).join(", ")} targets it`
              : null;
          },
        });
  // #1248: trigger rate-limited detached auto-cleanup after a merge.
  triggerAutoGc(io.cwd, io.env);
  // #1428: offer to close open findings that name the merged PR or whose verdict lists them as gone.
  let closableFindings: ClosableFinding[] = [];
  try {
    const { closableFindingsForMergedPr } = await import("@workit-dev/core/src/core/finding-pr");
    closableFindings = closableFindingsForMergedPr(io.cwd, {
      pr: result.data.number,
      verdictId: result.data.verdict.verdictId,
    });
  } catch {
    // Best effort: the merge already stands.
  }
  // #1133: best effort; the merge stands, so a missed status only warns.
  const verdictStatus = result.data.verdictStatus;
  const statusWarning =
    verdictStatus && !verdictStatus.posted
      ? `warning: ${verdictStatus.context} status not posted on ${result.data.head.slice(0, 12)} (${verdictStatus.error}); the merge stands, the ledger has the verdict`
      : null;
  return emit(
    io,
    {
      ...ok({
        ...result.data,
        waived: gated.forge.waived,
        localCleanup: cleanup,
        ...(closableFindings.length ? { closableFindings } : {}),
      }),
      ...(statusWarning ? { warnings: [statusWarning] } : {}),
    },
    (data) => [
      `merged ${connected.data.forge.kind === "github" ? "PR #" : "MR !"}${data.number} (${data.method}) at head ${data.head.slice(0, 12)}${data.mergeSha ? ` -> ${data.mergeSha.slice(0, 12)}` : ""}`,
      data.unverified
        ? `UNVERIFIED: merged without a verdict (--unverified: ${data.unverified.reason}); ledger ${data.unverified.recorded}`
        : mergedOnLine(data.verdict),
      ...data.waived.map(
        (entry) =>
          `WAIVED: failing optional check ${entry.check} (--allow-failing: ${baseRedReason ?? ""}); ${"recorded" in entry ? `ledger ${entry.recorded}` : `ledger: waiver not recorded (${entry.error})`}`,
      ),
      ...(data.unreported
        ? [
            `UNREPORTED: merged although CI never reported on the head${data.unreported.checks.length ? ` (missing ${data.unreported.checks.join(", ")})` : ""}, awaited ${Math.floor(data.unreported.waitedMs / 60_000)} min (${data.unreported.via === "setting" ? "workspace unreportedChecks: allow" : `--unreported-ok: ${data.unreported.reason}`}); ledger ${data.unreported.recorded}`,
          ]
        : []),
      ...(data.baseCi.note ? [data.baseCi.note] : []),
      ...(data.mergeBack.length
        ? [
            `merge back: ${data.base} is the ${data.mergeBackTrack} production branch; bring it into ${data.mergeBack.join(", ")}`,
          ]
        : []),
      ...(data.deletedBranch === true
        ? [`deleted ${data.branch}`]
        : typeof data.deletedBranch === "object"
          ? [
              "skipped" in data.deletedBranch
                ? `kept ${data.branch}: ${data.deletedBranch.skipped}`
                : `branch not deleted: ${data.deletedBranch.error}`,
            ]
          : []),
      ...(data.localCleanup ? cleanupLines(data.localCleanup, data.branch) : []),
      ...(closableFindings.length
        ? [
            `open findings linked to ${prLabel(connected.data.forge.kind, data.number)} (close with):`,
            ...closableFindings.flatMap((finding) => [
              `  ${finding.id.slice(0, 8)}${finding.branch ? ` [${finding.branch}]` : ""} (${finding.matchedBy === "verdict" ? "listed in verdict" : `names #${data.number}`}): ${finding.claim}`,
              `    ${finding.command}`,
            ]),
          ]
        : []),
      ...(statusWarning ? [statusWarning] : []),
      ...("error" in data.recorded ? [`ledger: not recorded (${data.recorded.error})`] : []),
      ...("error" in data.confirmed && !("error" in data.recorded)
        ? [`ledger: merge not confirmed in the ledger (${data.confirmed.error})`]
        : []),
    ],
  );
}

/** `--others-pr --reason <why>` of `pr ready|edit` (#882); a usage error as a string. */
function othersPrFlag(flags: ParsedFlags): { reason: string } | null | string {
  const reason = flags.values.reason?.trim();
  if (!flags.booleans.has("others-pr"))
    return reason === undefined ? null : "--reason is only used with --others-pr";
  if (!reason)
    return "--others-pr needs --reason <why the user asked you to change a PR someone else authored>";
  return reason.length > 500 ? "--reason is capped at 500 characters" : { reason };
}

async function ready(argv: string[], io: Io): Promise<number> {
  const flags = parsePrFlags(argv, {
    undo: "boolean",
    "others-pr": "boolean",
    reason: "value",
  });
  if (typeof flags === "string") return usage(io, flags, READY_USAGE);
  const picked = selector(flags);
  if (typeof picked === "string") return usage(io, picked, READY_USAGE);
  const { pr } = picked;
  const othersPr = othersPrFlag(flags);
  if (typeof othersPr === "string") return usage(io, othersPr, READY_USAGE);
  const connected = connect(io);
  if (!connected.ok) return forgeFail(io, connected);
  const result = readyPullRequest(io.cwd, connected.data, {
    pr,
    undo: flags.booleans.has("undo"),
    othersPr,
  });
  if (!result.ok) return forgeFail(io, result);
  const kind = connected.data.forge.kind;
  return emit(io, ok(result.data), (data: ReadyOutcome) => [
    `${prLabel(kind, data.number)} ${data.changed ? "is now" : "was already"} ${data.draft ? "a draft" : "ready for review"}  ${data.url}`,
  ]);
}

async function edit(argv: string[], io: Io): Promise<number> {
  const flags = parsePrFlags(argv, {
    title: "value",
    "body-file": "value",
    base: "value",
    "add-label": "list",
    "remove-label": "list",
    "add-reviewer": "list",
    "others-pr": "boolean",
    reason: "value",
  });
  if (typeof flags === "string") return usage(io, flags, EDIT_USAGE);
  const picked = selector(flags);
  if (typeof picked === "string") return usage(io, picked, EDIT_USAGE);
  const { pr } = picked;
  const othersPr = othersPrFlag(flags);
  if (typeof othersPr === "string") return usage(io, othersPr, EDIT_USAGE);
  let body: string | undefined;
  if (flags.values["body-file"] !== undefined) {
    const read = readBodyFile(io, flags.values["body-file"]);
    if (typeof read === "string") return usage(io, read, EDIT_USAGE);
    body = read.body;
  }
  if (flags.values.title !== undefined) {
    const edited = refuseTitle(io, flags.values.title, EDIT_USAGE);
    if (edited !== null) return edited;
  }
  const connected = connect(io);
  if (!connected.ok) return forgeFail(io, connected);
  const number = selectPr(io.cwd, connected.data, { pr });
  const now = number.ok ? connected.data.forge.prMeta(number.data) : number;
  let rewrite: Parameters<typeof editPullRequest>[2]["rewrite"];
  if (now.ok) {
    const { headBranch: branch, headSha: head } = now.data;
    if (body !== undefined) body = provenBody(io, body, branch, head);
    else if (hasProof(now.data.body))
      // The ledger is read after the forge's body, so a verdict recorded meanwhile counts.
      rewrite = (latest) => ({
        ok: true,
        data: withProof(
          latest.body,
          proofOf(io.cwd, { branch: latest.headBranch, head: latest.headSha }),
        ),
      });
    // With no body to send, the edit itself reports what the forge refused.
  } else if (body !== undefined) return forgeFail(io, now);
  const result = editPullRequest(io.cwd, connected.data, {
    pr,
    othersPr,
    ...(rewrite ? { rewrite } : {}),
    edit: {
      ...(flags.values.title !== undefined ? { title: flags.values.title } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(flags.values.base !== undefined ? { base: flags.values.base } : {}),
      addLabels: flags.lists["add-label"] ?? [],
      removeLabels: flags.lists["remove-label"] ?? [],
      addReviewers: flags.lists["add-reviewer"] ?? [],
    },
  });
  if (!result.ok)
    return result.code === "invalid_input"
      ? usage(io, result.error, EDIT_USAGE)
      : forgeFail(io, result);
  const sharedWarnings = warnShared(io, {
    title: flags.values.title,
    body,
    fork: () => resolveForkPoint(io.cwd, result.data.base, connected.data.baseRemote).fork,
  });
  const kind = connected.data.forge.kind;
  // A YouTrack backlink `pr create` left pending posts once after the yes (#780).
  const backlinks = await pendingBacklinks(io.cwd, connected.data, result.data, { env: io.env });
  return emit(
    io,
    ok({
      ...result.data,
      ...(backlinks.length ? { backlinks } : {}),
      ...(sharedWarnings.length ? { sharedWarnings } : {}),
    }),
    (data: EditOutcome) => [
      data.changed.length
        ? `edited ${prLabel(kind, data.number)} (${data.changed.join(", ")}): ${data.title} -> ${data.base}  ${data.url}`
        : `${prLabel(kind, data.number)}: the proof block is already current  ${data.url}`,
      ...backlinkLines(backlinks),
    ],
  );
}

async function threads(argv: string[], io: Io): Promise<number> {
  const flags = parsePrFlags(argv, {});
  if (typeof flags === "string") return usage(io, flags, THREADS_USAGE);
  const picked = selector(flags);
  if (typeof picked === "string") return usage(io, picked, THREADS_USAGE);
  const { pr } = picked;
  const connected = connect(io);
  if (!connected.ok) return forgeFail(io, connected);
  const result = listThreads(io.cwd, connected.data, { pr });
  if (!result.ok) return forgeFail(io, result);
  const kind = connected.data.forge.kind;
  return emit(io, ok(result.data), (data: ThreadsOutcome) => [
    `${prLabel(kind, data.number)}: ${data.threads.length} unresolved thread${data.threads.length === 1 ? "" : "s"}${data.truncated ? " (truncated at the page cap)" : ""}`,
    ...data.threads.map(
      (thread) =>
        `${thread.id}  ${thread.path ? `${thread.path}${thread.line ? `:${thread.line}` : ""} ` : ""}@${thread.author ?? "?"}${thread.isBot ? " (bot)" : ""}${thread.outdated ? " (outdated)" : ""}: ${thread.body}`,
    ),
  ]);
}

async function reply(argv: string[], io: Io): Promise<number> {
  const flags = parsePrFlags(argv, {
    thread: "value",
    "body-file": "value",
    resolve: "boolean",
  });
  if (typeof flags === "string") return usage(io, flags, REPLY_USAGE);
  const picked = selector(flags);
  if (typeof picked === "string") return usage(io, picked, REPLY_USAGE);
  const { pr } = picked;
  const thread = flags.values.thread;
  if (!thread) return usage(io, "--thread <id> is required (workit pr threads)", REPLY_USAGE);
  let body: string | null = null;
  if (flags.values["body-file"] !== undefined) {
    const read = readBodyFile(io, flags.values["body-file"]);
    if (typeof read === "string") return usage(io, read, REPLY_USAGE);
    body = read.body;
  }
  const connected = connect(io);
  if (!connected.ok) return forgeFail(io, connected);
  const result = replyToThread(io.cwd, connected.data, {
    pr,
    thread,
    body,
    resolve: flags.booleans.has("resolve"),
  });
  if (!result.ok)
    return result.code === "invalid_input"
      ? usage(io, result.error, REPLY_USAGE)
      : forgeFail(io, result);
  const kind = connected.data.forge.kind;
  return emit(io, ok(result.data), (data: ReplyOutcome) => [
    `${[data.replied ? "replied to" : null, data.resolved ? "resolved" : null].filter(Boolean).join(" and ")} thread ${data.thread} on ${prLabel(kind, data.number)}${data.replyUrl ? `  ${data.replyUrl}` : ""}`,
  ]);
}

async function close(argv: string[], io: Io): Promise<number> {
  const flags = parsePrFlags(argv, {
    comment: "value",
    "comment-file": "value",
    "others-pr": "boolean",
    reason: "value",
  });
  if (typeof flags === "string") return usage(io, flags, CLOSE_USAGE);
  const picked = selector(flags);
  if (typeof picked === "string") return usage(io, picked, CLOSE_USAGE);
  const { pr } = picked;
  const othersPr = othersPrFlag(flags);
  if (typeof othersPr === "string") return usage(io, othersPr, CLOSE_USAGE);
  if (flags.values.comment !== undefined && flags.values["comment-file"] !== undefined)
    return usage(io, "pass --comment or --comment-file, not both", CLOSE_USAGE);
  let comment = flags.values.comment;
  if (flags.values["comment-file"] !== undefined) {
    const read = readBodyFile(io, flags.values["comment-file"]);
    if (typeof read === "string") return usage(io, read, CLOSE_USAGE);
    comment = read.body;
  }
  const connected = connect(io);
  if (!connected.ok) return forgeFail(io, connected);
  const result = closePullRequest(io.cwd, connected.data, {
    pr,
    ...(comment !== undefined ? { comment } : {}),
    othersPr,
  });
  if (!result.ok)
    return result.code === "invalid_input"
      ? usage(io, result.error, CLOSE_USAGE)
      : forgeFail(io, result);
  const kind = connected.data.forge.kind;
  return emit(io, ok(result.data), (data: CloseOutcome) => [
    `${prLabel(kind, data.number)} ${data.changed ? "is now closed" : "was already closed"}${data.commented ? " (comment posted)" : ""}: ${data.title}  ${data.url}`,
  ]);
}
const SUBCOMMANDS = [
  "status",
  "create",
  "template",
  "merge",
  "land",
  "ready",
  "edit",
  "close",
  "threads",
  "reply",
];

export async function run(argv: string[], io: Io): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "status") return status(rest, io);
  if (sub === "create") return create(rest, io);
  if (sub === "template") return template(rest, io);
  if (sub === "merge") return merge(rest, io);
  if (sub === "land") return land(rest, io, { squashHeader: squashHeaderCheck(io.cwd) });
  if (sub === "ready") return ready(rest, io);
  if (sub === "edit") return edit(rest, io);
  if (sub === "close") return close(rest, io);
  if (sub === "threads") return threads(rest, io);
  if (sub === "reply") return reply(rest, io);
  if (!sub || sub.startsWith("-")) return usage(io, "missing pr subcommand", USAGE);
  const near = closest(sub, SUBCOMMANDS);
  return usage(io, `unknown pr subcommand "${sub}"${near ? `; did you mean ${near}?` : ""}`, USAGE);
}
