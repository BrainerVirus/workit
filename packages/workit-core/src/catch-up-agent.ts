// The catch-up as an agent reads it, the recap (docs/specs/catch-up.md): the
// person's facts with their ids, paths and commands, most useful first.
import type { CatchUp } from "./catch-up";
import { gitRun } from "./fanout";
import { currentBranch, headSha } from "./git/rev";
import { quoted, shortId } from "./needs-you";

/** `full`: a new session or host. `compacted`: the summary is there, so only what it loses or has old. `brief`: inside `workit handoff`, which has the rest. */
export type RecapFor = "full" | "compacted" | "brief";

const MAX_BYTES: Readonly<Record<RecapFor, number>> = { full: 4096, compacted: 1080, brief: 1200 };
/** After a compaction. `since`: when the summary was asked for; `summary`: its text; `asks`: whether the open questions belong here. */
export type Compacted = { since?: string; summary?: string; asks?: boolean };
/** Entries of a section, and characters of an entry; each step gives up more. */
const ROOMS = [
  [9, 300],
  [9, 160],
  [5, 160],
  [4, 100],
  [2, 80],
  [1, 60],
] as const;

type Checkout = { branch: string | null; head: string | null; dirty: string[]; dirtyCount: number };

/** Where the agent stands: the recap names it, the person's text never does. */
export const readCheckout = (cwd: string): Checkout => {
  const status = gitRun(cwd, ["status", "--porcelain=v1", "--untracked-files=normal"]);
  const dirty = status.stdout.split("\n").flatMap((line) => (line ? [line.slice(3)] : []));
  return {
    branch: currentBranch(cwd),
    head: headSha(cwd),
    dirty: dirty.slice(0, 10),
    dirtyCount: dirty.length,
  };
};

const oneLine = (text: string, max: number): string => {
  // Old words, an agent's or a title's: a quote, never a tag or a line of its own.
  const letters = Array.from(quoted(text.replaceAll(/\p{Cc}+/gu, " ")).trim());
  return letters.length > max ? `${letters.slice(0, max - 1).join("")}…` : letters.join("");
};

const age = (from: string, to: string): string => {
  const minutes = Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 60_000));
  return minutes < 120 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
};

const sha = (head: string | null): string => (head ? ` @ ${head.slice(0, 12)}` : "");
const on = (branch: string | null): string => (branch ? ` [${branch}]` : "");

type Section = { title: string; lines: string[]; count: number; in: readonly RecapFor[] };

const flat = (text: string): string => quoted(text).toLowerCase();

/** What the summary does not have: facts since it was asked for, and entries it does not say. */
const afterSummary = (state: CatchUp, { since, summary, asks }: Compacted): CatchUp => {
  const told = summary === undefined ? null : flat(summary);
  const unsaid = <T extends { text: string }>(all: T[]): T[] =>
    told === null ? all : all.filter(({ text }) => !told.includes(flat(text)));
  // No time, no way to tell: the merges are most likely in it, a failure may still hold.
  const newer = <T extends { at: string }>(all: T[], unknown: T[]): T[] =>
    since === undefined ? unknown : all.filter(({ at }) => at >= since);
  const { done, trouble } = state;
  return {
    ...state,
    needsYou: asks === false ? [] : unsaid(state.needsYou),
    rules: unsaid(state.rules),
    trouble: newer(trouble, trouble),
    done: { ...done, merged: newer(done.merged, []), released: newer(done.released, []) },
  };
};

/** A note with the id that `--done` takes, where it has one. */
const noteLine = ({ item, text }: { item?: string; text: string }, max: number): string =>
  `${item ? `${shortId({ item })} ` : ""}"${oneLine(text, max)}"`;

const sections = (
  state: CatchUp,
  max: number,
  checkout: Checkout | null,
  use: RecapFor,
): Section[] => {
  const { now, done, next } = state;
  const cut = (text: string): string => oneLine(text, max);
  const all: readonly RecapFor[] = ["full", "compacted", "brief"];
  const full: readonly RecapFor[] = ["full"];
  const section = (title: string, lines: string[], where = all): Section => ({
    title,
    lines,
    count: lines.length,
    in: where,
  });
  const fresh = done.merged.filter(({ isNew }) => isNew).length;
  return [
    section(
      "next",
      next
        ? [`${cut(next.text)}${on(next.branch)} (recorded ${age(next.at, now)} ago)`]
        : state.ready.map(
            ({ pr, title, branch }) =>
              `ready to merge: #${pr} ${cut(title)}${on(branch)}: workit pr status --pr ${pr}`,
          ),
      full,
    ),
    section(
      "open questions to the person",
      state.needsYou.map(
        (ask) =>
          `${shortId(ask)} ${ask.via === "text" ? "? " : ""}"${cut(ask.text)}"${ask.recommend ? ` (you recommended: "${cut(ask.recommend)}")` : ""}`,
      ),
    ),
    section(
      "rules",
      state.rules.map((rule) => noteLine(rule, max)),
      ["full", "compacted"],
    ),
    section(
      "decisions",
      state.decisions.map(
        (note) =>
          `${noteLine(note, max)}${note.why ? ` (why: "${cut(note.why)}")` : ""}${on(note.branch)}`,
      ),
      full,
    ),
    section(
      "lessons",
      state.lessons.map((note) => noteLine(note, max)),
      full,
    ),
    section(
      "wishes for later",
      state.wishes.map((note) => noteLine(note, max)),
      full,
    ),
    section(
      "running",
      state.running.map(
        (item) =>
          `${item.kind} ${item.name}${on(item.branch)} ${age(item.since, now)} (${item.kind === "check" ? `pid ${item.ref}` : item.ref})`,
      ),
    ),
    section(
      "dirty",
      checkout?.dirtyCount
        ? [`${checkout.dirtyCount} file(s): ${oneLine(checkout.dirty.join(", "), max)}`]
        : [],
      full,
    ),
    section(
      "failed",
      state.trouble.map(
        (item) =>
          `${item.kind === "ci" ? `ci of #${item.pr}` : `${item.kind} ${item.name}`}${on(item.branch)}${sha(item.head)} ${age(item.at, now)} ago (row ${item.id})`,
      ),
    ),
    section(
      "done",
      [
        ...done.released.map(({ tag }) => `released ${tag}`),
        ...done.merged
          .toReversed()
          .map(
            ({ pr, title, branch, sha: at }) => `#${pr} ${cut(title ?? branch ?? "")}${sha(at)}`,
          ),
      ],
      ["full", "compacted"],
    ),
  ].map((each) =>
    use === "full" && each.title === "done" && done.merged.length
      ? {
          ...each,
          title: `done since ${done.since}${done.cut ? " (older rows not read)" : ""}: ${done.merged.length} merged${state.away ? `, ${fresh} new` : ""}`,
        }
      : each,
  );
};

/** The recap as lines, within its size. A section with nothing to say is left out. */
export const recapLines = (
  state: CatchUp,
  use: RecapFor = "full",
  checkout: Checkout | null = null,
  compacted: Compacted = {},
): string[] => {
  const shown = use === "compacted" ? afterSummary(state, compacted) : state;
  const head =
    use === "full"
      ? [
          `recap of ${state.session ? `session ${state.session}` : "the repository"}${checkout ? `, on ${checkout.branch ?? "(detached)"}${sha(checkout.head)}` : ""}`,
        ]
      : [];
  let lines: string[] = [];
  for (const [entries, letters] of ROOMS) {
    const body = sections(shown, letters, checkout, use)
      .filter((each) => each.count > 0 && each.in.includes(use))
      .flatMap(({ title, lines: own, count }) => [
        `${title}:`,
        ...own.slice(0, entries).map((line) => `  ${line}`),
        ...(count > entries ? [`  … ${count - entries} more`] : []),
      ]);
    const tail = [
      ...(shown.needsYou.length || (use !== "brief" && shown.rules.some(({ item }) => item))
        ? ["answered, done or revoked? workit catch-up --done <id>"]
        : []),
      ...(use === "full" ? ["all of it: workit catch-up --json"] : []),
    ];
    lines = body.length || use === "full" ? [...head, ...body, ...tail] : [];
    if (Buffer.byteLength(`${lines.join("\n")}\n`) <= MAX_BYTES[use]) break;
  }
  return lines;
};
