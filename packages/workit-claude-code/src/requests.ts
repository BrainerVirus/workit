// Between the mod's two halves of a reading (docs/specs/requests.md): the mod
// (hooks/register.tsx) hears the typed message and calls the small model, since
// only a mod can; this process, run as `bin/workit-hook.mjs` with an event of
// our own, keeps the message, names the next one to read and takes the answer.
import {
  endRequests,
  markUnread,
  mayNotAsk,
  nextRequestReading,
  noteRequestMessage,
  requestModel,
  takeRequests,
  undoRequests,
  type HookInput,
  type RequestReading,
} from "@workit-dev/core/hooks";
import { configFilePath, requestsSetting } from "@workit-dev/core/src/core/config";

export const REQUESTS_EVENT = "WorkitRequests";

const FAILURES = ["limit", "slow", "error"] as const;
const text = (value: unknown): string => (typeof value === "string" ? value : "");
/** Anthropic's models; a session on another vendor's through a gateway has no known small one. */
const CLAUDE_MODEL = /(?:^|[./-])(?:claude|haiku|sonnet|opus|fable)(?:[-.[\s]|$)/iu;

type Step = Partial<RequestReading & { model: string; noted: string; config: string }>;

/**
 * One step of the mod (hooks/requests-flow.ts): `where` tells Workit's config
 * file, `note` keeps a message, `answer` takes what the small model said, and
 * both name what to ask it next; `undo` takes messages back.
 */
export const requestsStep = (payload: Record<string, unknown>): Step => {
  const input: HookInput = {
    host: "claude_code",
    cwd: text(payload.cwd),
    session: { id: text(payload.session_id), agentId: null, agentType: null, parentId: null },
    permissionMode: null,
    transcriptPath: null,
    event: { kind: "context.turn" },
  };
  if (payload.step === "where") {
    endRequests();
    return { config: configFilePath("config.json") };
  }
  if (requestsSetting().mode === "off") return {};
  if (payload.step === "undo") {
    const prompts = Array.isArray(payload.prompts) ? payload.prompts.map(text) : [];
    undoRequests(input, { prompts });
    return {};
  }
  const named = text(payload.model);
  const model = requestModel(CLAUDE_MODEL.test(named) ? "anthropic" : null);
  markUnread(input, model ? null : `${named || "its model"} is no model of Anthropic's`);
  if (!model) return {};
  let noted: string | null;
  if (payload.step === "answer") {
    noted = text(payload.noted) || null;
    const failed = FAILURES.find((each) => each === payload.failed);
    const result = failed ? { failed } : { text: text(payload.text) };
    // After a failure the rest waits for the next message.
    if (!takeRequests(input, text(payload.message), result)) return {};
  } else {
    noted = noteRequestMessage(input, text(payload.prompt), { answer: text(payload.answer) });
    if (!noted) return {};
  }
  const out = mayNotAsk(model, "claude_code");
  if (out) {
    markUnread(input, out);
    return {};
  }
  const answers = new Map(noted ? [[noted, text(payload.answer)]] : []);
  const next = nextRequestReading(input, answers);
  return next ? { ...next, model, ...(noted ? { noted } : {}) } : {};
};
