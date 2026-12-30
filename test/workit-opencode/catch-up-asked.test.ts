// `/workit-catch-up` in OpenCode Desktop and the terminal: the registered command puts the text of
// `workit catch-up` on the screen, starts no model turn, and what it told does not come by itself.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { LEAD, cleanup, standingRepo } from "../workit-core/hooks/standing-fixture";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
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
  for (const stop of stops.splice(0)) stop();
  cleanup();
  for (const key of ["WORKIT_CONFIG_DIR", "WORKIT_STATE_DIR"])
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  rmSync(dir, { recursive: true, force: true });
});

/** A person who left five hours ago; meanwhile a PR merged and the agent asked something. */
const setup = async (time?: { created: number; updated: number; busy?: number; idle?: number }) => {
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
  const host = await fakeHost(root, LEAD, MODEL, time ? { time } : {});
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
