// The catch-up in a T3 Code thread on OpenCode: T3 Code draws only what the agent writes there, so the
// agent says it, and it counts as told only once its answer has it. The ids are the ones that
// T3 Code 0.1.18 gave its prompts in a throwaway server.
import { afterEach, beforeEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { t3AntigravityPluginDirs } from "@/packages/workit-cli/src/admin/antigravity-install";
import { readAway, setAway } from "@/packages/workit-core/src/catch-up-away";
import { t3StateDbPath } from "@/packages/workit-core/src/hooks/t3-state";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import fixture from "../fixtures/t3-code/not-the-person.json";
import { MINUTE, clockAt, wasHere } from "../workit-core/hooks/catch-up-fixture";
import { LEAD, cleanup } from "../workit-core/hooks/standing-fixture";
import { MODEL, awayHost } from "../workit-opencode/away-host";

setDefaultTimeout(spawnHeavyTimeout());

const COMMAND = "wk-catch-up";
const CLAUDE = { providerID: "claude-agent", id: "claude-opus-5" };
const RUNNING = { created: 1, updated: 40, busy: 30, idle: 20 };
const T3_RULE = { action: "t3-code-*", resource: "*", effect: "deny" };
const saved = { ...process.env };
let dir = "";
let stops: (() => void)[] = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "wk-t3-"));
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

const turn = (nth: number): string =>
  `msg_t3_turn_${LEAD}:run-attempt:${nth}:${1_798_745_000_000 + nth}`;
const steer = (nth: number): string => `msg_t3_steer_${LEAD}:message:${nth}`;

/** A person who left five hours ago (away-host.ts). */
const setup = async (...given: Parameters<typeof awayHost>) => {
  const { root, host } = await awayHost(...given);
  stops.push(host.stop);
  return {
    root,
    host,
    /** What the agent was asked to say, each time. */
    asked: () =>
      host.state.sent.filter(({ text }) => text.includes("shows them nothing of Workit")),
    /** What an app of OpenCode draws of the catch-up. */
    lines: () =>
      host.state.sent.filter(({ description }) =>
        /^(?:Needs you|You were away)/u.test(description ?? ""),
      ),
    /** The run ends, and this is all that the agent wrote in it. */
    answers: async (text: string, how = "succeeded") => {
      const time = { created: Date.now(), completed: Date.now() };
      host.state.stored.push({ type: "assistant", time, content: [{ type: "text", text }] });
      await host.emit(`session.execution.${how}`, { sessionID: LEAD });
      await Bun.sleep(20);
    },
  };
};
/** As an agent sets it that takes it as Markdown. */
const SAID = "**Needs you (1)**\n1. Pick a color. *I recommend: blue*\n\n";
const linesOf = (text: string): string => /```\n([^]+)\n```/u.exec(text)![1];

for (const model of [MODEL, CLAUDE])
  test(`Given ${model.id} in a T3 Code thread, When the person is back, Then no line that nobody sees is sent, the agent is asked to say it, and once it did it is told`, async () => {
    const { host, asked, lines, answers } = await setup(undefined, model);
    await host.prompt("hello", turn(1));
    expect(lines()).toEqual([]);
    expect(asked()).toHaveLength(1);
    const said = linesOf(asked()[0].text);
    expect(said).toContain("Needs you (1)  1. Pick a color   I recommend: blue");
    expect(said).toMatch(/^Away +5 h/mu);
    await answers(`\`\`\`\n${said}\n\`\`\`\nHello.`);
    await host.prompt("go on", turn(2));
    expect(asked()).toHaveLength(1);
    expect(lines()).toEqual([]);
  });

test("Given an agent that says another thing, or a run that is stopped or fails, Then it is still owed: the next message asks again, and OpenCode's own app draws it", async () => {
  for (const [text, how] of [
    ["Hello.", "succeeded"],
    [SAID, "succeeded"],
    ["", "interrupted"],
    ["", "failed"],
  ] as const) {
    const { host, asked, lines, answers } = await setup();
    await host.prompt("hello", turn(1));
    await answers(text, how);
    await host.prompt("go on", turn(2));
    expect(asked(), `${text} ${how}`).toHaveLength(2);
    await answers(text, how);
    await host.prompt("and here", "msg_1f2e3d4c5b6a");
    expect(asked(), `${text} ${how}`).toHaveLength(2);
    expect(lines(), `${text} ${how}`).toHaveLength(1);
  }
});

test("Given a server that ends before the agent said it, Then it is still owed", async () => {
  const { host, asked } = await setup();
  await host.prompt("hello", turn(1));
  const back = path.join(process.env.WORKIT_STATE_DIR!, "person.back");
  expect(JSON.parse(readFileSync(back, "utf8"))).toMatchObject({ held: expect.any(String) });
  await host.stop();
  expect(JSON.parse(readFileSync(back, "utf8")).held).toBeUndefined();
  expect(asked()).toHaveLength(1);
});

test("Given a run, When the person steers it from T3 Code, Then the agent hears after the next tool what to say, once", async () => {
  const { host, asked, answers } = await setup(RUNNING);
  await host.prompt("hello", steer(1));
  expect(asked()).toHaveLength(0);
  await host.after();
  await host.after();
  await host.prompt("one more thing", steer(2));
  await host.after();
  expect(asked()).toHaveLength(1);
  await answers(linesOf(asked()[0].text));
  await host.prompt("go on", steer(3));
  await host.after();
  expect(asked()).toHaveLength(1);
});

test("Given a message of another agent, Then it brings no catch-up, and the person's own does after it", async () => {
  const { host, asked, answers } = await setup();
  const label =
    '[T3 Code: the agent in T3 thread "thread:parent" sent this message, not the user.]\n\nGo on.';
  await host.prompt(label, turn(1));
  await answers("Done.");
  expect(asked()).toHaveLength(0);
  await host.prompt("hello", turn(2));
  expect(asked()).toHaveLength(1);
});

for (const isAnnounced of [true, false])
  test(`Given a question that waits, When the person leaves (${isAnnounced ? "announced" : "unannounced"}) and a delegated task ends 70 minutes later with its result, Then they are told the question when they are back`, async () => {
    clockAt(12);
    const { root, host, asked, answers } = await setup();
    wasHere(root, 75);
    if (isAnnounced) setAway(process.env, null);
    setSystemTime(new Date(Date.now() + 70 * MINUTE));
    await host.prompt(fixture.labels["delegated task with its result"], turn(1));
    await answers("The parser is done.");
    expect(asked()).toHaveLength(0);
    expect(readAway() !== null).toBe(isAnnounced);
    // Under four hours after the task, over four after the person.
    setSystemTime(new Date(Date.now() + 200 * MINUTE));
    await host.prompt("hello", turn(2));
    expect(asked()).toHaveLength(1);
    expect(asked()[0].text).toContain("Pick a color");
    expect(readAway()).toBeNull();
  });

test("Given an older answer with the very same lines, When the agent leaves them out now, Then it is still owed", async () => {
  const { host, asked, answers } = await setup();
  await host.prompt("hello", turn(1));
  const time = { created: Date.now() - MINUTE, completed: Date.now() - MINUTE };
  const content = [{ type: "text", text: linesOf(asked()[0].text) }];
  host.state.stored.push({ type: "assistant", time, content });
  await answers("Hello.");
  await host.prompt("go on", turn(2));
  expect(asked()).toHaveLength(2);
});

test("Given a run whose end never came, When the person writes again, Then what the agent said counts as told, and what it left out is owed", async () => {
  for (const isSaid of [true, false]) {
    const { host, asked } = await setup();
    await host.prompt("hello", turn(1));
    const time = { created: Date.now(), completed: Date.now() };
    const text = isSaid ? linesOf(asked()[0].text) : "Hello.";
    host.state.stored.push({ type: "assistant", time, content: [{ type: "text", text }] });
    await host.prompt("go on", turn(2));
    expect(asked(), String(isSaid)).toHaveLength(isSaid ? 1 : 2);
    const back = readFileSync(path.join(process.env.WORKIT_STATE_DIR!, "person.back"), "utf8");
    expect(back === "", String(isSaid)).toBe(isSaid);
  }
});

test("Given a thread of T3 Code that the person opens in OpenCode Desktop, When they give the command there, Then its window gets the card, and the agent is asked nothing", async () => {
  const cards: unknown[] = [];
  const { host, asked, answers } = await setup(undefined, MODEL, async ({ id }, rpc) => {
    if (id) cards.push(await rpc.take({ id }));
  });
  await host.prompt("hello", turn(1));
  await answers(linesOf(asked()[0].text));
  await host.rpc!.back({ session: LEAD });
  await host.command(COMMAND);
  expect([cards.length, asked().length]).toEqual([1, 1]);
});

test("Given a window of OpenCode Desktop beside it, Then a prompt from T3 Code offers it no card, and one from Desktop does", async () => {
  const cards: unknown[] = [];
  const { host, asked, answers } = await setup(undefined, MODEL, async ({ id }, rpc) => {
    if (id) cards.push(await rpc.take({ id }));
  });
  await host.prompt("hello", turn(1));
  expect([cards.length, asked().length]).toEqual([0, 1]);
  await answers("Hello.");
  await host.prompt("hello", "msg_1f2e3d4c5b6a");
  expect([cards.length, asked().length]).toEqual([1, 1]);
});

test("Given the command in a T3 Code thread, Then the agent answers with it in a turn, and only then it is told", async () => {
  for (const known of ["a prompt", "the history", "the session"]) {
    const { host, asked, lines, answers } = await setup();
    if (known === "a prompt") {
      await host.prompt("hello", turn(1));
      await answers("Hello.");
    } else if (known === "the history") host.state.stored.push({ type: "user", id: turn(1) });
    else host.state.permissions = [T3_RULE];
    const before = asked().length;
    await host.command(COMMAND);
    const [own] = asked().slice(before);
    expect(own, known).toMatchObject({ resume: true });
    expect(own.text, known).toContain("ran /wk-catch-up");
    expect(own.text, known).toContain("Pick a color");
    expect(lines(), known).toEqual([]);
    await answers(linesOf(own.text));
    await host.prompt("go on", turn(2));
    expect(asked(), known).toHaveLength(before + 1);
  }
});

test("Given the command that the agent did not answer, or that the server refused, Then the short one comes with the next message", async () => {
  for (const isRefused of [true, false]) {
    const { host, asked, answers } = await setup();
    host.state.permissions = [T3_RULE];
    if (isRefused) {
      host.state.refuses = 1;
      await expect(host.command(COMMAND)).rejects.toThrow("the session is gone");
    } else {
      await host.command(COMMAND);
      await answers("Hello.");
    }
    const before = asked().length;
    await host.prompt("hello", turn(1));
    expect(asked()).toHaveLength(before + 1);
    expect(asked().at(-1)!.text).toContain("is back");
  }
});

test("Given an announced absence, When the person writes from T3 Code soon after, Then the agent says that away is on, since their app does not show it", async () => {
  const { host } = await setup();
  setAway(process.env, null);
  await host.prompt("hello", turn(1));
  const texts = host.state.sent.map(({ text }) => text).join("\n");
  expect(texts).toContain("so say it: Workit: away is on since");
  expect(texts).not.toContain("the user sees on their screen that away is on");
});

test("Given T3 Code's data in a folder of the person's own, Then T3CODE_HOME names it, and Workit's own variable goes first", () => {
  const home = path.join(dir, "home");
  const make = (base: string): string => {
    const plugins = path.join(base, "userdata", "providers", "antigravity", "hash", "config");
    mkdirSync(plugins, { recursive: true });
    writeFileSync(path.join(base, "userdata", "statev2.sqlite"), "");
    return path.join(base, "userdata");
  };
  const [moved, other, usual] = [make(`${home}/t3`), make(`${dir}/other`), make(`${home}/.t3`)];
  for (const [env, userdata] of [
    [{ T3CODE_HOME: `${home}/t3` }, moved],
    [{ T3CODE_HOME: "~/t3" }, moved],
    [{ T3CODE_HOME: `${home}/t3`, T3_USERDATA_DIR: other }, other],
    [{ T3CODE_HOME: " " }, usual],
    [{}, usual],
  ] as const) {
    const given: NodeJS.ProcessEnv = { HOME: home, ...env };
    expect(t3StateDbPath(given)).toBe(path.join(userdata, "statev2.sqlite"));
    expect(t3AntigravityPluginDirs(home, given)).toEqual([
      path.join(userdata, "providers", "antigravity", "hash", "config", "plugins"),
    ]);
  }
  expect(existsSync(path.join(home, "~"))).toBe(false);
});
