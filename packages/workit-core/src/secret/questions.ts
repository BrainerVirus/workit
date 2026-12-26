// The questions for a value that wait for the person, in memory only
// (docs/specs/secret-field.md). A field takes a question once (`take`) and gets
// a key with it; only that key answers, once, and only while the question is
// open. So a question has one field, a value has one use, and an answer that
// comes late or twice reaches nothing.
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { SecretCommand } from "./run";

export type SecretQuestion = SecretCommand & {
  /** What is asked for: "sudo password", "npm login code". */
  name: string;
  why: string;
  asker:
    | { kind: "agent" | "helper"; /** Its title. */ session: string }
    | { kind: "host"; /** Null: a plain terminal. */ name: string | null; folder: string };
};
export type SecretAnswer =
  | { kind: "value"; value: string }
  | { kind: "declined" | "no_answer" | "no_field" | "remote" | "stopped" };

type Open = SecretQuestion & {
  key: Buffer | null;
  timer: NodeJS.Timeout;
  settle: (answer: SecretAnswer) => void;
};

type SecretTimes = {
  /** How long a field may take to come up. */
  field: number;
  /** How long the person has once it is up. */
  answer: number;
};
const SECRET_TIMES: SecretTimes = { field: 30_000, answer: 5 * 60_000 };

const same = (key: Buffer, given: string): boolean => {
  const other = Buffer.from(given, "hex");
  return other.length === key.length && timingSafeEqual(key, other);
};

export const createSecretQuestions = (times: SecretTimes = SECRET_TIMES) => {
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
        const timer = setTimeout(() => settle({ kind: "no_field" }), times.field);
        open.set(id, { ...question, key: null, timer, settle });
        if (signal?.aborted) return stop();
        signal?.addEventListener("abort", stop, { once: true });
        asked(id);
      }),
    /** The question for the one field that shows it, or null: another has it, or it is over. */
    take: (id: string): (SecretQuestion & { key: string }) | null => {
      const question = open.get(id);
      if (!question || question.key) return null;
      question.key = randomBytes(32);
      clearTimeout(question.timer);
      question.timer = setTimeout(() => question.settle({ kind: "no_answer" }), times.answer);
      const { name, why, asker, command, cwd, env } = question;
      return { name, why, asker, command, cwd, env, key: question.key.toString("hex") };
    },
    /** Nothing here can show it, or only a window of another machine; a field that has it goes on. */
    noField: (id: string, kind: "no_field" | "remote" = "no_field"): void => {
      const question = open.get(id);
      if (!question?.key) question?.settle({ kind });
    },
    /** A field shows it, or it is over. */
    taken: (id: string): boolean => open.get(id)?.key !== null,
    /** `value` undefined: the person declined. False when it reached nothing. */
    answer: (id: string, key: string, value?: string): boolean => {
      const question = open.get(id);
      if (!question?.key || !same(question.key, key)) return false;
      question.settle(value ? { kind: "value", value } : { kind: "declined" });
      return true;
    },
    stop: (): void => {
      for (const { settle } of open.values()) settle({ kind: "stopped" });
    },
  };
};
export type SecretQuestions = ReturnType<typeof createSecretQuestions>;

/** What the agent reads when the command did not run. */
export const NOT_RUN: Readonly<Record<Exclude<SecretAnswer["kind"], "value">, string>> = {
  declined:
    "The user declined; the command did not run. Do not ask in the chat or another way: say what is blocked and go on without it.",
  no_answer:
    "No answer in time; the command did not run. Do not ask in the chat; go on with other work and ask again when the user is back.",
  no_field:
    "No field could open here; the command did not run. Never ask for the value in the chat: give the user the command to run in their own terminal.",
  remote:
    "OpenCode's server is not on the user's machine, so the command did not run. Never ask for the value in the chat: give the user the command to run in their own terminal.",
  stopped: "Stopped; the command did not run.",
};

/** The same, when the person turned the field off. */
export const FIELD_OFF =
  "The user turned the secret field off; the command did not run. Never ask for the value in the chat: give the user the command to run in their own terminal.";
