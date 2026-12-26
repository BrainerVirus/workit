// How a window and the server part speak about a question (docs/specs/secret-field.md).
export const text = { type: "string" } as const;
export const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: "object", properties, required, additionalProperties: false }) as const;

export const SECRET_RPC = {
  id: "workit-secret",
  methods: {
    /** `local` is what Desktop knows of its server, `machine` what a program on the person's machine sees of it. */
    take: {
      input: object(
        {
          id: text,
          local: { type: "boolean" },
          machine: object({ host: text, boot: { type: "number" } }),
        },
        ["id"],
      ),
      output: { type: "object" },
    },
    answer: {
      input: object({ id: text, key: text, value: text }, ["id", "key"]),
      output: object({ reached: { type: "boolean" } }),
    },
  },
  events: {
    asked: {
      schema: object({
        id: text,
        sessions: { type: "array", items: text },
        anywhere: { type: "boolean" },
      }),
    },
    over: { schema: object({ id: text }) },
  },
} as const;
