// Dependency, lockfile and GitHub Actions workflow diff signals surfaced by
// `workit pr create` (#1246). Stays completely silent (`null`) when none of
// those files change with notable signals; never hides risky supply-chain or
// CI workflow patterns.
import path from "node:path";
import { changedLines } from "../core/policy/line-diff";
import { isWorkflowFile, parseWorkflowYaml, type YamlNode } from "../core/policy/workflow-edit";
import { diffRaw, readBlobs, worktreeTop } from "../git/rev";

const ABSENT = /^0+$/u;
const REGULAR = new Set(["100644", "100755"]);
const MAX_FILE_BYTES = 4 * 1024 * 1024;

const DEP_SECTIONS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "overrides",
  "resolutions",
] as const;

const LIFECYCLE_SCRIPTS = ["preinstall", "install", "postinstall"] as const;

const LOCKFILES = new Set(["bun.lock", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"]);

const GIT_OR_URL_SPEC =
  /^(?:git(?:\+https?|\+ssh)?|https?|ssh|github|gitlab|bitbucket|file|link):|^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:#.+)?$|\.git(?:$|[#?])/iu;

const LOCKFILE_NON_REGISTRY_SOURCE =
  /\b(?:git(?:\+https?|\+ssh|\+http)?:\/\/[^\s"'`,)]+|ssh:\/\/git@[^\s"'`,)]+|github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:#[^\s"'`,)]+)?|https?:\/\/(?:(?:codeload\.)?github\.com|gitlab\.com|bitbucket\.org)\/[^\s"'`,)]+)/giu;

const EVENT_EXPR = /\$\{\{[^}]*\b(github\.event\.[A-Za-z0-9_.[\]'"-]+)[^}]*\}\}/gu;

type DependencySignal =
  | { file: string; kind: "added-dependency"; section: string; name: string; spec: string }
  | { file: string; kind: "git-or-url-source"; section: string; name: string; spec: string }
  | { file: string; kind: "lifecycle-script"; script: string; command: string };

type WorkflowSignal = {
  file: string;
  kind: "workflow-pull-request-target" | "workflow-event-in-run" | "workflow-write-all";
  detail: string;
};

type PrSecuritySignals = {
  dependencies: DependencySignal[];
  lockfiles: string[];
  workflows: WorkflowSignal[];
  warnings: string[];
};

const toPosix = (file: string): string => file.replaceAll("\\", "/").replace(/^\.\//u, "");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseJsonObject = (text: string | null): Record<string, unknown> | null => {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

function scanPackageJson(
  file: string,
  beforeText: string | null,
  afterText: string,
  out: DependencySignal[],
): void {
  const after = parseJsonObject(afterText);
  if (!after) return;
  const before = parseJsonObject(beforeText) ?? {};
  for (const section of DEP_SECTIONS) {
    const afterSec = isRecord(after[section]) ? after[section] : null;
    if (!afterSec) continue;
    const beforeSec = isRecord(before[section]) ? before[section] : {};
    for (const [name, spec] of Object.entries(afterSec)) {
      if (typeof spec !== "string") continue;
      const trimmed = spec.trim();
      const added = !(name in beforeSec);
      const changed = beforeSec[name] !== spec;
      if (added) {
        out.push({ file, kind: "added-dependency", section, name, spec: trimmed });
      }
      if (changed && GIT_OR_URL_SPEC.test(trimmed)) {
        out.push({ file, kind: "git-or-url-source", section, name, spec: trimmed });
      }
    }
  }
  const afterScripts = isRecord(after.scripts) ? after.scripts : null;
  if (afterScripts) {
    const beforeScripts = isRecord(before.scripts) ? before.scripts : {};
    for (const script of LIFECYCLE_SCRIPTS) {
      const cmd = afterScripts[script];
      if (typeof cmd === "string" && cmd.trim() && beforeScripts[script] !== cmd) {
        out.push({ file, kind: "lifecycle-script", script, command: cmd.trim() });
      }
    }
  }
}

function scanLockfile(
  file: string,
  beforeText: string | null,
  afterText: string,
  out: DependencySignal[],
): void {
  const afterLines = afterText.split("\n");
  const addedIndices =
    beforeText === null
      ? afterLines.map((_, idx) => idx + 1)
      : changedLines(beforeText.split("\n"), afterLines).added;
  const packageLock = path.posix.basename(file) === "package-lock.json";
  const seen = new Set<string>();
  for (const lineNumber of addedIndices) {
    const line = afterLines[lineNumber - 1] ?? "";
    if (packageLock && !/^\s*"resolved"\s*:/u.test(line)) continue;
    for (const match of line.matchAll(LOCKFILE_NON_REGISTRY_SOURCE)) {
      const source = match[0];
      if (seen.has(source)) continue;
      seen.add(source);
      out.push({ file, kind: "git-or-url-source", section: "lockfile", name: file, spec: source });
      if (seen.size >= 10) return;
    }
  }
}

function hasPullRequestTarget(node: YamlNode): boolean {
  if (node.kind !== "map") return false;
  const onNode = node.entries.get("on");
  if (!onNode) return false;
  if (onNode.kind === "scalar") return onNode.text.trim() === "pull_request_target";
  if (onNode.kind === "seq")
    return onNode.items.some(
      (item) => item.kind === "scalar" && item.text.trim() === "pull_request_target",
    );
  if (onNode.kind === "map") return onNode.entries.has("pull_request_target");
  return false;
}

function hasWriteAllPermissions(node: YamlNode): boolean {
  if (node.kind !== "map") return false;
  const perms = node.entries.get("permissions");
  if (perms?.kind === "scalar" && perms.text.trim() === "write-all") return true;
  const jobs = node.entries.get("jobs");
  if (jobs?.kind === "map") {
    for (const job of jobs.entries.values()) {
      if (job.kind !== "map") continue;
      const jobPerms = job.entries.get("permissions");
      if (jobPerms?.kind === "scalar" && jobPerms.text.trim() === "write-all") return true;
    }
  }
  return false;
}

function eventExprsInParsedRuns(node: YamlNode): string[] {
  if (node.kind !== "map") return [];
  const jobs = node.entries.get("jobs");
  if (jobs?.kind !== "map") return [];
  const found = new Set<string>();
  for (const job of jobs.entries.values()) {
    if (job.kind !== "map") continue;
    const steps = job.entries.get("steps");
    if (steps?.kind !== "seq") continue;
    for (const step of steps.items) {
      if (step.kind !== "map") continue;
      const run = step.entries.get("run");
      if (run?.kind !== "scalar") continue;
      for (const match of run.text.matchAll(EVENT_EXPR)) {
        if (match[1]) found.add(match[1]);
      }
    }
  }
  return [...found];
}

function eventExprsInRawRuns(text: string): string[] {
  const found = new Set<string>();
  const lines = text.split("\n");
  let runIndent: number | null = null;
  for (const raw of lines) {
    const trimmed = raw.trimStart();
    const indent = raw.length - trimmed.length;
    if (runIndent !== null) {
      if (trimmed === "" || indent > runIndent) {
        for (const match of raw.matchAll(EVENT_EXPR)) {
          if (match[1]) found.add(match[1]);
        }
        continue;
      }
      runIndent = null;
    }
    const runMatch = /^((?:-\s+)?)run\s*:\s*(.*)$/u.exec(trimmed);
    if (!runMatch) continue;
    const rest = runMatch[2].trim();
    if (/^[|>][+-]?\d*\s*(?:#.*)?$/u.test(rest)) {
      runIndent = indent + runMatch[1].length;
    } else {
      for (const match of rest.matchAll(EVENT_EXPR)) {
        if (match[1]) found.add(match[1]);
      }
    }
  }
  return [...found];
}

function hasRawPullRequestTarget(text: string): boolean {
  const withoutComments = text
    .split("\n")
    .map((line) => line.replace(/^\s*#.*$/u, "").replace(/\s+#.*$/u, ""))
    .join("\n");
  return (
    /^\s*(?:on\s*:\s*|-\s*)?pull_request_target(?:\s*:|\s*$)/mu.test(withoutComments) ||
    /^\s*(?:on\s*:\s*)?(?:\[[^\]]*\bpull_request_target\b[^\]]*\]|\{[^}]*\bpull_request_target\b[^}]*\})/mu.test(
      withoutComments,
    )
  );
}

function scanWorkflow(file: string, afterText: string, out: WorkflowSignal[]): void {
  const parsed = parseWorkflowYaml(afterText);
  const triggerTarget = parsed ? hasPullRequestTarget(parsed) : hasRawPullRequestTarget(afterText);
  if (triggerTarget) {
    out.push({
      file,
      kind: "workflow-pull-request-target",
      detail: "uses pull_request_target",
    });
  }

  const writeAll = parsed
    ? hasWriteAllPermissions(parsed)
    : /^\s*permissions\s*:\s*["']?write-all["']?(?:\s+#.*)?$/mu.test(afterText);
  if (writeAll) {
    out.push({
      file,
      kind: "workflow-write-all",
      detail: "sets permissions: write-all",
    });
  }

  const exprs = parsed ? eventExprsInParsedRuns(parsed) : eventExprsInRawRuns(afterText);
  for (const expr of exprs) {
    out.push({
      file,
      kind: "workflow-event-in-run",
      detail: `interpolates \${{ ${expr} }} inside run:`,
    });
  }
}

function buildWarnings(
  dependencies: readonly DependencySignal[],
  lockfiles: readonly string[],
  workflows: readonly WorkflowSignal[],
): string[] {
  const warnings: string[] = [];

  const addedByFile = new Map<string, string[]>();
  for (const dep of dependencies) {
    if (dep.kind === "added-dependency") {
      const list = addedByFile.get(dep.file) ?? [];
      list.push(`${dep.name}@${dep.spec}`);
      addedByFile.set(dep.file, list);
    } else if (dep.kind === "git-or-url-source") {
      warnings.push(
        dep.section === "lockfile"
          ? `security: ${dep.file} adds git/URL package source (${dep.spec})`
          : `security: ${dep.file} uses git/URL package source for ${dep.name} (${dep.spec})`,
      );
    } else if (dep.kind === "lifecycle-script") {
      warnings.push(`security: ${dep.file} defines lifecycle script "${dep.script}"`);
    }
  }
  for (const [file, items] of addedByFile) {
    const shown = items.slice(0, 6).join(", ");
    const extra = items.length > 6 ? ` (+${items.length - 6} more)` : "";
    warnings.push(`security: ${file} adds ${items.length} dependency(ies): ${shown}${extra}`);
  }
  if (lockfiles.length > 0) {
    warnings.push(`security: lockfile(s) changed: ${lockfiles.join(", ")}`);
  }
  for (const wf of workflows) {
    warnings.push(`security: ${wf.file} ${wf.detail}`);
  }
  return warnings;
}

/**
 * Inspect `fork..HEAD` for dependency, lockfile and GitHub Actions workflow
 * security signals. Returns `null` when none fire.
 */
export function scanPrSecuritySignals(cwd: string, fork: string | null): PrSecuritySignals | null {
  if (!fork) return null;
  const repoRoot = worktreeTop(cwd);
  if (!repoRoot) return null;
  const raw = diffRaw(repoRoot, fork, "HEAD");
  if (!raw || raw.length === 0) return null;

  const relevant = raw.filter((entry) => {
    if (!REGULAR.has(entry.newMode)) return false;
    const rel = toPosix(entry.path);
    const base = path.posix.basename(rel);
    return base === "package.json" || LOCKFILES.has(base) || isWorkflowFile(rel);
  });
  if (relevant.length === 0) return null;

  const blobIds = relevant
    .flatMap((entry) => [
      ABSENT.test(entry.oldMode) || !REGULAR.has(entry.oldMode) ? null : entry.oldBlob,
      entry.newBlob,
    ])
    .filter((id): id is string => id !== null && !ABSENT.test(id));
  const blobs = blobIds.length > 0 ? readBlobs(repoRoot, blobIds) : new Map<string, Buffer>();
  if (!blobs) return null;

  const dependencies: DependencySignal[] = [];
  const lockfiles: string[] = [];
  const workflows: WorkflowSignal[] = [];

  for (const entry of relevant) {
    const rel = toPosix(entry.path);
    const base = path.posix.basename(rel);
    const afterBuf = blobs.get(entry.newBlob);
    if (!afterBuf || afterBuf.length > MAX_FILE_BYTES || afterBuf.includes(0)) continue;
    const afterText = afterBuf.toString("utf8").replaceAll("\r\n", "\n");
    const beforeBuf =
      ABSENT.test(entry.oldMode) || !REGULAR.has(entry.oldMode)
        ? null
        : (blobs.get(entry.oldBlob) ?? null);
    const beforeText =
      beforeBuf && !beforeBuf.includes(0)
        ? beforeBuf.toString("utf8").replaceAll("\r\n", "\n")
        : null;

    if (base === "package.json") {
      scanPackageJson(rel, beforeText, afterText, dependencies);
    } else if (LOCKFILES.has(base)) {
      lockfiles.push(rel);
      scanLockfile(rel, beforeText, afterText, dependencies);
    } else if (isWorkflowFile(rel)) {
      scanWorkflow(rel, afterText, workflows);
    }
  }

  const warnings = buildWarnings(dependencies, lockfiles, workflows);
  if (warnings.length === 0) return null;
  return { dependencies, lockfiles, workflows, warnings };
}
