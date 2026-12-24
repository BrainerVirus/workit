// The catch-up as an agent reads it, the recap (docs/specs/catch-up.md): the
// person's facts with their ids, paths and commands, most useful first.
import type { CatchUp } from "./catch-up";
import type { Checkout } from "./catch-up-checkout";
import { quoted, shortId } from "./needs-you";

/** `full`: a new session or host. `compacted`: the summary is there, so only what it loses or has old. `brief`: inside `workit handoff`, which has the rest. */
export type RecapFor = "full" | "compacted" | "brief";

/** `compacted`: at most 1,500 tokens, since ids take many. */
const MAX_BYTES: Readonly<Record<RecapFor, number>> = { full: 4096, compacted: 4400, brief: 1200 };

/** What the host itself says is at work for a session: no summary has to know it. */
export type HostWork = {
  /** `state`: `running`, or how its last run ended. `at`: since when (epoch ms). */
  helpers: { id: string; agent: string; what: string; state: string; at: number }[];
  /** Commands in the background. */
  shells: { id: string; command: string; what: string }[];
};

/** After a compaction. `since`: when the summary was asked for; `summary`: its text; `host`: what the host says; `slices`: of the plan, free to begin. */
export type Compacted = {
  since?: string;
  summary?: string;
  host?: HostWork;
  slices?: readonly string[];
};
/** Entries of a section, and characters of an entry; each step gives up more. */
const ROOMS = [
  [9, 300],
  [9, 160],
  [5, 160],
  [4, 100],
  [2, 80],
  [1, 60],
] as const;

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

/** `least`: so many entries stay, however little room there is. */
type Section = {
  title: string;
  lines: string[];
  count: number;
  in: readonly RecapFor[];
  least?: number;
};
/** Running helpers and open questions that are always named after a compaction. */
const MOST_RUNNING = 20;
const MOST_ASKS = 12;

const flat = (text: string): string => quoted(text).toLowerCase();

/** What the summary does not have: facts since it was asked for, and entries it does not say word for word. A question always comes with its id. */
const afterSummary = (state: CatchUp, { since, summary }: Compacted): CatchUp => {
  const told = summary === undefined ? null : flat(summary);
  const unsaid = <T extends { text: string }>(all: T[]): T[] =>
    told === null ? all : all.filter(({ text }) => !told.includes(flat(text)));
  // No time, no way to tell: the merges are most likely in it, a failure may still hold.
  const newer = <T extends { at: string }>(all: T[], unknown: T[]): T[] =>
    since === undefined ? unknown : all.filter(({ at }) => at >= since);
  const { done, trouble } = state;
  return {
    ...state,
    rules: unsaid(state.rules),
    decisions: unsaid(state.decisions),
    noted: unsaid(state.noted),
    trouble: newer(trouble, trouble),
    done: { ...done, merged: newer(done.merged, []), released: newer(done.released, []) },
  };
};

/** What a compaction noted, for the agent whose session it is; of the repository only how many. */
const notedLines = ({ view, noted }: CatchUp, max: number): string[] => {
  if (view === "repository")
    return noted.length
      ? [`${noted.length}, each for its own session: workit catch-up --noted`]
      : [];
  const own = noted.filter(({ forPerson }) => !forPerson);
  const rest = noted.length - own.length;
  return [
    ...(rest ? [`${rest} that only the user may confirm: do not act on it, they see it`] : []),
    ...own.map(
      ({ item, kind, text, why }) =>
        `${shortId({ item })} ${kind}: "${oneLine(text, max)}"${why ? ` (why: "${oneLine(why, max)}")` : ""}`,
    ),
  ];
};

/** What the host says is at work, first what runs. */
const hostSections = ({ helpers, shells }: HostWork, max: number, now: string): Section[] => {
  const short = Math.min(max, 90);
  const line = ({ id, agent, what, state, at }: HostWork["helpers"][number]): string =>
    `${id} (${oneLine(agent, 30)}) "${oneLine(what, short)}" ${state} ${age(new Date(at).toISOString(), now)}`;
  const running = helpers.filter(({ state }) => state === "running");
  const idle = helpers.filter(({ state }) => state !== "running");
  const section = (title: string, lines: string[], least?: number): Section => ({
    title,
    lines,
    count: lines.length,
    in: ["compacted"],
    least,
  });
  return [
    section(
      "helpers at work (you get each result; do not launch them again)",
      running.map(line),
      MOST_RUNNING,
    ),
    section(
      "commands in the background (you go on when one ends)",
      shells.map(
        ({ id, command, what }) =>
          `${id} "${oneLine(command, short)}"${what && what !== command ? ` for: "${oneLine(what, short)}"` : ""}`,
      ),
      6,
    ),
    section(
      "helpers that are done and can go on (subagent with the sessionID)",
      idle.map((each) => `${line(each)} ago`),
      2,
    ),
  ];
};

/** After a compaction: what is lost first, first. What does not fit falls off the end. */
const AFTER = [
  "helpers at work",
  "commands in",
  "open questions",
  "next",
  "not landed",
  "rules",
  "decisions",
  "noted",
  "helpers that",
  "running",
  "failed",
  "done",
] as const;
const rank = ({ title }: Section): number => AFTER.findIndex((each) => title.startsWith(each));

const sections = (
  state: CatchUp,
  max: number,
  checkout: Checkout | null,
  use: RecapFor,
  slices: readonly string[] = [],
): Section[] => {
  const { now, done, next } = state;
  const cut = (text: string): string => oneLine(text, max);
  const all: readonly RecapFor[] = ["full", "compacted", "brief"];
  const full: readonly RecapFor[] = ["full"];
  const section = (title: string, lines: string[], where = all, least?: number): Section => ({
    title,
    lines,
    count: lines.length,
    in: where,
    least,
  });
  // After a compaction the pieces are in "not landed yet".
  const running =
    use === "compacted" ? state.running.filter(({ kind }) => kind !== "work") : state.running;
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
      "next",
      [
        ...(next
          ? [`${cut(next.text)}${on(next.branch)} (recorded ${age(next.at, now)} ago)`]
          : []),
        ...slices,
      ],
      ["compacted"],
    ),
    section(
      "open questions to the person",
      state.needsYou.map(
        (ask) =>
          `${shortId(ask)} ${ask.via === "text" ? "? " : ""}"${cut(ask.text)}"${ask.recommend ? ` (you recommended: "${cut(ask.recommend)}")` : ""}${ask.piece ? ` (blocks: ${cut(ask.piece)})` : ""}`,
      ),
      all,
      use === "compacted" ? MOST_ASKS : undefined,
    ),
    section(
      "not landed yet",
      state.open.map(
        ({ branch, title, pr, checks, worktree }) =>
          `${branch}${title === branch ? "" : ` "${cut(title)}"`}${pr === null ? "" : ` #${pr}${checks ? ` checks ${checks}` : ""}`}${worktree ? ` in ${worktree}` : ""}`,
      ),
      ["compacted"],
    ),
    section(
      "rules",
      state.rules.map((rule) => cut(rule.text)),
      ["full", "compacted"],
    ),
    section(
      "decisions",
      state.decisions.map(
        (note) =>
          `${cut(note.text)}${note.why ? ` (why: ${cut(note.why)})` : ""}${on(note.branch)}`,
      ),
      ["full", "compacted"],
    ),
    section(
      "decided by an agent while the user was away",
      state.decided.map(
        ({ text, undo, branch }) => `"${cut(text)}" (undo: ${quoted(undo)})${on(branch)}`,
      ),
      full,
    ),
    section("noted at a compaction, not confirmed by the user", notedLines(state, max), [
      "full",
      "compacted",
    ]),
    section(
      "running",
      running.map(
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

const bytes = (lines: readonly string[]): number => Buffer.byteLength(`${lines.join("\n")}\n`);
const REST = "… the rest: workit catch-up --agent";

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
    const all = sections(shown, letters, checkout, use, compacted.slices);
    if (use === "compacted") {
      if (compacted.host) all.push(...hostSections(compacted.host, letters, state.now));
      all.sort((a, b) => rank(a) - rank(b));
    }
    const body = all
      .filter((each) => each.count > 0 && each.in.includes(use))
      .flatMap(({ title, lines: own, count, least = 0 }) => {
        const most = Math.max(entries, least);
        return [
          `${title}:`,
          ...own.slice(0, most).map((line) => `  ${line}`),
          ...(count > most ? [`  … ${count - most} more`] : []),
        ];
      });
    const tail = [
      ...(shown.needsYou.length || (use !== "brief" && state.session && shown.noted.length)
        ? ["answered, done or not true? workit catch-up --done <id>"]
        : []),
      ...(use === "full" ? ["all of it: workit catch-up --json"] : []),
    ];
    lines = body.length || use === "full" ? [...head, ...body, ...tail] : [];
    if (bytes(lines) <= MAX_BYTES[use]) break;
  }
  if (use === "compacted" && bytes(lines) > MAX_BYTES.compacted) {
    while (bytes([...lines, REST]) > MAX_BYTES.compacted) lines.pop();
    lines.push(REST);
  }
  return lines;
};
