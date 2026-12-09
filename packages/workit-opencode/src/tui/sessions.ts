// `/sessions` in the OpenCode TUI: a thin client of `workit sessions list
// --json`. The CLI owns index.db and its sync; this file only runs it when the
// command fires and turns its rows into dialog options.
import { execFile } from "node:child_process";
import { locateWorkitCli } from "@workit-dev/core/src/core/cli-locate";

/** The `sessions list --json` row fields the dialog shows. */
interface SessionRow {
  readonly host: string;
  readonly id: string;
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
}

/** Runs the workit CLI with `args` and resolves its stdout, even on a non-zero exit. */
export type RunCli = (args: readonly string[]) => Promise<string>;

const SESSION_LIMIT = 50;

export const runWorkitCli: RunCli = (args) => {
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

const toOption = (row: SessionRow): SessionOption => ({
  title: `${row.id.slice(0, 12)}  ${row.cwd ?? "?"}`,
  value: row.id,
  description: [day(row.updatedMs), row.branch, row.model, row.subagent ? "subagent" : undefined]
    .filter(Boolean)
    .join(" · "),
  category: row.host,
});

/** The dialog options for the newest sessions, or the CLI's refusal as an Error. */
export const loadSessionOptions = async (run: RunCli = runWorkitCli): Promise<SessionOption[]> => {
  const out = await run(["sessions", "list", "--json", "--limit", String(SESSION_LIMIT)]);
  const parsed = JSON.parse(out) as {
    ok: boolean;
    error?: string;
    data?: { sessions?: SessionRow[] };
  };
  if (!parsed.ok) throw new Error(parsed.error ?? "workit sessions list failed");
  return (parsed.data?.sessions ?? []).map(toOption);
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
  if (id)
    await ui.dialog.alert({
      title: id,
      message: `Resume it from a terminal:\nworkit sessions resume ${id}`,
    });
};
