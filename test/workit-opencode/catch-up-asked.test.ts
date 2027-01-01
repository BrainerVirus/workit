// `/wk-catch-up` in OpenCode Desktop and the terminal: the registered command puts the text of
// `workit catch-up` on the screen, starts no model turn, and what it told does not come by itself.
import { afterEach, beforeEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { LEAD, cleanup } from "../workit-core/hooks/standing-fixture";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import {
  overviewOnReturn,
  recordPersonSeen,
  type HookInput,
} from "@/packages/workit-core/src/hooks/index";
import { leaveOldNotesLine, oldNotesToldAt } from "@/packages/workit-core/src/hooks/old-notes-told";
import { waitingForPerson } from "@/packages/workit-core/src/needs-you";
import { MODEL, awayHost } from "./away-host";
import { fakeHost, user } from "./fake-host";

setDefaultTimeout(spawnHeavyTimeout());

const COMMAND = "wk-catch-up";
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

/** A person who left five hours ago (away-host.ts). */
const setup = async (...given: Parameters<typeof awayHost>) => {
  const made = await awayHost(...given);
  stops.push(made.host.stop);
  return made;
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

test("Given a person who is back, When they run /wk-catch-up, Then the screen has the text of `workit catch-up`, no turn starts, and it does not come by itself after", async () => {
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
  expect(first).toContain("the user ran /wk-catch-up. The catch-up is on their");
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

const backFile = () => path.join(process.env.WORKIT_STATE_DIR!, "person.back");
/** The catch-up that comes by itself: only the whole text says what runs when nothing does. */
const shorts = (host: Host): string[] =>
  host.state.sent.flatMap(({ description }) =>
    description.startsWith(SHOWN) && !description.includes("\nRunning ") ? [SHOWN] : [],
  );

test("Given the command during a run and then a server that stops or crashes, Then the short one comes with the next message, once", async () => {
  for (const end of ["stops", "crashes"]) {
    const { root, host } = await setup(RUNNING);
    await host.command(COMMAND);
    if (end === "stops") await host.stop();
    else {
      // What a process leaves that had this pid before.
      const { mtime } = statSync(backFile());
      const left = JSON.parse(readFileSync(backFile(), "utf8"));
      writeFileSync(backFile(), JSON.stringify({ ...left, held: `${process.pid}:1` }));
      utimesSync(backFile(), mtime, mtime);
    }
    const next = await fakeHost(root, LEAD, MODEL);
    stops.push(next.stop);
    await next.prompt("hello", "msg_1");
    await next.prompt("go on", "msg_2");
    expect(shorts(next), end).toEqual([SHOWN]);
  }
});

test("Given a server that refuses the text of the command, at once or after a run, Then the short one comes with the next message, once", async () => {
  for (const time of [undefined, RUNNING]) {
    const { host } = await setup(time);
    host.state.refuses = 1;
    await host.command(COMMAND).catch(() => undefined);
    await host.after();
    expect(heads(host)).toEqual([]);
    for (const id of ["msg_1", "msg_2"]) {
      await host.prompt("hello", id);
      await host.after();
    }
    expect(shorts(host)).toEqual([SHOWN]);
    expect(heads(host)).toEqual([SHOWN]);
  }
});

test("Given a command that waits for a run, When the person types in another window of the machine, Then nothing shows there, and the whole text comes once", async () => {
  const { root, host } = await setup(RUNNING);
  await host.command(COMMAND);
  const other: HookInput = {
    host: "codex_cli",
    cwd: root,
    session: { id: "s-other", agentId: null, agentType: null, parentId: null },
    permissionMode: null,
    transcriptPath: null,
    event: { kind: "context.turn" },
  };
  const typesThere = () => overviewOnReturn(other, recordPersonSeen(other, "hi"));
  expect(typesThere()).toBeNull();
  await host.after();
  expect(heads(host)).toEqual([SHOWN]);
  expect(shorts(host)).toEqual([]);
  expect(typesThere()).toBeNull();
});

test("Given a server that refuses it three times, Then the agent is asked to say so, once, and the person's later messages try no more", async () => {
  const ASKS =
    "their catch-up could not be shown on their screen. Tell them in one line: /wk-catch-up shows it.";
  const { host } = await setup();
  host.state.refuses = 3;
  const asked: boolean[] = [];
  for (const id of ["msg_1", "msg_2", "msg_3", "msg_4"]) {
    await host.prompt("hello", id);
    const { system } = await host.request([user("hello", id)]);
    asked.push(JSON.stringify(system).includes(ASKS));
  }
  expect(asked).toEqual([false, false, true, false]);
  expect(heads(host)).toEqual([]);

  const agent = await setup(undefined, { providerID: "claude-agent", id: "claude-opus-5" });
  agent.host.state.refuses = 3;
  for (const id of ["msg_1", "msg_2", "msg_3", "msg_4", "msg_5"])
    await agent.host.prompt("hello", id);
  const texts = agent.host.state.sent.map(({ text }) => text).join("\n");
  expect(texts.split(ASKS)).toHaveLength(2);
  expect(heads(agent.host)).toEqual([]);
});

test("Given a catch-up that waits too long behind a run three times, Then one line says that it could not be shown", async () => {
  const { host } = await setup(RUNNING);
  for (const id of ["msg_1", "msg_2", "msg_3"]) {
    await host.prompt("hello", id);
    setSystemTime(new Date(Date.now() + 11 * 60_000));
  }
  await host.after();
  await host.prompt("go on", "msg_4");
  await host.after();
  expect(heads(host)).toEqual([]);
  expect(
    host.state.sent.filter(({ description }) =>
      description.includes("The catch-up could not be shown: /wk-catch-up shows it."),
    ),
  ).toHaveLength(1);
});

const NOTES = "Workit: the old notes of proj/a are deleted for good in a week.";

test("Given old notes that are deleted in a week, When the person writes, Then a line on the screen says it once, and one that the server refuses is still owed", async () => {
  const { host } = await setup(undefined, MODEL);
  await host.prompt("I am back", "msg_1");
  leaveOldNotesLine(NOTES);
  host.state.refuses = 1;
  await host.prompt("go on", "msg_2");
  expect(oldNotesToldAt()).toBeNull();
  await host.prompt("go on", "msg_3");
  expect(oldNotesToldAt()).not.toBeNull();
  await host.prompt("and now", "msg_4");
  expect(host.state.sent.filter(({ description }) => description.includes(NOTES))).toHaveLength(1);
});

test("Given a thread of T3 Code, which shows only what the agent writes, Then the old notes count as told once the answer has the line", async () => {
  const { host } = await setup(undefined, MODEL);
  await host.prompt("I am back", "msg_1");
  leaveOldNotesLine(NOTES);
  await host.prompt("go on", "msg_t3_turn_1");
  expect(host.state.sent.at(-1)!.text).toContain(NOTES);
  await answers(host, "Done.");
  expect(oldNotesToldAt()).toBeNull();
  await host.prompt("go on", "msg_t3_turn_2");
  await answers(host, `Hello.\n\n${NOTES}\n\nDone.`);
  expect(oldNotesToldAt()).not.toBeNull();
});

test("Given a session whose folder was packed, When the person goes on in it, Then the agent hears how to have it back, once, and again after a compaction", async () => {
  const { host } = await setup(undefined, MODEL);
  const store = path.join(process.env.WORKIT_STATE_DIR!, "old-notes", "proj");
  const at = new Date().toISOString();
  mkdirSync(store, { recursive: true });
  writeFileSync(path.join(store, "x.tar.zst"), "x");
  const note = { name: "proj/x", from: path.join(dir, "x"), session: LEAD, packedAt: at, used: at };
  writeFileSync(
    path.join(store, "x.json"),
    JSON.stringify({ ...note, format: "zstd", file: "x.tar.zst", parts: [1, 0, 0] }),
  );
  const told = () =>
    host.state.sent.filter(({ text }) => text.includes("workit gc --restore proj/x")).length;
  await host.prompt("go on", "msg_1");
  await host.prompt("and now", "msg_2");
  expect(told()).toBe(1);
  await host.emit("session.compaction.ended", { sessionID: LEAD, text: "a summary" });
  await Bun.sleep(100);
  await host.prompt("go on", "msg_3");
  expect(told()).toBe(2);
});
