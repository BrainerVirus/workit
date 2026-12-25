// What the small model quotes counts only when the person said it, and what is kept
// is the person's own typing (docs/specs/requests.md, rule 2). All messages are made up.
import { expect, spyOn, test } from "bun:test";
import { linesOf } from "@/packages/workit-core/src/hooks/requests";
import { saidIn, titleFor } from "@/packages/workit-core/src/hooks/requests-proof";

/** What of the message a quote is, and the sentence that is kept with it. */
const standsIn = (text: string, quote: string) => saidIn(text, quote)?.quoted ?? null;
const kept = (text: string, quote: string) => saidIn(text, quote)?.words ?? null;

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
  expect(title("List of invoices")).toEqual({
    kind: "asked",
    id: undefined,
    words: "then i want to clik it",
    part: "then i want to clik it",
    title: "List of invoices",
  });
  for (const wrong of [
    "",
    "Dark theme",
    "List of 3 invoices",
    "Never the list",
    "Then I want to clik it",
    "Click the list",
    `List of invoices ${"the list ".repeat(6)}`,
    "List ghp_a1B2a1B2a1B2a1B2a1B2a1B2a1B2a1B2a1B2",
  ])
    expect(title(wrong), wrong).toEqual({
      kind: "asked",
      id: undefined,
      words: "then i want to clik it",
      part: "then i want to clik it",
    });
  // An open request may be what "it" is.
  expect(titleFor("Banner", "make it red", "make it red")).toBeUndefined();
  expect(titleFor("Banner", "make it red", "make it red\nadd a banner")).toBe("Banner");
});

test("Given a title that says what to do, Then it never stands, so it cannot say the opposite", () => {
  const words = "add the menu and remove the footer";
  for (const wrong of ["Remove the menu", "Add the footer", "Menu removal", "Menu without footer"])
    expect(titleFor(wrong, words, words), wrong).toBeUndefined();
  expect(titleFor("Menu", words, words)).toBe("Menu");
  expect(titleFor("Eliminar el menú", "agrega el menu", "agrega el menu")).toBeUndefined();
});

test("Given a sentence that turns or limits a part of it in any way, Then the whole sentence is kept with the part", () => {
  const old = "delete the old table";
  const turned = [
    "do not %",
    "don't %",
    "don’t %",
    "don´t %",
    "don t %",
    "dont %",
    "dnt %",
    "donot %",
    "dotn %",
    "nto %",
    "never %",
    "nevr ever %",
    "no need to %",
    "stop, we do not %",
    "avoid having to %",
    "instead of using it %",
    "rather than %, rename it",
    "refuse to %",
    "nobody should %",
    "under no circumstances %",
    "it would be wrong to %",
    "only admins can %",
    "% unless it is in use",
    "%, but not today",
    "%, never for guests",
    "% if it is empty",
    "% except on mondays",
    "% once the copy is there",
    "hold off, do not touch or %",
    "nunca hagas %",
    "no quiero que %",
    "evita %",
    "deja de %",
    "en vez de %",
    "sin %",
    "si puedes %",
    "% menos los lunes",
    "% solo de noche",
    "ni se te ocurra %",
    "tampoco %",
  ].map((form) => form.replace("%", old));
  expect(turned.length).toBeGreaterThanOrEqual(33);
  for (const whole of turned)
    expect(saidIn(`all good. ${whole}. thanks`, old), whole).toEqual({
      quoted: old,
      words: whole,
    });
});

test("Given a quote, Then what is kept ends with its sentence and begins with it", () => {
  const cases: [string, string, string][] = [
    ["it is not nice. add a menu; thanks", "add a menu", "add a menu"],
    ["never mind\nadd a menu\nbye", "add a menu", "add a menu"],
    ["hm… why can't it stay open?? ok", "why can't it stay open?", "why can't it stay open??"],
    ["fine! rename a.b.c, please", "rename a.b.c", "rename a.b.c, please"],
    // Over two sentences: both.
    [
      "so, add a menu. and a footer too. bye",
      "add a menu. and a footer",
      "so, add a menu. and a footer too",
    ],
  ];
  for (const [text, quote, own] of cases) expect(kept(text, quote), text).toBe(own);
});

test("Given a list under a line that ends with a colon, Then that line is kept before each point", () => {
  const text = "hi. never do these:\n- push to main\n- delete the logs\n\nadd a menu";
  expect(kept(text, "delete the logs")).toBe("never do these: - delete the logs");
  expect(kept(text, "push to main")).toBe("never do these: - push to main");
  // Behind a blank line it says nothing of this one.
  expect(kept(text, "add a menu")).toBe("add a menu");
  const long = kept(`${"never ever ".repeat(20)}do these:\npush to main`, "push to main")!;
  expect(long).toMatch(/^never ever .*… push to main$/u);
  expect(long.length).toBeLessThanOrEqual(80 + 1 + 12);
});

test("Given a run without an end, Then a window of it is kept, on whole words, more of it before the part", () => {
  const long = (words: number) => Array.from({ length: words }, () => "thing").join(" ");
  const text = `${long(40)} never show the banner to ${long(40)}`;
  const own = kept(text, "show the banner")!;
  expect(own).toMatch(/^…(?:thing )+never show the banner to (?:thing ?)+…$/u);
  expect(own.length).toBeLessThanOrEqual(302);
  expect(own.indexOf("show")).toBeGreaterThan(own.length / 2);
  // What one side does not need, the other gets.
  expect(kept(`show the banner ${long(80)}`, "show the banner")!.length).toBeGreaterThan(280);
  // A longer quote stays as it is.
  const quote = `show ${long(70)} now`;
  expect(kept(`please ${quote} and ${long(20)}`, quote)).toBe(`…${quote}…`);
});

test("Given twelve lines over 3,000 letters without an end, Then each is kept with its own window", () => {
  const points = Array.from(
    { length: 12 },
    (_, nth) => `wish${"abcdefghijkl"[nth]} ${"some words ".repeat(21)}`,
  );
  const text = points.join("");
  expect(text.length).toBeGreaterThan(2800);
  const answer = points.map((point) => `Asked: "${point.slice(0, 16)}"`).join("\n");
  const { lines } = linesOf(answer, text, new Set())!;
  expect(lines).toHaveLength(12);
  for (const { words, part } of lines) {
    expect(words).toContain(part);
    expect(words.length).toBeLessThanOrEqual(302);
  }
});

test("Given two requests in one sentence, Then both stay, each with its own part of it", () => {
  const text = "never show the banner, hide the menu";
  const read = linesOf('Asked: "show the banner"\nAsked: "hide the menu"', text, new Set())!;
  expect(read.lines.map(({ words, part }) => [words, part])).toEqual([
    [text, "show the banner"],
    [text, "hide the menu"],
  ]);
});

test("Given a word too long to compare, Then only the same one counts", () => {
  const long = "x".repeat(2900);
  expect(standsIn(`show ${long}`, `show ${long}`)).toBe(`show ${long}`);
  expect(standsIn(`show ${long}`, `show ${long.slice(1)}y`)).toBeNull();
  const many = "menu page ".repeat(41);
  expect(standsIn(`${many}bottun`, `${many}button`)).toBeNull();
});

test("Given many small words, Then the search for slips ends 50 ms after the answer came, for all its lines", () => {
  const text = "a the ".repeat(500);
  const line = `Asked: "${"the a a ".repeat(26)}menu" | ${"menu ".repeat(11)}`;
  // One millisecond for each look at the clock.
  let now = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => (now += 1));
  try {
    linesOf(Array.from({ length: 12 }, () => line).join("\n"), text, new Set());
  } finally {
    clock.mockRestore();
  }
  expect(now).toBeGreaterThan(50);
  // Behind that each start and each line only looks once more.
  expect(now).toBeLessThan(50 + 1000 + 3 * 12);
});
