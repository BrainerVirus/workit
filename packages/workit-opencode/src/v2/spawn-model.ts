// Role models on an OpenCode subagent spawn (#654, D1): the `subagent` tool
// takes `model` as `providerID/modelID` (or `providerID/modelID#variant`).
// The registered `workit-<role>` agents carry their role's model (agents.ts),
// so the plugin's execute.before only fills a spawn that names no model: an
// implementer's tier, a general or explore spawn's role, and a role agent's
// usage-limit fallback (core/role-models.ts chooseSpawnModel). A model the
// spawn names wins. An effort is the model's variant: one that the model does
// not have is left out with a note. A TIER word that names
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
  sessionModel,
} from "@workit-dev/core/src/core/role-models";
import { spoolDenial } from "@workit-dev/core/src/hooks/deny-spool";
import { judgeSpawnGuard } from "@workit-dev/core/src/hooks/agent-model";
import { modelKey } from "@workit-dev/core/src/hooks/model-switch";
import { exhaustionFor, firstSighting } from "@workit-dev/core/src/core/model-fallback";
import {
  recordUsageLimit,
  redispatchNote,
  type LimitSeen,
} from "@workit-dev/core/src/hooks/model-limit";
import { sameWorkspace } from "../shared/session";
import { registeredAgentModel } from "./agents";
import type { SystemPart } from "./injection";
import { hostLimit } from "./model-limit";

/** What the subagent tool's `model` takes: `providerID/modelID`, optionally `#variant`. */
const opencodeSubagentModel = (value: string): string | null => {
  const trimmed = value.trim();
  return /^[^\s/#]+\/[^\s#]+(?:#\S+)?$/u.test(trimmed) ? trimmed : null;
};

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

/** `once`: the same words say nothing new; a second worker's death does. */
type SpawnNote = { text: string; once?: boolean };
/** Notes for a lead session, delivered on its next context build. */
export type SpawnNotes = Map<string, SpawnNote[]>;

/** Cache `judgeSpawnGuard` per tool-input object so `refuseUnknownTier` + `applySpawnModel` run it once. */
const guardedSpawns = new WeakMap<object, ReturnType<typeof judgeSpawnGuard>>();

const guardedSelector = (
  root: string,
  fields: Record<string, unknown>,
  rawSelector: NonNullable<ReturnType<typeof roleForAgentType>>,
): ReturnType<typeof judgeSpawnGuard> => {
  const cached = guardedSpawns.get(fields);
  if (cached) return cached;
  const result = judgeSpawnGuard(root, rawSelector, "opencode", fields.prompt);
  guardedSpawns.set(fields, result);
  return result;
};

/** Refuse a spawn whose TIER names no tier, before the launch gate reserves a worker for it. */
export const refuseUnknownTier = (root: string, input: unknown): void => {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const fields = input as Record<string, unknown>;
  if (fields.sessionID !== undefined) return;
  const rawSelector = roleForAgentType(fields.agent, fields.prompt);
  if (!rawSelector) return;
  const guarded = guardedSelector(root, fields, rawSelector);
  if ("refusal" in guarded) {
    spoolDenial("opencode", guarded.refusal);
    throw new Error(guarded.refusal);
  }
  const selector = guarded.selector;
  if (!selector.unknownTier) return;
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

/** A model as `ctx.model.list` gives it. */
type Listed = { id: string; providerID: string; variants?: ReadonlyArray<{ id: string }> };

/**
 * `model` without a variant that the host does not list for it, and the line
 * that says so; null when it has the variant, names none or is not listed.
 */
const withoutVariant = (
  model: string,
  listed: readonly Listed[],
): { model: string; line: string } | null => {
  const [plain, variant] = model.split("#");
  const found = listed.find(({ id, providerID }) => `${providerID}/${id}` === plain);
  if (!variant || !found?.variants || found.variants.some(({ id }) => id === variant)) return null;
  const has = found.variants.map(({ id }) => id).join(", ");
  return {
    model: plain,
    line: `Workit: ${plain} has no effort "${variant}" on this host (${has ? `it has ${has}` : "it has none"}), so this spawn runs without it. Fix it in models.roles.`,
  };
};

/** `listed`: the models of the host; without them a variant is passed as configured. */
export const applySpawnModel = (
  root: string,
  event: { sessionID: string; input: unknown },
  notes: SpawnNotes,
  listed: readonly Listed[] = [],
): void => {
  const input = event.input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const fields = input as Record<string, unknown>;
  if (fields.sessionID !== undefined) return;
  const rawSelector = roleForAgentType(fields.agent, fields.prompt);
  if (!rawSelector) return;
  const guarded = guardedSelector(root, fields, rawSelector);
  if ("refusal" in guarded) {
    spoolDenial("opencode", guarded.refusal);
    throw new Error(guarded.refusal);
  }
  const selector = guarded.selector;
  const choice = chooseSpawnModel(
    root,
    selector,
    "opencode",
    { model: fields.model },
    opencodeSubagentModel,
    { session: event.sessionID },
  );
  // A role agent already runs on its registered tier-less default model: nothing to fill or say
  // only when the choice agrees with what was actually registered (#1261). Comparing against the
  // tracked registered model ensures a spawn recovers to the primary after a usage limit resets.
  const tracked =
    typeof fields.agent === "string" &&
    fields.agent.startsWith("workit-") &&
    selector.role !== "implementer"
      ? registeredAgentModel(root, fields.agent)
      : undefined;
  const agentModel =
    typeof fields.agent === "string" &&
    fields.agent.startsWith("workit-") &&
    selector.role !== "implementer"
      ? tracked !== undefined
        ? (tracked ?? undefined)
        : resolveRoleModels(root, { role: selector.role }, "opencode")[0]?.model
      : undefined;
  const plain = choice.model ? withoutVariant(choice.model, listed) : null;
  if (choice.model && choice.model === agentModel && !plain) return;
  // In place: the host runs the tool with the object this hook received.
  if (choice.model) fields.model = plain?.model ?? choice.model;
  const note = plain?.line ?? choice.note;
  if (note)
    notes.set(event.sessionID, [...(notes.get(event.sessionID) ?? []), { text: note, once: true }]);
};

/** Deaths a lead was told of, by who reported them: its failed call or the child's own event. */
type Death = { from: "call" | "event"; prompt: string | null; at: number };
const deaths = new WeakMap<SpawnNotes, Map<string, Death[]>>();
/** The two reports of one death arrive together. */
const TWIN_MS = 10_000;

/** Queue the re-dispatch note for `lead`, once per death whichever way it was reported. */
const noteDeath = (
  notes: SpawnNotes,
  lead: string,
  from: Death["from"],
  seen: LimitSeen,
  worker: { label: string; prompt: string | null },
): void => {
  const byLead = deaths.get(notes) ?? new Map<string, Death[]>();
  deaths.set(notes, byLead);
  const at = Date.now();
  const recent = (byLead.get(lead) ?? []).filter((death) => at - death.at < TWIN_MS);
  const twin = recent.find(
    (death) => death.from !== from && death.prompt !== null && death.prompt === worker.prompt,
  );
  byLead.set(
    lead,
    twin
      ? recent.filter((death) => death !== twin)
      : [...recent, { from, prompt: worker.prompt, at }],
  );
  if (!twin)
    notes.set(lead, [
      ...(notes.get(lead) ?? []),
      { text: redispatchNote(seen, { ...worker, accept: opencodeSubagentModel }) },
    ]);
};

const textOf = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  const { message } = recordOf(value);
  if (typeof message === "string") return message;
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
  const seen = recordUsageLimit(text, {
    cwd: root,
    host: "opencode",
    model,
    said: hostLimit({ ...recordOf(event.error), message: text }),
  });
  if (!seen) return;
  noteDeath(notes, event.sessionID, "call", seen, {
    label: `subagent ${typeof fields.agent === "string" ? fields.agent : "general"}`,
    prompt: typeof fields.prompt === "string" ? fields.prompt : null,
  });
};

/**
 * Leads whose own run set a mark, with its key: they hear of it only when the
 * limit is hit again, since their next turn may show that it was lifted.
 */
const unproven = new Map<string, string>();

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

/** The line the host puts before the prompt a child was launched with. */
const HOST_LINE = /^You are a subagent spawned by another session\.\n/u;

/** The prompt a child was launched with: its first user message, or null. */
export const launchPrompt = async (
  port: Pick<ChildPort, "messages">,
  sessionID: string,
): Promise<string | null> => {
  try {
    const first = (await port.messages(sessionID)).map(recordOf).find((one) => one.type === "user");
    return typeof first?.text === "string" ? first.text.replace(HOST_LINE, "") : null;
  } catch {
    return null;
  }
};

/** The model of the session's last answer, or null. */
const lastModel = async (port: ChildPort, sessionID: string): Promise<string | null> => {
  try {
    const messages = (await port.messages(sessionID)).map(recordOf);
    return modelKey(messages.findLast((one) => one.type === "assistant")?.model);
  } catch {
    return null;
  }
};

/**
 * A background subagent's launch completes at once, so its death arrives as
 * its own `session.execution.failed` event: when that error is a usage limit,
 * mark the child's provider exhausted and queue the re-dispatch note for its
 * lead. The lead's own run ends the same way: its limit is marked too, and its
 * next turns hear of it once it is hit again (injectLeadSwitch). True when it was
 * a usage limit. Never throws.
 */
export const observeChildLimit = async (
  root: string,
  event: { type: string; id?: unknown; created?: unknown; data?: unknown },
  port: ChildPort,
  notes: SpawnNotes,
): Promise<boolean> => {
  if (event.type !== "session.execution.failed") return false;
  let isLimit = false;
  try {
    const { sessionID, error } = recordOf(event.data);
    const { type, message, response, retryAfterMs } = recordOf(error);
    if (typeof sessionID !== "string" || typeof message !== "string") return false;
    const child = await port.getSession(sessionID);
    if (!child || !sameWorkspace(root, child.directory)) return false;
    // A session on the default model names none: the failed request does, or the last answer.
    const model =
      modelKey(child.model) ?? sessionModel(sessionID) ?? (await lastModel(port, sessionID));
    const held = model ? exhaustionFor(model, "opencode") : null;
    const seen = recordUsageLimit(message, {
      cwd: root,
      host: "opencode",
      model,
      said: hostLimit({ type, message, response }),
      retryAfterMs: typeof retryAfterMs === "number" ? retryAfterMs : undefined,
    });
    if (!seen) return false;
    isLimit = true;
    // Another plugin instance may have recorded this very failure already.
    const failed = typeof event.created === "number" ? event.created : Date.now();
    const again = held !== null && Date.parse(held.since) < failed;
    for (const [lead, key] of unproven)
      if (key === seen.key || key === held?.provider) unproven.delete(lead);
    if (!again && !child.parentID) unproven.set(sessionID, seen.key);
    if (!child.parentID) return true;
    // Another plugin instance on this checkout may have told the lead already.
    if (typeof event.id === "string" && !firstSighting(`opencode:${event.id}`)) return true;
    const prompt = await launchPrompt(port, sessionID);
    noteDeath(notes, child.parentID, "event", seen, {
      label: `subagent ${child.agent ?? "general"}`,
      prompt,
    });
  } catch {
    // Fail open: the limit is noticed again at the next death.
  }
  return isLimit;
};

/** Sessions already told to switch, keyed by session and reset time. */
export type SwitchNotices = Set<string>;

/** Once per exhaustion: tell a lead on an exhausted provider to switch its model. */
export const injectLeadSwitch = (
  root: string,
  sessionID: string,
  model: string | null,
  told: SwitchNotices,
  system: SystemPart[],
): void => {
  const own = unproven.get(sessionID);
  if (own && model && exhaustionFor(model, "opencode")?.provider === own) return;
  const notice = leadSwitchNotice(root, "opencode", model);
  if (!notice) return;
  const key = `${sessionID}\0${notice}`;
  if (told.has(key)) return;
  told.add(key);
  system.push({ type: "text", text: `<workit-note>${notice}</workit-note>`, once: true });
};

/** Push and clear the spawn notes waiting for `sessionID`. */
export const injectSpawnNotes = (
  notes: SpawnNotes,
  sessionID: string,
  system: SystemPart[],
): void => {
  const pending = notes.get(sessionID);
  if (!pending) return;
  notes.delete(sessionID);
  for (const { text, once } of pending)
    system.push({ type: "text", text: `<workit-note>${text}</workit-note>`, once });
};
