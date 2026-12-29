// Review lanes (#333, ledger decisions mvi7mj28 and mvk5q3io): how much
// review a change needs, computed from its diff. Under the workspace setting
// `verification: proportional` (the default) every verdict gate reads the
// lane: `pr merge`, `stack land` and the Stop hook.
//
//   none     docs, comment or formatting-only, or generated copies: no verdict
//   self     a small, low-risk behavior change, or only PNG images: the
//            author's `--self` verdict
//   focused  a normal behavior change, one risk signal, or any lockfile or
//            unread binary change: an accepted non-author verdict
//   full     a risk path, a login or permission signal, two kinds of signal, a
//            large diff or a high-risk judgment: an accepted non-author
//            verdict (a high-risk task also asks `--kind live`)
//
// The lane fails closed (review finding mvkcoxgb): any doubt about a file
// makes it a behavior change, and a file on a risk path is never below full,
// whatever else it is (cosmetic, generated, docs or a lockfile). Generated
// copies and repo risk paths are read from the base revision only, so a
// change can neither mark its own code generated nor drop a risk path.
//
// The changed code raises the lane too (#1261), whatever the file is called: a
// changed line that logs in, checks a permission, runs a process, builds SQL,
// deletes files, handles a secret or adds a dependency is a risk signal
// (signals.ts). Signals never lower a lane.
//
// Two content rules soften a risk path or an opaque lockfile (#891), each
// read from both sides of the file and failing closed: a GitHub workflow
// whose edit only appends a guarded `&& <command>` to a `run:` or `with:`
// string leaves the risk path but keeps the lane at least focused
// (workflow-edit.ts), and a dependency bump (manifest version pins,
// lockfiles, a changelog, new package.json scripts, such workflow appends) is
// self with green CI on the head as its evidence (dep-bump.ts).
//
// The diff sets the floor; a recorded high-risk judgment raises it to full.
// A behavior-change judgment does not move it: the diff already tells docs
// from behavior (Markdown that steers agents counts as behavior).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  diffNumstat,
  diffRaw,
  fileAt,
  isTracked,
  mergeBase,
  ownChangeDrift,
  readBlobs,
  resolveRef,
  treeFilesNamed,
  untrackedFiles,
  worktreeTop,
} from "../../git/rev";
import type { VerificationMode } from "../../autonomy";
import { defaultBase } from "../../git/default-base";
import type { VerdictCheck } from "../../ledger";
import { generatedByAttributes } from "./attributes";
import { isManifest, manifestEdit, type ManifestEdit } from "./dep-bump";
import { riskSignals, SIGNAL_LABELS, type RiskSignal } from "./signals";
import { cosmeticChange, hasOpaqueLineBreak, textOf } from "./substance";
import { isWorkflowFile, workflowEdit, type WorkflowEdit } from "./workflow-edit";

export const REVIEW_LANES = ["none", "self", "focused", "full"] as const;
export type ReviewLane = (typeof REVIEW_LANES)[number];

/**
 * Every lane threshold, in one place. Lines are added plus deleted lines of
 * files that change behavior (code, tests, agent instructions); docs,
 * cosmetic edits, generated copies and lockfiles never count.
 */
export const LANE_THRESHOLDS = {
  /** Above this a change is not small: self moves to focused (decision mvi7mj28). */
  selfMaxLines: 100,
  /** More behavior files than this is not small either: self moves to focused. */
  selfMaxFiles: 5,
  /** At or above this a diff is large: full. */
  fullMinLines: 500,
} as const;

/**
 * Security/infrastructure path tokens that mark a risk path everywhere,
 * including UI component files and custom React hooks (#1261).
 */
const SECURITY_RISK_TOKENS: ReadonlySet<string> = new Set([
  "auth",
  "authn",
  "authz",
  "oauth",
  "security",
  "permission",
  "permissions",
  "secret",
  "secrets",
  "crypto",
  "husky",
  "lefthook",
  "migration",
  "migrations",
  "migrate",
  "workflows",
]);

/**
 * Workflow/gate path tokens that mark a risk path in backend/non-UI code,
 * but do not by themselves escalate UI components or custom React `use*` hooks.
 */
const SOFT_RISK_TOKENS: ReadonlySet<string> = new Set([
  "gate",
  "gates",
  "policy",
  "policies",
  "hook",
  "hooks",
  "release",
  "releases",
]);

/**
 * Path tokens that mark a risk path: merge and release gates, hooks, auth,
 * secrets, migrations, CI. A token matches a whole directory name or a
 * `-`/`_`/`.`-separated part of one (`auth`, `oauth-client`, `pre_commit`).
 * Tests and docs never match a token.
 */
export const RISK_TOKENS: ReadonlySet<string> = new Set([
  ...SECURITY_RISK_TOKENS,
  ...SOFT_RISK_TOKENS,
]);

/** UI component files, UI page folders (not Next.js `pages/api/`), and custom React `use*` hooks (#1261). */
const UI_COMPONENT_EXT = /\.(?:tsx|jsx|vue|svelte)$/iu;
const UI_COMPONENT_DIR = /(?:^|\/)(?:components|pages|views|screens|layouts)\//iu;
const NEXT_API_ROUTE = /(?:^|\/)pages\/api\//iu;
const REACT_HOOK_NAME = /^use(?:[A-Z]|[-_][a-zA-Z]).*\.[cm]?[jt]sx?$/u;

const isUiOrReactHookPath = (file: string): boolean =>
  !NEXT_API_ROUTE.test(file) &&
  (UI_COMPONENT_EXT.test(file) ||
    UI_COMPONENT_DIR.test(file) ||
    REACT_HOOK_NAME.test(basename(file)));

/** Exact repo paths (CI definitions, the lane's own inputs) that are risk paths. */
const RISK_FILES = new Set([
  ".gitlab-ci.yml",
  "Jenkinsfile",
  "azure-pipelines.yml",
  ".pre-commit-config.yaml",
  ".workit/risk-paths",
]);
/** File names that are risk paths in any directory: they decide what is generated. */
const RISK_NAMES = new Set([".gitattributes"]);

/** The repo's own risk paths, one glob per line at the base revision (decision B3: they only tighten). */
export const RISK_PATHS_FILE = ".workit/risk-paths";

export const LOCKFILES: ReadonlySet<string> = new Set([
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "go.sum",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "Gemfile.lock",
  "composer.lock",
]);

/**
 * Docs are told by prose extension only: code under `docs/` is code. `.txt`
 * is not a doc: requirements.txt, CMakeLists.txt or robots.txt change behavior.
 */
const DOC_EXT = /\.(?:md|mdx|markdown|rst|adoc)$/iu;
const DOC_NAMES = /^(?:license|licence|notice|authors|changelog|changes|contributors)$/iu;
/** Markdown that steers agents is behavior, not docs. */
const INSTRUCTIONS =
  /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI|SKILL)\.md$|(?:^|\/)(?:skills|agents|commands|rules|prompts)\/[^/]+/iu;
/**
 * A test file: under a `test/`, `tests/` or `__tests__/` folder, or named
 * `*.test.*`, `*.spec.*` or `*_test.*`. A `fixtures/` or `spec/` folder can
 * hold runtime data or code, so it is not a test path (it reads as behavior).
 */
const TEST_PATH = /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[^/]+$|_test\.[^/]+$/iu;

export type ChangedFile = {
  path: string;
  added: number;
  deleted: number;
  binary?: boolean;
  /** Only whitespace, blank-line or comment changes. */
  cosmetic?: boolean;
  /** A whole PNG on every side it exists on, with nothing after its end: it runs nothing. */
  asset?: boolean;
  /** What the changed lines do (signals.ts). */
  signals?: readonly RiskSignal[];
  /** A behavior file in a language signals.ts does not read. */
  unread?: boolean;
  /** Marked `linguist-generated` by the base revision's `.gitattributes`. */
  generated?: boolean;
  /** A CI workflow changed on both sides: whether the edit is purely additive (workflow-edit.ts). */
  workflow?: WorkflowEdit;
  /** A dependency manifest changed on both sides: whether only version pins moved (dep-bump.ts). */
  manifest?: ManifestEdit;
};

export type LaneInput = {
  files: readonly ChangedFile[];
  /** The task judgment's riskTier, when one is recorded (high raises to full). */
  riskTier?: "trivial" | "normal" | "high" | null;
  /** Extra risk-path globs (`**`, `*`, `?`); they only tighten. */
  riskPaths?: readonly string[];
};

export type LaneAssessment = {
  lane: ReviewLane;
  /** Why, most decisive first. */
  reasons: string[];
  /** Counted lines (see LANE_THRESHOLDS). */
  lines: number;
  /** Files that change behavior. */
  files: number;
  riskFiles: string[];
  /** Every risk signal of the changed lines, with its file and line. */
  signals: RiskSignal[];
  /** Behavior files no signal rule could read: no signal there proves nothing. */
  unread: string[];
  /**
   * `dependency-bump`: only manifest version pins, lockfiles, a changelog,
   * new package.json scripts and additive workflow edits changed. Its self
   * lane takes green CI on the head as evidence (see laneGate).
   */
  classification?: "dependency-bump";
};

/** Why a dependency bump is self: CI ran what the bump touches. */
export const DEPENDENCY_BUMP_EVIDENCE = "green CI on the head";

export type FileKind =
  | "doc"
  | "cosmetic"
  | "generated"
  | "lockfile"
  | "test"
  | "asset"
  | "behavior";

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

const basename = (file: string): string => file.slice(file.lastIndexOf("/") + 1);

/** Prose for people: a doc extension (or a bare LICENSE-style name), not agent instructions. */
const isDoc = (file: string): boolean =>
  !INSTRUCTIONS.test(file) && (DOC_EXT.test(file) || DOC_NAMES.test(basename(file)));

/** What a file off risk paths is; risk paths are decided before (see computeLane). */
export function kindOf(file: ChangedFile): FileKind {
  if (file.asset) return "asset";
  if (file.binary) return "behavior";
  if (file.generated) return "generated";
  if (LOCKFILES.has(basename(file.path))) return "lockfile";
  if (isDoc(file.path)) return "doc";
  if (file.cosmetic) return "cosmetic";
  return TEST_PATH.test(file.path) ? "test" : "behavior";
}

const globCache = new Map<string, RegExp>();
/** `**` spans directories, `*` and `?` stay within one. */
export function globMatch(pattern: string, file: string): boolean {
  let regex = globCache.get(pattern);
  if (!regex) {
    let source = "";
    for (let index = 0; index < pattern.length; index += 1) {
      const char = pattern[index];
      if (char === "*" && pattern[index + 1] === "*") {
        source += pattern[index + 2] === "/" ? "(?:[^/]*/)*" : ".*";
        index += pattern[index + 2] === "/" ? 2 : 1;
      } else if (char === "*") source += "[^/]*";
      else if (char === "?") source += "[^/]";
      else source += char.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
    }
    regex = new RegExp(`^${source}$`, "u");
    globCache.set(pattern, regex);
  }
  return regex.test(file) || file.startsWith(`${pattern.replace(/\/$/u, "")}/`);
}

/**
 * A risk path: a configured glob (any file, tests and docs included), a CI
 * definition, a `.gitattributes`, `.workit/risk-paths`, or a path with a
 * risk token (never a test or a doc). UI component files and custom React
 * `use*` hooks only match security/infrastructure tokens (`auth`, `security`,
 * `secret`, `crypto`, `permission`, etc.), not `hooks`, `release` or `policy`
 * (#1261).
 */
export function isRiskPath(file: string, extra: readonly string[] = []): boolean {
  if (extra.some((pattern) => globMatch(pattern, file))) return true;
  if (RISK_FILES.has(file) || RISK_NAMES.has(basename(file))) return true;
  if (TEST_PATH.test(file) || isDoc(file)) return false;
  const uiOrHook = isUiOrReactHookPath(file);
  const allowed = uiOrHook ? SECURITY_RISK_TOKENS : RISK_TOKENS;
  return file
    .split("/")
    .map((segment, index, all) =>
      index === all.length - 1 ? segment.replace(/\.[^.]+$/u, "") : segment,
    )
    .some((segment) =>
      (uiOrHook
        ? segment.replace(/([A-Z]+)([A-Z][a-z])/gu, "$1-$2").replace(/([a-z\d])([A-Z])/gu, "$1-$2")
        : segment
      )
        .toLowerCase()
        .split(/[-_.]/u)
        .some((token) => allowed.has(token)),
    );
}

/** The globs of a risk-paths file: one per line, `#` comments and blank lines skipped. */
export const parseRiskPaths = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => line.replace(/^\//u, ""));

/**
 * A built-in workflow risk path whose edit is purely additive. A configured
 * risk path never softens, nor a workflow whose own name is risky
 * (`release.yml`, `deploy-secrets.yml`).
 */
function additiveWorkflow(file: ChangedFile, extra: readonly string[]): boolean {
  if (file.workflow?.additive !== true || file.binary || !isWorkflowFile(file.path)) return false;
  if (extra.some((pattern) => globMatch(pattern, file.path))) return false;
  return !isRiskPath(file.path.replace(/^\.github\/workflows\//u, ".github/"), extra);
}

/** Without a dependency bump, an additive workflow edit still changes what CI runs. */
const ADDITIVE_CI_FLOOR =
  "an additive workflow edit needs a non-author verdict unless it rides a dependency bump";

const CHANGELOG = /^(?:changelog|changes)(?:\.[^.]+)?$/iu;

/**
 * The reason a diff is a dependency bump, or null: every file is a manifest
 * whose pins alone moved (at least one did), a lockfile, a changelog or an
 * additive workflow edit. Risk paths are ruled out before.
 */
function dependencyBump(
  files: readonly ChangedFile[],
  additive: ReadonlySet<string>,
): string | null {
  const manifests = files.filter((file) => file.manifest?.pins && !file.binary);
  if (!manifests.some((file) => (file.manifest?.bumped ?? 0) > 0)) return null;
  const locks: string[] = [];
  for (const file of files) {
    if (additive.has(file.path) || manifests.includes(file)) continue;
    if (LOCKFILES.has(basename(file.path))) locks.push(file.path);
    else if (file.binary || !(isDoc(file.path) && CHANGELOG.test(basename(file.path)))) return null;
  }
  const bumped = manifests.reduce((sum, file) => sum + (file.manifest?.bumped ?? 0), 0);
  const scripts = manifests.flatMap((file) => file.manifest?.scripts ?? []);
  const list = (paths: readonly string[]) =>
    `${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ", …" : ""}`;
  return `dependency-bump: ${plural(bumped, "version pin")} in ${list(manifests.map((file) => file.path))}${scripts.length ? `, ${plural(scripts.length, "new script")} (${list(scripts)})` : ""}${locks.length ? `, lockfile ${list(locks)}` : ""}; ${DEPENDENCY_BUMP_EVIDENCE} is its evidence`;
}

/** Kinds of signal in the diff that make it full; one other kind makes it focused. */
const FULL_SIGNAL_KINDS = 2;

/** The lane the signals ask for on their own, and one reason naming a line per kind. */
function signalLane(signals: readonly RiskSignal[]): { lane: ReviewLane; reason: string } | null {
  if (!signals.length) return null;
  const first = new Map<string, RiskSignal>();
  for (const signal of signals) if (!first.has(signal.kind)) first.set(signal.kind, signal);
  const kinds = [...first.values()].toSorted(
    (left, right) => Number(right.kind === "auth") - Number(left.kind === "auth"),
  );
  return {
    lane: first.has("auth") || first.size >= FULL_SIGNAL_KINDS ? "full" : "focused",
    reason: `the changed code touches ${kinds
      .slice(0, 3)
      .map(
        (signal) =>
          `${SIGNAL_LABELS[signal.kind]}: ${signal.file}:${signal.line}${signal.side === "removed" ? " (removed)" : ""} (${signal.match})`,
      )
      .join(", ")}${kinds.length > 3 ? ", …" : ""}`,
  };
}

/** The review lane for a set of changed files (pure; thresholds in LANE_THRESHOLDS). */
export function computeLane(input: LaneInput): LaneAssessment {
  const extra = input.riskPaths ?? [];
  const additive = input.files.filter((file) => additiveWorkflow(file, extra));
  const relaxed = new Set(additive.map((file) => file.path));
  const workflowNote = additive.length
    ? [
        `additive workflow edit: ${additive
          .slice(0, 3)
          .map((file) => `${file.path} (${file.workflow?.detail ?? ""})`)
          .join(", ")}${additive.length > 3 ? ", …" : ""}`,
      ]
    : [];
  // A risk path is decided first and overrides every other kind.
  const riskFiles = input.files
    .filter((file) => isRiskPath(file.path, extra) && !relaxed.has(file.path))
    .map((file) => file.path);
  const risky = new Set(riskFiles);
  const kinds = input.files.map((file) => ({
    file,
    kind: risky.has(file.path) ? ("behavior" as const) : kindOf(file),
  }));
  const behavior = kinds.filter(
    (entry) => entry.kind !== "doc" && entry.kind !== "cosmetic" && entry.kind !== "generated",
  );
  /** Files with behavior to read: an image changes what is shown, never what runs. */
  const running = behavior.filter((entry) => entry.kind !== "asset");
  const lines = running
    .filter((entry) => entry.kind !== "lockfile")
    .reduce((sum, entry) => sum + entry.file.added + entry.file.deleted, 0);
  const opaque = running.filter((entry) => entry.kind === "lockfile" || entry.file.binary);
  const read = running
    .filter((entry) => entry.kind === "behavior" && !relaxed.has(entry.file.path))
    .map((entry) => entry.file);
  const signals = read.flatMap((file) => file.signals ?? []);
  // A risk path is its own reason: its signals are listed, not repeated.
  const signalled = signalLane(signals.filter((signal) => !risky.has(signal.file)));
  const diffLines = input.files.reduce((sum, file) => sum + file.added + file.deleted, 0);
  const counted =
    diffLines === lines && input.files.length === behavior.length
      ? ""
      : ` counted (the whole diff is ${plural(diffLines, "line")} in ${plural(input.files.length, "file")}; docs, comments, formatting, ${behavior.length === running.length ? "" : "images, "}generated copies and lockfile lines are not counted)`;
  const result = (
    lane: ReviewLane,
    reasons: string[],
    classification?: "dependency-bump",
  ): LaneAssessment => {
    const low = lane === "none" || lane === "self";
    const floor = additive.length > 0 && !classification && low;
    const raised = signalled && REVIEW_LANES.indexOf(signalled.lane) > REVIEW_LANES.indexOf(lane);
    return {
      lane: raised ? signalled.lane : floor ? "focused" : lane,
      reasons: [
        ...(raised ? [signalled.reason] : []),
        ...(floor ? [ADDITIVE_CI_FLOOR] : []),
        ...reasons,
        ...(signalled && !raised ? [signalled.reason] : []),
        ...workflowNote,
      ],
      lines,
      files: behavior.length,
      riskFiles,
      signals,
      unread: read.filter((file) => file.unread).map((file) => file.path),
      ...(classification ? { classification } : {}),
    };
  };
  const { selfMaxLines, selfMaxFiles, fullMinLines } = LANE_THRESHOLDS;
  if (input.riskTier === "high") return result("full", ["the task judgment records high risk"]);
  if (riskFiles.length)
    return result("full", [
      `touches a risk path: ${riskFiles
        .slice(0, 3)
        .map((file) => {
          // A workflow the sub-rule refused says why (workflow-edit.ts).
          const refused = input.files.find((entry) => entry.path === file)?.workflow;
          return refused && !refused.additive ? `${file} (${refused.detail})` : file;
        })
        .join(", ")}${riskFiles.length > 3 ? ", …" : ""}`,
    ]);
  const bump = dependencyBump(input.files, relaxed);
  if (bump && !signalled && lines < fullMinLines) return result("self", [bump], "dependency-bump");
  if (!behavior.length)
    return result("none", [
      input.files.length
        ? "only docs, comments, formatting or generated copies changed"
        : "no changes",
    ]);
  if (lines >= fullMinLines)
    return result("full", [`large diff: ${lines} lines (≥ ${fullMinLines})${counted}`]);
  if (lines > selfMaxLines)
    return result("focused", [`${lines} lines changed (> ${selfMaxLines})${counted}`]);
  if (running.length > selfMaxFiles)
    return result("focused", [`${running.length} behavior files changed (> ${selfMaxFiles})`]);
  // A lockfile or a binary has no lines to read: the author cannot vouch for it alone.
  if (opaque.length)
    return result("focused", [
      `a lockfile or binary changed: ${opaque
        .slice(0, 3)
        .map((entry) => entry.file.path)
        .join(", ")}${opaque.length > 3 ? ", …" : ""}`,
    ]);
  if (!running.length)
    return result("self", [`only PNG images changed in ${plural(behavior.length, "file")}`]);
  return result("self", [
    `small change: ${plural(lines, "line")} in ${plural(behavior.length, "file")}${counted}, no risk path`,
  ]);
}

/** The two sides of a changed file; empty where the file does not exist. */
type Sides = { before: Uint8Array; after: Uint8Array };
const NOTHING = new Uint8Array();

/** What the changed lines of a behavior file do, from both of its sides. */
function signalsOf(
  file: string,
  sides: Sides | undefined,
): Pick<ChangedFile, "signals" | "unread"> {
  const before = sides ? textOf(sides.before) : null;
  const after = sides ? textOf(sides.after) : null;
  if (before === null || after === null) return { signals: [], unread: true };
  return riskSignals(file, before, after);
}

const PNG_MAGIC = "89504e470d0a1a0a";

/** Whether `bytes` is one whole PNG: its chunks follow each other and IEND ends the file. */
function wholePng(bytes: Buffer): boolean {
  if (bytes.toString("hex", 0, 8) !== PNG_MAGIC) return false;
  let at = 8;
  // A chunk: 4 bytes of length, 4 of type, the data, 4 of checksum.
  while (at + 12 <= bytes.length) {
    const end = at + 12 + bytes.readUInt32BE(at);
    if (bytes.toString("latin1", at + 4, at + 8) === "IEND") return end === bytes.length;
    at = end;
  }
  return false;
}

/** Whether every side that exists is a whole PNG, by name and by content. */
function isAsset(file: string, sides: Sides): boolean {
  const present = [sides.before, sides.after].filter((bytes) => bytes.length > 0);
  return (
    /\.png$/iu.test(file) &&
    present.length > 0 &&
    present.every((bytes) => wholePng(Buffer.from(bytes)))
  );
}

/** An untracked file: its lines, and binary (or unreadable) when it holds a NUL byte. */
function untrackedStat(cwd: string, file: string): { stat: ChangedFile; sides?: Sides } {
  const opaque: ChangedFile = { path: file, added: 0, deleted: 0, binary: true };
  try {
    const bytes = readFileSync(path.join(cwd, file));
    const sides = { before: NOTHING, after: bytes };
    if (bytes.includes(0))
      return { stat: { ...opaque, ...(isAsset(file, sides) ? { asset: true } : {}) } };
    const text = bytes.toString("utf8");
    if (hasOpaqueLineBreak(text)) return { stat: opaque, sides };
    const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    return { stat: { path: file, added: lines, deleted: 0 }, sides };
  } catch {
    return { stat: opaque };
  }
}

const REGULAR = new Set(["100644", "100755"]);
const ABSENT = /^0+$/u;

type ContentFacts = Pick<ChangedFile, "binary" | "cosmetic" | "asset" | "workflow" | "manifest">;

/**
 * What the content of each file of `fork..head` (or the working tree) says,
 * and its two sides. A change is cosmetic (substance.ts)
 * only for a regular file on both sides with the same mode; workflows and
 * manifests get their own reading. A file git lists but this cannot read has
 * no facts, so it stays a behavior change.
 */
function readContents(
  cwd: string,
  fork: string,
  head: string | null,
): { facts: Map<string, ContentFacts>; sides: Map<string, Sides> } | null {
  const raw = diffRaw(cwd, fork, head);
  if (!raw) return null;
  const regular = raw.filter(
    (entry) =>
      (REGULAR.has(entry.oldMode) || ABSENT.test(entry.oldMode)) &&
      (REGULAR.has(entry.newMode) || ABSENT.test(entry.newMode)),
  );
  const read = (entries: typeof regular) =>
    readBlobs(
      cwd,
      entries.flatMap((entry) => [entry.oldBlob, entry.newBlob]).filter((id) => !ABSENT.test(id)),
    );
  // Added files too large to read together leave the edited ones readable: an
  // unread diff would be focused where its size or path makes it full.
  const blobs = read(regular) ?? read(regular.filter((entry) => entry.oldMode === entry.newMode));
  if (!blobs) return null;
  const facts = new Map<string, ContentFacts>();
  const sides = new Map<string, Sides>();
  for (const entry of regular) {
    const before = ABSENT.test(entry.oldMode) ? NOTHING : blobs.get(entry.oldBlob);
    let after = ABSENT.test(entry.newMode) ? NOTHING : blobs.get(entry.newBlob);
    if (!after && head === null && ABSENT.test(entry.newBlob))
      try {
        after = readFileSync(path.join(cwd, entry.path));
      } catch {
        after = undefined;
      }
    if (!before || !after) continue;
    sides.set(entry.path, { before, after });
    facts.set(
      entry.path,
      entry.oldMode === entry.newMode
        ? editFacts(entry.path, { before, after })
        : isAsset(entry.path, { before, after })
          ? { asset: true }
          : {},
    );
  }
  return { facts, sides };
}

/** The facts of a regular file edited in place. */
function editFacts(file: string, { before, after }: Sides): ContentFacts {
  const old = Buffer.from(before).toString("utf8");
  const now = Buffer.from(after).toString("utf8");
  const cosmetic = cosmeticChange(file, before, after);
  return {
    ...(isWorkflowFile(file) ? { workflow: workflowEdit(old, now) } : {}),
    ...(isManifest(file) ? { manifest: manifestEdit(file, old, now) } : {}),
    ...(isAsset(file, { before, after }) ? { asset: true } : {}),
    ...(cosmetic
      ? { cosmetic }
      : // A lone CR, U+2028 or U+2029 ends a line for some readers and not for
        // others: such a file is read as opaque, like a binary.
        hasOpaqueLineBreak(old) || hasOpaqueLineBreak(now)
        ? { binary: true }
        : {}),
  };
}

/** Of `paths`, those the `.gitattributes` files at `fork` mark generated (none when unreadable). */
function generatedAt(cwd: string, fork: string, paths: readonly string[]): Set<string> {
  const files = treeFilesNamed(cwd, fork, ".gitattributes");
  const blobs = files?.size ? readBlobs(cwd, [...files.values()]) : null;
  if (!files || !blobs) return new Set();
  const texts = new Map<string, string>();
  for (const [file, id] of files) {
    const bytes = blobs.get(id);
    if (bytes) texts.set(file, bytes.toString("utf8"));
  }
  return generatedByAttributes(texts, paths);
}

/** The fork point of `head` (or HEAD for the working tree) from `base`. */
const forkOf = (cwd: string, base: string, head: string | null): string | null =>
  mergeBase(cwd, base, head ?? "HEAD");

/** The files of `fork..head` (`fork` may be a tree); generated copies are read from `attributesAt` (the base revision). */
export function laneFiles(
  cwd: string,
  fork: string,
  head: string | null,
  attributesAt: string = fork,
): ChangedFile[] | null {
  const stats = diffNumstat(cwd, fork, head);
  const contents = stats ? readContents(cwd, fork, head) : null;
  if (!stats || !contents) return null;
  const untracked = (head === null ? untrackedFiles(cwd) : []).map((file) =>
    untrackedStat(cwd, file),
  );
  for (const { stat, sides } of untracked) if (sides) contents.sides.set(stat.path, sides);
  const files: ChangedFile[] = [
    ...stats.map((entry) => {
      const facts = contents.facts.get(entry.path) ?? {};
      return {
        ...entry,
        ...facts,
        binary: entry.binary || facts.binary === true,
        cosmetic: !entry.binary && facts.cosmetic === true,
      };
    }),
    ...untracked.map(({ stat }) => stat),
  ];
  const generated = generatedAt(
    cwd,
    attributesAt,
    files.map((entry) => entry.path),
  );
  return files.map((entry) => {
    const file = { ...entry, generated: generated.has(entry.path) };
    return kindOf(file) === "behavior"
      ? { ...file, ...signalsOf(file.path, contents.sides.get(file.path)) }
      : file;
  });
}

/**
 * The files whose own change differs between two versions of a branch: the
 * judged `from` (forked from `fromFork`) and the current `to` (forked from
 * `toFork`). Generated copies are read from `toFork` only.
 *
 * - Same fork: the plain `from..to` diff, comments and formatting read as
 *   in the lane.
 * - Moved fork (a rebase): each file the branch touches is compared by exact
 *   blob (see ownChangeDrift): it counts when the branch's resulting file
 *   differs, or when the base changed it too between the forks. Their lines
 *   come from `from..to`, which may include base edits (over-counting is the
 *   safe direction), and none is cosmetic.
 *
 * Null when git cannot read either side.
 */
export function driftFiles(
  cwd: string,
  range: { from: string; to: string; fromFork: string; toFork: string },
): ChangedFile[] | null {
  if (range.fromFork === range.toFork) return laneFiles(cwd, range.from, range.to, range.toFork);
  const drifted = ownChangeDrift(cwd, range);
  const stats = drifted ? diffNumstat(cwd, range.from, range.to) : null;
  if (!drifted || !stats) return null;
  const byPath = new Map(stats.map((entry) => [entry.path, entry]));
  const generated = generatedAt(cwd, range.toFork, drifted);
  return drifted.map((file) => ({
    path: file,
    added: byPath.get(file)?.added ?? 0,
    deleted: byPath.get(file)?.deleted ?? 0,
    ...(byPath.get(file)?.binary ? { binary: true } : {}),
    cosmetic: false,
    generated: generated.has(file),
  }));
}

/**
 * The changed files of `merge-base(base, head)..head`, or with `head` null
 * of the working tree (tracked changes plus untracked files) since
 * `merge-base(base, HEAD)`. Null when git cannot read them.
 */
export function changedFiles(cwd: string, base: string, head: string | null): ChangedFile[] | null {
  const fork = forkOf(cwd, base, head);
  return fork ? laneFiles(cwd, fork, head) : null;
}

export type BranchLane = LaneAssessment & {
  base: string | null;
  head: string | null;
};

/**
 * The lane of `head` against `base` (a branch name; `origin/<base>` is
 * preferred, then the local branch, then the repository default). The repo's
 * risk paths come from `.workit/risk-paths` at the fork point. When the diff
 * cannot be read the lane is focused (an independent verdict, as before
 * lanes), or full under a high-risk judgment.
 */
export function branchLane(
  cwd: string,
  options: {
    base?: string | null;
    /** The commit to assess; null with `workingTree` reads the working tree instead. */
    head: string | null;
    workingTree?: boolean;
    judgment?: { riskTier: "trivial" | "normal" | "high" } | null;
    riskPaths?: readonly string[];
  },
): BranchLane {
  const candidates = options.base ? [`origin/${options.base}`, options.base] : [];
  const base = candidates.find((ref) => resolveRef(cwd, ref) !== null) ?? defaultBase(cwd) ?? null;
  const head = options.workingTree ? null : options.head;
  const fork = base && (options.workingTree || options.head) ? forkOf(cwd, base, head) : null;
  const files = fork ? laneFiles(cwd, fork, head) : null;
  const riskTier = options.judgment?.riskTier ?? null;
  if (!fork || !files) {
    const high = riskTier === "high";
    return {
      lane: high ? "full" : "focused",
      reasons: [
        `the diff of ${options.head?.slice(0, 12) ?? "(no head)"} against ${base ?? "(no base)"} cannot be read`,
        ...(high ? ["the task judgment records high risk"] : []),
      ],
      lines: 0,
      files: 0,
      riskFiles: [],
      signals: [],
      unread: [],
      base,
      head: options.head,
    };
  }
  const repoRisk = parseRiskPaths(fileAt(cwd, fork, RISK_PATHS_FILE) ?? "");
  return {
    ...computeLane({
      files,
      riskTier,
      riskPaths: [...repoRisk, ...(options.riskPaths ?? [])],
    }),
    base,
    head: options.head,
  };
}

/**
 * A warning when `.workit/risk-paths` sits in the working tree but is not
 * tracked: the lane reads it from the base revision only, so it applies once
 * it is committed there. Null when there is nothing to warn about.
 */
export function untrackedRiskPathsWarning(cwd: string): string | null {
  const root = worktreeTop(cwd);
  if (!root || !existsSync(path.join(root, RISK_PATHS_FILE))) return null;
  return isTracked(root, RISK_PATHS_FILE)
    ? null
    : `${RISK_PATHS_FILE} is not committed: it does not apply until it is committed on the base branch`;
}

/** What a verdict gate asks for in a lane under `verification: proportional`. */
export type LaneNeed = "none" | "self" | "non-author";
export const laneNeed = (lane: ReviewLane): LaneNeed =>
  lane === "none" ? "none" : lane === "self" ? "self" : "non-author";

export type LaneGate = {
  /** What the gate asks: nothing, the author's own `--self` verdict, or a non-author one. */
  need: LaneNeed;
  satisfied: boolean;
  /** The verdict that satisfies it (null under lane none, or when unmet). */
  verdictId: string | null;
  review: "verified" | "self-reviewed" | "none";
  /** Evidence the lane still asks for beside the verdict (a dependency bump's green CI). */
  missing?: string;
};

/**
 * One verdict gate for `pr merge`, `stack land` and the Stop hook. Under
 * `verification: proportional` with a lane, the lane decides; under `self`
 * or `independent` (or without a lane) an accepted non-author verdict is
 * needed, as before lanes. A current independent failure or a tampered
 * ledger always blocks. The caller still checks the verdict's head.
 *
 * A dependency bump's self lane takes the author's verdict only with green
 * CI on the head (`headCi` "passing", the forge's reading of the head's
 * checks): the lockfile has no lines to read, so CI is its evidence.
 */
export function laneGate(
  check: Pick<VerdictCheck, "accepted" | "selfVerdict">,
  verification: VerificationMode,
  lane: Pick<LaneAssessment, "lane" | "classification"> | null,
  headCi: string | null = null,
): LaneGate {
  const need: LaneNeed =
    verification === "proportional" && lane ? laneNeed(lane.lane) : "non-author";
  const blocked = check.accepted.reasons.some(
    (reason) => reason === "failing_verdict" || reason === "ledger_tampered",
  );
  if (check.accepted.accepted && check.accepted.verdict)
    return {
      need,
      satisfied: true,
      verdictId: String(check.accepted.verdict.id),
      review: "verified",
    };
  const ciMissing =
    need === "self" && lane?.classification === "dependency-bump" && headCi !== "passing"
      ? `${DEPENDENCY_BUMP_EVIDENCE} (CI is ${headCi ?? "unread"})`
      : null;
  if (ciMissing)
    return { need, satisfied: false, verdictId: null, review: "none", missing: ciMissing };
  if (need === "self" && check.selfVerdict && !blocked)
    return {
      need,
      satisfied: true,
      verdictId: String(check.selfVerdict.id),
      review: "self-reviewed",
    };
  return { need, satisfied: need === "none" && !blocked, verdictId: null, review: "none" };
}

/** Review judge tiers (#1261): computed from the diff, never lowered by an agent. */
export const JUDGE_TIERS = ["none", "light", "standard", "hard"] as const;
export type JudgeTier = (typeof JUDGE_TIERS)[number];

const JUDGE_TIER_RANK: Readonly<Record<JudgeTier, number>> = {
  none: 0,
  light: 1,
  standard: 2,
  hard: 3,
};

/** Higher of two judge tiers. */
export const maxJudgeTier = (left: JudgeTier, right: JudgeTier): JudgeTier =>
  JUDGE_TIER_RANK[left] >= JUDGE_TIER_RANK[right] ? left : right;

/** One judge tier up (`light -> standard -> hard`, `none -> light`), capped at `hard`. */
export const escalateJudgeTier = (tier: JudgeTier): JudgeTier =>
  tier === "none" ? "light" : tier === "light" ? "standard" : "hard";

const HARD_SIGNAL_KINDS: ReadonlySet<string> = new Set(["auth", "crypto"]);

type JudgeTierInput = {
  lane: Pick<LaneAssessment, "lane" | "riskFiles" | "signals" | "reasons">;
  riskTier?: "trivial" | "normal" | "high" | null;
  /** Tier of the last failed round on the branch: a recheck never drops below it. */
  failedTier?: JudgeTier | null;
  /** Tier of a `blocked --escalate` verdict: steps one tier up from it. */
  escalatedFrom?: JudgeTier | null;
  /** Lead-requested tier from a `TIER:` line: raises only, never lowers. */
  leadTier?: JudgeTier | null;
  /** When true (e.g. verification: independent/self), never return `none`. */
  requireJudge?: boolean;
};

/**
 * Compute the judge tier from the diff assessment (#1261):
 * - lane `none` or `self` -> `none` (no judge)
 * - lane `focused` -> `light`
 * - `full` only because of size -> `standard`
 * - risk path, security signal, multiple signal kinds or recorded high risk -> `hard`
 * - recheck after `failed` -> at least the failed round's tier
 * - `blocked --escalate` -> one tier up (capped at `hard`)
 * - lead `TIER:` -> raises only, never lowers
 */
export function computeJudgeTier(input: JudgeTierInput): JudgeTier {
  const { lane } = input;
  let tier: JudgeTier;
  if (lane.lane === "none" || lane.lane === "self") {
    tier = input.requireJudge ? "light" : "none";
  } else if (lane.lane === "focused") {
    tier = "light";
  } else {
    const highJudgment =
      input.riskTier === "high" ||
      lane.reasons.some((reason) => reason.includes("records high risk"));
    const signalKinds = new Set(lane.signals.map((signal) => signal.kind));
    const securitySignal = lane.signals.some((signal) => HARD_SIGNAL_KINDS.has(signal.kind));
    const multiSignal = signalKinds.size >= FULL_SIGNAL_KINDS;
    tier =
      highJudgment || lane.riskFiles.length > 0 || securitySignal || multiSignal
        ? "hard"
        : "standard";
  }
  if (input.failedTier && input.failedTier !== "none") tier = maxJudgeTier(tier, input.failedTier);
  if (input.escalatedFrom) tier = escalateJudgeTier(maxJudgeTier(tier, input.escalatedFrom));
  if (input.leadTier) tier = maxJudgeTier(tier, input.leadTier);
  return tier;
}

/**
 * Floor under an implementer slice's tier when its scope touches a risk path (#1261):
 * raises `mundane`/`standard` to `hard`, never lowers.
 */
export function implementerTierFloor(
  scopePaths: readonly string[],
  requested: "mundane" | "standard" | "hard",
  riskPaths: readonly string[] = [],
): "mundane" | "standard" | "hard" {
  if (requested === "hard") return "hard";
  const touchesRisk = scopePaths.some((entry) => {
    const sample = entry
      .replace(/\/\*\*$/u, "/file.ts")
      .replace(/\/\*$/u, "/file.ts")
      .replace(/\*+/gu, "file");
    return isRiskPath(sample, riskPaths) || isRiskPath(entry, riskPaths);
  });
  return touchesRisk ? "hard" : requested;
}
