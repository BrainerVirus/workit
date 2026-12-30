// `/workit-catch-up` in OpenCode Desktop and the terminal: the registered command puts the text of
// `workit catch-up` on the screen, starts no model turn, and what it told does not come by itself.
import { afterEach, beforeEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { LEAD, cleanup, standingRepo } from "../workit-core/hooks/standing-fixture";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import { waitingForPerson } from "@/packages/workit-core/src/needs-you";
import { fakeHost, user } from "./fake-host";

setDefaultTimeout(spawnHeavyTimeout());

const COMMAND = "workit-catch-up";
const MODEL = { providerID: "openai", id: "gpt-6" };
const RUNNING = { created: 1, updated: 40, busy: 30, idle: 20 };
const saved = { ...process.env };
let dir = "";
let stops: (() => void)[] = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "wk-asked-"));
  process.env.WORKIT_CONFIG_DIR = dir;
  process.env.WORKIT_STATE_DIR = path.join(dir, "state");
});
afterEach(() => {
  setSystemTime();
  for (const stop of stops.splice(0)) stop();
  cleanup();
  for (const key of ["WORKIT_CONFIG_DIR", "WORKIT_STATE_DIR"])
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  rmSync(dir, { recursive: true, force: true });
});

/** A person who left five hours ago; meanwhile a PR merged and the agent asked something. */
const setup = async (
  time?: { created: number; updated: number; busy?: number; idle?: number },
  model: Record<string, unknown> = MODEL,
) => {
  const { root } = standingRepo();
  const store = path.join(root, ".git", "workit");
  const at = (ago: number) => new Date(Date.now() - ago * 60_000);
  const row = (ago: number, type: string, more = {}) =>
    `${JSON.stringify({
      v: 1,
      id: `${type}-${ago}`,
      at: at(ago).toISOString(),
      type,
      actor: { host: "opencode", session: LEAD, agentId: null },
      branch: null,
      head: null,
      observer: "workit_cli",
      ...more,
    })}\n`;
  for (const each of ["ledger", "hooks"]) mkdirSync(path.join(store, each), { recursive: true });
  writeFileSync(
    path.join(store, "ledger", "ledger.jsonl"),
    [
      row(300, "person.seen"),
      row(90, "pr.merged", { pr: 7, title: "fix(report): the last day counts" }),
      row(60, "needs.asked", {
        item: "a1b2c3d4e5f6",
        text: "Pick a color",
        recommend: "blue",
        via: "list",
      }),
    ].join(""),
  );
  mkdirSync(process.env.WORKIT_STATE_DIR!, { recursive: true });
  for (const each of [path.join(store, "hooks"), process.env.WORKIT_STATE_DIR!]) {
    writeFileSync(path.join(each, "person.seen"), "");
    utimesSync(path.join(each, "person.seen"), at(300), at(300));
  }
  const host = await fakeHost(root, LEAD, model, time ? { time } : {});
  stops.push(host.stop);
  return { root, host };
};

/** What the CLI prints in this session. */
const printed = async (cwd: string): Promise<string> => {
  let out = "";
  const code = await main(["catch-up"], {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: LEAD, NO_COLOR: "1" },
    stdout: (text: string) => void (out += text),
    stderr: () => {},
  });
  expect(code).toBe(0);
  return out.trimEnd();
};

test("Given a person who is back, When they run /workit-catch-up, Then the screen has the text of `workit catch-up`, no turn starts, and it does not come by itself after", async () => {
  const { root, host } = await setup();
  const text = await printed(root);
  expect(text).toContain("1. Pick a color   I recommend: blue");
  await host.command(COMMAND);
  expect(host.state.sent).toHaveLength(1);
  const [message] = host.state.sent;
  expect(message.description).toStartWith("Needs you (1)  1. Pick a color   I recommend: blue\n");
  expect(message.description).toEndWith("\nAway           5 h, 1 thing is new");
  // Under that head it says what the verb says.
  const words = (from: string) => from.slice(from.indexOf("\nDone")).replaceAll(/ +/gu, " ");
  expect(words(message.description)).toStartWith(words(text));
  expect(message.resume).toBe(false);
  expect(host.state.prompts).toEqual([]);
  await host.prompt("hello", "msg_1");
  expect(host.state.sent.filter(({ description }) => description.includes("Away"))).toEqual([
    message,
  ]);
});

test("Given the command, Then the model reads one line on what is on the screen beside the next message, and a turn that no message began is told to do nothing", async () => {
  const { host } = await setup();
  await host.command(COMMAND);
  const [{ text, metadata }] = host.state.sent;
  const shown = { ...user(text), metadata };
  const beside = await host.request([shown, user("go on")]);
  const first = beside.messages[0].content[0].text;
  expect(first).toContain("the user ran /workit-catch-up. The catch-up is on their");
  expect(first).not.toContain("Pick a color");
  const alone = await host.request([shown]);
  expect(alone.messages.at(-1)!.content[0].text).toContain("There is nothing to do");
});

test("Given a session in which nothing ran yet, When the person asks, Then it shows at once", async () => {
  const { host } = await setup({ created: 1, updated: 1 });
  await host.command(COMMAND);
  expect(host.state.sent).toHaveLength(1);
});

test("Given a run, When the person asks, Then it waits for the next tool or the end of the run, whichever is first, and shows once", async () => {
  for (const type of ["succeeded", "failed", "interrupted"]) {
    const { host } = await setup(RUNNING);
    await host.command(COMMAND);
    await host.command(COMMAND);
    expect(host.state.sent, type).toEqual([]);
    await host.emit(`session.execution.${type}`, { sessionID: LEAD });
    await Bun.sleep(100);
    await host.after();
    const shown = host.state.sent.filter(({ description }) =>
      description.startsWith("Needs you (1)"),
    );
    expect(shown, type).toHaveLength(1);
  }
  const { host } = await setup(RUNNING);
  await host.command(COMMAND);
  await host.after();
  expect(host.state.sent.at(-1)!.description).toStartWith("Needs you (1)  1. Pick a color");
});

type Host = Awaited<ReturnType<typeof setup>>["host"];
/** The first lines of what the person saw of the catch-up. */
const heads = (host: Host): string[] =>
  host.state.sent.flatMap(({ description }) =>
    /^(?:Needs you|You were away)/u.test(description) ? [description.split("\n")[0]] : [],
  );
const SHOWN = "Needs you (1)  1. Pick a color   I recommend: blue";
const open = (root: string): number => {
  const read = waitingForPerson(root, LEAD);
  return read.ok ? read.value.length : -1;
};
/** The run ends with this answer. */
const answers = async (host: Host, text: string): Promise<void> => {
  const now = Date.now();
  host.state.time = { created: 1, updated: now, busy: now - 1, idle: now };
  host.state.stored = [
    {
      type: "assistant",
      id: "msg_a",
      time: { created: now, completed: now },
      finish: "stop",
      content: [{ type: "text", text }],
      model: MODEL,
    },
  ];
  await host.emit("session.execution.succeeded", { sessionID: LEAD });
  await Bun.sleep(300);
};
/** One run is over, so that the plugin knows where the next one starts. */
const ranOnce = async (host: Host): Promise<void> => {
  await host.emit("session.execution.succeeded", { sessionID: LEAD });
  await Bun.sleep(200);
};

test("Given a question that nobody answered, When the person only runs the command or a `!` line, Then the agent's Settled line closes nothing; after a message of theirs right behind it does", async () => {
  for (const sign of ["command", "shell"]) {
    const { root, host } = await setup();
    await ranOnce(host);
    if (sign === "command") await host.command(COMMAND);
    else await host.emit("session.shell.started", { sessionID: LEAD });
    await Bun.sleep(100);
    await answers(host, "All done.\n\n- Settled: blue it is [a1b2c3]");
    expect(open(root), sign).toBe(1);
    await host.prompt("blue it is", "msg_1");
    await answers(host, "Then blue.\n\n- Settled: blue it is [a1b2c3]");
    expect(open(root), sign).toBe(0);
  }
});

test("Given only the command or a `!` line, Then the agent cannot say for the person that they leave; after a message it can", async () => {
  for (const sign of ["command", "shell"]) {
    const { root, host } = await setup();
    if (sign === "command") await host.command(COMMAND);
    else await host.emit("session.shell.started", { sessionID: LEAD });
    await Bun.sleep(100);
    const away = () =>
      main(["away"], {
        cwd: root,
        env: { ...process.env, WORKIT_SESSION_ID: LEAD, WORKIT_HOST: "opencode" },
        stdout: () => {},
        stderr: () => {},
      });
    expect(await away(), sign).not.toBe(0);
    await host.prompt("I am leaving now", "msg_1");
    expect(await away(), sign).toBe(0);
    rmSync(path.join(process.env.WORKIT_STATE_DIR!, "away.json"));
  }
});

test("Given a `!` line after five hours, Then it ends the absence: the catch-up comes with the next message, once", async () => {
  const { host } = await setup();
  await host.emit("session.shell.started", { sessionID: LEAD });
  await Bun.sleep(100);
  await host.prompt("go on", "msg_1");
  await host.prompt("and this", "msg_2");
  expect(heads(host)).toEqual([SHOWN]);
});

test("Given the command during a run and a message before it shows, or a return that waits behind a run and then the command, Then only the text of the command shows", async () => {
  const first = await setup(RUNNING);
  await first.host.command(COMMAND);
  await first.host.prompt("go on", "msg_1");
  const second = await setup(RUNNING);
  await second.host.prompt("go on", "msg_1");
  await second.host.command(COMMAND);
  for (const { host } of [first, second]) {
    await host.after();
    await host.after();
    expect(heads(host)).toEqual([SHOWN]);
    // The whole one says what runs, also when nothing does.
    expect(host.state.sent.map(({ description }) => description).join("\n")).toContain("Running ");
  }
});

test("Given a catch-up that the server refused, Then the next message brings it, once, and the agent hears of it only then", async () => {
  for (const model of [MODEL, { providerID: "claude-agent", id: "claude-opus-5" }]) {
    const { host } = await setup(undefined, model);
    host.state.refuses = 1;
    await host.prompt("hello", "msg_1");
    expect(heads(host), model.id).toEqual([]);
    await host.prompt("again", "msg_2");
    await host.prompt("and this", "msg_3");
    expect(heads(host), model.id).toEqual([SHOWN]);
    const notes = host.state.sent.map(({ text }) => text).join("\n");
    expect(notes.match(/the user was away/gu), model.id).toHaveLength(1);
  }
});

test("Given a catch-up that waited longer than ten minutes behind a run, Then it is not shown with its old times, and the next message brings it", async () => {
  const { host } = await setup(RUNNING);
  await host.prompt("hello", "msg_1");
  setSystemTime(new Date(Date.now() + 11 * 60_000));
  await host.after();
  expect(heads(host)).toEqual([]);
  await host.prompt("go on", "msg_2");
  await host.after();
  expect(heads(host)).toEqual([SHOWN]);
});
