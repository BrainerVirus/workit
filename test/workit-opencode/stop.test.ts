// OpenCode stop control: a main session whose run succeeds with a provable
// unmet obligation gets one synthetic message that resumes it; the run that
// message starts, a child session, a question or another checkout stop freely.
// The events go through the registered plugin's own subscription.
import { afterAll, afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { endAway, setAway } from "@/packages/workit-core/src/catch-up-away";
import { HANDOFF_SPOOL_DIR } from "@/packages/workit-core/src/hooks/handoff-spool";
import { appendHookObserved, appendObserved } from "@/packages/workit-core/src/ledger";
import { settleAsk, waitingForPerson } from "@/packages/workit-core/src/needs-you";
import definition from "@/packages/workit-opencode/src/v2/plugin";
import { lastAssistantText } from "@/packages/workit-opencode/src/v2/stop";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { tempRoot } from "@/test/workit-core/hooks/hook-fixtures";

// Real git repositories: the slowest test took 8 s on a busy machine.
setDefaultTimeout(30_000);

const roots: string[] = [];
const teardowns: Array<() => void> = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

let home: ConfigHome;
beforeEach(() => {
  home = useConfigHome("workit-oc-stop-home-");
  writeFileSync(
    path.join(home.configDir, "config.json"),
    JSON.stringify({
      branchPolicy: { preset: "custom", allowed: ["feature/*"], protected: ["main"] },
    }),
  );
});
afterEach(() => {
  for (const stop of teardowns.splice(0)) stop();
  home.restore();
});

const git = (cwd: string, ...args: string[]) => {
  const run = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
};

/** An unpushed commit of `file`, recorded by each of `sessions`. */
const commit = (root: string, file: string, sessions: string[]) => {
  writeFileSync(path.join(root, file), "a\n");
  git(root, "add", file);
  git(root, "commit", "-q", "-m", `feat: ${file}`);
  const sha = git(root, "rev-parse", "HEAD");
  for (const session of sessions)
    appendHookObserved(root, {
      type: "commit.recorded",
      actor: { host: "opencode", session, agentId: null },
      branch: "feature/x",
      head: sha,
      sha,
      session,
      agentId: null,
      subject: `feat: ${file}`,
      files: [file],
      fileCount: 1,
    });
};

/** feature/x with one unpushed commit of each session, in a workspace with this endpoint. */
const repo = (endpoint = "pr") => {
  const parent = tempRoot("workit-oc-stop-");
  roots.push(parent);
  const root = path.join(parent, "work");
  const origin = path.join(parent, "origin.git");
  git(parent, "init", "-q", "--bare", "-b", "main", origin);
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-q", "--allow-empty", "-m", "init");
  git(root, "remote", "add", "origin", origin);
  git(root, "push", "-q", "origin", "main");
  git(root, "checkout", "-q", "-b", "feature/x");
  mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  writeFileSync(
    path.join(home.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${parent.replaceAll("\\", "/")}/**`,
          vcs: { provider: "github", account: "octo" },
          autonomy: { push: true, pr: true, merge: true },
          defaultEndpoint: endpoint,
        },
      ],
    }),
  );
  // Every session below recorded the commit, so each one's stop would owe a
  // push: only the session checks tell them apart.
  commit(root, "a.txt", SESSIONS);
  return root;
};

const SESSIONS = [
  "ses_main",
  "ses_twin",
  "ses_child",
  "ses_elsewhere",
  "ses_interrupted",
  "ses_failed",
  "ses_running",
  "ses_retried",
];

const assistant = (text: string) => ({
  type: "assistant",
  content: [
    { type: "reasoning", text: "thinking" },
    { type: "text", text },
  ],
});

test("the last assistant message's text parts are read, tool steps skipped", () => {
  expect(
    lastAssistantText([assistant("first"), { type: "user", content: [] }, assistant("last")]),
  ).toBe("last");
  expect(lastAssistantText([{ type: "user", content: [{ type: "text", text: "hi" }] }])).toBeNull();
});

type Facts = {
  parentID?: string;
  directory?: string;
  outcome?: "succeeded" | "failed" | "interrupted";
  time?: { created?: number; updated?: number; busy?: number; idle?: number };
};

/** The log position of a session's events: the host counts it, so every plugin instance sees the same. */
let seq = 0;

/** `instances` plugins on one fake OpenCode that streams the same events to each. */
const boot = async (root: string, sessions: Record<string, Facts>, instances = 1) => {
  const noop = async () => {};
  const registry = { list: () => [], get: () => undefined, add() {}, update() {}, remove() {} };
  const domain = {
    list: async () => ({ data: [] }),
    transform: async (fn: (editor: unknown) => void) => fn(registry),
    hook: noop,
  };
  const host = {
    last: "Committed the change.",
    /** Messages before the last one. */
    earlier: [] as unknown[],
    down: false,
    onRead: () => {},
  };
  const resumed: Array<{ sessionID: string; text: string; delivery: string; resume: boolean }> = [];
  const queues: unknown[][] = [];
  const context = {
    location: { directory: root },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        if (host.down) throw new Error("down");
        const { directory = root, ...facts } = sessions[sessionID];
        return { id: sessionID, ...facts, location: { directory } };
      },
      list: async ({ parentID }: { parentID: string }) => ({
        data: Object.entries(sessions)
          .filter(([, facts]) => facts.parentID === parentID)
          .map(([id, facts]) => ({ id, time: {}, ...facts })),
        cursor: {},
      }),
      hook: noop,
      context: async () => {
        host.onRead();
        return [...host.earlier, assistant(host.last)];
      },
      synthetic: async (message: (typeof resumed)[number]) => void resumed.push(message),
    },
    skill: domain,
    command: domain,
    permission: domain,
    shell: domain,
    tool: domain,
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => {
        const events: unknown[] = [];
        queues.push(events);
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              while (events.length === 0 && !signal.aborted) await Bun.sleep(1);
              return signal.aborted
                ? { done: true, value: undefined }
                : { done: false, value: events.shift() };
            },
          }),
        };
      },
    },
  };
  for (let instance = 0; instance < instances; instance++) {
    const stop = await definition.setup(context as never);
    if (typeof stop === "function") teardowns.push(stop);
  }
  /** The end of a run as the host publishes it, and time for the plugin to judge it. */
  const ended = async (sessionID: string, outcome = "succeeded", data = {}) => {
    const before = resumed.length;
    const event = {
      id: `evt_${++seq}`,
      type: `session.execution.${outcome}`,
      durable: { aggregateID: sessionID, seq, version: 1 },
      data: { sessionID, ...data },
    };
    for (const events of queues) events.push(event);
    for (let left = 60; left > 0 && resumed.length === before; left--) await Bun.sleep(5);
    // Another instance may still be judging the same event.
    if (instances > 1) await Bun.sleep(100);
    return resumed.slice(before).map((message) => message.sessionID);
  };
  return { host, resumed, ended };
};

test("Given a lead run that succeeds with an unpushed commit under endpoint pr, When session.execution.succeeded arrives, Then one synthetic message resumes it; its second event, a child, another checkout, a later run in progress, or a question do not", async () => {
  const root = repo();
  const done: Facts = { outcome: "succeeded" };
  const plugin = await boot(root, {
    ses_main: done,
    ses_twin: done,
    ses_child: { ...done, parentID: "ses_main" },
    ses_elsewhere: { ...done, directory: path.dirname(root) },
    ses_running: { ...done, time: { busy: 30, idle: 20 } },
  });
  expect(await plugin.ended("ses_main")).toEqual(["ses_main"]);
  expect(plugin.resumed[0]).toMatchObject({
    text: expect.stringContaining("`workit git push`"),
    delivery: "queue",
    resume: true,
  });
  // The run that message started, and any later one on the same commit.
  for (let run = 0; run < 2; run++) expect(await plugin.ended("ses_main")).toEqual([]);
  for (const id of ["ses_child", "ses_elsewhere", "ses_running"])
    expect(await plugin.ended(id), id).toEqual([]);
  plugin.host.last = "Committed. Do you want me to push?";
  expect(await plugin.ended("ses_twin")).toEqual([]);
  plugin.host.last = "Committed the change.";
  // A host that cannot answer fails open.
  plugin.host.down = true;
  expect(await plugin.ended("ses_twin")).toEqual([]);
  // The same facts, answered and without the question: the twin owes the push too.
  plugin.host.down = false;
  expect(await plugin.ended("ses_twin")).toEqual(["ses_twin"]);
});

test("Given a run that failed or was interrupted, When its event arrives, Then nothing resumes it, and a continuation that ended so leaves the next commit judged", async () => {
  const root = repo();
  const sessions: Record<string, Facts> = {
    ses_interrupted: { outcome: "interrupted" },
    ses_failed: { outcome: "failed" },
    ses_retried: { outcome: "succeeded" },
  };
  const plugin = await boot(root, sessions);
  const error = { type: "unknown", message: "exited with code 143" };
  expect(await plugin.ended("ses_failed", "failed", { error })).toEqual([]);
  expect(await plugin.ended("ses_interrupted", "interrupted", { reason: "user" })).toEqual([]);

  expect(await plugin.ended("ses_retried")).toEqual(["ses_retried"]);
  sessions.ses_retried.outcome = "interrupted";
  expect(await plugin.ended("ses_retried", "interrupted", { reason: "user" })).toEqual([]);
  commit(root, "b.txt", ["ses_retried"]);
  sessions.ses_retried.outcome = "succeeded";
  expect(await plugin.ended("ses_retried")).toEqual(["ses_retried"]);
});

test("Given a lead that owes a push, When the user sends a message while its stop is judged, Then nothing is queued behind that run, and the run's own end is judged", async () => {
  const root = repo();
  const sessions: Record<string, Facts> = { ses_main: { outcome: "succeeded" } };
  const plugin = await boot(root, sessions);
  plugin.host.onRead = () => void (sessions.ses_main.time = { idle: 20, busy: 30 });
  expect(await plugin.ended("ses_main")).toEqual([]);
  plugin.host.onRead = () => {};
  sessions.ses_main.time = { busy: 30, idle: 40 };
  expect(await plugin.ended("ses_main")).toEqual(["ses_main"]);
});

const HOUR = 3_600_000;

test("Given a lead that opened a PR and ends its run while its verifier works, When that run ends, Then the verdict hold waits, for a continued verifier too, and comes once the verifier is done without a verdict", async () => {
  const root = repo("merged");
  git(root, "push", "-q", "origin", "feature/x");
  const row = appendObserved(root, {
    type: "pr.created",
    actor: { host: "opencode", session: "ses_main", agentId: null },
    branch: "feature/x",
    pr: 7,
    head: git(root, "rev-parse", "HEAD"),
    base: "main",
    session: "ses_main",
  });
  expect(row.ok).toBe(true);
  const now = Date.now();
  const judge: Facts = { parentID: "ses_main", time: { created: now } };
  const plugin = await boot(root, { ses_main: { outcome: "succeeded" }, ses_judge: judge });
  plugin.host.last = "PR #7 is open and the verifier runs in the background.";
  const states: Array<[string, Facts["time"]]> = [
    ["launched, not started", { created: now }],
    ["running", { created: now - 60, busy: now - 50, updated: now }],
    ["continued", { created: now - HOUR, idle: now - 900, busy: now - 50, updated: now }],
  ];
  for (const [name, time] of states) {
    judge.time = time;
    expect(await plugin.ended("ses_main"), name).toEqual([]);
  }
  judge.time = { created: now - HOUR, busy: now - 50, idle: now, updated: now };
  expect(await plugin.ended("ses_main")).toEqual(["ses_main"]);
  expect(plugin.resumed[0].text).toContain("verdict");
});

test("Given a lead with an unpushed commit and its own worker still running, When its run ends, Then the hold waits; a worker silent for hours or one of another lead does not delay it", async () => {
  const root = repo();
  const now = Date.now();
  const running = { created: now - HOUR, busy: now - 900, updated: now };
  const worker: Facts = { parentID: "ses_main", time: running };
  const plugin = await boot(root, {
    ses_main: { outcome: "succeeded" },
    ses_twin: { outcome: "succeeded" },
    ses_worker: worker,
  });
  expect(await plugin.ended("ses_main")).toEqual([]);
  expect(await plugin.ended("ses_twin")).toEqual(["ses_twin"]);
  // Its server died in mid-run: no end event will ever come.
  worker.time = { created: now - 9 * HOUR, busy: now - 8 * HOUR, updated: now - 7 * HOUR };
  expect(await plugin.ended("ses_main")).toEqual(["ses_main"]);
});

test("Given two plugin instances on one session, or a reload after a hold, When every run commits and does not push, Then one hold comes per held run and the run it starts ends freely", async () => {
  const root = repo();
  const sessions: Record<string, Facts> = { ses_main: { outcome: "succeeded" } };
  const pair = await boot(root, sessions, 2);
  const holds: number[] = [];
  for (let run = 0; run < 6; run++) {
    commit(root, `run-${run}.txt`, ["ses_main"]);
    holds.push((await pair.ended("ses_main")).length);
  }
  expect(holds).toEqual([1, 0, 1, 0, 1, 0]);

  commit(root, "before-reload.txt", ["ses_main"]);
  expect(await pair.ended("ses_main")).toEqual(["ses_main"]);
  for (const stop of teardowns.splice(0)) stop();
  const reloaded = await boot(root, sessions);
  commit(root, "after-reload.txt", ["ses_main"]);
  expect(await reloaded.ended("ses_main")).toEqual([]);
});

// Root and Windows write into a directory whatever its mode says.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "Given a session marker that cannot be written, When runs end with an unpushed commit, Then no hold comes: it would repeat without end",
  async () => {
    const root = repo();
    const hooks = path.join(root, ".git", "workit", "hooks");
    const plugin = await boot(root, { ses_main: { outcome: "succeeded" } });
    mkdirSync(hooks, { recursive: true });
    chmodSync(hooks, 0o500);
    try {
      for (let run = 0; run < 4; run++) expect(await plugin.ended("ses_main")).toEqual([]);
    } finally {
      chmodSync(hooks, 0o700);
    }
    expect(await plugin.ended("ses_main")).toEqual(["ses_main"]);
  },
);

test("Given a repository Workit does not manage, When a run ends in it, Then nothing is written there", async () => {
  const root = tempRoot("workit-oc-stop-plain-");
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  const plugin = await boot(root, { ses_main: { outcome: "succeeded" } });
  expect(await plugin.ended("ses_main")).toEqual([]);
  expect(existsSync(path.join(root, ".git", "workit", "hooks"))).toBe(false);
});

test("Given an OpenCode lead run whose answer hands a command over to the user, When session.execution.succeeded arrives (also in an unmanaged repo), Then a hand-off marker is spooled; ordinary answers, subagents and interrupted runs spool nothing", async () => {
  const state = tempRoot("workit-oc-handoff-state-");
  roots.push(state);
  const saved = process.env.WORKIT_STATE_DIR;
  process.env.WORKIT_STATE_DIR = state;
  const spoolDir = path.join(state, HANDOFF_SPOOL_DIR);
  const spoolLines = () =>
    existsSync(spoolDir)
      ? readdirSync(spoolDir)
          .filter((name) => !name.startsWith(".") && name.endsWith(".jsonl"))
          .flatMap((name) =>
            readFileSync(path.join(spoolDir, name), "utf8").split("\n").filter(Boolean),
          )
      : [];
  try {
    const root = tempRoot("workit-oc-stop-handoff-");
    roots.push(root);
    git(root, "init", "-q", "-b", "main");
    const done: Facts = { outcome: "succeeded" };
    const plugin = await boot(root, {
      ses_main: done,
      ses_child: { ...done, parentID: "ses_main" },
      ses_interrupted: { outcome: "interrupted" },
    });
    // Ordinary answer spools nothing.
    plugin.host.last = "Committed the change.";
    await plugin.ended("ses_main");
    expect(spoolLines()).toEqual([]);

    // Subagent and interrupted runs spool nothing even with hand-off wording.
    plugin.host.last = "Please run `workit grant set w merge=true` in your own terminal.";
    await plugin.ended("ses_child");
    await plugin.ended("ses_interrupted", "interrupted", { reason: "user" });
    expect(spoolLines()).toEqual([]);

    // Lead run handing a command to the user spools one numeric/hashed line, without touching the unmanaged repo.
    await plugin.ended("ses_main");
    expect(spoolLines()).toHaveLength(1);
    expect(spoolLines()[0]).toMatch(/^\d+ 2 [0-9a-f]{16} [0-9a-f]{16}$/u);
    expect(existsSync(path.join(root, ".git", "workit"))).toBe(false);
  } finally {
    if (saved === undefined) delete process.env.WORKIT_STATE_DIR;
    else process.env.WORKIT_STATE_DIR = saved;
  }
});

const waiting = (root: string) => {
  const read = waitingForPerson(root, null);
  if (!read.ok) throw new Error(read.error);
  return read.value.map((ask) => [ask.session, ask.text, ask.recommend]);
};

test("Given an answer that ends with a Needs you list, When its run ends, Then the item waits, once with two plugin instances, for a held run too; a child's or an interrupted run's list is not read", async () => {
  const root = repo();
  const done: Facts = { outcome: "succeeded" };
  const plugin = await boot(
    root,
    {
      ses_main: done,
      ses_child: { ...done, parentID: "ses_main" },
      ses_interrupted: { outcome: "interrupted" },
    },
    2,
  );
  plugin.host.last = "Committed.\n\n**Needs you**\n1. Change the lab password (I recommend: today)";
  await plugin.ended("ses_child");
  await plugin.ended("ses_interrupted", "interrupted", { reason: "user" });
  expect(waiting(root)).toEqual([]);
  // Held for its unpushed commit; the run the hold starts asks one thing more.
  expect(await plugin.ended("ses_main")).toEqual(["ses_main"]);
  expect(waiting(root)).toEqual([["ses_main", "Change the lab password", "today"]]);
  plugin.host.last = "Pushed.\n\n**Needs you**\n1. Change the lab password\n2. Pick a color";
  await plugin.ended("ses_main");
  expect(waiting(root)).toEqual([
    ["ses_main", "Change the lab password", "today"],
    ["ses_main", "Pick a color", undefined],
  ]);
});

test("Given a run that goes on after an answer with a list, When it ends, Then that list is kept too; a list of the run before, and an item closed after it was written, are not", async () => {
  const root = repo();
  const busy = Date.now() - HOUR;
  const plugin = await boot(root, {
    ses_main: { outcome: "succeeded", time: { busy, idle: busy + 9 } },
  });
  const wrote = (created: number, ...texts: string[]) => ({
    type: "assistant",
    time: { created, completed: created + 1 },
    content: texts.flatMap((text) => [{ type: "tool" }, { type: "text", text }]),
  });
  plugin.host.earlier = [
    wrote(busy - 5, "**Needs you**\n1. Read the old plan"),
    { type: "user", time: { created: busy }, text: "go on" },
    wrote(busy + 1, "**Needs you**\n1. Change the lab password\n2. Pick a color", "The tests run."),
    { type: "synthetic", time: { created: busy + 5 }, text: "a helper is done" },
  ];
  plugin.host.last = "The helper is done. All is pushed.";
  await plugin.ended("ses_main");
  const words = () => waiting(root).map(([, text]) => text);
  expect(words()).toEqual(["Change the lab password", "Pick a color"]);

  const read = waitingForPerson(root, null);
  if (!read.ok) throw new Error(read.error);
  settleAsk(root, { host: "cli", session: null, agentId: null }, read.value[0]);
  await plugin.ended("ses_main");
  expect(words()).toEqual(["Pick a color"]);
});

test("Given an answer that OpenCode reports as cut or failed, When its list lacks an answered item, Then the item stays; the message that goes on completes the list", async () => {
  const cases: [string, object, unknown[], string[]][] = [
    [
      "failed",
      { finish: "error", error: { type: "aborted" } },
      [],
      ["Pick a color", "Change the lab password"],
    ],
    ["aborted", { error: { type: "aborted" } }, [], ["Pick a color", "Change the lab password"]],
    ["whole", { finish: "stop" }, [], ["Change the lab password"]],
    [
      "a message between",
      { finish: "length" },
      [{ type: "user", text: "wait" }],
      ["Pick a color", "Change the lab password"],
    ],
  ];
  for (const [name, end, between, left] of cases) {
    const root = repo();
    const busy = Date.now() - HOUR;
    const plugin = await boot(root, {
      ses_main: { outcome: "succeeded", time: { busy, idle: busy + 9 } },
    });
    const actor = { host: "opencode", session: "ses_main", agentId: null };
    const ask = (item: string, text: string) =>
      appendObserved(root, { type: "needs.asked", actor, item, text, via: "list", by: "list" });
    ask("a1a1a1a1a1a1", "Pick a color");
    appendObserved(root, { type: "person.seen", actor });
    const at = Date.now() + 1000;
    const wrote = (text: string, extra = {}) => ({
      type: "assistant",
      time: { created: at, completed: at },
      content: [{ type: "text", text }],
      ...extra,
    });
    plugin.host.earlier = [wrote("**Needs you**\n1. Change the lab password", end), ...between];
    plugin.host.last = "All is pushed.";
    await plugin.ended("ses_main");
    expect(
      waiting(root).map(([, text]) => text),
      name,
    ).toEqual(left);
  }
  const root = repo();
  const busy = Date.now() - HOUR;
  const plugin = await boot(root, {
    ses_main: { outcome: "succeeded", time: { busy, idle: busy + 9 } },
  });
  plugin.host.earlier = [
    {
      type: "assistant",
      finish: "length",
      time: { created: busy + 1, completed: busy + 2 },
      content: [{ type: "text", text: "**Needs you**\n1. Change the la" }],
    },
  ];
  plugin.host.last = "b password\n2. Pick a color";
  await plugin.ended("ses_main");
  expect(waiting(root).map(([, text]) => text)).toEqual([
    "Change the lab password",
    "Pick a color",
  ]);
});

/** What OpenCode 2.6.7 puts between a cut answer and the next one: it has no field but these. */
const LIMIT_NOTICE = {
  type: "synthetic",
  time: { created: 1 },
  text: "Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces.",
};

test("Given a list cut by the token limit, When only OpenCode's own message stands before the rest, Then it is one list; any other message between them keeps them two", async () => {
  const one = ["Change the lab password", "Merge the docs PR?"];
  const two = ["Pick a color", "Change the lab"];
  const cases: [string, unknown[], string[]][] = [
    ["the host's own", [LIMIT_NOTICE], one],
    ["the same words of a plugin", [{ ...LIMIT_NOTICE, description: "a note" }], two],
    ["the same words with data", [{ ...LIMIT_NOTICE, metadata: { from: "a plugin" } }], two],
    ["the same words of the person", [{ ...LIMIT_NOTICE, type: "user" }], two],
    ["another one without marks", [{ ...LIMIT_NOTICE, text: "a helper is done" }], two],
    ["the host's and one more", [LIMIT_NOTICE, { type: "user", text: "wait" }], two],
  ];
  for (const [name, between, left] of cases) {
    const root = repo();
    const busy = Date.now() - HOUR;
    const plugin = await boot(root, {
      ses_main: { outcome: "succeeded", time: { busy, idle: busy + 9 } },
    });
    const actor = { host: "opencode", session: "ses_main", agentId: null };
    const ask = { item: "a1a1a1a1a1a1", text: "Pick a color", via: "list", by: "list" };
    appendObserved(root, { type: "needs.asked", actor, ...ask });
    appendObserved(root, { type: "person.seen", actor });
    const at = Date.now() + 1000;
    plugin.host.earlier = [
      {
        type: "assistant",
        finish: "length",
        time: { created: at, completed: at },
        content: [{ type: "text", text: "Status.\n\n**Needs you**\n1. Change the lab" }],
      },
      ...between,
    ];
    plugin.host.last = " password\n2. Merge the docs PR?";
    await plugin.ended("ses_main");
    const texts = waiting(root).map(([, text]) => text);
    // Alone, the rest is only text; its question may be a guess.
    expect(left === one ? texts : texts.slice(0, 2), name).toEqual(left);
  }
});

/** A lead with a plan of two pieces that nobody began. */
const planned = (): string => {
  const root = repo("commit");
  const fanouts = path.join(root, ".git", "workit", "fanouts");
  mkdirSync(fanouts);
  const slices = ["api", "docs"].map((id) => ({ id, branch: `feature/${id}`, base: "main" }));
  writeFileSync(
    path.join(fanouts, "shop.json"),
    JSON.stringify({ name: "shop", trunk: "main", leadSession: "ses_main", slices }),
  );
  return root;
};
const words = (n: number, piece = "guide") =>
  `**Needs you**\n1. Which part ${n}? (blocks: ${piece})`;

test("Given the user is away and a piece of the plan is free, When runs end, Then the lead goes on, also in the run a hold started once it made a step, and ends when all is parked", async () => {
  const root = planned();
  const plugin = await boot(root, { ses_main: { outcome: "succeeded" } });
  plugin.host.last = words(1, "api");
  expect(await plugin.ended("ses_main")).toEqual([]);
  setAway(process.env, null);
  try {
    expect(await plugin.ended("ses_main")).toEqual(["ses_main"]);
    expect(plugin.resumed[0].text).toContain("Go on with slice docs.");
    expect(await plugin.ended("ses_main")).toEqual([]);
    commit(root, "b.txt", ["ses_main"]);
    plugin.host.last = words(2);
    expect(await plugin.ended("ses_main")).toEqual(["ses_main"]);
    commit(root, "c.txt", ["ses_main"]);
    plugin.host.last = words(3, "docs");
    expect(await plugin.ended("ses_main")).toEqual([]);
  } finally {
    endAway(process.env);
  }
});

test("Given a provider that words its item anew each time, Then the lead goes on once without a step, and five times in all with one each time", async () => {
  for (const [steps, most] of [
    [false, 1],
    [true, 5],
  ] as const) {
    const root = planned();
    const plugin = await boot(root, { ses_main: { outcome: "succeeded" } });
    setAway(process.env, null);
    try {
      for (let n = 0; n < 9; n++) {
        plugin.host.last = words(n);
        await plugin.ended("ses_main");
        if (steps) commit(root, `s${n}.txt`, ["ses_main"]);
      }
      expect(plugin.resumed).toHaveLength(most);
    } finally {
      endAway(process.env);
    }
  }
}, 30_000);
