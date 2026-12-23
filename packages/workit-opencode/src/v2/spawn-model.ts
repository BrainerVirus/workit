// Role models on an OpenCode subagent spawn (#654, D1): the `subagent` tool
// takes `model` as `providerID/modelID` (or `providerID/modelID#variant`).
// The registered `workit-<role>` agents carry their role's model (agents.ts),
// so the plugin's execute.before only fills a spawn that names no model: an
// implementer's tier, a general or explore spawn's role, and a role agent's
// usage-limit fallback (core/role-models.ts chooseSpawnModel). A model the
// spawn names wins unless `models.enforce` is `strict`. A TIER word that names
// no tier refuses the spawn. A continuation (input
// `sessionID`) keeps its child's model. The lead learns what changed on its
// next turn, through the session context hook. A subagent whose result or
// error is a usage limit (a background one dies after its launch completed, as
// `session.execution.failed`) marks its provider exhausted (#655): the next spawn
// of its role falls back, and the lead is told to re-dispatch it once. A lead
// on an exhausted provider gets a one-line switch notice.
import {
  chooseSpawnModel,
  leadSwitchNotice,
  resolveRoleModel,
  resolveRoleModels,
  roleForAgentType,
} from "@workit-dev/core/src/core/role-models";
import { spoolDenial } from "@workit-dev/core/src/hooks/deny-spool";
import { modelKey } from "@workit-dev/core/src/hooks/model-switch";
import { recordUsageLimit, redispatchNote } from "@workit-dev/core/src/hooks/model-limit";
import { sameWorkspace } from "../shared/session";

/** What the subagent tool's `model` takes: `providerID/modelID`, optionally `#variant`. */
const opencodeSubagentModel = (value: string): string | null => {
  const trimmed = value.trim();
  return /^[^\s/#]+\/[^\s#]+(?:#\S+)?$/u.test(trimmed) ? trimmed : null;
};

/** Notes for a lead session, delivered on its next context build. */
export type SpawnNotes = Map<string, string[]>;

/** Refuse a spawn whose TIER names no tier, before the launch gate reserves a worker for it. */
export const refuseUnknownTier = (root: string, input: unknown): void => {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const fields = input as Record<string, unknown>;
  if (fields.sessionID !== undefined) return;
  const selector = roleForAgentType(fields.agent, fields.prompt);
  if (!selector?.unknownTier) return;
  const { refusal } = chooseSpawnModel(
    root,
    selector,
    "opencode",
    { model: fields.model },
    opencodeSubagentModel,
  );
  if (!refusal) return;
  spoolDenial("opencode", refusal);
  // The host fails a tool call whose before-hook throws, with this text.
  throw new Error(refusal);
};

export const applySpawnModel = (
  root: string,
  event: { sessionID: string; input: unknown },
  notes: SpawnNotes,
): void => {
  const input = event.input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const fields = input as Record<string, unknown>;
  if (fields.sessionID !== undefined) return;
  const selector = roleForAgentType(fields.agent, fields.prompt);
  if (!selector) return;
  const choice = chooseSpawnModel(
    root,
    selector,
    "opencode",
    { model: fields.model },
    opencodeSubagentModel,
  );
  // A role agent already runs on its primary model: nothing to fill or say.
  const agentModel =
    typeof fields.agent === "string" &&
    fields.agent.startsWith("workit-") &&
    selector.role !== "implementer"
      ? resolveRoleModels(root, selector, "opencode")[0]?.model
      : undefined;
  if (choice.model && choice.model === agentModel) return;
  // In place: the host runs the tool with the object this hook received.
  if (choice.model) fields.model = choice.model;
  if (choice.note) notes.set(event.sessionID, [...(notes.get(event.sessionID) ?? []), choice.note]);
};

const textOf = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
};

/**
 * A failed subagent call: when its error is a usage limit, mark
 * the provider of the model it ran on exhausted and queue the re-dispatch
 * note for the lead session.
 */
export const observeSubagentLimit = (
  root: string,
  event: {
    sessionID: string;
    input: unknown;
    result?: unknown;
    error?: unknown;
  },
  notes: SpawnNotes,
): void => {
  const fields =
    event.input && typeof event.input === "object" && !Array.isArray(event.input)
      ? (event.input as Record<string, unknown>)
      : {};
  // Only a failed call: a finished worker's own report may discuss limits.
  const text = textOf(event.error);
  if (!text) return;
  const selector = roleForAgentType(fields.agent, fields.prompt);
  const model =
    typeof fields.model === "string" && fields.model.trim()
      ? fields.model
      : selector
        ? (resolveRoleModel(root, selector, "opencode")?.model ?? null)
        : null;
  const seen = recordUsageLimit(text, { cwd: root, host: "opencode", model });
  if (!seen) return;
  const note = redispatchNote(seen, {
    label: `subagent ${typeof fields.agent === "string" ? fields.agent : "general"}`,
    prompt: typeof fields.prompt === "string" ? fields.prompt : null,
  });
  notes.set(event.sessionID, [...(notes.get(event.sessionID) ?? []), note]);
};

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

type ChildPort = {
  getSession: (sessionID: string) => Promise<{
    parentID?: string;
    directory: string;
    agent?: string;
    model?: { id: string; providerID: string };
  } | null>;
  /** The session's messages, oldest first (`ctx.session.context`). */
  messages: (sessionID: string) => Promise<readonly unknown[]>;
};

/** The prompt a child was launched with: its first user message, or null. */
const launchPrompt = async (port: ChildPort, sessionID: string): Promise<string | null> => {
  try {
    const first = (await port.messages(sessionID)).map(recordOf).find((one) => one.type === "user");
    return typeof first?.text === "string" ? first.text : null;
  } catch {
    return null;
  }
};

/**
 * A background subagent's launch completes at once, so its death arrives as
 * its own `session.execution.failed` event: when that error is a usage limit,
 * mark the child's provider exhausted and queue the re-dispatch note for its
 * lead. Never throws.
 */
export const observeChildLimit = async (
  root: string,
  event: { type: string; data?: unknown },
  port: ChildPort,
  notes: SpawnNotes,
): Promise<void> => {
  if (event.type !== "session.execution.failed") return;
  try {
    const { sessionID, error } = recordOf(event.data);
    const { type, message, retryAfterMs } = recordOf(error);
    if (typeof sessionID !== "string" || typeof message !== "string") return;
    const child = await port.getSession(sessionID);
    if (!child?.parentID || !sameWorkspace(root, child.directory)) return;
    const seen = recordUsageLimit(message, {
      cwd: root,
      host: "opencode",
      model: modelKey(child.model),
      quota: type === "provider.quota",
      retryAfterMs: typeof retryAfterMs === "number" ? retryAfterMs : undefined,
    });
    if (!seen) return;
    const note = redispatchNote(seen, {
      label: `subagent ${child.agent ?? "general"}`,
      prompt: await launchPrompt(port, sessionID),
    });
    notes.set(child.parentID, [...(notes.get(child.parentID) ?? []), note]);
  } catch {
    // Fail open: the limit is noticed again at the next death.
  }
};

/** Sessions already told to switch, keyed by session and reset time. */
export type SwitchNotices = Set<string>;

/** Once per exhaustion: tell a lead on an exhausted provider to switch its model. */
export const injectLeadSwitch = (
  root: string,
  sessionID: string,
  model: string | null,
  told: SwitchNotices,
  system: Array<{ type: "text"; text: string }>,
): void => {
  const notice = leadSwitchNotice(root, "opencode", model);
  if (!notice) return;
  const key = `${sessionID}\0${notice}`;
  if (told.has(key)) return;
  told.add(key);
  system.push({ type: "text", text: `<workit-note>${notice}</workit-note>` });
};

/** Push and clear the spawn notes waiting for `sessionID`. */
export const injectSpawnNotes = (
  notes: SpawnNotes,
  sessionID: string,
  system: Array<{ type: "text"; text: string }>,
): void => {
  const pending = notes.get(sessionID);
  if (!pending) return;
  notes.delete(sessionID);
  for (const text of pending)
    system.push({ type: "text", text: `<workit-note>${text}</workit-note>` });
};
