// The catch-up as an agent reads it, the recap (docs/specs/catch-up.md): the
// person's facts with their ids, paths and commands, most useful first.
import type { CatchUp, Worked } from "./catch-up";
import type { Checkout } from "./catch-up-checkout";
import { wordingsIn } from "./hooks/needs-likeness";
import { quoted, shortId, surestFirst, type OpenAsk } from "./needs-you";

/** `full`: a new session or host. `compacted`: the summary is there, so only what it loses or has old. `brief`: inside `workit handoff`, which has the rest. */
export type RecapFor = "full" | "compacted" | "brief";

/** `compacted`: at most 1,500 tokens with the line above it, since ids take many. */
const MAX_BYTES: Readonly<Record<RecapFor, number>> = { full: 4096, compacted: 4300, brief: 1200 };

/** What the host itself says is at work for a session: no summary has to know it. */
export type HostWork = {
  /** `state`: `running`, or how its last run ended. `at`: since when (epoch ms). */
  helpers: { id: string; agent: string; what: string; state: string; at: number }[];
  /** Commands in the background. */
  shells: { id: string; command: string; what: string }[];
};

/** After a compaction. `since`: when the summary was asked for; `summary`: its text; `host`: what the host says; `slices`: of the plan, free to begin; `elsewhere`: PRs of the session in other repositories, the last touched first. `settled`: ids that a summary called settled; `next`: the step that this summary names, and what holds it. */
export type Compacted = {
  since?: string;
  summary?: string;
  host?: HostWork;
  slices?: readonly string[];
  elsewhere?: readonly Worked[];
  settled?: ReadonlySet<string>;
  next?: { text: string; holds: string | null };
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
const lastWorked = ({ worked, now }: CatchUp, { elsewhere: [other] = [] }: Compacted): string[] => {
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

/** `least`: so many entries stay, however little room there is. `inline`: its one entry stands on the title's line. */
type Section = {
  title: string;
  lines: string[];
  count: number;
  in: readonly RecapFor[];
  least?: number;
  inline?: true;
};
/** Running helpers and open questions that are always named after a compaction. */
const MOST_RUNNING = 20;
const MOST_ASKS = 12;
/** Of a question that the summary calls settled, so that nobody has to look its id up. */
const FIRST_WORDS = 50;

/** One line for each row that the person sees: the ids that say the same before its words, and other words of the row behind them. */
const askLines = (asks: readonly OpenAsk[], cut: (text: string) => string): string[] =>
  wordingsIn(asks).map((row) =>
    row
      .map(
        (same) =>
          `${same.map(shortId).join(" ")} ${same[0].via === "text" ? "? " : ""}"${cut(same[0].text)}"${same[0].recommend ? ` (you recommended: "${cut(same[0].recommend)}")` : ""}${same[0].piece ? ` (blocks: ${cut(same[0].piece)})` : ""}`,
      )
      .join(" · "),
  );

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
  const waits = noted.filter(({ kind }) => kind === "waits");
  const rest = noted.length - own.length - waits.length;
  return [
    ...(rest ? [`${rest} that only the user may confirm: do not act on it, they see it`] : []),
    // The agent's own words, from its own answer.
    ...waits.map(
      ({ item, text }) =>
        `${shortId({ item })} you asked, may still wait for the user, not yours to do: "${oneLine(text, max)}"`,
    ),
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

/** After a compaction, what is lost first, first: how each title begins, and its name in the count of what is not shown. */
const AFTER = [
  ["helpers at work", "helpers at work"],
  ["commands in", "background commands"],
  ["open questions", "questions"],
  ["next", "next steps"],
  ["last worked", "last work"],
  ["not landed", "not landed"],
  ["rules", "rules"],
  ["decisions", "decisions"],
  ["noted", "notes"],
  ["helpers that", "helpers that are done"],
  ["running", "running checks"],
  ["failed", "failures"],
  ["done", "done"],
  ["an older", "older next steps"],
] as const;
const rank = ({ title }: Section): number => AFTER.findIndex(([each]) => title.startsWith(each));
/** What only the host lists. */
const OF_HOST: ReadonlySet<string> = new Set([
  "helpers at work",
  "background commands",
  "helpers that are done",
]);
/** Lists all the rest, whatever its age. */
const ALL_OPEN = "workit catch-up --json --since 2020-01-01";

const bytes = (lines: readonly string[]): number => Buffer.byteLength(`${lines.join("\n")}\n`);

type Shown = Section & { shown: number };

const notShown = (all: readonly Shown[], cut: boolean): string[] => {
  const counts = (host: boolean): string[] =>
    all.flatMap((each) => {
      const name = AFTER[rank(each)][1];
      return each.count > each.shown && OF_HOST.has(name) === host
        ? [`${each.count - each.shown} ${name}`]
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
    if (!all.length) return [...notShown(all, cut), ...tail];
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
  const { now, done, next } = state;
  const { settled } = compacted;
  const asks = surestFirst(state.needsYou).filter(({ item }) => !settled?.has(item));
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
        ...(compacted.next
          ? [
              `"${cut(compacted.next.text)}"${compacted.next.holds ? ` (holds: "${cut(compacted.next.holds)}")` : ""}, as the summary says`,
            ]
          : []),
        ...(compacted.slices ?? []),
      ],
      ["compacted"],
    ),
    {
      ...section("last worked", lastWorked(state, compacted), ["full", "compacted"]),
      inline: true as const,
    },
    section(
      "an older note on the next step, from before the last work",
      state.olderNext
        ? [
            `"${cut(state.olderNext.text)}"${on(state.olderNext.branch)} (recorded ${age(state.olderNext.at, now)} ago)`,
          ]
        : [],
      ["full", "compacted"],
    ),
    section(
      "open questions to the person",
      askLines(asks, cut),
      all,
      use === "compacted" ? MOST_ASKS : undefined,
    ),
    section(
      "not landed yet, as far as Workit saw",
      [
        ...state.open.map(
          ({ branch, title, pr, checks, worktree }) =>
            `${branch}${title === branch ? "" : ` "${cut(title)}"`}${pr === null ? "" : ` #${pr}${checks ? ` checks ${checks}` : ""}`}${worktree ? ` in ${worktree}` : ""}`,
        ),
        ...(compacted.elsewhere ?? []).flatMap(({ repo, branch, title, pr, checks, state: at }) =>
          at === "open"
            ? [
                `in the repository ${oneLine(repo ?? "", 60)}: ${branch}${title === branch ? "" : ` "${cut(title)}"`} #${pr}${checks ? ` checks ${checks}` : ""}`,
              ]
            : [],
        ),
      ],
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
  const done = "answered, done or not true? workit catch-up --done <id>";
  const called = shown.needsYou
    .filter(({ item }) => compacted.settled?.has(item))
    .map((ask) => `${shortId(ask)} "${oneLine(ask.text, FIRST_WORDS)}"`);
  const settled = called.length
    ? [
        `the summary calls ${called.length} settled, not closed: ${called.slice(0, MOST_ASKS).join(", ")}${called.length > MOST_ASKS ? " …" : ""}: workit catch-up --done <id>, or list it again`,
      ]
    : [];
  if (use === "compacted")
    return fitted(
      (letters) => [
        ...sections(shown, letters, checkout, use, compacted),
        ...(compacted.host ? hostSections(compacted.host, letters, state.now) : []),
      ],
      [
        ...settled,
        ...(shown.needsYou.length > called.length || (state.session && shown.noted.length)
          ? [done]
          : []),
      ],
      state.done.cut,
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
      ...(shown.needsYou.length || (use !== "brief" && state.session && shown.noted.length)
        ? [done]
        : []),
      ...(use === "full" ? ["all of it: workit catch-up --json"] : []),
    ];
    lines = body.length || use === "full" ? [...head, ...body, ...tail] : [];
    if (bytes(lines) <= MAX_BYTES[use]) break;
  }
  return lines;
};
