// #1199: every invalid_input the OpenCode tools return carries an example for
// the action that was sent, built from that action's schema, and a key of
// another action names what the sent action takes. A finding or worker tool call
// ignores stray fields instead, and says which.
import { expect, test } from "bun:test";
import {
  OPERATION_FAMILIES,
  TOOL_FAMILIES,
  flatOperationJsonSchema,
  parseAdvertisedOperation,
  success,
} from "@/packages/workit-core/src/core";
import {
  actionOperationJsonSchema,
  exampleOperation,
  flatActionKeys,
  withInputNotes,
} from "@/packages/workit-core/src/core/operation-input";
import { OPERATION_ACTIONS } from "@/packages/workit-core/src/core/operations";

const ID = "01234567-89ab-4cde-8f01-23456789abcd";

const exampleOf = (error: string): Record<string, unknown> => {
  const match = /Example: (\{.*\})$/.exec(error)?.[1];
  if (!match) throw new Error(`no example in: ${error}`);
  return JSON.parse(match) as Record<string, unknown>;
};

/** The example with its id placeholders filled, as an agent fills them. */
const filled = (example: Record<string, unknown>): Record<string, unknown> => {
  const out = { ...example };
  for (const key of ["findingId", "workerId", "decisionId"]) if (key in out) out[key] = ID;
  if ("evidenceIds" in out) out.evidenceIds = [ID];
  return out;
};

test("Given each OpenCode tool action, When an invalid payload is sent, Then the error's example is that action and validates against its schema", () => {
  for (const family of OPERATION_FAMILIES)
    for (const action of OPERATION_ACTIONS[family]) {
      const label = `${family} ${action}`;
      // Policy maps unknown keys to judgments, so a wrong-typed revision is the invalid part.
      const parsed = parseAdvertisedOperation(
        family,
        { action, notAField: "x", expectedRevision: 5 },
        "opencode",
      );
      if (parsed.ok) throw new Error(`${label}: an unknown key was accepted`);
      const example = exampleOf(parsed.error);
      expect(example.action, label).toBe(action);
      if (family === "state" && action === "import") continue; // needs a real bundle
      const again = parseAdvertisedOperation(family, filled(example), "opencode");
      expect(again.ok, `${label}: ${JSON.stringify(again)}`).toBe(true);
    }
});

test("Given workit_worker report with assign's candidateId, When validated, Then the report is accepted and the note names the field and its action", () => {
  const parsed = parseAdvertisedOperation(
    "worker",
    { action: "report", workerId: ID, outcome: "completed", summary: "s", candidateId: "1e8272b1" },
    "opencode",
  );
  if (!parsed.ok) throw new Error(parsed.error);
  expect(parsed.data).toMatchObject({ report: { outcome: "completed", summary: "s" } });
  expect(parsed.data).not.toHaveProperty("candidateId");
  expect(withInputNotes(parsed.data, success(null, null, "x"))).toMatchObject({
    notes: ["ignored candidateId: it belongs to action: assign, not report"],
  });
});

test("Given {action: report, candidateId: x}, When normalized, Then it is still refused, naming the missing keys, what was ignored and a report example", () => {
  const parsed = parseAdvertisedOperation(
    "worker",
    { action: "report", candidateId: "x" },
    "opencode",
  );
  if (parsed.ok) throw new Error("a bare report was accepted");
  expect(parsed.error).toContain("worker report requires workerId, outcome, summary");
  expect(parsed.error).toContain("ignored candidateId: it belongs to action: assign, not report");
  expect(parsed.error).toContain(
    `worker report takes ${flatActionKeys("worker", "report")!.accepted.join(", ")}.`,
  );
  expect(exampleOf(parsed.error)).toEqual({
    action: "report",
    workerId: "<workerId>",
    outcome: "completed",
    summary: "<summary>",
  });
});

test("Given a resolve's fields sent as a record, When validated, Then it is refused and the error says they belong to resolve", () => {
  const parsed = parseAdvertisedOperation(
    "finding",
    { action: "record", findingId: ID, disposition: "fixed", reason: "done" },
    "opencode",
  );
  if (parsed.ok) throw new Error("a record without a claim was accepted");
  expect(parsed.error).toContain("finding record requires claim, consequence");
  expect(parsed.error).toContain(
    "ignored findingId, disposition, reason: they belong to action: resolve, not record",
  );
});

test("Given a key no action takes, or a stray field on a family outside finding and worker or on the CLI, When validated, Then it is refused as before", () => {
  const record = { action: "record", claim: "c", consequence: "q" };
  const refused = [
    parseAdvertisedOperation("finding", { ...record, severity: "high" }, "opencode"),
    parseAdvertisedOperation("finding", { ...record, disposition: "open" }, "workit_cli"),
    parseAdvertisedOperation(
      "decision",
      { action: "revoke", decisionId: ID, reason: "r", purpose: "design" },
      "opencode",
    ),
  ];
  for (const [index, name] of ["severity", "disposition", "purpose"].entries()) {
    const result = refused[index];
    if (result.ok) throw new Error(`${name} was accepted`);
    expect(result.error).toContain(name);
  }
});

test("Given a 64-hex candidateId, When validated, Then it is kept: only what cannot be a candidate id is ignored", () => {
  const candidateId = "a".repeat(64);
  const parsed = parseAdvertisedOperation(
    "finding",
    { action: "record", claim: "c", consequence: "q", candidateId },
    "opencode",
  );
  if (!parsed.ok) throw new Error(parsed.error);
  expect(parsed.data).toMatchObject({ candidateId });
  expect(withInputNotes(parsed.data, success(null, null, "x"))).not.toHaveProperty("notes");
});

const DIGEST = "0123456789abcdef".repeat(4);
const CALLS = [
  ["finding", { action: "record", claim: "c", consequence: "q" }],
  ["worker", { action: "assign", role: "implementer", objective: "o", stoppingCondition: "s" }],
] as const;

test("Given a candidateId one character off a real one, When a finding or an assign carries it, Then it is refused with the form it needs, never dropped", () => {
  for (const [family, call] of CALLS)
    for (const candidateId of [
      DIGEST.slice(1),
      `${DIGEST}0`,
      `${DIGEST.slice(1)}g`,
      `${DIGEST.slice(0, 30)}-${DIGEST.slice(31)}`,
      `sha256:${DIGEST}`,
    ]) {
      const parsed = parseAdvertisedOperation(family, { ...call, candidateId }, "opencode");
      const label = `${family} ${candidateId}`;
      if (parsed.ok) throw new Error(`${label} was accepted`);
      expect(parsed.error, label).toContain("exactly 64 lowercase hex characters");
      expect(parsed.error, label).toContain("leave candidateId out");
      expect(exampleOf(parsed.error), label).toHaveProperty("candidateId");
    }
  const upper = parseAdvertisedOperation(
    "finding",
    { ...CALLS[0][1], candidateId: DIGEST.toUpperCase() },
    "opencode",
  );
  if (upper.ok) throw new Error("an uppercase digest was accepted");
  expect(exampleOf(upper.error)).toMatchObject({ candidateId: DIGEST });
});

test("Given a git SHA or a label as candidateId, When a finding or an assign carries it, Then it is still ignored with a note", () => {
  const sha = DIGEST.slice(0, 40);
  for (const [family, call] of CALLS)
    for (const candidateId of [
      sha.slice(0, 7),
      sha,
      "e2e-0535e17",
      `e2e-${sha}`,
      "the last build",
    ]) {
      const parsed = parseAdvertisedOperation(family, { ...call, candidateId }, "opencode");
      if (!parsed.ok) throw new Error(parsed.error);
      expect(withInputNotes(parsed.data, success(null, null, "x"))).toMatchObject({
        notes: [expect.stringContaining(candidateId)],
      });
    }
});

test('Given an empty paths or exclusions list, When a finding or an assign carries it, Then [] and "" stay no path, a blank entry is refused by name, and neither becomes the whole checkout', () => {
  const scopeOf = (data: unknown) => {
    const { scope, assignment } = data as { scope?: object; assignment?: { scope: object } };
    return assignment?.scope ?? scope;
  };
  for (const [family, call] of CALLS) {
    for (const paths of [[], "", "[]"]) {
      const parsed = parseAdvertisedOperation(family, { ...call, paths }, "opencode");
      if (!parsed.ok) throw new Error(parsed.error);
      expect(scopeOf(parsed.data), `${family} ${JSON.stringify(paths)}`).toMatchObject({
        paths: [],
      });
    }
    for (const field of ["paths", "exclusions"]) {
      const parsed = parseAdvertisedOperation(family, { ...call, [field]: [""] }, "opencode");
      if (parsed.ok) throw new Error(`${family} ${field} [""] was accepted`);
      expect(parsed.error).toContain(`${field}: `);
      expect(exampleOf(parsed.error)).toMatchObject({ [field]: ["<path>"] });
    }
    // Left out, or null, is the default scope, as before.
    for (const sent of [{}, { paths: null }]) {
      const parsed = parseAdvertisedOperation(family, { ...call, ...sent }, "opencode");
      if (!parsed.ok) throw new Error(parsed.error);
      expect(scopeOf(parsed.data)).toMatchObject({ paths: ["."] });
    }
  }
});

type Schema = {
  properties: Record<string, { type: string; enum?: string[]; items?: { type: string } }>;
  required: string[];
  additionalProperties?: boolean;
};

/** The JSON Schema subset the advertised schemas use, so no validator dependency. */
const violations = (schema: Schema, value: Record<string, unknown>): string[] => {
  const out: string[] = [];
  for (const key of schema.required) if (!(key in value)) out.push(`missing ${key}`);
  for (const [key, item] of Object.entries(value)) {
    const field = schema.properties[key];
    if (!field) {
      if (schema.additionalProperties === false) out.push(`extra ${key}`);
      continue;
    }
    const kind = Array.isArray(item)
      ? "array"
      : Number.isInteger(item)
        ? "integer"
        : item === null
          ? "null"
          : typeof item;
    if (kind !== field.type) out.push(`${key}: ${kind} is not ${field.type}`);
    if (field.enum && !field.enum.includes(item as string)) out.push(`${key}: not in enum`);
    if (field.items && Array.isArray(item))
      for (const entry of item)
        if (typeof entry !== field.items.type) out.push(`${key}[]: not ${field.items.type}`);
  }
  return out;
};

test("Given each action of each workit_* tool, When its example is generated, Then it validates against that action's advertised schema", () => {
  for (const family of TOOL_FAMILIES)
    for (const action of OPERATION_ACTIONS[family]) {
      const schema = actionOperationJsonSchema(family, action) as Schema;
      const example = exampleOperation(family, action);
      expect(violations(schema, example), `${family} ${action}`).toEqual([]);
      expect(schema.required, `${family} ${action}`).toEqual([
        "action",
        ...flatActionKeys(family, action)!.required,
      ]);
      // Another action's own key is not this action's.
      for (const other of OPERATION_ACTIONS[family]) {
        if (other === action) continue;
        for (const key of flatActionKeys(family, other)!.accepted)
          if (!flatActionKeys(family, action)!.accepted.includes(key))
            expect(
              violations(schema, { ...example, [key]: "x" }),
              `${family} ${action} ${key}`,
            ).not.toEqual([]);
      }
    }
});

test("Given the family schema, When advertised, Then its action description lists each action's own fields", () => {
  const action = (
    flatOperationJsonSchema("worker") as { properties: { action: { description: string } } }
  ).properties.action.description;
  expect(action).toContain("report: workerId*, outcome*, summary*, evidenceIds, findingIds");
  expect(action).toContain("cancel: workerId*, reason*");
  expect(action).toMatch(/assign: [^;]*candidateId/);
  expect(action).not.toMatch(/report: [^;]*candidateId/);
});
