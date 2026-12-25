// Whether two asks are one question in other words. Made-up pairs in the
// shapes of real ones; in doubt they are two.
import { expect, test } from "bun:test";
import { cutApart, sameQuestion, twinsOf } from "@/packages/workit-core/src/hooks/needs-likeness";

const both = (one: string, other: string): boolean[] => [
  sameQuestion(one, other),
  sameQuestion(other, one),
];

test("Given a question worded anew, When only how it begins, an article, now, a plural or less explanation differs, Then it is one", () => {
  for (const [one, other] of [
    [
      "Deploy the gateway fix as soon as it passes review, without waiting for the release? The gateway is shared by nightly and prod, so this changes prod.",
      "Deploy the gateway now, ahead of the release? It's shared, so this changes prod.",
    ],
    [
      "Deploy the gateway now, ahead of the release? It's shared, so this changes prod.",
      "Deploy the gateway now, ahead of the release? This changes prod.",
    ],
    [
      "Deploy the gateway fix as soon as it passes review, without waiting for the release? The gateway is shared by nightly and prod, so this changes prod.",
      "Deploy the gateway now, ahead of the release? This changes prod.",
    ],
    ["Should I merge the installer fix now?", "Merge the installer fix?"],
    ["Can I delete the old build logs?", "Should I delete the old build log?"],
    ["¿Puedo borrar los registros viejos?", "¿Borrar los registros viejos ahora?"],
    [
      "Is there a support address for the readme? The old one is gone.",
      "Is there a support address for the readme?",
    ],
  ])
    expect(sameQuestion(one, other), other).toBe(true);
});

test("Given two questions with nearly the same words, When one word turns, narrows or widens it, Then they are two", () => {
  for (const [one, other] of [
    ["Send the report with the names?", "Send the report without the names?"],
    ["¿Envío el informe con los nombres?", "¿Envío el informe sin los nombres?"],
    ["Envio o relatório com os nomes?", "Envio o relatório sem os nomes?"],
    ["Restart the mail server before the backup?", "Restart the mail server after the backup?"],
    ["¿Reinicio el servidor antes de la copia?", "¿Reinicio el servidor después de la copia?"],
    ["Reinicio o servidor antes da cópia?", "Reinicio o servidor depois da cópia?"],
    ["Print the labels now?", "Print the labels later?"],
    ["Print the labels tonight?", "Print the labels tonight if the paper is there?"],
    ["Print the labels?", "Print the labels unless the paper is out?"],
    ["Print the labels?", "Print the labels when the paper is there?"],
    ["Translate all new pages?", "Translate only new pages?"],
    ["Translate the new pages?", "Translate only the new pages?"],
    ["Give the job more memory?", "Give the job less memory?"],
    ["Show the banner on the page?", "Never show the banner on the page?"],
    ["Show the banner on the page?", "Show the banner on the page and the mail?"],
    ["Show the banner on the page?", "Show the banner on the page? Also in the mail."],
    ["Show the banner on the page?", "Show the banner on the page? Then delete the old one."],
    ["Show the banner on the page?", "Show the banner on the page? It is only for admins."],
    ["Copy the data from the lab to the office?", "Copy the data from the office to the lab?"],
    ["Import the list from the lab?", "Import the list to the lab?"],
    ["Turn on the night mode in the lab?", "Turn off the night mode in the lab?"],
    ["Pay the invoice of March?", "Pay the invoice of April?"],
    ["Pay invoice 1200 of the printer?", "Pay invoice 1201 of the printer?"],
    ["Clean the folder src/* in the lab?", "Clean the folder src/ in the lab?"],
    ["Take plan A for the menu?", "Take plan B for the menu?"],
    ["Take plan A for the menu?", "Take a plan for the menu?"],
    ["Can the guest edit the page of the admin?", "Can the admin edit the page of the guest?"],
    ["Should I paint the wall of the lab?", "Should you paint the wall of the lab?"],
    [
      "Delete the old copy today? It is the one of the lab.",
      "Delete the old copy today? It is the one of the office.",
    ],
    ["The lab copy is old. Delete it now?", "The office copy is old. Delete it now?"],
    ["Delete the copy as soon as it is ready?", "Delete the copy as soon as the backup is ready?"],
    ["Buy the big printer for the lab?", "Rent the big printer for the lab?"],
    ["Send the signed contract to the lab?", "Send the signing contract to the lab?"],
    ["Print the closed accounts of the lab?", "Print the closing accounts of the lab?"],
    ["Merge the installer of the lab?", "Merge the installer fix of the lab?"],
    ["Show the plane on the page?", "Show the plan on the page?"],
  ])
    expect(both(one, other), `${one} | ${other}`).toEqual([false, false]);
});

test("Given a question that comes back with an explanation it did not have, Then it is another one: it may say where or what", () => {
  for (const more of [
    "It is the production server.",
    "It is the one in Lima.",
    "The server has 3 disks.",
    "This is the server of the lab.",
  ])
    expect(sameQuestion("Restart the mail server?", `Restart the mail server? ${more}`), more).toBe(
      false,
    );
});

const item = (text: string, at: number, more = {}) => ({
  text,
  session: "s1" as string | null,
  via: "list" as const,
  at: `2026-01-01T00:00:0${at}.000Z`,
  ...more,
});
const rowsOf = (...items: { text: string }[]) =>
  twinsOf(items as ReturnType<typeof item>[]).map((row) => row.map(({ text }) => text));

test("Given open items under one title or told again, When they are put in rows, Then those stand together, the newest first, and nothing is left out", () => {
  for (const [older, newer] of [
    [
      "Boat name. Tell me the family name, since the plan says demo.",
      "Boat name. You're not sure yet.",
    ],
    ["Color: always, never, or windy-only?", "Colored sails: always, never, or windy-only?"],
    ["Hora de salida: ¿cuándo se zarpa?", "Hora de salida: ¿cuándo se zarpa del puerto?"],
    [
      "Which name do you want for the boat in the harbor of the town?",
      "What name do you want for the boat in the harbor of the town?",
    ],
    [
      "Harbor — which one do we use for the first long trip of the year?",
      "Harbor? It has to be deep enough.",
    ],
    [
      "Give the boat name, or send a few candidates for me to check.",
      "Choose the boat name, or send a few candidates for me to check.",
    ],
    ["Colored sails.", "Pick the colored-sails behavior."],
    // One has no number or name to differ in; a "not" that only explains turns nothing.
    ["Boat name.", "Boat name. The plan calls it `demo` since 2 days. It is not printed yet."],
    // Not one question: both can be read.
    ["License: for the CLI?", "License: for the server?"],
  ])
    expect(rowsOf(item(older, 1), item(newer, 2)), older).toEqual([[newer, older]]);
  // Asked again later, the older item has the newest words.
  expect(
    rowsOf(
      item("Boat name: which one?", 1, { saidAt: "2026-01-01T00:00:09.000Z" }),
      item("Boat name. Not sure yet.", 2),
    ),
  ).toEqual([["Boat name: which one?", "Boat name. Not sure yet."]]);
});

test("Given open items about different things, a guess, or two sessions, When they are put in rows, Then each has its own", () => {
  for (const [one, two] of [
    ["Boat name: which one?", "Sail color: which one?"],
    // One title, and still two by what they say.
    ["Cleanup: rows older than 30 days?", "Cleanup: rows older than 90 days?"],
    ["Cleanup: rows older than three days?", "Cleanup: rows older than five days?"],
    ["Timeout: 30 seconds?", "Timeout: 30 minutes?"],
    ["Limit: 5 MB?", "Limit: 5 GB?"],
    ["Release: version 2.0.0?", "Release: v2.1.0?"],
    ["Rename: should `mast` go?", "Rename: should `keel` go?"],
    ["Horn: sound above the deck?", "Horn: sound below the deck?"],
    ["Backup: before the trip?", "Backup: after the trip?"],
    ["Build: with tests?", "Build: without tests?"],
    ["Old map: keep it?", "Old map: delete it?"],
    ["Logs: should I delete them?", "Logs: should I not delete them?"],
    ["Registros: ¿los borro?", "Registros: ¿no los borro?"],
    ["Mapa: ¿lo mantengo?", "Mapa: ¿lo elimino?"],
    ["Menu: acima da tabela?", "Menu: abaixo da tabela?"],
    ["Release 2.4?", "Release 2.5?"],
    ["Should the horn sound above 90 meters?", "Should the horn sound below 90 meters?"],
    ["Should I keep the branch?", "Should I delete the branch?"],
    ["Choose the boat name for the trip.", "Choose the sail color for the trip."],
    ["Give the crew the boat name.", "Tell the harbor the boat name."],
    ["Is the product ready for the first sale of the year in the harbor?", "Boat name: which one?"],
  ])
    expect(rowsOf(item(one, 1), item(two, 2)), one).toEqual([[one], [two]]);
  const name = "Boat name: which one?";
  expect(rowsOf(item(name, 1), item(name, 2, { via: "text" }))).toHaveLength(2);
  expect(rowsOf(item(name, 1), item(name, 2, { session: "s2" }))).toHaveLength(2);
});

test("Given items of which the third has no number, When the first two differ in theirs, Then it does not bring them into one row", () => {
  const [a, b, c] = ["Cleanup: after 30 days?", "Cleanup: which rows?", "Cleanup: after 90 days?"];
  for (const items of [
    [a, b, c],
    [b, a, c],
    [a, c, b],
  ])
    expect(
      rowsOf(...items.map((text, at) => item(text, at))).filter(
        (row) => row.includes(a) && row.includes(c),
      ),
    ).toEqual([]);
});

test("Given long texts that differ only near the end, When they are cut, Then the part that differs can be read at every length", () => {
  const job = (rest: string) =>
    `Cleanup: should the nightly job that runs against the shared store of the harbor remove every single row that is older than the time that we agreed, which is ${rest}`;
  for (const max of [160, 90, 53, 40]) {
    const cut = cutApart([job("30 days?"), job("90 days?"), "Which font?"], max);
    expect(cut[0], `${max}`).toMatch(/^Cleanup.*… .*30 days\?$/u);
    expect(cut[1], `${max}`).toMatch(/^Cleanup.*… .*90 days\?$/u);
    expect(cut[2]).toBe("Which font?");
    for (const text of cut) expect(Array.from(text).length).toBeLessThanOrEqual(max);
    // Three, each with another place in which it differs.
    const three = cutApart([job("30 days?"), job("90 days?"), job("30 weeks, or more?")], max);
    expect(new Set(three).size, three.join("\n")).toBe(3);
    expect(three[2]).toContain("weeks");
  }
  // What differs in the start already, or fits, is cut as ever.
  expect(cutApart([`A ${"b ".repeat(40)}`, `C ${"b ".repeat(40)}`], 20)[0]).toMatch(/^A b b.*…$/u);
  expect(cutApart(["Same", "Same"], 40)).toEqual(["Same", "Same"]);
});

test("Given two items under one title, When their recommendations differ, Then each has its own row, also beside one that has none; the same one or none in one of them leaves one row", () => {
  const [cli, server] = ["License: which one for the CLI?", "License: which one for the server?"];
  const rows = (one?: string, two?: string) =>
    rowsOf(item(cli, 1, { recommend: one }), item(server, 2, { recommend: two }));
  expect(rows("Apache", "MIT")).toEqual([[cli], [server]]);
  for (const [one, two] of [["MIT", "MIT"], ["MIT", "mit."], ["MIT"], [undefined, "MIT"], []])
    expect(rows(one, two), `${one} / ${two}`).toEqual([[server, cli]]);
  // The choice counts, not its reasons.
  for (const [one, two] of [
    ["MIT", "MIT, it is the simplest"],
    ["MIT because it is short", "`MIT` (most use it)"],
    ["the family name, in small letters", "the family name. Check it first."],
    ["1.5", "1.5 — enough for all"],
  ])
    expect(rows(one, two), `${one} / ${two}`).toHaveLength(1);
  for (const [one, two] of [
    ["MIT", "MIT or Apache"],
    ["MIT", "MIT, or Apache"],
    ["yes", "yes, but only the server"],
    ["yes", "no"],
    ["version 1.5", "version 1.6"],
  ])
    expect(rows(one, two), `${one} / ${two}`).toHaveLength(2);
  // The one without does not bring the two together.
  const three = rowsOf(
    item("License: which one?", 1),
    item(cli, 2, { recommend: "Apache" }),
    item(server, 3, { recommend: "MIT" }),
  );
  expect(three).toEqual([[cli, "License: which one?"], [server]]);
});

test("Given one question told again with another recommendation, Then it is one row with the newest first, and an item that only has the title and advises something else stays out of it", () => {
  const [old, now] = ["Boat name: what name do you want?", "Boat name: what should it be called?"];
  const first = item(old, 1, { recommend: "Heron" });
  const second = item(now, 2, { recommend: "Kestrel" });
  expect(rowsOf(first, second)).toEqual([[now, old]]);
  const other = item("Boat name: for the second boat?", 3, { recommend: "Heron" });
  expect(rowsOf(first, second, other)).toEqual([[now, old], [other.text]]);
  expect(rowsOf(item("Retries: 3?", 1), item("Retries: 5?", 2))).toHaveLength(2);
});

test("Given one letter or a labelled choice as advice, When it differs, Then the items of a like title share no row", () => {
  const [cli, server] = ["License: which one for the CLI?", "License: which one for the server?"];
  const rows = (one: string, two: string) =>
    rowsOf(item(cli, 1, { recommend: one }), item(server, 2, { recommend: two }));
  for (const [one, two] of [
    ["A", "B"],
    ["B", "A"],
    ["option A", "option B"],
    ["option: keep", "option: delete"],
    ["Option: keep, it is short", "Option: delete, it is short"],
  ])
    expect(rows(one, two), `${one} / ${two}`).toEqual([[cli], [server]]);
  for (const [one, two] of [
    ["A", "a."],
    ["option: keep", "Option: keep, it is short"],
    ["MIT", "MIT: the simplest"],
  ])
    expect(rows(one, two), `${one} / ${two}`).toHaveLength(1);
});

test("Given eight questions under one title, Then no row has more than six, and each question is in one", () => {
  const asks = Array.from(
    { length: 8 },
    (_, at) => `Berth: which one for boat ${"abcdefgh"[at]}x?`,
  );
  const rows = rowsOf(...asks.map((text, at) => item(text, at + 1)));
  expect(rows.map((row) => row.length)).toEqual([6, 2]);
  expect(rows.flat().toSorted()).toEqual(asks);
});

test("Given a question or a step told again with more or less around it, Then it is one row, also when it was only read from the text; one other word, number or a guess beside a listed item makes two", () => {
  const guess = { via: "text" } as const;
  const [long, short] = [
    "Is the old harbor key in the drawer still used by any crew?",
    "Is that old harbor key [REDACTED] used by any crew?",
  ];
  expect(rowsOf(item(short, 1), item(long, 2))).toEqual([[long, short]]);
  expect(
    rowsOf(
      item("Which mast and rope, for example M7 with R2? You can wait for M9.", 1),
      item("Which mast and rope, for example M7 with R2?", 2),
    ),
  ).toHaveLength(1);
  const steps = [
    "While you wait, tell me about the gate: should the bell open the gate?",
    "I'm waiting for your answer about the bell: should the bell open the gate at night?",
  ];
  expect(rowsOf(...steps.map((text, at) => item(text, at + 1, guess)))).toHaveLength(1);
  for (const [one, two] of [
    [
      "Do you approve the text of the letter for the crew?",
      "Do you approve the text of the letter for the port?",
    ],
    ["Should I paint the 2 old boats?", "Should I paint the 3 old boats?"],
    ["Which mast?", "Which rope?"],
  ])
    for (const extra of [{}, guess])
      expect(rowsOf(item(one, 1, extra), item(two, 2, extra)), one).toHaveLength(2);
  expect(rowsOf(item(long, 1), item(long, 2, guess))).toHaveLength(2);
});
