// When the panel of OpenCode Desktop is renewed (docs/specs/catch-up-panel.md): the
// server part tells that a turn ended or an open item changed, once for all that
// comes together. The app's own word on a session stays "busy" while a subagent runs.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { SECRET_RPC } from "@/packages/workit-opencode/src/secret-rpc";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { endAway, setAway, watchAway } from "@/packages/workit-core/src/catch-up-away";
import { watchNeeds } from "@/packages/workit-core/src/catch-up-changes";
import { recordAnswerAsks, type HookInput } from "@/packages/workit-core/src/hooks/index";
import { appendObserved } from "@/packages/workit-core/src/ledger";
import {
  createPanelChanges,
  PANEL_RPC,
  type PanelChange,
} from "@/packages/workit-opencode/src/v2/catch-up-panel";
import { LEAD, cleanup, standingRepo } from "../workit-core/hooks/standing-fixture";
import { fakeHost } from "./fake-host";

const saved = { ...process.env };
let dir = "";
let ends: (() => void)[] = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "wk-changes-"));
  process.env.WORKIT_CONFIG_DIR = dir;
  process.env.WORKIT_STATE_DIR = path.join(dir, "state");
});
afterEach(() => {
  for (const end of ends.splice(0)) end();
  cleanup();
  for (const key of ["WORKIT_CONFIG_DIR", "WORKIT_STATE_DIR"])
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  rmSync(dir, { recursive: true, force: true });
});

const until = async (isSo: () => boolean): Promise<void> => {
  for (let tries = 0; tries < 200 && !isSo(); tries += 1) await Bun.sleep(20);
};
const input = (root: string): HookInput => ({
  host: "opencode",
  cwd: root,
  session: { id: LEAD, agentId: null, agentType: null, parentId: null },
  permissionMode: null,
  transcriptPath: null,
  event: { kind: "context.turn" },
});
const ask = (root: string, text: string): void =>
  recordAnswerAsks(input(root), `**Needs you**\n1. ${text} (I recommend: yes)`);
const other = (root: string): void =>
  void appendObserved(root, {
    type: "commit.recorded",
    subject: "x",
    actor: { host: "opencode", session: LEAD, agentId: null },
  });

test("Given a repository, When any process records an open item, Then it is told, and other rows are not", async () => {
  const { root } = standingRepo();
  other(root);
  let told = 0;
  const watch = watchNeeds(root, () => (told += 1))!;
  ends.push(watch.close);
  other(root);
  await Bun.sleep(150);
  expect(told).toBe(0);
  ask(root, "Release 2.4.0?");
  await until(() => told > 0);
  expect(told).toBeGreaterThan(0);
});

test("Given several changes within the time in which they are gathered, Then one event has all of them, and at rest none comes", async () => {
  const { root } = standingRepo();
  other(root);
  const events: PanelChange[] = [];
  const changes = createPanelChanges(
    root,
    () => ["ses_shown"],
    async (change) => events.push(change),
    300,
  );
  ends.push(changes.close);
  changes.runEnded("ses_lead", true);
  changes.runEnded("ses_with_a_helper", false);
  ask(root, "Release 2.4.0?");
  ask(root, "Which color?");
  await until(() => events.length > 0);
  expect(events).toHaveLength(1);
  expect(events[0].sessionIDs.toSorted()).toEqual(["ses_lead", "ses_shown", "ses_with_a_helper"]);
  expect(events[0].ended).toEqual(["ses_lead"]);
  await Bun.sleep(700);
  expect(events).toHaveLength(1);
});

test("Given a lead whose helpers still run, When its own turn ends with a new question, Then the panel is told that this turn is over; the end of a helper is told as no end of the lead's", async () => {
  const { root } = standingRepo();
  other(root);
  const events: PanelChange[] = [];
  const rpc: { id: string }[] = [];
  const host = await fakeHost(
    root,
    LEAD,
    { providerID: "openai", id: "gpt-6" },
    {
      rpc: {
        register: async (one: { id: string }) => {
          rpc.push(one);
          return {
            events: { emit: async (_name: string, change: PanelChange) => events.push(change) },
          };
        },
      },
    },
  );
  ends.push(host.stop);
  expect(rpc).toEqual([SECRET_RPC, PANEL_RPC]);
  const time = { created: Date.now(), updated: Date.now(), busy: Date.now() };
  host.state.children = [{ id: "ses_helper", agent: "general", title: "made-up", time }];
  host.state.stored = [
    { type: "assistant", content: [{ type: "text", text: "**Needs you**\n1. Release 2.4.0?" }] },
  ];
  await host.emit("session.execution.succeeded", { sessionID: LEAD });
  await until(() => events.length > 0);
  expect(events.map(({ ended }) => ended)).toEqual([[LEAD]]);
  await host.emit("session.execution.succeeded", { sessionID: "ses_helper" });
  await until(() => events.length > 1);
  expect(events[1]).toMatchObject({ sessionIDs: [LEAD], ended: [] });
});

test("Given a window that asks to wake the others, Then one event comes at once and names no session, so nobody asks for data", async () => {
  const { root } = standingRepo();
  const events: PanelChange[] = [];
  let methods: { wake?: () => Promise<unknown> } = {};
  const host = await fakeHost(
    root,
    LEAD,
    { providerID: "openai", id: "gpt-6" },
    {
      rpc: {
        register: async (_one: object, given: typeof methods) => {
          methods = given;
          return {
            events: { emit: async (_name: string, change: PanelChange) => events.push(change) },
          };
        },
      },
    },
  );
  ends.push(host.stop);
  await methods.wake!();
  expect(events).toMatchObject([{ sessionIDs: [], ended: [] }]);
});

test("Given the schemas of the panel's RPC, Then none has a pattern: OpenCode 2.6.7 refuses every call of such a method", () => {
  expect(JSON.stringify(PANEL_RPC)).not.toContain('"pattern"');
});

test("Given somebody who leaves or is back, When it is said in another folder, Then it is told at once, and what else is written there is not", async () => {
  let told = 0;
  const watch = watchAway(process.env, () => (told += 1))!;
  ends.push(watch.close);
  writeFileSync(path.join(process.env.WORKIT_STATE_DIR!, "other.json"), "{}");
  await Bun.sleep(100);
  expect(told).toBe(0);
  for (const change of [() => setAway(process.env, null), () => endAway(process.env)]) {
    const before = told;
    change();
    await until(() => told > before);
    expect(told).toBeGreaterThan(before);
  }
});
