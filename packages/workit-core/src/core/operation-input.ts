// Flat operation inputs (S17, principle 4). Every host advertises one flat
// tool per family: `action` plus primitive or string-array fields, no nested
// objects, so no provider needs a depth projection. The canonical nested
// request is built here; nested canonical payloads still pass through.
import {
  SCHEMA_VERSION,
  failure,
  success,
  type Host,
  type OperationFamily,
  type Ref,
  type Result,
} from "./task-contract";
import { OPERATION_ACTIONS, advertisedOperationSchemas } from "./operations";

type Json = Record<string, unknown>;
type Field = { type: "string" | "integer" | "boolean" | "array" | "object"; enum?: string[] };
type FamilySpec = { fields: Record<string, Field & { d?: string }> };

const str = (d?: string, values?: string[]): Field & { d?: string } => ({
  type: "string",
  ...(values ? { enum: values } : {}),
  ...(d ? { d } : {}),
});
const list = (d?: string): Field & { d?: string } => ({ type: "array", ...(d ? { d } : {}) });
const bool = (d?: string): Field & { d?: string } => ({ type: "boolean", ...(d ? { d } : {}) });
const int = (d?: string): Field & { d?: string } => ({ type: "integer", ...(d ? { d } : {}) });

const scopeFields = {
  paths: list("Scope paths (default: whole checkout)."),
  exclusions: list(),
  scope: str("Scope description."),
};
const refs = list("Paths or URLs.");

/** Field set per family. Omit taskId for the branch's implicit task; omit revisions. */
const FLAT: Record<OperationFamily, FamilySpec> = {
  task: {
    fields: {
      objective: str(),
      ...scopeFields,
      refs,
      reason: str(),
      summary: str(),
      nextAction: str(),
      blockers: list(),
      outcome: str(undefined, ["verified", "accepted_limitations", "stopped"]),
      decisionIds: list(),
      status: str(undefined, ["open", "closed", "all"]),
      query: str(),
      limit: int(),
      view: str(undefined, ["summary", "full"]),
    },
  },
  policy: {
    fields: {
      riskTier: str("low=trivial, medium=normal.", ["trivial", "normal", "high", "low", "medium"]),
      behaviorChange: bool("Observable behavior changes."),
      productChoiceOpen: bool("A product/preference choice is still open."),
      needsPlan: bool("Needs a written plan or spec first."),
      note: str(),
      refs: list("Plan/spec paths or URLs."),
    },
  },
  evidence: {
    fields: {
      kind: str(undefined, ["check", "review", "investigation", "artifact"]),
      claim: str(),
      result: str(undefined, ["passed", "failed", "missing", "skipped"]),
      summary: str(),
      exitCode: int(),
      refs,
      requirementIds: list(),
      candidateId: str(),
      beforeCandidateId: str(),
      reviewSession: str("Reviewer session handle (review evidence)."),
    },
  },
  finding: {
    fields: {
      claim: str(),
      consequence: str(),
      ...scopeFields,
      candidateId: str(),
      refs,
      findingId: str(),
      disposition: str(undefined, ["open", "fixed", "dismissed", "deferred"]),
      reason: str(),
      evidenceIds: list(),
      decisionIds: list(),
    },
  },
  decision: {
    fields: {
      purpose: str(undefined, ["design", "action", "limitation", "preference"]),
      response: str(undefined, ["approved", "rejected", "stated"]),
      presented: str("What the user was asked."),
      choice: str("The user's stated choice (response=stated)."),
      ...scopeFields,
      refs,
      requirementIds: list(),
      decisionId: str(),
      reason: str(),
    },
  },
  worker: {
    fields: {
      role: str(undefined, ["investigator", "reviewer", "implementer"]),
      objective: str(),
      ...scopeFields,
      decisionIds: list(),
      requirementIds: list(),
      candidateId: str(),
      stoppingCondition: str(),
      workerId: str(),
      outcome: str(undefined, ["completed", "failed", "cancelled"]),
      summary: str(),
      evidenceIds: list(),
      findingIds: list(),
      reason: str(),
    },
  },
  state: {
    fields: { bundle: { type: "object", d: "An export bundle (object or JSON string)." } },
  },
};

const COMMON: Record<string, Field & { d?: string }> = {
  taskId: str("Omit for this branch's task."),
  expectedRevision: str(),
  expectedWorkspaceRevision: str(),
};

const DESCRIPTIONS: Record<OperationFamily, string> = {
  task: "Workit task lifecycle for this branch's task (optional continuity).",
  policy:
    "Judge the work in four flat calls (riskTier, behaviorChange, productChoiceOpen, needsPlan); Workit derives the checks, verdicts, decisions and plan it needs.",
  evidence: "Record a note-level evidence entry; only `workit check` runs satisfy check gates.",
  finding: "Record or resolve a review finding.",
  decision: "Record or revoke a user decision (never an authorization).",
  worker: "Assign, report or cancel a bounded helper.",
  state: "Export or import a task handoff bundle.",
};
/** One-line tool description shared by every host. */
export const operationDescription = (family: OperationFamily): string =>
  `${DESCRIPTIONS[family]} Flat fields; omit taskId and revisions.`;

const READ_TASK_FIELDS = new Set(["status", "query", "limit", "view"]);
const READ_ONLY_ACTIONS = new Set(["list", "inspect", "preview", "explain", "export"]);

const fieldsOf = (family: OperationFamily): Record<string, Field & { d?: string }> => ({
  ...COMMON,
  ...FLAT[family].fields,
});

export type FlatActionKeys = { accepted: string[]; required: string[] };

/**
 * The flat fields one action takes: its contract keys that are advertised
 * fields (nested containers like `report` are not). Every policy field is a
 * judgment of assess and preview. The one table the per-action schema, the
 * refusal text and the example are built from.
 */
export function flatActionKeys(family: OperationFamily, action: string): FlatActionKeys | null {
  const keys = actionKeys(family, action);
  if (!keys) return null;
  const fields = fieldsOf(family);
  const judged = family === "policy" && keys.accepted.has("judgment");
  return {
    accepted: Object.keys(fields).filter(
      (name) => keys.accepted.has(name) || (judged && name in FLAT.policy.fields),
    ),
    required: keys.required.filter((name) => name in fields),
  };
}

const property = (field: Field & { d?: string }): Record<string, unknown> => {
  const base =
    field.type === "array"
      ? { type: "array", items: { type: "string" } }
      : field.type === "object"
        ? { type: "object" }
        : { type: field.type };
  return {
    ...base,
    ...(field.enum ? { enum: field.enum } : {}),
    ...(field.d ? { description: field.d } : {}),
  };
};

const SCHEMA = "https://json-schema.org/draft/2020-12/schema";
const PER_TASK = new Set(Object.keys(COMMON));

/** "report: workerId*, outcome*, summary*, evidenceIds, findingIds" (* required); null without fields. */
const actionLine = (family: OperationFamily, action: string): string | null => {
  const keys = flatActionKeys(family, action)!;
  const names = keys.accepted
    .filter((name) => !PER_TASK.has(name))
    .map((name) => (keys.required.includes(name) ? `${name}*` : name));
  return names.length ? `${action}: ${names.join(", ")}` : null;
};

/**
 * Which fields go with which action, when the flat property list cannot say:
 * two or more actions with fields. Policy's fields are all judgments of the
 * same calls, so its tool description already says it.
 */
const actionGuide = (family: OperationFamily, actions: string[]): string | null => {
  const lines = actions.flatMap((action) => actionLine(family, action) ?? []);
  return family === "policy" || lines.length < 2
    ? null
    : `Per action (* required): ${lines.join("; ")}.`;
};

/**
 * The advertised flat JSON Schema for a family: depth 1, `action` required,
 * no union (S17). The `action` description lists each action's own fields.
 * `readOnly` limits the actions to reads (unattested MCP).
 * Families with no read-only action return null under `readOnly`.
 */
export function flatOperationJsonSchema(
  family: OperationFamily,
  options: { readOnly?: boolean } = {},
): Record<string, unknown> | null {
  const actions = options.readOnly
    ? OPERATION_ACTIONS[family].filter((action) => READ_ONLY_ACTIONS.has(action))
    : [...OPERATION_ACTIONS[family]];
  if (!actions.length) return null;
  const guide = options.readOnly ? null : actionGuide(family, actions);
  const properties: Record<string, unknown> = {
    action: { type: "string", enum: actions, ...(guide ? { description: guide } : {}) },
  };
  // Reads advertise only what reads take: no revisions, and task reads only their filters.
  const readField = (name: string) =>
    name === "taskId" || (family === "task" ? READ_TASK_FIELDS.has(name) : family === "policy");
  const taken = new Set(actions.flatMap((action) => flatActionKeys(family, action)!.accepted));
  for (const [name, field] of Object.entries(fieldsOf(family)))
    if (options.readOnly ? readField(name) : taken.has(name)) properties[name] = property(field);
  return { $schema: SCHEMA, type: "object", properties, required: ["action"] };
}

/** One action's own flat JSON Schema: its fields only, its required ones required. */
export function actionOperationJsonSchema(
  family: OperationFamily,
  action: string,
): Record<string, unknown> | null {
  const keys = flatActionKeys(family, action);
  if (!keys) return null;
  const fields = fieldsOf(family);
  const properties: Record<string, unknown> = { action: { type: "string", enum: [action] } };
  for (const name of keys.accepted) properties[name] = property(fields[name]);
  return {
    $schema: SCHEMA,
    type: "object",
    properties,
    required: ["action", ...keys.required],
    additionalProperties: false,
  };
}

/** The advertised schema of a family (all actions). */
export const operationJsonSchema = (family: OperationFamily): Record<string, unknown> =>
  flatOperationJsonSchema(family)!;

// ---------------------------------------------------------------------------
// normalization

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A JSON-encoded string decoded (a caller may stringify structured params). */
const decoded = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!/^[[{]/.test(trimmed) && !/^(true|false|null|-?\d+)$/.test(trimmed)) return value;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
};

const strings = (value: unknown): unknown => {
  const plain = decoded(value);
  if (typeof plain === "string") return plain.trim() ? [plain] : [];
  return plain;
};

/** "docs/x.md" → file ref, "https://…" → external ref; ref objects pass through. */
export const refOf = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  return /^https?:\/\//i.test(value)
    ? ({ kind: "external", url: value } satisfies Ref)
    : ({ kind: "file", path: value.replace(/^\.\//, ""), digest: null } satisfies Ref);
};
const refList = (value: unknown): unknown => {
  const items = strings(value);
  return Array.isArray(items) ? items.map(refOf) : items;
};

/** Take `keys` off `flat` (decoded), returning the ones present. */
const take = (flat: Json, keys: string[], map: (value: unknown) => unknown = decoded): Json => {
  const out: Json = {};
  for (const key of keys)
    if (key in flat) {
      out[key] = map(flat[key]);
      delete flat[key];
    }
  return out;
};

/** Merge flat values under `key`, keeping nested values the caller sent. */
const nest = (request: Json, key: string, flat: Json, defaults: Json = {}): void => {
  const nested = isObject(decoded(request[key])) ? (decoded(request[key]) as Json) : null;
  if (!nested && !Object.keys(flat).length) return;
  request[key] = { ...defaults, ...flat, ...nested };
};

const scopeOf = (flat: Json, description: unknown): Json | null => {
  const scope = decoded(flat.scope);
  const has = "paths" in flat || "exclusions" in flat || typeof scope === "string";
  const out = isObject(scope)
    ? scope
    : has
      ? {
          description: typeof scope === "string" ? scope : String(description ?? ""),
          paths: strings(flat.paths ?? ["."]),
          exclusions: strings(flat.exclusions ?? []),
        }
      : null;
  delete flat.scope;
  delete flat.paths;
  delete flat.exclusions;
  return out;
};
const defaultScope = (description: unknown): Json => ({
  description: typeof description === "string" ? description : "",
  paths: ["."],
  exclusions: [],
});

const LISTS = [
  "decisionIds",
  "evidenceIds",
  "findingIds",
  "requirementIds",
  "refs",
  "blockers",
] as const;
/** Request envelope keys; every other policy key is a judgment (mapped or ignored, D17). */
const ENVELOPE = new Set([
  "schemaVersion",
  "action",
  "taskId",
  "expectedRevision",
  "expectedWorkspaceRevision",
  "judgment",
]);

/**
 * Families whose tools ignore stray input instead of refusing it: `finding`
 * and `worker` calls fill in every advertised field, whatever the action.
 * What is ignored rides on the request (it survives a spread, never JSON) and
 * the engine puts it on the result, so nothing is dropped silently. The CLI
 * stays strict: its human output does not print notes.
 */
const LENIENT: ReadonlySet<OperationFamily> = new Set(["finding", "worker"]);
const INPUT_NOTES = Symbol("workit.inputNotes");
type InputNotes = {
  texts: string[];
  /** Some ignored field belongs to another action. */
  misplaced: boolean;
  /** `taskId` was sent empty. */
  blankTaskId: boolean;
};

/** What normalization ignored on `request`, or null. */
export const inputNotes = (request: unknown): InputNotes | null =>
  isObject(request) ? ((request as { [INPUT_NOTES]?: InputNotes })[INPUT_NOTES] ?? null) : null;

/** A successful `result` naming what was ignored on its `request`. */
export const withInputNotes = <T>(request: unknown, result: Result<T>): Result<T> => {
  const notes = inputNotes(request);
  return notes && result.ok ? { ...result, notes: notes.texts } : result;
};

const isBlank = (value: unknown): boolean => {
  const plain = decoded(value);
  return (
    plain === null ||
    plain === undefined ||
    (typeof plain === "string" && !plain.trim()) ||
    (Array.isArray(plain) && plain.every(isBlank))
  );
};

/**
 * An optional field of the action that counts as left out; `[]` is most lists'
 * own default. An empty scope list is a value, not an omission: left out, it
 * would mean the whole checkout, so the contract judges it as sent.
 */
const isOmitted = (key: string, value: unknown): boolean => {
  if (key === "paths" || key === "exclusions") return value === null || value === undefined;
  const plain = decoded(value);
  if (key === "candidateId" && plain === null) return false;
  if (Array.isArray(plain) && !plain.length) return false;
  return isBlank(plain);
};

const CANDIDATE_FORM = "<64 lowercase hex characters>";
/**
 * What a mistyped candidate id should read: itself trimmed and lowercase, or
 * the form when a character is wrong, missing or extra. Null for text that is
 * no attempt at one: a git SHA (at most 40 hex) or a label.
 */
const candidateFix = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const text = value.trim().toLowerCase();
  if (/^[0-9a-f]{64}$/u.test(text)) return text;
  const oneOff =
    text.length >= 63 && text.length <= 65 && /^[0-9a-f]*[^0-9a-f]?[0-9a-f]*$/u.test(text);
  return oneOff || /[0-9a-f]{41}/u.test(text) ? CANDIDATE_FORM : null;
};

/** Why `value` cannot be a candidate id, or null. A real or mistyped one is left to the contract. */
const notCandidate = (value: unknown): string | null => {
  if (typeof value !== "string" && typeof value !== "number") return null;
  if (candidateFix(value)) return null;
  const text = String(value).trim();
  const what = /^[0-9a-f]{7,40}$/iu.test(text) ? "a git commit" : "not a candidate id";
  return `ignored candidateId ${JSON.stringify(text.slice(0, 64))}: it is ${what}, and only a captured Workit candidate's SHA-256 id can be pinned; name the commit in the text if it matters`;
};

/** Take stray fields off `request`, noting each one on it. */
function ignoreStray(family: OperationFamily, request: Json): void {
  const action = String(request.action);
  const own = actionKeys(family, action);
  if (!own) return;
  const empty: string[] = [];
  const foreign = new Map<string, string[]>();
  const texts: string[] = [];
  const blankTaskId = "taskId" in request && isBlank(request.taskId);
  for (const key of Object.keys(request)) {
    if (NOT_FLAT.has(key)) continue;
    const accepted = own.accepted.has(key);
    if (
      accepted ? !own.required.includes(key) && isOmitted(key, request[key]) : isBlank(request[key])
    )
      empty.push(key);
    else if (!accepted) {
      const home = OPERATION_ACTIONS[family].find((other) =>
        actionKeys(family, other)!.accepted.has(key),
      );
      if (!home) continue;
      foreign.set(home, [...(foreign.get(home) ?? []), key]);
    } else continue;
    delete request[key];
  }
  // The pin sits on the request, or in a canonical assignment.
  const nested = isObject(request.assignment) ? { ...request.assignment } : null;
  if (nested) request.assignment = nested;
  for (const holder of [request, nested]) {
    const reason = holder && "candidateId" in holder ? notCandidate(holder.candidateId) : null;
    if (!holder || !reason) continue;
    texts.push(reason);
    delete holder.candidateId;
  }
  for (const [home, keys] of foreign)
    texts.push(
      `ignored ${keys.join(", ")}: ${keys.length === 1 ? "it belongs" : "they belong"} to action: ${home}, not ${action}`,
    );
  if (empty.length) texts.push(`ignored empty ${empty.join(", ")}`);
  if (texts.length)
    Object.assign(request, {
      [INPUT_NOTES]: { texts, misplaced: foreign.size > 0, blankTaskId } satisfies InputNotes,
    });
}

/**
 * Build the canonical request from a flat (or already canonical) one: add a
 * missing `schemaVersion`, decode stringified values, nest flat fields, and
 * default the empty lists the contract requires. Idempotent on canonical
 * input; anything it cannot map is left for the contract to reject.
 */
export function normalizeOperationInput(
  family: OperationFamily,
  input: unknown,
  host: Host,
): unknown {
  if (!isObject(input)) return input;
  const request: Json = { ...input };
  if (!("schemaVersion" in request)) request.schemaVersion = 1;
  else request.schemaVersion = decoded(request.schemaVersion);
  for (const key of ["limit", "exitCode"] as const)
    if (key in request) request[key] = decoded(request[key]);
  if (LENIENT.has(family) && host !== "workit_cli") ignoreStray(family, request);
  const action = request.action;
  const flat = request;
  switch (family) {
    case "task": {
      if (action === "start" || action === "revise") {
        const intent = isObject(decoded(request.intent)) ? (decoded(request.intent) as Json) : {};
        const objective = flat.objective ?? intent.objective;
        const scope = scopeOf(flat, objective);
        const fields = take(flat, ["objective"]);
        const authorityRefs = "refs" in flat ? refList(flat.refs) : undefined;
        delete flat.refs;
        nest(
          request,
          "intent",
          {
            ...fields,
            ...(scope ? { scope } : {}),
            ...(authorityRefs ? { authorityRefs } : {}),
          },
          { scope: defaultScope(objective), authorityRefs: [] },
        );
      } else if (action === "progress") {
        const fields = take(flat, ["summary", "nextAction"]);
        const blockers = "blockers" in flat ? strings(flat.blockers) : undefined;
        delete flat.blockers;
        nest(
          request,
          "progress",
          {
            ...fields,
            ...(Array.isArray(blockers)
              ? {
                  blockers: blockers.map((item) =>
                    typeof item === "string"
                      ? { reason: item, dependentAction: "", refs: [] }
                      : item,
                  ),
                }
              : {}),
          },
          { nextAction: null, blockers: [] },
        );
      } else if (action === "close" && "decisionIds" in flat)
        flat.decisionIds = strings(flat.decisionIds);
      break;
    }
    case "policy": {
      if (action === "assess" || action === "preview") {
        const judgment: Json = isObject(decoded(request.judgment))
          ? { ...(decoded(request.judgment) as Json) }
          : {};
        for (const key of Object.keys(flat))
          if (!ENVELOPE.has(key)) {
            if (!(key in judgment)) judgment[key] = decoded(flat[key]);
            delete flat[key];
          }
        request.judgment = judgment;
      }
      break;
    }
    case "evidence": {
      if (action === "record") {
        const review = "reviewSession" in flat ? decoded(flat.reviewSession) : undefined;
        delete flat.reviewSession;
        const fields = take(flat, [
          "kind",
          "claim",
          "result",
          "summary",
          "exitCode",
          "candidateId",
          "beforeCandidateId",
          "reviewContext",
        ]);
        if ("refs" in flat) fields.refs = refList(flat.refs);
        if ("requirementIds" in flat) fields.requirementIds = strings(flat.requirementIds);
        delete flat.refs;
        delete flat.requirementIds;
        if (typeof review === "string" && review)
          fields.reviewContext = { kind: "host", host, handle: review };
        nest(request, "evidence", fields, {
          summary: "",
          refs: [],
          requirementIds: [],
          exitCode: null,
          reviewContext: null,
        });
      }
      break;
    }
    case "finding": {
      if (action === "record") {
        const scope = scopeOf(flat, flat.claim);
        if (scope) request.scope = scope;
        else if (!("scope" in request)) request.scope = defaultScope(request.claim);
        request.refs = "refs" in flat ? refList(flat.refs) : [];
      }
      break;
    }
    case "decision": {
      if (action === "record") {
        const binding = isObject(decoded(request.binding))
          ? (decoded(request.binding) as Json)
          : {};
        const presented = flat.presented ?? binding.presented;
        const scope = scopeOf(flat, presented);
        const fields = take(flat, ["presented"]);
        const choice = flat.choice;
        delete flat.choice;
        const contentRefs = "refs" in flat ? refList(flat.refs) : undefined;
        delete flat.refs;
        nest(
          request,
          "binding",
          {
            ...fields,
            ...(scope ? { scope } : {}),
            ...(contentRefs ? { contentRefs } : {}),
            ...(typeof choice === "string"
              ? { statedChoice: { ref: "choice", text: choice } }
              : {}),
          },
          { scope: defaultScope(presented), contentRefs: [] },
        );
      }
      break;
    }
    case "worker": {
      if (action === "assign") {
        const objective = flat.objective;
        const scope = scopeOf(flat, objective);
        const fields = take(flat, ["role", "objective", "candidateId", "stoppingCondition"]);
        for (const key of ["decisionIds", "requirementIds"])
          if (key in flat) {
            fields[key] = strings(flat[key]);
            delete flat[key];
          }
        nest(
          request,
          "assignment",
          { ...fields, ...(scope ? { scope } : {}) },
          { scope: defaultScope(objective), decisionIds: [], requirementIds: [] },
        );
      } else if (action === "report") {
        const fields = take(flat, ["outcome", "summary"]);
        for (const key of ["evidenceIds", "findingIds"])
          if (key in flat) {
            fields[key] = strings(flat[key]);
            delete flat[key];
          }
        nest(request, "report", fields, { evidenceIds: [], findingIds: [] });
      }
      break;
    }
    case "state": {
      if ("bundle" in request) request.bundle = decoded(request.bundle);
      break;
    }
  }
  // Lists the contract requires but agents routinely omit.
  const defaults: Record<string, Partial<Record<string, string[]>>> = {
    finding: { resolve: ["evidenceIds", "decisionIds"] },
    decision: { record: ["requirementIds"] },
  };
  for (const key of defaults[family]?.[String(action)] ?? [])
    if (!(key in request)) request[key] = [];
  for (const key of LISTS)
    if (key in request && typeof request[key] === "string") request[key] = strings(request[key]);
  return request;
}

// ---------------------------------------------------------------------------
// per-action keys, derived from the contract

type ZodLike = {
  _zod: { def: { type: string; shape?: Record<string, ZodLike>; innerType?: ZodLike } };
};
const defOf = (node: ZodLike) => node._zod.def;
const unwrap = (node: ZodLike): ZodLike => {
  let inner = node;
  while (["optional", "nullable"].includes(defOf(inner).type) && defOf(inner).innerType)
    inner = defOf(inner).innerType!;
  return inner;
};
/** Contract keys the flat form renames. */
const FLAT_NAME: Record<string, string> = {
  authorityRefs: "refs",
  contentRefs: "refs",
  statedChoice: "choice",
  reviewContext: "reviewSession",
};
const NOT_FLAT = new Set(["schemaVersion", "action", "workspaceId"]);

export type ActionKeys = { accepted: Set<string>; required: string[] };

/**
 * What one action of a family takes, read from the advertised contract:
 * every top-level key, the keys of its nested objects (flat form, renamed per
 * FLAT_NAME), and the required scalars. Lists, scopes and nullables are
 * defaulted by normalization, so they are accepted but never required.
 */
export function actionKeys(family: OperationFamily, action: string): ActionKeys | null {
  const options = (
    advertisedOperationSchemas[family] as unknown as { _zod: { def: { options: ZodLike[] } } }
  )._zod.def.options;
  const option = options.find((item) => {
    const literal = defOf(item).shape?.action as unknown as { _zod: { def: { values: string[] } } };
    return literal._zod.def.values.includes(action);
  });
  if (!option) return null;
  const out: ActionKeys = { accepted: new Set(), required: [] };
  const walk = (shape: Record<string, ZodLike>, nested: boolean): void => {
    for (const [key, node] of Object.entries(shape)) {
      if (NOT_FLAT.has(key) || (nested && key === "taskId")) continue;
      const inner = unwrap(node);
      const type = defOf(inner).type;
      const needed = !["optional", "nullable"].includes(defOf(node).type);
      if (key === "scope")
        for (const name of ["scope", "paths", "exclusions"]) out.accepted.add(name);
      else if (type === "object" && key !== "bundle" && !(key in FLAT_NAME)) {
        out.accepted.add(key);
        walk(defOf(inner).shape!, true);
      } else {
        const name = FLAT_NAME[key] ?? key;
        out.accepted.add(name);
        if (needed && type !== "array" && type !== "record" && !out.required.includes(name))
          out.required.push(name);
      }
    }
  };
  walk(defOf(option).shape!, false);
  return out;
}

/** Example fields that beat the enum's first value: the call agents actually make. */
const EXAMPLE_FIELDS: Partial<Record<string, Record<string, unknown>>> = {
  "finding.resolve": { disposition: "fixed", evidenceIds: ["<evidenceId>"] },
};

/** A minimal valid flat payload for one action: required scalars with placeholders. */
export function exampleOperation(family: OperationFamily, action: string): Record<string, unknown> {
  const keys = flatActionKeys(family, action);
  const fields = fieldsOf(family);
  const example: Record<string, unknown> = { action };
  for (const name of keys?.required ?? [])
    example[name] = fields[name]?.type === "object" ? {} : (fields[name]?.enum?.[0] ?? `<${name}>`);
  if (family === "policy" && !keys?.required.length && action !== "explain")
    example.riskTier = "normal";
  return { ...example, ...EXAMPLE_FIELDS[`${family}.${action}`] };
}

const oneOf = (values: readonly string[]): string => values.join(" | ");

/** Every invalid_input the hosts return: the exact fix for this family and action. */
function invalidOperation(
  family: OperationFamily,
  input: unknown,
  error: ZodErrorLike,
): Result<never> {
  const request = isObject(input) ? input : {};
  const action = typeof request.action === "string" ? request.action : "";
  const actions = OPERATION_ACTIONS[family];
  if (!actions.includes(action)) {
    // The family's read (list, else the first action) is the safe corrected call.
    const common = actions.find((name) => READ_ONLY_ACTIONS.has(name)) ?? actions[0];
    const example = JSON.stringify(exampleOperation(family, common));
    return failure(
      "invalid_input",
      `${family}: action must be one of ${oneOf(actions)}. Example: ${example}`,
      { fields: [{ path: "action", reason: `got ${JSON.stringify(request.action ?? null)}` }] },
    );
  }
  const own = flatActionKeys(family, action)!;
  const fields: { path: string; reason: string }[] = [];
  const sentence: string[] = [];
  const foreign: string[] = [];
  // What was ignored may be the slip itself: a resolve sent as a record.
  const notes = inputNotes(request);
  let misplaced = notes?.misplaced ?? false;
  /** Example values for the fields refused here that no required field shows. */
  const corrected: Record<string, unknown> = {};
  const takes = `it takes ${own.accepted.join(", ")}`;
  for (const issue of error.issues) {
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) {
        const home = actions.find(
          (other) => other !== action && flatActionKeys(family, other)!.accepted.includes(key),
        );
        if (home) misplaced = true;
        const reason = home
          ? `${key} belongs to action: ${home}, not ${action}; drop it`
          : `${key} is not a field of ${family} ${action}; ${takes}`;
        fields.push({ path: key, reason });
        if (home) sentence.push(reason);
        else foreign.push(key);
      }
      continue;
    }
    // An item of a list is named by its list.
    const last = String(issue.path.findLast((part) => typeof part === "string") ?? "");
    const name = Object.entries(FLAT_NAME).find(([contract]) => contract === last)?.[1] ?? last;
    const missing = issue.code === "invalid_type" && /received undefined/.test(issue.message);
    // A nested container (binding, intent, ...) is absent because its flat fields are.
    const absent = own.required.filter((key) => !(key in request));
    const needs = missing && issue.path.length === 1 && absent.length ? absent.join(", ") : name;
    let reason = missing ? `${family} ${action} requires ${needs}` : `${name}: ${issue.message}`;
    const sent = issue.path.reduce<unknown>(
      (value, part) => (isObject(value) ? value[String(part)] : undefined),
      request,
    );
    const fix = name === "candidateId" ? candidateFix(sent) : null;
    if (fix) {
      reason = `candidateId ${JSON.stringify(String(sent).slice(0, 80))} (${String(sent).length} characters) is not a candidate id, which is exactly 64 lowercase hex characters: copy it whole, or leave candidateId out`;
      corrected.candidateId = fix;
    }
    if (name === "paths" || name === "exclusions") corrected[name] = ["<path>"];
    fields.push({ path: issue.path.join("."), reason });
    sentence.push(reason);
  }
  if (notes) sentence.push(...notes.texts);
  // One sentence for every unknown key, so the accepted list prints once.
  if (foreign.length)
    sentence.push(
      `${foreign.join(", ")} ${foreign.length === 1 ? "is not a field" : "are not fields"} of ${family} ${action}; ${takes}`,
    );
  // A key of another action: name what the sent action takes, so the retry keeps its action.
  else if (misplaced) sentence.push(`${family} ${action} takes ${own.accepted.join(", ")}`);
  const example = JSON.stringify({ ...exampleOperation(family, action), ...corrected });
  return failure("invalid_input", `${[...new Set(sentence)].join("; ")}. Example: ${example}`, {
    fields,
  });
}
type ZodErrorLike = {
  issues: { code: string; keys: string[]; path: PropertyKey[]; message: string }[];
};

/**
 * Host-side validation before the engine runs: normalize, then parse against
 * the advertised contract (taskId optional: the engine resolves the branch's
 * implicit task). Returns the normalized request for the engine.
 */
export function parseAdvertisedOperation(
  family: OperationFamily,
  input: unknown,
  host: Host,
): Result<unknown> {
  const request = normalizeOperationInput(family, input, host);
  if (isObject(request) && request.schemaVersion !== SCHEMA_VERSION)
    return failure("unsupported_version", "unsupported schema version", { operation: family });
  const parsed = advertisedOperationSchemas[family].safeParse(request);
  if (parsed.success) return success(null, null, request);
  return invalidOperation(family, request, parsed.error as unknown as ZodErrorLike);
}

/**
 * The engine's invalid_input for a normalized request the strict contract
 * refused: the per-key fix and example payload the tool hosts return, so the
 * CLI names them too (retro 2026-11-10 B5). Null when only the strict
 * contract refuses it.
 */
export function explainInvalidOperation(
  family: OperationFamily,
  request: unknown,
): Result<never> | null {
  const parsed = advertisedOperationSchemas[family].safeParse(request);
  return parsed.success
    ? null
    : invalidOperation(family, request, parsed.error as unknown as ZodErrorLike);
}
