import { readFileSync } from "node:fs";
import path from "node:path";
import { checkRoot } from "@workit-dev/core/src/check-config";
import { closeDeliveredTasks } from "@workit-dev/core/src/core/task-delivery";
import { exportTask } from "@workit-dev/core/src/core/task-export";
import { sameDirectoryIdentity } from "@workit-dev/core/src/core/task-store";
import {
  OPERATION_FAMILIES,
  TaskStore,
  WorkitCore,
  compactTaskContext,
  normalizeOperationInput,
  failure,
  success,
  type Capability,
  type Caller,
  type Constraint,
  type OperationFamily,
  type OperationContext,
} from "@workit-dev/core/src/core";
import {
  canonicalJson,
  type Result,
  type TaskSummary,
} from "@workit-dev/core/src/core/task-contract";
import { boundTaskSummary } from "@workit-dev/core/src/core/task-evaluation";
import { findingIssueText } from "@workit-dev/core/src/core/finding-queue";
import { type ErrorCode, type Ref } from "@workit-dev/core/src/core/task-contract";
import { parseOperation } from "@workit-dev/core/src/core/operations";
import { commentOnIssue, createIssue, issueTarget } from "@workit-dev/core/src/forge/issue-ops";
import type { ForgeResult } from "@workit-dev/core/src/forge/types";
import { childSessionId } from "@workit-dev/core/src/host-session";
import { actorFromEnv } from "@workit-dev/core/src/ledger";
import { connect } from "./verbs/forge-common";

export const TASK_FAMILIES = OPERATION_FAMILIES;

/**
 * The checkout root for a CLI command: explicit root, WORKIT_WORKSPACE_ROOT,
 * then the worktree top of cwd (cwd outside git), so every verb run anywhere
 * in a checkout shares its workspace record and implicit task.
 */
export const workspaceRootFor = (deps: { root?: string; cwd?: string } = {}): string => {
  const explicit = deps.root || process.env.WORKIT_WORKSPACE_ROOT;
  if (explicit) return explicit;
  const cwd = deps.cwd ?? process.cwd();
  const top = checkRoot(cwd);
  // Keep the caller's spelling when cwd is the top itself.
  return sameDirectoryIdentity(top, path.resolve(cwd)) ? cwd : top;
};
export const TASK_ACTIONS = {
  task: ["start", "list", "inspect", "revise", "progress", "pause", "resume", "close"],
  finding: ["record", "resolve", "list"],
  decision: ["record", "revoke"],
  worker: ["assign", "report", "cancel"],
} as const satisfies Record<OperationFamily, readonly string[]>;

type Stream = { write: (chunk: string) => void };
type JsonInput = string | AsyncIterable<string | Uint8Array>;

export type TaskCliDeps = {
  cwd?: string;
  root?: string;
  actor?: string;
  caller?: Caller;
  capabilities?: Capability[];
  constraints?: Constraint[];
  now?: OperationContext["now"];
  afterExport?: () => void;
  stdin?: JsonInput;
  out?: Stream;
  err?: Stream;
};

type Parsed = {
  family: OperationFamily;
  action: string;
  request: Record<string, unknown>;
  json: boolean;
  handoff: boolean;
  taskId?: string;
  actor?: string;
  /** `finding record --queue [<issue>]`: null files a new issue. */
  queue?: { issue: number | null };
};

type ParseResult =
  | { ok: true; parsed: Parsed }
  | { ok: false; result: Result<never>; json: boolean; usage?: string };

const outOf = (deps: TaskCliDeps) => deps.out ?? process.stdout;
const errOf = (deps: TaskCliDeps) => deps.err ?? process.stderr;
const write = (stream: Stream, value: string) =>
  stream.write(value.endsWith("\n") ? value : `${value}\n`);
/** The next command for an engine failure an agent can fix itself; the others have none. */
const ENGINE_UNBLOCK: Partial<Record<string, string>> = {
  revision_conflict:
    "re-read the current revision (the same command with --json, or workit task inspect --json), then retry with --revision <r>",
  busy: "retry the same command: another Workit call holds this checkout's metadata lock",
};

/**
 * The engine result plus the envelope fields every other verb's --json has:
 * `code: "ok"` on success; a failure keeps its engine code and gains `unblock`
 * when a fix command exists. Nothing is renamed or removed.
 */
export const withEnvelope = (result: Result<unknown>) => {
  if (result.ok) return { ...result, code: "ok" as const };
  const unblock = ENGINE_UNBLOCK[result.code];
  return unblock ? { ...result, unblock } : result;
};
const jsonResult = (stream: Stream, result: Result<unknown>) =>
  write(stream, JSON.stringify(withEnvelope(result)));

const usage = (message: string): Result<never> => failure("invalid_input", message);
const parseUsage = (message: string, json: boolean): ParseResult => ({
  ok: false,
  result: usage(message),
  json,
  usage: message,
});
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const same = (left: unknown, right: unknown): boolean => {
  try {
    return canonicalJson(left) === canonicalJson(right);
  } catch {
    return Object.is(left, right);
  }
};

const decodeUtf8 = (bytes: Uint8Array): string =>
  new TextDecoder("utf-8", { fatal: true }).decode(bytes);

async function readInput(input: JsonInput): Promise<string> {
  if (typeof input === "string") return input;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let value = "";
  for await (const chunk of input)
    value += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
  value += decoder.decode();
  return value;
}

async function payloadValue(
  raw: string | undefined,
  deps: TaskCliDeps,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; result: Result<never> }> {
  if (raw === undefined) return { ok: true, value: {} };
  let source: string;
  try {
    source =
      raw === "-"
        ? await readInput(deps.stdin ?? process.stdin)
        : raw.startsWith("@")
          ? decodeUtf8(readFileSync(raw.slice(1)))
          : raw;
  } catch (error) {
    return {
      ok: false,
      result: failure("invalid_input", `unable to read payload: ${String(error)}`),
    };
  }
  try {
    const value = JSON.parse(source) as unknown;
    return isObject(value)
      ? { ok: true, value }
      : {
          ok: false,
          result: failure("invalid_input", "payload must be a JSON object"),
        };
  } catch (error) {
    return {
      ok: false,
      result: failure("invalid_input", `payload JSON is invalid: ${String(error)}`),
    };
  }
}

const familyHas = (family: OperationFamily, action: string): boolean =>
  (TASK_ACTIONS[family] as readonly string[]).includes(action);

function inject(request: Record<string, unknown>, key: string, value: unknown): Result<null> {
  // The worker id is the only value given as a positional (`worker cancel <workerId>`).
  const given = key === "workerId" ? "positional worker id" : "explicit flag";
  if (key in request && !same(request[key], value))
    return failure("invalid_input", `payload ${key} conflicts with the ${given}`, {
      fields: [{ path: key, reason: `${given} conflicts with payload` }],
    });
  request[key] = value;
  return success(null, null, null);
}

async function parseTaskArgs(argv: string[], deps: TaskCliDeps): Promise<ParseResult> {
  const jsonRequested = argv.includes("--json");
  const familyName = argv[0];
  if (familyName === "handoff") return parseHandoffArgs(argv.slice(1), deps);
  if (!familyName || !(TASK_FAMILIES as readonly string[]).includes(familyName))
    return parseUsage(`unknown operation family: ${familyName ?? ""}`, jsonRequested);
  const family = familyName as OperationFamily;
  const actionName = argv[1];
  const action = actionName?.replace(/-/g, "_");
  if (!action || !familyHas(family, action))
    return parseUsage(`unknown action for ${family}: ${actionName ?? ""}`, jsonRequested);

  let payload: string | undefined;
  let taskId: string | undefined;
  let revision: string | undefined;
  let workspaceRevision: string | null | undefined;
  let view: string | undefined;
  let actor: string | undefined;
  let workerId: string | undefined;
  let queue: { issue: number | null } | undefined;
  const takesWorkerId = family === "worker" && (action === "cancel" || action === "report");
  let json = jsonRequested;
  const seen = new Set<string>();
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--") {
      const extra = argv.slice(i + 1);
      // `worker cancel -- <workerId>`: an id that could read as an option.
      if (takesWorkerId && workerId === undefined && extra.length === 1) {
        workerId = extra[0];
        break;
      }
      if (extra.length)
        return parseUsage(
          `${family} ${actionName} takes no positional arguments (got: ${extra.join(" ")})`,
          json,
        );
      break;
    }
    // `--flag=value` passes a value that starts with `-`.
    const eq = argv[i].startsWith("--") ? argv[i].indexOf("=") : -1;
    const token = eq > 0 ? argv[i].slice(0, eq) : argv[i];
    const inline = eq > 0 ? argv[i].slice(eq + 1) : undefined;
    if ((token === "--json" || token === "--confirm") && inline === undefined) {
      if (seen.has(token)) return parseUsage(`duplicate argument: ${token}`, json);
      seen.add(token);
      // --confirm is accepted and ignored (≤4.x consent flag; D2).
      if (token === "--json") json = true;
      continue;
    }
    // `task list` already lists every task, so `--status all` is accepted as what it asks for.
    if (family === "task" && action === "list" && token === "--status") {
      const value = inline ?? argv[++i];
      if (value !== "all")
        return parseUsage(
          `task list has no status filter (got --status ${value ?? ""}); it lists every task`,
          json,
        );
      continue;
    }
    // `finding record --queue [<issue>]` (#439): file it on the tracker too.
    if (family === "finding" && action === "record" && token === "--queue") {
      if (queue !== undefined) return parseUsage("duplicate argument: --queue", json);
      const next =
        inline ??
        (argv[i + 1] !== undefined && /^#?\d+$/u.test(argv[i + 1]) ? argv[++i] : undefined);
      if (next !== undefined && !/^#?[1-9]\d{0,8}$/u.test(next))
        return parseUsage(`--queue takes an issue number (got ${next})`, json);
      queue = {
        issue: next === undefined ? null : Number(next.replace(/^#/u, "")),
      };
      continue;
    }
    // `worker cancel|report <workerId>`: the worker id as a positional (#264).
    if (takesWorkerId && workerId === undefined && !argv[i].startsWith("-")) {
      workerId = argv[i];
      continue;
    }
    if (
      !["--payload", "--task", "--revision", "--workspace-revision", "--view", "--actor"].includes(
        token,
      )
    )
      return parseUsage(`unknown argument: ${argv[i]}`, json);
    const value = inline ?? argv[++i];
    if (value === undefined || (value.trim() === "" && token !== "--workspace-revision"))
      return parseUsage(`${token} requires a value`, json);
    if (seen.has(token)) return parseUsage(`duplicate argument: ${token}`, json);
    seen.add(token);
    if (token === "--payload") payload = value;
    else if (token === "--task") taskId = value;
    else if (token === "--revision") revision = value;
    else if (token === "--workspace-revision") workspaceRevision = value === "null" ? null : value;
    else if (token === "--actor") actor = value;
    else view = value;
  }
  const loaded = await payloadValue(payload, deps);
  if (!loaded.ok) return { ok: false, result: loaded.result, json };
  const request = loaded.value;
  if (!("schemaVersion" in request)) request.schemaVersion = 1;
  for (const [key, value] of [
    ["action", action],
    ...(taskId === undefined ? [] : [["taskId", taskId] as const]),
    ...(workerId === undefined ? [] : [["workerId", workerId] as const]),
    ...(revision === undefined ? [] : [["expectedRevision", revision] as const]),
    ...(workspaceRevision === undefined
      ? []
      : [["expectedWorkspaceRevision", workspaceRevision] as const]),
    ...(view === undefined ? [] : [["view", view] as const]),
  ] as const) {
    const checked = inject(request, key, value);
    if (!checked.ok) return { ok: false, result: checked, json };
  }
  return {
    ok: true,
    parsed: {
      family,
      action,
      request,
      json,
      handoff: false,
      actor,
      ...(queue ? { queue } : {}),
    },
  };
}

async function parseHandoffArgs(argv: string[], deps: TaskCliDeps): Promise<ParseResult> {
  let taskId: string | undefined;
  let json = argv.includes("--json");
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      const extra = argv.slice(i + 1);
      if (extra.length)
        return parseUsage(`handoff takes no positional arguments (got: ${extra.join(" ")})`, json);
      break;
    }
    if (token === "--json") {
      if (seen.has(token)) return parseUsage(`duplicate argument: ${token}`, json);
      seen.add(token);
      json = true;
      continue;
    }
    const inline = token.startsWith("--task=") ? token.slice("--task=".length) : undefined;
    if (token !== "--task" && inline === undefined)
      return parseUsage(`unknown argument: ${token}`, json);
    const value = inline ?? argv[i + 1];
    if (taskId !== undefined || value === undefined || value.trim() === "")
      return parseUsage("--task requires one non-empty value", json);
    if (seen.has("--task")) return parseUsage("duplicate argument: --task", json);
    seen.add("--task");
    taskId = value;
    if (inline === undefined) i += 1;
  }
  if (!taskId) return parseUsage("handoff requires --task <id>", json);
  void deps;
  return {
    ok: true,
    parsed: {
      family: "task",
      action: "inspect",
      request: { schemaVersion: 1, action: "inspect", taskId, view: "full" },
      json,
      handoff: true,
      taskId,
    },
  };
}

const dispatch = (core: WorkitCore, family: OperationFamily, request: unknown): Result<unknown> => {
  switch (family) {
    case "task":
      return core.task(request);
    case "finding":
      return core.finding(request);
    case "decision":
      return core.decision(request);
    case "worker":
      return core.worker(request);
  }
};

/**
 * The child session this shell is (`<lead>:<child>`), or null in the lead's.
 * A Claude Code subagent shares its lead's session, so its agent id names it.
 */
const childActor = (deps: TaskCliDeps): string | null => {
  const session = deps.actor ?? process.env.WORKIT_SESSION_ID?.trim() ?? "";
  const agent = process.env.WORKIT_AGENT_ID?.trim();
  if (session.includes(":")) return session;
  return agent ? childSessionId(session || "cli", agent) : null;
};

const contextFor = (
  root: string,
  deps: TaskCliDeps,
  provenanceKind: OperationContext["provenanceKind"] = "agent_reported",
): OperationContext => ({
  root,
  // The session the host exported (as the other CLI verbs read it), else "cli".
  caller: deps.caller ?? {
    host: "workit_cli",
    actor: deps.actor ?? (process.env.WORKIT_SESSION_ID?.trim() || "cli"),
  },
  provenanceKind,
  capabilities: deps.capabilities ?? [],
  constraints: deps.constraints ?? [],
  now: deps.now ?? (() => new Date().toISOString()),
});

function printHuman(result: Result<unknown>, deps: TaskCliDeps, handoff = false): void {
  const stream = result.ok ? outOf(deps) : errOf(deps);
  if (!result.ok) {
    write(stream, `${result.code}: ${result.error}`);
    for (const field of result.details.fields ?? [])
      write(stream, `  ${field.path}: ${field.reason}`);
    return;
  }
  const data = result.data as any;
  if (handoff && data?.bundle && data?.context) {
    write(stream, "Task export");
    write(stream, JSON.stringify(data.bundle, null, 2));
    write(stream, "Destination context");
    write(stream, JSON.stringify(data.context, null, 2));
    return;
  }
  const rows = Array.isArray(data) ? data : [data];
  for (const row of rows) {
    if (row && typeof row === "object" && "id" in row && "status" in row)
      write(stream, `${row.id} ${row.status}${row.objective ? ` — ${row.objective}` : ""}`);
    else write(stream, JSON.stringify(row, null, 2));
  }
}

const FORGE_CODES: Partial<Record<string, ErrorCode>> = {
  blocked: "permission_denied",
  not_found: "not_found",
  invalid_input: "invalid_input",
};
const fromForge = (result: Extract<ForgeResult<unknown>, { ok: false }>): Result<never> =>
  failure(
    FORGE_CODES[result.code] ?? "capability_unavailable",
    `finding not recorded: --queue failed: ${result.error}`,
    result.unblock ? { guidance: result.unblock } : {},
  );

// Only for validating a payload before the forge write; the engine resolves the real task.
const PLACEHOLDER_TASK = "00000000-0000-4000-8000-000000000000";

/**
 * `finding record --queue [<issue>]` (#439): a new tracker issue, or a
 * comment on an open one, before the finding is recorded; its URL joins the
 * finding's refs. The payload is validated first, so a bad one writes nothing.
 */
function queueFinding(
  root: string,
  request: Record<string, unknown>,
  issue: number | null,
): Result<{ url: string | null; issue: number }> {
  const checked = parseOperation(
    "finding",
    normalizeOperationInput(
      "finding",
      { ...request, taskId: request.taskId ?? PLACEHOLDER_TASK },
      "workit_cli",
    ),
  );
  if (!checked.ok) return checked;
  const input = checked.data as {
    claim: string;
    consequence: string;
    refs: Ref[];
  };
  const io = {
    json: false,
    cwd: root,
    env: process.env,
    stdout: () => {},
    stderr: () => {},
  };
  const connected = connect(io);
  if (!connected.ok) return fromForge(connected);
  const api = issueTarget(root, connected.data);
  if (!api.ok) return fromForge(api);
  const text = findingIssueText(input);
  const actor = actorFromEnv(process.env);
  const filed =
    issue === null
      ? createIssue(root, api.data, { ...text, labels: [], actor })
      : commentOnIssue(root, api.data, {
          number: issue,
          body: text.body,
          actor,
          requireOpen: "workit finding record --queue (no number) files it as a new issue",
        });
  if (!filed.ok) return fromForge(filed);
  return success(null, null, { url: filed.data.url, issue: filed.data.number });
}

/** The tasks of this checkout that hold finding `ref` (an id or an unambiguous prefix). */
function findingHolders(store: TaskStore, ref: string) {
  const tasks = store.listTasks();
  if (!tasks.ok) return [];
  const exact = tasks.data.filter((task) => task.findings.some((entry) => entry.id === ref));
  return exact.length
    ? exact
    : tasks.data.filter((task) => task.findings.some((entry) => entry.id.startsWith(ref)));
}

/**
 * `finding resolve` without --task (#317): the task that holds the finding,
 * when exactly one does, so a lead resolves a helper's finding from its own
 * checkout instead of meeting `not_found`.
 */
function routeResolve(store: TaskStore, request: Record<string, unknown>): void {
  if (request.taskId !== undefined || typeof request.findingId !== "string") return;
  const holders = findingHolders(store, request.findingId);
  if (holders.length === 1) request.taskId = holders[0].id;
}

const FINDING_LIST_USAGE = "workit finding list [--branch <b>] [--status open|resolved] [--json]";

/** `workit finding list`: findings of this checkout's tasks, read-only, newest last. */
function runFindingList(argv: string[], deps: TaskCliDeps): number {
  let json = false;
  let branch: string | undefined;
  let status: string | undefined;
  const fail = (message: string): number => {
    if (json) jsonResult(outOf(deps), usage(message));
    else write(errOf(deps), `${message}\nusage: ${FINDING_LIST_USAGE}`);
    return 2;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const eq = argv[i].startsWith("--") ? argv[i].indexOf("=") : -1;
    const token = eq > 0 ? argv[i].slice(0, eq) : argv[i];
    if (token === "--json") json = true;
    else if (token === "--branch" || token === "--status") {
      const value = eq > 0 ? argv[i].slice(eq + 1) : argv[++i];
      if (value === undefined || !value.trim()) return fail(`${token} requires a value`);
      if (token === "--branch") branch = value;
      else status = value;
    } else return fail(`unknown argument: ${argv[i]}`);
  }
  if (status !== undefined && status !== "open" && status !== "resolved")
    return fail(`--status is open or resolved (got ${status})`);
  const store = new TaskStore(workspaceRootFor(deps));
  const index = store.listTaskIndex();
  const tasks = store.listTasks();
  const result: Result<unknown> = !index.ok ? index : !tasks.ok ? tasks : success(null, null, null);
  if (!result.ok || !index.ok || !tasks.ok) {
    if (json) jsonResult(outOf(deps), result);
    else printHuman(result, deps);
    return 1;
  }
  const keys = new Map(index.data.map((entry) => [entry.id, entry.key]));
  const rows = tasks.data
    .filter((task) => branch === undefined || keys.get(task.id) === branch)
    .flatMap((task) =>
      task.findings
        .filter(
          (item) =>
            status === undefined || (item.data.disposition === "open") === (status === "open"),
        )
        .map((item) => ({
          id: item.id,
          taskId: task.id,
          branch: keys.get(task.id) ?? null,
          disposition: item.data.disposition,
          recordedAt: item.recordedAt,
          claim: item.data.claim,
        })),
    );
  const total = tasks.data.reduce((sum, task) => sum + task.findings.length, 0);
  if (json) jsonResult(outOf(deps), success(null, null, { findings: rows, total }));
  else if (!rows.length)
    write(
      outOf(deps),
      total
        ? `no findings match the filters (${total} finding${total === 1 ? "" : "s"} in all; drop --branch/--status to list them)`
        : "no findings recorded (record one: workit finding record --payload '{…}'); ledger rows hold verdicts and rulings, not findings",
    );
  else
    for (const row of rows)
      write(
        outOf(deps),
        `${row.id} ${row.disposition}${row.branch ? ` [${row.branch}]` : ""} (task ${row.taskId}) ${row.claim}`,
      );
  return 0;
}

export async function runTaskCommand(argv: string[], deps: TaskCliDeps = {}): Promise<number> {
  if (argv[0] === "finding" && argv[1] === "list") return runFindingList(argv.slice(2), deps);
  const parsed = await parseTaskArgs(argv, deps);
  if (!parsed.ok) {
    if (parsed.json) jsonResult(outOf(deps), parsed.result);
    else
      write(
        errOf(deps),
        parsed.usage ?? (parsed.result.ok ? "invalid input" : parsed.result.error),
      );
    return parsed.usage ? 2 : 1;
  }
  const root = workspaceRootFor(deps);
  const store = new TaskStore(root);
  const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  try {
    // Delivered tasks close on the next task command (#322); `list` always re-reads the ledger.
    closeDeliveredTasks(store, now(), {
      cached: parsed.parsed.action !== "list",
    });
  } catch {
    // best effort: the next command retries
  }
  const child = parsed.parsed.family === "finding" ? childActor(deps) : null;
  const core = new WorkitCore(
    store,
    // --actor overrides the provenance actor (e.g. a Codex session id the
    // hook can match); otherwise the ambient actor.
    contextFor(
      root,
      // A child's findings carry its own identity, whatever --actor says.
      child !== null
        ? { ...deps, actor: child }
        : parsed.parsed.actor !== undefined
          ? { ...deps, actor: parsed.parsed.actor }
          : deps,
    ),
  );
  let result: Result<unknown>;
  if (parsed.parsed.handoff) {
    const exported = exportTask(store, parsed.parsed.taskId!, now());
    if (!exported.ok) result = exported;
    else {
      deps.afterExport?.();
      const viewed = dispatch(core, "task", parsed.parsed.request);
      if (!viewed.ok) result = viewed;
      else if (
        viewed.revision !== exported.revision ||
        viewed.workspaceRevision !== exported.workspaceRevision
      )
        result = failure("revision_conflict", "task changed while preparing handoff", {
          operation: "handoff",
          ...(exported.revision ? { expectedRevision: exported.revision } : {}),
          ...(viewed.revision ? { actualRevision: viewed.revision } : {}),
          expectedWorkspaceRevision: exported.workspaceRevision,
          actualWorkspaceRevision: viewed.workspaceRevision,
        });
      else
        result = success(exported.revision, exported.workspaceRevision, {
          bundle: exported.data,
          context: JSON.parse(compactTaskContext(viewed.data as any)),
        });
    }
  } else {
    const { family, action, request, queue } = parsed.parsed;
    if (family === "finding" && action === "resolve") routeResolve(store, request);
    const queued = queue ? queueFinding(root, request, queue.issue) : null;
    if (queued && !queued.ok) result = queued;
    else {
      if (queued?.data.url)
        request.refs = [
          ...(Array.isArray(request.refs) ? request.refs : []),
          { kind: "external", url: queued.data.url },
        ];
      result = dispatch(core, family, request);
      if (queued?.ok)
        result = result.ok
          ? success(result.revision, result.workspaceRevision, {
              ...(result.data as object),
              queued: queued.data,
            })
          : {
              ...result,
              error: `${result.error} (the --queue issue was already filed: ${queued.data.url ?? `#${queued.data.issue}`})`,
            };
    }
  }
  if (
    result.ok &&
    parsed.parsed.family === "task" &&
    parsed.parsed.action === "inspect" &&
    (parsed.parsed.request.view ?? "summary") === "summary"
  )
    result = { ...result, data: boundTaskSummary(result.data as TaskSummary) };
  if (parsed.parsed.json) jsonResult(outOf(deps), result);
  else printHuman(result, deps, parsed.parsed.handoff);
  return result.ok ? 0 : 1;
}
