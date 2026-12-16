// #1199: every invalid_input the OpenCode tools return carries an example for
// the action that was sent, built from that action's schema, and a key of
// another action names what the sent action takes.
import { expect, test } from "bun:test";
import {
  OPERATION_FAMILIES,
  flatOperationJsonSchema,
  parseAdvertisedOperation,
} from "@/packages/workit-core/src/core";
import {
  actionOperationJsonSchema,
  exampleOperation,
  flatActionKeys,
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

test("Given workit_worker report with candidateId, When validated, Then the error names report's own fields and its example is a report", () => {
  const parsed = parseAdvertisedOperation(
    "worker",
    { action: "report", workerId: ID, outcome: "completed", summary: "s", candidateId: "1e8272b1" },
    "opencode",
  );
  if (parsed.ok) throw new Error("candidateId accepted on a report");
  expect(parsed.error).toContain("candidateId belongs to action: assign, not report; drop it");
  const takes = /worker report takes ([^.;]+)/.exec(parsed.error)?.[1]?.split(", ") ?? [];
  expect(takes).toEqual(flatActionKeys("worker", "report")!.accepted);
  expect(takes).toEqual(
    Object.keys(
      (actionOperationJsonSchema("worker", "report") as { properties: object }).properties,
    ).filter((key) => key !== "action"),
  );
  expect(takes).not.toContain("candidateId");
  expect(takes).not.toContain("report");
  expect(exampleOf(parsed.error)).toMatchObject({ action: "report" });
  expect(exampleOf(parsed.error)).not.toHaveProperty("role");
});

test("Given {action: report, candidateId: x}, When normalized, Then the error names report's keys and the example is a report call", () => {
  const parsed = parseAdvertisedOperation(
    "worker",
    { action: "report", candidateId: "x" },
    "opencode",
  );
  if (parsed.ok) throw new Error("a bare report was accepted");
  expect(parsed.error).toContain("worker report requires workerId, outcome, summary");
  expect(parsed.error).toContain("candidateId belongs to action: assign, not report; drop it");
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
  for (const family of OPERATION_FAMILIES)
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
