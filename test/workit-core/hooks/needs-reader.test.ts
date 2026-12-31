// What an answer lists under **Needs you** for the person. The answers are made up
// in the shapes of real ones.
import { expect, test } from "bun:test";
import { readList } from "@/packages/workit-core/src/hooks/needs-reader";

test("Given a Needs you list, When it is read, Then each numbered line is one ask with its recommendation, in any language", () => {
  const answer = [
    "The menu is fixed.",
    "",
    "**Needs you**",
    "1. Release 2.4.0 once the installer fix is in? (I recommend: yes)",
    "2. ¿Botón azul o verde? (I recommend: azul (el de la marca))",
    "3. Change the lab password,",
    "   only you have it",
    "4. **Delete the old logs?** I recommend: yes, they are copies",
  ].join("\n");
  expect(readList(answer)).toEqual([
    { text: "Release 2.4.0 once the installer fix is in?", recommend: "yes" },
    { text: "¿Botón azul o verde?", recommend: "azul (el de la marca)" },
    { text: "Change the lab password, only you have it" },
    { text: "Delete the old logs?", recommend: "yes, they are copies" },
  ]);
});

test("Given the heading's other spellings, When the list is read, Then it is found; text after the next heading or paragraph is not part of it", () => {
  for (const heading of [
    "## Needs you",
    "**Needs you:**",
    "Needs you:",
    "### 🔔 Needs you (2)",
    "**Necesito de ti**",
    "__Needs you__",
    "__Needs you:__",
    "Te necesita:",
    "Precisa de você:",
  ])
    expect(
      readList(`${heading}\n\n- Pick a color\n- Approve the text\n\nI go on with the tests.`),
      heading,
    ).toEqual([{ text: "Pick a color" }, { text: "Approve the text" }]);
  expect(readList("**Needs you**\n1. Pick a color\n\n**Next**\n1. The tests")).toEqual([
    { text: "Pick a color" },
  ]);
  for (const mark of ["**", "__"]) {
    expect(
      readList(`${mark}Needs you${mark}\n1. Pick a color\n\n${mark}Next${mark}\n1. The tests`),
    ).toEqual([{ text: "Pick a color" }]);
    expect(readList(`${mark}Needs you${mark}: approve the text`)).toEqual([
      { text: "approve the text" },
    ]);
  }
});

test("Given a line that introduces the list, When it is read, Then the line is no ask; under another heading there is no list", () => {
  expect(readList("**Needs you**\nThese decide the direction:\n- Tabs or one page?")).toEqual([
    { text: "Tabs or one page?" },
  ]);
  for (const other of ["**Decisions for you**", "## Your call", "**Questions for you**"])
    expect(readList(`${other}\n- Tabs or one page?`), other).toBeNull();
});

test("Given Te necesita or Precisa de você without marks, When no items follow at once or it is a question, Then it is prose; Needs you stays as it was", () => {
  for (const line of ["Te necesita:", "Te necesita", "¿Te necesita?", "Precisa de você:"])
    expect(readList(`El panel.\n\n${line}\n\nEs el texto.\n\n- Una prueba`), line).toBeNull();
  for (const line of ["¿Te necesita?", "Te necesita?", "Precisa de você?", "- Te necesita"])
    expect(readList(`${line}\n- Pick a color`), line).toBeNull();
  // Prose inside a list ends it for nobody.
  expect(readList("**Needs you**\n1. Pick a color\n\n¿Te necesita?\n\n2. Tabs?")).toEqual([
    { text: "Pick a color" },
    { text: "Tabs?" },
  ]);
  for (const heading of ["Needs you:", "**Te necesita**", "## Te necesita"])
    expect(readList(`${heading}\nPick a color`), heading).toEqual([{ text: "Pick a color" }]);
});

test("Given a line that is only a name such as __init__, When it stands in a list, Then the list goes on after it", () => {
  for (const name of ["__init__", "__my_name2__"])
    expect(readList(`**Needs you**\n1. Rename this?\n\n${name}\n\n2. Pick a color`), name).toEqual([
      { text: "Rename this?" },
      { text: "Pick a color" },
    ]);
});

test("Given a list of nothing, a quoted or fenced list, or no list, When it is read, Then there is none", () => {
  for (const answer of [
    "**Needs you**: nothing",
    "**Needs you**\nNothing right now.",
    "**Needs you**\n- nada",
    "Nothing needs you. The tests run.",
    "> **Needs you**\n> 1. Pick a color",
    "```\n**Needs you**\n1. Pick a color\n```",
    "This needs you to be patient.",
    "__Needs you__: nothing",
    "Te necesita: nada",
    "Te necesita el equipo:\n1. Pick a color",
  ])
    expect(readList(answer), answer).toBeNull();
});

test("Given Needs you in bold with other words behind it, When numbered lines or a table stand right below, Then they are the list, and its own words are no item", () => {
  const items = ["1. Pick a color", "2. Change the lab password"];
  const table = ["| Ask |", "| --- |", "| Pick a color |", "| Change the lab password |"];
  for (const line of [
    "**Needs you** to decide:",
    "**Needs you** — 2 items",
    "**Needs you** before I go on",
    "**Needs you** (drafts 1 and 2 are in my last message)",
    "__Needs you__ for this:",
    "**Te necesita** para decidir:",
  ])
    for (const below of [items, ["", ...items], ["", "", ...items], table])
      expect(read("Done.", "", line, ...below), [line, ...below].join("\n")).toEqual(BOTH);
});

test("Given a sentence that begins with Needs you in bold, When a list stands right below by chance, Then it is read as one, the cost taken; without items right below it is prose", () => {
  for (const line of [
    "**Needs you** list format changed in the docs.",
    "**Needs you** is now one list, see below",
    "__Needs you__ and the panel are gone.",
    "**Te necesita** el equipo para esto.",
    "**Precisa de você** para isto.",
  ]) {
    expect(read(line, "", "- Pick a color"), line).toEqual(["Pick a color"]);
    for (const below of [
      [],
      ["", "The page is next."],
      ["The page is next.", "", "- Pick a color"],
      ["", "", "", "- Pick a color"],
      ["```", "ls", "```", "- Pick a color"],
      ["- [x] Done"],
      ["- nothing"],
    ])
      expect(read(line, ...below), [line, ...below].join("\n")).toBeUndefined();
  }
});

test("Given Needs you alone on its line, with a count or with a colon, When it is read, Then it is a heading by its form", () => {
  for (const line of [
    "**Needs you**",
    "**Needs you** (2)",
    "**Needs you (2)**",
    "**Needs you** 🔔",
    "**Needs you:**",
    "**Needs you**:",
    "**Needs you before Friday:**",
    "**Needs you now**",
    "## Needs you now",
    "## Needs you",
    "## **Needs you**",
    "**Still needs you**",
    "**Te necesita**",
    "**Precisa de você**:",
  ]) {
    expect(read(line, "", "- Pick a color"), line).toEqual(["Pick a color"]);
    expect(read(line, "", "Pick a color"), line).toEqual(["Pick a color"]);
  }
  for (const line of ["**Needs you**: approve the text", "**Needs you:** approve the text"])
    expect(readList(line), line).toEqual([{ text: "approve the text" }]);
});

const read = (...lines: string[]) => readList(lines.join("\n"))?.map((ask) => ask.text);
const BOTH = ["Pick a color", "Change the lab password"];

test("Given a paragraph, a code block, a ### heading, a rule or CRLF inside the list, When it is read, Then the list goes on to its end", () => {
  const lists = {
    paragraph: [
      "1. Pick a color",
      "",
      "This one is about the button.",
      "",
      "2. Change the lab password",
    ],
    fence: ["1. Pick a color", "```", "**Next**", "```", "2. Change the lab password"],
    rule: ["1. Pick a color", "", "---", "2. Change the lab password"],
    subheading: ["### Design", "1. Pick a color", "### Lab", "2. Change the lab password"],
    "numbered subheadings": [
      "### 1. Pick a color",
      "",
      "It is the button.",
      "### 2. Change the lab password",
    ],
    "bold numbers": ["**1.** Pick a color", "**2.** Change the lab password"],
    "bold items": ["**1. Pick a color**", "", "**2. Change the lab password**"],
    checkboxes: ["- [ ] Pick a color", "- [ ] Change the lab password", "- [x] Approve the text"],
    crlf: ["1. Pick a color\r", "\r", "2. Change the lab password\r"],
  };
  for (const [name, lines] of Object.entries(lists))
    for (const heading of ["**Needs you**", "## Needs you"])
      expect(read(heading, ...lines), `${name} under ${heading}`).toEqual(BOTH);
});

test("Given the next heading of the same or a higher level, When the list is read, Then it ends there; several headings of the kind are one list", () => {
  for (const [heading, next] of [
    ["**Needs you**", "**Next**"],
    ["**Needs you**", "## Next"],
    ["## Needs you", "## Next"],
    ["### Needs you", "# Next"],
  ])
    expect(read(heading, "1. Pick a color", "", next, "1. The tests"), next).toEqual([
      "Pick a color",
    ]);
  expect(
    read("**Needs you**", "1. Pick a color", "", "**Needs you**", "- Change the lab password"),
  ).toEqual(BOTH);
});

test("Given a table, a code block that never ends or bare subheadings, When the list is read, Then each item is found; a paragraph that asks is none", () => {
  const lists = {
    table: ["| # | what |", "|---|---|", "| 1 | Pick a color |", "| 2 | Change the lab password |"],
    "open fence before it": ["1. Pick a color", "```", "2. Change the lab password"],
    "subheadings without items": ["### Pick a color", "### Change the lab password"],
  };
  for (const [name, lines] of Object.entries(lists))
    expect(read("**Needs you**", ...lines), name).toEqual(BOTH);
  expect(read("**Needs you**", "1. Pick a color", "", "Should I delete the logs too?")).toEqual([
    "Pick a color",
  ]);
});

test("Given text in a list that is no item, When it is read, Then every item after it is kept", () => {
  const lists = {
    "paragraphs without bullets": ["Pick a color", "", "Change the lab password"],
    quote: ["1. Pick a color", "> as you said", "", "2. Change the lab password"],
    "quote first": ["> as you said", "", "Pick a color", "", "Change the lab password"],
    fence: ["Pick a color", "", "```", "blue", "```", "", "Change the lab password"],
    "paragraph after numbers": [
      "1. Pick a color",
      "",
      "It is late.",
      "",
      "2. Change the lab password",
    ],
  };
  for (const [name, lines] of Object.entries(lists))
    expect(read("**Needs you**", ...lines), name).toEqual(BOTH);
  // Two headings: the second list has no bullets either.
  expect(
    read("**Needs you**", "Pick a color", "", "**Needs you**", "Change the lab password"),
  ).toEqual(BOTH);
});

const [PUBLISH, KEEP] = ["[a1b2c3] Publish tonight?", "[d4e5f6] Keep the old map view?"];

test("Given lines that start with their id, When the list is read, Then each begins an item with or without a marker, and a continued line belongs to its item", () => {
  const lists = {
    "no marker": [PUBLISH, KEEP],
    bullets: [`- ${PUBLISH}`, `- ${KEEP}`],
    numbers: [`1. ${PUBLISH}`, `2. ${KEEP}`],
    "a marker for one": [`- ${PUBLISH}`, KEEP],
    "a marker for the other": [PUBLISH, `- ${KEEP}`],
    "a blank line": [PUBLISH, "", KEEP],
    "a line break of two blanks": [`${PUBLISH}  `, KEEP],
    crlf: [`${PUBLISH}\r`, `${KEEP}\r`],
    indented: [`  ${PUBLISH}`, `  ${KEEP}`],
    "bold ids": ["**[a1b2c3]** Publish tonight?", "**[d4e5f6]** Keep the old map view?"],
    "bold lines": [`**${PUBLISH}**`, `**${KEEP}**`],
    "a continued line": ["[a1b2c3] Publish", "tonight?", "[d4e5f6] Keep the old", "  map view?"],
  };
  for (const [name, lines] of Object.entries(lists))
    for (const heading of ["**Needs you**", "## Needs you", "**Needs you** to decide:"])
      expect(read(heading, ...lines), `${name} under ${heading}`).toEqual([PUBLISH, KEEP]);
  expect(readList(`**Needs you**\n${PUBLISH}\n(I recommend: yes)\n${KEEP}`)).toEqual([
    { text: PUBLISH, recommend: "yes" },
    { text: KEEP },
  ]);
});

test("Given a new question without an id beside lines that have one, When it stands in a paragraph of its own, Then it is whole and an ask, and the items keep their own words", () => {
  const LICENSE = "Which license, MIT or Apache?";
  for (const [name, lines, asks] of [
    ["below", [PUBLISH, KEEP, "", LICENSE], [PUBLISH, KEEP, LICENSE]],
    ["between", [PUBLISH, "", LICENSE, "", KEEP], [PUBLISH, KEEP, LICENSE]],
    ["above", [LICENSE, PUBLISH], [PUBLISH, LICENSE]],
    [
      "of two lines",
      [PUBLISH, "", "Which license,", "MIT or Apache?", KEEP],
      [PUBLISH, KEEP, LICENSE],
    ],
    [
      "two of them",
      [PUBLISH, "", LICENSE, "", "Tabs or", "one page?"],
      [PUBLISH, LICENSE, "Tabs or one page?"],
    ],
    ["with a colon", ["Pick one, MIT or Apache:", PUBLISH], [PUBLISH, "Pick one, MIT or Apache:"]],
    // Nothing in its form tells an introduction from a question.
    [
      "above an introduction",
      [LICENSE, "Still open:", PUBLISH],
      [PUBLISH, `${LICENSE} Still open:`],
    ],
    ["indented, so of the item", [PUBLISH, "", `  ${LICENSE}`], [`${PUBLISH} ${LICENSE}`]],
  ] as const)
    expect(read("**Needs you**", ...lines), name).toEqual([...asks]);
  expect(readList(`**Needs you**\n${PUBLISH}\n\n${LICENSE}\n(I recommend: MIT)`)).toEqual([
    { text: PUBLISH },
    { text: LICENSE, recommend: "MIT" },
  ]);
  // Beside a marked item a paragraph is no ask, as before.
  expect(read("**Needs you**", `- ${PUBLISH}`, KEEP, "", "It is late.")).toEqual([PUBLISH, KEEP]);
  expect(read("**Needs you**", "1. Pick a color", "", "It is the button.", "   - blue")).toEqual([
    "Pick a color - blue",
  ]);
});

test("Given a line that starts with other brackets, or an id in an item, a quote or a code block, When the list is read, Then it begins no item", () => {
  for (const line of ["[the page](docs/a.md) says how", "[a1b2c3](docs/a.md) says how", "[x] done"])
    expect(read("**Needs you**", "- Pick a color", line), line).toEqual([`Pick a color ${line}`]);
  expect(read("**Needs you**", "1. Pick a color, as in", `   ${KEEP}`)).toEqual([
    `Pick a color, as in ${KEEP}`,
  ]);
  expect(read("**Needs you**", "- Pick a color", `> ${KEEP}`, "```", KEEP, "```")).toEqual([
    "Pick a color",
  ]);
  expect(read(`> **Needs you**`, `> ${PUBLISH}`)).toBeUndefined();
});

test("Given an item that starts like nothing, When the list is read, Then only a plain nothing is dropped", () => {
  expect(
    read("**Needs you**", "1. None of the logos fit, choose one", "2. None of these fit?"),
  ).toEqual(["None of the logos fit, choose one", "None of these fit?"]);
  expect(read("**Needs you**: nothing, the tests run.")).toBeUndefined();
});

test("Given more than twenty items, When the list is read, Then all are kept; past a hundred the rest is counted, never dropped silently", () => {
  const items = (count: number) =>
    Array.from({ length: count }, (_, at) => `${at + 1}. Decide ${at}`);
  expect(read("**Needs you**", ...items(24))).toHaveLength(24);
  const long = read("**Needs you**", ...items(130));
  expect(long).toHaveLength(101);
  expect(long?.at(-1)).toContain("30 more");
});

test("Given words after the recommendation, When the item is read, Then both parts keep their own words", () => {
  expect(
    readList("**Needs you**\n1. Pick a color (I recommend: blue (dark)) before Friday"),
  ).toEqual([{ text: "Pick a color before Friday", recommend: "blue (dark)" }]);
});

test("Given sixty thousand brackets, When the item is read, Then it is read before the test times out", () => {
  // Quadratic, it took over ten seconds.
  const answer = `**Needs you**\n1. x (I recommend: ${")".repeat(60_000)}x`;
  expect(readList(answer)).toHaveLength(1);
});

test("Given 100 KB of one mark, space or word, When the answer is read, Then no pattern is quadratic", () => {
  const marks = Array.from("\"“”«»`'’*_#-–—+•()[]{}|<>~?!.,;:¿¡ \t\r1aé");
  const words = [
    "\n",
    "- ",
    "1. ",
    "> ",
    "a ",
    "that ",
    "if ",
    "once you ",
    "nothing ",
    "needs you ",
    "your ",
  ];
  // No time is measured: a quadratic one takes seconds, and 250 of them outlast the limit of this test.
  for (const start of ["", "**Needs you**\n1. ", "**Needs you**\n", "# ", "**"])
    for (const unit of [...marks, ...words]) {
      const answer = `${start}${unit.repeat(100_000 / unit.length)} x`;
      const said = readList(answer)?.map(({ text }) => text) ?? [];
      expect(said.join("").length, start + unit).toBeLessThanOrEqual(answer.length);
    }
}, 120_000);
