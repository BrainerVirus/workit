// `workit_secret`: a value for one command, typed into a hidden field
// (docs/specs/secret-field.md). The tool asks, waits and runs the command
// itself, so the agent never holds a reference that it could use elsewhere.
// The value comes from the window by RPC and stays in this process's memory.
// Events carry an id alone: every client and every plugin gets those.
import type { Context } from "@opencode/plugin/promise/plugin";
import { appendHookObserved } from "@workit-dev/core/src/ledger";
import { readAway } from "@workit-dev/core/src/catch-up-away";
import { configuredLocale } from "@workit-dev/core/src/catch-up-words";
import { redactText } from "@workit-dev/core/src/forge/redact";
import { inWorkitWorkspace } from "@workit-dev/core/src/hooks/raw-git";
import {
  createSecretQuestions,
  isThisMachine,
  NOT_RUN,
  type Machine,
  type SecretAnswer,
  type SecretQuestion,
} from "@workit-dev/core/src/core/secret/questions";
import { refusal, runWithSecret } from "@workit-dev/core/src/core/secret/run";
import { secretFieldOn } from "@workit-dev/core/src/core/secret/setting";
import { secretWords } from "@workit-dev/core/src/core/secret/words";
import { opencodeShellEnv } from "../cli-path";
import { SECRET_RPC, text } from "../secret-rpc";

export const SECRET_TOOL = {
  name: "workit_secret",
  description:
    "Call this when a command needs a password, token or login code: it opens a hidden field for the user, then runs the command with it. Never ask in chat.",
  input: {
    type: "object",
    properties: {
      name: { ...text, description: "e.g. npm login code" },
      why: text,
      command: { ...text, description: "Gets the value on stdin" },
      env: { ...text, description: "or in this variable" },
    },
    required: ["name", "why", "command"],
  },
} as const;

/** After this without a window that shows the session, any window may ask. */
const ANY_WINDOW_MS = 1_500;
/** What the ledger keeps of a command. */
const COMMAND_LENGTH = 300;

/** Desktop breaks a line only between words, so the end of a longer one would stand out of sight. */
const breakable = (line: string): string =>
  line.replace(/\S{25,}/gu, (word) => word.replace(/.{8}/gu, "$&\u200B"));

/** All the words of the window, which has none of its own. */
const windowWords = (question: SecretQuestion) => {
  const { command, ...words } = secretWords(question, configuredLocale());
  return {
    ...Object.fromEntries(Object.entries(words).map(([key, value]) => [key, breakable(value)])),
    // An empty line has no height.
    command: command.map((line) => breakable(line) || " "),
  };
};

type Input = { name: string; why: string; command: string; env?: string };
type Call = {
  sessionID: string;
  agent: string;
  messageID: string;
  id: string;
  signal: AbortSignal;
};
type Session = { title?: string; parentID?: string; directory: string };

export const createSecret = async (
  ctx: Context,
  /** Where the permission hook thinks that a session's command runs. */
  workdirs: Map<string, string>,
) => {
  const questions = createSecretQuestions();
  const stopped = new AbortController();
  const { events } = await ctx.rpc.register(SECRET_RPC, {
    take: async (input) => {
      const { id, local, machine } = input as { id: string; local?: boolean; machine?: Machine };
      const taken = questions.take(id, machine ? isThisMachine(machine) : local === true);
      if (!taken) return {};
      const { key, question } = taken;
      return {
        key,
        words: machine ? secretWords(question, configuredLocale()) : windowWords(question),
      };
    },
    answer: async (input) => {
      const { id, key, value } = input as { id: string; key: string; value?: string };
      return { reached: questions.answer(id, key, value) };
    },
  });

  const ask = async (
    question: SecretQuestion,
    sessions: string[],
    signal: AbortSignal,
  ): Promise<SecretAnswer> => {
    let asked = "";
    let timer: NodeJS.Timeout | undefined;
    const emit = (id: string, anywhere: boolean) =>
      void events.emit("asked", { id, sessions, anywhere }).catch(() => {});
    const answer = await questions.ask(
      question,
      (id) => {
        asked = id;
        emit(id, false);
        timer = setTimeout(() => emit(id, true), ANY_WINDOW_MS);
      },
      signal,
    );
    clearTimeout(timer);
    void events.emit("over", { id: asked }).catch(() => {});
    return answer;
  };
  /** One question at a time: a window shows one, and a second would find no field. */
  let last: Promise<unknown> = Promise.resolve();
  const askInTurn = (...question: Parameters<typeof ask>): Promise<SecretAnswer> => {
    const next = last.then(() => ask(...question));
    last = next.catch(() => {});
    return next;
  };

  /** What was asked and how it ended, never the value. */
  const record = (
    { name, command, cwd }: SecretQuestion,
    { sessionID, isHelper }: { sessionID: string; isHelper: boolean },
    how: string,
  ): void => {
    try {
      if (!inWorkitWorkspace(cwd)) return;
      const shown = redactText(command).replace(/\s+/gu, " ").slice(0, COMMAND_LENGTH);
      appendHookObserved(cwd, {
        type: "secret.asked",
        actor: { host: "opencode", session: sessionID, agentId: isHelper ? sessionID : null },
        what: `"${redactText(name)}" for \`${shown}\`: ${how}`,
      });
    } catch {
      // Fail open: the person's answer counts without the row too.
    }
  };

  const run = async (input: Input, call: Call, session: Session): Promise<string> => {
    if (!secretFieldOn()) return NOT_RUN.off;
    const refused = refusal(input);
    if (refused) return `Not run: ${refused}.`;
    if (readAway()) return NOT_RUN.away;
    const { sessionID, agent, messageID, id } = call;
    const { title, parentID, directory: cwd } = session;
    const { name, why, command, env } = input;
    const isHelper = parentID !== undefined;
    workdirs.set(sessionID, cwd);
    // The host's rules and Workit's own guards judge the command as they judge the shell tool's.
    await ctx.permission.assert({
      sessionID,
      agent,
      source: { type: "tool", messageID, id },
      action: "shell",
      resources: [command],
    } as never);
    const question: SecretQuestion = {
      name,
      why,
      command,
      env,
      cwd,
      asker: { kind: isHelper ? "helper" : "agent", session: title ?? sessionID },
    };
    const signal = AbortSignal.any([call.signal, stopped.signal]);
    const sessions = parentID ? [sessionID, parentID] : [sessionID];
    const answer = await askInTurn(question, sessions, signal);
    if (answer.kind !== "value") {
      record(question, { sessionID, isHelper }, answer.kind);
      return NOT_RUN[answer.kind];
    }
    const base = { ...process.env, ...opencodeShellEnv(), OPENCODE_SESSION_ID: sessionID };
    const { exit, output } = await runWithSecret(question, answer.value, { signal, base });
    record(question, { sessionID, isHelper }, `ran, exit ${exit ?? "none"}`);
    return `exit ${exit ?? "none"}\n${output}`;
  };
  return {
    run,
    stop: (): void => {
      stopped.abort();
      questions.stop();
    },
  };
};
