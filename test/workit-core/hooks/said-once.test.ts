// What waits for the person is said once and kept by Workit
// (docs/specs/say-once.md): the mark a session gets when it starts, what its
// answers then change, how an item closes, and what the agent is told.
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs, { mkdirSync, readdirSync, rmSync, utimesSync } from "node:fs";
import path from "node:path";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
  forgetNote,
  hookOutput,
  markSaidOnce,
  openAsksNote,
  recordAnswerAsks,
  recordPersonSeen,
  recordRunAsks,
  reopenSince,
  saidOnce,
  type HookInput,
} from "@/packages/workit-core/src/hooks/index";
import { readCatchUp } from "@/packages/workit-core/src/catch-up";
import { recapLines } from "@/packages/workit-core/src/catch-up-agent";
import { personLines, wordingsOf } from "@/packages/workit-core/src/catch-up-person";
import { wordsFor } from "@/packages/workit-core/src/catch-up-words";
import { twinsOf } from "@/packages/workit-core/src/hooks/needs-likeness";
import { takeSettled } from "@/packages/workit-core/src/hooks/needs-reader";
import {
  ONCE_TURNS,
  readAsks,
  reopenAsk,
  shortId,
  worthALook,
} from "@/packages/workit-core/src/needs-you";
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
  const root = tempRoot("workit-said-once-");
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

/** A session under the new rule, unless `old`. */
let nth = 0;
const session = (old = false) => {
  const input = inputOf(repo());
  input.session.id = nth++ ? `s${nth}` : "s1";
  if (!old) markSaidOnce(input);
  const open = () => asks(input.cwd).open.map(({ text }) => text);
  return {
    input,
    open,
    hidden: () => asks(input.cwd).expired.map(({ text }) => text),
    answer: (text: string) => recordAnswerAsks(input, text),
    /** The person writes, a minute after their last message; what the agent is told. */
    writes: (text = "go on") => {
      const hooks = path.join(input.cwd, ".git", "workit", "hooks");
      for (const name of readdirSync(hooks))
        if (name.endsWith(".seen")) rmSync(path.join(hooks, name));
      recordPersonSeen(input, text);
      return openAsksNote(input, text) ?? "";
    },
    id: (text: string) => {
      const { open: waits, expired } = asks(input.cwd);
      return shortId([...waits, ...expired].find((ask) => ask.text === text)!);
    },
  };
};

test("Given an open item, When later answers say nothing of it, list only a new one, or say that nothing waits, Then it stays open; under the older rule such a list hides it", () => {
  for (const old of [false, true]) {
    const { open, answer, writes } = session(old);
    answer(list(BLUE));
    writes();
    answer("The tests pass.");
    writes();
    answer(list(PASSWORD));
    expect(open()).toEqual(old ? [PASSWORD] : [BLUE, PASSWORD]);
    writes();
    writes();
    answer("Nothing needs you right now.");
    expect(open()).toEqual(old ? [] : [BLUE, PASSWORD]);
  }
});

test("Given an item that later answers do not repeat, When the person, a handoff or a new session looks, Then each still has it", () => {
  const { input, answer, writes } = session();
  answer(list(BLUE));
  for (let turn = 1; turn < ONCE_TURNS; turn++) {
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

test("Given an open item, When a list has only a new one in nearly its words, Then that takes its place under the same id; another question is an item of its own", () => {
  const { input, open, answer, writes } = session();
  answer(list("Should I merge the panel change now?", BLUE));
  writes();
  answer(
    list("OK to merge the panel change as soon as it is ready?", "Merge the search change now?"),
  );
  expect(open().toSorted()).toEqual([
    BLUE,
    "Merge the search change now?",
    "OK to merge the panel change as soon as it is ready?",
  ]);
  const { before } = asks(input.cwd).open.find(({ text }) => text.startsWith("OK"))!;
  expect(before).toEqual(["Should I merge the panel change now?"]);
});

test("Given an open item, When an answer says only that it waits for the answer, Then that is no second item; a sentence that names anything is an ask", () => {
  const asked = (...answers: string[]) => {
    const { open, answer, writes } = session();
    answer(list(BLUE, PASSWORD));
    writes();
    for (const each of answers) answer(each);
    return open().slice(2);
  };
  for (const waits of [
    "Name is set.\n\nI'll wait for your answer on that.",
    "I’ll wait for your answers to those.",
    "Espero tu respuesta.",
    "The button is still open, so I'll wait for your answer on that.",
    "The lab password is still open.",
    "I'll do nothing else until you decide the lab password.",
    "Understood — I’ll wait for your decisions on the remaining items.",
  ])
    expect(asked(waits), waits).toEqual([]);
  for (const own of [
    "I need your decision on the database name before I can go on.",
    "Tell me your choice for the font.",
    "The deploy waits for your answer about the server region.",
    "I need your approval to publish it.",
    // Words of the open items, for something else.
    "I need your decision on the password.",
    "I'll wait for your answer on the button password.",
    "I'll wait for your answer on the password of the button.",
    "I'll wait for your answer on the lab server.",
    "I'll do nothing else until you decide the server region.",
    "Should I wait for your answer on that?",
  ])
    expect(asked(own), own).toEqual([own]);
  // With nothing open it may be the only sign of a question.
  const alone = session();
  alone.answer("The colors are drawn.\n\nI'll wait for your answer.");
  expect(alone.open()).toHaveLength(1);
});

test("Given open items, When a list tells them again without their ids, Then each keeps its own id and words, and the person reads one row for each", () => {
  for (const [name, asked, again] of [
    [
      "the question behind a label in other words",
      [
        "Boat name: what name do you want?",
        "Sail color: always, windy-only with STORM_FLAG support, or never?",
      ],
      [
        "Boat name: which name do you want?",
        "Sail color: always, windy-only with STORM_FLAG, or never?",
      ],
    ],
    [
      "called, and one word more",
      [
        "Boat name: what name do you want?",
        "Sail color: always, never, or windy-only with STORM_FLAG?",
      ],
      [
        "Boat name: what should the boat be called?",
        "Sail color: always, never, or windy-only with STORM_FLAG support?",
      ],
    ],
    [
      "what should it be",
      ["Boat name: what should it be?"],
      ["Boat name: what should the boat be called?"],
    ],
    [
      "what the agent will check, in other words",
      ["Boat name: what is the family name? Once you give it, I'll check that it is free."],
      ["Boat name: what is the family name? I'll check whether it's taken in the harbor."],
    ],
    [
      "newer facts behind the same question",
      [
        "Is a cabin meant to be built for this trip? The plan currently only has the mast drawing, and I'm assuming the cabin is still to come.",
      ],
      [
        "Is a cabin meant to be built for this trip? The plan currently only has the mast and keel drawings, and I'm assuming the cabin is still to come.",
      ],
    ],
  ] as const) {
    const { input, answer, writes } = session();
    answer(list(...asked.map((each) => `${each} (I recommend: one)`)));
    const before = asks(input.cwd).open.map(({ item }) => item);
    writes("What is open?");
    answer(list(...again.map((each) => `${each} (I recommend: two)`)));
    const { open } = asks(input.cwd);
    expect(
      open.slice(0, before.length).map(({ item }) => item),
      name,
    ).toEqual(before);
    expect(new Set(open.map(({ item }) => item)).size, name).toBe(asked.length + again.length);
    const rows = twinsOf(open);
    expect(
      rows.map((row) => row.map(({ text }) => text)),
      name,
    ).toEqual(asked.map((each, at) => [again[at], each]));
    const note = writes("and now?");
    for (const row of rows)
      for (const ask of row)
        expect(note, name).toContain(`[${shortId(ask)}] "${ask.text.slice(0, 8)}`);
    // One line closes one of them.
    const [[newest, older]] = rows;
    answer(`Settled: it is one [${shortId(newest)}]`);
    const left = asks(input.cwd).open.map(({ item }) => item);
    expect(left, name).not.toContain(newest.item);
    expect(left, name).toContain(older.item);
  }
});

test("Given an open item, When a list has another question that is like it, or nobody can tell which is meant, Then both stand", () => {
  for (const [open, now] of [
    ["Which color for the logo?", "Which color for the chart?"],
    ["Should I publish release 2.4?", "Should I publish release 2.5?"],
    ["Release: publish 2.4?", "Release: publish 2.5?"],
    ["Should I delete the branch?", "Should I keep the branch?"],
    ["Branch: delete it?", "Branch: keep it?"],
    ["Branch: should I delete it?", "Branch: should I not delete it?"],
    ["Can I delete the branch?", "Can you delete the branch?"],
    ["Deploy: to staging?", "Deploy: to staging and production?"],
    ["Merge the panel into the search?", "Merge the search into the panel?"],
    ["Server: which one do you want?", "Server: what should it be called?"],
    ["Boat name: what should it be?", "Sail name: what should it be?"],
    [
      "Restart the web server? It's the staging one.",
      "Restart the web server? It's the production one.",
    ],
    ["Restart the web server?", "Restart the web server? It's the production one."],
    ["Should I merge it?", "Can I merge that?"],
    ["Server: restart it? It's the staging one.", "Server: restart it? It's the production one."],
    ["Server: restart it?", "Server: restart it? I'll restart the production one."],
    ["Restart the server?", "Restart the server? I'll check the production one."],
    // The first way of two, but the list does not name the others.
    [
      "Run the upload block above, or open the port.",
      "Run the upload block from my earlier message.",
    ],
  ]) {
    const { input, answer, writes } = session();
    answer(list(open));
    writes();
    answer(list(now));
    expect(
      asks(input.cwd).open.map(({ text }) => text),
      now,
    ).toEqual([open, now]);
  }
  // Two open ones that one new item fits, and two new ones that fit one: never one for two.
  const two = session();
  two.answer(
    list(
      "Boat name: what should it be?",
      "Boat name: which name do you want for the boat in the harbor?",
    ),
  );
  two.writes();
  two.answer(
    list("Boat name: what should the boat be called?", "Boat name: what name do you want?"),
  );
  expect(two.open()).toHaveLength(4);
  const ways = session();
  ways.answer(list("Boat name: what should it be?", "Boat name: which name do you want?"));
  expect(ways.open()).toHaveLength(2);
  ways.writes();
  ways.answer(list("Boat name: what should the boat be called?"));
  expect(ways.open()).toHaveLength(3);
});

test("Given an open question, When a list has another one that differs in a word, a place, a number or an order, Then no id is shared, whichever comes first", () => {
  for (const [one, two] of [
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
  ])
    for (const [first, then] of [
      [one, two],
      [two, one],
    ]) {
      const { input, answer, writes } = session();
      answer(list(`${first} (I recommend: yes)`, "Which font?"));
      writes();
      answer(list(`${then} (I recommend: no)`, "Which font?"));
      const { open } = asks(input.cwd);
      expect(new Set(open.map(({ item }) => item)).size, `${first} / ${then}`).toBe(3);
      expect(open.map(({ text }) => text).toSorted(), `${first} / ${then}`).toEqual(
        [first, then, "Which font?"].toSorted(),
      );
      // The agent and the person can tell them apart, at any width.
      const note = writes("and now?");
      const words = open.map(
        (ask) => new RegExp(`\\[${shortId(ask)}\\] "([^"]+)"`, "u").exec(note)?.[1],
      );
      expect(words, note).not.toContain(undefined);
      expect(new Set(words).size, note).toBe(3);
      for (const max of [160, 40])
        expect(new Set(wordingsOf(open, max).values()).size, `${first} / ${then}`).toBe(3);
    }
});

test("Given three items, When the answer to the person's message ends with Settled and an id, Then that one closes and the others stay", () => {
  const { open, hidden, answer, writes, id } = session();
  answer(list(BLUE, PASSWORD, TABS));
  // Before the person wrote, the agent cannot answer its own question.
  answer(`Settled: it is blue [${id(BLUE)}]`);
  expect(open()).toEqual([BLUE, PASSWORD, TABS]);
  writes("blue");
  answer(`Done.\n\nSettled: it is blue [${id(BLUE)}]`);
  expect(open()).toEqual([PASSWORD, TABS]);
  expect(hidden()).toEqual([]);
  // With a new item in the same answer, which it is no part of.
  writes("changed");
  answer(`${list("Merge #7?")}\nSettled: the password is new [${id(PASSWORD)}]`);
  expect(open()).toEqual([TABS, "Merge #7?"]);
  // Said open and settled at once: it waits.
  writes("hm");
  answer(`${list(`[${id(TABS)}] ${TABS}`)}\n\nSettled: tabs [${id(TABS)}]`);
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
});

test("Given a Settled line that is wrong in the right form, When the person looks at what is hidden, Then it is there with its words, and open again when they say so", () => {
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

test("Given an item the agent was told of, When the person writes again, Then it is not told again; with a new one it gets that one's words and the first in one line with its own, and all after a compaction", () => {
  const { input, answer, writes, id } = session();
  answer(list(BLUE));
  const first = writes();
  expect(first).toContain(`[${id(BLUE)}] "${BLUE}"`);
  expect(first).toContain("Settled: <what> [<id>]");
  expect(writes()).toBe("");
  answer(list(PASSWORD));
  const second = writes();
  expect(second).toContain(`[${id(PASSWORD)}] "${PASSWORD}"`);
  expect(second).toContain(`Also open: [${id(BLUE)}] "${BLUE}"`);
  // What the agent closed itself is no news.
  answer(`Settled: it is blue [${id(BLUE)}]`);
  expect(writes()).toBe("");
  forgetNote(input);
  expect(writes()).toContain(`"${PASSWORD}"`);
});

test("Given an item that nobody settles, When the person wrote past it several times, Then it is hidden and counted, the agent hears of it once, and a list opens it again", () => {
  const { open, hidden, answer, writes } = session();
  answer(list(BLUE));
  for (let turn = 1; turn < ONCE_TURNS; turn++) writes();
  expect(open()).toEqual([BLUE]);
  const last = writes();
  expect([open(), hidden()]).toEqual([[], [BLUE]]);
  expect(last).toContain("nobody settled them");
  expect(last).toContain(BLUE);
  expect(writes()).toBe("");
  answer(list(BLUE));
  expect([open(), hidden()]).toEqual([[BLUE], []]);
  // Repeated after a message, its messages count anew.
  for (let turn = 1; turn < ONCE_TURNS; turn++) writes();
  answer(list(BLUE));
  writes();
  expect(open()).toEqual([BLUE]);
});

for (const { name, adapter, file } of [
  { name: "claude_code", adapter: claudeCodeAdapter, file: "claude-code" },
  { name: "codex_cli", adapter: codexAdapter, file: "codex" },
] as const)
  test(`${name}: Given a session that began before this rule, When it is resumed or compacted, Then it keeps the older text and its lists still hide; one that starts now has the new ones to its end`, () => {
    const cwd = repo();
    const start = (id: string, source: string) =>
      hookOutput(
        dispatchHook(
          adapter,
          fixture(file, file === "codex" ? "session-start" : "session-start-compact", cwd, {
            session_id: id,
            source,
          }),
          {},
        ),
      );
    const say = (id: string, event: string, extra: Record<string, unknown>) =>
      dispatchHook(adapter, fixture(file, event, cwd, { session_id: id, ...extra }), {});
    const turn = (id: string) => {
      say(id, "stop", { last_assistant_message: list(`${BLUE} ${id}`) });
      say(id, "user-prompt-submit", { prompt: "blue" });
      say(id, "stop", { last_assistant_message: list(`${PASSWORD} ${id}`) });
      return asks(cwd).open.filter(({ session: own }) => own === id).length;
    };
    for (const source of ["resume", "compact"])
      expect(start("before", source), source).toContain("repeating all that is still open");
    expect(turn("before")).toBe(1);
    for (const source of ["startup", "resume", "compact"]) {
      const text = start("now", source);
      expect(text, source).toContain("Workit keeps it");
      expect(text, source).not.toContain("repeating all that is still open");
    }
    expect(turn("now")).toBe(2);
  });

test("Given a session that says items once, When its directory moves to where Workit keeps nothing, Then it is told once to list all there, gets the older text there, and hears when it is back", () => {
  const kept = repo();
  const bare = repo();
  rmSync(path.join(bare, ".git", "workit"), { recursive: true });
  const outside = tempRoot("workit-said-once-none-");
  roots.push(outside);
  const say = (name: string, cwd: string, extra: Record<string, unknown>) =>
    hookOutput(
      dispatchHook(
        claudeCodeAdapter,
        fixture("claude-code", name, cwd, { session_id: "moves", ...extra }),
        {},
      ),
    );
  const prompt = (cwd: string) => say("user-prompt-submit", cwd, { prompt: "go on" });
  const start = (cwd: string, source: string) => say("session-start-compact", cwd, { source });
  start(kept, "startup");
  expect(prompt(kept)).not.toContain("**Needs you**");
  for (const none of [bare, outside]) {
    expect(prompt(none)).toContain("all that still waits for the user, also from before");
    expect(prompt(none)).not.toContain("**Needs you**");
    // In git the start of a session makes a store: from then on its items are kept there too.
    const text = start(none, "compact");
    expect(text).toContain(none === bare ? "Workit keeps it" : "repeating all that is still open");
    const back = none === bare ? none : kept;
    say("stop", none, { last_assistant_message: list(`${TABS} ${none}`) });
    const before = asks(back).open.length;
    expect(prompt(back)).toContain(
      "list once more what you asked elsewhere and is still open, then only what is new",
    );
    // What was asked only there is kept once it is asked again here.
    say("stop", back, { last_assistant_message: list(`${TABS} ${none}`) });
    expect(asks(back).open.map((ask) => ask.text)).toContain(`${TABS} ${none}`);
    expect(asks(back).open).toHaveLength(none === bare ? before : before + 1);
    expect(prompt(kept)).not.toContain("**Needs you**");
    expect(start(kept, "compact")).toContain("Workit keeps it");
  }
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

test("Given a mark that nobody can refresh, When a day went by, Then the session's rule stays", () => {
  const { input } = session();
  const marks = path.join(process.env.WORKIT_STATE_DIR!, "said-once");
  const old = new Date(Date.now() - 3 * 86_400_000);
  for (const name of readdirSync(marks)) utimesSync(path.join(marks, name), old, old);
  const touch = spyOn(fs, "utimesSync").mockImplementation(() => {
    throw Object.assign(new Error("read-only"), { code: "EROFS" });
  });
  try {
    expect(saidOnce(input)).toBe(true);
    expect(touch).toHaveBeenCalled();
  } finally {
    touch.mockRestore();
  }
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

test("Given a Claude Code session, When its directory moves to another repository, Then it has one rule: the text that it got is how its lists are read there", () => {
  const [first, second] = [repo(), repo()];
  const say = (name: string, cwd: string, id: string, extra: Record<string, unknown>) =>
    hookOutput(
      dispatchHook(
        claudeCodeAdapter,
        fixture("claude-code", name, cwd, { session_id: id, ...extra }),
        {},
      ),
    );
  const elsewhere = (id: string) => {
    say("stop", second, id, { last_assistant_message: list(`${BLUE} ${id}`) });
    say("user-prompt-submit", second, id, { prompt: "go on" });
    say("stop", second, id, { last_assistant_message: list(`${PASSWORD} ${id}`) });
    return asks(second).open.filter(({ session: own }) => own === id).length;
  };
  say("session-start-compact", first, "now", { source: "startup" });
  expect(elsewhere("now")).toBe(2);
  const text = say("session-start-compact", second, "now", { source: "compact" });
  expect(text).toContain("Workit keeps it");
  expect(elsewhere("before")).toBe(1);
});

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
        answer(list(second));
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
  answer(list(...Array.from({ length: 6 }, (_, at) => long(at + 10))));
  writes();
  answer(list(...Array.from({ length: 11 }, (_, at) => long(at + 30))));
  const note = writes();
  const ids = [...note.matchAll(/\[[0-9a-f]{6}\]/gu)];
  const worded = [...note.matchAll(/\[[0-9a-f]{6}\] "[^"]*?(\d+ days\?)"/gu)];
  expect(worded).toHaveLength(ids.length);
  expect(new Set(worded.map(([, days]) => days)).size, note).toBe(ids.length);
  expect(note).toContain(`${17 - ids.length} more: workit catch-up`);
});
