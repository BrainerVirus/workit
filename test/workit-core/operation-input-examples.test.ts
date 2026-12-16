// #1199: every invalid_input the OpenCode tools return carries an example for
// the action that was sent, built from that action's schema, and a key of
// another action names what the sent action takes.
import { expect, test } from "bun:test";
import { OPERATION_FAMILIES, parseAdvertisedOperation } from "@/packages/workit-core/src/core";
import { actionKeys } from "@/packages/workit-core/src/core/operation-input";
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
  expect(new Set(takes)).toEqual(actionKeys("worker", "report")!.accepted);
  expect(takes).not.toContain("candidateId");
  expect(exampleOf(parsed.error)).toMatchObject({ action: "report" });
  expect(exampleOf(parsed.error)).not.toHaveProperty("role");
});
