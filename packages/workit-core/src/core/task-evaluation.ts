import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import {
  candidateDigest,
  candidateSchema,
  failure,
  scopeCovers as contractScopeCovers,
  success,
  type Candidate,
  type Decision,
  type Entry,
  type Evidence,
  type EvidenceEvaluation,
  type Requirement,
  type TaskBrief,
  type TaskSummary,
  type Result,
  type Scope,
  type TaskRecord,
  type WorkspaceRecord,
} from "./task-contract";
import { worktreeSignal, worktreeTree } from "../git/rev";

export type CandidateEnvironment =
  | readonly (string | { name: string; value?: string | null })[]
  | Record<string, string | null | undefined>;

const digestBytes = (value: string | Buffer): string =>
  createHash("sha256").update(value).digest("hex");
const inside = (root: string, candidate: string): boolean =>
  candidate === root || candidate.startsWith(`${root}${path.sep}`);
const relative = (root: string, candidate: string): string =>
  path.relative(root, candidate).split(path.sep).join("/") || ".";
const canonicalPath = (value: string): string | null => {
  if (typeof value !== "string" || !value) return null;
  if (value.includes("\\") || value.split("/").includes("..")) return null;
  const normalized = path.posix.normalize(value);
  if (normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/"))
    return null;
  return normalized === "." ? "." : normalized.replace(/\/$/, "");
};
const canonicalScope = (scope: Scope): Scope | null => {
  const paths = scope.paths.length ? scope.paths : ["."];
  const normalizedPaths = paths.map(canonicalPath);
  const normalizedExclusions = scope.exclusions.map(canonicalPath);
  if (
    normalizedPaths.some((value) => value === null) ||
    normalizedExclusions.some((value) => value === null)
  )
    return null;
  return {
    description: scope.description,
    paths: [...new Set(normalizedPaths as string[])],
    exclusions: [...new Set(normalizedExclusions as string[])],
  };
};
const excluded = (value: string, exclusions: string[]): boolean =>
  exclusions.some((item) => item === value || (item !== "." && value.startsWith(`${item}/`)));
const scopeMatches = (value: string, scope: Scope): boolean => {
  const normalized = canonicalScope(scope);
  if (!normalized) return false;
  const paths = normalized.paths;
  return (
    paths.some((item) => item === "." || value === item || value.startsWith(`${item}/`)) &&
    !excluded(value, normalized.exclusions)
  );
};
const compareCodeUnits = (left: string, right: string): number => {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const difference = left.charCodeAt(index) - right.charCodeAt(index);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
};

type Inventory = { paths: string[]; uncertain: boolean; git: boolean };
const gitPaths = (root: string): Inventory => {
  const result = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: root,
      encoding: "buffer",
    },
  );
  if (result.status !== 0) {
    const stderr = result.stderr?.toString("utf8") ?? "";
    return {
      paths: [],
      uncertain: !/not a git repository/i.test(stderr),
      git: !/not a git repository/i.test(stderr),
    };
  }
  const paths = result.stdout
    ? result.stdout
        .toString("utf8")
        .split("\0")
        .filter(Boolean)
        .map((item) => item.split(path.sep).join("/"))
    : [];
  const stagedDeleted = spawnSync(
    "git",
    ["diff", "--cached", "--name-only", "--diff-filter=D", "-z"],
    { cwd: root, encoding: "buffer" },
  );
  if (stagedDeleted.status !== 0) {
    const stderr = stagedDeleted.stderr?.toString("utf8") ?? "";
    if (!/not a git repository/i.test(stderr)) return { paths, uncertain: true, git: true };
  } else if (stagedDeleted.stdout) {
    paths.push(
      ...stagedDeleted.stdout
        .toString("utf8")
        .split("\0")
        .filter(Boolean)
        .map((item) => item.split(path.sep).join("/")),
    );
  }
  return { paths: [...new Set(paths)], uncertain: false, git: true };
};

const walk = (root: string, directory: string, output: Set<string>): boolean => {
  let names: string[];
  try {
    names = fs.readdirSync(directory);
  } catch {
    return true;
  }
  let uncertain = false;
  for (const name of names) {
    if (name === ".git" || name === ".workit") continue;
    const target = path.join(directory, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(target);
    } catch {
      uncertain = true;
      continue;
    }
    const item = relative(root, target);
    output.add(item);
    if (stat.isDirectory() && !stat.isSymbolicLink())
      uncertain = walk(root, target, output) || uncertain;
  }
  return uncertain;
};

const scopeRoots = (root: string, scope: Scope): Result<string[]> => {
  const roots: string[] = [];
  for (const item of scope.paths.length ? scope.paths : ["."]) {
    const target = path.resolve(root, item);
    if (!inside(root, target))
      return failure(
        "invalid_input",
        `candidate scope escapes checkout: ${item} — keep one task per repository and coordinate a separate linked task in the other checkout`,
        { fields: [{ path: "scope.paths", reason: `${item} is outside the checkout` }] },
      );
    let ancestor = target;
    while (!fs.existsSync(ancestor) && ancestor !== root) ancestor = path.dirname(ancestor);
    try {
      if (!inside(root, fs.realpathSync(ancestor)))
        return failure(
          "invalid_input",
          `candidate scope escapes checkout through a symlink: ${item} — keep one task per repository and coordinate a separate linked task in the other checkout`,
          { fields: [{ path: "scope.paths", reason: `${item} resolves outside the checkout` }] },
        );
    } catch {
      return failure("invalid_input", `candidate scope cannot be inspected: ${item}`);
    }
    roots.push(target);
  }
  return success(null, null, roots);
};

export function captureCandidate(
  root: string,
  scope: Scope,
  environment: CandidateEnvironment = [],
): Result<Candidate> {
  let checkout: string;
  try {
    checkout = fs.realpathSync(root);
  } catch {
    return failure("invalid_input", "candidate root does not exist");
  }
  const normalizedScope = canonicalScope(scope);
  if (!normalizedScope)
    return failure(
      "invalid_input",
      "candidate scope is invalid: paths must be checkout-relative — to work in another repository, keep this task here and coordinate a separate linked task in that checkout",
      { fields: [{ path: "scope.paths", reason: "must be checkout-relative" }] },
    );
  const roots = scopeRoots(checkout, normalizedScope);
  if (!roots.ok) return roots;
  const git = gitPaths(checkout);
  const names = new Set<string>();
  let uncertain = git.uncertain;
  for (const target of roots.data) {
    const item = relative(checkout, target);
    if (item === ".git" || item === ".workit") continue;
    names.add(item);
    if (!fs.existsSync(target)) continue;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(target);
    } catch {
      uncertain = true;
      continue;
    }
    if (!git.git && stat.isDirectory() && !stat.isSymbolicLink())
      uncertain = walk(checkout, target, names) || uncertain;
  }
  for (const item of git.paths) if (scopeMatches(item, normalizedScope)) names.add(item);

  const files: Candidate["files"] = [];
  let completeness: Candidate["completeness"] = uncertain ? "uncertain" : "known";
  for (const item of [...names].toSorted()) {
    if (!scopeMatches(item, normalizedScope)) continue;
    const target = path.join(checkout, item);
    try {
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink()) {
        const link = fs.readlinkSync(target);
        files.push({ path: item, kind: "symlink", digest: digestBytes(link), executable: null });
      } else if (stat.isFile()) {
        files.push({
          path: item,
          kind: "file",
          digest: digestBytes(fs.readFileSync(target)),
          executable: (stat.mode & 0o111) !== 0,
        });
      } else if (!stat.isDirectory()) {
        completeness = "uncertain";
      } else if (git.git && git.paths.includes(item)) {
        // A Git link/submodule is an inventory boundary; its contents are not
        // represented by the parent repository's path list.
        completeness = "uncertain";
      }
    } catch (error: any) {
      if (error?.code === "ENOENT") {
        files.push({ path: item, kind: "absent", digest: null, executable: null });
      } else completeness = "uncertain";
    }
  }
  const supplied = Array.isArray(environment)
    ? environment.map((value) =>
        typeof value === "string"
          ? { name: value, value: process.env[value] ?? null }
          : { name: value.name, value: value.value ?? null },
      )
    : Object.keys(environment as Record<string, string | null | undefined>).map((name) => ({
        name,
        value: (environment as Record<string, string | null | undefined>)[name] ?? null,
      }));
  const namesByEnvironment = supplied.map(({ name }) => name);
  if (
    new Set(namesByEnvironment).size !== namesByEnvironment.length ||
    namesByEnvironment.some((name) => typeof name !== "string" || !name)
  )
    return failure("invalid_input", "candidate environment names must be unique and non-empty");
  const values = supplied
    .toSorted((left, right) => compareCodeUnits(left.name, right.name))
    .map(({ name, value }) => ({ name, value, refs: [] }));
  if (values.some(({ value }) => value === null)) completeness = "uncertain";
  const headResult = spawnSync("git", ["rev-parse", "HEAD"], { cwd: checkout, encoding: "utf8" });
  if (headResult.status !== 0 && !/not a git repository/i.test(headResult.stderr ?? ""))
    completeness = "uncertain";
  const head = headResult.status === 0 ? headResult.stdout.trim() : null;
  const partial: Candidate = {
    id: "0".repeat(64),
    scope: normalizedScope,
    completeness,
    files,
    environment: values,
    head,
  };
  const candidate = { ...partial, id: candidateDigest(partial) };
  const parsed = candidateSchema.safeParse(candidate);
  return parsed.success
    ? success(null, null, parsed.data)
    : failure("invalid_input", "captured candidate is invalid");
}

/**
 * How observed checks are judged fresh (§2.2). `tree`: the exact worktree tree
 * key (worktreeTree hashes changed files into the object store, so it is only
 * for paths that decide: inspect, a fixed finding). `signal`: the cheap
 * stat-cached worktreeSignal for per-turn context, which writes nothing.
 * `current` is computed at most once and is null outside git.
 */
export type Freshness = { mode: "tree" | "signal"; current: () => string | null };

const memo = (compute: () => string | null): (() => string | null) => {
  let value: string | null | undefined;
  return () => {
    if (value === undefined) value = compute();
    return value;
  };
};
export const treeFreshness = (root: string): Freshness => ({
  mode: "tree",
  current: memo(() => worktreeTree(root)?.key ?? null),
});
export const signalFreshness = (root: string): Freshness => ({
  mode: "signal",
  current: memo(() => worktreeSignal(root)),
});

/** Evidence the workit CLI itself observed (`workit check`), as opposed to an agent's report. */
export const isObservedCheck = (entry: Entry<Evidence>): boolean =>
  entry.data.kind === "check" &&
  entry.data.observation?.observer === "workit_cli" &&
  entry.provenance?.kind === "host_observed" &&
  entry.provenance.host === "workit_cli";

/**
 * Evidence status against the current state. Observed checks keyed to a tree
 * are fresh while the worktree is unchanged (§2.2), judged by `freshness`
 * (exact tree key, or the cheap signal on per-turn paths); a check that
 * changed the worktree itself is stale (fail safe), and a closed task keeps
 * the recorded status. Without `freshness` they read stale.
 */
export function evaluateEvidence(
  task: TaskRecord,
  candidate: Candidate | null,
  freshness?: Freshness,
): EvidenceEvaluation[] {
  const current = candidate ?? task.candidates.at(-1) ?? null;
  return task.evidence.map((entry) => {
    const evidence = entry.data;
    if (evidence.result === "failed")
      return {
        evidenceId: entry.id,
        status: "failed" as const,
        reason: "failed evidence remains historical",
      };
    const observation = isObservedCheck(entry) ? evidence.observation : undefined;
    if (observation && observation.tree !== null) {
      if (task.status === "closed")
        return { evidenceId: entry.id, status: evidence.result, reason: "recorded before close" };
      if (observation.modifiedWorktree)
        return {
          evidenceId: entry.id,
          status: "stale" as const,
          reason: "the check changed the worktree while it ran; ignore or clean its outputs",
        };
      const recorded = freshness?.mode === "signal" ? observation.signal : observation.tree;
      if (recorded !== null && freshness && recorded === freshness.current())
        return { evidenceId: entry.id, status: evidence.result, reason: "worktree is unchanged" };
      return {
        evidenceId: entry.id,
        status: "stale" as const,
        reason:
          freshness?.mode === "signal"
            ? "the worktree may have changed since the check ran (quick signal; inspect re-checks exactly)"
            : "the worktree changed since the check ran",
      };
    }
    if (evidence.kind === "check" || evidence.kind === "review") {
      if (!evidence.beforeCandidateId || !evidence.candidateId)
        return {
          evidenceId: entry.id,
          status: "stale",
          reason: "check or review evidence lacks start and end candidates",
        };
      if (evidence.beforeCandidateId !== evidence.candidateId)
        return {
          evidenceId: entry.id,
          status: "stale",
          reason: "candidate changed during the check or review",
        };
    }
    if (!evidence.candidateId || !current)
      return {
        evidenceId: entry.id,
        status: evidence.result,
        reason: "evidence has no candidate binding",
      };
    const observed =
      task.candidates.find((item) => item.id === evidence.candidateId) ??
      (current.id === evidence.candidateId ? current : undefined);
    if (!observed || observed.completeness === "uncertain" || current.completeness === "uncertain")
      return { evidenceId: entry.id, status: "stale", reason: "candidate is missing or uncertain" };
    if (observed.id === current.id)
      return { evidenceId: entry.id, status: evidence.result, reason: "candidate is unchanged" };
    return { evidenceId: entry.id, status: "stale", reason: "candidate changed" };
  });
}

export const scopeCovers = contractScopeCovers;

/** A decision about a document stays current only while its bytes are unchanged. */
export const verifyDecisionContentAtRoot = (
  checkoutRoot: string,
  binding: Decision["binding"],
): Result<null> => {
  let root: string;
  try {
    root = fs.realpathSync(checkoutRoot);
  } catch {
    return failure("permission_denied", "checkout root is unavailable");
  }
  for (const reference of binding.contentRefs) {
    if (reference.kind !== "file") continue;
    if (!reference.digest)
      return failure("invalid_input", "document references require a byte digest");
    const target = path.resolve(root, reference.path);
    if (target !== root && !target.startsWith(`${root}${path.sep}`))
      return failure(
        "invalid_input",
        "document reference escapes checkout; cite it as an external file:// reference instead",
        {
          fields: [
            { path: "contentRefs.path", reason: `${reference.path} is outside the checkout` },
          ],
        },
      );
    try {
      const below = path.relative(root, target);
      let current = root;
      for (const segment of below.split(path.sep)) {
        if (!segment) continue;
        current = path.join(current, segment);
        const stat = fs.lstatSync(current);
        const real = fs.realpathSync(current);
        if (real !== root && !real.startsWith(`${root}${path.sep}`))
          return failure(
            "invalid_input",
            "document reference escapes checkout; cite it as an external file:// reference instead",
            {
              fields: [
                {
                  path: "contentRefs.path",
                  reason: `${reference.path} resolves outside the checkout`,
                },
              ],
            },
          );
        if (stat.isSymbolicLink())
          return failure("invalid_input", "document reference uses a symlink");
        if (current === target && !stat.isFile())
          return failure("invalid_input", "document reference is not a regular file");
        if (current !== target && !stat.isDirectory())
          return failure("invalid_input", "document reference ancestor is not a directory");
      }
      if (digestBytes(fs.readFileSync(target)) !== reference.digest)
        return failure("permission_denied", "decision document bytes have changed");
    } catch {
      return failure("invalid_input", "decision document is unavailable");
    }
  }
  return success(null, null, null);
};

export const applicableDecision = (
  task: TaskRecord,
  workspace: WorkspaceRecord,
  requirement: Requirement,
  checkoutRoot?: string,
): Decision[] =>
  task.decisions
    .filter((entry) => entry.provenance.kind !== "imported")
    .map((entry) => entry.data)
    .filter(
      (decision) =>
        decision.purpose === "limitation" &&
        decision.response === "approved" &&
        decision.revoked === null &&
        decision.binding.taskId === task.id &&
        decision.binding.workspaceId === workspace.id &&
        decision.requirementIds.includes(requirement.id) &&
        decision.binding.scope &&
        scopeCovers(decision.binding.scope, requirement.scope) &&
        (checkoutRoot
          ? verifyDecisionContentAtRoot(checkoutRoot, decision.binding).ok
          : decision.binding.contentRefs.every((reference) => reference.kind !== "file")),
    );

export const TASK_BRIEF_MAX_BYTES = 4096;
const BRIEF_TEXT = 250;
const BRIEF_BLOCKERS = 3;

/** Cut `value` until its JSON-escaped form fits `BRIEF_TEXT` bytes. */
const clip = (value: string): string => {
  const fits = (text: string) => Buffer.byteLength(JSON.stringify(text)) <= BRIEF_TEXT;
  if (fits(value)) return value;
  let length = Math.min(value.length, BRIEF_TEXT);
  while (length > 0 && !fits(`${value.slice(0, length)}…`)) length -= 1;
  return `${value.slice(0, length)}…`;
};

/**
 * Bound a task summary for `inspect --view summary`: text is clipped and
 * lists capped, so the JSON stays under {@link TASK_BRIEF_MAX_BYTES} however long the task history is.
 */
export function boundTaskSummary(summary: TaskSummary): TaskBrief {
  const { progress, closure } = summary;
  const next = progress.nextAction;
  const brief: TaskBrief = {
    id: summary.id,
    revision: summary.revision,
    workspaceRevision: summary.workspaceRevision,
    updatedAt: summary.updatedAt,
    objective: clip(summary.objective),
    status: summary.status,
    closure: closure && {
      outcome: closure.outcome,
      at: closure.at,
      summary: clip(closure.summary),
    },
    progress: {
      summary: clip(progress.summary),
      nextAction: next && clip(next),
      blockers: progress.blockers.slice(0, BRIEF_BLOCKERS).map((item) => ({
        reason: clip(item.reason),
        dependentAction: clip(item.dependentAction),
      })),
    },
    truncated: false,
  };
  brief.truncated =
    JSON.stringify(brief).includes("…") || progress.blockers.length > BRIEF_BLOCKERS;
  return brief;
}

/** For a child or unattested caller: `task inspect` with the summary view returns the brief. */
export function briefInspectResult(request: unknown, result: Result<unknown>): Result<unknown> {
  const { action, view } = (request ?? {}) as { action?: unknown; view?: unknown };
  return result.ok && action === "inspect" && (view ?? "summary") === "summary"
    ? { ...result, data: boundTaskSummary(result.data as TaskSummary) }
    : result;
}
