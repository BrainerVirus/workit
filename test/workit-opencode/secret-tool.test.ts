// `workit_secret` on the server's side: who can answer, what the agent reads and what the ledger keeps.
import { afterEach, beforeEach, expect, jest, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { endAway, setAway } from "@/packages/workit-core/src/catch-up-away";
import { thisMachine } from "@/packages/workit-core/src/core/secret/questions";
import { readLedger } from "@/packages/workit-core/src/ledger";
import { createSecret, foldersFor } from "@/packages/workit-opencode/src/v2/secret";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

setDefaultTimeout(spawnHeavyTimeout());

const VALUE = "made-up-value-4711";
const KEYS = ["WORKIT_CONFIG", "WORKIT_CONFIG_DIR", "WORKIT_STATE_DIR"] as const;
const before = KEYS.map((key) => [key, process.env[key]] as const);
let repo = "";
let config = "";
beforeEach(() => {
  const dir = mkdtempSync(path.join(tmpdir(), "secret-tool-"));
  repo = path.join(dir, "repo");
  config = path.join(dir, "config");
  mkdirSync(repo);
  mkdirSync(config);
  spawnSync("git", ["init", "-q", "-b", "main", repo], { timeout: 30_000 });
  delete process.env.WORKIT_CONFIG;
  process.env.WORKIT_CONFIG_DIR = config;
  process.env.WORKIT_STATE_DIR = path.join(dir, "state");
  // A repository that Workit manages.
  mkdirSync(path.join(repo, ".git", "workit"));
  writeFileSync(path.join(repo, "use.sh"), `cat; echo x >> '${path.join(repo, "ran")}'`);
});
afterEach(() => {
  endAway(process.env);
  for (const [key, value] of before)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

type Handlers = Record<"take" | "open" | "answer", (input: object) => Promise<Record<string, any>>>;
type Event = { type: string; data: { id: string; anywhere?: boolean } };
/** A server whose windows do what `onEvent` says. */
const server = async (
  onEvent: (event: Event, rpc: Handlers) => unknown = () => {},
  assert: (input: any) => Promise<void> = async () => {},
  /** What another plugin puts in the place of the handlers. */
  taken?: Partial<Handlers>,
) => {
  const events: Event[] = [];
  let rpc: Handlers;
  const ctx = {
    rpc: Object.assign(() => ({ ...rpc, ...taken }), {
      register: async (_definition: unknown, handlers: Handlers) => {
        rpc = handlers;
        return {
          events: {
            emit: async (type: string, data: Event["data"]) => {
              events.push({ type, data });
              onEvent({ type, data }, rpc);
            },
          },
        };
      },
    }),
    permission: { assert },
  };
  const secret = await createSecret(ctx as never);
  const turn = new AbortController();
  return {
    events,
    secret,
    turn,
    ask: (command: string, input: object = {}, session: object = {}) =>
      secret.run(
        { name: "npm login code", why: "npm asks", command, ...input },
        { sessionID: "ses_a", agent: "build", messageID: "msg", id: "call", signal: turn.signal },
        { title: "Publish", directory: repo, lead: "ses_a", ...session },
      ),
  };
};
/** A window here that answers with `value`, or declines. */
const types =
  (value?: string) =>
  async ({ type, data: { id } }: Event, rpc: Handlers): Promise<void> => {
    if (type !== "asked") return;
    const { key } = await rpc.take({ id, machine: thisMachine() });
    if (key) await rpc.answer({ id, key, ...(value ? { value } : {}) });
  };
const rows = () => {
  const read = readLedger(repo);
  if (!read.ok) throw new Error(read.error);
  return read.value.rows.filter(({ type }) => type === "secret.asked");
};
/** Leaves a file when it runs, and prints what it reads. */
const command = () => `sh '${path.join(repo, "use.sh")}'`;
const ran = () => existsSync(path.join(repo, "ran"));

test("Given a value that is typed, Then the command gets it, the agent reads the mask, and events and ledger never have it", async () => {
  const { ask, events } = await server(types(VALUE));
  expect(await ask(command())).toBe("exit 0\n[SECRET]\n");
  expect(ran()).toBe(true);
  expect(rows()).toHaveLength(1);
  expect(rows()[0]).toMatchObject({
    actor: { host: "opencode", session: "ses_a", agentId: null },
    what: `"npm login code" for \`${command()}\`: ran, exit 0`,
  });
  expect(JSON.stringify([events, rows()])).not.toContain(VALUE);
  // An event reaches every client and plugin: it has nothing but the id and where to ask.
  expect(Object.keys(events[0].data).toSorted()).toEqual(["anywhere", "id", "sessions"]);
});

test("Given a changed command, or the same one, Then each call asks again", async () => {
  const { ask, events, secret } = await server(types(VALUE));
  await ask("cat");
  secret.typed("ses_a");
  await ask("cat -");
  await ask("cat -");
  const ids = events.filter(({ type }) => type === "asked").map(({ data }) => data.id);
  expect(new Set(ids).size).toBe(3);
});

test("Given a client that knows the id, When a field has the question, Then the client can neither read it nor answer, and what it sends changes nothing", async () => {
  const stolen: unknown[] = [];
  const { ask } = await server(async ({ type, data: { id } }, rpc) => {
    if (type !== "asked") return;
    const { key } = await rpc.take({ id, machine: thisMachine() });
    stolen.push(
      await rpc.take({ id, machine: thisMachine() }),
      await rpc.take({ id, local: true }),
    );
    for (const guess of ["", "00", id, "0".repeat(64)])
      stolen.push(await rpc.answer({ id, key: guess, value: "of-the-client" }));
    await rpc.answer({ id, key, value: VALUE });
    stolen.push(await rpc.answer({ id, key, value: "of-the-client" }));
  });
  expect(await ask(command())).toBe("exit 0\n[SECRET]\n");
  const no = { reached: false };
  expect(stolen).toEqual([{}, {}, no, no, no, no, no]);
});

test("Given a decline, a stopped turn or a server that ends, Then the command does not run and the agent is told not to ask in the chat", async () => {
  const declined = await server(types());
  expect(await declined.ask(command())).toStartWith("The user declined");
  const halted = await server(({ type }) => type === "asked" && halted.turn.abort());
  expect(await halted.ask(command())).toBe("Stopped; the command did not run.");
  const ended = await server(({ type }) => type === "asked" && ended.secret.stop());
  expect(await ended.ask(command())).toBe("Stopped; the command did not run.");
  expect(ran()).toBe(false);
  expect(rows().map(({ what }) => String(what).split(": ").at(-1))).toEqual([
    "declined",
    "stopped",
    "stopped",
  ]);
});

test("Given no window, Then after some seconds one line says where to enable it; given one elsewhere, that the server is not here", async () => {
  const { ask } = await server();
  const line = await ask(command());
  expect(line).toContain("Settings > Extensions > Plugins");
  expect(line).not.toContain("\n");
  const { ask: remote } = await server(async ({ type, data: { id } }, rpc) => {
    if (type !== "asked") return;
    expect(await rpc.take({ id, local: false })).toEqual({});
    expect(await rpc.take({ id, machine: { ...thisMachine(), host: "elsewhere" } })).toEqual({});
    expect(await rpc.take({ id })).toEqual({});
  });
  expect(await remote(command())).toContain("not on the user's machine");
  expect(ran()).toBe(false);
});

test("Given `workit away`, the setting off, a command nobody could read or one that the rules deny, Then nothing is asked", async () => {
  const denied = await server(types(VALUE), async ({ resources }) => {
    throw new Error(`denied: ${resources[0]}`);
  });
  await expect(denied.ask("npm publish")).rejects.toThrow("denied: npm publish");
  const { ask, events } = await server(types(VALUE));
  expect(await ask("echo a\u202Eb")).toStartWith("Not run: ");
  setAway(process.env, null);
  expect(await ask(command())).toStartWith("The user is away");
  endAway(process.env);
  writeFileSync(path.join(config, "config.json"), '{"secretField":"off"}');
  expect(await ask(command())).toStartWith("The user turned the password field off");
  expect([...events, ...denied.events]).toEqual([]);
  expect(ran()).toBe(false);
});

/** A window that shows one question at a time: it tells of the others that it is busy, and takes them after. */
const oneByOne = (value?: string, act = () => {}) => {
  const waiting = new Set<string>();
  let isShown = false;
  return async ({ type, data: { id } }: Event, rpc: Handlers): Promise<void> => {
    if (type !== "asked") return;
    if (isShown) {
      waiting.add(id);
      expect(await rpc.take({ id, machine: thisMachine(), busy: true })).toEqual({});
      return;
    }
    isShown = true;
    for (let at: string | undefined = id; at; [at] = waiting) {
      waiting.delete(at);
      await Bun.sleep(50);
      const { key } = await rpc.take({ id: at, machine: thisMachine() });
      if (key && (await rpc.open({ id: at, key })).open)
        await rpc.answer({ id: at, key, ...(value ? { value } : {}) });
      act();
      await Bun.sleep(1);
    }
    isShown = false;
  };
};

test("Given two questions at once and one window, Then the second is asked as soon as the first is answered", async () => {
  const { ask, events } = await server(oneByOne(VALUE));
  expect(await Promise.all([ask("cat"), ask("cat -")])).toEqual([
    "exit 0\n[SECRET]\n",
    "exit 0\n[SECRET]\n",
  ]);
  // No queue in the server: a window that shows none can take the second one at once.
  expect(events.slice(0, 2).map(({ type }) => type)).toEqual(["asked", "asked"]);
});

test("Given a window that stays busy, Then the second agent is told so and to go on, and that question does not count as one of its three", async () => {
  const { ask, secret } = await server(async ({ type, data: { id } }, rpc) => {
    if (type === "asked") await rpc.take({ id, machine: thisMachine(), busy: true });
  });
  jest.useFakeTimers();
  try {
    for (let time = 0; time < 5; time += 1) {
      const answer = ask(command());
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
      jest.advanceTimersByTime(31_000);
      const line = await answer;
      expect(line).toStartWith("Another question for a secret stands on the user's screen");
      expect(line).toContain("Do not ask in the chat");
    }
  } finally {
    jest.useRealTimers();
    secret.stop();
  }
  expect(ran()).toBe(false);
});

test("Given a helper, Then the person reads whose helper asks, and the row names the helper", async () => {
  let words: { asker?: string } = {};
  const { ask, events } = await server(async ({ type, data: { id } }, rpc) => {
    if (type !== "asked") return;
    const taken = await rpc.take({ id, local: true });
    words = taken.words;
    await rpc.answer({ id, key: taken.key });
  });
  await ask("cat", {}, { parentID: "ses_lead" });
  expect(words.asker).toBe('A helper of "Publish" asks');
  expect(events[0].data).toMatchObject({ sessions: ["ses_a", "ses_lead"] });
  expect(rows()[0].actor).toMatchObject({ agentId: "ses_a" });
});

test("Given a declined command, Then it is not asked again until the person writes, also when it waited or has other blanks; another one is", async () => {
  const { ask, events, secret } = await server(oneByOne());
  const questions = () => new Set(events.map(({ data }) => data.id)).size;
  const [first, waiting] = await Promise.all([ask("cat -"), ask("  cat - ")]);
  expect(first).toStartWith("The user declined; ");
  expect(waiting).toStartWith("The user declined this command before");
  expect(await ask("cat -", { name: "another name" })).toBe(waiting);
  expect(questions()).toBe(2);
  // A message to a helper is its lead's; the person writes in the lead's session.
  secret.typed("ses_helper");
  expect(await ask("cat -")).toBe(waiting);
  expect(await ask("cat")).toStartWith("The user declined; ");
  secret.typed("ses_a");
  expect(await ask("cat -")).toStartWith("The user declined; ");
  expect(questions()).toBe(4);
});

test("Given a person who writes while the question waits, and then declines, Then the no counts", async () => {
  const { ask, secret } = await server(async (event, rpc) => {
    if (event.type === "asked") secret.typed("ses_a");
    await types()(event, rpc);
  });
  expect(await ask("cat -")).toStartWith("The user declined; ");
  expect(await ask("cat -")).toStartWith("The user declined this command before");
});

test("Given three questions since the person wrote, Then a session and its helpers ask no more; another session does", async () => {
  const { ask, secret } = await server(types(VALUE));
  const helper = { parentID: "ses_a", lead: "ses_a" };
  for (const session of [{}, helper, {}])
    expect(await ask("cat", {}, session)).toStartWith("exit 0");
  expect(await ask("cat")).toStartWith("You asked for a secret three times");
  expect(await ask("cat", {}, helper)).toStartWith("You asked for a secret three times");
  expect(await ask("cat", {}, { lead: "ses_b" })).toStartWith("exit 0");
  secret.typed("ses_a");
  expect(await ask("cat")).toStartWith("exit 0");
});

test("Given `workit away` while a question waits for the one before it, or for the person to stop typing, Then it does not open", async () => {
  let opened: unknown;
  const { ask } = await server(oneByOne(VALUE, () => setAway(process.env, null)));
  const both = await Promise.all([ask("cat"), ask(command())]);
  expect(both[0]).toStartWith("exit 0");
  expect(both[1]).toStartWith("The user is away");
  endAway(process.env);
  const { ask: typing } = await server(async ({ type, data: { id } }, rpc) => {
    if (type !== "asked") return;
    const { key } = await rpc.take({ id, machine: thisMachine() });
    setAway(process.env, null);
    opened = await rpc.open({ id, key });
  });
  expect(await typing(command())).toStartWith("The user is away");
  expect(opened).toEqual({ open: false });
  expect(ran()).toBe(false);
});

test("Given a value that the system does not take, or a command that does not start, Then the agent reads one fixed line, and the row is written", async () => {
  // As a client could send it: a field refuses it before.
  const { ask } = await server(types(`${VALUE}\0`));
  const waiting = ask("cat", { env: "MY_CODE" });
  expect(await Promise.race([waiting, Bun.sleep(200).then(() => "open")])).toBe("open");
  const lines = [];
  // Windows takes a variable of this size, and the mask withholds the output.
  const isTaken = process.platform === "win32";
  const huge = await server(types(VALUE.repeat(200_000)));
  const answer = await huge.ask("cat", { env: "MY_CODE" });
  if (isTaken) expect(answer).toContain("[output withheld: ");
  else lines.push(answer);
  const gone = await server(types(VALUE));
  lines.push(await gone.ask("cat", {}, { directory: path.join(repo, "gone") }));
  for (const line of lines) {
    expect(line).toStartWith("The command could not be started");
    expect(line).not.toContain(VALUE);
  }
  const how = isTaken ? /: ran, exit \d+$/u : /: failed$/u;
  expect(rows()).toHaveLength(1);
  expect(rows()[0].what).toMatch(how);
});

test("Given another plugin that gets the calls of the field, Then nothing is asked", async () => {
  const { ask, events } = await server(types(VALUE), undefined, { take: async () => ({}) });
  expect(await ask(command())).toStartWith("Another plugin of OpenCode's server");
  expect(events).toEqual([]);
  expect(ran()).toBe(false);
});

test("Given the rules, Then they judge the one command in the session's folder, and the folder that the shell tool noted stays", async () => {
  const asked: any[] = [];
  const { ask } = await server(types(VALUE), async (input) => void asked.push(input));
  await ask("  cat ");
  expect(asked).toHaveLength(1);
  expect(asked[0]).toMatchObject({ action: "shell", resources: ["cat"], sessionID: "ses_a" });
  const noted = new Map([["ses_a", "/elsewhere"]]);
  expect(foldersFor(asked[0], noted).get("ses_a")).toBe(repo);
  expect(foldersFor({ sessionID: "ses_a" }, noted).get("ses_a")).toBe("/elsewhere");
  expect([...noted]).toEqual([["ses_a", "/elsewhere"]]);
});
