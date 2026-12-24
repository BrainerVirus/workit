import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { CHECKS_FILE, ensureWorkitDir } from "@/packages/workit-core/src/check-config";
import type {
  Caller,
  CheckObservation,
  Scope,
  OperationFamily,
  Ref,
} from "@/packages/workit-core/src/core/task-contract";
import type {
  OperationRequest,
  TaskStartRequest,
} from "@/packages/workit-core/src/core/operations";

// bun skips the preloads when it starts in another directory: guard the
// checkout's store here too (#1336). A script that is no test file has no afterEach.
if (/\.test\.tsx?$/u.test(Bun.main)) await import("@/test/shared/store-guard");

const id = "00000000-0000-4000-8000-000000000001";

export const scope = (overrides: Partial<Scope> = {}): Scope => ({
  description: "the checkout",
  paths: ["."],
  exclusions: [],
  ...overrides,
});

export const ref = (overrides: Partial<Ref> = {}): Ref =>
  ({
    kind: "external",
    url: "https://example.test/reference",
    ...overrides,
  }) as Ref;

export const caller = (overrides: Partial<Caller> = {}): Caller => ({
  host: "workit_cli",
  actor: "test",
  ...overrides,
});

export const taskStartRequest = (overrides: Partial<TaskStartRequest> = {}): TaskStartRequest => ({
  schemaVersion: 1,
  action: "start",
  expectedWorkspaceRevision: null,
  intent: {
    objective: "test task",
    scope: scope(),
    authorityRefs: [ref()],
  },
  ...overrides,
});

/**
 * The repo's checks config path, with `.workit/` in place. `.workit/` is
 * committed team config, so a fixture repo excludes it locally
 * (`.git/info/exclude`) to keep its tree clean, as a repo that committed it is.
 */
export const checksPath = (root: string): string => {
  ensureWorkitDir(root);
  const gitDir = join(root, ".git");
  let repo = false;
  try {
    repo = statSync(gitDir).isDirectory();
  } catch {}
  if (repo) {
    const exclude = join(gitDir, "info", "exclude");
    let current = "";
    try {
      current = readFileSync(exclude, "utf8");
    } catch {}
    if (!current.split("\n").includes("/.workit/")) {
      mkdirSync(join(gitDir, "info"), { recursive: true });
      appendFileSync(exclude, `${current && !current.endsWith("\n") ? "\n" : ""}/.workit/\n`);
    }
  }
  return join(root, CHECKS_FILE);
};

/** What `workit check` would record; outside git (`tree: null`) it binds to the candidate. */
export const checkObservation = (overrides: Partial<CheckObservation> = {}): CheckObservation => ({
  observer: "workit_cli",
  name: "test",
  configured: true,
  argv: ["true"],
  shell: false,
  cwd: ".",
  exitCode: 0,
  durationMs: 1,
  timedOut: false,
  head: null,
  tree: null,
  dirty: null,
  signal: null,
  treeAfter: null,
  modifiedWorktree: false,
  base: null,
  patchId: null,
  environment: { platform: "linux", arch: "x64", vars: {} },
  logDigest: null,
  logRef: null,
  logTail: [],
  ledgerRowId: null,
  attestation: null,
  ...overrides,
});

const taskId = id;
const revision = id;
const operation = (action: string, fields: Record<string, unknown> = {}) =>
  ({ schemaVersion: 1, action, ...fields }) as OperationRequest;
const binding = {
  taskId,
  workspaceId: id,
  scope: scope(),
  presented: "yes",
  contentRefs: [],
};
const workerReport = {
  outcome: "completed",
  summary: "x",
  findingIds: [],
};
export const operationCorpus = (): Array<{
  family: OperationFamily;
  input: OperationRequest;
}> => [
  ...[
    taskStartRequest(),
    operation("list"),
    operation("inspect", { taskId, view: "summary" }),
    operation("revise", {
      taskId,
      expectedRevision: revision,
      expectedWorkspaceRevision: revision,
      intent: taskStartRequest().intent,
      reason: "x",
    }),
    operation("progress", {
      taskId,
      expectedRevision: revision,
      progress: { summary: "x", nextAction: null, blockers: [] },
    }),
    operation("pause", {
      taskId,
      expectedRevision: revision,
      expectedWorkspaceRevision: revision,
      reason: "x",
    }),
    operation("resume", {
      taskId,
      expectedRevision: revision,
      expectedWorkspaceRevision: revision,
    }),
    operation("close", {
      taskId,
      expectedRevision: revision,
      expectedWorkspaceRevision: revision,
      outcome: "stopped",
      summary: "x",
      decisionIds: [],
    }),
  ].map((input) => ({ family: "task" as const, input })),
  ...[
    operation("record", {
      taskId,
      expectedRevision: revision,
      claim: "x",
      consequence: "x",
      scope: scope(),
      refs: [],
    }),
    operation("resolve", {
      taskId,
      expectedRevision: revision,
      findingId: id,
      disposition: "dismissed",
      reason: "x",
      decisionIds: [],
    }),
  ].map((input) => ({ family: "finding" as const, input })),
  ...[
    operation("record", {
      taskId,
      expectedRevision: revision,
      purpose: "design",
      binding,
      response: "approved",
    }),
    operation("revoke", {
      taskId,
      expectedRevision: revision,
      decisionId: id,
      reason: "x",
    }),
  ].map((input) => ({ family: "decision" as const, input })),
  ...[
    operation("assign", {
      taskId,
      expectedRevision: revision,
      expectedWorkspaceRevision: revision,
      assignment: {
        role: "investigator",
        objective: "x",
        scope: scope(),
        decisionIds: [],
        requirementIds: [],
        candidateId: null,
        stoppingCondition: "x",
      },
    }),
    operation("report", {
      taskId,
      expectedRevision: revision,
      expectedWorkspaceRevision: revision,
      workerId: id,
      report: workerReport,
    }),
    operation("cancel", {
      taskId,
      expectedRevision: revision,
      expectedWorkspaceRevision: revision,
      workerId: id,
      reason: "x",
    }),
  ].map((input) => ({ family: "worker" as const, input })),
];

export { id };
