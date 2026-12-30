// What is at work for a session, as OpenCode itself says it: its helpers from the
// session list, its background commands from the shell events and the idle hook.
// No summary has to remember them (docs/specs/after-compaction.md).
import type { Context } from "@opencode/plugin/promise/plugin";
import type { SessionIdleBackground } from "@opencode/plugin/promise/session";
import type { HostWork } from "@workit-dev/core/hooks";
import { childStillRuns, runInProgress } from "./stop";

type Shell = HostWork["shells"][number] & { sessionID: string };
type Info = {
  id?: unknown;
  command?: unknown;
  metadata?: { sessionID?: unknown; callID?: unknown; background?: unknown };
};

const MOST_CALLS = 256;

const helpersOf = async (ctx: Context, parentID: string): Promise<HostWork["helpers"]> => {
  try {
    const { data } = await ctx.session.list({ parentID, limit: 100 });
    return data.map(({ id, agent, title, outcome, time }) => {
      const runs = runInProgress(time) === true && childStillRuns(time, Date.now());
      return {
        id: String(id),
        agent: String(agent ?? "agent"),
        what: title ?? "",
        state: runs ? "running" : (outcome ?? "idle"),
        at: (runs ? time.busy : time.idle) ?? time.updated,
      };
    });
  } catch {
    return [];
  }
};

export const createHostWork = (ctx: Context) => {
  const shells = new Map<string, Shell>();
  /** What the agent said each shell call is for, by call id. */
  const calls = new Map<string, string>();
  return {
    shellCall: (id: string, input: unknown): void => {
      const { description } = (input ?? {}) as { description?: unknown };
      if (typeof description !== "string") return;
      calls.set(id, description);
      if (calls.size > MOST_CALLS) calls.delete(calls.keys().next().value!);
    },
    onEvent: ({ type, data }: { type: string; data?: unknown }): void => {
      if (type === "shell.created") {
        const { id, command, metadata } = (data as { info?: Info }).info ?? {};
        if (typeof id !== "string" || typeof metadata?.sessionID !== "string") return;
        const what = calls.get(String(metadata.callID)) ?? "";
        shells.set(id, { id, command: String(command), what, sessionID: metadata.sessionID });
      } else if (type === "shell.exited" || type === "shell.deleted")
        shells.delete((data as { id: string }).id);
    },
    /** The host's own list at the end of a run: also the commands from before this plugin was loaded. */
    onIdle: (sessionID: string, background: readonly SessionIdleBackground[]): void => {
      const own = background.flatMap((job) =>
        job.kind === "shell" && job.sessionID === sessionID ? [job] : [],
      );
      for (const [id, shell] of shells)
        if (shell.sessionID === sessionID && !own.some(({ shellID }) => shellID === id))
          shells.delete(id);
      for (const { shellID: id, command } of own)
        shells.set(id, { id, command, what: shells.get(id)?.what ?? "", sessionID });
    },
    /** Latest first. A host that does not answer leaves the helpers out. */
    of: async (sessionID: string): Promise<HostWork> => {
      const own = [...shells.values()].filter((shell) => shell.sessionID === sessionID);
      return {
        helpers: await helpersOf(ctx, sessionID),
        shells: own.map(({ id, command, what }) => ({ id, command, what })),
      };
    },
  };
};
