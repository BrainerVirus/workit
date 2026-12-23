import {
  OPERATION_FAMILIES,
  contextReadJsonSchema,
  flatOperationJsonSchema,
  operationDescription,
  type OperationFamily,
} from "@workit-dev/core/src/core";

/** One V2 tool registration: exact name, description, and JSON Schema input.
 * The catalog is shared by every non-SDK V2 surface (and future hosts) so the
 * names and shapes cannot drift per adapter. */
export type WorkitToolSpec = {
  name: string;
  description: string;
  input: Record<string, unknown>;
};

const objectSchema = (
  properties: Record<string, unknown>,
  required: string[],
): Record<string, unknown> => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const familyTools = OPERATION_FAMILIES.map((family): WorkitToolSpec => ({
  name: `workit_${family}`,
  description: operationDescription(family),
  input: flatOperationJsonSchema(family)!,
}));

export const WORKIT_TOOL_CATALOG: readonly WorkitToolSpec[] = [
  ...familyTools,
  {
    name: "workit_context",
    description:
      "Read Git, pull request, YouTrack, issue, changelog, release, or affected-file context.",
    input: (() => {
      const context = contextReadJsonSchema() as {
        properties: Record<string, unknown>;
        required?: string[];
      };
      return objectSchema(context.properties, context.required ?? []);
    })(),
  },
];

export const workitFamilyOf = (toolName: string): OperationFamily | null => {
  for (const family of OPERATION_FAMILIES) if (toolName === `workit_${family}`) return family;
  return null;
};
