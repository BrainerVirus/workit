// OpenCode stop control: a main session whose run succeeds with a provable
// unmet obligation gets one synthetic message that resumes it; the run that
// message starts, a child session, a question or another checkout stop freely.
// The events go through the registered plugin's own subscription.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { appendHookObserved } from "@/packages/workit-core/src/ledger";
import definition from "@/packages/workit-opencode/src/v2/plugin";
import { lastAssistantText } from "@/packages/workit-opencode/src/v2/stop";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { tempRoot } from "@/test/workit-core/hooks/hook-fixtures";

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

/** feature/x with one unpushed commit of `ses_main`, workspace endpoint pr. */
const repo = () => {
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
          autonomy: { push: true, pr: true },
          defaultEndpoint: "pr",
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
  time?: { busy: number; idle: number };
};

/** The plugin on a fake OpenCode that streams `emit`ted events to it. */
const boot = async (root: string, sessions: Record<string, Facts>) => {
  const noop = async () => {};
  const registry = { list: () => [], get: () => undefined, add() {}, update() {}, remove() {} };
  const domain = {
    list: async () => ({ data: [] }),
    transform: async (fn: (editor: unknown) => void) => fn(registry),
    hook: noop,
  };
  const host = { last: "Committed the change.", down: false };
  const resumed: Array<{ sessionID: string; text: string; delivery: string; resume: boolean }> = [];
  const events: unknown[] = [];
  const stop = await definition.setup({
    location: { directory: root },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        if (host.down) throw new Error("down");
        const { directory = root, ...facts } = sessions[sessionID];
        return { id: sessionID, ...facts, location: { directory } };
      },
      hook: noop,
      context: async () => [assistant(host.last)],
      synthetic: async (message: (typeof resumed)[number]) => void resumed.push(message),
    },
    skill: domain,
    command: domain,
    permission: domain,
    shell: domain,
    tool: domain,
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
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
  /** The end of a run as the host publishes it, and time for the plugin to judge it. */
  const ended = async (sessionID: string, outcome = "succeeded", data = {}) => {
    const before = resumed.length;
    events.push({ type: `session.execution.${outcome}`, data: { sessionID, ...data } });
    for (let left = 60; left > 0 && resumed.length === before; left--) await Bun.sleep(5);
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
