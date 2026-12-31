// How a window and the server part speak about a question (docs/specs/secret-field.md).
export const text = { type: "string" } as const;
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: "object", properties, required, additionalProperties: false }) as const;

export const SECRET_RPC = {
  id: "workit-secret",
  methods: {
    /** `local` is what Desktop knows of its server, `machine` what a terminal on the person's machine sees of it. */
    take: {
      input: object(
        {
          id: text,
          local: { type: "boolean" },
          /** It shows another question now, and takes this one when that is closed. */
          busy: { type: "boolean" },
          machine: object({ host: text, boot: { type: "number" } }),
        },
        ["id"],
      ),
      output: { type: "object" },
    },
    /** The person stopped typing elsewhere: may the field come up now? */
    open: {
      input: object({ id: text, key: text }),
      output: object({ open: { type: "boolean" } }),
    },
    answer: {
      input: object({ id: text, key: text, value: text, gone: { type: "boolean" } }, ["id", "key"]),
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
