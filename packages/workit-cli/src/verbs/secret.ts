// `workit secret run` (docs/specs/secret-field.md): one command that needs a
// password or a login code. The person types it on a page of this machine; the
// agent that runs this verb reads the command's masked output and nothing else.
import path from "node:path";
import { readAway } from "@workit-dev/core/src/catch-up-away";
import { hostSessionFromEnv } from "@workit-dev/core/src/host-session";
import { openInBrowser } from "@workit-dev/core/src/secret/browser";
import { commandOf } from "@workit-dev/core/src/secret/command";
import { openSecretPage, type SecretPage } from "@workit-dev/core/src/secret/page";
import { createSecretQuestions, NOT_RUN } from "@workit-dev/core/src/secret/questions";
import { refusal, runWithSecret } from "@workit-dev/core/src/secret/run";
import { emit, fail, ok, type Io } from "../output";

const USAGE = 'workit secret run --name "<what>" --why "<reason>" [--env <VAR>] -- <command>';

/** Shorter than the time after which Claude Code stops a command, two minutes. */
const ANSWER_MS = 100_000;

const FLAGS = new Set(["--name", "--why", "--env"]);

type Asked = { name: string; why: string; env?: string; command: string };

const parse = (argv: readonly string[]): Asked | null => {
  const end = argv.indexOf("--");
  if (argv[0] !== "run" || end < 0) return null;
  const given: Record<string, string> = {};
  for (let at = 1; at < end; at += 2) {
    if (!FLAGS.has(argv[at]) || at + 1 >= end) return null;
    given[argv[at].slice(2)] = argv[at + 1];
  }
  const { name, why, env } = given;
  return name && why ? { name, why, env, command: commandOf(argv.slice(end + 1)) } : null;
};

export async function run(argv: string[], io: Io): Promise<number> {
  const asked = parse(argv);
  if (!asked)
    return emit(io, fail("invalid_input", "one command and what it needs", { unblock: USAGE }));
  const refused = refusal(asked);
  if (refused) return emit(io, fail("invalid_input", refused, { unblock: USAGE }));
  if (readAway(io.env)) return emit(io, fail("blocked", NOT_RUN.no_answer));
  const questions = createSecretQuestions({ field: 30_000, answer: ANSWER_MS });
  const stopped = new AbortController();
  const stop = (): void => stopped.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const host = hostSessionFromEnv(io.env)?.host ?? "a terminal";
  const question = {
    ...asked,
    cwd: io.cwd,
    asker: `Asked from ${host} in ${path.basename(io.cwd)}`,
  };
  let page: SecretPage | null = null;
  const answer = await questions.ask(
    question,
    async (id) => {
      page = await openSecretPage(questions, id);
      if (!(await openInBrowser(page.url, io.env))) questions.noField(id);
    },
    stopped.signal,
  );
  (page as SecretPage | null)?.close();
  if (answer.kind !== "value") return emit(io, fail("blocked", NOT_RUN[answer.kind]));
  const { exit, output } = await runWithSecret(question, answer.value, {
    signal: stopped.signal,
    base: io.env,
  });
  if (io.json) emit(io, ok({ exit, output }));
  else io.stdout(output);
  return exit ?? 1;
}
