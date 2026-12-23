// S17: advertised tool schemas are flat (depth 1) on every host, so no
// provider needs a depth projection; flat inputs nest into the contract.
import { expect, test } from "bun:test";
import {
  flatOperationJsonSchema,
  parseAdvertisedOperation,
  normalizeOperationInput,
  OPERATION_FAMILIES,
  operationSchemas,
} from "@/packages/workit-core/src/core";
import {
  actionKeys,
  exampleOperation,
  flatActionKeys,
  inputNotes,
} from "@/packages/workit-core/src/core/operation-input";
import { OPERATION_ACTIONS } from "@/packages/workit-core/src/core/operations";

const propertyDepth = (node: unknown): number => {
  if (!node || typeof node !== "object") return 0;
  const record = node as { properties?: Record<string, unknown>; items?: unknown };
  const children = [
    ...Object.values(record.properties ?? {}),
    ...(record.items ? [record.items] : []),
  ];
  const nested = Math.max(0, ...children.map(propertyDepth));
  return record.properties ? 1 + nested : nested;
};

test("given MCP tool schemas, then max depth is 1 with no projection or union", () => {
  for (const family of OPERATION_FAMILIES) {
    const schema = flatOperationJsonSchema(family)!;
    expect(propertyDepth(schema), family).toBe(1);
    expect(JSON.stringify(schema)).not.toMatch(/"(oneOf|anyOf|allOf)"/);
    expect(schema.required).toEqual(["action"]);
  }
});

test("read-only projections keep only read actions and drop families without one", () => {
  const actions = (family: (typeof OPERATION_FAMILIES)[number]) =>
    (
      flatOperationJsonSchema(family, { readOnly: true }) as {
        properties: { action: { enum: string[] } };
      } | null
    )?.properties.action.enum ?? null;
  expect(actions("task")).toEqual(["list", "inspect"]);
  expect(actions("finding")).toBeNull();
});

const id = "00000000-0000-4000-8000-000000000001";
test("flat inputs nest into the canonical contract on every family", () => {
  const cases: [(typeof OPERATION_FAMILIES)[number], Record<string, unknown>][] = [
    ["task", { action: "start", objective: "ship it", paths: ["src"] }],
    ["task", { action: "progress", taskId: id, summary: "half", blockers: ["waiting on CI"] }],
    ["task", { action: "close", taskId: id, outcome: "stopped", summary: "done" }],
    ["finding", { action: "record", taskId: id, claim: "c", consequence: "x", refs: ["a.ts"] }],
    [
      "finding",
      { action: "resolve", taskId: id, findingId: id, disposition: "fixed", reason: "r" },
    ],
    [
      "decision",
      {
        action: "record",
        taskId: id,
        purpose: "design",
        response: "stated",
        choice: "A",
        presented: "A or B?",
      },
    ],
    [
      "worker",
      { action: "assign", taskId: id, role: "reviewer", objective: "o", stoppingCondition: "s" },
    ],
    ["worker", { action: "report", taskId: id, workerId: id, outcome: "completed", summary: "s" }],
  ];
  for (const [family, input] of cases) {
    const request = normalizeOperationInput(family, input, "workit_cli") as Record<string, unknown>;
    // Decision binding ids are filled by the engine from the recording task.
    if (family === "decision")
      Object.assign(request.binding as object, { taskId: id, workspaceId: id });
    const parsed = operationSchemas[family].safeParse(request);
    expect(parsed.success, `${family}.${String(input.action)}: ${parsed.error?.message}`).toBe(
      true,
    );
  }
});

test("canonical nested payloads pass through normalization unchanged in meaning", () => {
  const canonical = {
    schemaVersion: 1,
    action: "start",
    intent: {
      objective: "o",
      scope: { description: "d", paths: ["."], exclusions: [] },
      authorityRefs: [],
    },
  };
  expect(normalizeOperationInput("task", canonical, "workit_cli")).toEqual(canonical);
});

test("given an advertised key, then at least one action of its family accepts it", () => {
  for (const family of OPERATION_FAMILIES) {
    const properties = Object.keys(
      (flatOperationJsonSchema(family)!.properties ?? {}) as Record<string, unknown>,
    ).filter((key) => key !== "action");
    const accepted = new Set(
      OPERATION_ACTIONS[family].flatMap((action) => [...actionKeys(family, action)!.accepted]),
    );
    for (const key of properties) expect(accepted.has(key), `${family}.${key}`).toBe(true);
  }
});

test("given flat-field calls that parsed before per-action schemas, then they still parse", () => {
  const calls: [(typeof OPERATION_FAMILIES)[number], Record<string, unknown>][] = [
    [
      "worker",
      {
        action: "report",
        taskId: id,
        workerId: id,
        outcome: "completed",
        summary: "s",
        evidenceIds: id,
        findingIds: JSON.stringify([id]),
      },
    ],
    [
      "worker",
      {
        action: "assign",
        role: "implementer",
        objective: "o",
        stoppingCondition: "s",
        paths: "src",
        candidateId: "a".repeat(64),
      },
    ],
    ["worker", { action: "cancel", workerId: id, reason: "r" }],
    [
      "worker",
      {
        action: "report",
        workerId: id,
        report: { outcome: "failed", summary: "s", evidenceIds: [], findingIds: [] },
      },
    ],
    ["task", { action: "list", status: "open", limit: "5" }],
  ];
  for (const [family, input] of calls) {
    const parsed = parseAdvertisedOperation(family, input, "opencode");
    expect(parsed.ok, `${family} ${JSON.stringify(input)}: ${JSON.stringify(parsed)}`).toBe(true);
  }
});

test("given the ids 3.x records linked to, when sent empty they ask for nothing; when they hold something, a tool host ignores them by name and the CLI refuses", () => {
  const report = { action: "report", workerId: id, outcome: "completed", summary: "s" };
  for (const host of ["opencode", "workit_cli"] as const) {
    const nested = {
      action: "report",
      workerId: id,
      report: { outcome: "completed", summary: "s", evidenceIds: [], findingIds: [] },
    };
    for (const input of [{ ...report, evidenceIds: [], candidateId: null }, nested])
      expect(parseAdvertisedOperation("worker", input, host).ok, host).toBe(true);
  }
  const held = { ...report, evidenceIds: [id], candidateId: "0535e17" };
  const ignored = parseAdvertisedOperation("worker", held, "opencode");
  if (!ignored.ok) throw new Error(ignored.error);
  expect(inputNotes(ignored.data)?.texts).toEqual([
    "ignored candidateId, evidenceIds: gone since 4.0",
  ]);
  expect(parseAdvertisedOperation("worker", held, "workit_cli").ok).toBe(false);
});

test("given a family schema, then its properties are exactly its actions' flat keys", () => {
  for (const family of OPERATION_FAMILIES) {
    const properties = Object.keys(
      (flatOperationJsonSchema(family)!.properties ?? {}) as Record<string, unknown>,
    ).filter((key) => key !== "action");
    const union = new Set(
      OPERATION_ACTIONS[family].flatMap((action) => flatActionKeys(family, action)!.accepted),
    );
    expect(new Set(properties), family).toEqual(union);
  }
});

test("given a minimal example per action, then it is accepted", () => {
  for (const family of OPERATION_FAMILIES)
    for (const action of OPERATION_ACTIONS[family]) {
      const example = exampleOperation(family, action);
      for (const key of ["findingId", "workerId", "decisionId"])
        if (key in example) example[key] = "01234567-89ab-4cde-8f01-23456789abcd";
      const parsed = parseAdvertisedOperation(family, example, "opencode");
      expect(parsed.ok, `${family} ${action}: ${JSON.stringify(parsed)}`).toBe(true);
    }
});

test("G an unknown action, W a family rejects it, T the error carries an Example that itself parses", () => {
  for (const family of OPERATION_FAMILIES) {
    const parsed = parseAdvertisedOperation(
      family,
      { schemaVersion: 1, action: "bogus" },
      "cursor",
    );
    if (parsed.ok) throw new Error("bogus action accepted");
    const example = /Example: (\{.*\})$/.exec(parsed.error)?.[1];
    expect(example, family).toBeDefined();
    const again = parseAdvertisedOperation(
      family,
      { schemaVersion: 1, ...JSON.parse(example!) },
      "cursor",
    );
    expect(again.ok, family).toBe(true);
  }
});
