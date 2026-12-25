// What an answer says is waiting for the person: the **Needs you** list, else
// the sentences that ask. The answers are made up in the shapes of real ones.
import { expect, test } from "bun:test";
import {
  readLastQuestions,
  readLed,
  readList,
  readSentences,
} from "@/packages/workit-core/src/hooks/needs-reader";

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
  expect(readList(answer)).toMatchObject({
    asks: [
      { text: "Release 2.4.0 once the installer fix is in?", recommend: "yes" },
      { text: "¿Botón azul o verde?", recommend: "azul (el de la marca)" },
      { text: "Change the lab password, only you have it" },
      { text: "Delete the old logs?", recommend: "yes, they are copies" },
    ],
  });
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
    ).toMatchObject({ asks: [{ text: "Pick a color" }, { text: "Approve the text" }] });
  expect(readList("**Needs you**\n1. Pick a color\n\n**Next**\n1. The tests")?.asks).toEqual([
    { text: "Pick a color" },
  ]);
  for (const mark of ["**", "__"]) {
    expect(
      readList(`${mark}Needs you${mark}\n1. Pick a color\n\n${mark}Next${mark}\n1. The tests`)
        ?.asks,
    ).toEqual([{ text: "Pick a color" }]);
    expect(readList(`${mark}Needs you${mark}: approve the text`)?.asks).toEqual([
      { text: "approve the text" },
    ]);
  }
});

test("Given a line that introduces the list, or another heading of its kind, When it is read, Then the line is no ask", () => {
  expect(
    readList("**Decisions for you**\nThese decide the direction:\n- Tabs or one page?"),
  ).toEqual({ asks: [{ text: "Tabs or one page?" }] });
});

test("Given Te necesita or Precisa de você without marks, When no items follow at once or it is a question, Then it is prose; Needs you stays as it was", () => {
  for (const line of ["Te necesita:", "Te necesita", "¿Te necesita?", "Precisa de você:"])
    expect(readList(`El panel.\n\n${line}\n\nEs el texto.\n\n- Una prueba`), line).toBeNull();
  for (const line of ["¿Te necesita?", "Te necesita?", "Precisa de você?", "- Te necesita"])
    expect(readList(`${line}\n- Pick a color`), line).toBeNull();
  // Prose inside a list ends it for nobody.
  expect(readList("**Needs you**\n1. Pick a color\n\n¿Te necesita?\n\n2. Tabs?")?.asks).toEqual([
    { text: "Pick a color" },
    { text: "Tabs?" },
  ]);
  for (const heading of ["Needs you:", "**Te necesita**", "## Te necesita"])
    expect(readList(`${heading}\nPick a color`)?.asks, heading).toEqual([{ text: "Pick a color" }]);
});

test("Given a line that is only a name such as __init__, When it stands in a list, Then the list goes on after it", () => {
  for (const name of ["__init__", "__my_name2__"])
    expect(
      readList(`**Needs you**\n1. Rename this?\n\n${name}\n\n2. Pick a color`)?.asks,
      name,
    ).toEqual([{ text: "Rename this?" }, { text: "Pick a color" }]);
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

test("Given an answer without a list, When its sentences are read, Then a choice left to the person or a wait for them is an ask; a finished report is not", () => {
  const asks = (answer: string) => readSentences(answer).map((ask) => ask.text);
  expect(asks("The draft is ready.\n\nPosting it is up to you.")).toEqual([
    "Posting it is up to you.",
  ]);
  expect(asks("- The upload is waiting for your OK.\n- The tests pass.")).toEqual([
    "The upload is waiting for your OK.",
  ]);
  expect(asks("Nothing needs you. The tests run and I report when they end.")).toEqual([]);
  expect(asks("Why did it fail? The path was wrong.\n\nFixed.\n\nTests pass.\n\nDone.")).toEqual(
    [],
  );
});

const guessed = (answer: string) => readSentences(answer).map((ask) => ask.text);

test("Given a status sentence that only sounds like an ask, When the answer is read, Then nothing is kept", () => {
  for (const answer of [
    "So everything you decided this week is in, except the menu.",
    'If you say "Later", the app goes on, but the notice returns at each launch until you accept it.',
    "I emptied it, because that page should only list what really needs you.",
    'What you get after the update, and that the rest goes on even if you say "Later".',
    'That a plugin cannot draw a false "Needs you" on the page.',
    "I only need you if the server goes down.",
    "The box sits above the input: what needs you, what is done.",
    "The list shows each step that needs your OK.",
    "Needs you shows only open steps now.",
    "It doesn't need your decision, the default is fine.",
    "The menu keeps the old order, as you decided.",
    "The tool posts a comment only after you approve it.",
    "Solo te necesito si se cae el servidor.",
    "Só preciso de você se o servidor cair.",
  ])
    expect(guessed(answer), answer).toEqual([]);
});

test("Given an order or a wait in a paragraph, in three languages, When the answer is read, Then it is kept", () => {
  for (const ask of [
    "I need your approval before I publish it.",
    "The upload is ready and waiting for your answer.",
    "I can't move that branch, so you'll need to push the tag.",
    'When you say "go", I\'ll publish it.',
    "Necesito tu aprobación para publicar.",
    "Estoy esperando tu respuesta.",
    "Preciso da sua aprovação para publicar.",
    "Estou aguardando a sua resposta.",
  ]) {
    expect(guessed(`The menu is fixed.\n\n${ask}`), ask).toEqual([ask]);
    expect(guessed(`Done so far:\n\n- The menu is fixed.\n- ${ask}`), ask).toEqual([ask]);
  }
});

test("Given an answer that says that nothing needs the person, When it is read, Then its statements are no guess", () => {
  const waits = "The upload is waiting for your OK.";
  for (const nothing of [
    "Nothing needs you right now.",
    "**Needs you**: nothing",
    "**Needs you**\nNothing right now.",
    "__Needs you__: nothing",
    "Te necesita: nada",
    "Precisa de você: nada",
    "No necesito nada de ti.",
    "Não preciso de nada de você.",
  ]) {
    expect(guessed(`${waits}\n\n${nothing}`), nothing).toEqual([]);
  }
  // Something does.
  for (const but of ["Nothing else needs you.", "Nothing needs you except the lab password."])
    expect(guessed(`${waits}\n\n${but}`), but).toContain(waits);
});

const read = (...lines: string[]) => {
  const list = readList(lines.join("\n"));
  return list && list.asks.map((ask) => ask.text);
};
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
    read("**Needs you**", "1. Pick a color", "", "**Your call**", "- Change the lab password"),
  ).toEqual(BOTH);
});

test("Given a table, a code block that never ends or bare subheadings, When the list is read, Then each item is found; a paragraph that asks is unsure", () => {
  const lists = {
    table: ["| # | what |", "|---|---|", "| 1 | Pick a color |", "| 2 | Change the lab password |"],
    "open fence before it": ["1. Pick a color", "```", "2. Change the lab password"],
    "subheadings without items": ["### Pick a color", "### Change the lab password"],
  };
  for (const [name, lines] of Object.entries(lists))
    expect(read("**Needs you**", ...lines), name).toEqual(BOTH);
  expect(
    readList("**Needs you**\n1. Pick a color\n\nDeleting the logs is up to you."),
  ).toMatchObject({
    asks: [{ text: "Pick a color" }],
    unsure: [{ text: "Deleting the logs is up to you." }],
  });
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
    read("**Needs you**", "Pick a color", "", "**Your call**", "Change the lab password"),
  ).toEqual(BOTH);
});

test("Given an item that starts like nothing, When the list is read, Then only a plain nothing is dropped", () => {
  expect(
    read("**Needs you**", "1. None of the logos fit, choose one", "2. None of these fit?"),
  ).toEqual(["None of the logos fit, choose one", "None of these fit?"]);
  expect(read("**Needs you**: nothing, the tests run.")).toBeNull();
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
    readList("**Needs you**\n1. Pick a color (I recommend: blue (dark)) before Friday")?.asks,
  ).toEqual([{ text: "Pick a color before Friday", recommend: "blue (dark)" }]);
});

test("Given sixty thousand brackets, When the item is read, Then it is read before the test times out", () => {
  // Quadratic, it took over ten seconds.
  const answer = `**Needs you**\n1. x (I recommend: ${")".repeat(60_000)}x`;
  expect(readList(answer)?.asks).toHaveLength(1);
});

test("Given a line of sixty thousand dashes, When the sentences are read, Then it is read before the test times out", () => {
  // Quadratic, it took forty seconds.
  expect(readSentences(`${"—".repeat(60_000)} done`)).toEqual([]);
});

test("Given an answer that only quotes that nothing needs the person, When it is read, Then its approval request is kept", () => {
  const ask = "I need your approval to merge.";
  for (const quote of ['"Nothing needs you"', "“Nothing needs you”", "`Needs you: nothing`"])
    expect(guessed(`The panel no longer says ${quote} too early.\n\n${ask}`), quote).toEqual([ask]);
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
      readList(answer);
      readLed(answer);
      readLastQuestions(answer);
      const said = readSentences(answer).map(({ text }) => text);
      expect(said.join("").length, start + unit).toBeLessThanOrEqual(answer.length);
    }
}, 120_000);

test("Given an ask behind a clause without a comma, When the answer is read, Then it is kept; an ask inside the clause is not", () => {
  for (const ask of [
    "Once CI ends I need your approval to merge.",
    "After step 3 you'll need to restart the app.",
    "Cuando termine la prueba necesito tu aprobación.",
  ])
    expect(guessed(ask), ask).toEqual([ask]);
  for (const answer of [
    "If I need your approval, the page shows it.",
    "It stops when a step needs your answer.",
  ])
    expect(guessed(answer), answer).toEqual([]);
});

test("Given an order in Spanish or Portuguese with que, or a choice named by its question word, When the answer is read, Then it is kept", () => {
  for (const ask of ["Necesito que apruebes el texto.", "Preciso que você aprove o texto."])
    expect(guessed(ask), ask).toEqual([ask]);
  expect(guessed("No necesito que apruebes nada.")).toEqual([]);
});

test("Given a sentence that nothing needs the person, When it is about a part, Then it silences nothing; about the whole, an order still stays", () => {
  const waits = "The upload is waiting for your OK.";
  for (const part of ["Nothing in the docs needs you.", "Nothing needs you in the docs."])
    expect(guessed(`${part}\n\n${waits}`), part).toEqual([waits]);
  for (const whole of [
    "Nothing needs you.",
    "The tests run, and nothing needs you right now.",
    "Nothing needs you until the release is out.",
  ]) {
    expect(guessed(`${whole}\n\n${waits}`), whole).toEqual([]);
    const order = "I need your approval to merge.";
    expect(guessed(`${whole}\n\n${order}`), whole).toEqual([order]);
  }
});

const led = (answer: string) => readLed(answer).map((ask) => ask.text);

test("Given a sentence that announces what waits for the person, When a list follows, Then its items are the asks and the sentence is none", () => {
  for (const lead of [
    "**I still need two choices from you:**",
    "The boat is painted. Two things need you:",
    "When you're back, these three need you, in this order:",
    "Before the race, you still need to do two things in the harbor office:",
    "Three things are waiting on you:",
    "Two things only you can do:",
    "When you listen, tell me:",
    "What's holding up the next step is your two choices:",
    "Necesito dos respuestas de ti:",
    "Duas decisões para você:",
  ]) {
    const answer = `The sails are in.\n\n${lead}\n1. **The hull:** blue or green? I'd pick blue.\n2. Sign the form.\n\nThe crew goes on.`;
    expect(led(answer), lead).toEqual([
      "The hull: blue or green? I'd pick blue.",
      "Sign the form.",
    ]);
    expect(guessed(answer), lead).toEqual([]);
  }
  // Under an item only what stands further in belongs to it.
  expect(
    led(
      "- The check gave 3 warnings. Two of them need you:\n  - close the valve;\n  - call the port.\n- The mast is up.",
    ),
  ).toEqual(["close the valve;", "call the port."]);
  expect(readList("## Decisions I need from you\n1. Which mast?")?.asks).toEqual([
    { text: "Which mast?" },
  ]);
});

test("Given a sentence before a list that says something else of it, When the answer is read, Then its items are no asks", () => {
  for (const lead of [
    "Two things you should know before the race:",
    "Two things I'll fix before you sail:",
    "The crew works on your two choices:",
    "The next block needs a decision from you, because it touches the keel:",
    "Nothing here needs you:",
    "Tell me when it's done, and I'll:",
    "What I found:",
  ])
    expect(led(`${lead}\n- the hull leaks\n- the sail is torn`), lead).toEqual([]);
});

const firm = (answer: string) =>
  readSentences(answer).flatMap((ask) => (ask.firm ? [ask.text] : []));

test("Given a step that only the person can take and no question, When the answer is read, Then it is kept as said outright, wherever it stands", () => {
  for (const step of [
    "The draft of the logbook is ready for you to read: `notes/log.md`.",
    "Your open task: the first trial of the boat.",
    "The first trial of the boat is still pending, whenever you can fit it in.",
    "The port blocks agents, so you'll need to run this yourself.",
    "It ends with the exact commands for you to run.",
    "Here is the letter, shown whole for your review before it goes out.",
    "Please run the harbor command above now.",
    "The letter needs your OK on this text.",
    "La carta va adjunta para tu revisión.",
    "O rascunho está pronto para você revisar.",
  ])
    expect(firm(`${step}\n\nOne.\n\nTwo.\n\nThree.\n\nFour.`), step).toEqual([step]);
});

test("Given a step of a time to come, a wish not to act, a pointer or a letter to somebody else, When the answer is read, Then nothing is said outright", () => {
  for (const answer of [
    "I'll have the letter ready for your review tonight.",
    "After the paint dries I'll open the film here for you to watch.",
    "Please don't close the valve before then.",
    "Nothing for you to do yet.",
    "**Still waiting on you:**",
    "Something you need to know first: the hull leaks.",
    "The old form stays beside it in case you need to go back.",
    "| Step | Needs you |\n|---|---|\n| paint | no |",
    "The letter:\n\n---\n\nHola @marta, la carta va adjunta para tu revisión.\n\n---\n\nIt is saved.",
  ])
    expect(firm(answer), answer).toEqual([]);
});

const lastly = (answer: string) => readLastQuestions(answer).map((ask) => ask.text);

test("Given a direct question in the last paragraph, in three languages, When the answer is read, Then it is taken for as long as the person says nothing, with its other half and its recommendation", () => {
  for (const ask of [
    "Should I post it?",
    "Which one do you want?",
    "Blue or green?",
    "¿Lo publico así?",
    "Posso apagar os registros antigos?",
  ])
    expect(readLastQuestions(`The hull is dry.\n\n${ask}\n`), ask).toEqual([
      { text: ask, brief: true },
    ]);
  expect(lastly("Dry.\n\nShould I paint it? Or should I wait for Friday? I'd wait.")).toEqual([
    "Should I paint it? Or should I wait for Friday?",
  ]);
  expect(lastly("Two left.\n\n1. Which mast?\n2. Which rope?")).toEqual([
    "Which mast?",
    "Which rope?",
  ]);
});

test("Given a question in the middle, one that the answer puts to itself or answers, one in a quote, a code block, a table or a letter, When the answer is read, Then it is not taken", () => {
  for (const answer of [
    "Should I paint it? I can.\n\nThe hull is dry.",
    "Dry.\n\nWhy did it leak? The seal was old.",
    "Dry.\n\nWhat's next?",
    "Dry.\n\nCan we skip the paint? No, the port asks for it.",
    'Dry.\n\nThe form asks "should I paint it?" and goes on.',
    "Dry.\n\n> Should I paint it?",
    "Dry.\n\n```\nShould I paint it?\n```",
    "Dry.\n\n| Should I paint it? |",
    "The letter:\n\n---\n\nHola @marta, ¿la pintamos?\n\n---",
  ])
    expect(lastly(answer), answer).toEqual([]);
});

test("Given a question with a sentence behind it, When it is put to the person or followed by its options or the agent's view, Then it is taken; when the sentence is its answer, it is not", () => {
  for (const ask of [
    "Do you want the oars blue too? They are of the same wood.",
    "Paint it now or on Friday? The port closes at four.",
    "Which color should the mast have?\n- green\n- grey",
    "What should the boat be called? I'd say Aurora.",
    "¿Lo pinto hoy? Es un barco chico.",
    "Apago a lista antiga? Ela já está no cais.",
  ])
    expect(lastly(`Dry.\n\n${ask}`), ask).toEqual([ask.split("?")[0] + "?"]);
  for (const answer of [
    "Who rows? Only the crew does.",
    "When does it sail? Every night at two.",
    "Does it float in salt water? It does.",
    "Is it dry? It is: the sun was out.",
    "What does that mean for you? Less rowing.",
    "¿Cómo flota? Lleva corcho y listo.",
    "Como flutua? Leva cortiça e pronto.",
  ])
    expect(lastly(answer), answer).toEqual([]);
});

test("Given a question out of politeness, one that is a name or a label, or a list of questions that is only told of, When the answer is read, Then none is taken; a list for the person is", () => {
  for (const end of [
    "Anything else?",
    "Does that help?",
    "Does this make sense to you?",
    "Is there anything else I can help you with today?",
    "¿Algo más?",
    "¿Te sirve?",
    "Mais alguma coisa?",
    "The new sign says *Paint the hull?*",
    "The pattern also takes https://harbor.example/a?",
    "The leaflet now has:\n- How do I row?\n- How do I stop?",
    "The crew asked two things, both answered:\n1. Is the hull dry?\n2. Who has the key?",
  ])
    expect(lastly(`Dry.\n\n${end}`), end).toEqual([]);
  expect(lastly("Two things to settle:\n- which mast?\n- which rope?")).toEqual([
    "which mast?",
    "which rope?",
  ]);
});

test("Given an order to tell the choice, or facts below the question, When the answer is read, Then it is taken; an offer or a wish for later is not", () => {
  for (const ask of [
    "Tell me which one you prefer.",
    "If the oak fits, tell me whether I should drop the pine.",
    "Say the word and I'll paint.",
    "Dime cuál prefieres.",
    "Me diga qual você prefere.",
  ])
    expect(lastly(`Both fit.\n\n${ask}`), ask).toEqual([ask]);
  expect(lastly("Dry.\n\nShould I paint it?\n\nBranch: `fix/hull`, head `abc1234`.")).toEqual([
    "Should I paint it?",
  ]);
  for (const end of [
    "Tell me if anything breaks.",
    "Let me know if you want more detail.",
    "Dime si quieres algo más.",
  ])
    expect(lastly(`Dry.\n\n${end}`), end).toEqual([]);
});

test("Given a line that only names what follows, or begins with a condition, When the answer is read, Then it is no ask; an order with its command is", () => {
  const all = (answer: string) =>
    [...readLed(answer), ...readSentences(answer)].map(({ text }) => text);
  for (const line of [
    "For tomorrow, waiting for you:",
    "If you want, the hull is ready for you to read about.",
    "If the wind drops, the oars wait for you to row.",
    "Si quieres, te toca remar.",
    "Se quiser, você precisa remar.",
    "Draft the logbook for your approval.",
  ])
    expect(all(line), line).toEqual([]);
  expect(all("Please run:")).toEqual(["Please run:"]);
  expect(all("If you approve it, I'll paint the hull.")).toHaveLength(1);
  expect(readList("**Needs you**\n1. If you want, pick a rope.\n2. Pick a mast.")?.asks).toEqual([
    { text: "Pick a mast." },
  ]);
});

test("Given a heading that only waits, or one question for the person, When the answer is read, Then each item is taken for as long as the person says nothing", () => {
  const brief = (text: string) => ({ text, brief: true as const });
  for (const heading of [
    "**Waiting on you:**",
    "**Still waiting for you** (in the notes):",
    "## Waiting for you",
  ])
    expect(readLed(`${heading}\n\n1. Which mast?\n2. Sign the form.\n\nDone.`), heading).toEqual([
      brief("Which mast?"),
      brief("Sign the form."),
    ]);
  for (const answer of [
    "**Decision for you:** paint it now? Or wait? I'd wait.",
    "### Question for you\n\npaint it now? Or wait? I'd wait.",
  ]) {
    expect(readLed(`Dry.\n\n${answer}\n\nThe crew goes on.`), answer).toEqual([
      brief("paint it now? Or wait? I'd wait."),
    ]);
  }
  // Taken once, also when it is the last paragraph.
  expect(lastly("Dry.\n\n**Decision for you:** paint it now?")).toEqual([]);
});
