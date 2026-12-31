// `workit_secret`: a value for one command, typed into a hidden field
// (docs/specs/secret-field.md). The tool asks, waits and runs the command
// itself, so the agent never holds a reference that it could use elsewhere.
// The value comes from the window by RPC and stays in this process's memory.
// Events carry an id alone: every client and every plugin gets those.
import { randomBytes } from "node:crypto";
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
      name: text,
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
/** So many questions may a session and its helpers ask until the person writes again. */
const MOST = 3;
/** Where the permission hook finds the folder of a command of this tool: the event has no other place for it. */
const FOLDER = "workitSecretFolder";

/** The folders for the permission hook: for a command of this tool its own, else what the shell tool noted. */
export const foldersFor = (
  { sessionID, metadata }: { sessionID: string; metadata?: Record<string, unknown> },
  noted: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> => {
  const folder = metadata?.[FOLDER];
  return typeof folder === "string" ? new Map([[sessionID, folder]]) : noted;
};

/** Desktop breaks a line only between words, so the end of a longer one would stand out of sight. */
const breakable = (line: string): string =>
  line.replace(/\S{25,}/gu, (word) => word.replace(/.{8}/gu, "$&\u200B"));

/** All the words of the window, which has none of its own. */
const windowWords = (question: SecretQuestion) => {
  const words = secretWords(question, configuredLocale());
  return Object.fromEntries(Object.entries(words).map(([key, value]) => [key, breakable(value)]));
};

type Input = { name: string; why: string; command: string; env?: string };
type Call = {
  sessionID: string;
  agent: string;
  messageID: string;
  id: string;
  signal: AbortSignal;
};
type Session = {
  /** Of the lead session. */
  title?: string;
  parentID?: string;
  directory: string;
  /** The session of the person, for a helper that of its lead. */
  lead: string;
};
type Refused = Exclude<keyof typeof NOT_RUN, "stopped">;

export const createSecret = async (ctx: Context) => {
  const questions = createSecretQuestions();
  /** Sent through the server to the handler below, to see that it is the one that gets the calls. */
  const marks = new Set<string>();
  /** By lead session, since the person last wrote there: how many questions, and the commands they declined. */
  const turns = new Map<string, { asked: number; declined: Set<string> }>();
  /** By question that is open: whose it is. */
  const asking = new Map<string, { lead: string; command: string }>();
  const stopped = new AbortController();
  const { events } = await ctx.rpc.register(SECRET_RPC, {
    take: async (input) => {
      const { id, local, machine, busy } = input as {
        id: string;
        local?: boolean;
        machine?: Machine;
        busy?: boolean;
      };
      if (marks.delete(id)) return {};
      const { lead = "", command = "" } = asking.get(id) ?? {};
      if (turns.get(lead)?.declined.has(command)) questions.refuse(id);
      const isHere = machine ? isThisMachine(machine) : local === true;
      const taken = questions.take(id, isHere, busy);
      if (!taken) return {};
      const { key, question } = taken;
      return {
        key,
        words: machine ? secretWords(question, configuredLocale()) : windowWords(question),
      };
    },
    open: async (input) => {
      const { id, key } = input as { id: string; key: string };
      return { open: questions.open(id, key, readAway() !== null) };
    },
    answer: async (input) => {
      const { id, key, value, gone } = input as {
        id: string;
        key: string;
        value?: string;
        gone?: boolean;
      };
      return { reached: questions.answer(id, key, value, gone) };
    },
  });

  const ask = async (
    lead: string,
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
        asking.set(id, { lead, command: question.command });
        emit(id, false);
        timer = setTimeout(() => emit(id, true), ANY_WINDOW_MS);
      },
      signal,
    );
    clearTimeout(timer);
    asking.delete(asked);
    void events.emit("over", { id: asked }).catch(() => {});
    return answer;
  };
  /** Whether the server hands the calls of a field to this plugin: one that loads later can take them. */
  const isOurs = async (): Promise<boolean> => {
    const mark = randomBytes(16).toString("hex");
    marks.add(mark);
    await ctx
      .rpc(SECRET_RPC)
      .take({ id: mark })
      .catch(() => {});
    return !marks.delete(mark);
  };
  const turnOf = (lead: string) => {
    const turn = turns.get(lead) ?? { asked: 0, declined: new Set<string>() };
    turns.set(lead, turn);
    return turn;
  };
  /** Why the person is not asked now, or null. */
  const barred = (lead: string, command: string): Refused | null => {
    if (readAway()) return "away";
    const turn = turns.get(lead);
    if (turn?.declined.has(command)) return "again";
    return turn && turn.asked >= MOST ? "many" : null;
  };
  const askOnce = async (
    lead: string,
    question: SecretQuestion,
    sessions: string[],
    signal: AbortSignal,
  ): Promise<SecretAnswer | { kind: Refused }> => {
    if (!(await isOurs())) return { kind: "taken" };
    const bar = barred(lead, question.command);
    if (bar) return { kind: bar };
    turnOf(lead).asked += 1;
    const answer = await ask(lead, question, sessions, signal);
    // Looked up again: they may have written while it waited, and the no came after that.
    if (answer.kind === "declined") turnOf(lead).declined.add(question.command);
    // The person was not asked, and there it says to ask again.
    if (answer.kind === "busy") turnOf(lead).asked = Math.max(0, turnOf(lead).asked - 1);
    return answer;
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
    const { sessionID, agent, messageID, id } = call;
    const { title, parentID, directory: cwd, lead } = session;
    const { name, why, env } = input;
    // One spelling of it: the host's shell tool judges it without the blanks around it too.
    const command = input.command.trim();
    const bar = barred(lead, command);
    if (bar) return NOT_RUN[bar];
    const isHelper = parentID !== undefined;
    // The host's rules and Workit's own guards judge it as the shell tool's: one plain command is one
    // resource there, and in the session's own folder it asks for no other folder.
    await ctx.permission.assert({
      sessionID,
      agent,
      source: { type: "tool", messageID, id },
      action: "shell",
      resources: [command],
      metadata: { [FOLDER]: cwd },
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
    const base = { ...process.env, ...opencodeShellEnv(), OPENCODE_SESSION_ID: sessionID };
    const answer = await askOnce(lead, question, sessions, signal);
    if (answer.kind !== "value") {
      record(question, { sessionID, isHelper }, answer.kind);
      return NOT_RUN[answer.kind];
    }
    const ran = await runWithSecret(question, answer.value, { signal, base });
    const exit = ran?.exit ?? "none";
    record(question, { sessionID, isHelper }, ran ? `ran, exit ${exit}` : "failed");
    return ran ? `exit ${exit}\n${ran.output}` : NOT_RUN.failed;
  };
  return {
    run,
    /** The person wrote in this session: the agent may ask again. */
    typed: (sessionID: string): void => void turns.delete(sessionID),
    stop: (): void => {
      stopped.abort();
      questions.stop();
    },
  };
};
