// When the card of T3 Code, the notice or nothing comes (docs/specs/catch-up.md#the-card-in-t3-code).
import { afterAll, afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { createMcpServer } from "@/packages/workit-mcp/src/index";
import { catchUpStep } from "@/packages/workit-claude-code/src/catch-up";
import { serveCard } from "@/packages/workit-mcp/src/card/serve";
import { dispatchHook, recordAnswerAsks } from "@/packages/workit-core/src/hooks/index";
import { RECOMMEND_MAX, TEXT_MAX, cut } from "@/packages/workit-core/src/hooks/needs-you";
import { stateDir } from "@/packages/workit-core/src/core/workit-paths.mjs";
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
import { fixture, tempRoot } from "./hook-fixtures";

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
afterEach(async () => {
  put(before);
  for (const server of running.splice(0)) await server.close();
});
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const PUBLISH = "Publish 1.8.0 tonight?";
const away = (session = "s-a") =>
  repo([seen(300, session), ...work(295, 200, session), ask(190, PUBLISH, session)]);
const asked = ({ host }: Host, shown: { screen?: string; model: string }) =>
  shown.model.includes(`is one call to ${TOOL[host]}.`);

/** What the page sends. */
const commentOn = (quote: string) =>
  `${quote
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n")}\n\nyes, tonight`;
const CAN_DRAW = {
  extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
};
const PACKAGES = path.join(import.meta.dir, "../../../packages");
const running: Transport[] = [];
/** The server as its host starts it: Codex hands over few variables beside those that its file names. */
const ownProcess = (host: string, env: NodeJS.ProcessEnv): Transport => {
  const isCodex = host === "codex_cli";
  const home = tempRoot("workit-thread-home-");
  roots.push(home);
  mkdirSync(home, { recursive: true });
  const file = path.join(PACKAGES, "workit-codex/.mcp.json");
  const named: string[] = JSON.parse(readFileSync(file, "utf8")).mcpServers.workit.env_vars;
  const given = Object.entries(env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && (!isCodex || named.includes(entry[0])),
  );
  return new StdioClientTransport({
    command: process.execPath,
    args: [
      path.join(
        PACKAGES,
        isCodex ? "workit-codex/scripts/launch-mcp.ts" : "workit-claude-code/src/card.ts",
      ),
    ],
    env: { ...Object.fromEntries(given), PATH: process.env.PATH ?? "", HOME: home },
    cwd: path.join(PACKAGES, "workit-codex"),
    stderr: "ignore",
  });
};
/** What the app does: it starts the plugin's server, and its page speaks with that. */
const app = async (
  { host }: Host,
  cwd: string,
  { draws = true, session = "s-a", own = false } = {},
) => {
  const [inMemory, its] = InMemoryTransport.createLinkedPair();
  const env = { ...process.env, CLAUDE_CODE_SESSION_ID: session, CLAUDE_PROJECT_DIR: cwd };
  const mine = own ? ownProcess(host, env) : inMemory;
  if (own) running.push(mine);
  else if (host === "claude_code") await serveCard(env, its);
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
    /** What the page hands over while they write. */
    keep: async (card: string, said: unknown) =>
      JSON.parse(
        textOf(await client.callTool({ name: "workit_card_data", arguments: { card, said } })),
      ).isKept as boolean,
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

  test(`${host.host}: Given the host's own process of the server had the card fetched, When the person writes again, Then no notice comes`, async () => {
    inT3(host);
    // The other process has the real time.
    setSystemTime();
    const root = away();
    types(root, "s-a", {}, host);
    const { show, fetch } = await app(host, root, { own: true });
    const { data } = await show();
    expect((await fetch(data.id)).card).toEqual(data.card);
    const next = types(root, "s-a", {}, host);
    expect(next.screen).toBeUndefined();
    expect(asked(host, next)).toBe(false);
  });

  test(`${host.host}: Given the page could not say that it was seen, When a comment from it arrives, Then no notice comes, nor with the next message`, async () => {
    inT3(host);
    const root = away();
    types(root, "s-a", {}, host);
    const { data } = await (await app(host, root)).show();
    const next = types(root, "s-a", { prompt: commentOn(data.card.asks[0].quote) }, host);
    expect(next.screen).toBeUndefined();
    expect(next.model).toContain("wrote on a quote");
    expect(types(root, "s-a", {}, host).screen).toBeUndefined();
  });

  test(`${host.host}: Given a quote of something else, When it arrives, Then the notice still comes`, async () => {
    inT3(host);
    const root = away();
    types(root, "s-a", {}, host);
    await (await app(host, root)).show();
    clockAt(15, 1);
    expect(types(root, "s-a", { prompt: commentOn("Which door?") }, host).screen).toContain(
      PUBLISH,
    );
  });

  test(`${host.host}: Given a question longer than the ledger keeps, Then the card has all of it, and a comment on it finds it`, async () => {
    inT3(host);
    const long = `Should the report and \`the mail\` change together, ${"or one after the other, ".repeat(20)}now?`;
    const advice = `the page first, ${"since the office prints on Monday, ".repeat(8)}then the rest`;
    const said = `**Needs you**\n1. ${long} (I recommend: ${advice})`;
    const row = { ...ask(190, cut(long, TEXT_MAX)), recommend: cut(advice, RECOMMEND_MAX) };
    const root = repo([seen(300), ...work(295, 200), row]);
    const payload = fixture(host.file, "stop", root, {
      session_id: "s-a",
      last_assistant_message: said,
    });
    expect(dispatchHook(host.adapter, payload, {}).error).toBeNull();
    types(root, "s-a", {}, host);
    const { data } = await (await app(host, root)).show();
    const [{ text, advice: shown, quote }] = data.card.asks;
    expect(text).toBe(long);
    expect(shown).toContain(advice);
    expect(types(root, "s-a", { prompt: commentOn(quote) }, host).model).toContain(
      "wrote on a quote",
    );
  });

  test(`${host.host}: Given the card was asked for a moment ago, When the person writes three more times, Then nothing is said twice, and without a page the notice still comes`, () => {
    inT3(host);
    const root = away();
    types(root, "s-a", {}, host);
    for (const _ of [1, 2, 3]) {
      const soon = types(root, "s-a", {}, host);
      expect(soon.screen).toBeUndefined();
      expect(asked(host, soon)).toBe(false);
    }
    clockAt(15, 1);
    expect(types(root, "s-a", {}, host).screen).toContain(PUBLISH);
  });

  test(`${host.host}: Given a page fetched the card, When the agent shows it again, Then it is the catch-up as of now`, async () => {
    inT3(host);
    const root = away();
    types(root, "s-a", {}, host);
    const { show, fetch } = await app(host, root);
    const { data } = await show();
    await fetch(data.id);
    recordAnswerAsks({ ...input(root), host: host.host }, `**Needs you**\n1. Which door?`);
    const again = (await show()).data;
    expect(again.id).not.toBe(data.id);
    expect(again.card.asks.map(({ text }: { text: string }) => text)).toEqual(["Which door?"]);
  });

  test(`${host.host}: Given two questions with the same first 300 letters, also listed again by their ids, Then each has its own words on the card, and a comment names only its own`, async () => {
    inT3(host);
    const begins = `Should the harbor page ${"show the tide and the wind and ".repeat(12)}`;
    const [one, two] = [`${begins}the moon?`, `${begins}the ferries?`];
    const root = repo([seen(300), ...work(295, 200)]);
    const stops = (...list: string[]) => {
      const said = `**Needs you**\n${list.map((text, at) => `${at + 1}. ${text}`).join("\n")}`;
      const extra = { session_id: "s-a", last_assistant_message: said };
      dispatchHook(host.adapter, fixture(host.file, "stop", root, extra), {});
      const read = asksInSession(root, "s-a");
      return read.ok ? read.value.open : [];
    };
    const [first, second] = stops(one, two).map(({ item }) => item.slice(0, 6));
    const longer = one.replace("the moon?", "the moon, or the moon and the stars?");
    stops(`[${second}] ${two}`, `[${first}] ${longer}`);
    wasHere(root, 300);
    types(root, "s-a", {}, host);
    const { data } = await (await app(host, root)).show();
    const asks = Object.fromEntries(
      data.items.map((item: string, at: number) => [item.slice(0, 6), data.card.asks[at]]),
    );
    expect(asks[first].text).toBe(longer);
    expect(asks[second].text).toBe(two);
    const { model } = types(root, "s-a", { prompt: commentOn(asks[first].quote) }, host);
    expect(model).toContain(`on a quote of what you asked: [${first}]`);
    expect(model.split("wrote on a quote")[1].split("Where their words")[0]).not.toContain(second);
  });

  test(`${host.host}: Given what the person wrote on a card, Then only that card's page gets it back, also once a newer one came`, async () => {
    inT3(host);
    const root = away();
    types(root, "s-a", {}, host);
    const { show, fetch, keep } = await app(host, root);
    const { data, said } = await show();
    const [item] = data.items;
    await fetch(data.id);
    expect(await keep(data.id, { [item]: { draft: "yes, <b>but" }, other: { draft: "x" } })).toBe(
      true,
    );
    expect((await fetch(data.id)).said).toEqual({ [item]: { draft: "yes, <b>but" } });
    // Never cut without a word: the page says that it was not saved.
    expect(await keep(data.id, { [item]: { draft: "a".repeat(10_001) } })).toBe(false);
    expect((await fetch(data.id)).said[item].draft).toBe("yes, <b>but");
    expect(await keep(data.id, { [item]: { draft: "a".repeat(10_000) } })).toBe(true);
    // It answers nothing, and no agent reads it.
    const read = asksInSession(root, "s-a");
    expect(read.ok && read.value.open).toHaveLength(1);
    expect(`${said}${types(root, "s-a", {}, host).model}`).not.toContain("aaa");

    const newer = (await show()).data;
    expect(newer.id).not.toBe(data.id);
    await keep(data.id, { [item]: { sent: "yes", draft: "" } });
    expect(await fetch(data.id)).toEqual({ said: { [item]: { sent: "yes" } } });
    // Of another window: it takes nothing back that was sent, and is not lost either.
    await keep(data.id, { [item]: { draft: "but" } });
    expect(await fetch(data.id)).toEqual({ said: { [item]: { sent: "yes", draft: "but" } } });
    expect((await fetch(newer.id)).said).toEqual({});
    for (const wrong of ["", "../person.seen", `${data.id.slice(0, -8)}00000000`])
      expect(await keep(wrong, { [item]: { draft: "x" } })).toBe(false);
  });

  test(`${host.host}: Given their words cannot be written, Then the page hears it, still gets its card, and nothing is left behind`, async () => {
    inT3(host);
    const root = away();
    types(root, "s-a", {}, host);
    const { show, fetch, keep } = await app(host, root);
    const { data } = await show();
    const folder = path.join(stateDir(process.env), "thread-cards");
    // On every system a file cannot take the place of a folder.
    mkdirSync(path.join(folder, `${data.id}.said`, "x"), { recursive: true });
    expect((await fetch(data.id)).card.asks).toHaveLength(1);
    expect(await keep(data.id, { [data.items[0]]: { draft: "yes" } })).toBe(false);
    expect(readdirSync(folder).filter((name) => name.endsWith(".tmp"))).toEqual([]);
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
      clockAt(15, 1);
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

test("codex_cli: Given the person types /wk-catch-up in a thread, Then the agent is asked for nothing but the card, which has it as of now and tells it once", async () => {
  inT3(CODEX);
  const root = away();
  const shown = types(root, "s-a", { prompt: "/wk-catch-up" }, CODEX);
  expect(shown.screen).toBeUndefined();
  expect(shown.model).toContain(`Your only action this turn is one call to ${TOOL.codex_cli}.`);
  const { show, fetch } = await app(CODEX, root);
  const { data } = await show();
  expect(data.card.asks.map(({ text }: { text: string }) => text)).toEqual([PUBLISH]);
  await fetch(data.id);
  const next = types(root, "s-a", {}, CODEX);
  expect(next.screen).toBeUndefined();
  expect(asked(CODEX, next)).toBe(false);
});

test("codex_cli: Given the card that they asked for was never drawn, When they write again, Then their return still tells it", () => {
  inT3(CODEX);
  const root = away();
  types(root, "s-a", { prompt: "/wk-catch-up" }, CODEX);
  expect(asked(CODEX, types(root, "s-a", {}, CODEX))).toBe(true);
});

test("codex_cli: Given an app that draws no page, When they type /wk-catch-up, Then the text comes, also without a return, and it answers no question", () => {
  put(MARKS.codex_cli);
  const root = away();
  for (const _ of ["back after hours", "a moment later"])
    expect(types(root, "s-a", { prompt: "/wk-catch-up" }, CODEX).screen).toContain(PUBLISH);
  expect(types(root, "s-a", {}, CODEX).screen).toBeUndefined();
  const read = asksInSession(root, "s-a");
  expect(read.ok && read.value.open.map(({ text }) => text)).toEqual([PUBLISH]);
  put({ CODEX_INTERNAL_ORIGINATOR_OVERRIDE: undefined });
  expect(types(root, "s-a", { prompt: "/wk-catch-up" }, CODEX).screen).toBeUndefined();
});

test("claude_code: Given the person runs /wk-catch-up in a thread, Then the mod gets the text, and their next message tells nothing twice", () => {
  const root = away();
  const runs = () =>
    catchUpStep({ cwd: root, session_id: "s-a", last: null, isAsked: true }) as { text?: string };
  expect(runs()).toHaveProperty("tabs");
  put(MARKS.claude_code);
  expect(runs().text).toContain(PUBLISH);
  const next = types(root);
  expect(next.screen).toBeUndefined();
  expect(asked(CLAUDE, next)).toBe(false);
});

test("claude_code: Given an app that draws the card, When they run /wk-catch-up, Then the mod gets what asks the agent for it, which is no message of theirs, and the card tells it once", async () => {
  inT3(CLAUDE);
  const root = away();
  const { prompt = "", ...rest } = catchUpStep({
    cwd: root,
    session_id: "s-a",
    last: null,
    isAsked: true,
  }) as { prompt?: string };
  expect(rest).toEqual({});
  expect(prompt).toContain(`Your only action this turn is one call to ${TOOL.claude_code}.`);
  const sent = types(root, "s-a", { prompt });
  expect(sent.screen).toBeUndefined();
  expect(asked(CLAUDE, sent)).toBe(false);
  const { show, fetch } = await app(CLAUDE, root);
  const { data } = await show();
  expect(data.card.asks.map(({ text }: { text: string }) => text)).toEqual([PUBLISH]);
  await fetch(data.id);
  const next = types(root);
  expect(next.screen).toBeUndefined();
  expect(asked(CLAUDE, next)).toBe(false);
});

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
