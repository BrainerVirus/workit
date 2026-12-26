// `workit_secret`: a value for one command, typed into a hidden field
// (docs/specs/secret-field.md). The tool asks, waits and runs the command
// itself, so the agent never holds a reference that it could use elsewhere.
// The value comes from the window by RPC and stays in this process's memory.
// Events carry an id alone: every client and every plugin gets those.
import { homedir } from "node:os";
import path from "node:path";
import type { Context } from "@opencode/plugin/promise/plugin";
import { readAway } from "@workit-dev/core/src/catch-up-away";
import { openInBrowser } from "@workit-dev/core/src/secret/browser";
import { isThisMachine, type Machine } from "@workit-dev/core/src/secret/machine";
import { openSecretPage, type SecretPage } from "@workit-dev/core/src/secret/page";
import {
  createSecretQuestions,
  FIELD_OFF,
  NOT_RUN,
  type SecretQuestion,
} from "@workit-dev/core/src/secret/questions";
import { refusal, runWithSecret } from "@workit-dev/core/src/secret/run";
import { secretFieldMode } from "@workit-dev/core/src/secret/setting";
import { object, SECRET_RPC, text } from "../secret-rpc";

export const SECRET_TOOL = {
  name: "workit_secret",
  description:
    "Run one command that needs a password, token or login code: the user types it into a hidden field, you get the masked output. Never ask for one in chat.",
  input: object(
    {
      name: { ...text, description: "What to type, e.g. npm login code" },
      why: text,
      command: { ...text, description: "Reads the value from stdin" },
      env: { ...text, description: "Variable to pass it in instead of stdin" },
      workdir: text,
    },
    ["name", "why", "command"],
  ),
} as const;

/** After this without a window that shows the session, any window may ask; after twice this, the browser. */
const NEXT_FIELD = 1_500;

/** The app breaks a line only between words, so the end of a longer one would stand out of sight. */
const breakable = (words: string): string =>
  words.replace(/\S{25,}/gu, (word) => word.replace(/.{8}/gu, "$&\u200B"));

/** What the window shows, all of it from here: the window part has no words. */
const wordsOf = ({ name, why, asker, command, cwd, env }: SecretQuestion) => {
  const lines = command.split("\n");
  return {
    name: breakable(name),
    asker: breakable(asker),
    why: breakable(why),
    only: `Only this command gets it, once${lines.length > 8 ? ` (${lines.length} lines, scroll to read all)` : ""}:`,
    // An empty line has no height.
    command: lines.map((line) => breakable(line) || " "),
    place: breakable(`In ${cwd.replace(homedir(), "~")}${env ? `, as ${env}` : ""}`),
    placeholder: "Type it here",
    promise: "The agent, the chat and the logs never get what you type.",
    decline: "Decline",
    run: "Run it",
  };
};

type Input = { name: string; why: string; command: string; env?: string; workdir?: string };
type Call = {
  sessionID: string;
  agent: string;
  messageID: string;
  id: string;
  signal: AbortSignal;
};
type Asker = { title?: string; parentID?: string };

export const createSecret = async (
  ctx: Context,
  root: string,
  /** Where the permission hook thinks that a session's command runs. */
  workdirs: Map<string, string>,
) => {
  const questions = createSecretQuestions();
  const registration = await ctx.rpc.register(SECRET_RPC, {
    take: async (input) => {
      const { id, local, machine } = input as { id: string; local?: boolean; machine?: Machine };
      if (!(machine ? isThisMachine(machine) : local)) {
        questions.noField(id, "remote");
        return {};
      }
      const taken = questions.take(id);
      if (!taken) return {};
      return { key: taken.key, words: wordsOf(taken) };
    },
    answer: async (input) => {
      const { id, key, value } = input as { id: string; key: string; value?: string };
      return { reached: questions.answer(id, key, value) };
    },
  });
  const run = async (input: Input, call: Call, { title, parentID }: Asker): Promise<string> => {
    if (secretFieldMode(root) === "off") return FIELD_OFF;
    const refused = refusal(input);
    if (refused) return `Not run: ${refused}.`;
    if (readAway()) return NOT_RUN.no_answer;
    const { name, why, command, env, workdir } = input;
    const cwd = path.resolve(root, workdir ?? ".");
    const question: SecretQuestion = {
      name,
      why,
      command,
      env,
      cwd,
      // A title is the model's words too: one short line of it.
      asker: `${parentID ? "A helper" : "The agent"} of "${(title ?? call.sessionID).replace(/\s+/gu, " ").slice(0, 60)}" asks`,
    };
    workdirs.set(call.sessionID, cwd);
    // The host's rules and Workit's own guards judge the command as they judge the shell tool's.
    await ctx.permission.assert({
      sessionID: call.sessionID,
      agent: call.agent,
      source: { type: "tool", messageID: call.messageID, id: call.id },
      action: "shell",
      resources: [question.command],
    } as never);
    const sessions = [call.sessionID, ...(parentID ? [parentID] : [])];
    let asked = "";
    let page: SecretPage | null = null;
    const timers: NodeJS.Timeout[] = [];
    const emit = (id: string, anywhere: boolean) =>
      void registration.events.emit("asked", { id, sessions, anywhere }).catch(() => {});
    const answer = await questions.ask(
      question,
      (id) => {
        asked = id;
        emit(id, false);
        timers.push(
          setTimeout(() => emit(id, true), NEXT_FIELD),
          setTimeout(async () => {
            if (questions.taken(id)) return;
            page = await openSecretPage(questions, id);
            if (!(await openInBrowser(page.url, process.env))) questions.noField(id);
          }, 2 * NEXT_FIELD),
        );
      },
      call.signal,
    );
    timers.forEach(clearTimeout);
    (page as SecretPage | null)?.close();
    void registration.events.emit("over", { id: asked }).catch(() => {});
    if (answer.kind !== "value") return NOT_RUN[answer.kind];
    const { exit, output } = await runWithSecret(question, answer.value, { signal: call.signal });
    return `exit ${exit ?? "none"}\n${output}`;
  };
  return { run, stop: questions.stop };
};
