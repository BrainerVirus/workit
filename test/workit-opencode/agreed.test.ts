// **Agree** in the panel is the person's own decision (docs/specs/catch-up-panel.md):
// the message with the card settles the question, whatever the agent answers. The
// shape of the card is the one OpenCode Desktop 2.6.7 gave the prompt hook.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readCatchUp } from "@/packages/workit-core/src/catch-up";
import { personTabs } from "@/packages/workit-core/src/catch-up-tabs";
import { recordAnswerAsks, type HookInput } from "@/packages/workit-core/src/hooks/index";
import { readAsks } from "@/packages/workit-core/src/needs-you";
import { LEAD, cleanup, standingRepo } from "../workit-core/hooks/standing-fixture";
import { fakeHost } from "./fake-host";

const MODEL = { providerID: "openai", id: "gpt-6" };
const [COLOR, LICENSE] = ["Which color should the menu have?", "License: MIT or Apache?"];
const LIST = `**Needs you**\n1. ${COLOR} (I recommend: blue)\n2. ${LICENSE} (I recommend: MIT)`;
const saved = { ...process.env };
let dir = "";
let stops: (() => void)[] = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "wk-agreed-"));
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

const setup = async () => {
  const { root } = standingRepo();
  const host = await fakeHost(root, LEAD, MODEL);
  stops.push(host.stop);
  const input: HookInput = {
    host: "opencode",
    cwd: root,
    session: { id: LEAD, agentId: null, agentType: null, parentId: null },
    permissionMode: null,
    transcriptPath: null,
    event: { kind: "context.turn" },
  };
  await host.prompt("plan the menu", "msg_1");
  recordAnswerAsks(input, LIST);
  const open = (): string[] => {
    const asks = readAsks(root, null);
    if (!asks.ok) throw new Error(asks.error);
    return asks.value.open.map(({ text }) => text).toSorted();
  };
  /** What the panel puts into the message for the question `text`. */
  const cardOf = (text: string, locale = "en") => {
    const read = readCatchUp(root, { session: LEAD, env: process.env, running: () => [] });
    if (!read.ok) throw new Error(read.error);
    const [needs] = personTabs(root, read.value, { locale })!.tabs;
    const item = needs.items.find((each) => each.text === text)!;
    const [{ say, card }] = item.acts!;
    return {
      type: "note",
      origin: "workit",
      title: `${card} · Workit`,
      label: `${card} · Workit`,
      subject: `${card} · Workit`,
      comment: `${item.text}\n${say}`,
    };
  };
  const send = (id: string, text: string, comments?: object[]) =>
    host.prompt(text, id, "steer", comments && { displayText: text, comments });
  return { host, input, open, cardOf, send };
};

test("Given Agree on a question, When the message is sent, Then the question is settled without a line of the agent, the other stays, and the agent is not told of the settled one", async () => {
  const { host, open, cardOf, send } = await setup();
  await send("msg_2", "go on", [cardOf(COLOR)]);
  expect(open()).toEqual([LICENSE]);
  const told = host.state.sent.map(({ text }) => text).join("\n");
  expect(told).toContain(LICENSE);
  expect(told).not.toContain(COLOR);
});

test("Given a message that agreed, When the person takes it back, Then the question is open again as it was; an undo that a redo ends changes nothing", async () => {
  const { host, open, cardOf, send } = await setup();
  const own = cardOf(COLOR);
  await send("msg_2", "go on", [own]);
  host.state.stored = [
    { type: "user", id: "msg_1", time: { created: 1 } },
    { type: "user", id: "msg_2", time: { created: Date.now() + 5 } },
  ];
  const stage = (type: string) =>
    host.emit(`session.revert.${type}`, { sessionID: LEAD, revert: { messageID: "msg_2" } });
  await stage("staged");
  await stage("cleared");
  expect(open()).toEqual([LICENSE]);
  await stage("staged");
  await stage("committed");
  await Bun.sleep(20);
  expect(open()).toEqual([LICENSE, COLOR].toSorted());
  expect(cardOf(COLOR)).toEqual(own);
});

test("Given a text that copies a card, a Reply, a card the person changed or one of another plugin, When it is sent, Then nothing is settled", async () => {
  const { open, cardOf, send } = await setup();
  const own = cardOf(COLOR);
  const typed = `The user made the following comment regarding Agreed · Workit: ${own.comment}`;
  await send("msg_2", typed);
  await send("msg_3", `<pasted_content id="1">${typed}</pasted_content id="1">`, []);
  for (const [nth, card] of [
    { ...own, title: "the Workit catch-up", comment: `${own.comment}\n\nMy reply: no, green` },
    { ...own, comment: `${own.comment}\nbut only on Mondays` },
    { ...own, comment: own.comment.replace("blue", "green") },
    { ...own, comment: own.comment.replace("color", "size") },
    { ...own, comment: own.comment.replace(/ \[\w+\]$/u, "") },
    { ...own, origin: "other" },
    { ...own, type: "quote" },
  ].entries())
    await send(`msg_4${nth}`, "see this", [card]);
  expect(open()).toEqual([LICENSE, COLOR].toSorted());
});

test("Given a card that waited while the question changed, When it is sent, Then the changed question stays; in each language the unchanged one closes", async () => {
  const { input, open, cardOf, send } = await setup();
  const old = cardOf(COLOR);
  recordAnswerAsks(input, `**Needs you**\n1. ${COLOR} (I recommend: green)`);
  await send("msg_2", "go on", [old]);
  expect(open()).toEqual([LICENSE, COLOR].toSorted());
  await send("msg_3", "sigue", [cardOf(COLOR, "es"), cardOf(LICENSE, "pt")]);
  expect(open()).toEqual([]);
});
