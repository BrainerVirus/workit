// How a question closes (docs/specs/say-once.md): the agent's `Settled:` line,
// what takes it back, and what the agent is told of those that are left.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
  forgetNote,
  hookOutput,
  openAsksNote,
  recordAnswerAsks,
  recordPersonSeen,
  recordRunAsks,
  reopenSince,
  type HookInput,
} from "@/packages/workit-core/src/hooks/index";
import { readCatchUp } from "@/packages/workit-core/src/catch-up";
import { recapLines } from "@/packages/workit-core/src/catch-up-agent";
import { personLines, wordingsOf } from "@/packages/workit-core/src/catch-up-person";
import { wordsFor } from "@/packages/workit-core/src/catch-up-words";
import { takeSettled } from "@/packages/workit-core/src/hooks/needs-reader";
import { readAsks, reopenAsk, shortId, worthALook } from "@/packages/workit-core/src/needs-you";
import { fixture, tempRoot } from "./hook-fixtures";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});
// The suite may itself run in an agent's shell (`sdk-ts`), which would silence the hook.
const entry = process.env.CLAUDE_CODE_ENTRYPOINT;
beforeEach(() => {
  process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
});
afterEach(() => {
  if (entry === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT;
  else process.env.CLAUDE_CODE_ENTRYPOINT = entry;
});

const repo = () => {
  const root = tempRoot("workit-needs-settled-");
  roots.push(root);
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root, timeout: 30_000 });
  mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  return root;
};
const inputOf = (cwd: string): HookInput => ({
  host: "opencode",
  cwd,
  session: { id: "s1", agentId: null, agentType: null, parentId: null },
  permissionMode: null,
  transcriptPath: null,
  event: { kind: "context.turn" },
});

const asks = (cwd: string) => {
  const read = readAsks(cwd, null);
  if (!read.ok) throw new Error(read.error);
  return read.value;
};
const list = (...items: string[]) =>
  `Done.\n\n**Needs you**\n${items.map((item, at) => `${at + 1}. ${item}`).join("\n")}`;
const [BLUE, PASSWORD, TABS] = ["Blue or green button?", "Change the lab password", "Tabs?"];

let nth = 0;
const session = () => {
  const input = inputOf(repo());
  input.session.id = `s${++nth}`;
  const open = () => asks(input.cwd).open.map(({ text }) => text);
  return {
    input,
    open,
    answer: (text: string) => recordAnswerAsks(input, text),
    /** The person writes, a minute after their last message; what the agent is told. */
    writes: (text = "go on") => {
      const hooks = path.join(input.cwd, ".git", "workit", "hooks");
      for (const name of readdirSync(hooks))
        if (name.endsWith(".seen")) rmSync(path.join(hooks, name));
      recordPersonSeen(input, text);
      return openAsksNote(input, text) ?? "";
    },
    id: (text: string) => shortId(asks(input.cwd).open.find((ask) => ask.text === text)!),
  };
};

test("Given an item that later answers do not repeat, When the person, a handoff or a new session looks, Then each still has it", () => {
  const { input, answer, writes } = session();
  answer(list(BLUE));
  for (let turn = 1; turn < 10; turn++) {
    writes();
    answer("The tests pass.");
  }
  for (const own of [input.session.id, null]) {
    const state = readCatchUp(input.cwd, { session: own, env: {}, running: () => [] });
    if (!state.ok) throw new Error(state.error);
    expect(
      personLines(state.value, wordsFor("en"))
        .map(({ text }) => text)
        .join("\n"),
    ).toContain(BLUE);
    expect(recapLines(state.value, "brief").join("\n")).toContain(BLUE);
    expect(recapLines(state.value).join("\n")).toContain(BLUE);
  }
});

// One test for each pair: all of them in one took 20 s on a Windows runner (#1412).
test.each([
  ["Should the retry limit be 3?", "Should the retry limit be 5?"],
  ["Should I release version 2.0.0?", "Should I release version 2.1.0?"],
  ["Should the command be called wk?", "Should the command be called wkit?"],
  ["Should the toolbar go above the chart?", "Should the toolbar go below the chart?"],
  ["Should the alert fire above 90%?", "Should the alert fire below 90%?"],
  ["Should I run the block above?", "Should I run the block below?"],
  ["Alert: fire above 90%?", "Alert: fire below 90%?"],
  ["Should I delete the logs?", "Should I not delete the logs?"],
  ["Should staging deploy before production?", "Should production deploy before staging?"],
  ["Should we support deletes?", "Should we delete?"],
  ["Do you want to support export?", "Do you want to export?"],
  ["Should I call the service?", "Should I name the service?"],
  ["Should we go with option A?", "Should we go with option?"],
  ["Branch: should I delete it?", "Branch: should I delete them?"],
  ["License: which one for the CLI?", "License: which one for the server?"],
  ["License: which one? It covers the CLI.", "License: which one? It covers the server."],
  ["Name: what should it be?", "Name: what should the folder be?"],
  ["Port: which should it use?", "Port: which should they use?"],
  ["Should I use Postgres?", "Should I use Postgres or SQLite?"],
  ["Should I write tests for the parser?", "Should I write tests of the parser?"],
  ["Should I keep the old API?", "Should I delete the old API?"],
  ["Is the door for the harbor?", "Is the door the harbor?"],
  ["¿El límite debe ser 3?", "¿El límite debe ser 5?"],
  ["¿Borro los registros?", "¿No borro los registros?"],
  ["¿Pongo el menú arriba de la tabla?", "¿Pongo el menú abajo de la tabla?"],
  ["¿Usamos MIT o Apache?", "¿Usamos MIT y Apache?"],
  ["¿Publico la versión 1 o 2?", "¿Publico la versión 1 2?"],
  ["¿Envío el informe a Ana?", "¿Envío el informe de Ana?"],
  ["¿Despliego pruebas antes que producción?", "¿Despliego producción antes que pruebas?"],
  ["Licencia: ¿cuál para la CLI?", "Licencia: ¿cuál para el servidor?"],
  ["¿El comando debe llamarse wk?", "¿El comando debe llamarse kit?"],
  ["¿Quieres que llame al cliente?", "¿Quieres que name al cliente?"],
  ["O limite deve ser 3?", "O limite deve ser 5?"],
  ["Apago os registros?", "Não apago os registros?"],
  ["Coloco o menu acima da tabela?", "Coloco o menu abaixo da tabela?"],
  ["Usamos MIT ou Apache?", "Usamos MIT e Apache?"],
  ["Publico o servidor antes do cliente?", "Publico o cliente antes do servidor?"],
  ["O comando deve chamar wk?", "O comando deve chamar kit?"],
  ["Should I delete the old database, or archive it?", "Should I delete the old database?"],
  ["Should I push to main, or open a PR?", "Should I push to main?"],
  ["Merge the release branch now, or wait for the tests?", "Merge the release branch now?"],
  ["Should I keep the config, or drop it?", "Should I keep the config?"],
  ["Port: which port should the API listen on?", "Port: which port should the store use?"],
  [
    "Should the nightly cleanup job that runs against the shared store of the harbor remove every row that is older than the time of 30 days?",
    "Should the nightly cleanup job that runs against the shared store of the harbor remove every row that is older than the time of 90 days?",
  ],
])(
  "Given the questions %p and %p in one list, Then the agent and the person can tell them apart",
  (one, two) => {
    const { input, answer, writes } = session();
    answer(list(`${one} (I recommend: yes)`, `${two} (I recommend: no)`, "Which font?"));
    const { open } = asks(input.cwd);
    expect(open.map(({ text }) => text)).toEqual([one, two, "Which font?"]);
    expect(new Set(open.map(({ item }) => item)).size).toBe(3);
    const note = writes("and now?");
    const words = open.map(
      (ask) => new RegExp(`\\[${shortId(ask)}\\] "([^"]+)"`, "u").exec(note)?.[1],
    );
    expect(words, note).not.toContain(undefined);
    expect(new Set(words).size, note).toBe(3);
    for (const max of [160, 40]) expect(new Set(wordingsOf(open, max).values()).size).toBe(3);
  },
);

test("Given three items, When the answer to the person's message ends with Settled and an id, Then that one closes and the others stay", () => {
  const { open, answer, writes, id } = session();
  answer(list(BLUE, PASSWORD, TABS));
  // Before the person wrote, the agent cannot answer its own question.
  answer(`Settled: it is blue [${id(BLUE)}]`);
  expect(open()).toEqual([BLUE, PASSWORD, TABS]);
  writes("blue");
  answer(`Done.\n\nSettled: it is blue [${id(BLUE)}]`);
  expect(open()).toEqual([PASSWORD, TABS]);
  // With a new item in the same answer, which it is no part of.
  writes("changed");
  answer(`${list(TABS, "Merge #7?")}\nSettled: the password is new [${id(PASSWORD)}]`);
  expect(open()).toEqual([TABS, "Merge #7?"]);
  // Said open and settled at once: it waits.
  writes("hm");
  answer(`${list(`[${id(TABS)}] ${TABS}`, "Merge #7?")}\n\nSettled: tabs [${id(TABS)}]`);
  expect(open()).toEqual([TABS, "Merge #7?"]);
});

test("Given the last lines of an answer, When they are read, Then each closes one item by its form alone; in doubt it closes nothing", () => {
  const [A, B, C] = ["a1b2c3", "b1c2d3", "c1d2e3"];
  for (const [answer, ids] of [
    [`Settled: license is MIT [${A}]`, [A]],
    [`**Settled:** license is MIT [\`${A}\`]`, [A]],
    [`Settled: license is MIT [${A}]\nSettled: name is flow [${B}]\n`, [A, B]],
    [`Settled: license is MIT [${A}]\n\nSettled: name is flow [${B}]`, [A, B]],
    // As a list, which the chat shows line by line.
    [`- Settled: license is MIT [${A}]\n- Settled: name is flow [${B}]`, [A, B]],
    [`1. **Settled:** license is MIT [${A}]\n2. Settled: name is flow [${B}]`, [A, B]],
    // A wrong one says nothing about the others.
    [`- Settled: license is MIT [${A}]\n- Settled: name [${B}], color [${C}]`, [A]],
    [`Settled: license is MIT [${A}]\nSettled: the name\nSettled: color is blue [${C}]`, [A, C]],
    // Right above the list of what is new, but not further up.
    [`- Settled: license is MIT [${A}]\n\n**Needs you**\n1. Which color?`, [A]],
    [`- Settled: MIT [${A}]\n\n## Needs you\n1. Which color?\n\n- Settled: flow [${B}]`, [A, B]],
    [`- Settled: license is MIT [${A}]\n\nI go on.\n\n**Needs you**\n1. Which color?`, []],
    [`\`\`\`\n- Settled: MIT [${A}]\n\n**Needs you**\n1. x\n\`\`\``, []],
    // Two ids in a line, whatever its words say.
    [`Settled: license is MIT [${C}], the color is still open [${A}]`, []],
    [`Settled: none of [${A}], [${B}], [${C}]`, []],
    [`Settled: license [${C}]. Waiting on you: color [${A}]`, []],
    [`Settled: licencia [${C}]; pendiente: color [${A}]`, []],
    [`Settled: 1 of 3: license [${C}]; 2 left: color [${A}], name [${B}]`, []],
    [`Settled: license is MIT ${C}, color [${A}]`, []],
    [
      `Settled: the license is MIT as you said and the long page about it is written, checked and in place, while the color of the output is open [${C}] [${A}]`,
      [],
    ],
    // Text behind the id, or no words before it.
    [`Settled: color [${A}] stays open`, []],
    [`Settled: [${A}] stays open`, []],
    [`Settled: license is MIT [${A}].`, []],
    [`Settled: [${A}]`, []],
    [`Settled: ${A}`, []],
    // Not the last lines, or not said to the person.
    [`Settled: license is MIT [${A}]\n\nNext I draw the page.`, []],
    [`Settled: license is MIT [${A}]\nThe page is next.\nSettled: name is flow [${B}]`, [B]],
    [`- Settled: license is MIT [${A}]\n- The name is open`, []],
    [`    Settled: license is MIT [${A}]`, []],
    [`\tSettled: license is MIT [${A}]`, []],
    [`\`\`\`\nSettled: license is MIT [${A}]\n\`\`\``, []],
    [`\`\`\`\nSettled: license is MIT [${A}]`, []],
    [`> Settled: license is MIT [${A}]`, []],
    [`> They wrote:\nSettled: license is MIT [${A}]`, []],
    [`Not settled: license [${A}]`, []],
    [`Settled: license [${A}d]`, []],
    [`Settled: ${"a long page ".repeat(40)}[${A}]`, []],
  ] as const)
    expect(
      takeSettled(`Done.\n\n${answer}`).closed.map(({ id }) => id),
      answer,
    ).toEqual([...ids]);
  expect(takeSettled(`Done.\n\nSettled: license is MIT [${A}]`)).toEqual({
    closed: [{ id: A, words: "license is MIT" }],
    text: "Done.",
  });
  // Right above a list whose heading has other words behind it.
  expect(
    takeSettled(
      `Done.\n\n- Settled: color is blue [${A}]\n\n**Needs you** to decide:\n1. Approve the text`,
    ).closed.map(({ id }) => id),
  ).toEqual([A]);
});

test("Given a Settled line that is wrong in the right form, When the person looks at what was settled, Then it is there with its words, and open again when they say so", () => {
  const { input, open, answer, writes, id } = session();
  answer(list(BLUE, `${PASSWORD} (I recommend: today)`));
  writes("hm");
  answer(`Settled: none, all still open [${id(PASSWORD)}]`);
  expect(open()).toEqual([BLUE]);
  const [closed] = asks(input.cwd).settled;
  expect(closed).toMatchObject({ text: PASSWORD, settled: "none, all still open" });
  reopenAsk(input.cwd, { host: "cli", session: null, agentId: null }, closed);
  expect(open()).toEqual([BLUE, PASSWORD]);
  const [, again] = asks(input.cwd).open;
  expect(again).toMatchObject({ session: input.session.id, recommend: "today", item: closed.item });
  expect(asks(input.cwd).settled).toEqual([]);
  // It is an item like before: the next message can settle it, once the agent hears of it again.
  forgetNote(input);
  expect(writes("today")).toContain(PASSWORD);
  answer(`Settled: the password is new [${closed.item.slice(0, 6)}]`);
  expect(open()).toEqual([BLUE]);
});

test("Given an answer that was cut, When its end looks like a Settled line, Then it closes nothing; with its rest the whole is read", () => {
  const { input, open, answer, writes, id } = session();
  answer(list(BLUE, PASSWORD));
  writes("blue");
  const line = `Settled: it is blue [${id(BLUE)}]`;
  recordRunAsks(input, [{ text: `Done.\n\n${line}`, cut: true }]);
  expect(open()).toEqual([BLUE, PASSWORD]);
  recordRunAsks(input, [
    { text: `Done.\n\n${line}`, cut: true, goesOn: true },
    { text: ", but not yet drawn." },
  ]);
  expect(open()).toEqual([BLUE, PASSWORD]);
  recordRunAsks(input, [
    { text: `Done.\n\n${line.slice(0, 15)}`, cut: true, goesOn: true },
    { text: line.slice(15) },
  ]);
  expect(open()).toEqual([PASSWORD]);
});

test("Given an answer that closed an item, When the person takes their message back, Then the item is open again as it was; what was closed before stays closed", () => {
  const { input, open, answer, writes, id } = session();
  answer(list(BLUE, PASSWORD, TABS));
  writes("changed");
  answer(`Settled: the password is new [${id(PASSWORD)}]`);
  Bun.sleepSync(5);
  const since = Date.now();
  Bun.sleepSync(5);
  writes("blue");
  answer(`Settled: it is blue [${id(BLUE)}]`);
  expect(open()).toEqual([TABS]);
  reopenSince(input, since);
  expect(open().toSorted()).toEqual([BLUE, TABS]);
  reopenSince(input, since);
  expect(open()).toHaveLength(2);
  // Nobody can tell when: all that answers closed is open.
  reopenSince(input, null);
  expect(open().toSorted()).toEqual([BLUE, PASSWORD, TABS].toSorted());
});

test("Given an item the agent was told of, When the person writes again, Then it is not told again; with a new one it gets both, and all after a compaction", () => {
  const { input, answer, writes, id } = session();
  answer(list(BLUE));
  const first = writes();
  expect(first).toContain(`[${id(BLUE)}] "${BLUE}"`);
  expect(first).toContain("Settled: <what> [<id>]");
  expect(writes()).toBe("");
  answer(list(BLUE, PASSWORD));
  const second = writes();
  expect(second).toContain(`[${id(PASSWORD)}] "${PASSWORD}"`);
  expect(second).toContain(`[${id(BLUE)}] "${BLUE}"`);
  // What the agent closed itself is no news.
  answer(`Settled: it is blue [${id(BLUE)}]`);
  expect(writes()).toBe("");
  forgetNote(input);
  expect(writes()).toContain(`"${PASSWORD}"`);
});

test("Given the words of a Settled line from before, When it is counted, Then only words that say that it is open count, not an answer that turns something down", () => {
  const { input } = session();
  recordAnswerAsks(input, list(BLUE));
  const [ask] = asks(input.cwd).open;
  const counts = (settled: string) =>
    worthALook({ ...ask, settled, settledAt: "2026-01-01T00:00:00.000Z" }, Date.now());
  for (const open of [
    "none, all open",
    "not decided",
    "the color is not yet clear",
    "not settled",
    "it isn't decided",
    "hasn't been answered",
    "still open",
    "pendiente",
    "no está decidido",
    "não está decidido",
    "aberto",
  ])
    expect(counts(open), open).toBe(true);
  for (const answer of [
    "MIT, not Apache",
    "don't use color",
    "no color at all",
    "MIT, não Apache",
    "MIT, no Apache",
    "an open source license",
  ])
    expect(counts(answer), answer).toBe(false);
});

test.each([
  ["claude-code", claudeCodeAdapter, "startup"],
  ["claude-code", claudeCodeAdapter, "resume"],
  ["codex", codexAdapter, "startup"],
] as const)(
  "%s: Given open questions, When a compaction's recap has told them, Then the next message does not tell them again, and a later one tells a new question",
  (file, adapter, began) => {
    const cwd = repo();
    const say = (name: string, extra: Record<string, unknown>) =>
      hookOutput(
        dispatchHook(adapter, fixture(file, name, cwd, { session_id: "c", ...extra }), {}),
      );
    const start = (source: string) =>
      say(file === "codex" ? "session-start" : "session-start-compact", { source });
    start(began);
    say("user-prompt-submit", { prompt: "hello" });
    say("stop", { last_assistant_message: list(BLUE) });
    expect(start("compact")).toContain(BLUE);
    expect(say("user-prompt-submit", { prompt: "go on" })).not.toContain(BLUE);
    say("stop", { last_assistant_message: list(BLUE, TABS) });
    expect(say("user-prompt-submit", { prompt: "and now" })).toContain(TABS);
  },
);

test("Given two questions under one title, When the person answers one, Then the note has each id with its own words, also of one told before, and no id without words", () => {
  for (const [first, second] of [
    ["Port: which port should the API listen on?", "Port: which port should the store listen on?"],
    ["Port: API. Which port should the API use?", "Port: store. Which port should the store use?"],
    [
      "Port: the port the API listens on. Options are 3000, 8080, or another number.",
      "Port: the port the store listens on. Options are 5432, 3306, or another number.",
    ],
    ["License: CLI. Which license should it use?", "License: server. Which license should it use?"],
    [
      "License: CLI — Which license should it use?",
      "License: Server — Which license should it use?",
    ],
  ]) {
    for (const apartInTime of [false, true]) {
      const { input, answer, writes, id, open } = session();
      if (apartInTime) {
        answer(list(first));
        writes();
        answer(list(first, second));
      } else answer(list(first, second));
      const note = writes("It is the second.");
      for (const text of [first, second]) {
        const words = new RegExp(`\\[${id(text)}\\] "([^"]+)"`, "u").exec(note)?.[1];
        expect(words, note).toBeDefined();
        expect(text.startsWith((words ?? "").split("…")[0]), note).toBe(true);
      }
      answer(`Settled: the second [${id(second)}]`);
      expect(open()).toEqual([first]);
      expect(asks(input.cwd).open).toHaveLength(1);
    }
  }
});

test("Given more open items than a note holds, Then those left out are counted and no id stands without words", () => {
  const { answer, writes } = session();
  const long = (at: number) =>
    `Cleanup: should the nightly job that runs against the shared store remove every row that is older than the time that we agreed, ${at} days?`;
  answer(list(...Array.from({ length: 17 }, (_, at) => long(at + 10))));
  const note = writes();
  const ids = [...note.matchAll(/\[[0-9a-f]{6}\]/gu)];
  const worded = [...note.matchAll(/\[[0-9a-f]{6}\] "[^"]*?(\d+ days\?)"/gu)];
  expect(worded).toHaveLength(ids.length);
  expect(new Set(worded.map(([, days]) => days)).size, note).toBe(ids.length);
  expect(note).toContain(`${17 - ids.length} more: workit catch-up`);
});

test.each([
  ["claude-code", claudeCodeAdapter],
  ["codex", codexAdapter],
] as const)(
  "%s: Given a session that starts, is resumed or compacted, Then it has the one rule for its lists: all that is open, and none when nothing waits",
  (file, adapter) => {
    const name = file === "codex" ? "session-start" : "session-start-compact";
    for (const source of ["startup", "resume", "compact"]) {
      const text = hookOutput(dispatchHook(adapter, fixture(file, name, repo(), { source }), {}));
      expect(text, source).toContain("all open or unfinished, none answered or theirs");
      expect(text, source).toContain("Else no list.");
    }
  },
);
