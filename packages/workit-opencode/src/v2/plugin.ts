// Deep subpath on purpose: the package root re-exports the whole schema/effect
// runtime, and only the identity `define` (plus its types) is used here. The
// packed-artifact test proves the bundle stays free of @opencode/* imports.
import { AsyncLocalStorage } from "node:async_hooks";
import { define, type Context } from "@opencode/plugin/promise/plugin";
import type { ToolHooks } from "@opencode/plugin/promise/tool";
import {
  TaskStore,
  WorkitCore,
  failure,
  parseAdvertisedOperation,
  type OperationFamily,
} from "@workit-dev/core/src/core";
import { changedSourcesSinceLoad, markSourcesLoaded } from "@workit-dev/core/src/core/boundary";
import {
  capabilitiesFor,
  endLiveSession,
  OPENCODE_DESCRIPTOR,
  type OwedOverview,
  withoutQuotes,
} from "@workit-dev/core/hooks";
import { sameWorkspace } from "../shared/session";
import { WORKIT_TOOL_CATALOG, workitFamilyOf } from "../shared/tools";
import { boundInput, nativeWorkerFor, toolCallerFor } from "../tools/workit";
import type { WorkerBinding } from "@workit-dev/core/src/core/worker-binding";
import { createContextTool } from "../tools/context";
import { createV2Lifecycle } from "./lifecycle";
import { createAway } from "./catch-up-away";
import { createCompactions, roomIn } from "./catch-up-compaction";
import { CATCH_UP_COMMAND } from "@workit-dev/core/src/hooks/catch-up-show";
import { packedOfSession } from "@workit-dev/core/src/core/old-notes-back";
import { holdReturn } from "@workit-dev/core/src/hooks/person-seen";
import { oldNotesFor, toldOldNotes } from "@workit-dev/core/src/hooks/old-notes-told";
import { createAsked } from "./catch-up-asked";
import { createSaid } from "./catch-up-said";
import { createPart, LOOK_MS } from "./catch-up-part";
import { signOf } from "@workit-dev/core/src/catch-up-helpers";
import { createFailedHelpers } from "./failed-helpers";
import { createHostWork } from "./host-work";
import { lineFor, withoutLines } from "./person-lines";
import type { ChildFacts } from "./worktree-holds";
import {
  createClaudeDelivery,
  injectAgentContext,
  injectCompactionContext,
  injectHistoryOffer,
  injectModelSwitch,
  type SystemPart,
  type UpdatePoint,
} from "./injection";
import { checkWriteArgs, evaluateShellPermission } from "./permissions";
import {
  applyApprovalTicket,
  prepareShellApproval,
  settleShellApproval,
  type ApprovalAsks,
} from "./approvals";
import { dropBeside, dropStamp, stampActivity } from "@workit-dev/core/src/core/procs-activity";
import { besideOf } from "@workit-dev/core/src/core/procs-stamp";
import { childSessionId } from "@workit-dev/core/src/host-session";
import { childDenial, childMayInspect, childMayRecord, childTaskMissing } from "./child-identity";
import { observeShellBefore, observeShellResult, showNotes, type ShellWorkdirs } from "./shell";
import {
  applyShellSession,
  noteShellCall,
  settleShellCall,
  type PendingShells,
} from "./shell-session";
import {
  notTold,
  observeAnswer,
  observePerson,
  observeQuestion,
  observeSkillLoad,
  observeUndo,
  openForPerson,
  quotesForAgent,
} from "./skills";
import { createUndoWatch } from "./undo";
import { installRoleAgents } from "./agents";
import {
  applySpawnModel,
  refuseUnknownTier,
  injectLeadSwitch,
  injectSpawnNotes,
  observeChildLimit,
  observeSubagentLimit,
  type SpawnNotes,
  type SwitchNotices,
} from "./spawn-model";
import { childStillRuns, createStopControl, lastAssistantText, runInProgress } from "./stop";
import { NEXT_COMMAND } from "@workit-dev/core/src/next-model";
import { createNextModel } from "./model-next";
import { codexFrame, codexHeaders } from "./model-usage";
import { registerCommands, registerSkills } from "./registry";
import { createSecret, foldersFor, SECRET_TOOL } from "./secret";
import { secretFieldOn } from "@workit-dev/core/src/core/secret/setting";
import { pluginSourceFiles } from "../stale-sources";
import { opencodeShellEnv, useOwnedCliInOpencode } from "../cli-path";
import { GitStopped, limitGitPerTurn } from "@workit-dev/core/src/git/run";
import { PLUGIN_GIT_MS } from "@workit-dev/core/src/hooks/git-stopped";
import { escalateToolFailure, type FailureMemo } from "@workit-dev/core/src/hooks/repeat-failure";
import {
  modelKey,
  modelSwitched,
  type SessionModels,
} from "@workit-dev/core/src/hooks/model-switch";

/** V2-native session facts a Workit call is bound to. A present `parentID`
 * means a child session: worker lineage is validated by the lifecycle port
 * before children may run family tools. */
type V2Session = {
  id: string;
  parentID?: string;
  directory: string;
  outcome?: "succeeded" | "failed" | "interrupted";
  /** The agent the session runs as. */
  agent?: string;
  model?: { id: string; providerID: string };
  /** Whether a run is in progress; undefined when the host does not say. */
  running?: boolean;
  /** When the last run began, and when the last one ended. */
  busy?: number;
  idle?: number;
  updated?: number;
  /** The first message that an undo takes back, which the next prompt will commit; it also deletes messages sent before that. */
  undoStaged?: string;
};

const sessionFacts = async (ctx: Context, sessionID: string): Promise<V2Session | null> => {
  try {
    const session = await ctx.session.get({ sessionID });
    const id = session?.id;
    const directory = session?.location?.directory;
    if (typeof id !== "string" || id !== sessionID || typeof directory !== "string") return null;
    const parentID = typeof session.parentID === "string" ? session.parentID : undefined;
    const outcome =
      session.outcome === "succeeded" ||
      session.outcome === "failed" ||
      session.outcome === "interrupted"
        ? session.outcome
        : undefined;
    return {
      id,
      parentID,
      directory,
      outcome,
      agent: typeof session.agent === "string" ? session.agent : undefined,
      model: session.model,
      running: runInProgress(session.time ?? {}),
      busy: session.time?.busy,
      idle: session.time?.idle,
      updated: session.time?.updated,
      undoStaged: session.revert?.messageID,
    };
  } catch {
    return null;
  }
};

/**
 * Whether a direct child of the session runs now; the host lists the latest updated first.
 * `since`: one that gave no sign of life from then on does not count.
 */
const childRuns = async (ctx: Context, parentID: string, since = 0): Promise<boolean> => {
  const { data } = await ctx.session.list({ parentID, limit: 100 });
  return data.some(
    ({ time }) =>
      childStillRuns(time, Date.now()) && Math.max(time.busy ?? 0, time.updated ?? 0) >= since,
  );
};

/** What the host shows of the session's direct children, one just launched as running. */
const childrenOf = async (ctx: Context, parentID: string): Promise<ChildFacts[]> => {
  const { data } = await ctx.session.list({ parentID, limit: 100 });
  return data.map(({ time }) => ({
    // Whether a silent run is dead is judged with the server's start (worktree-holds.ts).
    running: runInProgress(time) ?? childStillRuns(time, Date.now()),
    busy: time.busy ?? time.created,
    updated: time.updated,
  }));
};

/** The pause before the event stream is opened again, doubled per try without an event. */
const RECONNECT_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

/** A command or a helper that ends wakes the helper that waits for it: so long that one still counts as at work. */
const WAKE_MS = 500;

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

const resultContent = (value: unknown): { content: string } => ({
  content: JSON.stringify(value, null, 2),
});

const setup = async (ctx: Context): Promise<() => Promise<void>> => {
  // OpenCode waits while Workit asks git: a git that hangs must not freeze it.
  // A tool call is what the agent asked for, and it may read a large repository:
  // there git's own limits hold, over every await of the call and for it alone.
  const toolCall = new AsyncLocalStorage<true>();
  limitGitPerTurn(PLUGIN_GIT_MS, () => toolCall.getStore() === true);
  const root = ctx.location.directory;
  const sourceMarker = markSourcesLoaded(pluginSourceFiles);
  let staleSourcesWarned = false;
  const historyOfferSessions = new Set<string>();
  const sessionModels: SessionModels = new Map();
  const failureMemo: FailureMemo = new Map();
  const lifecycle = createV2Lifecycle({
    root,
    getSession: async (sessionID) => {
      const session = await sessionFacts(ctx, sessionID);
      return session
        ? {
            id: session.id,
            parentID: session.parentID,
            directory: session.directory,
            outcome: session.outcome,
            agent: session.agent,
            running: session.running,
            busy: session.busy,
            idle: session.idle,
            updated: session.updated,
          }
        : null;
    },
    childrenOf: (sessionID) => childrenOf(ctx, sessionID),
    lastAnswer: async (sessionID) => lastAssistantText(await ctx.session.context({ sessionID })),
  });
  const claude = createClaudeDelivery(root, lifecycle.directChildren, (message) =>
    ctx.session.synthetic(message),
  );
  const compactions = createCompactions(root);
  const hostWork = createHostWork(ctx);
  const showLine = lineFor(ctx);
  const said = createSaid(ctx);
  const loaded = Date.now();
  const nextModel = createNextModel(
    ctx,
    root,
    async (sessionID) => {
      const session = await sessionFacts(ctx, sessionID);
      return session && sameWorkspace(root, session.directory) ? session : null;
    },
    // A helper that a crash of the server ended still looks like one at work.
    (sessionID) => childRuns(ctx, sessionID, loaded),
    showLine,
    loaded,
  );
  const away = createAway(root);
  const contextTool = createContextTool();
  const runFamily = (
    family: OperationFamily,
    input: unknown,
    session: V2Session,
    store: TaskStore,
    workerId: string | null,
    readOnlyChild = false,
    binding: WorkerBinding | null = null,
  ): unknown => {
    const parsed = parseAdvertisedOperation(
      family,
      binding ? boundInput(family, input, binding) : input,
      "opencode",
    );
    if (!parsed.ok) return parsed;
    const core = new WorkitCore(store, {
      root,
      caller: { host: "opencode", actor: session.id },
      capabilities: capabilitiesFor(OPENCODE_DESCRIPTOR),
      constraints: [],
      now: () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      workerId,
      ...(binding ? { binding } : {}),
      ...(readOnlyChild ? { readOnlyChild } : {}),
      nativeWorker: nativeWorkerFor(lifecycle.directChildren, session.id),
    });
    const run = core[family] as unknown as (request: unknown) => unknown;
    const result = run.call(core, parsed.data) as { ok: boolean };
    const { action, workerId: named } = parsed.data as { action: string; workerId?: string };
    if (family === "worker" && action === "cancel" && result.ok && named)
      lifecycle.workerCancelled(named);
    return result;
  };
  // An older host has no RPC, so no window could answer: no tool either.
  const secret = await createSecret(ctx).catch(() => null);
  const part = await createPart(
    ctx,
    (sessionID, line) => {
      void asked.line(sessionID, line).catch(() => undefined);
    },
    (sessionID) => onLook(sessionID),
  ).catch(() => null);
  await ctx.tool.transform((editor) => {
    if (secret && secretFieldOn())
      editor.add({
        ...SECRET_TOOL,
        input: SECRET_TOOL.input as never,
        options: { codemode: false },
        execute: async (input: unknown, tool) => {
          const { sessionID, agent, messageID, id, signal } = tool;
          const own = await ctx.session.get({ sessionID });
          const { parentID, location } = own;
          const { id: lead } = await rootOf(sessionID);
          // The agent writes the title of a helper's session, the person knows that of the lead's.
          const { title } = parentID ? await ctx.session.get({ sessionID: lead }) : own;
          return {
            content: await secret.run(
              input as never,
              { sessionID, agent, messageID, id, signal },
              { title, parentID, directory: location.directory, lead },
            ),
          };
        },
      });
    for (const spec of WORKIT_TOOL_CATALOG) {
      editor.add({
        name: spec.name,
        description: spec.description,
        input: spec.input as never,
        // The spike proved direct tool calls require codemode off; without it
        // the tool stays code-mode-only and is never offered to the model.
        options: { codemode: false },
        execute: async (input: unknown, tool) => {
          const respond = (value: unknown) =>
            resultContent(
              escalateToolFailure(failureMemo, String(tool.sessionID), spec.name, input, value),
            );
          const run = async (): Promise<{ content: string }> => {
            const session = await sessionFacts(ctx, tool.sessionID);
            if (session === null || !sameWorkspace(root, session.directory))
              return respond(
                failure(
                  "permission_denied",
                  "OpenCode session location does not match the plugin checkout",
                ),
              );
            if (spec.name === "workit_context")
              return {
                content: await contextTool.execute(input, {
                  directory: root,
                  sessionID: session.id,
                }),
              };
            const store = new TaskStore(root);
            const caller = toolCallerFor(
              store,
              session.id,
              session.parentID,
              lifecycle.directChildren,
            );
            const family = workitFamilyOf(spec.name);
            if (caller.kind === "refused")
              return respond(failure("permission_denied", caller.text));
            if (caller.kind === "bound" && family !== null)
              return respond(
                runFamily(
                  family,
                  input,
                  { ...session, id: caller.actor },
                  store,
                  caller.workerId,
                  false,
                  caller.binding,
                ),
              );
            const workerId =
              caller.kind === "legacy" || caller.kind === "bound" ? caller.workerId : null;
            if (session.parentID !== undefined && workerId === null) {
              const identity = childSessionId(session.parentID, session.id);
              const lead = await sessionFacts(ctx, session.parentID);
              const directChild =
                lead !== null && lead.parentID === undefined && sameWorkspace(root, lead.directory);
              const inspecting = childMayInspect(family, input);
              if (!directChild || family === null || !(inspecting || childMayRecord(family, input)))
                return respond(failure("permission_denied", childDenial(identity)));
              if (inspecting)
                return respond(
                  runFamily(family, input, { ...session, id: identity }, store, null, true),
                );
              if (childTaskMissing(store, input))
                return respond(
                  failure(
                    "not_found",
                    "no task for this branch yet: the lead starts one (workit_task start) before a child records on it, or pass taskId",
                  ),
                );
              return respond(runFamily(family, input, { ...session, id: identity }, store, null));
            }
            if (family !== null) return respond(runFamily(family, input, session, store, workerId));
            return respond(failure("not_found", `unknown Workit tool ${spec.name}`));
          };
          try {
            return await toolCall.run(true, run);
          } catch (error) {
            if (!(error instanceof GitStopped)) throw error;
            return respond(failure("busy", `${error.message}; call it again`));
          }
        },
      });
    }
  });
  const stopRoleAgents = await installRoleAgents(root, (ctx as Partial<Context>).agent);
  const shellWorkdirs: ShellWorkdirs = new Map();
  const pendingShells: PendingShells = new Map();
  const spawnNotes: SpawnNotes = new Map();
  const switchNotices: SwitchNotices = new Set();
  const approvalAsks: ApprovalAsks = new Map();
  /** The history offer, spawn notes and the usage-limit switch. */
  const injectNotes = (session: V2Session | null, model: string | null, system: SystemPart[]) => {
    injectHistoryOffer(root, session, historyOfferSessions, system);
    if (!session) return;
    const parts = system as Array<{ type: "text"; text: string }>;
    injectSpawnNotes(spawnNotes, session.id, parts);
    if (session.parentID === undefined)
      injectLeadSwitch(root, session.id, model, switchNotices, parts);
  };
  const injectStaleWarning = (system: SystemPart[]) => {
    if (staleSourcesWarned) return;
    const changed = changedSourcesSinceLoad(sourceMarker);
    if (changed.length === 0) return;
    staleSourcesWarned = true;
    system.push({
      type: "text",
      text: `<workit-warning>Workit sources changed after plugin load (${changed.map((file) => file.split(/[\\/]/).at(-1)).join(", ")}); restart the session for latest behavior.</workit-warning>`,
    });
  };
  /**
   * OpenCode promotes all steer messages together but queued ones one at a
   * time, and runs whatever waits when a turn ends. So a message sent for a
   * queued prompt, for one that arrives during a run, or after a background
   * tool of an idle session could cost a model call of its own.
   */
  const updatePoint = (session: V2Session, delivery?: "steer" | "queue"): UpdatePoint => {
    if (!delivery) return session.running === false ? "hold" : "tool";
    return delivery === "queue" || session.running || session.undoStaged ? "hold" : "prompt";
  };
  /** What to show the person who is back, until a message can carry it without a model call of its own. */
  const overviews = new Map<string, OwedOverview & { at: number }>();
  const noteBack = (
    session: V2Session,
    text: string,
    how: { isAnswer?: boolean; isLook?: boolean } = {},
  ): void => {
    const waiting = overviews.get(session.id);
    // After ten minutes its times are no longer right: a new one takes its place.
    const waits = waiting !== undefined && Date.now() - waiting.at <= 10 * 60_000;
    const late = waits ? null : waiting?.expire();
    if (!waits) overviews.delete(session.id);
    const back = observePerson(root, session, text, {
      ...how,
      waits: waits || Boolean(late) || asked.waits(session.id) || said.waits(session.id),
    });
    const next = late ?? back;
    if (next) overviews.set(session.id, { ...next, at: Date.now() });
  };
  /** The overview that waits for the session, once; its `take` gives what to call when it does not arrive. */
  const nextOverview = (sessionID: string) => {
    const waiting = overviews.get(sessionID);
    overviews.delete(sessionID);
    // Left out here it is still owed, and the next message brings it, unless this was the last try.
    const isLate = waiting && Date.now() - waiting.at > 10 * 60_000;
    const next = isLate ? waiting.expire() : waiting;
    if (!next) return undefined;
    const take = () => {
      const undo = next.take();
      if (!undo) return null;
      return (): void => {
        const say = undo();
        if (say) spawnNotes.set(sessionID, [...(spawnNotes.get(sessionID) ?? []), { text: say }]);
      };
    };
    return { ...next, take };
  };
  const takeOverview = (sessionID: string) => {
    const next = nextOverview(sessionID);
    const lost = next?.take();
    return next && lost ? { ...next, lost } : undefined;
  };
  /** `description` on the screen, where there is one, `text` for the model before the prompt it goes with; false when it did not arrive in time. */
  const tell = async (
    sessionID: string,
    text: string,
    description: string | undefined,
    lost?: () => void,
  ): Promise<boolean> => {
    const sent = ctx.session
      .synthetic({ sessionID, text, description, delivery: "steer", resume: false })
      .then(
        () => true,
        () => {
          lost?.();
          return false;
        },
      );
    return Promise.race([sent, pause(2_000).then(() => false)]);
  };
  /** The overview in a window's card if one takes it, else for the conversation; what the model hears of it and of the card of the command. */
  const showOverview = async (sessionID: string, isInT3: boolean) => {
    const heard = asked.note(sessionID);
    if (isInT3) {
      const next = nextOverview(sessionID);
      if (!next) return { notes: [heard], isDrawn: Boolean(heard) };
      const { text, take: settle } = next;
      const note = said.ask(sessionID, { text, settle, release: holdReturn() });
      // Sent once: when it does not arrive the run ends without it, and it is still owed.
      return { notes: [heard, note], isDrawn: true, note, lost: () => {} };
    }
    const overview = takeOverview(sessionID);
    const drawn = part && overview?.card?.();
    if (!drawn || !(await part.show(sessionID, drawn.card, overview)))
      return { ...overview, notes: [heard, overview?.note], isDrawn: Boolean(heard) };
    return { notes: [heard, drawn.note], isDrawn: true };
  };
  /** When the person last wrote in a session, as far as this server knows. */
  const lastPrompts = new Map<string, number>();
  /** The scratch folders of a session that is back after a week or more, which may have been packed. */
  const packedSince = ({ id, parentID }: V2Session): string | null => {
    const last = lastPrompts.get(id) ?? 0;
    lastPrompts.set(id, Date.now());
    return parentID || Date.now() - last < 7 * 24 * 60 * 60_000 ? null : packedOfSession(id);
  };
  type Overview = Awaited<ReturnType<typeof showOverview>>;
  /** What is deleted in a week, beside no other line: OpenCode Desktop folds all but the first one. */
  const withOldNotes = (
    { id, parentID }: V2Session,
    prompt: string,
    isInT3: boolean,
    overview: Overview | undefined,
  ): Overview | undefined => {
    if (parentID || overview?.text || overview?.isDrawn) return overview;
    const input: Parameters<typeof oldNotesFor>[0] = {
      host: "opencode",
      cwd: root,
      session: { id, agentId: null, agentType: null, parentId: null },
      permissionMode: null,
      transcriptPath: null,
      event: { kind: "context.turn" },
    };
    const line = oldNotesFor(input, prompt);
    if (!line) return overview;
    if (isInT3) {
      if (said.waits(id)) return overview;
      const settle = () => toldOldNotes(line);
      const note = said.ask(id, { text: line, settle, release: () => {} });
      return { notes: [note], isDrawn: true, note, lost: () => {} };
    }
    const note = "Workit: a line on the user's screen says which old notes are deleted in a week.";
    return { text: line, notes: [note], isDrawn: false, note, lost: toldOldNotes(line) };
  };
  /** The person is back at a window and wrote nothing yet. Only a card can tell them: a line would be a message. */
  const onLook = async (sessionID: string): Promise<void> => {
    const session = await sessionFacts(ctx, sessionID);
    if (!session || !sameWorkspace(root, session.directory)) return;
    said.looked(sessionID);
    noteBack(session, "!", { isAnswer: false, isLook: true });
    if (!overviews.get(sessionID)?.card) return;
    const overview = takeOverview(sessionID);
    const drawn = overview?.card?.();
    if (!drawn) return;
    void part!.show(sessionID, drawn.card, overview, LOOK_MS).then((isDrawn) => {
      if (isDrawn) asked.drawn(sessionID, drawn.note);
      else overview!.lost();
    });
  };
  /** What the agent has to hear of the questions that the person quoted, until a message can carry it. */
  const quoteNotes = new Map<string, string>();
  /** What the person takes back closed nothing, and the agent lost what it was told there. */
  const undo = createUndoWatch(
    async (sessionID) => await ctx.session.context({ sessionID }),
    async (sessionID, undone) => {
      const session = await sessionFacts(ctx, sessionID);
      if (!session || !sameWorkspace(root, session.directory)) return;
      observeUndo(root, session, undone);
    },
  );
  /** At a user prompt or after a tool: note the person, then what a claude-agent session has not seen yet. */
  const updateClaude = async (
    sessionID: string,
    prompt?: {
      text: string;
      delivery: "steer" | "queue";
      messageID: string;
      metadata?: unknown;
    },
  ): Promise<void> => {
    try {
      const session = await sessionFacts(ctx, sessionID);
      if (prompt) said.prompted(sessionID, prompt.messageID);
      // A run whose end nobody heard of.
      if (prompt && session?.running === false) await said.ended(sessionID);
      // Before this message gets its row: what is taken back came earlier.
      if (session && prompt) await undo.onPrompt(sessionID, session.undoStaged);
      if (session && prompt) noteBack(session, prompt.text);
      if (session && prompt) away.typed(session, withoutQuotes(prompt.text, prompt.metadata));
      const onQuotes =
        session && prompt && sameWorkspace(root, session.directory)
          ? quotesForAgent(root, session, prompt.metadata)
          : null;
      if (onQuotes)
        quoteNotes.set(sessionID, [quoteNotes.get(sessionID), onQuotes].filter(Boolean).join("\n"));
      const asks =
        session && prompt && sameWorkspace(root, session.directory)
          ? openForPerson(
              root,
              session,
              prompt,
              await compactions.recapped(
                session,
                async () => await ctx.session.context({ sessionID }),
                session.undoStaged,
              ),
            )
          : null;
      const point = session && updatePoint(session, prompt?.delivery);
      if (!session || !point) return;
      const isInT3 = said.isLast(sessionID);
      const caughtUp = point === "hold" ? undefined : await showOverview(sessionID, isInT3);
      const quotes = point === "hold" ? undefined : quoteNotes.get(sessionID);
      const packed = prompt && point === "prompt" ? packedSince(session) : null;
      // Taken before it is sent: two tools may end at once.
      if (quotes) quoteNotes.delete(sessionID);
      const absent =
        point === "hold" || !sameWorkspace(root, session.directory)
          ? null
          : away.take(session, isInT3);
      const overview =
        prompt && point === "prompt" && !absent && sameWorkspace(root, session.directory)
          ? withOldNotes(session, prompt.text, isInT3, caughtUp)
          : caughtUp;
      if (!claude.serves(sessionID, session.model?.providerID)) {
        // A message of its own: a changed system prompt would cost the provider's prompt cache.
        const told = point === "prompt" ? asks : null;
        const text = [told, quotes, packed, ...(overview?.notes ?? []), absent?.text]
          .filter(Boolean)
          .join("\n");
        const isTold =
          text !== "" &&
          (await tell(
            sessionID,
            text,
            // A card needs no line beside it, nor does what the person just did themselves.
            overview?.text ??
              absent?.description ??
              (overview?.isDrawn || !told ? undefined : "Workit: what is open"),
            overview?.lost,
          ));
        if (quotes && !isTold) quoteNotes.set(sessionID, quotes);
        if (packed && !isTold) lastPrompts.delete(sessionID);
        if (absent && !isTold) away.lost(sessionID, absent.line);
        if (asks && !(isTold && point === "prompt")) notTold(root, session);
        return;
      }
      const notes: SystemPart[] = [
        asks,
        quotes,
        packed,
        ...(overview?.notes ?? []),
        absent?.text,
      ].flatMap((text) => (text ? [{ type: "text", text }] : []));
      injectNotes(session, modelKey(session.model), notes);
      injectStaleWarning(notes);
      await claude.update(
        (await injectionSessionOf(session)) ?? session,
        notes,
        point,
        overview?.text ??
          absent?.description ??
          (overview?.isDrawn || (quotes && !asks) ? null : undefined),
        overview?.note && overview.lost ? { note: overview.note, lost: overview.lost } : undefined,
      );
    } catch {
      // Fail open: a throw here would refuse the user's prompt or fail the tool.
    }
  };
  /** A `!` line has no prompt hook, only this event; an agent's shell is a tool call. It may end an absence, but answers nothing. */
  const observeShellLine = async (sessionID: string): Promise<void> => {
    const session = await sessionFacts(ctx, sessionID);
    if (!session || !sameWorkspace(root, session.directory)) return;
    noteBack(session, "!", { isAnswer: false });
  };
  /** A summary is written: its new lines are saved. `native`: the provider keeps its own window. */
  const observeSummary = async (
    sessionID: string,
    summary: string,
    native: boolean,
  ): Promise<void> => {
    const session = await sessionFacts(ctx, sessionID);
    if (!session || !sameWorkspace(root, session.directory)) return;
    compactions.ended(session, summary, native);
    // The summary may not say that its folder was packed.
    lastPrompts.delete(sessionID);
    away.lost(sessionID);
  };
  /** The session at the top of the family of `sessionID`: a subagent may have its own subagents. */
  const rootOf = async (
    sessionID: string,
  ): Promise<{ id: string; found: boolean; helpers: string[] }> => {
    let id = sessionID;
    /** It and those above it, without the one at the top. */
    const helpers: string[] = [];
    const seen = new Set<string>();
    for (;;) {
      if (seen.has(id)) return { id, found: false, helpers };
      seen.add(id);
      const session = await sessionFacts(ctx, id);
      const parent =
        session?.parentID ?? (session === null ? lifecycle.directChildren.get(id) : undefined);
      if (!parent) return { id, found: session !== null, helpers };
      helpers.push(id);
      id = parent;
    }
  };
  /** The lead of a session, which of its subagents it is, and those that wait for it; the host is asked once for each. */
  type Family = { session: string; agent: string | null; above: string[] };
  const families = new Map<string, Promise<Family | null>>();
  const familyOf = (sessionID: string) => {
    let family = families.get(sessionID);
    if (!family) {
      family = rootOf(sessionID).then(({ id, found, helpers }) => {
        if (!found) families.delete(sessionID);
        return found
          ? { session: id, agent: id === sessionID ? null : sessionID, above: helpers.slice(1) }
          : null;
      });
      families.set(sessionID, family);
    }
    return family;
  };
  /** The catch-up that the person asks for; a helper's window shows that of its lead. */
  const asked = createAsked(
    root,
    showLine,
    async (sessionID) => {
      const session = await sessionFacts(ctx, sessionID);
      const lead = session && sameWorkspace(root, session.directory) && (await familyOf(sessionID));
      // One that never ran has no times of a run: `undefined`.
      return lead ? { lead: lead.session, isIdle: session.running !== true } : null;
    },
    part,
    said,
  );
  /** Enrich a child session with `nested` when it is depth 2 or deeper (#1141). */
  const injectionSessionOf = async (
    session: V2Session | null,
  ): Promise<(V2Session & { nested?: boolean }) | null> =>
    session && session.parentID
      ? { ...session, nested: ((await familyOf(session.id))?.above.length ?? 0) > 0 }
      : session;
  /**
   * Stamp what a session does, for the idle rule of its servers. A child's stamp
   * is its lead's; calls for one session wait for the same lookup, so they stay in order.
   */
  const stampSession = async (sessionID: string, busy: boolean, by?: string): Promise<void> => {
    const at = await familyOf(sessionID);
    if (!at) return;
    const { session, agent, above } = at;
    stampActivity(process.env, { session, agent: by ?? agent, busy, pid: process.pid });
    if (by || above.length === 0) return;
    if (busy) stampBeside(session, above, sessionID);
    else
      void endBeside(session, above, sessionID, () => {
        // It may be at work again.
        return signOf(process.env, session, sessionID)?.state === "busy";
      });
  };
  /** `work` runs, a command or a helper: whoever of `helpers` is idle meanwhile waits for it. */
  const stampBeside = (session: string, helpers: readonly string[], work: string): void => {
    for (const helper of helpers) {
      const agent = besideOf(helper, work);
      stampActivity(process.env, { session, agent, busy: true, pid: process.pid });
    }
  };
  const endBeside = async (
    session: string,
    helpers: readonly string[],
    work: string,
    isBack = () => false,
  ): Promise<void> => {
    await pause(WAKE_MS);
    if (isBack()) return;
    for (const helper of helpers) {
      dropStamp(process.env, session, besideOf(helper, work));
      // Its last sign of life is now: what the command wrote came before it.
      if (signOf(process.env, session, helper)?.state === "idle")
        stampActivity(process.env, { session, agent: helper, busy: false, pid: process.pid });
    }
  };
  const RUNS: Readonly<Record<string, boolean>> = {
    "session.execution.started": true,
    "session.step.started": true,
    "session.execution.succeeded": false,
    "session.execution.failed": false,
    "session.execution.interrupted": false,
  };
  /** The session of each shell that runs: until it exits, the session is at work. */
  const shells = new Map<string, string>();
  const stampShell = async (event: { type: string; data?: unknown }): Promise<void> => {
    if (event.type === "shell.created") {
      const { info } = event.data as {
        info?: { id?: unknown; metadata?: { sessionID?: unknown } };
      };
      const [id, sessionID] = [info?.id, info?.metadata?.sessionID];
      if (typeof id !== "string" || typeof sessionID !== "string") return;
      shells.set(id, sessionID);
      const { id: session, found, helpers } = await rootOf(sessionID);
      // It may have ended meanwhile.
      if (!found || !shells.has(id)) return;
      if (helpers.length) stampBeside(session, helpers, id);
      else stampActivity(process.env, { session, agent: id, busy: true, pid: process.pid });
    } else if (event.type === "shell.exited" || event.type === "shell.deleted") {
      const { id } = event.data as { id: string };
      const sessionID = shells.get(id);
      shells.delete(id);
      if (!sessionID) return dropBeside(process.env, id);
      const { id: session, helpers } = await rootOf(sessionID);
      if (helpers.length) await endBeside(session, helpers, id);
      else dropStamp(process.env, session, id);
    }
  };
  /** Whether the session is a child; null when it is not this checkout's. */
  const askedByChild = async (sessionID: string): Promise<boolean | null> => {
    const session = await sessionFacts(ctx, sessionID);
    return session && sameWorkspace(root, session.directory)
      ? session.parentID !== undefined
      : null;
  };
  await ctx.tool.hook("execute.before", async (event) => {
    void stampSession(String(event.sessionID), true);
    // A write naming an approval ticket is refused before it runs (#864).
    checkWriteArgs(event.tool, event.input);
    if (event.tool === "shell") {
      hostWork.shellCall(String(event.id), event.input);
      observeShellBefore(root, event, shellWorkdirs);
      // The ticket rides the shell's env (create.before): without a shell
      // domain a yes could never reach the verb, so nothing is asked here.
      if ((ctx as Partial<Context>).shell)
        prepareShellApproval(
          root,
          { sessionID: String(event.sessionID), id: String(event.id), input: event.input },
          approvalAsks,
        );
      return noteShellCall(pendingShells, {
        sessionID: String(event.sessionID),
        input: event.input,
      });
    }
    if (event.tool === "skill") return observeSkillLoad(root, event);
    if (event.tool === "question") {
      const child = await askedByChild(String(event.sessionID));
      if (child === null) return;
      away.question(String(event.sessionID), event.input, child);
      observeQuestion(root, event, child);
      return;
    }
    if (event.tool !== "subagent") return;
    refuseUnknownTier(root, event.input);
    await lifecycle.executeBefore({
      tool: event.tool,
      sessionID: String(event.sessionID),
      id: String(event.id),
      input: event.input,
    });
    const listed = await Promise.resolve(ctx.model?.list()).catch(() => null);
    const spawn = { sessionID: String(event.sessionID), input: event.input };
    applySpawnModel(root, spawn, spawnNotes, listed?.data);
  });
  // Older V2 builds have no shell domain: their shells keep OPENCODE_SESSION_ID only.
  const shellDomain = (ctx as Partial<Context>).shell;
  // Every agent shell runs the owned `workit` (core/cli-locate); a build with no
  // shell domain gets it through this process's env, which its shells inherit.
  if (shellDomain)
    await shellDomain.hook("create.before", async (event) => {
      Object.assign(event.env, opencodeShellEnv({ ...process.env, ...event.env }));
      const shellSession = await applyShellSession(pendingShells, event, async (sessionID) => {
        const parent =
          lifecycle.directChildren.get(sessionID) ?? (await sessionFacts(ctx, sessionID))?.parentID;
        if (!parent) return undefined;
        const { id, helpers } = await rootOf(parent);
        return [id, ...helpers.toReversed()].join(":");
      });
      applyApprovalTicket(approvalAsks, shellSession, event);
    });
  else useOwnedCliInOpencode();
  const observeAfter = async (event: ToolHooks["execute.after"]) => {
    showNotes(event as never);
    if (event.tool === "shell") {
      settleShellCall(pendingShells, { sessionID: String(event.sessionID), input: event.input });
      settleShellApproval(approvalAsks, {
        sessionID: String(event.sessionID),
        id: String(event.id),
        input: event.input,
        status: event.status,
        ...(event.status === "completed" ? { result: event.result } : {}),
      });
      return observeShellResult(root, event as never, failureMemo);
    }
    if (event.tool === "question" && event.status === "completed") {
      const child = await askedByChild(String(event.sessionID));
      if (child !== null) observeAnswer(root, event, child);
      return;
    }
    if (event.tool !== "subagent") return;
    if (event.status !== "completed")
      observeSubagentLimit(
        root,
        { sessionID: String(event.sessionID), input: event.input, error: event.error },
        spawnNotes,
      );
    await lifecycle.executeAfter({
      tool: event.tool,
      sessionID: String(event.sessionID),
      id: String(event.id),
      input: event.input,
      ...(event.status === "completed"
        ? { status: "completed" as const, result: event.result as never }
        : { status: "error" as const, error: event.error }),
    });
  };
  await ctx.tool.hook("execute.after", async (event) => {
    await observeAfter(event);
    await asked.show(String(event.sessionID));
    // A model call follows every tool: what changed reaches a claude-agent session
    // there, and an overview or words on a quote that had to wait any session.
    const sessionID = String(event.sessionID);
    if (
      claude.has(sessionID) ||
      overviews.has(sessionID) ||
      quoteNotes.has(sessionID) ||
      away.waits(sessionID)
    )
      await updateClaude(sessionID);
  });
  await ctx.permission.hook("evaluate", (event) => {
    evaluateShellPermission(root, event, foldersFor(event, shellWorkdirs), approvalAsks);
  });
  await ctx.session.hook("prompt", async (event) => {
    const sessionID = String(event.sessionID);
    secret?.typed(sessionID);
    part?.typed(sessionID);
    await updateClaude(sessionID, {
      text: event.prompt.text,
      delivery: event.delivery,
      messageID: String(event.messageID),
      metadata: event.metadata,
    });
  });
  await ctx.session.hook("context", async (event) => {
    nextModel.asks(String(event.sessionID), false);
    const session = await injectionSessionOf(await sessionFacts(ctx, String(event.sessionID)));
    const switched = modelSwitched(sessionModels, String(event.sessionID), modelKey(event.model));
    const alone = withoutLines(event.messages);
    if (session && sameWorkspace(root, session.directory)) {
      const told = await compactions.recap(session, event.messages, () => hostWork.of(session.id));
      if (!told) notTold(root, session);
    }
    if (alone) (event.messages as unknown[]).push(alone);
    // A new model starts on a fresh copy, so it needs no switch block.
    if (switched) claude.drop(String(event.sessionID));
    if (claude.context(session, event)) return;
    compactions.remember(String(event.sessionID), event.system, () => {
      injectAgentContext(root, session, lifecycle.directChildren, event.system);
      // Part of this request alone, so it is sent each time: no history has it.
      const notes: SystemPart[] = [];
      injectNotes(session, modelKey(event.model), notes);
      for (const { text } of notes) event.system.push({ type: "text", text: String(text) });
      event.system.push(...(claude.takeHeld(String(event.sessionID)) as typeof event.system));
      if (switched) injectModelSwitch(root, session, lifecycle.directChildren, event.system);
      injectStaleWarning(event.system);
    });
  });
  /** The tokens left for a compaction request; undefined when the host does not say. */
  const windowRoom = async (
    sessionID: string,
    model: { id: string; providerID: string } | undefined,
  ): Promise<number | undefined> => {
    try {
      const [{ data }, messages] = await Promise.all([
        ctx.model.list(),
        ctx.session.context({ sessionID }),
      ]);
      const info = data.find(
        ({ id, providerID }) => id === model?.id && providerID === model.providerID,
      );
      return roomIn(info?.limit, messages);
    } catch {
      return undefined;
    }
  };
  await ctx.session.hook("compaction", async (event) => {
    const sessionID = String(event.sessionID);
    nextModel.asks(sessionID, true);
    const session = await injectionSessionOf(await sessionFacts(ctx, sessionID));
    withoutLines(event.messages);
    // The copy it has, then a fresh one: the history shrinks.
    if (claude.context(session, event)) claude.drop(sessionID);
    else if (!compactions.repeat(sessionID, event.system)) {
      injectAgentContext(root, session, lifecycle.directChildren, event.system);
      injectCompactionContext(root, sessionID, event.system);
    }
    if (!session || !sameWorkspace(root, session.directory)) return;
    // As in the last request, for its prompt cache.
    await compactions.recap(session, event.messages);
    compactions.ask(session, event.messages, await windowRoom(sessionID, event.model));
  });
  try {
    await ctx.session.hook("experimental.idle", ({ sessionID, background }) => {
      if (!background) endLiveSession(String(sessionID));
      return hostWork.onIdle(String(sessionID), background);
    });
  } catch {
    // An older host has no such hook.
  }
  try {
    await ctx.session.hook("retry", nextModel.onRetry);
    // Only OpenAI's answers say it here; the request beside them, with its login, is not looked at.
    const openai = { providerID: "openai" };
    await ctx.session.hook(
      "http.response",
      ({ response }) => nextModel.read(openai.providerID, codexHeaders(response.headers)),
      openai,
    );
    await ctx.session.hook(
      "experimental.ws.receive",
      ({ frame }) => nextModel.read(openai.providerID, codexFrame(frame)),
      openai,
    );
  } catch {
    // An older host lacks one of them: then a run ends at its limit, as before.
  }
  const registeredSkills = await registerSkills(ctx as never);
  await registerCommands(ctx as never, registeredSkills, [
    {
      name: NEXT_COMMAND,
      description:
        "At a usage limit: tidy up and go on with the next model of models.lead, whose provider then gets the whole conversation",
      execute: ({ sessionID, prompt, delivery }) =>
        nextModel.command(String(sessionID), prompt, delivery),
    },
    {
      name: CATCH_UP_COMMAND,
      description: "What needs you, what is done, what runs and what is next; no model turn",
      execute: ({ sessionID }) => {
        // It has what waits for the next tool, and more.
        overviews.delete(String(sessionID));
        return asked.command(String(sessionID));
      },
    },
  ]);
  const sessionPort = {
    getSession: (sessionID: string) => sessionFacts(ctx, sessionID),
    messages: async (sessionID: string) => await ctx.session.context({ sessionID }),
  };
  const stopControl = createStopControl(root, {
    ...sessionPort,
    childRuns: (sessionID) => childRuns(ctx, sessionID),
    resume: (sessionID, text) =>
      ctx.session.synthetic({
        sessionID,
        text,
        delivery: "queue",
        resume: true,
      }),
  });
  const failedHelpers = createFailedHelpers(ctx, root, async (id) => (await rootOf(id)).id);
  /**
   * A server that runs as a service goes on with the helpers that its last end cut off, before a plugin
   * hears it. The host then shows a run that began after the server; the others show their old one.
   */
  const lookAtResumed = async (): Promise<void> => {
    const { data } = await ctx.session.list({ limit: 100 });
    const serverStart = Date.now() - process.uptime() * 1000;
    for (const { id, parentID, location, time } of data) {
      if (!parentID || !runInProgress(time) || (time.busy ?? 0) < serverStart) continue;
      if (!sameWorkspace(root, location.directory)) continue;
      // Behind the stamps of the events so far, which wait for the same.
      const lead = (await familyOf(id))?.session;
      if (!lead) continue;
      const sign = signOf(process.env, lead, id);
      // It is over already.
      if (sign?.state === "idle" && sign.at >= time.busy!) continue;
      // Another server on the same sessions may run it, and says so itself.
      if (sign?.state !== "busy") await stampSession(id, true);
      const type = "session.execution.started";
      await failedHelpers.onEvent({ type, data: { sessionID: id } }, Promise.resolve(false));
    }
  };
  const subscription = new AbortController();
  const { signal } = subscription;
  void (async () => {
    // A stream that ends or fails is opened again until teardown aborts it.
    for (let wait = RECONNECT_MS; !signal.aborted; wait = Math.min(wait * 2, RECONNECT_MAX_MS)) {
      try {
        for await (const event of ctx.event.subscribe({ signal })) {
          wait = RECONNECT_MS;
          const data = event.data as { sessionID?: unknown } | undefined;
          if (event.type in RUNS && typeof data?.sessionID === "string") {
            void stampSession(data.sessionID, RUNS[event.type]).catch(() => undefined);
            if (!RUNS[event.type]) {
              void asked.show(data.sessionID);
              void said.ended(data.sessionID);
            }
          }
          void stampShell(event);
          hostWork.onEvent(event);
          // First: the lead may launch the next worker as soon as it hears of the death.
          const wasLimit = observeChildLimit(root, event, sessionPort, spawnNotes);
          void wasLimit.then(() => nextModel.onFailed(event));
          void failedHelpers.onEvent(event, wasLimit);
          nextModel.onEvent(event);
          try {
            await lifecycle.handleEvent(event);
          } catch {
            // One event that cannot be handled must not cost the later ones.
          }
          void stopControl.onEvent(event);
          undo.onEvent(event);
          if (event.type === "session.compaction.ended")
            void observeSummary(
              event.data.sessionID,
              event.data.text,
              event.data.native !== undefined,
            );
          if (event.type === "session.shell.started") {
            void observeShellLine(event.data.sessionID);
            void stampSession(event.data.sessionID, false, "person");
          }
        }
      } catch {
        // Event delivery must never break hook delivery.
      }
      if (!signal.aborted) await pause(wait);
    }
  })();
  void nextModel.resume();
  void lookAtResumed().catch(() => undefined);
  return async () => {
    subscription.abort();
    secret?.stop();
    part?.stop();
    asked.stop();
    said.stop();
    nextModel.stop();
    stopRoleAgents();
  };
};

const definition = define({ id: "workit", setup });

export default definition;
