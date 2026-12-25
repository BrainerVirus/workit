// Taking down what the person asks for on Claude Code (docs/specs/requests.md):
// what the mod decides, and the process that it runs before and after the call.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  answerBefore,
  createRequestsFlow,
  failureOf,
  takenBack,
  typedHere,
  type Reading,
  type RequestsPort,
} from "@/packages/workit-claude-code/hooks/requests-flow";
import { PLUGIN_DIR } from "./plugin-helpers";
import { runClaudeHook } from "@/packages/workit-claude-code/src/hook";
import { markExhausted } from "@/packages/workit-core/src/core/model-fallback";
import { readRequests, whyNotRead } from "@/packages/workit-core/src/requests";

const dirs: string[] = [];
const saved = {
  config: process.env.WORKIT_CONFIG,
  state: process.env.WORKIT_STATE_DIR,
  entry: process.env.CLAUDE_CODE_ENTRYPOINT,
};
const temp = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-requests-cc-"));
  dirs.push(dir);
  return dir;
};
const configure = (config: Record<string, unknown>) =>
  writeFileSync(path.join(process.env.WORKIT_CONFIG!, "config.json"), JSON.stringify(config));
beforeEach(() => {
  process.env.WORKIT_CONFIG = temp();
  process.env.WORKIT_STATE_DIR = temp();
  process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
  configure({ requests: "silent" });
});
afterEach(() => {
  for (const [name, value] of [
    ["WORKIT_CONFIG", saved.config],
    ["WORKIT_STATE_DIR", saved.state],
    ["CLAUDE_CODE_ENTRYPOINT", saved.entry],
  ] as const)
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const repo = () => {
  const root = temp();
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root, timeout: 30_000 });
  mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  return root;
};
const send = async (cwd: string, payload: Record<string, unknown>) => {
  let out = "";
  await runClaudeHook(
    [
      JSON.stringify({
        hook_event_name: "WorkitRequests",
        session_id: "s-a",
        cwd,
        model: "claude-opus-5-6",
        ...payload,
      }),
    ],
    { write: (chunk) => void (out += chunk) },
  );
  return JSON.parse(out) as Reading;
};

test("Given a typed message, Then the mod gets what to ask, and its answer is taken down", async () => {
  const cwd = repo();
  const next = await send(cwd, { step: "note", prompt: "add a menu", answer: "All green." });
  expect(next.model).toBe("claude-haiku-5-5");
  expect(next.prompt).toContain("add a menu");
  expect(next.prompt).toContain("All green.");
  expect(next.system).toContain("Never answer the message");
  const done = await send(cwd, {
    step: "answer",
    message: next.message,
    text: 'Asked: "add a menu"',
  });
  expect(done).toEqual({});
  const read = readRequests(cwd);
  expect(read.ok && read.value).toMatchObject([{ words: "add a menu", host: "claude_code" }]);
});

test("Given a failure, Then nothing more is asked, and the next message brings the old one first", async () => {
  const cwd = repo();
  const first = await send(cwd, { step: "note", prompt: "add a menu" });
  expect(await send(cwd, { step: "answer", message: first.message, failed: "error" })).toEqual({});
  const again = await send(cwd, { step: "note", prompt: "add a footer" });
  expect(again.message).toBe(first.message);
  const second = await send(cwd, { step: "answer", message: again.message, text: "NONE" });
  expect(second.prompt).toContain("add a footer");
});

test("Given the setting off, a slash command or another vendor's model, Then nothing is asked", async () => {
  const cwd = repo();
  expect(await send(cwd, { step: "note", prompt: "/review it" })).toEqual({});
  expect(await send(cwd, { step: "note", prompt: "add a menu", model: "glm-5" })).toEqual({});
  configure({});
  expect(await send(cwd, { step: "note", prompt: "add a menu" })).toEqual({});
  const read = readRequests(cwd);
  expect(read.ok && read.value).toEqual([]);
  configure({ requests: "silent" });
  expect(whyNotRead(cwd).join()).toContain("Claude Code is not read: glm-5 is no model");
});

test("Given a prompt, Then only what the person typed here or on their phone counts", () => {
  expect(typedHere({ origin: { kind: "composer" } })).toBe(true);
  expect(typedHere({ origin: { kind: "bridge" } })).toBe(true);
  for (const kind of ["sdk", "plugin", "scheduled-trigger", "peer", "task-notification"])
    expect(typedHere({ origin: { kind } }), kind).toBe(false);
  expect(typedHere({ origin: { kind: "composer" }, command: { name: "review" } })).toBe(false);
  expect(typedHere({})).toBe(false);
});

const COMPOSER = { origin: { kind: "composer" } };
/** The mod's flow against the plugin's own process, a transcript and a small model that the test sets. */
const flow = (cwd: string, answers: (prompt: string) => string) => {
  const steps: unknown[] = [];
  const asked: string[] = [];
  const messages: { role: string; text: string }[] = [];
  const port: RequestsPort = {
    step: (payload) => {
      steps.push(payload.step);
      return send(cwd, payload);
    },
    readFile: async (file) => readFileSync(file, "utf8"),
    session: async () => "s-a",
    messages: async () => [...messages],
    complete: async ({ prompt }) => {
      asked.push(prompt);
      return { isAnswered: true, text: answers(prompt) };
    },
  };
  return { steps, asked, messages, port, ...createRequestsFlow() };
};
const words = (cwd: string) => {
  const read = readRequests(cwd);
  return read.ok ? read.value.map((each) => each.words) : [];
};

test("Given two typed messages, Then each is read once, in order, with what stood before it", async () => {
  const cwd = repo();
  const { asked, messages, port, submitted } = flow(cwd, (prompt) =>
    prompt.includes("<<<\nadd a menu") ? 'Asked: "add a menu"' : 'Asked: "add a footer"',
  );
  messages.push({ role: "assistant", text: "Hello there." });
  const first = submitted(port, { text: "add a menu", ...COMPOSER });
  const second = submitted(port, { text: "add a footer", ...COMPOSER });
  await Promise.all([first, second]);
  expect(asked).toHaveLength(2);
  expect(asked[0]).toContain("Hello there.");
  expect(words(cwd)).toEqual(["add a menu", "add a footer"]);
});

test("Given the setting off, Then the mod keeps and asks nothing, and turning it off erases the messages", async () => {
  const cwd = repo();
  const { steps, asked, port, submitted } = flow(cwd, () => "NONE");
  configure({});
  await submitted(port, { text: "add a menu", ...COMPOSER });
  await submitted(port, { text: "add a menu", ...COMPOSER });
  // The place of the config is asked for once.
  expect(steps).toEqual(["where"]);
  configure({ requests: "silent" });
  await submitted(port, { text: "add a menu", ...COMPOSER });
  expect(asked).toHaveLength(1);
  configure({ requests: "off" });
  await submitted(port, { text: "add a footer", ...COMPOSER });
  expect(asked).toHaveLength(1);
  expect(() => readFileSync(path.join(process.env.WORKIT_STATE_DIR!, "requests"))).toThrow(
    /ENOENT/u,
  );
});

test("Given a prompt that no person typed here, Then the mod does nothing at all", async () => {
  const { steps, port, submitted } = flow(repo(), () => "NONE");
  for (const kind of ["sdk", "plugin", "scheduled-trigger", "peer", "task-notification"])
    await submitted(port, { text: "add a menu", origin: { kind } });
  await submitted(port, { text: "/review it", ...COMPOSER, command: { name: "review" } });
  await submitted(port, { text: "add a menu" });
  expect(steps).toEqual([]);
});

test("Given a rewind, When the person writes again, Then the requests of what it took back go", async () => {
  const cwd = repo();
  const { messages, port, submitted } = flow(cwd, (prompt) =>
    prompt.includes("<<<\nadd a menu") ? 'Asked: "add a menu"' : 'Asked: "add a footer"',
  );
  const type = async (text: string) => {
    messages.push({ role: "user", text });
    await submitted(port, { text, ...COMPOSER });
    messages.push({ role: "assistant", text: "Done." });
  };
  await type("add a menu");
  await type("add a footer");
  expect(words(cwd)).toEqual(["add a menu", "add a footer"]);
  messages.splice(2);
  await type("/tmp is full");
  expect(words(cwd)).toEqual(["add a menu"]);
});

test("Given a compaction, or a message that still waits behind a run, Then nothing counts as taken back", async () => {
  expect(takenBack(["a", "b", "c"], ["a"])).toEqual(["b", "c"]);
  expect(takenBack(["a", "b"], [])).toEqual(["a", "b"]);
  expect(takenBack(["a", "b", "c"], ["This session continues …"])).toEqual([]);
  expect(takenBack(["a"], ["a", "b"])).toEqual([]);
  const cwd = repo();
  const { steps, port, submitted } = flow(cwd, () => "NONE");
  // The transcript has neither: both wait behind the run.
  await submitted(port, { text: "add a menu", ...COMPOSER });
  await submitted(port, { text: "add a footer", ...COMPOSER });
  expect(steps).not.toContain("undo");
});

const SPAWN = { encoding: "utf8", timeout: 50_000 } as const;
const hasClaude = spawnSync("claude", ["--version"], SPAWN).status === 0;
test.skipIf(!hasClaude)(
  "Given the installed Claude Code, Then the mod's own hooks pass its test kit",
  () => {
    const dir = temp();
    for (const part of [".claude-plugin", "hooks", "types"])
      cpSync(path.join(PLUGIN_DIR, part), path.join(dir, part), { recursive: true });
    cpSync(
      path.join(PLUGIN_DIR, "mod-tests", "requests.tsx"),
      path.join(dir, "hooks", "requests.test.tsx"),
    );
    const run = spawnSync("claude", ["plugin", "test", dir], SPAWN);
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stdout).toContain("3 pass");
  },
  60_000,
);

test("Given the transcript, Then the answer is the one the person had read", () => {
  const messages = [
    { role: "user", text: "hello" },
    { role: "assistant", text: "Blue or green?" },
    { role: "user", text: "blue" },
    { role: "assistant", text: "Making it blue." },
  ];
  expect(answerBefore(messages, "blue")).toBe("Blue or green?");
  expect(answerBefore(messages.slice(0, 2), "blue")).toBe("Blue or green?");
  expect(answerBefore([], "blue")).toBe("");
});

test("Given a model error, Then a used-up limit is told from another failure", () => {
  expect(failureOf({ reason: "api-error", status: 429 })).toBe("limit");
  expect(failureOf({ reason: "api-error", status: 500 })).toBe("error");
  expect(failureOf({ reason: "timeout" })).toBe("slow");
});

test("Given Haiku out of its limit, Then the mod is given nothing to ask, and the reason is said", async () => {
  const cwd = repo();
  markExhausted("anthropic", new Date(Date.now() + 3_600_000), "5-hour limit");
  expect(await send(cwd, { step: "note", prompt: "add a menu" })).toEqual({});
  expect(whyNotRead(cwd).join()).toContain("usage limit until");
});
