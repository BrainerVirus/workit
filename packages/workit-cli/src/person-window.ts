// The question that only the person answers, in a small window of the system:
// for a command that they typed in T3 Code's terminal, which looks like an
// agent's shell, and for an agent of any host. Every rule is in askInWindow, so
// no caller can forget one; anything but a pressed "Allow" is a no. It stops an
// agent or a script that errs, not a program that moves the mouse
// (docs/specs/threat-model.md).
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readAway } from "@workit-dev/core/src/catch-up-away";
import { HOST_SHELL_VARS } from "@workit-dev/core/src/core/host-shell-vars";
import { withOwnedLock } from "@workit-dev/core/src/core/owned-lock";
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

const WAIT_MS = 120_000;
/** Past this nobody reads it in a small window, and it is never cut: a yes is to all of it. */
const MAX_LINES = 30;
const LINE_CHARS = 90;
const KEPT_NOS = 200;

/** One line as it is read: no control or invisible character of an agent's text gets through. */
const visible = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "\uFFFD");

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
type Dialog = {
  args: string[];
  env?: NodeJS.ProcessEnv;
  read: (result: SpawnSyncReturns<string>) => Outcome;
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
          "--ok-label=Allow",
          "--cancel-label=Don't allow",
          "--default-cancel",
          `--timeout=${seconds}`,
          // zenity reads Pango markup, and backslash escapes before that.
          `--text=${paragraphs(
            escaped(shown),
            "\n",
            (text) => `<b>${text}</b>`,
            (text) => `<tt>${text}</tt>`,
          ).replaceAll("\\", "\\\\")}`,
        ],
        read: ({ status, stderr }) =>
          status === 0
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
            "<br>",
            (text) => `<b>${text}</b>`,
            (text) => `<tt>${text}</tt>`,
          )}</qt>`,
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

/** The one place a window opens: see the rules in order. */
export function askInWindow(io: Io, ask: WindowAsk, deps: WindowDeps = {}): WindowAnswer {
  const marker = agentMarker(io.env);
  // A script with no agent and no terminal is nobody's question.
  if (!marker) return { yes: false, why: null };
  const actor = actorFromEnv(io.env);
  const typed =
    (deps.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true)) &&
    !agentMarker({ ...io.env, [HOST_SHELL_VARS.antigravity_t3]: undefined });
  const program = windowProgram(io.env, deps.platform, deps.programs);
  if (!program) return { yes: false, why: null };

  const title = visible(ask.title);
  const change = ask.change.map(visible);
  const shown: Shown = {
    head: typed ? `${title[0]?.toUpperCase()}${title.slice(1)}` : `An agent asks: ${title}`,
    change,
    who: typed ? "You typed this in T3 Code's terminal:" : `${agentName(marker)} wants to run:`,
    command: visible(ask.command),
    foot: `${ask.holds}${typed ? " If it wasn't you, choose Don't allow." : ""}`,
  };
  const lines = [...change, shown.head, shown.command].reduce(
    (sum, line) => sum + Math.ceil(line.length / LINE_CHARS),
    0,
  );
  if (lines > MAX_LINES) return { yes: false, why: null };

  if (readAway(io.env)) return parked(io, ask, title);

  const file = path.join(stateDir(io.env), "person-window.json");
  // Without a session's id a no holds for the day, for that host.
  const session = actor.session ?? `${marker} ${new Date().toISOString().slice(0, 10)}`;
  const key = JSON.stringify([session, title, ...change]);
  const waitMs = deps.waitMs ?? WAIT_MS;
  const outcome = withOwnedLock(`${file}.lock`, 0, (): Outcome | "refused" => {
    const nos = typed ? [] : readNos(file);
    if (nos.includes(key)) return "refused";
    io.stderr("Workit asks in a window on the screen; it waits 2 minutes for the answer.\n");
    const dialog = dialogOf(program, shown, waitMs);
    const result = spawnSync(program, dialog.args, {
      encoding: "utf8",
      // A little later than the program's own limit; kdialog and Windows have none.
      timeout: waitMs * 1.05,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...io.env,
        // Without this GTK and Qt look for a Wayland screen that nobody named.
        ...(io.env.WAYLAND_DISPLAY ? {} : { GDK_BACKEND: "x11", QT_QPA_PLATFORM: "xcb" }),
        ...dialog.env,
      },
    });
    const timedOut =
      result.error !== undefined && "code" in result.error && result.error.code === "ETIMEDOUT";
    const answer = timedOut ? "timeout" : result.error ? "failed" : dialog.read(result);
    if (answer === "no" && !typed)
      fs.writeFileSync(file, JSON.stringify([...nos, key].slice(-KEPT_NOS)), { mode: 0o600 });
    return answer;
  });

  switch (outcome) {
    case "yes":
      // Without a repository there is no ledger to write to.
      appendObserved(io.cwd, {
        type: "person.allowed",
        what: title,
        change,
        command: shown.command,
        by: typed ? "person" : agentName(marker),
        via: "window",
        actor,
      });
      return { yes: true };
    case "no":
    case "refused":
      return {
        yes: false,
        why: `the user chose "Don't allow"${outcome === "refused" ? " for this change earlier in this session, so it was not asked again" : ""}`,
        unblock: "do not ask for this again in this session: go on without it, or end your turn",
      };
    case "timeout":
      return {
        yes: false,
        why: "nobody answered the window in 2 minutes",
        unblock: `ask the user whether they are there, then run it again: ${ask.command}`,
      };
    case null:
      return {
        yes: false,
        why: "another window of Workit waits for the user, and only one opens at a time",
        unblock: `run it again once that one is answered: ${ask.command}`,
      };
    default:
      return { yes: false, why: null };
  }
}

const readNos = (file: string): string[] => {
  try {
    const kept: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(kept) ? kept.filter((key) => typeof key === "string") : [];
  } catch {
    return [];
  }
};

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
