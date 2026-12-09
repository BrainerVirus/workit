// `workit sessions <list|show|search|resume|continue-in|ask|link|time>` (#1047, #1057, docs/specs/index-db.md):
// each subcommand syncs the per-user session index (`<state>/index.db`) from
// the hosts' own stores (Claude Code transcripts, Codex and OpenCode SQLite,
// read-only) first. One parser reads every subcommand's flags; the router has
// already refused a flag the subcommand's usage does not name. Each
// subcommand lives in ./sessions/<name>.ts.
import path from "node:path";
import { isSessionHost, SESSION_HOSTS } from "@workit-dev/core/src/store/index-db/schema";
import { emit, fail, type Io } from "../output";
import { ask, USAGE as ASK_USAGE } from "./sessions/ask";
import { link, USAGE as LINK_USAGE } from "./sessions/link";
import { list, USAGE as LIST_USAGE } from "./sessions/list";
import { CONTINUE_USAGE, continueIn, resume, RESUME_USAGE } from "./sessions/resume";
import { search, USAGE as SEARCH_USAGE } from "./sessions/search";
import type { SessionsArgs } from "./sessions/shared";
import { show, USAGE as SHOW_USAGE } from "./sessions/show";
import { time, USAGE as TIME_USAGE } from "./sessions/time";

const SUBCOMMANDS: Record<
  string,
  { run: (args: SessionsArgs, io: Io) => number | Promise<number>; usage: string }
> = {
  list: { run: list, usage: LIST_USAGE },
  show: { run: show, usage: SHOW_USAGE },
  search: { run: search, usage: SEARCH_USAGE },
  link: { run: link, usage: LINK_USAGE },
  time: { run: time, usage: TIME_USAGE },
  resume: { run: resume, usage: RESUME_USAGE },
  "continue-in": { run: continueIn, usage: CONTINUE_USAGE },
  ask: { run: ask, usage: ASK_USAGE },
};
const USAGE = Object.values(SUBCOMMANDS)
  .map((sub) => sub.usage)
  .join(" | ");
const DEFAULT_LIMIT = 20;

/** `YYYY-MM-DD` as its UTC midnight, or null. */
const dayMs = (value: string): number | null => {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== value ? null : ms;
};

/** Flags as `--name <v>` or `--name=<v>`; any other word, and every word after `--`, is positional. */
const parseArgs = (argv: string[], cwd: string): SessionsArgs | { bad: string } => {
  const args: SessionsArgs = {
    words: [],
    limit: DEFAULT_LIMIT,
    filter: {},
    log: false,
    print: false,
    raw: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") continue;
    if (arg === "--log") {
      args.log = true;
      continue;
    }
    if (arg === "--print") {
      args.print = true;
      continue;
    }
    if (arg === "--") {
      args.words.push(...argv.slice(i + 1));
      break;
    }
    const flag = ["--limit", "--host", "--repo", "--since", "--issue", "--minutes", "--date"].find(
      (name) => arg === name || arg.startsWith(`${name}=`),
    );
    if (flag === undefined) {
      if (arg.startsWith("--")) return { bad: `unknown argument ${arg}` };
      args.words.push(arg);
      continue;
    }
    const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[++i];
    if (flag === "--limit") {
      if (value === undefined || !/^\d+$/u.test(value))
        return { bad: `--limit takes a whole number (0 lists all), got ${value ?? "nothing"}` };
      args.limit = Number(value);
    } else if (flag === "--host") {
      if (value === undefined || !isSessionHost(value))
        return {
          bad: `--host takes one of ${SESSION_HOSTS.join(", ")}, got ${value ?? "nothing"}`,
        };
      args.filter.host = value;
    } else if (flag === "--issue" || flag === "--minutes" || flag === "--date") {
      if (!value) return { bad: `${flag} takes a value` };
      args[flag === "--issue" ? "issue" : flag === "--minutes" ? "minutes" : "date"] = value;
    } else if (flag === "--repo") {
      if (!value) return { bad: "--repo takes a directory" };
      args.filter.repo = path.resolve(cwd, value);
    } else {
      const ms = value === undefined ? null : dayMs(value);
      if (ms === null)
        return { bad: `--since takes a date as YYYY-MM-DD (UTC), got ${value ?? "nothing"}` };
      args.filter.sinceMs = ms;
    }
  }
  return args;
};

export async function run(argv: string[], io: Io): Promise<number> {
  const [name, ...rest] = argv;
  const sub =
    name !== undefined && Object.hasOwn(SUBCOMMANDS, name) ? SUBCOMMANDS[name] : undefined;
  if (sub === undefined)
    return emit(
      io,
      fail("invalid_input", `unknown sessions subcommand ${name ?? "(none)"}`, { unblock: USAGE }),
    );
  const args = parseArgs(rest, io.cwd);
  if ("bad" in args) return emit(io, fail("invalid_input", `${args.bad}: ${sub.usage}`));
  return sub.run({ ...args, raw: argv }, io);
}
