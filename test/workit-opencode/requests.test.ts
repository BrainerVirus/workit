// Taking down what the person asks for on OpenCode V2 (docs/specs/requests.md):
// one request beside the session, to the session's own provider, and no wait.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import definition from "@/packages/workit-opencode/src/v2/plugin";
import { createRequests, smallModelFor } from "@/packages/workit-opencode/src/v2/requests";
import { markExhausted } from "@/packages/workit-core/src/core/model-fallback";
import { readRequests, reviewRequests, whyNotRead } from "@/packages/workit-core/src/requests";

const dirs: string[] = [];
const stops: Array<() => unknown> = [];
const saved = process.env.WORKIT_CONFIG;
const state = process.env.WORKIT_STATE_DIR;
const temp = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-requests-oc-"));
  dirs.push(dir);
  return dir;
};
const configure = (config: Record<string, unknown>) =>
  writeFileSync(path.join(process.env.WORKIT_CONFIG!, "config.json"), JSON.stringify(config));
beforeEach(() => {
  process.env.WORKIT_CONFIG = temp();
  process.env.WORKIT_STATE_DIR = temp();
  configure({ requests: "silent" });
});
afterEach(() => {
  setSystemTime();
  for (const stop of stops.splice(0)) stop();
  if (saved === undefined) delete process.env.WORKIT_CONFIG;
  else process.env.WORKIT_CONFIG = saved;
  if (state === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = state;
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
  { id: "haiku", providerID: "mixed", cost: [] },
  { id: "haiku", providerID: "claude-agent", cost: [{ input: 0.1, output: 0.5 }] },
  { id: "opus", providerID: "claude-agent", cost: [{ input: 4, output: 20 }] },
  { id: "free", providerID: "claude-agent", cost: [{ input: 0, output: 0 }] },
];

type Generate = (prompt: string) => Promise<string>;
const boot = (
  root: string,
  generate: Generate,
  session: Record<string, unknown> = {},
  timeoutMs = 5_000,
  againMs?: readonly number[],
  limits: { hostMs?: number } = {},
) => {
  const calls: { prompt: string; model: { id: string; providerID: string } }[] = [];
  const facts = { id: "ses_a", model: OPUS, viewed: 1 as number | undefined, ...session };
  const host = {
    answer: "The menu is done.",
    undone: [] as string[],
    /** Runs before each answer of the host, by the name of the call. */
    before: {} as Partial<Record<"session" | "models" | "answerBefore", () => Promise<void>>>,
  };
  const requests = createRequests(
    root,
    {
      session: async () => {
        await host.before.session?.();
        return facts;
      },
      models: async () => {
        await host.before.models?.();
        return MODELS;
      },
      answerBefore: async () => {
        const { answer } = host;
        await host.before.answerBefore?.();
        return answer;
      },
      generate: (prompt, model) => {
        calls.push({ prompt, model });
        return generate(prompt);
      },
    },
    { timeoutMs, hostMs: 50, promptMs: 5, ...(againMs ? { againMs } : {}), ...limits },
  );
  stops.push(requests.stop);
  return {
    calls,
    facts,
    host,
    ...requests,
    /** What the prompt hook waits for. */
    hook: requests.typed,
    typed: async (sessionID: string, text: string, id: string) => {
      // As the plugin does with what undo.ts tells it.
      if (host.undone.length) void requests.undone(sessionID, host.undone);
      await requests.typed(sessionID, text, id);
      await requests.idle(sessionID);
    },
  };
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
  const { calls, typed, viewed, facts, host } = boot(root, async () => "NONE", {
    viewed: undefined,
  });
  // `opencode run` ends here: nobody ever looks at it.
  await typed("ses_a", "add a menu", "msg_1");
  expect(calls).toEqual([]);
  // Said after the message, so it is no part of its reading.
  host.answer = "I added the menu.";
  facts.viewed = 1;
  await viewed("ses_a");
  expect(calls).toHaveLength(1);
  expect(calls[0].prompt).toContain("The menu is done.");
  expect(calls[0].prompt).not.toContain("I added the menu.");
  await viewed("ses_a");
  expect(calls).toHaveLength(1);
  facts.viewed = undefined;
  await typed("ses_a", "add a menu", "msg_2");
  await typed("ses_a", "and a footer", "msg_3");
  expect(calls).toHaveLength(3);
});

test("Given a free session, Then a paid model never reads for it; a provider without a known small model has none, also with an old requestsModels", () => {
  const on = (id: string, providerID: string) => smallModelFor({ id, providerID }, MODELS);
  expect(on("free", "claude-agent")).toEqual({
    why: "haiku costs, and the session's model is free",
  });
  expect(on("opus", "claude-agent")).toEqual({
    model: { id: "haiku", providerID: "claude-agent" },
  });
  configure({ requests: "silent", requestsModels: { mixed: "free" } });
  expect(on("paid", "mixed")).toEqual({ why: "no small model is known for mixed" });
});

test("Given a session that cannot be read, Then the reason is kept until one can", async () => {
  const root = repo();
  const { typed, facts } = boot(root, async () => "NONE");
  Object.assign(facts, { model: { id: "gpt", providerID: "openai" } });
  await typed("ses_a", "add a menu", "msg_1");
  expect(whyNotRead(root).join()).toContain("no small model is known for openai");
  Object.assign(facts, { model: OPUS });
  await typed("ses_a", "add a footer", "msg_2");
  expect(whyNotRead(root)).toEqual([]);
});

test("Given a message taken back, Then its request goes at the next prompt, and a held one is taken back by its id alone", async () => {
  const root = repo();
  const { typed, viewed, host, facts, calls } = boot(root, async (prompt) =>
    prompt.includes("<<<\nadd a menu") ? 'Asked: "add a menu"' : "NONE",
  );
  await typed("ses_a", "add a menu", "msg_1");
  expect(words(root)).toEqual(["add a menu"]);
  host.undone = ["msg_1", "msg_answer"];
  await typed("ses_a", "thanks", "msg_2");
  expect(words(root)).toEqual([]);
  expect(calls).toHaveLength(2);
  // Held, and something else is undone: it stays.
  Object.assign(facts, { id: "ses_b", viewed: undefined });
  host.undone = [];
  await typed("ses_b", "add a menu", "msg_3");
  host.undone = ["msg_0"];
  await typed("ses_b", "and a footer", "msg_4");
  expect(calls).toHaveLength(4);
  await viewed("ses_b");
  // Held and undone: it goes.
  Object.assign(facts, { id: "ses_c" });
  host.undone = [];
  await typed("ses_c", "add a menu", "msg_5");
  host.undone = ["msg_5"];
  await typed("ses_c", "and a footer", "msg_6");
  expect(
    calls
      .slice(4)
      .map(({ prompt }) => prompt)
      .join(),
  ).not.toContain("<<<\nadd a menu");
});

/** The registered plugin in a host whose events and session the test sets. */
const host = async (root: string, generate: Generate) => {
  const hooks = new Map<string, (event: unknown) => Promise<void> | void>();
  const sent: unknown[] = [];
  const asked: { prompt: string; model: unknown }[] = [];
  const session = {
    time: {} as { viewed?: number },
    revert: undefined as { messageID: string } | undefined,
    messages: [] as unknown[],
    model: OPUS as typeof OPUS | undefined,
    standard: null as typeof OPUS | null,
  };
  let deliver: (event: unknown) => void = () => {};
  let looks = 0;
  let before = async () => {};
  const look = async () => {
    looks += 1;
    await before();
  };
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
      get: async ({ sessionID }: { sessionID: string }) => {
        await look();
        return {
          id: sessionID,
          model: session.model,
          time: session.time,
          revert: session.revert,
          location: { directory: root },
        };
      },
      hook: on("session"),
      context: async () => {
        await look();
        return session.messages;
      },
      synthetic: async (message: unknown) => void sent.push(message),
    },
    model: {
      list: async () => {
        await look();
        return { data: MODELS };
      },
      default: async () => {
        await look();
        return { data: session.standard };
      },
    },
    experimental: {
      generate: {
        text: async (input: { prompt: string; model: unknown }) => {
          asked.push(input);
          return { text: await generate(input.prompt) };
        },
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
          next: () =>
            new Promise((resolve) => {
              deliver = (value) => resolve({ done: false, value });
              signal.addEventListener("abort", () => resolve({ done: true, value: undefined }));
            }),
        }),
      }),
    },
  } as never);
  if (typeof stop === "function") stops.push(stop);
  return {
    stop: stop as () => Promise<void>,
    /** How often the host was asked for a session, its messages or its models. */
    looks: () => looks,
    slowly: (wait: () => Promise<void>) => void (before = wait),
    sent,
    asked,
    session,
    emit: (event: unknown) => deliver(event),
    prompt: async (text: string, messageID: string) => {
      await hooks.get("session.prompt")!({
        sessionID: "ses_a",
        messageID,
        prompt: { text },
        delivery: "steer",
      });
    },
  };
};
const until = async (done: () => boolean) => {
  while (!done()) await Bun.sleep(5);
};
const said = (id: string, created: number, text: string) => ({
  id,
  type: "assistant",
  time: { created },
  content: [{ type: "text", text }],
});

test("Given the plugin in a host, Then the prompt hook does not wait for the small model and no message is sent", async () => {
  const root = repo();
  let answer: (text: string) => void = () => {};
  const { sent, asked, session, prompt } = await host(
    root,
    () => new Promise((resolve) => (answer = resolve)),
  );
  session.time = { viewed: 1 };
  await prompt("add a menu", "msg_1");
  await until(() => asked.length > 0);
  expect(asked).toMatchObject([{ model: { id: "claude-haiku-5-5", providerID: "anthropic" } }]);
  answer('Asked: "add a menu"');
  await until(() => words(root).length > 0);
  expect(words(root)).toEqual(["add a menu"]);
  expect(sent).toEqual([]);
});

test("Given a new session, When the host says that somebody looks at it, Then its first message is read with what came before", async () => {
  const root = repo();
  const { asked, session, prompt, emit } = await host(root, async () => 'Asked: "add a menu"');
  session.messages = [said("msg_0", 1, "Hello there.")];
  await prompt("add a menu", "msg_1");
  await Bun.sleep(30);
  expect(asked).toEqual([]);
  session.messages.push(said("msg_2", 3, "I added the menu."));
  session.time = { viewed: 1 };
  emit({ type: "session.viewed", data: { sessionID: "ses_a" } });
  await until(() => words(root).length > 0);
  expect(asked).toHaveLength(1);
  expect(asked[0].prompt).toContain("Hello there.");
  expect(asked[0].prompt).not.toContain("I added the menu.");
});

test("Given a staged undo in the host, When the person writes again, Then the undone request goes", async () => {
  const root = repo();
  const { session, prompt } = await host(root, async (text) =>
    text.includes("<<<\nadd a menu") ? 'Asked: "add a menu"' : "NONE",
  );
  session.time = { viewed: 1 };
  await prompt("add a menu", "msg_1");
  await until(() => words(root).length > 0);
  // OpenCode stamps the message after the hook has written its row.
  const created = Date.now() + 11;
  session.messages = [{ id: "msg_1", type: "user", time: { created }, text: "add a menu" }];
  session.revert = { messageID: "msg_1" };
  await prompt("thanks", "msg_2");
  await until(() => words(root).length === 0);
  expect(words(root)).toEqual([]);
});

test("Given an undo that the host commits before the next message, Then its request goes too; a redo keeps it", async () => {
  const root = repo();
  const { session, prompt, emit } = await host(root, async (text) =>
    text.includes("<<<\nadd a menu") ? 'Asked: "add a menu"' : "NONE",
  );
  session.time = { viewed: 1 };
  await prompt("add a menu", "msg_1");
  await until(() => words(root).length > 0);
  const revert = async (what: string) => {
    const data = { sessionID: "ses_a", revert: { messageID: "msg_1" } };
    emit({ type: `session.revert.${what}`, data });
    await Bun.sleep(30);
  };
  const listed = [{ id: "msg_1", type: "user", text: "add a menu" }];
  session.messages = listed;
  session.revert = { messageID: "msg_1" };
  await revert("staged");
  session.revert = undefined;
  await revert("cleared");
  await prompt("thanks", "msg_2");
  await Bun.sleep(30);
  expect(words(root)).toEqual(["add a menu"]);
  session.revert = { messageID: "msg_1" };
  await revert("staged");
  // As the terminal app does: by the next prompt nothing shows the undo.
  session.revert = undefined;
  session.messages = [];
  await revert("committed");
  await until(() => words(root).length === 0);
  await prompt("add a footer", "msg_3");
  expect(words(root)).toEqual([]);
});

test("Given a session that names no model, Then the model of its last answer counts, and before one the host's default", async () => {
  const root = repo();
  const { asked, session, prompt } = await host(root, async () => 'Asked: "add a menu"');
  session.time = { viewed: 1 };
  session.model = undefined;
  session.standard = OPUS;
  await prompt("add a menu", "msg_1");
  await until(() => asked.length === 1);
  expect(asked[0].model).toEqual({ id: "claude-haiku-5-5", providerID: "anthropic" });
  // Another provider answered since: its session is not read with Anthropic's model.
  session.messages = [
    {
      ...said("msg_2", 2, "Done."),
      model: { id: "gpt", providerID: "openai", variant: "default" },
    },
  ];
  await prompt("add a footer", "msg_3");
  await until(() => whyNotRead(root).length > 0);
  expect(whyNotRead(root).join()).toContain("no small model is known for openai");
  expect(asked).toHaveLength(1);
});

test("Given a small model out of its limit, Then it is not asked, the reason is said and the message is read after the reset", async () => {
  const root = repo();
  const { calls, typed } = boot(root, async () => "NONE");
  const now = Date.now();
  markExhausted("anthropic", new Date(now + 3_600_000), "5-hour limit");
  await typed("ses_a", "add a menu", "msg_1");
  expect(calls).toEqual([]);
  expect(whyNotRead(root).join()).toContain("usage limit until");
  setSystemTime(now + 2 * 3_600_000);
  await typed("ses_a", "add a footer", "msg_2");
  expect(calls.map(({ prompt }) => /<<<\n(.*)\n/u.exec(prompt)?.[1])).toEqual([
    "add a menu",
    "add a footer",
  ]);
  expect(whyNotRead(root)).toEqual([]);
});

const never = () => new Promise<void>(() => {});
const kept = (root: string) => {
  const read = reviewRequests(root);
  if (!read.ok) throw new Error(read.error);
  return read.value.map(({ text, how }) => [text, how]);
};

test("Given a message whose quote has a hyphen, Then it is read at once", async () => {
  const root = repo();
  const { calls, typed } = boot(root, async () => 'Asked: "re-sort the to-do list"');
  await typed("ses_a", "please re-sort the to-do list", "msg_1");
  expect(calls).toHaveLength(1);
  expect(words(root)).toEqual(["please re-sort the to-do list"]);
});

test("Given a call that never answers, throws at once or gives no text, Then the reason is said and nothing is lost", async () => {
  const failures: [Generate, string][] = [
    [() => new Promise(() => {}), "(slow)"],
    [
      () => {
        throw new Error("no such call");
      },
      "(error)",
    ],
    [async () => undefined as never, "(broken)"],
  ];
  for (const [fails, why] of failures) {
    const root = repo();
    const answers = [fails, async () => 'Asked: "add a menu"', async () => "NONE"];
    const { typed } = boot(root, (prompt) => answers.shift()!(prompt), {}, 30);
    await typed("ses_a", "add a menu", "msg_1");
    expect(whyNotRead(root).join()).toContain(why);
    await typed("ses_a", "thanks", "msg_2");
    expect(words(root)).toEqual(["add a menu"]);
    expect(whyNotRead(root)).toEqual([]);
  }
});

test("Given a host that does not answer, Then the reason is said and the message is read by itself once it does", async () => {
  const reasons = {
    session: "OpenCode did not tell about the session",
    models: "OpenCode did not list its models",
  };
  for (const call of ["session", "models"] as const) {
    const root = repo();
    const {
      calls,
      typed,
      host: box,
    } = boot(root, async () => 'Asked: "add a menu"', {}, 5_000, [100]);
    box.before[call] = never;
    await typed("ses_a", "add a menu", "msg_1");
    expect(calls).toEqual([]);
    expect(whyNotRead(root).join()).toContain(reasons[call]);
    delete box.before[call];
    await until(() => words(root).length > 0);
    expect(calls).toHaveLength(1);
    expect(calls[0].prompt).toContain("The menu is done.");
    expect(whyNotRead(root)).toEqual([]);
  }
});

test("Given a host that never answers, Then it is asked again only as often as the bound says", async () => {
  const root = repo();
  let asked = 0;
  const { typed, host: box } = boot(root, async () => "NONE", {}, 5_000, [10, 10]);
  box.before.session = async () => {
    asked += 1;
    throw new Error("gone");
  };
  await typed("ses_a", "add a menu", "msg_1");
  await Bun.sleep(200);
  expect(asked).toBe(3);
});

test("Given a reader that died with its claim, Then the message is read by itself once the claim has ended", async () => {
  const root = repo();
  const { calls, typed } = boot(root, async () => 'Asked: "add a menu"', {}, 5_000, [100]);
  const claim = createHash("sha256").update("opencode\0ses_a").digest("hex").slice(0, 32);
  const file = path.join(root, ".git", "workit", "hooks", `skills-${claim}.json.requests`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "");
  await typed("ses_a", "add a menu", "msg_1");
  expect(calls).toEqual([]);
  const old = new Date(Date.now() - 61_000);
  utimesSync(file, old, old);
  await until(() => words(root).length > 0);
  expect(calls).toHaveLength(1);
});

test("Given a host that never tells the last answer, Then the prompt goes on before that and the message is read", async () => {
  const root = repo();
  const { calls, host: box, hook, idle } = boot(root, async () => 'Asked: "add a menu"');
  box.before.answerBefore = never;
  await hook("ses_a", "add a menu", "msg_1");
  expect(calls).toEqual([]);
  await idle("ses_a");
  expect(calls).toHaveLength(1);
  expect(words(root)).toEqual(["add a menu"]);
});

test("Given a reading under way, When the plugin goes, Then nothing more is read and what is typed is kept", async () => {
  const root = repo();
  let fail: () => void = () => {};
  const {
    calls,
    hook,
    idle,
    stop,
    viewed,
    host: box,
  } = boot(
    root,
    () => new Promise((_resolve, reject) => (fail = () => reject(new Error("gone")))),
    {},
    5_000,
    [10, 10],
  );
  let looks = 0;
  const look = async () => void (looks += 1);
  box.before = { session: look, models: look, answerBefore: look };
  await hook("ses_a", "add a menu", "msg_1");
  await hook("ses_a", "add a footer", "msg_2");
  await until(() => calls.length === 1);
  const before = looks;
  void stop();
  fail();
  await idle("ses_a");
  await viewed("ses_a");
  await Bun.sleep(60);
  expect(looks).toBe(before);
  // Typed while the plugin goes: whose it is and what it answers, and no more.
  await hook("ses_a", "add a header", "msg_3");
  await idle("ses_a");
  await Bun.sleep(60);
  expect(looks).toBe(before + 2);
  expect(calls).toHaveLength(1);
  expect(kept(root)).toEqual([
    ["add a menu", "waiting"],
    ["add a footer", "waiting"],
    ["add a header", "waiting"],
  ]);
  const next = boot(root, async () => "NONE");
  await next.typed("ses_a", "thanks", "msg_4");
  expect(next.calls.map(({ prompt }) => /<<<\n(.*)\n/u.exec(prompt)?.[1])).toEqual([
    "add a menu",
    "add a footer",
    "add a header",
    "thanks",
  ]);
});

test("Given the host still tells of the session, When the plugin goes, Then nothing more is asked and the message is kept", async () => {
  for (const call of ["session", "models"] as const) {
    const root = repo();
    let go: () => void = () => {};
    const { calls, hook, idle, stop, host: box } = boot(root, async () => "NONE", {}, 5_000, [10]);
    const asked: string[] = [];
    for (const each of ["session", "models"] as const)
      box.before[each] = async () => {
        asked.push(each);
        if (each === call) await new Promise<void>((resolve) => (go = resolve));
      };
    await hook("ses_a", "add a menu", "msg_1");
    await until(() => asked.includes(call));
    const before = asked.length;
    void stop();
    go();
    await idle("ses_a");
    await Bun.sleep(30);
    expect(calls).toEqual([]);
    expect(asked).toHaveLength(before);
    expect(whyNotRead(root)).toEqual([]);
    expect(kept(root)).toEqual([["add a menu", "waiting"]]);
  }
});

test("Given a subagent's or a foreign session, When the plugin goes before the host has told, Then nothing is kept", async () => {
  for (const facts of [{ parentID: "ses_lead" }, { model: { id: "gpt", providerID: "openai" } }]) {
    const root = repo();
    const { hook, idle, stop } = boot(root, async () => "NONE", facts);
    void hook("ses_a", "add a menu", "msg_1");
    void stop();
    await idle("ses_a");
    expect(kept(root)).toEqual([]);
  }
});

test("Given a host that never tells whose session it is, When the plugin goes, Then the loss is said", async () => {
  const root = repo();
  const { hook, idle, stop, host: box } = boot(root, async () => "NONE");
  box.before.session = never;
  await hook("ses_a", "add a menu", "msg_1");
  void stop();
  await idle("ses_a");
  expect(whyNotRead(root).join()).toContain("unloaded before it could keep a message");
});

test("Given a first message that no screen has shown, When the plugin goes, Then nothing is said, as a script's run looks the same, and it is kept once somebody looks or writes", async () => {
  const again = {
    looks: async ({ viewed }: ReturnType<typeof boot>) => viewed("ses_a"),
    writes: async ({ typed }: ReturnType<typeof boot>) => typed("ses_a", "and a footer", "msg_2"),
  };
  for (const [how, act] of Object.entries(again)) {
    const root = repo();
    const plugin = boot(root, async () => "NONE", { viewed: undefined });
    await plugin.typed("ses_a", "add a menu", "msg_1");
    expect(whyNotRead(root)).toEqual([]);
    await plugin.stop();
    expect(whyNotRead(root)).toEqual([]);
    // Nor is a word of it on the disk.
    expect(kept(root)).toEqual([]);
    await act(plugin);
    expect(kept(root), how).toContainEqual(["add a menu", "waiting"]);
    expect(whyNotRead(root)).toEqual([]);
    expect(plugin.calls).toEqual([]);
  }
});

test("Given a message that waits to be tried again, When the plugin goes, Then it is not", async () => {
  const root = repo();
  let asked = 0;
  const { typed, stop, host: box } = boot(root, async () => "NONE", {}, 5_000, [20, 20]);
  box.before.session = async () => {
    asked += 1;
    throw new Error("gone");
  };
  await typed("ses_a", "add a menu", "msg_1");
  void stop();
  await Bun.sleep(80);
  expect(asked).toBe(1);
});

test("Given the plugin in a host, When it is unloaded while it looks at a session, Then the host is asked nothing more and the message is kept", async () => {
  const root = repo();
  const { asked, session, prompt, stop, looks, slowly } = await host(root, async () => "NONE");
  session.time = { viewed: 1 };
  session.model = undefined;
  session.standard = OPUS;
  await prompt("thanks", "msg_1");
  await until(() => asked.length === 1);
  const waiting: Array<() => void> = [];
  slowly(() => new Promise<void>((go) => waiting.push(go)));
  const typed = prompt("add a menu", "msg_2");
  // Each answer lets the next question come, until the reading looks at its session.
  for (let nth = 0; nth < 3; nth++) {
    await Bun.sleep(20);
    if (nth < 2) waiting.splice(0).forEach((go) => go());
  }
  const before = looks();
  void stop();
  slowly(async () => {});
  waiting.splice(0).forEach((go) => go());
  await typed;
  await until(() => kept(root).length === 2);
  await Bun.sleep(60);
  expect(looks()).toBe(before);
  expect(asked).toHaveLength(1);
  expect(kept(root)[1]).toEqual(["add a menu", "waiting"]);
});

test.if(process.platform !== "win32" && process.getuid?.() !== 0)(
  "Given a ledger that takes no row, When 20 messages come, Then the small model is asked 3 times at most",
  async () => {
    const root = repo();
    let isDown = true;
    const { calls, typed } = boot(
      root,
      async () => {
        if (isDown) throw new Error("gone");
        return "NONE";
      },
      {},
      5_000,
      [],
    );
    await typed("ses_a", "add a menu", "msg_0");
    const dir = path.join(root, ".git", "workit", "ledger");
    const files = readdirSync(dir).map((name) => path.join(dir, name));
    const mode = (file: number, folder: number) => {
      for (const each of files) chmodSync(each, file);
      chmodSync(dir, folder);
    };
    mode(0o444, 0o555);
    isDown = false;
    for (let nth = 1; nth <= 20; nth++) await typed("ses_a", `add item ${nth}`, `msg_${nth}`);
    mode(0o644, 0o755);
    expect(calls.length).toBeLessThanOrEqual(3);
    expect(whyNotRead(root).join()).toContain("the ledger cannot be written");
  },
);

test("Given messages behind a small model that is slow, When the unload has ended, Then each is kept once, without its answer", async () => {
  const root = repo();
  let answer: (text: string) => void = () => {};
  const { calls, hook, idle, stop } = boot(root, () => new Promise((go) => (answer = go)));
  await hook("ses_a", "add a menu", "msg_1");
  await until(() => calls.length === 1);
  await hook("ses_a", "add a footer", "msg_2");
  await hook("ses_a", "add a header", "msg_3");
  await stop();
  const all = ["add a menu", "add a footer", "add a header"];
  expect(kept(root)).toEqual(all.map((text) => [text, "waiting"]));
  answer('Asked: "add a menu"');
  await idle("ses_a");
  expect(kept(root).map(([text]) => text)).toEqual(all);
  expect(words(root)).toEqual(["add a menu"]);
  expect(calls).toHaveLength(1);
});

test("Given the plugin in a host, When its unload has ended, Then what was just typed is kept", async () => {
  const root = repo();
  const { session, prompt, stop, slowly } = await host(root, async () => "NONE");
  session.time = { viewed: 1 };
  await prompt("add a menu", "msg_1");
  await until(() => kept(root).length === 1);
  slowly(() => Bun.sleep(20));
  await prompt("add a footer", "msg_2");
  await stop();
  expect(kept(root).map(([text]) => text)).toEqual(["add a menu", "add a footer"]);
});

test("Given a host that has not told yet, When the plugin goes, Then the loss is said at once, and taken back when the message is kept", async () => {
  const cases = [
    { facts: {}, rows: [["add a menu", "waiting"]] },
    // A script's run, a subagent: nothing of the person's was lost.
    { facts: { viewed: undefined }, rows: [] },
    { facts: { parentID: "ses_lead" }, rows: [] },
  ];
  for (const { facts, rows } of cases) {
    const root = repo();
    let go: () => void = () => {};
    const { hook, stop, host: box } = boot(root, async () => "NONE", facts);
    box.before.session = () => new Promise<void>((resolve) => (go = resolve));
    await hook("ses_a", "add a menu", "msg_1");
    const ended = stop();
    // A host that cuts the unload off here leaves this.
    expect(whyNotRead(root).join()).toContain("unloaded before it could keep a message");
    go();
    await ended;
    expect(kept(root)).toEqual(rows);
    expect(whyNotRead(root)).toEqual([]);
  }
});

test("Given a reason from before, When an unload keeps the message after all, Then that reason stands again", async () => {
  const root = repo();
  const { hook, typed, stop, facts } = boot(root, async () => "NONE");
  Object.assign(facts, { model: { id: "gpt", providerID: "openai" } });
  await typed("ses_a", "add a menu", "msg_1");
  await hook("ses_a", "add a footer", "msg_2");
  await stop();
  expect(whyNotRead(root).join()).toContain("no small model is known for openai");
});

test("Given a host that no longer answers, When the plugin goes, Then its end does not wait as long as a look at the host may take", async () => {
  const root = repo();
  const plugin = boot(root, async () => "NONE", {}, 5_000, undefined, { hostMs: 60_000 });
  plugin.host.before.session = never;
  await plugin.hook("ses_a", "add a menu", "msg_2");
  // Would run into the test's own limit.
  await plugin.stop();
  expect(whyNotRead(root).join()).toContain("unloaded before it could keep a message");
});

const NINE = Array.from({ length: 9 }, (_, nth) => `add item ${nth + 1}`);
const asked = (calls: readonly { prompt: string }[]) =>
  calls.map(({ prompt }) => /<<<\n(.*)\n/u.exec(prompt)?.[1]);

test("Given nine messages that wait, one of them failing, Then all are read by themselves, in order, without the next message", async () => {
  const root = repo();
  let isDown = true;
  const { calls, hook } = boot(
    root,
    async () => {
      if (!isDown) return "NONE";
      isDown = false;
      throw new Error("gone");
    },
    {},
    5_000,
    [30, 30],
  );
  for (const [nth, text] of NINE.entries()) await hook("ses_a", text, `msg_${nth}`);
  await until(() => kept(root).filter(([, how]) => how === "read").length === 9);
  expect([...new Set(asked(calls))]).toEqual(NINE);
});

test("Given a message that no answer fits, Then it is given up after three tries and those behind it are read", async () => {
  const root = repo();
  const { calls, hook } = boot(
    root,
    async (prompt) => (prompt.includes("<<<\nadd item 1\n") ? "Sure, I will!" : "NONE"),
    {},
    5_000,
    [10],
  );
  for (const [nth, text] of NINE.entries()) await hook("ses_a", text, `msg_${nth}`);
  await until(() => kept(root).filter(([, how]) => how !== "waiting").length === 9);
  expect(kept(root).map(([, how]) => how)).toEqual(["failed", ...NINE.slice(1).map(() => "read")]);
  expect(calls).toHaveLength(11);
});

test("Given more waiting messages than one run reads, When the plugin starts, Then all are read without a message", async () => {
  const root = repo();
  const first = boot(root, never as never);
  await first.stop();
  const all = [...NINE, "add a menu", "add a footer", "add a header"];
  for (const [nth, text] of all.entries()) await first.hook("ses_a", text, `msg_${nth}`);
  await first.idle("ses_a");
  expect(kept(root).map(([, how]) => how)).toEqual(all.map(() => "waiting"));
  const next = boot(root, async () => "NONE", {}, 5_000, [10]);
  next.resume();
  await until(() => kept(root).every(([, how]) => how === "read"));
  expect(asked(next.calls)).toEqual(all);
});

test("Given a used-up limit, Then the message is read by itself once that has ended, and not before", async () => {
  const root = repo();
  const now = Date.now();
  const { calls, typed } = boot(root, async () => "NONE", {}, 5_000, [10]);
  markExhausted("anthropic", new Date(now + 3_600_000), "5-hour limit");
  await typed("ses_a", "add a menu", "msg_1");
  await Bun.sleep(60);
  expect(calls).toEqual([]);
  setSystemTime(now + 2 * 3_600_000);
  await until(() => kept(root)[0][1] === "read");
  expect(calls).toHaveLength(1);
});

test("Given the setting off or nothing that waits, When the plugin starts, Then it sets no timer", async () => {
  const root = repo();
  const plugin = boot(root, async () => "NONE");
  await plugin.stop();
  const timers = () => {
    const next = boot(root, async () => "NONE");
    const spy = spyOn(globalThis, "setTimeout");
    next.resume();
    const count = spy.mock.calls.length;
    spy.mockRestore();
    return count;
  };
  expect(timers()).toBe(0);
  await plugin.hook("ses_a", "add a menu", "msg_1");
  await plugin.idle("ses_a");
  expect(timers()).toBe(1);
  configure({ requests: "off" });
  expect(timers()).toBe(0);
});
