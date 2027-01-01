// When the card of T3 Code, the notice or nothing comes (docs/specs/catch-up.md#the-card-in-t3-code).
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { createMcpServer } from "@/packages/workit-mcp/src/index";
import { serveCard } from "@/packages/workit-mcp/src/card/serve";
import { recordAnswerAsks } from "@/packages/workit-core/src/hooks/index";
import { noteDraws } from "@/packages/workit-core/src/hooks/catch-up-thread";
import { asksInSession } from "@/packages/workit-core/src/needs-you";
import {
  ask,
  clockAt,
  HOSTS,
  input,
  repo,
  roots,
  seen,
  types,
  wasHere,
  work,
  type Host,
} from "./catch-up-fixture";
import { tempRoot } from "./hook-fixtures";

const [CLAUDE, CODEX] = HOSTS as readonly Host[];
const MARKS = {
  claude_code: { CLAUDE_CODE_ENTRYPOINT: "t3-code" },
  codex_cli: { CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "T3 Code" },
};
const TOOL = {
  claude_code: "mcp__plugin_workit_workit__workit_card",
  codex_cli: "mcp__workit__workit_card",
};
const NAMES = ["CLAUDE_CODE_ENTRYPOINT", "CODEX_INTERNAL_ORIGINATOR_OVERRIDE", "WORKIT_STATE_DIR"];
const before = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
const put = (values: Record<string, string | undefined>) => {
  for (const [name, value] of Object.entries(values))
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
};
/** A thread of the app, where the server of the plugin has started before. */
const inT3 = (host: Host) => {
  put(MARKS[host.host]);
  noteDraws(host.host);
};
beforeEach(() => {
  clockAt(15);
  const state = tempRoot("workit-thread-");
  roots.push(state);
  mkdirSync(state, { recursive: true });
  put({ ...Object.fromEntries(NAMES.map((name) => [name, undefined])), WORKIT_STATE_DIR: state });
});
afterEach(() => put(before));
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const PUBLISH = "Publish 1.8.0 tonight?";
const away = (session = "s-a") =>
  repo([seen(300, session), ...work(295, 200, session), ask(190, PUBLISH, session)]);
const asked = ({ host }: Host, shown: { screen?: string; model: string }) =>
  shown.model.includes(`is one call to ${TOOL[host]}.`);

const CAN_DRAW = {
  extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
};
/** What the app does: it starts the plugin's server, and its page speaks with that. */
const app = async ({ host }: Host, cwd: string, { draws = true, session = "s-a" } = {}) => {
  const [mine, its] = InMemoryTransport.createLinkedPair();
  const env = { ...process.env, CLAUDE_CODE_SESSION_ID: session, CLAUDE_PROJECT_DIR: cwd };
  if (host === "claude_code") await serveCard(env, its);
  else
    await createMcpServer(
      "codex_cli",
      { current: async () => Promise.reject(new Error("the plugin's own folder")) },
      env,
    ).connect(its);
  const client = new Client({ name: "t3", version: "1" }, { capabilities: draws ? CAN_DRAW : {} });
  await client.connect(mine);
  const meta = { threadId: session, "x-codex-turn-metadata": { workspaces: { [cwd]: {} } } };
  const textOf = (reply: unknown) =>
    (reply as { content: { text: string }[] }).content[0]?.text ?? "";
  return {
    tools: async () =>
      (await client.listTools()).tools.filter(({ name }) => name.startsWith("workit_card")),
    /** The agent's call, and the page that the app keeps of it. */
    show: async () => {
      const said = textOf(
        await client.callTool({ name: "workit_card", arguments: {}, _meta: meta }),
      );
      const { contents } = await client.readResource({ uri: "ui://workit/catch-up" });
      const html = (contents[0] as { text: string }).text;
      const data = /<script id="data" type="application\/json">([\s\S]*?)<\/script>/u.exec(html)!;
      return { said, html, data: JSON.parse(data[1]) };
    },
    /** What the page asks once it is on the screen. */
    fetch: async (card: string) =>
      JSON.parse(textOf(await client.callTool({ name: "workit_card_data", arguments: { card } }))),
  };
};

for (const host of [CLAUDE, CODEX]) {
  test(`${host.host}: Given the person is back in a thread of T3 Code, When they write, Then the agent is asked for the card in the measured words and no notice shows`, () => {
    inT3(host);
    const shown = types(away(), "s-a", {}, host);
    expect(shown.screen).toBeUndefined();
    expect(shown.model).toContain(
      `Workit: the user is back after 5 h and has not seen what happened. Your first action this turn, before any other tool call or text, is one call to ${TOOL[host.host]}. It draws the catch-up card on their screen, so do not repeat or summarize what it returns. Then do what their message asks, as usual. Call it only this once in the session.`,
    );
  });

  test(`${host.host}: Given the page fetched the card, When the person writes again, Then nothing comes`, async () => {
    inT3(host);
    const root = away();
    types(root, "s-a", {}, host);
    const { show, fetch } = await app(host, root);
    const { said, data } = await show();
    expect(said).not.toContain("Publish");
    expect(data.card.asks.map(({ text }: { text: string }) => text)).toEqual([PUBLISH]);
    expect((await fetch(data.id)).card).toEqual(data.card);
    const next = types(root, "s-a", {}, host);
    expect(next.screen).toBeUndefined();
    expect(asked(host, next)).toBe(false);
  });

  for (const [what, calls] of [
    ["the agent left the tool out", false],
    ["the tool ran but no page fetched the card", true],
  ] as const)
    test(`${host.host}: Given ${what}, When the person writes again, Then the notice comes, once`, async () => {
      inT3(host);
      const root = away();
      types(root, "s-a", {}, host);
      if (calls) await (await app(host, root)).show();
      const next = types(root, "s-a", {}, host);
      expect(next.screen).toContain(PUBLISH);
      expect(asked(host, next)).toBe(false);
      expect(types(root, "s-a", {}, host).screen).toBeUndefined();
    });

  test(`${host.host}: Given another app, Then the notice comes as before and no tool is offered`, async () => {
    const root = away();
    const shown = types(root, "s-a", {}, host);
    expect(shown.screen).toContain(PUBLISH);
    expect(asked(host, shown)).toBe(false);
    expect(await (await app(host, root)).tools()).toEqual([]);
  });

  test(`${host.host}: Given T3 Code, Then the card's tool is always loaded and the page's own is hidden from the model`, async () => {
    inT3(host);
    const root = away();
    const [card, data] = await (await app(host, root)).tools();
    expect(card).toMatchObject({
      name: "workit_card",
      annotations: { readOnlyHint: true },
      _meta: { "anthropic/alwaysLoad": true, ui: { resourceUri: "ui://workit/catch-up" } },
    });
    expect(data).toMatchObject({
      name: "workit_card_data",
      annotations: { readOnlyHint: true },
      _meta: { ui: { visibility: ["app"] } },
    });
    expect(await (await app(host, root, { draws: false })).tools()).toEqual([]);
  });

  for (const draws of [true, false])
    test(`${host.host}: Given the app ${draws ? "draws" : "does not draw"} pages, Then the ${draws ? "card" : "notice"} comes`, async () => {
      put(MARKS[host.host]);
      const root = away();
      await (await app(host, root, { draws })).tools();
      const shown = types(root, "s-a", {}, host);
      expect(asked(host, shown)).toBe(draws);
      expect(shown.screen === undefined).toBe(draws);
    });

  test(`${host.host}: Given the person was not away, Then nothing comes`, () => {
    inT3(host);
    const shown = types(repo([seen(5), ...work(4, 1)]), "s-a", {}, host);
    expect(shown.screen).toBeUndefined();
    expect(asked(host, shown)).toBe(false);
  });

  test(`${host.host}: Given the page opens again after a second absence, Then that one is still owed`, async () => {
    inT3(host);
    const root = away();
    types(root, "s-a", {}, host);
    const { show, fetch } = await app(host, root);
    const { data } = await show();
    await fetch(data.id);
    clockAt(21);
    wasHere(root, 6 * 60 - 1);
    await fetch(data.id);
    recordAnswerAsks({ ...input(root), host: host.host }, "**Needs you**\n1. Which door?");
    expect(asked(host, types(root, "s-a", {}, host))).toBe(true);
  });

  test(`${host.host}: Given a comment from the card, When it arrives as the person's message, Then the agent is told its id and its line closes the question`, () => {
    inT3(host);
    const root = repo([seen(20)]);
    const at = { ...input(root), host: host.host };
    recordAnswerAsks(
      at,
      `**Needs you**\n1. ${PUBLISH} (I recommend: after the fix)\n2. Which door?`,
    );
    const open = () => {
      const read = asksInSession(root, "s-a");
      return read.ok ? read.value.open : [];
    };
    const prompt = `> ${PUBLISH}\n> I recommend: after the fix\n\nyes, tonight`;
    const { model } = types(root, "s-a", { prompt }, host);
    const id = open()
      .find(({ text }) => text === PUBLISH)!
      .item.slice(0, 6);
    expect(model).toContain(`the user wrote on a quote of what you asked: [${id}] "${PUBLISH}"`);
    recordAnswerAsks(at, `Published.\n\n- Settled: published [${id}]`);
    expect(open().map(({ text }) => text)).toEqual(["Which door?"]);
    put({ CLAUDE_CODE_ENTRYPOINT: undefined, CODEX_INTERNAL_ORIGINATOR_OVERRIDE: undefined });
    expect(types(root, "s-a", { prompt }, host).model).not.toContain("wrote on a quote");
  });
}

test("Given words of an agent with markup, Then the page has them as data that ends no element", async () => {
  inT3(CLAUDE);
  const text = "Keep </script><img src=x onerror=alert(1)> in the page?";
  const root = repo([seen(300), ...work(295, 200), ask(190, text)]);
  types(root);
  const { html, data } = await (await app(CLAUDE, root)).show();
  expect(data.card.asks[0].text).toBe(text);
  expect(html).not.toContain("<img");
  expect(html.match(/<\/script>/gu)).toHaveLength(2);
});

test("Given the page's source, Then it writes no HTML, loads nothing from outside and has no password field", () => {
  const page = readFileSync(
    path.join(import.meta.dir, "../../../packages/workit-mcp/src/card/page.html"),
    "utf8",
  );
  expect(page).not.toMatch(/innerHTML|outerHTML|insertAdjacent|document\.write|password/u);
  expect(page).not.toMatch(/(?:src|href)="|@import|url\(/u);
});
