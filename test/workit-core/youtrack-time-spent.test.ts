// Time spent written into a comment (#1334): what the author worked reads as
// time to log; a timeout, a build time or a date is content. Every comment is
// made up.
import { describe, expect, test } from "bun:test";
import { timeSpentIn } from "@/packages/workit-core/src/core/youtrack-time-spent";

const SPENT: [comment: string, found: string][] = [
  ["Fixed the login redirect.\n\n**Total time:** 2h 15m", "2h 15m"],
  ["Parser rewritten.\n\n- Time spent: 2.5 hours\n- Tests: green", "2.5 hours"],
  ["I worked about 135 min on the export screen.", "135 min"],
  ["## Time spent\n\n3h\n\n## Next\n\nReview the queue.", "3h"],
  ["Se corrigió el filtro.\n\nTiempo total: 1 hora y 30 minutos", "1 hora y 30 minutos"],
  ["Ajustes en el reporte.\n\nHoras trabajadas: 4,5", "4,5"],
  ["Hoy trabajé 3 horas en la migración.", "3 horas"],
  ["Correção do menu lateral.\n\nTempo gasto: 1h30", "1h30"],
  ["Trabalhei 2 horas na tela de cadastro.", "2 horas"],
  ["| Tarefa | Valor |\n|---|---|\n| Tempo total | 45 min |", "45 min"],
];

const CONTENT = [
  "The request times out after 30 min, so the retry waits 2 hours.",
  "The build time went from 14 min to 6 min. It worked for 3 hours without a failure.",
  "The worker spent 40 min waiting for the lock before this fix.",
  "Maven prints this:\n\n```\nTotal time: 12 min\n```\n\nIt used to be 20.",
  "> Total time: 2h 15m\n\nThat line is gone from the template now.",
  "La sesión expira a los 30 minutos y el respaldo tarda 2 horas.",
  "El despliegue queda para el 12 de marzo a las 15 h; dura unos 20 min.",
  "El tiempo total de la compilación bajó a 8 min.",
  "O token expira em 24 horas e a fila é lida a cada 5 minutos.",
  "O tempo total do pipeline caiu para 12 min; o job roda por 2 horas.",
];

describe("Given a comment that says how long its author worked", () => {
  test.each(SPENT)("When %j is read, Then the time spent is found", (comment, found) => {
    expect(timeSpentIn(comment)).toContain(found);
  });
});

describe("Given a comment whose durations are content", () => {
  test.each(CONTENT)("When %j is read, Then nothing is found", (comment) => {
    expect(timeSpentIn(comment)).toBeNull();
  });
});

test.each([
  "~~~text\nTime spent: 2h\n~~~",
  "Run `echo 'Time spent: 2h'` to see it.",
  "Output:\n\n    Time spent: 2h\n",
  "- step\n  > Hours worked: 5",
  'The old footer read "Time spent: 2h" on every page.',
  "```\nTime spent: 2h",
  "> Time spent: 2h\nstill the quoted paragraph, time spent: 3h",
])("Given time spent only inside code or a quote (%j), Then nothing is found", (comment) => {
  expect(timeSpentIn(comment)).toBeNull();
});

test.each([
  "Done.\n\n2.5 hours worked",
  "It took me two hours to find the cause.",
  "Spent 1 hour and 20 minutes on the review.",
  "Time spent on the parser fix: 2h",
  "⏱️ Total time: 2h 15m",
  "Tiempo de trabajo: 3 horas",
  "Time spent on the slow query and its tests: 2h",
  "Trabajé 3 horas en la consulta del reporte.",
  "Me llevó 3 horas encontrar la causa.",
  "Dediqué unas 2 horas a la revisión.",
  "Tiempo dedicado: 90 minutos",
  "Foram 3 horas trabalhadas na integração.",
  "```\nbun test\n```\n\nTime: 2h 15m",
])("Given another way to say it (%j), Then it is found", (comment) => {
  expect(timeSpentIn(comment)).not.toBeNull();
});

test.each([
  "Time spent in GC: 30 min",
  "Time spent on garbage collection: 30 min",
  "Total time: 12 min for the full test suite",
  "Estimated total time: 3h",
  "About 2h of work left.",
  "A limit of 2 hours worked fine.",
  "Time: 12 min",
  "Faltan 2 horas de trabajo.",
  "It took me 5 minutes to reproduce the crash.",
  "Me llevó 10 minutos reproducir el error.",
  "Total hours: 38.5 in the export",
])("Given a near miss (%j), Then nothing is found", (comment) => {
  expect(timeSpentIn(comment)).toBeNull();
});

// A quadratic scan takes tens of seconds here and runs into the test timeout.
test.each(["“", "«", "`", '"'])(
  "Given 100,000 unmatched %s, Then the time spent after them is still found",
  (mark) => {
    expect(timeSpentIn(`x ${mark.repeat(100_000)}\nTime spent: 2h`)).toBe("Time spent: 2h");
  },
  5_000,
);
