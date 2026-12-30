// The catch-up as an agent reads it, the recap (docs/specs/catch-up.md): the
// person's facts with their ids, paths and commands, most useful first.
import type { CatchUp, Worked } from "./catch-up";
import type { Checkout } from "./catch-up-checkout";
import { quoted, shortId, lastAskedFirst } from "./needs-you";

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

/** Lists all of it, whatever its age. */
const ALL_OPEN = "workit catch-up --json --since 2020-01-01";

/** After a compaction. `since`: when the summary was asked for; `summary`: its text; `host`: what the host says; `slices`: of the plan, free to begin; `elsewhere`: PRs of the session in other repositories, the last touched first. */
export type Compacted = {
  since?: string;
  summary?: string;
  host?: HostWork;
  slices?: readonly string[];
  elsewhere?: readonly Worked[];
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

const CHECKS: Readonly<Record<string, string>> = {
  passing: "checks passed",
  failing: "checks failed",
  pending: "checks running",
};
/** What was worked on last and how it stands. Facts alone: what follows from them only the agent knows. */
const lastWorked = (
  worked: Worked | null,
  now: string,
  { elsewhere: [other] = [] }: Compacted,
): string[] => {
  const last = other && other.at > (worked?.at ?? "") ? other : worked;
  // A PR that was given up says nothing of the work.
  if (!last || last.state === "closed") return [];
  const { at, branch, pr, state, checks, repo } = last;
  const name = `${pr === null ? "" : `#${pr} `}[${oneLine(branch, 80)}]${repo ? ` in the repository ${oneLine(repo, 60)}` : ""}`;
  const stands = [
    pr === null ? "no PR" : (state ?? "open"),
    ...(state === "open" ? [CHECKS[checks ?? ""] ?? "checks not seen"] : []),
  ];
  return [[name, ...stands, `${age(at, now)} ago`].join(", ")];
};

const sha = (head: string | null): string => (head ? ` @ ${head.slice(0, 12)}` : "");
const on = (branch: string | null): string => (branch ? ` [${branch}]` : "");

/**
 * The sections, each with its name in the count of what is not shown. Their order
 * is the one after a compaction: what is lost first, first. A section takes its
 * place from here, so one without a place does not compile.
 */
const PLACES = {
  helpers: "helpers at work",
  shells: "background commands",
  questions: "questions",
  theirs: "things the person does",
  leftOut: "questions left out of a newer list",
  next: "next steps",
  worked: "last work",
  open: "not landed",
  rules: "rules",
  decisions: "decisions",
  noted: "notes",
  idle: "helpers that are done",
  running: "running checks",
  failed: "failures",
  done: "done",
  older: "older next steps",
  decided: "choices made while the user was away",
  dirty: "changed files",
} as const;
type Place = keyof typeof PLACES;
const ORDER = Object.keys(PLACES);
const rank = ({ place }: Section): number => ORDER.indexOf(place);

/** `least`: so many entries stay, however little room there is. `inline`: its one entry stands on the title's line. */
type Section = {
  place: Place;
  title: string;
  lines: string[];
  count: number;
  in: readonly RecapFor[];
  least?: number;
  inline?: true;
};
/** What `make` gives, or `other` where the data is damaged: one bad record never costs the whole recap. */
const guarded = <T>(make: () => T, other: T): T => {
  try {
    return make();
  } catch {
    return other;
  }
};
const LEFT_OUT = [`left out, Workit could not write it: ${ALL_OPEN}`];
/** A section whose entries cannot be made says so in their place: the others are not lost with it. */
const sectionOf = (
  place: Place,
  title: string,
  entries: () => string[],
  where: readonly RecapFor[],
  least?: number,
): Section => {
  const lines = guarded(entries, LEFT_OUT);
  return { place, title, lines, count: lines.length, in: where, least };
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
    !/^\d{4}-/u.test(String(since)) ? unknown : all.filter(({ at }) => at >= String(since));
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
  const mine = noted.filter(({ ofHelpers }) => !ofHelpers);
  const own = mine.filter(({ forPerson }) => !forPerson);
  const rest = mine.length - own.length;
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
  const running = () => helpers.filter(({ state }) => state === "running");
  const idle = () => helpers.filter(({ state }) => state !== "running");
  const section = (place: Place, title: string, entries: () => string[], least?: number) =>
    sectionOf(place, title, entries, ["compacted"], least);
  return [
    section(
      "helpers",
      "helpers at work (you get each result; do not launch them again)",
      () => running().map(line),
      MOST_RUNNING,
    ),
    section(
      "shells",
      "commands in the background (you go on when one ends)",
      () =>
        shells.map(
          ({ id, command, what }) =>
            `${id} "${oneLine(command, short)}"${what && what !== command ? ` for: "${oneLine(what, short)}"` : ""}`,
        ),
      6,
    ),
    section(
      "idle",
      "helpers that are done and can go on (subagent with the sessionID)",
      () => idle().map((each) => `${line(each)} ago`),
      2,
    ),
  ];
};

/** What only the host lists. */
const OF_HOST: ReadonlySet<Place> = new Set(["helpers", "shells", "idle"]);

const bytes = (lines: readonly string[]): number => Buffer.byteLength(`${lines.join("\n")}\n`);

type Shown = Section & { shown: number };

const notShown = (all: readonly Shown[], cut: boolean): string[] => {
  const counts = (host: boolean): string[] =>
    all.flatMap((each) => {
      return each.count > each.shown && OF_HOST.has(each.place) === host
        ? [`${each.count - each.shown} ${PLACES[each.place]}`]
        : [];
    });
  const [host, own] = [counts(true), counts(false)];
  if (cut) own.push("the oldest records, not read");
  return [
    ...(host.length ? [`not shown, only the host lists them: ${host.join(", ")}`] : []),
    ...(own.length ? [`not shown: ${own.join(", ")}: ${ALL_OPEN}`] : []),
  ];
};

/** `all` within the size: shorter entries first, then the last ones go, and are counted. */
const fitted = (at: (letters: number) => Section[], tail: readonly string[], cut: boolean) => {
  const render = (all: readonly Shown[]): string[] => [
    ...all.flatMap(({ title, lines, shown, inline }) =>
      !shown
        ? []
        : inline
          ? [`${title}: ${lines[0]}`]
          : [`${title}:`, ...lines.slice(0, shown).map((line) => `  ${line}`)],
    ),
    ...notShown(all, cut),
    ...tail,
  ];
  let all: Shown[] = [];
  for (const [entries, letters] of ROOMS) {
    all = at(letters)
      .filter((each) => each.count > 0 && each.in.includes("compacted"))
      .toSorted((a, b) => rank(a) - rank(b))
      .map((each) => ({
        ...each,
        shown: Math.min(each.count, Math.max(entries, each.least ?? 0)),
      }));
    if (!all.length) return cut ? notShown(all, cut) : [];
    if (bytes(render(all)) <= MAX_BYTES.compacted) return render(all);
  }
  while (bytes(render(all)) > MAX_BYTES.compacted) {
    const last = all.findLast(({ shown }) => shown > 0);
    if (!last) break;
    last.shown -= 1;
  }
  return render(all);
};

/** The host's part alone, when the ledger cannot be read. */
export const hostLines = (host: HostWork, now: string): string[] =>
  fitted((letters) => hostSections(host, letters, now), [], false);

const sections = (
  state: CatchUp,
  max: number,
  checkout: Checkout | null,
  use: RecapFor,
  compacted: Compacted = {},
): Section[] => {
  const { now, done, worked } = state;
  const next = state.movedOn ? null : state.next;
  const cut = (text: string): string => oneLine(text, max);
  const all: readonly RecapFor[] = ["full", "compacted", "brief"];
  const full: readonly RecapFor[] = ["full"];
  const section = (
    place: Place,
    title: string,
    entries: () => string[],
    where = all,
    least?: number,
  ) => sectionOf(place, title, entries, where, least);
  // After a compaction the pieces are in "not landed yet".
  const running = () =>
    use === "compacted" ? state.running.filter(({ kind }) => kind !== "work") : state.running;
  const open = () => {
    if (use === "compacted") return state.open;
    const busy = new Set(state.running.flatMap(({ branch }) => (branch ? [branch] : [])));
    return state.open.filter(
      ({ branch, pr, commits }) => !busy.has(branch) && (pr !== null || commits > 0),
    );
  };
  const doneTitle = (): string => {
    if (use !== "full" || !done.merged.length) return "done";
    const fresh = done.merged.filter(({ isNew }) => isNew).length;
    return `done since ${done.since}${done.cut ? " (older rows not read)" : ""}: ${done.merged.length} merged${state.away ? `, ${fresh} new` : ""}`;
  };
  return [
    section(
      "next",
      "next",
      () =>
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
      "next",
      () => [
        ...guarded(
          () =>
            next ? [`${cut(next.text)}${on(next.branch)} (recorded ${age(next.at, now)} ago)`] : [],
          LEFT_OUT,
        ),
        ...guarded(() => [...(compacted.slices ?? [])], LEFT_OUT),
      ],
      ["compacted"],
    ),
    {
      ...section(
        "worked",
        "last worked",
        () => guarded(() => lastWorked(worked, now, compacted), lastWorked(worked, now, {})),
        ["full", "compacted"],
      ),
      inline: true as const,
    },
    section(
      "older",
      "an older note on the next step, from before the last work",
      () =>
        state.movedOn && state.next
          ? [
              `"${cut(state.next.text)}"${on(state.next.branch)} (recorded ${age(state.next.at, now)} ago)`,
            ]
          : [],
      ["full", "compacted"],
    ),
    section(
      "questions",
      "open questions to the person",
      () =>
        lastAskedFirst(state.needsYou).map(
          (ask) =>
            `${shortId(ask)} "${cut(ask.text)}"${ask.recommend ? ` (you recommended: "${cut(ask.recommend)}")` : ""}${ask.piece ? ` (blocks: ${cut(ask.piece)})` : ""}`,
        ),
      all,
      use === "compacted" ? MOST_ASKS : undefined,
    ),
    section(
      "theirs",
      "the person does these themselves, do not list them again",
      () => state.theirs.map((ask) => `${shortId(ask)} "${cut(ask.text)}"`),
      all,
    ),
    section(
      "leftOut",
      "left out of the newest list, not settled",
      () => (state.leftOut ?? []).map((ask) => `${shortId(ask)} "${cut(ask.text)}"`),
      // After a compaction the agent's next note tells its own.
      ["full", "brief"],
    ),
    section(
      "open",
      "not landed yet, as far as Workit saw",
      () => [
        ...guarded(
          () =>
            open().map(
              ({ branch, title, pr, checks, worktree }) =>
                `${branch}${title === branch ? "" : ` "${cut(title)}"`}${pr === null ? "" : ` #${pr}${checks ? ` checks ${checks}` : ""}`}${worktree ? ` in ${worktree}` : ""}`,
            ),
          LEFT_OUT,
        ),
        ...guarded(
          () =>
            (compacted.elsewhere ?? []).flatMap(({ repo, branch, title, pr, checks, state: at }) =>
              at === "open"
                ? [
                    `in the repository ${oneLine(repo ?? "", 60)}: ${branch}${title === branch ? "" : ` "${cut(title)}"`} #${pr}${checks ? ` checks ${checks}` : ""}`,
                  ]
                : [],
            ),
          LEFT_OUT,
        ),
      ],
      ["full", "compacted"],
    ),
    section("rules", "rules", () => state.rules.map((rule) => cut(rule.text)), [
      "full",
      "compacted",
    ]),
    section(
      "decisions",
      "decisions",
      () =>
        state.decisions.map(
          (note) =>
            `${cut(note.text)}${note.why ? ` (why: ${cut(note.why)})` : ""}${on(note.branch)}`,
        ),
      ["full", "compacted"],
    ),
    section(
      "decided",
      "decided by an agent while the user was away",
      () =>
        state.decided.map(
          ({ text, undo, branch }) => `"${cut(text)}" (undo: ${quoted(undo)})${on(branch)}`,
        ),
      full,
    ),
    section(
      "noted",
      "noted at a compaction, not confirmed by the user",
      () => notedLines(state, max),
      ["full", "compacted"],
    ),
    section("running", "running", () =>
      running().map(
        (item) =>
          `${item.kind} ${item.name}${on(item.branch)} ${age(item.since, now)} (${item.kind === "check" ? `pid ${item.ref}` : item.ref})`,
      ),
    ),
    section(
      "dirty",
      "dirty",
      () =>
        checkout?.dirtyCount
          ? [`${checkout.dirtyCount} file(s): ${oneLine(checkout.dirty.join(", "), max)}`]
          : [],
      full,
    ),
    section("failed", "failed", () =>
      state.trouble.map((item) =>
        item.kind === "helper"
          ? `helper ${item.name} "${cut(item.title)}"${on(item.branch)} ${age(item.at, now)} ago: ${cut(item.reason || "no reason given")} (nobody took it up yet)`
          : `${item.kind === "ci" ? `ci of #${item.pr}` : `${item.kind} ${item.name}`}${on(item.branch)}${sha(item.head)} ${age(item.at, now)} ago (row ${item.id})`,
      ),
    ),
    section(
      "done",
      guarded(doneTitle, "done"),
      () => [
        ...done.released.map(({ tag }) => `released ${tag}`),
        ...done.merged
          .toReversed()
          .map(
            ({ pr, title, branch, sha: at }) => `#${pr} ${cut(title ?? branch ?? "")}${sha(at)}`,
          ),
      ],
      ["full", "compacted"],
    ),
  ];
};

/** The recap as lines, within its size. A section with nothing to say is left out. */
export const recapLines = (
  state: CatchUp,
  use: RecapFor = "full",
  checkout: Checkout | null = null,
  compacted: Compacted = {},
): string[] => {
  // Where that fails it says again what the summary has.
  const shown = use === "compacted" ? guarded(() => afterSummary(state, compacted), state) : state;
  const head =
    use === "full"
      ? [
          `recap of ${state.session ? `session ${state.session}` : "the repository"}${guarded(() => (checkout ? `, on ${checkout.branch ?? "(detached)"}${sha(checkout.head)}` : ""), "")}`,
        ]
      : [];
  const done = "answered, done or not true? workit catch-up --done <id>";
  if (use === "compacted")
    return fitted(
      (letters) => [
        ...sections(shown, letters, checkout, use, compacted),
        ...(compacted.host ? hostSections(compacted.host, letters, state.now) : []),
      ],
      shown.needsYou?.length || (state.session && shown.noted?.length) ? [done] : [],
      state.done?.cut,
    );
  let lines: string[] = [];
  for (const [entries, letters] of ROOMS) {
    const body = sections(shown, letters, checkout, use)
      .filter((each) => each.count > 0 && each.in.includes(use))
      .flatMap(({ title, lines: own, count, inline }) =>
        inline
          ? [`${title}: ${own[0]}`]
          : [
              `${title}:`,
              ...own.slice(0, entries).map((line) => `  ${line}`),
              ...(count > entries ? [`  … ${count - entries} more`] : []),
            ],
      );
    const tail = [
      ...(shown.needsYou?.length ||
      shown.leftOut?.length ||
      (use !== "brief" && state.session && shown.noted?.length)
        ? [done]
        : []),
      ...(use === "full" ? ["all of it: workit catch-up --json"] : []),
    ];
    lines = body.length || use === "full" ? [...head, ...body, ...tail] : [];
    if (bytes(lines) <= MAX_BYTES[use]) break;
  }
  return lines;
};
