// `/sessions` in the OpenCode TUI: a thin client of `workit sessions list
// --json`. The CLI owns index.db and its sync; this file only runs it when the
// command fires and turns its rows into dialog options.
import { execFile } from "node:child_process";
import { locateWorkitCli } from "@workit-dev/core/src/core/cli-locate";
import { personLine, personStepsIn } from "@workit-dev/core/src/core/person-command";
import { resumeArgvOf } from "@workit-dev/core/src/sessions/resume-argv";

/** The `sessions list --json` row fields the dialog shows. */
interface SessionRow {
  readonly host: string;
  readonly id: string;
  readonly lead?: string | null;
  readonly subagent?: boolean;
  readonly updatedMs: number;
  readonly model: string | null;
  readonly cwd: string | null;
  readonly branch: string | null;
  readonly tokens?: { readonly total: number | null };
}

interface SessionOption {
  readonly title: string;
  readonly value: string;
  readonly description: string;
  readonly category: string;
  /** The host's own command that resumes it; null for a host that Workit does not know. */
  readonly resume: string | null;
}

/** Runs the workit CLI with `args` and resolves its stdout, even on a non-zero exit. */
export type RunCli = (args: readonly string[]) => Promise<string>;

const SESSION_LIMIT = 50;

const runWorkitCli: RunCli = (args) => {
  const cli = locateWorkitCli();
  return new Promise((resolve, reject) => {
    execFile(
      cli.command,
      [...cli.args, ...args],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        if (stdout) resolve(stdout);
        else reject(error ?? new Error("workit printed nothing"));
      },
    );
  });
};

const day = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long ago `ms` was, in a few columns: `now`, `5m`, `2h`, `yesterday`, `4d`, `3w`, `5mo`, `2y`. */
export const age = (ms: number, now: number): string => {
  const since = Math.max(0, now - ms);
  if (since < MINUTE) return "now";
  if (since < HOUR) return `${Math.floor(since / MINUTE)}m`;
  if (since < DAY) return `${Math.floor(since / HOUR)}h`;
  if (since < 2 * DAY) return "yesterday";
  if (since < 7 * DAY) return `${Math.floor(since / DAY)}d`;
  if (since < 60 * DAY) return `${Math.floor(since / (7 * DAY))}w`;
  if (since < 365 * DAY) return `${Math.floor(since / (30 * DAY))}mo`;
  return `${Math.floor(since / (365 * DAY))}y`;
};

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const graphemes = (text: string): string[] =>
  Array.from(GRAPHEMES.segment(text), (part) => part.segment);

/** East Asian wide and fullwidth ranges, which a terminal draws two cells wide. */
const WIDE = /[ᄀ-ᅟ⺀-〾ぁ-㏿㐀-䶿一-鿿ꀀ-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{20000}-\u{3FFFD}]/u;
const cells = (grapheme: string): number =>
  WIDE.test(grapheme) || /\p{Extended_Pictographic}/u.test(grapheme) ? 2 : 1;

/** The terminal cells `text` takes: wide scripts and emoji count two. */
export const displayWidth = (text: string): number =>
  graphemes(text).reduce((sum, grapheme) => sum + cells(grapheme), 0);

/** The longest run of `parts` that fits `budget` cells. */
const fit = (parts: readonly string[], budget: number): string[] => {
  const kept: string[] = [];
  let used = 0;
  for (const part of parts) {
    used += cells(part);
    if (used > budget) break;
    kept.push(part);
  }
  return kept;
};

/**
 * `text` cut to `max` cells with an ellipsis in the middle, so both ends stay
 * readable; it cuts between graphemes, so an emoji or accent is never split.
 */
const elide = (text: string, max: number): string => {
  if (displayWidth(text) <= max) return text;
  const parts = graphemes(text);
  const headCells = Math.ceil((max - 1) / 2);
  const head = fit(parts, headCells);
  const tail = fit(parts.toReversed(), max - 1 - displayWidth(head.join(""))).toReversed();
  return `${head.join("")}…${tail.join("")}`;
};

/** The dialog is narrow: a title past this many columns loses its end. */
export const TITLE_COLUMNS = 50;
const REPO_COLUMNS = 18;
const ID_COLUMNS = 8;

const repoOf = (cwd: string | null): string =>
  cwd?.trim() ? (cwd.split(/[\\/]/u).findLast(Boolean) ?? cwd) : "?";

/** A host resumes a session from its folder, and of a subagent only the lead. */
const resumeOf = ({ host, id, lead, cwd }: SessionRow): string | null => {
  const argv = resumeArgvOf(host, lead ?? id);
  if (!argv) return null;
  return cwd?.trim() ? personStepsIn(cwd, [argv]) : personLine(argv);
};

/**
 * A row leads with what tells sessions apart, the repo and the branch, then
 * the age and the id's start; the filter matches the title, so all four stay
 * in it. The date, the whole branch, the model and the full id go in the
 * description.
 */
const toOption = (row: SessionRow, now: number): SessionOption => {
  const repo = elide(repoOf(row.cwd), REPO_COLUMNS);
  const tail = `  ${age(row.updatedMs, now)}  ${row.id.slice(0, ID_COLUMNS)}`;
  const room = TITLE_COLUMNS - displayWidth(repo) - tail.length - 2;
  const branch = row.branch && room > 1 ? `  ${elide(row.branch, room)}` : "";
  return {
    title: `${repo}${branch}${tail}`,
    value: row.id,
    description: [
      day(row.updatedMs),
      row.branch,
      row.model,
      row.subagent ? "subagent" : undefined,
      row.id,
    ]
      .filter(Boolean)
      .join(" · "),
    category: row.host,
    resume: resumeOf(row),
  };
};

/** The dialog options for the newest sessions, or the CLI's refusal as an Error. */
export const loadSessionOptions = async (
  run: RunCli = runWorkitCli,
  now: number = Date.now(),
): Promise<SessionOption[]> => {
  const out = await run(["sessions", "list", "--json", "--limit", String(SESSION_LIMIT)]);
  const parsed = JSON.parse(out) as {
    ok: boolean;
    error?: string;
    data?: { sessions?: SessionRow[] };
  };
  if (!parsed.ok) throw new Error(parsed.error ?? "workit sessions list failed");
  return (parsed.data?.sessions ?? []).map((row) => toOption(row, now));
};

/** The slice of OpenCode's TUI `ui.dialog` the picker uses. */
export interface SessionsDialog {
  select(options: {
    readonly title: string;
    readonly placeholder?: string;
    readonly options: readonly SessionOption[];
  }): Promise<string | undefined>;
  alert(options: { readonly title: string; readonly message: string }): Promise<void>;
}

const TITLE = "Workit sessions";

/** Opens the session picker; a pick names the command that resumes it in its own host. */
export const showSessions = async (
  ui: { readonly dialog: SessionsDialog },
  load: () => Promise<SessionOption[]> = loadSessionOptions,
): Promise<void> => {
  let options: SessionOption[];
  try {
    options = await load();
  } catch (error) {
    return ui.dialog.alert({ title: TITLE, message: (error as Error).message });
  }
  if (!options.length)
    return ui.dialog.alert({
      title: TITLE,
      message: "No sessions yet: workit sessions list syncs them from each host's store.",
    });
  const id = await ui.dialog.select({ title: TITLE, placeholder: "Filter sessions", options });
  if (!id) return;
  const resume = options.find(({ value }) => value === id)?.resume;
  await ui.dialog.alert({
    title: id,
    message: resume
      ? `Resume it from a terminal:\n${resume}`
      : "Resume it from its host's own list of sessions.",
  });
};
