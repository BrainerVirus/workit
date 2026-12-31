// What OpenCode sends the plugin, replayed through its registered hooks and
// event stream. The payloads are the ones opencode 2.6.x recorded: a skill
// call's input is `{ id }`, and a background subagent that runs out of quota
// ends as `session.execution.failed` long after its launch completed.
import { QUOTA } from "@/test/shared/host-limits";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  exhaustedProviders,
  exhaustionFor,
  LIMITS_FILE,
} from "@/packages/workit-core/src/core/model-fallback";
import { stampActivity } from "@/packages/workit-core/src/core/procs-activity";
import { resolveStateDir } from "@/packages/workit-core/src/core/logger";
import { readCatchUp } from "@/packages/workit-core/src/catch-up";
import { FANOUT_TOKEN_FILE } from "@/packages/workit-core/src/hooks/worktree-confine";
import { appendHookObserved, readLedger, summarizeRow } from "@/packages/workit-core/src/ledger";
import definition from "@/packages/workit-opencode/src/v2/plugin";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { LEAD, addOrder, cleanup, standingRepo } from "@/test/workit-core/hooks/standing-fixture";

const CHILD = "ses_child";
const PROMPT = "ROLE: verifier\nVerify PR 12.";
const SONNET = { id: "sonnet", providerID: "claude-agent" };

let home: ConfigHome;
const teardowns: Array<() => void> = [];
const forgetLimits = () => rmSync(path.join(resolveStateDir(), LIMITS_FILE), { force: true });
beforeEach(() => {
  forgetLimits();
  // Whom an earlier test left at work is nobody here.
  rmSync(path.join(resolveStateDir(), "procs"), { recursive: true, force: true });
  home = useConfigHome("workit-oc-events-home-");
  writeFileSync(
    path.join(home.configDir, "workspaces.json"),
    JSON.stringify({
      models: { roles: { verifier: { opencode: ["claude-agent/sonnet", "openai/gpt-5.5"] } } },
    }),
  );
});
afterEach(() => {
  for (const stop of teardowns.splice(0)) stop();
  forgetLimits();
  home.restore();
  cleanup();
});

type Hook = (event: any) => Promise<void> | void;
type Facts = {
  parentID?: string;
  directory?: string;
  agent?: string;
  model?: typeof SONNET & { variant?: string };
  title?: string;
  time?: { created: number; busy?: number; idle?: number };
  /** What it was launched with, where that is not PROMPT. */
  prompt?: string;
};

const until = async (what: string, met: () => boolean): Promise<void> => {
  for (let left = 400; !met(); left--) {
    if (left === 0) throw new Error(`never happened: ${what}`);
    await Bun.sleep(5);
  }
};

let eventCount = 0;

/** The plugin on a fake OpenCode: a lead and its verifier child, both on claude-agent/sonnet. */
const boot = async (root: string, facts: Record<string, Facts> = {}) => {
  const hooks = new Map<string, Hook>();
  const on = (domain: string) => async (name: string, fn: Hook) =>
    void hooks.set(`${domain}.${name}`, fn);
  const registry = { list: () => [], get: () => undefined, add() {}, update() {}, remove() {} };
  const domain = {
    list: async () => ({ data: [] }),
    transform: async (fn: (editor: unknown) => void) => fn(registry),
  };
  const sessions: Record<string, Facts> = {
    [CHILD]: { parentID: LEAD, agent: "workit-verifier", model: SONNET },
    ...facts,
  };
  const sent: Array<{ text: string; metadata: Record<string, unknown> }> = [];
  const host = { send: async (): Promise<void> => {} };
  const events: unknown[] = [];
  const stream = { ends: false };
  let polls = 0;
  const stop = await definition.setup({
    location: { directory: root },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        model: SONNET,
        time: { created: 1 },
        ...sessions[sessionID],
        location: { directory: sessions[sessionID]?.directory ?? root },
      }),
      list: async () => ({
        data: Object.entries(sessions).map(([id, { directory = root, ...own }]) => ({
          id,
          time: { created: 1 },
          ...own,
          location: { directory },
        })),
      }),
      hook: on("session"),
      context: async ({ sessionID }: { sessionID: string }) => [
        {
          type: "user",
          text: `You are a subagent spawned by another session.\n${sessions[sessionID]?.prompt ?? PROMPT}`,
        },
      ],
      synthetic: async (message: (typeof sent)[number]) => {
        sent.push(message);
        await host.send();
      },
    },
    skill: domain,
    command: domain,
    permission: { hook: on("permission") },
    shell: { hook: on("shell") },
    tool: { ...domain, hook: on("tool") },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            if (++polls && stream.ends) {
              stream.ends = false;
              throw new Error("stream reset");
            }
            while (events.length === 0 && !signal.aborted) await Bun.sleep(1);
            return signal.aborted
              ? { done: true, value: undefined }
              : { done: false, value: events.shift() };
          },
        }),
      }),
    },
  } as never);
  if (typeof stop === "function") teardowns.push(stop);
  const context = async (sessionID: string, text = "hello", options = {}, history: any[] = []) => {
    const event = {
      sessionID,
      agent: "build",
      model: SONNET,
      system: [] as Array<{ type: string; text: string }>,
      messages: [...history, { role: "user", content: [{ type: "text", text }] }],
      tools: {},
      options,
    };
    await hooks.get("session.context")!(event);
    return event.system.map((part) => part.text).join("\n");
  };
  return {
    sessions,
    sent,
    host,
    stream,
    events,
    context,
    emit: async (type: string, data: Record<string, unknown>) => {
      const before = polls;
      events.push({ id: `evt_${++eventCount}`, type, durable: { version: 1 }, data });
      await until(`${type} is read`, () => polls > before);
    },
    /** The environment a shell of `sessionID` gets. */
    shell: async (sessionID: string, command: string) => {
      const env: Record<string, string> = {};
      await hooks.get("tool.execute.before")!({
        tool: "shell",
        sessionID,
        id: "toolu_3",
        input: { command },
      });
      await hooks.get("shell.create.before")!({ command, env });
      return env;
    },
    before: async (tool: string, sessionID: string, input: Record<string, unknown>) => {
      await hooks.get("tool.execute.before")!({ tool, sessionID, id: "toolu_1", input });
      return input;
    },
    failed: (sessionID: string, input: Record<string, unknown>, error: unknown) =>
      hooks.get("tool.execute.after")!({
        tool: "subagent",
        sessionID,
        id: "toolu_1",
        input,
        status: "error",
        error,
      }),
    after: (sessionID: string) =>
      hooks.get("tool.execute.after")!({
        tool: "read",
        sessionID,
        id: "toolu_2",
        input: { path: "a.txt" },
        status: "completed",
        result: { content: "a" },
      }),
  };
};

test("Given a skill call as the host sends it, When it runs, Then the load is recorded", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root);
  await plugin.before("skill", LEAD, { id: "workit-shape" });
  await plugin.before("skill", LEAD, { id: "frontend-design" });
  const ledger = readLedger(root);
  const rows = ledger.ok ? ledger.value.rows.filter((row) => row.type === "skill.loaded") : [];
  expect(rows.map((row) => [row.skill, row.actor.host, row.actor.session])).toEqual([
    ["workit-shape", "opencode", LEAD],
  ]);
  expect(summarizeRow(rows[0]).summary).toBe("workit-shape (tool)");
  const ask = "let's brainstorm the cache";
  expect(await plugin.context(LEAD, ask)).not.toContain("looks like workit-shape work");
  expect(await plugin.context("ses_other", ask)).not.toContain("looks like workit-shape work");
});

test("Given runs of a lead and its child, When the host says they start and end, Then each is stamped under the lead for the idle rule", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root);
  const dir = path.join(resolveStateDir(), "procs", "idle", "sessions", LEAD);
  const stamp = (agent: string) => {
    const file = path.join(dir, agent);
    return existsSync(file) ? readFileSync(file, "utf8").split(" ").slice(0, 2) : [];
  };
  const child = `a-${CHILD}`;
  await plugin.emit("session.execution.started", { sessionID: LEAD });
  await plugin.emit("session.execution.started", { sessionID: CHILD });
  await until("both run", () => stamp("lead")[0] === "busy" && stamp(child)[0] === "busy");
  // The pid is the server's: after a restart the stamp of a run it cut off does not count.
  expect(stamp(child)[1]).toBe(String(process.pid));
  await plugin.emit("session.execution.succeeded", { sessionID: LEAD });
  await until("the lead is idle", () => stamp("lead")[0] === "idle");
  expect(stamp(child)[0]).toBe("busy");
  await plugin.emit("session.execution.interrupted", { sessionID: CHILD });
  await until("the child is idle", () => stamp(child)[0] === "idle");
  await plugin.before("read", LEAD, { path: "a.txt" });
  await until("a tool call is a run", () => stamp("lead")[0] === "busy");
});

test("Given a subagent of a subagent, When it runs, Then its stamp and the servers its shell starts are its lead's", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, { ses_grandchild: { parentID: CHILD } });
  const dir = path.join(resolveStateDir(), "procs", "idle", "sessions");
  await plugin.emit("session.execution.started", { sessionID: "ses_grandchild" });
  const stamp = path.join(dir, LEAD, "a-ses_grandchild");
  await until("it is stamped", () => existsSync(path.join(dir, CHILD)) || existsSync(stamp));
  expect(existsSync(stamp)).toBe(true);
  expect(existsSync(path.join(dir, CHILD))).toBe(false);
  const env = await plugin.shell("ses_grandchild", "true");
  expect(env.WORKIT_SESSION_ID).toBe(`${LEAD}:${CHILD}:ses_grandchild`);
});

test("Given a background command of a session, When the turn is over, Then the session is at work until the command ends", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root);
  const file = path.join(resolveStateDir(), "procs", "idle", "sessions", LEAD, "a-sh_1");
  await plugin.emit("shell.created", { info: { id: "sh_1", metadata: { sessionID: LEAD } } });
  await until("it is stamped", () => existsSync(file));
  expect(readFileSync(file, "utf8")).toStartWith(`busy ${process.pid} `);
  await plugin.emit("shell.exited", { id: "sh_1", status: "exited" });
  await until("it is over", () => !existsSync(file));
});

/** The failed helpers that the catch-up of the lead shows. */
const troubleIn = (root: string) => {
  const read = readCatchUp(root, { session: LEAD, env: process.env, running: () => [], stops: [] });
  if (!read.ok) throw new Error(read.error);
  return read.value.trouble.map(({ kind, title, reason, branch }) => [kind, title, reason, branch]);
};
const BROKE = { type: "provider.invalid-request", message: "the model failed" };

test("Given a helper whose run fails, Then the catch-up has its title and why and the lead gets no second word; When it runs again, Then it is gone", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, { [CHILD]: { parentID: LEAD, title: "Fix the sail" } });
  const shown = [["helper", "Fix the sail", "the model failed", null]];
  await plugin.emit("session.execution.failed", { sessionID: CHILD, error: BROKE });
  await until("it shows", () => troubleIn(root).length > 0);
  expect(troubleIn(root)).toEqual(shown);
  expect(await plugin.context(LEAD)).not.toContain("the model failed");
  expect(plugin.sent).toEqual([]);
  // The lead's own run is not the helper's.
  await plugin.emit("session.execution.started", { sessionID: LEAD });
  await plugin.emit("session.step.started", { sessionID: LEAD });
  await plugin.emit("session.execution.started", { sessionID: CHILD });
  await until("it is gone", () => troubleIn(root).length === 0);
  // A failure and a start at once are handled in their order.
  await plugin.emit("session.execution.failed", { sessionID: CHILD, error: BROKE });
  await plugin.emit("session.execution.started", { sessionID: CHILD });
  await plugin.emit("session.execution.failed", { sessionID: CHILD, error: BROKE });
  await until("it failed three times", () => failedRows(root) === 3);
  expect(troubleIn(root)).toEqual(shown);
});

const failedRows = (root: string): number => {
  const ledger = readLedger(root);
  return ledger.ok ? ledger.value.rows.filter(({ type }) => type === "helper.failed").length : 0;
};

test("Given a helper that failed in a worktree, When a new one starts there, Then it is gone; one that was at work beside it, or works elsewhere, changes nothing", async () => {
  const { root } = standingRepo();
  const tree = path.join(root, "tree");
  const made = spawnSync("git", ["worktree", "add", "-q", "-b", "fix/sail", tree], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(made.status, made.stderr).toBe(0);
  writeFileSync(path.join(root, ".git", "worktrees", "tree", FANOUT_TOKEN_FILE), "t");
  const prompt = `WORKTREE: ${tree}\nGo.`;
  const at = (created: number) => ({ parentID: LEAD, time: { created } });
  const plugin = await boot(root, {
    [CHILD]: { ...at(1), title: "Fix the sail", prompt },
    ses_beside: { ...at(2), title: "Fix the sail", prompt },
    ses_elsewhere: { ...at(Date.now() + 60_000), title: "Read the docs" },
    ses_new: { ...at(Date.now() + 60_000), title: "Sail, second try", prompt },
    ses_last: { ...at(1), title: "Paint the hull" },
  });
  await plugin.emit("session.execution.failed", { sessionID: CHILD, error: BROKE });
  await until("it shows", () => troubleIn(root).length > 0);
  expect(troubleIn(root)).toEqual([["helper", "Fix the sail", "the model failed", "fix/sail"]]);
  for (const sessionID of ["ses_beside", "ses_elsewhere"])
    await plugin.emit("session.step.started", { sessionID });
  // What comes after them in the queue shows that they are through.
  await plugin.emit("session.execution.failed", { sessionID: "ses_last", error: BROKE });
  await until("the last one shows", () => failedRows(root) === 2);
  expect(troubleIn(root)).toHaveLength(2);
  await plugin.emit("session.step.started", { sessionID: "ses_new" });
  await until("it is taken up", () => troubleIn(root).length === 1);
  expect(troubleIn(root)[0][1]).toBe("Paint the hull");
});

test("Given helpers of one title, Then a new one takes up one failure, once, however often its steps are seen; one without a message shows with no reason", async () => {
  const { root } = standingRepo();
  const facts = (created: number) => ({ parentID: LEAD, title: "Review it", time: { created } });
  const helpers = {
    [CHILD]: facts(1),
    ses_b: facts(2),
    ses_c: facts(3),
    ses_new: facts(Date.now() + 60_000),
  };
  const plugin = await boot(root, helpers);
  await plugin.emit("session.execution.failed", { sessionID: CHILD, error: BROKE });
  await plugin.emit("session.execution.failed", { sessionID: "ses_b", error: { type: "x" } });
  await plugin.emit("session.execution.failed", { sessionID: "ses_c" });
  await until("all show", () => troubleIn(root).length === 3);
  expect(
    troubleIn(root)
      .map(([, , reason]) => reason)
      .toSorted((a, b) => String(a).localeCompare(String(b))),
  ).toEqual(["", "", "the model failed"]);
  await plugin.emit("session.step.started", { sessionID: "ses_new" });
  await until("one is taken up", () => troubleIn(root).length === 2);
  // Another instance of the plugin, as after a reload, sees its next step.
  const second = await boot(root, helpers);
  await second.emit("session.step.started", { sessionID: "ses_new" });
  await second.emit("session.execution.started", { sessionID: CHILD });
  await until("the first goes on", () => troubleIn(root).length < 2);
  expect(troubleIn(root)).toHaveLength(1);
});

test("Given two helpers at work, When one is stopped or removed, Then only the other runs and nothing failed; When it goes on, or a new server resumes it, Then it is back", async () => {
  const { root } = standingRepo();
  const tree = (slice: string) => {
    const dir = path.join(root, slice);
    const made = spawnSync("git", ["worktree", "add", "-q", "-b", `fix/${slice}`, dir], {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(made.status, made.stderr).toBe(0);
    writeFileSync(path.join(root, ".git", "worktrees", slice, FANOUT_TOKEN_FILE), "t");
    appendHookObserved(root, {
      type: "fanout.worktree.created",
      branch: `fix/${slice}`,
      slice,
      path: dir,
      actor: { host: "opencode", session: LEAD, agentId: null },
    });
    return { parentID: LEAD, title: slice, prompt: `WORKTREE: ${dir}\nGo.` };
  };
  const plugin = await boot(root, { ses_a: tree("sail"), ses_b: tree("hull") });
  const now = () => {
    const read = readCatchUp(root, {
      session: LEAD,
      env: process.env,
      running: () => [],
      stops: [],
    });
    if (!read.ok) throw new Error(read.error);
    expect(read.value.trouble).toEqual([]);
    return read.value.running.map(({ name, helper }) => `${name} ${helper}`).toSorted();
  };
  const both = ["hull ses_b", "sail ses_a"];
  // The first step comes only with the model's first words, so the start alone has to do.
  const run = (sessionID: string) => plugin.emit("session.execution.started", { sessionID });
  await run("ses_a");
  await run("ses_b");
  await until("both run", () => now().join() === both.join());
  await plugin.emit("session.execution.interrupted", { sessionID: "ses_a", reason: "user" });
  await until("one is left", () => now().join() === "hull ses_b");
  await run("ses_a");
  await until("it goes on", () => now().join() === both.join());
  // The host takes a removed session away right after it stopped it.
  delete plugin.sessions.ses_b;
  await plugin.emit("session.execution.interrupted", { sessionID: "ses_b", reason: "user" });
  await plugin.emit("session.deleted", { sessionID: "ses_b" });
  await until("the other is left", () => now().join() === "sail ses_a");
  // Its server was killed. The next one goes on with it before a plugin is there to hear it.
  const server = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    stdio: "ignore",
  });
  const cutOff = { session: LEAD, agent: "ses_a", busy: true };
  stampActivity(process.env, { ...cutOff, pid: server.pid! });
  server.kill("SIGKILL");
  await once(server, "exit");
  expect(now()).toEqual([]);
  const old = { ...plugin.sessions.ses_a, time: { created: 1, busy: 2 } };
  await boot(root, { ses_a: old });
  await Bun.sleep(50);
  expect(now()).toEqual([]);
  await boot(root, { ses_a: { ...old, time: { created: 1, busy: Date.now() } } });
  await until("it is at work again", () => now().join() === "sail ses_a");
});

test("Given a helper that ends by itself, Then it is not at work and did not fail; When a command or a helper of its own goes on, or it is sent on, Then it is", async () => {
  const { root } = standingRepo();
  const write = (type: string, session: string, more = {}) =>
    appendHookObserved(root, {
      type,
      branch: "fix/sail",
      actor: { host: "opencode", session, agentId: null },
      ...more,
    });
  write("fanout.worktree.created", LEAD, { slice: "sail", path: root });
  write("commit.recorded", `${LEAD}:ses_a`, { subject: "a" });
  const facts = {
    ses_a: { parentID: LEAD, title: "Sail", prompt: "Go." },
    ses_own: { parentID: "ses_a", title: "Look", prompt: "Look." },
  };
  const plugin = await boot(root, facts);
  const runs = () => {
    const options = { session: LEAD, env: process.env, running: () => [], stops: [] };
    const read = readCatchUp(root, options);
    if (!read.ok) throw new Error(read.error);
    expect(read.value.trouble).toEqual([]);
    return read.value.running.length;
  };
  const start = (sessionID: string) => plugin.emit("session.execution.started", { sessionID });
  const end = (sessionID: string) => plugin.emit("session.execution.succeeded", { sessionID });
  const stamp = path.join(resolveStateDir(), "procs", "idle", "sessions", LEAD, "a-ses_a");
  const isIdle = () => readFileSync(stamp, "utf8").startsWith("idle");
  await start("ses_a");
  await until("it runs", () => existsSync(stamp) && !isIdle());
  await end("ses_a");
  await until("it is done", () => runs() === 0);
  await start("ses_a");
  await until("it was sent on", () => runs() === 1);
  // Its own command and its own helper outlive its run.
  const info = { id: "sh_1", metadata: { sessionID: "ses_a" } };
  await plugin.emit("shell.created", { info });
  await start("ses_own");
  await until("both began", () => existsSync(`${stamp}+sh_1`) && existsSync(`${stamp}+ses_own`));
  await end("ses_a");
  await until("its own run is over", isIdle);
  expect(runs()).toBe(1);
  await end("ses_own");
  await until("its helper is done", () => !existsSync(`${stamp}+ses_own`));
  expect(runs()).toBe(1);
  // Another instance of the plugin, as after a reload, did not see the command begin.
  const next = await boot(root, facts);
  await next.emit("shell.exited", { id: "sh_1", status: "exited" });
  await until("nothing of it goes on", () => runs() === 0);
});

test("Given a run that is over before its start is recorded, or before a new server looks, Then the helper is not at work", async () => {
  const { root } = standingRepo();
  const branch = "fix/sail";
  const actor = { host: "opencode", session: LEAD, agentId: null };
  appendHookObserved(root, { type: "fanout.worktree.created", branch, path: root, actor });
  const began = Date.now() - 60_000;
  const helper = { ...actor, agentId: "ses_a" };
  const stamp = path.join(resolveStateDir(), "procs", "idle", "sessions", LEAD, "a-ses_a");
  stampActivity(process.env, { session: LEAD, agent: "ses_a", busy: false, pid: 0 });
  await Bun.sleep(5);
  const row = { type: "helper.started", helper: "ses_a", branch, actor: helper };
  const runs = () => {
    const options = { session: LEAD, env: process.env, running: () => [], stops: [] };
    const read = readCatchUp(root, options);
    return read.ok ? read.value.running.length : -1;
  };
  appendHookObserved(root, { ...row, began });
  expect(runs()).toBe(0);
  // The host's list still shows the run.
  await boot(root, { ses_a: { parentID: LEAD, time: { created: 1, busy: began + 59_000 } } });
  await Bun.sleep(50);
  expect(readFileSync(stamp, "utf8")).toStartWith("idle");
  // Without its time the start is newer than the stamp: in doubt it shows.
  appendHookObserved(root, row);
  expect(runs()).toBe(1);
});

test("Given a helper launched without a WORKTREE line, When it is stopped, goes on or is removed, Then the catch-up follows it by its steps", async () => {
  const { root } = standingRepo();
  const write = (type: string, session: string, more = {}) =>
    appendHookObserved(root, {
      type,
      branch: "fix/sail",
      actor: { host: "opencode", session, agentId: null },
      ...more,
    });
  write("fanout.worktree.created", LEAD, { slice: "sail", path: root });
  write("commit.recorded", `${LEAD}:ses_a`, { subject: "a" });
  const plugin = await boot(root, { ses_a: { parentID: LEAD, title: "Sail", prompt: "Go." } });
  const runs = () => {
    const options = { session: LEAD, env: process.env, running: () => [], stops: [] };
    const read = readCatchUp(root, options);
    if (!read.ok) throw new Error(read.error);
    return read.value.running.length;
  };
  const start = () => plugin.emit("session.execution.started", { sessionID: "ses_a" });
  const stop = () =>
    plugin.emit("session.execution.interrupted", { sessionID: "ses_a", reason: "user" });
  await start();
  await stop();
  await until("it is stopped", () => runs() === 0);
  await start();
  await until("it goes on", () => runs() === 1);
  await stop();
  await until("it is stopped again", () => runs() === 0);
  // Another instance knows it only from its start, before the first step.
  const next = await boot(root, { ses_a: { parentID: LEAD, title: "Sail", prompt: "Go." } });
  await next.emit("session.execution.started", { sessionID: "ses_a" });
  await until("its host says busy", () => runs() === 1);
  await Bun.sleep(20);
  delete next.sessions.ses_a;
  await next.emit("session.execution.interrupted", { sessionID: "ses_a", reason: "user" });
  await until("it is removed", () => runs() === 0);
});

test("Given a stop on purpose, a usage limit, or the lead's own failure, Then no helper shows as failed", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root, { ses_last: { parentID: LEAD, title: "Paint the hull" } });
  for (const reason of ["user", "shutdown", "superseded"])
    await plugin.emit("session.execution.interrupted", { sessionID: CHILD, reason });
  await plugin.emit("session.execution.failed", { sessionID: CHILD, error: QUOTA });
  await plugin.emit("session.execution.failed", { sessionID: LEAD, error: BROKE });
  await plugin.emit("session.execution.failed", { sessionID: "ses_last", error: BROKE });
  await until("the last one shows", () => failedRows(root) > 0);
  expect(troubleIn(root).map(([, title]) => title)).toEqual(["Paint the hull"]);
});

const verifier = () => ({ agent: "workit-verifier", description: "verify", prompt: PROMPT });

test("Given a background worker that dies of a usage limit, When its failure arrives, Then the limit is stored with its reset, the next launch of the role takes the next candidate, and the lead is told once", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root);
  // The role agent already runs on the first candidate.
  expect(await plugin.before("subagent", LEAD, verifier())).not.toHaveProperty("model");
  await plugin.emit("session.execution.failed", { sessionID: CHILD, error: QUOTA });
  await until("the limit is recorded", () => exhaustedProviders().length > 0);

  const [limit] = exhaustedProviders();
  expect(limit.provider).toBe("claude-agent");
  const reset = new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/Santiago",
    hour: "2-digit",
    minute: "2-digit",
  });
  expect(reset.format(new Date(limit.until))).toBe("19:00");
  expect(await plugin.before("subagent", LEAD, verifier())).toHaveProperty(
    "model",
    "openai/gpt-5.5",
  );
  const told = await plugin.context(LEAD);
  expect(told).toContain("subagent workit-verifier died on a usage limit (You've hit your weekly");
  expect(told).toContain("Re-dispatch it once with the same prompt");
  expect(await plugin.context(LEAD)).not.toContain("died on a usage limit");

  // The re-dispatched worker, launched with the same prompt, dies too.
  await plugin.emit("session.execution.failed", { sessionID: CHILD, error: QUOTA });
  await Bun.sleep(20);
  expect(await plugin.context(LEAD)).toContain("do not re-dispatch it again");
});

test("Given a quota error whose text names no reset, When it arrives, Then the wait the host gives is the reset", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root);
  const from = Date.now();
  await plugin.emit("session.execution.failed", {
    sessionID: CHILD,
    error: { type: "provider.quota", message: "Out of credits", retryAfterMs: 7_200_000 },
  });
  await until("the limit is recorded", () => exhaustedProviders().length > 0);
  const wait = Date.parse(exhaustedProviders()[0].until) - from;
  expect(wait).toBeGreaterThanOrEqual(7_200_000);
  expect(wait).toBeLessThan(7_260_000);
});

test("Given a crash, a short rate limit, another checkout's child or a success, When it arrives, Then no limit is stored", async () => {
  const { root, slice } = standingRepo();
  const plugin = await boot(root, { ses_far: { parentID: LEAD, directory: slice, model: SONNET } });
  const failures: Array<[string, unknown]> = [
    [CHILD, { type: "unknown", message: "Claude Code process exited with code 143" }],
    [CHILD, { type: "provider.rate-limit", message: "429 slow down", retryAfterMs: 2_000 }],
    ["ses_far", QUOTA],
  ];
  for (const [sessionID, error] of failures)
    await plugin.emit("session.execution.failed", { sessionID, error });
  await plugin.emit("session.execution.succeeded", { sessionID: CHILD });
  await Bun.sleep(50);
  expect(exhaustedProviders()).toEqual([]);
});

test("Given a context send the host has not answered, When more steps come, Then no miss is counted and it is sent once; once accepted, a message no request shows is sent again", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root);
  const step = () => plugin.context(CHILD, "hello", { claudeCodeInstructions: "x" });
  await step();
  addOrder(root, "close every browser tab");
  let accept = () => {};
  plugin.host.send = () => new Promise((resolve) => (accept = resolve));
  const first = plugin.after(CHILD);
  await until("the update is sent", () => plugin.sent.length > 0);
  for (let request = 0; request < 3; request++) await step();
  plugin.host.send = async () => {};
  await plugin.after(CHILD);
  expect(plugin.sent).toHaveLength(1);

  accept();
  await first;
  await step();
  await plugin.after(CHILD);
  expect(plugin.sent).toHaveLength(1);
  await step();
  await plugin.after(CHILD);
  expect(plugin.sent).toHaveLength(2);
});

test("Given a Sonnet-only limit on claude-agent, When a Sonnet worker dies of it, Then only Sonnet is out: Opus on the same provider still runs", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root);
  await plugin.emit("session.execution.failed", {
    sessionID: CHILD,
    error: { ...QUOTA, message: "You've hit your Sonnet limit · resets 7pm (America/Santiago)" },
  });
  await until("the limit is recorded", () => exhaustedProviders().length > 0);
  expect(exhaustedProviders().map((one) => one.provider)).toEqual(["claude-agent/sonnet"]);
  expect(exhaustionFor("claude-agent/sonnet", "opencode")).not.toBeNull();
  expect(exhaustionFor("claude-agent/opus", "opencode")).toBeNull();
});

const notesIn = (text: string) => text.split("died on a usage limit").length - 1;

test.each(["event first", "call first"])(
  "Given one death reported by the child's event and by the failed call (%s), When the lead goes on, Then it reads one note; the re-dispatched worker's death is a second one",
  async (order) => {
    const { root } = standingRepo();
    const plugin = await boot(root);
    const byEvent = async () => {
      await plugin.emit("session.execution.failed", { sessionID: CHILD, error: QUOTA });
      await Bun.sleep(30);
    };
    const byCall = async () => plugin.failed(LEAD, verifier(), QUOTA);
    const reports = order === "event first" ? [byEvent, byCall] : [byCall, byEvent];
    for (const report of reports) await report();
    const told = await plugin.context(LEAD);
    expect(notesIn(told)).toBe(1);
    expect(told).toContain("Re-dispatch it once with the same prompt");
    await byEvent();
    const again = await plugin.context(LEAD);
    expect(notesIn(again)).toBe(1);
    expect(again).toContain("do not re-dispatch it again");
  },
);

test("Given a quota error with a very long text, When the lead is told, Then the note quotes about 300 characters of it", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root);
  await plugin.emit("session.execution.failed", {
    sessionID: CHILD,
    error: { ...QUOTA, message: "x".repeat(30_000) },
  });
  await Bun.sleep(30);
  const told = await plugin.context(LEAD);
  expect(notesIn(told)).toBe(1);
  expect(/x+…?/.exec(told.slice(told.indexOf("(x")))![0].length).toBe(300);
});

test("Given an event no handler can read, and then a stream that breaks, When a worker dies after each, Then both deaths are still seen", async () => {
  const { root } = standingRepo();
  const plugin = await boot(root);
  const seen = async (what: string) => {
    await plugin.emit("session.execution.failed", { sessionID: CHILD, error: QUOTA });
    await until(what, () => exhaustedProviders().length > 0);
    forgetLimits();
  };
  plugin.events.push({
    type: "session.created",
    get data() {
      throw new Error("unreadable");
    },
  });
  await seen("the death after the unreadable event");
  plugin.stream.ends = true;
  // The open read ends with this event; the next one meets the broken stream.
  await plugin.emit("session.execution.started", { sessionID: CHILD });
  await until("the stream breaks", () => !plugin.stream.ends);
  await seen("the death after the stream broke");
});

test("Given a repository Workit does not manage, When OpenCode runs in it with the plugin, Then nothing appears under .git/workit", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "workit-oc-plain-"));
  try {
    spawnSync("git", ["init", "-q", "-b", "main", root], { timeout: 10_000 });
    const plugin = await boot(root);
    await plugin.context(LEAD);
    await plugin.context(CHILD);
    await plugin.before("shell", LEAD, { command: "git status" });
    await plugin.before("subagent", LEAD, { agent: "general", description: "Look", prompt: "Go." });
    await plugin.after(LEAD);
    await plugin.before("read", CHILD, { path: "a.txt" });
    await plugin.after(CHILD);
    for (const type of ["started", "succeeded", "failed"])
      for (const sessionID of [CHILD, LEAD])
        await plugin.emit(`session.execution.${type}`, { sessionID });
    await plugin.emit("session.deleted", { sessionID: CHILD });
    await Bun.sleep(30);
    expect(existsSync(path.join(root, ".git", "workit"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Given a helper that starts in a worktree, When the host names its agent, model and variant, Then its row holds role, tier, model and effort; what is not named is left out", async () => {
  const { root } = standingRepo();
  const tree = path.join(root, "tree");
  const made = spawnSync("git", ["worktree", "add", "-q", "-b", "fix/model", tree], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(made.status, made.stderr).toBe(0);
  writeFileSync(path.join(root, ".git", "worktrees", "tree", FANOUT_TOKEN_FILE), "t");
  const loose = path.join(root, "loose");
  const cut = spawnSync("git", ["worktree", "add", "-q", "--detach", loose], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(cut.status, cut.stderr).toBe(0);
  writeFileSync(path.join(root, ".git", "worktrees", "loose", FANOUT_TOKEN_FILE), "t");
  const inTree = (tier: string) => `${tier}WORKTREE: ${tree}\nGo.`;
  const time = { created: 1, busy: Date.now() };
  const plugin = await boot(root, {
    ses_a: {
      parentID: LEAD,
      agent: "workit-implementer",
      model: { providerID: "claude-agent", id: "opus", variant: "medium" },
      prompt: inTree("TIER: hard\n"),
      time,
    },
    ses_b: {
      parentID: LEAD,
      agent: "workit-implementer",
      model: { providerID: "local", id: "plain", variant: "default" },
      prompt: inTree(""),
      time,
    },
    ses_c: {
      parentID: LEAD,
      agent: "workit-reviewer",
      prompt: `WORKTREE: ${loose}\nGo.`,
      time,
    },
  });
  const row = (helper: string) => {
    const read = readLedger(root);
    if (!read.ok) throw new Error(read.error);
    return read.value.rows.find((one) => one.type === "helper.started" && one.helper === helper);
  };
  for (const id of ["ses_a", "ses_b"]) {
    await plugin.emit("session.execution.started", { sessionID: id });
    await until("its start is recorded", () => row(id) !== undefined);
  }
  expect(row("ses_a")).toMatchObject({
    role: "implementer",
    tier: "hard",
    model: "claude-agent/opus",
    effort: "medium",
  });
  expect(row("ses_b")).toMatchObject({ role: "implementer", model: "local/plain" });
  // A reviewer's worktree is on no branch: the row says where it is.
  await plugin.emit("session.execution.started", { sessionID: "ses_c" });
  await until("its start is recorded", () => row("ses_c") !== undefined);
  expect(row("ses_c")).toMatchObject({ branch: null, worktree: loose });
  expect(row("ses_b")).not.toHaveProperty("tier");
  expect(row("ses_b")).not.toHaveProperty("effort");
});
