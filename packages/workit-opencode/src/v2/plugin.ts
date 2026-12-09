// Deep subpath on purpose: the package root re-exports the whole schema/effect
// runtime, and only the identity `define` (plus its types) is used here. The
// packed-artifact test proves the bundle stays free of @opencode/* imports.
import { observeBudget } from "./budget";
import { define, type Context } from "@opencode/plugin/promise/plugin";
import {
  TaskStore,
  WorkitCore,
  failure,
  parseAdvertisedOperation,
  type OperationFamily,
} from "@workit-dev/core/src/core";
import { changedSourcesSinceLoad, markSourcesLoaded } from "@workit-dev/core/src/core/boundary";
import { capabilitiesFor, OPENCODE_DESCRIPTOR } from "@workit-dev/core/hooks";
import { executeInitApply, initApplyRuntime } from "../shared/init-apply";
import { sameWorkspace } from "../shared/session";
import { WORKIT_TOOL_CATALOG, workitFamilyOf } from "../shared/tools";
import { nativeWorkerFor, workerCoordinatorFor, type DirectChildren } from "../tools/workit";
import { createContextTool } from "../tools/context";
import { createV2Lifecycle } from "./lifecycle";
import {
  injectAgentContext,
  injectCompactionContext,
  injectHistoryOffer,
  injectModelSwitch,
} from "./injection";
import { checkWriteArgs, evaluateShellPermission } from "./permissions";
import {
  applyApprovalTicket,
  prepareShellApproval,
  settleShellApproval,
  type ApprovalAsks,
} from "./approvals";
import { childSessionId } from "@workit-dev/core/src/host-session";
import { childDenial, childMayInspect, childMayRecord, childTaskMissing } from "./child-identity";
import { observeShellBefore, observeShellResult, type ShellWorkdirs } from "./shell";
import {
  applyShellSession,
  noteShellCall,
  settleShellCall,
  type PendingShells,
} from "./shell-session";
import { injectSkillNudge, observeSkillLoad } from "./skills";
import { installRoleAgents } from "./agents";
import {
  applySpawnModel,
  injectLeadSwitch,
  injectSpawnNotes,
  observeSubagentLimit,
  type SpawnNotes,
  type SwitchNotices,
} from "./spawn-model";
import { createStopControl } from "./stop";
import { registerCommands, registerSkills } from "./registry";
import { pluginSourceFiles } from "../stale-sources";
import { opencodeShellEnv, useOwnedCliInOpencode } from "../cli-path";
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
    return { id, parentID, directory, outcome };
  } catch {
    return null;
  }
};

const resultContent = (value: unknown): { content: string } => ({
  content: JSON.stringify(value, null, 2),
});

/** A child session may run family tools only as a validated running worker of
 * its coordinator; anything else stays denied. */
const workerIdFor = (
  store: TaskStore,
  actor: string,
  parentID: string | undefined,
  directChildren: DirectChildren,
): string | null => {
  if (parentID === undefined) return null;
  const tasks = store.listTasks();
  if (!tasks.ok) return null;
  const matches = tasks.data.flatMap((task) => {
    if (task.status !== "active") return [];
    if (directChildren.get(actor) !== parentID) return [];
    return task.workers.filter(
      (worker) =>
        worker.data.state === "running" &&
        worker.data.session?.kind === "host" &&
        worker.data.session.host === "opencode" &&
        worker.data.session.handle === actor &&
        workerCoordinatorFor(task, worker) === parentID,
    );
  });
  return matches.length === 1 ? matches[0].id : null;
};

const setup = async (ctx: Context): Promise<() => void> => {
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
          }
        : null;
    },
  });
  const contextTool = createContextTool();
  const runFamily = (
    family: OperationFamily,
    input: unknown,
    session: V2Session,
    store: TaskStore,
    workerId: string | null,
    readOnlyChild = false,
  ): unknown => {
    const parsed = parseAdvertisedOperation(family, input, "opencode");
    if (!parsed.ok) return parsed;
    const core = new WorkitCore(store, {
      root,
      caller: { host: "opencode", actor: session.id },
      capabilities: capabilitiesFor(OPENCODE_DESCRIPTOR),
      constraints: [],
      now: () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      workerId,
      ...(readOnlyChild ? { readOnlyChild } : {}),
      nativeWorker: nativeWorkerFor(lifecycle.directChildren, session.id),
    });
    const run = core[family] as unknown as (request: unknown) => unknown;
    return run.call(core, parsed.data);
  };
  await ctx.tool.transform((editor) => {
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
              content: await contextTool.execute(input, { directory: root, sessionID: session.id }),
            };
          const store = new TaskStore(root);
          const workerId = workerIdFor(
            store,
            session.id,
            session.parentID,
            lifecycle.directChildren,
          );
          const family = workitFamilyOf(spec.name);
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
          if (spec.name === "workit_init_apply") {
            // The shared executor already returns the contract JSON; prose
            // checking stays core-side.
            return { content: executeInitApply(input as never, root, initApplyRuntime) };
          }
          return respond(failure("not_found", `unknown Workit tool ${spec.name}`));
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
  await ctx.tool.hook("execute.before", async (event) => {
    // A write naming an approval ticket is refused before it runs (#864).
    checkWriteArgs(event.tool, event.input);
    const budgetEvent = {
      tool: event.tool,
      sessionID: String(event.sessionID),
      input: event.input,
    };
    if (event.tool !== "subagent") observeBudget(root, budgetEvent, lifecycle.directChildren);
    if (event.tool === "shell") {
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
    if (event.tool !== "subagent") return;
    await lifecycle.executeBefore({
      tool: event.tool,
      sessionID: String(event.sessionID),
      id: String(event.id),
      input: event.input,
    });
    applySpawnModel(root, budgetEvent, spawnNotes);
    // Queued only once the launch gate let the spawn through.
    observeBudget(root, budgetEvent, lifecycle.directChildren);
  });
  // Older V2 builds have no shell domain: their shells keep OPENCODE_SESSION_ID only.
  const shellDomain = (ctx as Partial<Context>).shell;
  // Every agent shell runs the owned `workit` (core/cli-locate); a build with no
  // shell domain gets it through this process's env, which its shells inherit.
  if (shellDomain)
    await shellDomain.hook("create.before", async (event) => {
      Object.assign(event.env, opencodeShellEnv({ ...process.env, ...event.env }));
      const shellSession = await applyShellSession(pendingShells, event, async (sessionID) => {
        const known = lifecycle.directChildren.get(sessionID);
        return known ?? (await sessionFacts(ctx, sessionID))?.parentID;
      });
      applyApprovalTicket(approvalAsks, shellSession, event);
    });
  else useOwnedCliInOpencode();
  await ctx.tool.hook("execute.after", async (event) => {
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
  });
  await ctx.permission.hook("evaluate", (event) => {
    evaluateShellPermission(root, event, shellWorkdirs, approvalAsks);
  });
  await ctx.session.hook("context", async (event) => {
    const session = await sessionFacts(ctx, String(event.sessionID));
    injectAgentContext(root, session, lifecycle.directChildren, event.system);
    injectHistoryOffer(root, session, historyOfferSessions, event.system);
    injectSpawnNotes(spawnNotes, String(event.sessionID), event.system);
    if (session && session.parentID === undefined)
      injectLeadSwitch(
        root,
        String(event.sessionID),
        modelKey(event.model),
        switchNotices,
        event.system,
      );
    if (session) injectSkillNudge(root, session, event.messages, event.system);
    if (modelSwitched(sessionModels, String(event.sessionID), modelKey(event.model)))
      injectModelSwitch(root, session, lifecycle.directChildren, event.system);
    if (!staleSourcesWarned) {
      const changed = changedSourcesSinceLoad(sourceMarker);
      if (changed.length > 0) {
        staleSourcesWarned = true;
        (event.system as Array<{ type: "text"; text: string }>).push({
          type: "text",
          text: `<workit-warning>Workit sources changed after plugin load (${changed.map((file) => file.split(/[\\/]/).at(-1)).join(", ")}); restart the session for latest behavior.</workit-warning>`,
        });
      }
    }
  });
  await ctx.session.hook("compaction", (event) => {
    injectCompactionContext(root, String(event.sessionID), event.system);
  });
  const registeredSkills = await registerSkills(ctx as never);
  await registerCommands(ctx as never, registeredSkills);
  const stopControl = createStopControl(root, {
    getSession: (sessionID) => sessionFacts(ctx, sessionID),
    messages: async (sessionID) => await ctx.session.context({ sessionID }),
    resume: (sessionID, text) =>
      ctx.session.synthetic({
        sessionID,
        text,
        delivery: "queue",
        resume: true,
      }),
  });
  const subscription = new AbortController();
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({
        signal: subscription.signal,
      })) {
        await lifecycle.handleEvent(event);
        if (event.type === "session.idle") void stopControl.onIdle(String(event.data.sessionID));
      }
    } catch {
      // Subscription end and abort are normal teardown; event delivery must
      // never break hook delivery.
    }
  })();
  return () => {
    subscription.abort();
    stopRoleAgents();
  };
};

const definition = define({ id: "workit", setup });

export default definition;
