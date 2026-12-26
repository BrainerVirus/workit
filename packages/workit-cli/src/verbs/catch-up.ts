// `workit catch-up` (docs/specs/catch-up.md): what the person has to know when
// they are back, or with `--agent` the recap for an agent, both from one state.
// Inside a host it is about the session, in a terminal about the repository.
// `--done <id>` closes the question with that id, or drops what a compaction
// noted; `--noted` lists all of that. A position is no id: another
// answer may have moved it, so a refused one names the ids. What was probably
// answered and guesses that expired are counted, and listed with `--expired`, which also
// has what an agent's `Settled:` line closed; `--reopen <id>` opens one again. `--user-does <id>`:
// the person does it themselves, so it no longer waits; `--due` brings it back once. `--set auto|off`:
// whether it shows by itself when the person is back (hooks/catch-up-show.ts).
import { parseArgs } from "node:util";
import { readCatchUp, type CatchUp } from "@workit-dev/core/src/catch-up";
import { recapLines } from "@workit-dev/core/src/catch-up-agent";
import { readCheckout } from "@workit-dev/core/src/catch-up-checkout";
import { dropNote, readNotes } from "@workit-dev/core/src/catch-up-notes";
import { dueDay, personLines } from "@workit-dev/core/src/catch-up-person";
import { runningNow } from "@workit-dev/core/src/catch-up-running";
import { configuredLocale, wordsFor } from "@workit-dev/core/src/catch-up-words";
import { isCatchUpMode, writeCatchUpMode } from "@workit-dev/core/src/core/config";
import { parseDuration } from "@workit-dev/core/src/duration";
import { twinsOf } from "@workit-dev/core/src/hooks/needs-likeness";
import { forgetNote, leaveToPerson } from "@workit-dev/core/src/hooks/needs-you";
import type { HookInput } from "@workit-dev/core/src/hooks/protocol";
import { actorFromEnv, type LedgerActor } from "@workit-dev/core/src/ledger";
import {
  quoted,
  readable,
  readAsks,
  reopenAsk,
  settleAsk,
  shortId,
  type OpenAsk,
} from "@workit-dev/core/src/needs-you";
import { emit, fail, ok, type Io } from "../output";
import { createStyle } from "../style";
import { byPerson } from "./grant";

const USAGE =
  "workit catch-up [--session <id> | --repo] [--agent] [--since <time>] [--expired] [--noted] [--done <id>] [--user-does <id> [--due <day>]] [--reopen <id>] [--set auto|off] [--json]";

const withId = (ask: OpenAsk) => ({ id: shortId(ask), ...ask });
const lineOf = (ask: OpenAsk): string =>
  `  ${shortId(ask)}  ${ask.via === "text" ? "? " : ""}${readable(ask.text)}${ask.recommend ? `  (recommended: ${readable(ask.recommend)})` : ""}`;

const beforeOf = ({ before = [] }: OpenAsk): string[] =>
  before.map((words) => `          before: ${readable(words)}`);

/** Every note a compaction made, a `?` before one that only the person may confirm. */
const notedList = ({ noted, orders }: CatchUp): string[] => [
  ...(noted.length
    ? [
        'Noted at a compaction, not confirmed. Not true or done: --done <id>. True: workit ledger decision "[user] …", with its id.',
        ...noted.map(
          (note) =>
            `  ${shortId(note)}  ${note.forPerson ? "? " : ""}${note.kind}: "${quoted(note.text)}"${note.why ? `  (why: "${quoted(note.why)}")` : ""}  ${note.at.slice(0, 10)}${note.ofHelpers ? "  (from a helper's session, not told as your rule)" : ""}`,
        ),
      ]
    : ["Noted at a compaction: nothing"]),
  ...(orders.length
    ? [
        "Orders to helpers at work, not rules of the user: workit ledger standing list",
        ...orders.map(({ text }) => `  "${quoted(text)}"`),
      ]
    : []),
];

/** What goes with `ask`: the row that the person reads, when it is their own act; an agent closes what it names. */
const rowOf = (io: Io, actor: LedgerActor, open: OpenAsk[], ask: OpenAsk): OpenAsk[] => {
  const row = byPerson(io, actor) ? twinsOf(open).find((each) => each.includes(ask)) : undefined;
  return [ask, ...(row ?? []).filter((each) => each !== ask)];
};

const iso = (at: number): string => new Date(at).toISOString();

const closeAsk = (io: Io, actor: LedgerActor, session: string | null, done: string): number => {
  const read = readAsks(io.cwd, session);
  if (!read.ok) return emit(io, fail(read.code, read.error));
  const { open, expired, settled, theirs } = read.value;
  // Six characters as shown; more of them when two items share those.
  const named =
    done.length < 6
      ? []
      : [...open, ...expired, ...settled, ...theirs].filter((ask) => ask.item.startsWith(done));
  const kept = readNotes(io.cwd, session);
  if (!kept.ok) return emit(io, fail(kept.code, kept.error));
  const notes = done.length < 6 ? [] : kept.value.filter(({ item }) => item.startsWith(done));
  if (!named.length && notes.length === 1) {
    const [note] = notes;
    const row = dropNote(io.cwd, actor, note);
    if (!row.ok) return emit(io, fail(row.code, row.error));
    return emit(io, ok({ dropped: note }), () => `dropped: ${note.kind}: ${note.text}`);
  }
  if (named.length !== 1)
    return emit(
      io,
      fail("not_found", `--done takes the id of one open item, not "${done}"`, {
        unblock: open.length
          ? `workit catch-up --done <id>: ${open.map((ask) => `${named.length ? ask.item : shortId(ask)} (${ask.text})`).join(", ")}`
          : "nothing waits for you",
      }),
    );
  const [ask] = named;
  const closing = rowOf(io, actor, open, ask);
  for (const each of closing) {
    const written = settleAsk(io.cwd, actor, each);
    if (!written.ok) return emit(io, fail(written.code, written.error));
  }
  return emit(
    io,
    ok({ closed: ask, ...(closing.length > 1 ? { row: closing.map(withId) } : {}) }),
    () =>
      closing.length > 1
        ? [
            ...closing.map((each) => `closed: [${shortId(each)}] ${readable(each.text)}`),
            "Does one still wait? Open it again:",
            ...closing.map((each) => `  workit catch-up --reopen ${shortId(each)}`),
          ]
        : [`closed: ${readable(ask.text)}`],
  );
};

/** The person does it themselves: out of Needs you, until `due` is near. */
const leave = (
  io: Io,
  actor: LedgerActor,
  session: string | null,
  id: string,
  due: number | null,
): number => {
  const read = readAsks(io.cwd, session);
  if (!read.ok) return emit(io, fail(read.code, read.error));
  const { open, expired, settled, theirs } = read.value;
  const named =
    id.length < 6
      ? []
      : [...open, ...expired, ...settled, ...theirs].filter(({ item }) => item.startsWith(id));
  if (named.length !== 1)
    return emit(
      io,
      fail("not_found", `--user-does takes the id of one item, not "${id}"`, {
        unblock: open.length
          ? `workit catch-up --user-does <id>: ${open.map((ask) => `${shortId(ask)} (${ask.text})`).join(", ")}`
          : "workit catch-up --expired",
      }),
    );
  const [ask] = named;
  const leaving = rowOf(io, actor, open, ask);
  for (const each of leaving) {
    const written = leaveToPerson(io.cwd, actor, each, due);
    if (!written.ok) return emit(io, fail(written.code, written.error));
  }
  const back = due === null ? "no reminder" : `it comes back once, before ${dueDay(iso(due))} ends`;
  return emit(
    io,
    ok({
      userDoes: ask,
      due: due === null ? null : iso(due),
      ...(leaving.length > 1 ? { row: leaving.map(withId) } : {}),
    }),
    () => [
      ...leaving.map((each) => `the user does it: [${shortId(each)}] ${readable(each.text)}`),
      `${back}; listed in workit catch-up --expired, --reopen <id> if it waits again, --done <id> when it is done`,
    ],
  );
};

/** What an agent closed, or what was hidden, waits again. */
const openAgain = (io: Io, actor: LedgerActor, session: string | null, id: string): number => {
  const read = readAsks(io.cwd, session);
  if (!read.ok) return emit(io, fail(read.code, read.error));
  const { expired, settled, done, theirs } = read.value;
  const named =
    id.length < 6
      ? []
      : [...expired, ...settled, ...done, ...theirs].filter(({ item }) => item.startsWith(id));
  if (named.length !== 1)
    return emit(
      io,
      fail(
        "not_found",
        `--reopen takes the id of one item of --expired or one closed with --done, not "${id}"`,
        {
          unblock: "workit catch-up --expired",
        },
      ),
    );
  const row = reopenAsk(io.cwd, actor, named[0]);
  if (!row.ok) return emit(io, fail(row.code, row.error));
  const [{ host, session: asked }] = named;
  // The agent took it for closed: at the next message it hears of all that is open.
  if (asked)
    forgetNote({
      host: host as HookInput["host"],
      cwd: io.cwd,
      session: { id: asked, agentId: null, agentType: null, parentId: null },
      permissionMode: null,
      transcriptPath: null,
      event: { kind: "context.turn" },
    });
  return emit(io, ok({ reopened: named[0] }), () => `open again: ${readable(named[0].text)}`);
};

/** Whether it shows by itself when the person is back. */
const setMode = (io: Io, mode: string): number => {
  if (!isCatchUpMode(mode))
    return emit(io, fail("invalid_input", `--set takes auto or off, not "${mode}"`));
  try {
    writeCatchUpMode(mode);
  } catch (error) {
    return emit(io, fail("unavailable", (error as Error).message));
  }
  return emit(io, ok({ catchUp: mode }), () =>
    mode === "off"
      ? "catch-up: shows only when you run it"
      : "catch-up: shows by itself when you are back after 30 minutes with 20 of work, a result or a question",
  );
};

/** `8h` ago, or a date and time as ISO 8601 (a date alone starts at local midnight); null for anything else. */
const sinceOf = (value: string, now: number): number | null => {
  const at = /^\d{4}-\d{2}-\d{2}/u.test(value)
    ? Date.parse(value.length === 10 ? `${value}T00:00` : value)
    : now - (/[a-z]/iu.test(value) ? (parseDuration(value) ?? Number.NaN) : Number.NaN);
  return Number.isNaN(at) || at > now ? null : at;
};

const WEEKDAYS = "sunday monday tuesday wednesday thursday friday saturday".split(" ");

/**
 * When `--due` is, in epoch ms: a day (`2026-01-31`, `3d`, `friday`: the next one
 * after today) lasts until its local midnight; else a date and time as ISO 8601, or
 * `12h`. Null for anything else, for a date that no calendar has, and for the past.
 */
const dueOf = (value: string, now: number): number | null => {
  const word = value.toLowerCase();
  const [, year, month, date, time] =
    /^(\d{4})-(\d{2})-(\d{2})(t\d{2}:\d{2}.*)?$/u.exec(word) ?? [];
  const days = /^(\d{1,4})d(?:ays?)?$/u.exec(word)?.[1];
  const weekday = WEEKDAYS.findIndex((each) => word === each || word === each.slice(0, 3));
  /** The midnight that ends the day `later` days after `from`. */
  const endOf = (from: number, later: number): number => {
    const day = new Date(from);
    return new Date(day.getFullYear(), day.getMonth(), day.getDate() + later + 1).getTime();
  };
  let at = Number.NaN;
  if (year) {
    const day = new Date(Number(year), Number(month) - 1, Number(date));
    if (day.getMonth() + 1 === Number(month) && day.getDate() === Number(date))
      at = time ? Date.parse(value) : endOf(day.getTime(), 0);
  } else if (days) at = endOf(now, Number(days));
  else if (weekday >= 0) at = endOf(now, ((weekday - new Date(now).getDay() + 6) % 7) + 1);
  else if (/[a-z]/u.test(word)) at = now + (parseDuration(value) ?? Number.NaN);
  return at > now ? at : null;
};

export async function run(argv: string[], io: Io): Promise<number> {
  const invalid = (error: string) => emit(io, fail("invalid_input", error, { unblock: USAGE }));
  const actor = actorFromEnv(io.env);
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        session: { type: "string" },
        repo: { type: "boolean" },
        agent: { type: "boolean" },
        since: { type: "string" },
        done: { type: "string" },
        reopen: { type: "string" },
        "user-does": { type: "string" },
        due: { type: "string" },
        expired: { type: "boolean" },
        noted: { type: "boolean" },
        set: { type: "string" },
        json: { type: "boolean" },
      },
      allowPositionals: false,
    }));
  } catch (error) {
    return invalid((error as Error).message);
  }
  if (values.repo && values.session !== undefined) return invalid("--repo or --session, not both");
  if (values.set !== undefined) return setMode(io, values.set);
  const session = values.repo ? null : values.session?.trim() || actor.session;
  if (values.done !== undefined) return closeAsk(io, actor, session, values.done);
  if (values.reopen !== undefined) return openAgain(io, actor, session, values.reopen);
  const now = Date.now();
  const mine = values["user-does"];
  if (values.due !== undefined && mine === undefined)
    return invalid("--due goes with --user-does <id>");
  if (mine !== undefined) {
    const due = values.due === undefined ? null : dueOf(values.due.trim(), now);
    if (values.due !== undefined && due === null)
      return invalid(
        `--due takes a coming day such as 2026-01-31, 3d or friday, not "${values.due}"`,
      );
    return leave(io, actor, session, mine, due);
  }
  const since = values.since === undefined ? null : sinceOf(values.since.trim(), now);
  if (values.since !== undefined && since === null)
    return invalid(`--since takes a past time such as 8h or 2026-01-31, not "${values.since}"`);

  const read = readCatchUp(io.cwd, { session, env: io.env, running: runningNow, since, now });
  if (!read.ok) return emit(io, fail(read.code, read.error));
  const state = read.value;
  // Every one there is, also those from before the part of the ledger the view reads.
  let hidden: OpenAsk[] | null = null;
  /** What an agent says was settled: it may be wrong, and only here it can be seen. */
  let settled: OpenAsk[] = [];
  let theirs: OpenAsk[] = [];
  /** What a click of the person in a panel closed. */
  let clicked: OpenAsk[] = [];
  if (values.expired) {
    const asks = readAsks(io.cwd, session);
    if (!asks.ok) return emit(io, fail(asks.code, asks.error));
    settled = asks.value.settled;
    theirs = asks.value.theirs;
    clicked = asks.value.done.filter((ask) => ask.clicked);
    const shown = new Set(state.needsYou.map(({ item }) => item));
    hidden = [...asks.value.open.filter(({ item }) => !shown.has(item)), ...asks.value.expired];
  }
  const { expired, settled: closedByAgent, theirs: own, needsYou, ...rest } = state;
  const data = {
    ...rest,
    needsYou: needsYou.map(withId),
    /** The ids of each row that the person reads. */
    needsYouRows: twinsOf(needsYou).map((row) => row.map(shortId)),
    expired: hidden?.length ?? expired.length,
    settled: closedByAgent.length,
    userDoes: own.map(withId),
    ...(hidden
      ? {
          expiredGuesses: hidden.map(withId),
          settledAsks: settled.map(withId),
          clickedDone: clicked.map(withId),
        }
      : {}),
  };
  return emit(io, ok(data), () => {
    if (values.noted) return notedList(state);
    const closed = settled.length
      ? [
          "Settled, says the agent, a quote or a decision: --reopen <id> if one still waits, --done <id> if it does not",
          ...settled.map((ask) => `${lineOf(ask)}  (settled: ${readable(ask.settled ?? "")})`),
        ]
      : [];
    if (clicked.length)
      closed.push(
        "Closed with a click in the panel: --reopen <id> if one still waits",
        ...clicked.map(lineOf),
      );
    if (theirs.length)
      closed.push(
        "The user does these: --done <id> when it is done, --reopen <id> if it waits for them again",
        ...theirs.map((ask) => `${lineOf(ask)}${ask.due ? `  (due ${dueDay(ask.due)})` : ""}`),
      );
    const listed = hidden?.length
      ? [
          "Hidden: a line in the agent's next list or --reopen <id> opens one again, --done <id> closes it",
          ...hidden.flatMap((ask) => [
            `${lineOf(ask)}  (${ask.answered ? "probably answered" : "expired guess"})`,
            ...beforeOf(ask),
          ]),
        ]
      : [];
    const reworded = hidden ? needsYou.filter(({ before }) => before) : [];
    if (reworded.length)
      listed.push(
        "Open, in new words:",
        ...reworded.flatMap((ask) => [lineOf(ask), ...beforeOf(ask)]),
      );
    if (values.agent)
      return [...recapLines(state, "full", readCheckout(io.cwd)), ...listed, ...closed];
    const stdout = io.terminals?.stdout;
    const style = createStyle({ stream: stdout, env: io.env, json: io.json });
    const lines = personLines(
      hidden ? { ...state, expired: [], settled: [] } : state,
      wordsFor(configuredLocale()),
      stdout?.isTTY ? stdout.columns : undefined,
    );
    return [
      ...lines.map(({ label, text }) => (label ? style.bold(label) : "") + text),
      ...listed,
      ...closed,
    ];
  });
}
