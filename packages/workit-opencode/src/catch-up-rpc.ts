// How a window gets the catch-up from the server part (docs/specs/catch-up.md).
const text = { type: "string" } as const;
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: "object", properties, required, additionalProperties: false }) as const;

export const CATCH_UP_RPC = {
  id: "workit-catch-up",
  methods: {
    /** A window that draws it now: all its words, or nothing when it came too late. */
    take: { input: object({ id: text }), output: { type: "object" } },
    /** A terminal on that session, which has no card: it gets the line in the conversation. */
    line: { input: object({ id: text }), output: { type: "object" } },
    /** The person is back at a window on that session. The id of the card that they are owed or that stands there, if any: right after its start a window misses the event. */
    back: { input: object({ session: text }), output: { type: "object" } },
    /** The person closed the card: it goes from every window. */
    close: { input: object({ id: text }), output: { type: "object" } },
  },
  events: {
    /** Every client gets these, so they carry ids alone. Without `id`: what stands in that session goes away. */
    changed: { schema: object({ session: text, id: text }, ["session"]) },
  },
} as const;
