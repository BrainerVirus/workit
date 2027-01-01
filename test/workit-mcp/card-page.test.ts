// The script of the card's page in T3 Code (packages/workit-mcp/src/card/page.html), run as the app
// runs it, on as much of a document as it uses.
import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { commentsIn } from "@/packages/workit-core/src/hooks/catch-up-thread";
import { wordsFor } from "@/packages/workit-core/src/catch-up-words";
import { pageHtml } from "@/packages/workit-mcp/src/card/page";
import { input } from "../workit-core/hooks/catch-up-fixture";

const HTML = pageHtml();

class Fake {
  children: (Fake | string)[] = [];
  value = "";
  hidden = false;
  disabled = false;
  isConnected = true;
  className = "";
  style = { setProperty: () => {} };
  onclick?: () => unknown;
  oninput?: () => void;
  onkeydown?: (event: object) => void;
  constructor(readonly tag: string) {}
  append(...inside: (Fake | string)[]) {
    this.children.push(...inside);
  }
  replaceChildren(...inside: (Fake | string)[]) {
    this.children = inside;
  }
  set textContent(text: string) {
    this.children = [text];
  }
  get textContent(): string {
    return this.children
      .map((each) => (typeof each === "string" ? each : each.textContent))
      .join("");
  }
  setAttribute() {}
  focus() {}
  getBoundingClientRect() {
    return { height: 1 };
  }
  all(tag: string): Fake[] {
    return this.children.flatMap((each) =>
      typeof each === "string" ? [] : [...(each.tag === tag ? [each] : []), ...each.all(tag)],
    );
  }
}

const QUESTIONS = ["Publish tonight?", "Which door?"];
const CARD = {
  id: "the-card",
  items: ["one", "two"],
  over: [],
  words: wordsFor("en").card,
  card: {
    name: "Catch-up",
    title: "Needs you (2)",
    line: "",
    away: "",
    rows: [],
    asks: QUESTIONS.map((text) => ({ text, advice: "", quote: `${text}\nI recommend: yes` })),
  },
};
type Said = Record<string, { draft?: string; sent?: string }>;
/**
 * The server of the card, for as long as the thread has one. `fails`: the app stopped the agent, the
 * server answers with an error (Codex hands that on as a reply, with the JSON of the server), or it could not write.
 */
type Server = { said: Said; over?: string[]; fails?: "stopped" | "error" | "write" };
/** T3 Code's own words (packages/contracts/src/mcpApps.ts). */
const STOPPED = `The app's thread is not running. Send a message in the thread that created it to use the app again.`;
const WORDS = wordsFor("en").card;
/** The timers of the page run ten times as fast here. */
const PACE = 10;
/** So long the page waits for an answer. */
const NO_ANSWER = 10_000;
/** One more try of the page. */
const nextTry = () => Bun.sleep(3000 / PACE + 50);
const settle = () => Bun.sleep(1);

/** The app loads the page. */
const load = async (server: Server, pace = PACE) => {
  /** How long the page waited each time before it tried again by itself. */
  const pauses: number[] = [];
  const byId = new Map<string, Fake>();
  const on = new Map<string, (event: object) => void>();
  const messages: string[] = [];
  const parent = { postMessage: (message: never) => void answer(message) };
  const answer = async ({ id, method, params }: Record<string, never>) => {
    if (id === undefined) return;
    const { card, said } =
      (params as { arguments?: { card: string; said?: Said } }).arguments ?? {};
    const isCall = method === "tools/call";
    if (isCall && said && !server.fails) Object.assign(server.said, structuredClone(said));
    if (method === "ui/message")
      messages.push((params as { content: { text: string }[] }).content[0].text);
    const json = said
      ? JSON.stringify({ isKept: !server.fails })
      : JSON.stringify({ ...CARD, id: card, over: server.over ?? [], said: server.said });
    const isError = server.fails === "error";
    const text = isError ? JSON.stringify({ ok: false, code: "operation_failed" }) : json;
    const reply =
      isCall && server.fails === "stopped"
        ? { error: { message: STOPPED } }
        : { result: isCall ? { content: [{ type: "text", text }], isError } : {} };
    await Promise.resolve();
    on.get("message")?.({ source: parent, data: { jsonrpc: "2.0", id, ...reply } });
  };
  const document = {
    body: new Fake("body"),
    documentElement: new Fake("html"),
    activeElement: null,
    createElement: (tag: string) => new Fake(tag),
    getElementById: (id: string) => {
      const found = byId.get(id) ?? new Fake(id);
      byId.set(id, found);
      return found;
    },
  };
  document.getElementById("data").textContent = JSON.stringify(CARD);
  const script = /<script>([\s\S]*)<\/script>/u.exec(HTML)![1];
  const globals = {
    document,
    parent,
    location: { search: "" },
    addEventListener: (name: string, run: (event: object) => void) => on.set(name, run),
    ResizeObserver: class {
      observe() {}
    },
    HTMLTextAreaElement: Fake,
  };
  runInNewContext(script, {
    ...globals,
    setTimeout: (run: () => void, ms: number) => {
      if (ms !== NO_ANSWER) pauses.push(ms);
      return setTimeout(run, ms / pace);
    },
    clearTimeout,
    URLSearchParams,
  });
  await settle();
  const list = document.getElementById("asks");
  return {
    messages,
    pauses,
    boxes: () => list.all("textarea"),
    text: () => list.textContent,
    unread: () => document.getElementById("unread").textContent,
    write: (at: number, words: string) => {
      const box = list.all("textarea")[at];
      box.value = words;
      box.oninput!();
    },
    send: async () => {
      await document.getElementById("send").onclick!();
      await settle();
    },
    /** A press on another thread. */
    leave: async () => {
      on.get("blur")?.({});
      await settle();
    },
  };
};

test("Given a comment that is half written, When the person opens another thread and comes back, Then it is in its box", async () => {
  const server: Server = { said: {} };
  const page = await load(server);
  page.write(1, "the left one, <b>but");
  await page.leave();
  const back = await load(server);
  expect(back.boxes().map(({ value }) => value)).toEqual(["", "the left one, <b>but"]);
});

test("Given they type on without a pause, Then the server has what they wrote until a moment ago", async () => {
  const server: Server = { said: {} };
  const page = await load(server);
  let words = "";
  for (const _ of Array.from({ length: 12 })) {
    words += "yes ";
    page.write(0, words);
    await Bun.sleep(10);
  }
  expect(server.said.one?.draft).toStartWith("yes yes");
});

test("Given they emptied a box, When the page is loaded again, Then it is empty", async () => {
  const server: Server = { said: { one: { draft: "yes" } } };
  const page = await load(server);
  page.write(0, "");
  await page.leave();
  expect((await load(server)).boxes()[0].value).toBe("");
});

test("Given a comment was sent, When the page is loaded again, Then the question shows it and has no box", async () => {
  const server: Server = { said: {} };
  const page = await load(server);
  page.write(0, "yes");
  await page.send();
  const back = await load(server);
  expect(back.boxes()).toHaveLength(1);
  expect(back.text()).toContain("yes");
});

test("Given the question was settled meanwhile, Then what they had begun to write is still there", async () => {
  const back = await load({ said: { one: { draft: "wait, I" } }, over: ["one", "two"] });
  expect(back.boxes().map(({ value }) => value)).toEqual(["wait, I"]);
  expect(back.text()).toContain("Settled since then");
});

for (const [fails, line] of [
  ["stopped", WORDS.notKeptStopped],
  ["error", WORDS.notKept],
  ["write", WORDS.notKept],
] as const)
  test(`Given a save fails (${fails}), Then a line below that box says so, until the next try works`, async () => {
    const server: Server = { said: {} };
    const page = await load(server);
    server.fails = fails;
    page.write(1, "the left one");
    await page.leave();
    expect(page.text().split(line)).toHaveLength(2);
    expect(page.unread()).toBe("");
    page.write(1, "the left one, but");
    expect(page.text()).toContain(line);
    server.fails = undefined;
    await nextTry();
    expect(page.text()).not.toContain(line);
    expect(server.said).toEqual({ two: { draft: "the left one, but" } });
    page.write(1, "the left one, but not now");
    expect(page.text()).not.toContain(line);
  });

test("Given the agent has stopped, When the thread is opened again, Then the page says that saved comments come later, and then they do", async () => {
  const server: Server = {
    said: { one: { sent: "yes" }, two: { draft: "the left one" } },
    fails: "stopped",
  };
  const page = await load(server);
  expect(page.unread()).toBe(WORDS.notRead);
  expect(page.text()).not.toContain("Not saved");
  server.fails = undefined;
  await nextTry();
  expect(page.unread()).toBe("");
  expect(page.boxes().map(({ value }) => value)).toEqual(["the left one"]);
  expect(page.text()).toContain("yes");
});

for (const fails of ["stopped", "error"] as const)
  test(`Given they write anew while the draft cannot be read (${fails}), Then both stay, in the box and on the server`, async () => {
    const server: Server = { said: { one: { draft: "wait" } }, fails };
    const page = await load(server);
    page.write(0, "yes");
    await page.leave();
    expect(server.said).toEqual({ one: { draft: "wait" } });
    server.fails = undefined;
    await nextTry();
    expect(page.boxes()[0].value).toBe("wait\nyes");
    expect(server.said.one.draft).toBe("wait\nyes");
  });

// Each call counts as work of the agent, which the app stops after 8 minutes without any.
test("Given saves go on failing, Then the page waits longer each time, past those 8 minutes, and starts again when they write", async () => {
  const page = await load({ said: {}, fails: "error" }, 30_000);
  while (page.pauses.length < 12) await settle();
  const tries = page.pauses.slice(0, 12);
  expect(tries.slice(0, 3)).toEqual([3000, 6000, 12_000]);
  expect(tries).toEqual(tries.toSorted((a, b) => a - b));
  expect(tries.at(-1)).toBeGreaterThan(8 * 60_000);
  page.write(0, "yes");
  const from = page.pauses.length;
  while (page.pauses.length < from + 1) await settle();
  expect(page.pauses.slice(from - 1, from + 1)).toEqual([400, 3000]);
});

test("Given the agent has stopped, Then the page goes on asking often, so that they have their words back soon after it runs", async () => {
  const page = await load({ said: {}, fails: "stopped" }, 30_000);
  while (page.pauses.length < 12) await settle();
  expect(new Set(page.pauses)).toEqual(new Set([3000]));
});

test("Given the agent has stopped, When they send, Then it goes out, and the server learns of it once it runs", async () => {
  const server: Server = { said: { one: { draft: "ye" } } };
  const page = await load(server);
  server.fails = "stopped";
  page.write(0, "yes");
  await page.send();
  expect(page.messages).toHaveLength(1);
  expect(page.text()).not.toContain("Not saved");
  server.fails = undefined;
  await nextTry();
  expect(server.said).toEqual({ one: { sent: "yes", draft: "" } });
});

test("Given a comment that quotes, also another question, When it is sent, Then only the card's own quote counts", async () => {
  const page = await load({ said: {} });
  page.write(0, `> as you said\nyes\n> ${QUESTIONS[1]}\nno idea`);
  await page.send();
  const before = process.env.CLAUDE_CODE_ENTRYPOINT;
  process.env.CLAUDE_CODE_ENTRYPOINT = "t3-code";
  try {
    const read = commentsIn({ ...input("/"), host: "claude_code" }, page.messages[0]);
    expect(read?.comments.map(({ text }) => text)).toEqual([CARD.card.asks[0].quote]);
    expect(read?.comments[0].comment).toContain("as you said");
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT;
    else process.env.CLAUDE_CODE_ENTRYPOINT = before;
  }
});

// The release check takes a bundle with many short lines for one that is not minified.
test("Given the page as the bundles carry it, Then it is one line without a comment", () => {
  expect(HTML.trim()).not.toContain("\n");
  expect(HTML).not.toMatch(/(?:^|[\s;{}])(?:\/\/|\/\*)/u);
  expect(HTML).toContain("https?:");
});
