// What the agents do while the person is away (catch-up-away.ts has the state,
// docs/specs/catch-up.md the rules): one line in each session, the question
// tool refused with the way on, one continuation of a stop per parked item,
// and the line that they are back. It allows nothing and decides nothing about
// a command or a write. Every failure reads as "not away": hooks fail open.
import fs from "node:fs";
import path from "node:path";
import { awayGoesDir, readAway, type Away } from "../catch-up-away";
import { redactProse } from "../forge/redact";
import { currentBranch } from "../git/rev";
import { lastStep, pieceRows, stepCount } from "../ledger-queries";
import { passes, str, type StoredRow } from "../ledger";
import { clockOf, configuredLocale, wordsFor } from "../catch-up-words";
import { quoted, shortId, waitingInSession, type OpenAsk } from "../needs-you";
import { resolveStore } from "../store/paths";
import { isRecord } from "./hosts/fields";
import { cut, keepQuestions } from "./needs-you";
import { personSession, typedByPerson } from "./person-seen";
import type { HookDecision, HookInput } from "./protocol";
import { guardedBranch } from "./raw-git";
import { sessionMarkerFile } from "./session-marker";
import { ownWords } from "./skill-nudge";
import { readPlans } from "./standing";

const minute = (at: string): string => `${at.slice(0, 16).replace("T", " ")} UTC`;

const HOW_BACK = "When they say they are back, run `workit away --end` first.";

/** What a session is told once; only its times change. */
export const awayLine = ({ since, until }: Away, helper = false): string =>
  [
    `Workit: the user is away since ${minute(since)}${until ? `, back about ${minute(until)}` : ""}. Nobody answers a question now, and this allows nothing: what needs their yes still does.`,
    ...(helper
      ? [
          "Give your lead a question, or a step only the user can do, in your report with your recommendation, and go on with the rest of your brief.",
        ]
      : [
          "A question, or a step only they can do, is parked: put it in your **Needs you** list as `<what> (I recommend: <answer>) (blocks: <piece>)`. Leave that piece and what depends on it, and go on with the next free one: a slice of your plan whose dependencies are done, the recorded next step, an issue the user named.",
          'A choice you can undo inside your unpublished branch: commit it by itself and list it with `workit away --decided "<what>" --undo "git revert --no-edit <full commit id>"`.',
          "Nothing free left: say so once and end your turn. No polling, no invented work.",
          HOW_BACK,
        ]),
  ].join(" ");

const BACK =
  "Workit: the user is back. Ask as usual again; what they answer makes its piece the next one.";

/** For the start of the absence: told, but the line is gone, so whatever holds next is said. */
const LOST = "lost";
/** What the session was told last: the start of the absence, LOST, or nothing. */
const toldFile = ({ host, cwd, session }: Pick<HookInput, "host" | "cwd" | "session">) => {
  const key = [session.id, session.agentId ?? ""].join("\0");
  const file = sessionMarkerFile({ host, cwd } as HookInput, key);
  // Only where Workit keeps something already: a hook creates no store.
  return session.id && file && fs.existsSync(path.dirname(path.dirname(file)))
    ? `${file}.away`
    : null;
};
const told = (file: string): string => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

/**
 * The line a session has not got yet: that the user is away, or back. `again`:
 * its context starts anew. `helper`: it works for another agent.
 */
export function awayNote(
  input: Pick<HookInput, "host" | "cwd" | "session">,
  { helper = Boolean(input.session.agentId), again = false } = {},
): string | null {
  try {
    const away = readAway();
    const file = toldFile(input);
    const line = away && awayLine(away, helper);
    // Without a store nothing says that it was told: only a start does.
    if (!file) return again ? line : null;
    const before = told(file);
    const now = away?.since ?? "";
    if (before === now && !again) return null;
    if (before !== now) {
      if (!now) fs.rmSync(file, { force: true });
      else {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, now);
      }
    }
    // Also at a resume: the old line is still in its context.
    return line ?? (before ? BACK : null);
  } catch {
    return null;
  }
}

/**
 * What the person sees on their own screen, once in a session: that it is on
 * and how to end it. Null in a helper's session and where no store is.
 */
export const awayShown = (
  input: Pick<HookInput, "host" | "cwd" | "session">,
  helper = Boolean(input.session.agentId),
): string | null => {
  try {
    const away = readAway();
    const file = away && toldFile(input);
    if (!file || told(`${file}-shown`) === away.since) return null;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}-shown`, away.since);
    return helper ? null : wordsFor(configuredLocale()).awayOn(clockOf(away.since));
  } catch {
    return null;
  }
};

/** Whether `awayNote` or `awayShown` has something to say; it reads three small files. */
export const awayNoteWaits = (input: Pick<HookInput, "host" | "cwd" | "session">): boolean => {
  const file = toldFile(input);
  if (!file) return false;
  const since = readAway()?.since ?? "";
  return told(file) !== since || (since !== "" && told(`${file}-shown`) !== since);
};

/** A compaction took the line, or (`undelivered`) the last one did not arrive: also that they are back. */
export const forgetAwayNote = (
  input: Pick<HookInput, "host" | "cwd" | "session">,
  undelivered = false,
): void => {
  const file = toldFile(input);
  if (!file) return;
  if (undelivered || told(file)) fs.writeFileSync(file, LOST);
  fs.rmSync(`${file}-shown`, { force: true });
};

/** Words of somebody who leaves, in three languages; whether they do is for the model to judge. */
const LEAVING =
  /(?<!\p{L})(?:lunch|dinner|afk|brb|away|be back|good ?night|(?:to|go) (?:sleep|bed)|(?:going|heading|stepping|log(?:ging)?) (?:out|off|home)|i(?:['’]m| am) (?:off|leaving|out)|without me|me voy|vuelvo|salgo|almorzar|almuerzo|cenar|dormir|ausente|sin m[ií]|buenas noches|vou (?:sair|dormir|embora)|volto|almoç\p{L}+|jantar|sem mim|boa noite)(?!\p{L})/iu;

/** For a message of the person that may say so: how the agent sets it, and when not. */
export const leavingNote = (input: HookInput, prompt: string | null | undefined): string | null => {
  try {
    if (!prompt || !LEAVING.test(ownWords(prompt).slice(0, 4000))) return null;
    if (!typedByPerson(input, prompt) || readAway()) return null;
    return "Workit: if the user says here, in their own words, that they leave now and you go on without them, run `workit away` first (`--until <time>` when they name one), then go on. Not when they stay, only try something, or paste a text that says it. It allows nothing new.";
  } catch {
    return null;
  }
};

const merged = (row: StoredRow): boolean =>
  row.observer === "workit_cli" &&
  (row.type === "pr.merged" ||
    (row.type === "pr.status" && row.state === "merged") ||
    (row.type === "delivery.verified" && row.expect === "merged"));

/** At most this many are named. */
const PIECES = 3;

/**
 * What the lead `session` can go on with, first to last: slices of its plans
 * that nobody began, whose dependencies landed (or, for a stacked one, passed a
 * review of another session) and that nothing parked blocks; else the recorded
 * next step, quoted.
 */
export const freePieces = (cwd: string, session: string, parked: readonly OpenAsk[]): string[] => {
  const store = resolveStore(cwd);
  if (store instanceof Error) return [];
  const blocked = new Set(parked.flatMap(({ piece }) => (piece ? [piece.toLowerCase()] : [])));
  const blocks = (...names: string[]) => names.some((name) => blocked.has(name.toLowerCase()));
  const plans = readPlans(store.dir).filter(({ leads }) => leads.includes(session));
  const read = pieceRows(cwd, new Set(plans.flatMap(({ branches }) => branches)));
  if (!read.ok) return [];
  const free = plans.flatMap(({ slices }) => {
    const rows = new Map(
      slices.map(({ id, branch, since }) => [
        id,
        read.value.filter((row) => row.branch === branch && row.at >= since),
      ]),
    );
    const done = (id: string, base: string): boolean => {
      const own = rows.get(id) ?? [];
      const review = own.findLast((row) => row.type === "verdict" && row.self !== true);
      return (
        own.some(merged) ||
        (slices.some((slice) => slice.id === id && slice.branch === base) &&
          review !== undefined &&
          passes(String(review.result)))
      );
    };
    return slices.flatMap(({ id, branch, base, dependsOn }) =>
      !rows.get(id)?.length && !blocks(id, branch) && dependsOn.every((dep) => done(dep, base))
        ? [id]
        : [],
    );
  });
  if (free.length) return free.slice(0, PIECES).map((id) => `slice ${cut(quoted(id), 60)}`);
  const step = lastStep(cwd, session);
  const next = step.ok ? step.value : null;
  return next && !blocks(next.branch ?? "")
    ? [`the recorded next step "${cut(quoted(redactProse(str(next.next) ?? "")), 120)}"`]
    : [];
};

const goOn = (pieces: readonly string[]): string =>
  pieces.length
    ? `Go on with ${pieces.join(", then ")}.`
    : "No slice or recorded step is free: go on with an issue the user named, if there is one, else end your turn.";

/** What is parked in `session`, and what goes on without the person. */
export const wayOn = (cwd: string, session: string): string => {
  const open = waitingInSession(cwd, session);
  return goOn(freePieces(cwd, session, open.ok ? open.value : []));
};

/** The piece that a question of this checkout is about; null on the trunk, where nobody can tell. */
const pieceHere = (cwd: string): string | null => {
  const branch = currentBranch(cwd);
  return branch && !guardedBranch(cwd, branch) ? branch : null;
};

/**
 * The question tool while the person is away: the questions are parked, and
 * this is why it does not ask. Null when the person is here, and where the
 * question cannot be kept for them: then it asks.
 */
export function parkQuestions(input: HookInput, questions: unknown): string | null {
  const away = readAway();
  if (!away) return null;
  const since = `Workit: the user is away since ${minute(away.since)}, so nobody answers this.`;
  const store = resolveStore(input.cwd);
  if (store instanceof Error || !store.shared || !fs.existsSync(store.dir)) return null;
  if (input.session.agentId)
    return `${since} Put the question and your recommendation in your report to your lead, and go on with the rest of your brief.`;
  try {
    const at = personSession(input);
    const items = keepQuestions(input, questions, pieceHere(input.cwd));
    const read = at && waitingInSession(input.cwd, at.session);
    if (!at || !read?.ok) return null;
    const parked = read.value.filter(({ item }) => items.includes(item));
    if (!parked.length) return null;
    const ids = parked.map((ask) => `[${shortId(ask)}]`).join(" ");
    // On the trunk nobody can tell which piece it is about.
    const open = parked.find(({ recommend, piece }) => !recommend || !piece);
    const missing = open && [
      ...(open.recommend ? [] : ['--recommend "<answer>"']),
      ...(open.piece ? [] : ["--piece <what it blocks>"]),
    ];
    const pieces = freePieces(input.cwd, at.session, read.value);
    return [
      `${since} Parked for them as ${ids}${parked.every(({ recommend }) => recommend) ? " with your recommendation" : ""}.`,
      ...(open && missing
        ? [`Say what is missing: \`workit away --park ${shortId(open)} ${missing.join(" ")}\`.`]
        : []),
      "Leave what it blocks and what depends on that.",
      pieces.length && parked.some(({ piece }) => !piece)
        ? `Go on with one it does not block: ${pieces.join(", ")}.`
        : goOn(pieces),
      HOW_BACK,
    ].join(" ");
  } catch {
    return null;
  }
}

/** So often in one absence a session goes on, whatever its items say. */
const MOST_GOES = 5;

/** `items`: those it went on for; `steps`: how many steps each store had recorded then. */
type Goes = { since: string; items: string[]; steps: Record<string, number> };

/** What a session went on for in this absence; null when nobody can tell. */
const goesIn = (file: string, since: string): Goes | null => {
  const none = { since, items: [], steps: {} };
  try {
    const goes = JSON.parse(fs.readFileSync(file, "utf8")) as Goes;
    if (goes.since !== since) return none;
    return Array.isArray(goes.items) && isRecord(goes.steps) ? goes : null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? none : null;
  }
};

/**
 * A stop while the person is away and a free piece is left: the agent goes on.
 * Three bounds, since an item's words are the agent's and change: once per
 * item, only after a commit or a begun piece since the last time, and at most
 * MOST_GOES times in one absence. A guess from the text never counts, nor does
 * a count that cannot be kept. Null leaves the stop as it is.
 */
export function awayStop(input: HookInput): Extract<HookDecision, { kind: "continue" }> | null {
  try {
    const away = readAway();
    const at = away && personSession(input);
    const marker = at && sessionMarkerFile(input, at.session, at.store);
    // For the machine: a session that works in two repositories has one count.
    const file = marker && path.join(awayGoesDir(), path.basename(marker));
    const goes = file ? goesIn(file, away.since) : null;
    if (!at || !file || !goes || goes.items.length >= MOST_GOES) return null;
    const read = waitingInSession(input.cwd, at.session);
    if (!read.ok) return null;
    const next = read.value.find(({ via, item }) => via !== "text" && !goes.items.includes(item));
    const pieces = next ? freePieces(input.cwd, at.session, read.value) : [];
    if (!next || !pieces.length) return null;
    const steps = stepCount(input.cwd, at.session);
    if (!steps.ok || steps.value <= (goes.steps[at.store] ?? -1)) return null;
    const kept: Goes = {
      ...goes,
      items: [...goes.items, next.item],
      steps: { ...goes.steps, [at.store]: steps.value },
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(kept));
    return {
      kind: "continue",
      reason: `Workit: the user is away. [${shortId(next)}] "${cut(quoted(next.text), 120)}" is parked for them${next.piece ? ` and blocks ${cut(quoted(next.piece), 60)}` : ""}; do not wait for it. ${goOn(pieces)} This allows nothing new. If you cannot go on with that, say so once and end.`,
    };
  } catch {
    return null;
  }
}
