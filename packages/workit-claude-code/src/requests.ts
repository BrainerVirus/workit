// Between the mod's two halves of a reading (docs/specs/requests.md): the mod
// (hooks/register.tsx) hears the typed message and calls the small model, since
// only a mod can; this process, run as `bin/workit-hook.mjs` with an event of
// our own, keeps the message, names the next one to read and takes the answer.
import {
  nextRequestReading,
  noteRequestMessage,
  requestModel,
  takeRequests,
  type HookInput,
  type RequestReading,
} from "@workit-dev/core/hooks";

export const REQUESTS_EVENT = "WorkitRequests";

const FAILURES = ["limit", "slow", "error"] as const;
const text = (value: unknown): string => (typeof value === "string" ? value : "");
/** Anthropic's models; a session on another vendor's through a gateway has no known small one. */
const CLAUDE_MODEL = /(?:^|[./-])(?:claude|haiku|sonnet|opus|fable)(?:[-.[\s]|$)/iu;

/** What the mod asks the small model next; empty when nothing is to be read. */
export const requestsStep = (
  payload: Record<string, unknown>,
): Partial<RequestReading & { model: string }> => {
  const input: HookInput = {
    host: "claude_code",
    cwd: text(payload.cwd),
    session: { id: text(payload.session_id), agentId: null, agentType: null, parentId: null },
    permissionMode: null,
    transcriptPath: null,
    event: { kind: "context.turn" },
  };
  const model = requestModel(CLAUDE_MODEL.test(text(payload.model)) ? "anthropic" : null);
  if (payload.step === "answer") {
    const failed = FAILURES.find((each) => each === payload.failed);
    const result = failed ? { failed } : { text: text(payload.text) };
    // After a failure the rest waits for the next message.
    if (!takeRequests(input, text(payload.message), result)) return {};
  } else if (!model || !noteRequestMessage(input, text(payload.prompt))) return {};
  const next = model ? nextRequestReading(input, text(payload.answer)) : null;
  return next && model ? { ...next, model } : {};
};
