// Taking down what the person asks for on OpenCode V2 (docs/specs/requests.md):
// one request beside the session, to the session's own provider, and no wait.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import definition from "@/packages/workit-opencode/src/v2/plugin";
import { createRequests, smallModelFor } from "@/packages/workit-opencode/src/v2/requests";
import { readRequests, reviewRequests } from "@/packages/workit-core/src/requests";

const dirs: string[] = [];
const stops: Array<() => void> = [];
const saved = process.env.WORKIT_CONFIG;
const temp = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-requests-oc-"));
  dirs.push(dir);
  return dir;
};
const configure = (config: Record<string, unknown>) =>
  writeFileSync(path.join(process.env.WORKIT_CONFIG!, "config.json"), JSON.stringify(config));
beforeEach(() => {
  process.env.WORKIT_CONFIG = temp();
  configure({ requests: "silent" });
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  if (saved === undefined) delete process.env.WORKIT_CONFIG;
  else process.env.WORKIT_CONFIG = saved;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const repo = () => {
  const root = temp();
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root, timeout: 30_000 });
  mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  return root;
};
const words = (root: string) => {
  const read = readRequests(root);
  if (!read.ok) throw new Error(read.error);
  return read.value.map((each) => each.words);
};

const OPUS = { id: "claude-opus-5-6", providerID: "anthropic" };
const MODELS = [
  { ...OPUS, cost: [{ input: 4, output: 20 }] },
  { id: "claude-haiku-5-5", providerID: "anthropic", cost: [{ input: 0.1, output: 0.5 }] },
  { id: "free", providerID: "mixed", cost: [{ input: 0, output: 0 }] },
  { id: "paid", providerID: "mixed", cost: [{ input: 1, output: 1 }] },
  { id: "claude-haiku-5-5", providerID: "mixed", cost: [] },
];

type Generate = (prompt: string) => Promise<string>;
const boot = (
  root: string,
  generate: Generate,
  session: Record<string, unknown> = {},
  timeoutMs = 5_000,
) => {
  const calls: { prompt: string; model: { id: string; providerID: string } }[] = [];
  const facts = { id: "ses_a", model: OPUS, viewed: 1 as number | undefined, ...session };
  const requests = createRequests(
    root,
    {
      session: async () => facts,
      models: async () => MODELS,
      lastAnswer: async () => "The menu is done.",
      generate: (prompt, model) => {
        calls.push({ prompt, model });
        return generate(prompt);
      },
    },
    { timeoutMs },
  );
  return { calls, facts, ...requests };
};

test("Given a typed message, Then one request goes to the small model of the session's provider", async () => {
  const root = repo();
  const { calls, typed } = boot(root, async () => 'Asked: "add a dark mode"');
  await typed("ses_a", "add a dark mode", "msg_1");
  expect(calls).toHaveLength(1);
  expect(calls[0].model).toEqual({ id: "claude-haiku-5-5", providerID: "anthropic" });
  expect(calls[0].prompt).toContain("The menu is done.");
  expect(words(root)).toEqual(["add a dark mode"]);
});

test("Given two messages while the small model reads, Then each is read once, in order, and nobody waits", async () => {
  const root = repo();
  const free: Array<() => void> = [];
  const { calls, typed } = boot(root, async (prompt) => {
    await new Promise<void>((go) => free.push(go));
    return prompt.includes("<<<\nadd a menu")
      ? 'Asked: "add a menu"'
      : 'Asked: "remove the banner"';
  });
  const first = typed("ses_a", "add a menu", "msg_1");
  const second = typed("ses_a", "remove the banner", "msg_2");
  // The host sends the same message through a second path.
  const twice = typed("ses_a", "remove the banner", "msg_2");
  while (!free.length) await Bun.sleep(5);
  expect(calls).toHaveLength(1);
  free.shift()!();
  while (!free.length) await Bun.sleep(5);
  free.shift()!();
  await Promise.all([first, second, twice]);
  expect(calls).toHaveLength(2);
  expect(words(root)).toEqual(["add a menu", "remove the banner"]);
});

test("Given a small model that hangs, fails or talks, Then nothing is taken down and a later message reads it", async () => {
  const root = repo();
  const answers: Generate[] = [
    () => new Promise(() => {}),
    async () => {
      throw new Error("socket closed");
    },
    async () => 'Asked: "add a menu"',
    async () => "NONE",
    async () => "NONE",
  ];
  const { calls, typed } = boot(root, (prompt) => answers.shift()!(prompt), {}, 30);
  await typed("ses_a", "add a menu", "msg_1");
  await typed("ses_a", "is it done?", "msg_2");
  expect(words(root)).toEqual([]);
  await typed("ses_a", "thanks", "msg_3");
  expect(calls).toHaveLength(5);
  expect(words(root)).toEqual(["add a menu"]);
  const read = reviewRequests(root);
  expect(read.ok && read.value.map(({ how }) => how)).toEqual(["read", "read", "read"]);
});

test("Given the setting off, a subagent or a provider without a small model, Then no call and no row", async () => {
  const root = repo();
  const { calls, typed, facts } = boot(root, async () => "NONE");
  Object.assign(facts, { parentID: "ses_lead" });
  await typed("ses_a", "add a menu", "msg_1");
  Object.assign(facts, { parentID: undefined, model: { id: "free", providerID: "mixed" } });
  await typed("ses_a", "add a menu", "msg_2");
  Object.assign(facts, { model: undefined });
  await typed("ses_a", "add a menu", "msg_3");
  Object.assign(facts, { model: OPUS });
  await typed("ses_a", "/review add a menu", "msg_4");
  configure({});
  await typed("ses_a", "add a menu", "msg_5");
  expect(calls).toEqual([]);
  expect(existsSync(path.join(root, ".git", "workit", "ledger"))).toBe(false);
});

test("Given a session no screen has shown, Then its message waits until somebody looks or writes again", async () => {
  const root = repo();
  const { calls, typed, viewed, facts } = boot(root, async () => "NONE", { viewed: undefined });
  // `opencode run` ends here: nobody ever looks at it.
  await typed("ses_a", "add a menu", "msg_1");
  expect(calls).toEqual([]);
  facts.viewed = 1;
  await viewed("ses_a");
  expect(calls).toHaveLength(1);
  await viewed("ses_a");
  expect(calls).toHaveLength(1);
  facts.viewed = undefined;
  await typed("ses_a", "add a menu", "msg_2");
  await typed("ses_a", "and a footer", "msg_3");
  expect(calls).toHaveLength(3);
});

test("Given a free session, Then a paid model never reads for it, also when it is named", () => {
  configure({ requests: "silent", requestsModels: { mixed: "paid" } });
  expect(smallModelFor({ id: "free", providerID: "mixed" }, MODELS)).toBeNull();
  configure({ requests: "silent", requestsModels: { mixed: "free" } });
  expect(smallModelFor({ id: "paid", providerID: "mixed" }, MODELS)).toEqual({
    id: "free",
    providerID: "mixed",
  });
  // Another provider's model of that name is no answer.
  configure({ requests: "silent", requestsModels: { mixed: "claude-opus-5-6" } });
  expect(smallModelFor({ id: "paid", providerID: "mixed" }, MODELS)).toBeNull();
});

test("Given the plugin in a host, Then the prompt hook returns at once and no message is sent", async () => {
  const root = repo();
  const hooks = new Map<string, (event: unknown) => Promise<void> | void>();
  const sent: unknown[] = [];
  const asked: unknown[] = [];
  let answer: (value: { text: string }) => void = () => {};
  const on = (domain: string) => async (name: string, fn: (event: unknown) => void) => {
    hooks.set(`${domain}.${name}`, fn);
    return { dispose: async () => {} };
  };
  const registry = { list: () => [], get: () => undefined, add() {}, update() {}, remove() {} };
  const domain = {
    list: async () => ({ data: [] }),
    transform: async (fn: (editor: unknown) => void) => fn(registry),
  };
  const stop = await definition.setup({
    location: { directory: root },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        model: OPUS,
        time: { viewed: 1 },
        location: { directory: root },
      }),
      hook: on("session"),
      context: async () => [],
      synthetic: async (message: unknown) => void sent.push(message),
    },
    model: { list: async () => ({ data: MODELS }) },
    experimental: {
      generate: {
        text: (input: unknown) => {
          asked.push(input);
          return new Promise((resolve) => {
            answer = resolve;
          });
        },
      },
    },
    skill: domain,
    command: domain,
    permission: { hook: on("permission") },
    shell: { hook: on("shell") },
    tool: { ...domain, hook: on("tool") },
    event: { subscribe: () => (async function* () {})() },
  } as never);
  if (typeof stop === "function") stops.push(stop);
  await hooks.get("session.prompt")!({
    sessionID: "ses_a",
    messageID: "msg_1",
    prompt: { text: "add a menu" },
    delivery: "steer",
  });
  expect(asked).toEqual([]);
  while (!asked.length) await Bun.sleep(5);
  expect(asked).toMatchObject([{ model: { id: "claude-haiku-5-5", providerID: "anthropic" } }]);
  answer({ text: 'Asked: "add a menu"' });
  while (!words(root).length) await Bun.sleep(5);
  expect(words(root)).toEqual(["add a menu"]);
  expect(sent).toEqual([]);
});
