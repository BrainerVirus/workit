// The question that only the person answers, in a small window of the system:
// for a command that they typed in T3 Code's terminal, which looks like an
// agent's shell, and for an agent of any host. Every rule is in askInWindow, so
// no caller can forget one; anything but a pressed "Allow" is a no. It stops an
// agent or a script that errs, not a program that moves the mouse
// (docs/specs/threat-model.md).
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readAway } from "@workit-dev/core/src/catch-up-away";
import { HOST_SHELL_VARS } from "@workit-dev/core/src/core/host-shell-vars";
import { accountHome } from "@workit-dev/core/src/core/account-home";
import { takeOwnedLock } from "@workit-dev/core/src/core/owned-lock";
import { identity, procTree } from "@workit-dev/core/src/core/proc-tree";
import { writeFileAtomic } from "@workit-dev/core/src/core/safe-write";
import { stateDir } from "@workit-dev/core/src/core/workit-paths.mjs";
import { windowProgram } from "@workit-dev/core/src/hooks/delivery-verbs";
import { parkAsk } from "@workit-dev/core/src/hooks/needs-you";
import type { HookInput } from "@workit-dev/core/src/hooks/protocol";
import { actorFromEnv, appendObserved } from "@workit-dev/core/src/ledger";
import { shortId } from "@workit-dev/core/src/needs-you";
import type { Io } from "./output";
import { agentMarker, agentName } from "./upgrade/agent-marker";

export type WindowAsk = {
  /** What a yes does, as a question that starts in lower case: "allow merging in shop?" */
  title: string;
  /** From what to what, one line each. */
  change: readonly string[];
  command: string;
  /** How long a yes holds. */
  holds: string;
  /**
   * What makes it the same question after a no (default: `title` and `change`),
   * where those have words that an agent may reword, such as its reason.
   */
  same?: readonly string[];
};

export type WindowAnswer =
  | { yes: true }
  /** `why` is null when no window could ask: the caller refuses as it does without one. */
  | { yes: false; why: null }
  | { yes: false; why: string; unblock: string };

/** Test seams: the system, its window programs and the wait. */
export type WindowDeps = {
  platform?: NodeJS.Platform;
  programs?: readonly string[];
  waitMs?: number;
  /** A TTY on both ends (default: this process's own). */
  interactive?: boolean;
};

/** Hosts often end a call at 120 s: the window is gone before that. */
const WAIT_MS = 100_000;
/** What fits on a screen of 800 x 600 with its buttons. Never cut: a yes is to all of it. */
const MAX_ROWS = 20;
/** So wide is the window: in letters of the text, and in those of bold text or code. */
const COLUMNS = { text: 76, wide: 68 };
const KEPT_NOS = 200;
/** So many windows of one session without a yes, and the person has to say something first. */
const MAX_UNANSWERED = 3;

/**
 * One line as it is read: no control or invisible character of an agent's text
 * gets through, nor a third mark on one letter, which would cover other lines.
 */
const visible = (text: string): string =>
  text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "\uFFFD").replace(/(?<=\p{M}{2})\p{M}/gu, "\uFFFD");

/** About how many columns a character takes; one that nobody can tell counts as wide. */
const cells = (char: string): number => {
  const code = char.codePointAt(0) ?? 0;
  if (code < 0x0600 || (code >= 0x2000 && code < 0x2c00))
    return /[\p{Lu}mw@%]/u.test(char) ? 1.7 : 1;
  if (code < 0x2000 || code < 0xd800 || (code >= 0x1f000 && code < 0x1fb00)) return 2;
  return 12;
};
const width = (text: string): number => {
  let sum = 0;
  for (const char of text) sum += cells(char);
  return sum;
};

/**
 * `text` in rows that fit: at a space, else inside the word. A program wraps
 * only at a space, and one long word pushes its buttons off the screen.
 */
const fitted = (text: string, columns = COLUMNS.text): string => {
  const rows: string[] = [];
  let row = "";
  for (const char of text) {
    if (width(row) + cells(char) > columns) {
      const space = row.lastIndexOf(" ") + 1;
      const at = row.slice(0, space).trim() ? space : row.length;
      rows.push(row.slice(0, at));
      row = row.slice(at);
    }
    row += char;
  }
  return [...rows, row].join("\n");
};

type Shown = { head: string; change: string[]; who: string; command: string; foot: string };

const paragraphs = (shown: Shown, line: string, bold: Mark = same, code: Mark = same): string =>
  [
    bold(shown.head),
    ...(shown.change.length ? [shown.change.join(line)] : []),
    `${shown.who}${line}${code(shown.command)}`,
    shown.foot,
  ].join(line + line);
type Mark = (text: string) => string;
const same: Mark = (text) => text;

const escaped = (shown: Shown): Shown => {
  const escape = (text: string) =>
    text.replace(/[&<>"']/gu, (char) => `&#${String(char.codePointAt(0))};`);
  return {
    head: escape(shown.head),
    change: shown.change.map(escape),
    who: escape(shown.who),
    command: escape(shown.command),
    foot: escape(shown.foot),
  };
};

const MAC_SCRIPT = [
  "on run argv",
  'display dialog (item 1 of argv) with title "Workit" buttons {"Don\'t allow", "Allow"} default button 1 cancel button 1 with icon caution giving up after (item 2 of argv as integer)',
  "end run",
];
const WINDOWS_SCRIPT =
  "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show($env:WORKIT_WINDOW_TEXT, 'Workit', 'YesNo', 'Warning', 'Button2')";

type Outcome = "yes" | "no" | "timeout" | "failed";
type Ended = { status: number | null; stdout: string; stderr: string };
type Dialog = {
  args: string[];
  env?: NodeJS.ProcessEnv;
  read: (ended: Ended) => Outcome;
};

/** How each program asks, with "Don't allow" as its default, and what its end means. */
const dialogOf = (program: string, shown: Shown, waitMs: number): Dialog => {
  const seconds = String(Math.ceil(waitMs / 1000));
  switch (path.basename(program).toLowerCase()) {
    case "zenity":
      return {
        args: [
          "--question",
          "--title=Workit",
          "--width=560",
          // Only these two buttons, the first with the focus. The pressed one is
          // printed; an exit status alone is never a yes.
          "--switch",
          "--extra-button=Don't allow",
          "--extra-button=Allow",
          `--timeout=${seconds}`,
          // zenity reads Pango markup, and backslash escapes before that.
          `--text=${paragraphs(
            escaped(shown),
            "\n",
            (text) => `<b>${text}</b>`,
            (text) => `<tt>${text}</tt>`,
          ).replaceAll("\\", "\\\\")}`,
        ],
        read: ({ status, stdout, stderr }) =>
          stdout.trim() === "Allow" && status === 1
            ? "yes"
            : status === 5
              ? "timeout"
              : // It also ends with 1 when it cannot open at all.
                status === 1 && !/open display/iu.test(stderr)
                ? "no"
                : "failed",
      };
    case "kdialog":
      return {
        // Its warning has "no" as the default button.
        args: [
          "--title=Workit",
          "--yes-label=Allow",
          "--no-label=Don't allow",
          "--warningyesno",
          `<qt>${paragraphs(
            escaped(shown),
            "\n",
            (text) => `<b>${text}</b>`,
            (text) => `<tt>${text}</tt>`,
          ).replaceAll("\n", "<br>")}</qt>`,
        ],
        read: ({ status }) =>
          status === 0 ? "yes" : status === 1 || status === 2 ? "no" : "failed",
      };
    case "osascript":
      return {
        args: [...MAC_SCRIPT.flatMap((line) => ["-e", line]), paragraphs(shown, "\n"), seconds],
        read: ({ status, stdout, stderr }) =>
          status === 0 && stdout.trim() === "button returned:Allow, gave up:false"
            ? "yes"
            : stdout.includes("gave up:true")
              ? "timeout"
              : stderr.includes("-128")
                ? "no"
                : "failed",
      };
    default:
      return {
        args: ["-NoProfile", "-NonInteractive", "-STA", "-Command", WINDOWS_SCRIPT],
        env: {
          WORKIT_WINDOW_TEXT: `${paragraphs(shown, "\n")}\n\nYes allows it. No does not.`,
        },
        read: ({ status, stdout }) =>
          status === 0 && stdout.trim() === "Yes"
            ? "yes"
            : stdout.trim() === "No"
              ? "no"
              : "failed",
      };
  }
};

/**
 * All that a window program gets of this environment: where its screen is, and
 * how it looks. Its home is the account's, so no other settings are read.
 */
const SCREEN_ENV = [
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_CURRENT_DESKTOP",
  "GTK_THEME",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
];
const WINDOWS_ENV = { SystemRoot: "C:\\Windows", windir: "C:\\Windows", SystemDrive: "C:" };
export const windowEnv = (
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv => {
  const home = accountHome();
  return {
    ...Object.fromEntries(SCREEN_ENV.flatMap((name) => (env[name] ? [[name, env[name]]] : []))),
    ...(home ? { HOME: home } : {}),
    ...(platform === "win32" ? { ...WINDOWS_ENV, ...(home ? { USERPROFILE: home } : {}) } : {}),
    // Without this GTK and Qt look for a Wayland screen that nobody named.
    ...(env.WAYLAND_DISPLAY ? {} : { GDK_BACKEND: "x11", QT_QPA_PLATFORM: "xcb" }),
  };
};

/** What is kept between calls, for all sessions of this machine. */
type Kept = {
  nos: string[];
  /** Per session: windows since the last yes, and when the last one opened (epoch ms). */
  unanswered: Record<string, { count: number; at: number }>;
  /** The window that is open now, for the call after one that was killed. */
  open?: { pid: number; start: string | null; until: number };
};
const readKept = (file: string): Kept => {
  try {
    const { nos, unanswered, open } = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Kept>;
    return {
      nos: Array.isArray(nos) ? nos : [],
      unanswered: unanswered && typeof unanswered === "object" ? unanswered : {},
      ...(typeof open?.pid === "number" ? { open } : {}),
    };
  } catch {
    return { nos: [], unanswered: {} };
  }
};

/** When the person last typed something to an agent on this machine (hooks/person-seen.ts); 0: never. */
const lastSpoke = (env: NodeJS.ProcessEnv): number =>
  fs.statSync(path.join(stateDir(env), "person.seen"), { throwIfNoEntry: false })?.mtimeMs ?? 0;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Closes the window of a call that was killed. False: it may be open still. */
const closeOrphan = async ({ open }: Kept): Promise<boolean> => {
  if (!open) return true;
  const isOpen = () => identity(open.pid, open.start);
  // Nobody can tell whose process it is: wait until its time is over.
  if (isOpen() === "unknown") return Date.now() > open.until;
  if (isOpen() !== "same") return true;
  process.kill(open.pid, "SIGKILL");
  for (let tries = 0; tries < 40 && isOpen() === "same"; tries += 1) await sleep(25);
  return true;
};

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** Runs the dialog to its end. It never outlives this process, but for a SIGKILL. */
const runDialog = (
  program: string,
  dialog: Dialog,
  env: NodeJS.ProcessEnv,
  waitMs: number,
  hooks: { opened: (pid: number) => void; stopped: () => void },
): Promise<Outcome> =>
  new Promise((resolve) => {
    const child = spawn(program, dialog.args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...env, ...dialog.env },
    });
    const close = () => void child.kill("SIGKILL");
    const onSignal = (signal: NodeJS.Signals) => {
      close();
      hooks.stopped();
      settle("failed");
      process.kill(process.pid, signal);
    };
    let timedOut = false;
    // A little later than the program's own limit; kdialog and Windows have none.
    const timer = setTimeout(() => {
      timedOut = true;
      close();
    }, waitMs * 1.05);
    const settle = (outcome: Outcome) => {
      clearTimeout(timer);
      process.off("exit", close);
      for (const signal of SIGNALS) process.off(signal, onSignal);
      resolve(outcome);
    };
    process.once("exit", close);
    for (const signal of SIGNALS) process.once(signal, onSignal);
    const said = { stdout: "", stderr: "" };
    for (const stream of ["stdout", "stderr"] as const)
      child[stream].setEncoding("utf8").on("data", (text: string) => void (said[stream] += text));
    child.once("error", () => settle("failed"));
    child.once("close", (status) =>
      settle(timedOut ? "timeout" : dialog.read({ status, ...said })),
    );
    if (child.pid !== undefined) hooks.opened(child.pid);
  });

/** One change is the same in any order, of its lines and of a list in one. */
const sameness = (ask: WindowAsk, title: string, change: readonly string[]): string[] =>
  ask.same
    ? [...ask.same]
    : [
        title,
        ...change
          .map((line) =>
            line
              .split(" \u2192 ")
              .map((side) => side.split(", ").toSorted().join(", "))
              .join(" \u2192 "),
          )
          .toSorted(),
      ];

/** The one place a window opens: see the rules in order. */
export async function askInWindow(
  io: Io,
  ask: WindowAsk,
  deps: WindowDeps = {},
): Promise<WindowAnswer> {
  const marker = agentMarker(io.env);
  // A script with no agent and no terminal is nobody's question.
  if (!marker) return { yes: false, why: null };
  const actor = actorFromEnv(io.env);
  const typed =
    (deps.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true)) &&
    !agentMarker({ ...io.env, [HOST_SHELL_VARS.antigravity_t3]: undefined });
  const program = windowProgram(io.env, deps.platform, deps.programs);
  if (!program) return { yes: false, why: null };

  const size = [ask.title, ...ask.change, ask.command].join("").length;
  if (size > MAX_ROWS * COLUMNS.text) return { yes: false, why: null };
  const title = visible(ask.title);
  const change = ask.change.map(visible);
  const command = visible(ask.command);
  const shown: Shown = {
    head: fitted(
      typed ? `${title[0]?.toUpperCase()}${title.slice(1)}` : `An agent asks: ${title}`,
      COLUMNS.wide,
    ),
    change: change.map((line) => fitted(line)),
    who: typed ? "You typed this in T3 Code's terminal:" : `${agentName(marker)} wants to run:`,
    command: fitted(command, COLUMNS.wide),
    foot: fitted(`${ask.holds}${typed ? " If it wasn't you, choose Don't allow." : ""}`),
  };
  if (paragraphs(shown, "\n").split("\n").length > MAX_ROWS) return { yes: false, why: null };

  if (readAway(io.env)) return parked(io, ask, title);

  const file = path.join(stateDir(io.env), "person-window.json");
  // Without a session's id a no holds for the day, for that host.
  const session = actor.session ?? `${marker} ${new Date().toISOString().slice(0, 10)}`;
  const key = JSON.stringify([session, ...sameness(ask, title, change)]);
  const waitMs = deps.waitMs ?? WAIT_MS;
  const busy: WindowAnswer = {
    yes: false,
    why: "another window of Workit waits for the user, and only one opens at a time",
    unblock: `run it again once that one is answered: ${ask.command}`,
  };
  let release: (() => void) | null;
  try {
    release = takeOwnedLock(`${file}.lock`, 0);
  } catch {
    // Without a folder to keep a no in, nothing is asked.
    return { yes: false, why: null };
  }
  if (!release) return busy;
  let outcome: Outcome;
  try {
    const kept = readKept(file);
    if (!typed && kept.nos.includes(key))
      return refusedBy(" for this change earlier in this session, so it was not asked again");
    const before = kept.unanswered[session];
    const count = before && before.at >= lastSpoke(io.env) ? before.count : 0;
    if (!typed && count >= MAX_UNANSWERED)
      return {
        yes: false,
        why: `${MAX_UNANSWERED} windows of this session had no yes, so no other opens until the user writes again`,
        unblock: "go on without it, or end your turn and say what you need it for",
      };
    if (!(await closeOrphan(kept))) return busy;
    const keep = (next: Partial<Kept>) => {
      Object.assign(kept, next);
      writeFileAtomic(file, JSON.stringify(kept), 0o600);
    };
    const others = Object.fromEntries(
      Object.entries(kept.unanswered)
        .filter(([name]) => name !== session)
        .slice(-KEPT_NOS),
    );
    try {
      // Before it opens: a call that is killed had its window too.
      keep({
        open: undefined,
        unanswered: typed
          ? kept.unanswered
          : { ...others, [session]: { count: count + 1, at: Date.now() } },
      });
    } catch {
      return { yes: false, why: null };
    }
    const keepIfPossible = (next: Partial<Kept>) => {
      try {
        keep(next);
      } catch {
        // The person's answer stands without it.
      }
    };
    io.stderr(
      `Workit asks in a window on the screen; it waits ${WAIT_MS / 1000} seconds for the answer.\n`,
    );
    outcome = await runDialog(
      program,
      dialogOf(program, shown, waitMs),
      windowEnv(io.env, deps.platform),
      waitMs,
      {
        opened: (pid) =>
          keepIfPossible({
            open: { pid, start: procTree.start(pid), until: Date.now() + waitMs * 1.05 },
          }),
        stopped: release,
      },
    );
    keepIfPossible({
      open: undefined,
      ...(outcome === "no" && !typed ? { nos: [...kept.nos, key].slice(-KEPT_NOS) } : {}),
      // It never opened, or the person said yes: nobody was bothered.
      ...(outcome === "yes" && !typed ? { unanswered: others } : {}),
      ...(outcome === "failed" && !typed
        ? { unanswered: { ...others, ...(before ? { [session]: before } : {}) } }
        : {}),
    });
  } finally {
    release();
  }

  switch (outcome) {
    case "yes":
      // Without a repository there is no ledger to write to.
      appendObserved(io.cwd, {
        type: "person.allowed",
        what: title,
        change,
        command,
        by: typed ? "person" : agentName(marker),
        via: "window",
        actor,
      });
      return { yes: true };
    case "no":
      return refusedBy("");
    case "timeout":
      return {
        yes: false,
        why: `nobody answered the window in ${WAIT_MS / 1000} seconds`,
        unblock: `ask the user whether they are there, then run it again: ${ask.command}`,
      };
    default:
      return { yes: false, why: null };
  }
}

const refusedBy = (when: string): WindowAnswer => ({
  yes: false,
  why: `the user chose "Don't allow"${when}`,
  unblock: "do not ask for this again in this session: go on without it, or end your turn",
});

/** The person is away: the question waits for them in the list, as an agent's others do. */
const parked = (io: Io, ask: WindowAsk, title: string): WindowAnswer => {
  const { host, session } = actorFromEnv(io.env);
  const input: HookInput = {
    host: host as HookInput["host"],
    cwd: io.cwd,
    session: { id: session ?? "", agentId: null, agentType: null, parentId: null },
    permissionMode: null,
    transcriptPath: null,
    event: { kind: "context.turn" },
  };
  const kept = session
    ? parkAsk(input, `${title[0]?.toUpperCase()}${title.slice(1)} (${ask.command})`, {})
    : null;
  return {
    yes: false,
    why: `the user is away, so no window opened${kept ? `; the question is parked for them as [${shortId(kept)}]` : ""}`,
    unblock: kept
      ? `go on with what it does not block; say what you recommend: workit away --park ${shortId(kept)} --recommend "<answer>"`
      : "put it in your **Needs you** list and go on with what it does not block; when they are back: workit away --end",
  };
};
