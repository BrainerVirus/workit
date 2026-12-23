// What an answer says is waiting for the person: the **Needs you** list, else
// the sentences that ask. The answers are made up in the shapes of real ones.
import { expect, test } from "bun:test";
import { readList, readSentences } from "@/packages/workit-core/src/hooks/needs-reader";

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
  expect(readList(answer)).toEqual({
    complete: true,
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
  ])
    expect(
      readList(`${heading}\n\n- Pick a color\n- Approve the text\n\nI go on with the tests.`),
      heading,
    ).toEqual({ complete: true, asks: [{ text: "Pick a color" }, { text: "Approve the text" }] });
  expect(readList("**Needs you**\n1. Pick a color\n\n**Next**\n1. The tests")?.asks).toEqual([
    { text: "Pick a color" },
  ]);
  expect(readList("**Needs you**: approve the text")?.asks).toEqual([{ text: "approve the text" }]);
});

test("Given a line that introduces the list, or another heading of its kind, When it is read, Then the line is no ask and the list is not the complete one", () => {
  expect(
    readList("**Decisions for you**\nThese decide the direction:\n- Tabs or one page?"),
  ).toEqual({ complete: false, asks: [{ text: "Tabs or one page?" }] });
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
  ])
    expect(readList(answer), answer).toBeNull();
});

test("Given an answer without a list, When its sentences are read, Then an open question near the end or a wait for the person is an ask; a finished report is not", () => {
  const asks = (answer: string) => readSentences(answer).map((ask) => ask.text);
  expect(asks("The draft is ready.\n\nShould I post it?")).toEqual(["Should I post it?"]);
  expect(asks("- The upload is waiting for your OK.\n- The tests pass.")).toEqual([
    "The upload is waiting for your OK.",
  ]);
  expect(asks("Nothing needs you. The tests run and I report when they end.")).toEqual([]);
  expect(asks("Why did it fail? The path was wrong.\n\nFixed.\n\nTests pass.\n\nDone.")).toEqual(
    [],
  );
});
