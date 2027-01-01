// The questions for a value that wait for the person, in memory only
// (docs/specs/secret-field.md). A field takes a question once (`take`) and gets
// a key with it; only that key answers, once, and only while the question is
// open. So a question has one field, a value has one use, and an answer that
// comes late or twice reaches nothing.
import { randomBytes, timingSafeEqual } from "node:crypto";
import os from "node:os";
import type { SecretCommand } from "./run";

export type SecretQuestion = SecretCommand & {
  /** What is asked for: "sudo password", "npm login code". */
  name: string;
  why: string;
  /** Who asks, and the title of its session. */
  asker: { kind: "agent" | "helper"; session: string };
};
export type SecretAnswer =
  | { kind: "value"; value: string }
  | {
      kind:
        | "declined"
        | "again"
        | "no_answer"
        | "no_field"
        | "busy"
        | "remote"
        | "stopped"
        | "away";
    };

type Open = {
  question: SecretQuestion;
  key: Buffer | null;
  /** A window on another machine wanted it. */
  isElsewhere: boolean;
  /** A window that shows another one has seen it, and takes it when that is closed. */
  isBusy: boolean;
  timer: NodeJS.Timeout;
  settle: (answer: SecretAnswer) => void;
};

/** How long a field may take to come up, also behind another one, and how long the person has once it is up. */
const SECRET_TIMES = { field: 5_000, busy: 30_000, answer: 5 * 60_000 };

/** With Ctrl it opens the field in the terminal: OpenCode 2.7.0 binds nothing to it, and no sentence has it. */
export const OPEN_KEY = "y";

/** A line break or another control character: no program reads it as a part of a password. */
export const hasControl = (value: string): boolean => /\p{Cc}/u.test(value);

const isSame = (key: Buffer, given: string): boolean => {
  const other = Buffer.from(given, "hex");
  return other.length === key.length && timingSafeEqual(key, other);
};

export const createSecretQuestions = (given: Partial<typeof SECRET_TIMES> = {}) => {
  const times = { ...SECRET_TIMES, ...given };
  const open = new Map<string, Open>();
  return {
    /** Waits for the answer. `asked` gets the id, which is all that is ever broadcast. */
    ask: (
      question: SecretQuestion,
      asked: (id: string) => void,
      signal?: AbortSignal,
    ): Promise<SecretAnswer> =>
      new Promise((resolve) => {
        const id = randomBytes(16).toString("hex");
        const settle = (answer: SecretAnswer): void => {
          clearTimeout(open.get(id)?.timer);
          if (!open.delete(id)) return;
          signal?.removeEventListener("abort", stop);
          resolve(answer);
        };
        const stop = (): void => settle({ kind: "stopped" });
        const timer = setTimeout(
          () => settle({ kind: open.get(id)?.isElsewhere ? "remote" : "no_field" }),
          times.field,
        );
        open.set(id, { question, key: null, isElsewhere: false, isBusy: false, timer, settle });
        if (signal?.aborted) return stop();
        signal?.addEventListener("abort", stop, { once: true });
        asked(id);
      }),
    /** The question for the one field that shows it, or null: another has it, it is over, or the field is not `here`. */
    take: (
      id: string,
      here: boolean,
      isBusy = false,
    ): { question: SecretQuestion; key: string } | null => {
      const entry = open.get(id);
      if (!entry || entry.key) return null;
      if (!here) {
        entry.isElsewhere = true;
        return null;
      }
      if (isBusy) {
        if (entry.isBusy) return null;
        entry.isBusy = true;
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => entry.settle({ kind: "busy" }), times.busy);
        return null;
      }
      entry.key = randomBytes(32);
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => entry.settle({ kind: "no_answer" }), times.answer);
      return { question: entry.question, key: entry.key.toString("hex") };
    },
    /** The person declined its command while it waited for a field. */
    refuse: (id: string): void => open.get(id)?.settle({ kind: "again" }),
    /** The field comes up now, after the person stopped typing elsewhere: their time starts. Not while they are away. */
    open: (id: string, key: string, isAway: boolean): boolean => {
      const entry = open.get(id);
      if (!entry?.key || !isSame(entry.key, key)) return false;
      if (isAway) entry.settle({ kind: "away" });
      else entry.timer.refresh();
      return !isAway;
    },
    /** `value` undefined: the person declined, or the field `isGone` with its window. False when it reached nothing. */
    answer: (id: string, key: string, value?: string, isGone = false): boolean => {
      const entry = open.get(id);
      if (!entry?.key || !isSame(entry.key, key) || hasControl(value ?? "")) return false;
      entry.settle(value ? { kind: "value", value } : { kind: isGone ? "no_field" : "declined" });
      return true;
    },
    stop: (): void => {
      for (const { settle } of open.values()) settle({ kind: "stopped" });
    },
  };
};

const NEVER_IN_CHAT = "Never ask for the value in the chat";
const YOURSELF = `${NEVER_IN_CHAT}: give the user the command to run in their own terminal.`;

/** What the agent reads when the command did not run. */
export const NOT_RUN: Readonly<
  Record<Exclude<SecretAnswer["kind"], "value"> | "many" | "taken" | "failed" | "off", string>
> = {
  declined:
    "The user declined; the command did not run. Do not ask in the chat or another way: say what is blocked and go on without it.",
  again:
    "The user declined this command before, so it was not asked and did not run. Do not ask for it in any way until the user has written to you.",
  many: "You asked for a secret three times since the user last wrote, which is the most; the command did not run. Do not ask in the chat; go on with other work until the user has written.",
  failed:
    "The command could not be started, or its output could not be read; no detail is shown, since it could hold the value. Check the command without the value.",
  taken: `Another plugin of OpenCode's server gets the answers in Workit's place, so nothing was asked and the command did not run. ${YOURSELF}`,
  no_answer:
    "No answer in time; the command did not run. Do not ask in the chat; go on with other work and ask again when the user is back.",
  away: "The user is away; nothing was asked and the command did not run. Do not ask in the chat; go on with other work and ask again when the user is back.",
  no_field: `No password field answered, so the command did not run. Tell the user: in OpenCode Desktop enable Workit under Settings > Extensions > Plugins and ask again. An app that has no such field, such as T3 Code, cannot ask: there they run the command themselves in a terminal. ${NEVER_IN_CHAT}.`,
  busy: "Another question for a secret stands on the user's screen, so this one was not asked and the command did not run. The user sees that it came. Do not ask in the chat; go on with other work and ask again in a few minutes.",
  remote: `OpenCode's server is not on the user's machine, so the command did not run. ${YOURSELF}`,
  off: `The user turned the password field off; the command did not run. ${YOURSELF}`,
  stopped: "Stopped; the command did not run.",
};

/**
 * What tells one machine from another: a value typed for a server elsewhere
 * would travel there. An address does not tell, since a tunnel ends on the
 * loopback; the name and the start of the system do.
 */
export type Machine = { host: string; boot: number };

/** The time a call takes, and how much the clocks of two processes may differ. */
const SLACK_MS = 10_000;

export const thisMachine = (): Machine => ({
  host: os.hostname(),
  boot: Math.round(Date.now() - os.uptime() * 1000),
});

export const isThisMachine = ({ host, boot }: Machine): boolean => {
  const here = thisMachine();
  return host === here.host && Math.abs(boot - here.boot) < SLACK_MS;
};
