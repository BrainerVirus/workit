// Whether two asks are one question in other words. Made-up pairs in the
// shapes of real ones; in doubt they are two.
import { expect, test } from "bun:test";
import { sameQuestion } from "@/packages/workit-core/src/hooks/needs-likeness";

const both = (one: string, other: string): boolean[] => [
  sameQuestion(one, other),
  sameQuestion(other, one),
];

test("Given a question worded anew, When only how it begins, an article, now, a form of a word or its explanation differs, Then it is one", () => {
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
      "Is there a support address for the readme?",
      "Is there a support address for the readme? The old one is gone.",
    ],
  ])
    expect(both(one, other), other).toEqual([true, true]);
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
  ])
    expect(both(one, other), `${one} | ${other}`).toEqual([false, false]);
});
