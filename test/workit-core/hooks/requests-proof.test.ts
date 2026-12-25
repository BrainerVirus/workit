// What the small model quotes counts only when the person said it, and what is kept
// is the person's own typing (docs/specs/requests.md, rule 2). All messages are made up.
import { expect, test } from "bun:test";
import { linesOf } from "@/packages/workit-core/src/hooks/requests";
import { standsIn, titleFor } from "@/packages/workit-core/src/hooks/requests-proof";

test("Given a quote whose typing was corrected, Then the person's own words come back", () => {
  const cases: [string, string, string][] = [
    [
      "hey teh exprot button shoud be bleu pls",
      "the export button should be blue",
      "teh exprot button shoud be bleu",
    ],
    [
      "quiero qeu el boton guarde la configuracoin",
      "quiero que el botón guarde la configuración",
      "quiero qeu el boton guarde la configuracoin",
    ],
    ["then open thelist of invoicse", "open the list of invoices", "open thelist of invoicse"],
    ["put a side bar in settigns", "put a sidebar in settings", "put a side bar in settigns"],
    [
      "make list of clients sortable by nmae",
      "make the list of clients sortable by name",
      "make list of clients sortable by nmae",
    ],
    ["it dosent matter. the menu doesnt colse", "the menu doesn't close", "the menu doesnt colse"],
    [
      "xq no carga la pagina de inicio, arreglenlo",
      "porque no carga la página de inicio",
      "xq no carga la pagina de inicio",
    ],
    ["show 12 itmes per page", "show 12 items per page", "show 12 itmes per page"],
  ];
  for (const [text, quote, own] of cases) expect(standsIn(text, quote), quote).toBe(own);
});

test("Given a word that turns the sense, or a number, Then a quote with another one is no proof", () => {
  const cases: [string, string][] = [
    ["please do now show the banner", "do not show the banner"],
    ["please show the banner agian", "please do not show the banner again"],
    ["never delete the old fiels", "delete the old files never"],
    ["you can merge the brnach", "you can't merge the branch"],
    ["only admins see teh report", "admins only see the report"],
    ["dont send the mial", "do send the mail"],
    ["show 12 itmes per page", "show 13 items per page"],
    ["use version 4.2.1 of the parsre", "use version 4.2.0 of the parser"],
    ["set the margin to -5 pixles", "set the margin to 5 pixels"],
    ["ya no quiero el menu laterla", "ya quiero el menu lateral"],
    ["enable the darck theme", "disable the dark theme"],
    ["the internal linsk are broken", "the external links are broken"],
    ["increase the font szie", "decrease the font size"],
    ["fix it", "fix is"],
  ];
  for (const [text, quote] of cases) expect(standsIn(text, quote), quote).toBeNull();
});

const WORDS =
  `invoice window orange printer calendar system report customer folder button garden network
  picture monday ticket license profile search banner language factura ventana reporte cliente
  carpeta usuario pantalla mensaje archivo servidor`.split(/\s+/u);
const SENSE = "not never no only without nunca sin solo".split(" ");
/** The same numbers at each run. */
const random = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return seed / 2_147_483_648;
};
const slip = (word: string, next: () => number): string => {
  // Behind the first letter, as nearly all slips are.
  const at = 1 + Math.floor(next() * (word.length - 2));
  const kinds = [
    word.slice(0, at) + word[at + 1] + word[at] + word.slice(at + 2),
    word.slice(0, at) + word.slice(at + 1),
    word.slice(0, at) + word[at] + word.slice(at),
    `${word.slice(0, at)}x${word.slice(at + 1)}`,
  ];
  return kinds[Math.floor(next() * kinds.length)];
};
const sentence = (next: () => number): string[] =>
  WORDS.toSorted(() => next() - 0.5).slice(0, 4 + Math.floor(next() * 5));

test("Given any message with a slip in each word, Then its corrected copy is found and the slips are kept", () => {
  const next = random(7);
  for (let nth = 0; nth < 500; nth++) {
    const words = sentence(next);
    const typed = words.map((word) => slip(word, next)).join(" ");
    expect(standsIn(`ok so ${typed}, thanks`, words.join(" ")), typed).toBe(typed);
  }
});

test("Given any copy with a word changed, added, lost or moved, Then it is no proof, however the message is typed", () => {
  const next = random(11);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)];
  for (let nth = 0; nth < 500; nth++) {
    const words = sentence(next);
    const text = words.map((word) => (next() < 0.5 ? slip(word, next) : word)).join(" ");
    const at = 1 + Math.floor(next() * (words.length - 2));
    const other = pick(WORDS.filter((word) => !words.includes(word)));
    const wrong = {
      changed: words.with(at, other),
      added: words.toSpliced(at, 0, other),
      lost: words.toSpliced(at, 1),
      moved: words.with(at, words[at + 1]).with(at + 1, words[at]),
      sense: words.toSpliced(at, 0, pick(SENSE)),
      number: words.toSpliced(at, 0, "7"),
    };
    for (const [how, copy] of Object.entries(wrong))
      expect(standsIn(text, copy.join(" ")), `${how}: ${text} / ${copy.join(" ")}`).toBeNull();
    const sense = words.toSpliced(at, 0, pick(SENSE)).join(" ");
    expect(standsIn(sense, words.join(" ")), sense).toBeNull();
  }
});

test("Given a corrected quote over the place of a paste, Then it is no proof", () => {
  expect(standsIn("rename [pasted text] the fodler", "rename pasted text the folder")).toBeNull();
});

test("Given a line with a title, Then it stands beside the words only when it can", () => {
  const text = "the list of invoices is nice. then i want to clik it";
  const title = (said: string) =>
    linesOf(`Asked: "then i want to click it" | ${said}`, text, new Set())?.lines[0];
  expect(title("Click an invoice in the list")).toEqual({
    kind: "asked",
    id: undefined,
    words: "then i want to clik it",
    title: "Click an invoice in the list",
  });
  for (const wrong of [
    "",
    "Dark theme for the settings",
    "Click 3 invoices in the list",
    "Never click an invoice",
    "Then I want to click it",
    `Click an invoice in the list ${"of the client ".repeat(4)}`,
    "Click the list ghp_a1B2a1B2a1B2a1B2a1B2a1B2a1B2a1B2a1B2",
  ])
    expect(title(wrong), wrong).toEqual({
      kind: "asked",
      id: undefined,
      words: "then i want to clik it",
    });
  // An open request may be what "it" is.
  expect(titleFor("Colour of the banner", "make it red", "make it red")).toBeUndefined();
  expect(titleFor("Colour of the banner", "make it red", "make it red\nadd a banner")).toBe(
    "Colour of the banner",
  );
});
