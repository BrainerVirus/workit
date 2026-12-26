// `workit secret run` (docs/specs/secret-field.md): one command that needs a
// password or a login code. The person types it on a page of this machine; the
// agent that runs this verb reads the command's masked output and nothing else.
import path from "node:path";
import { readAway } from "@workit-dev/core/src/catch-up-away";
import { configuredLocale } from "@workit-dev/core/src/catch-up-words";
import { workspaceNameOf } from "@workit-dev/core/src/core/workspace-setting";
import { hostLabel } from "@workit-dev/core/src/host-session";
import { openInBrowser } from "@workit-dev/core/src/secret/browser";
import { commandOf } from "@workit-dev/core/src/secret/command";
import { openSecretPage, type SecretPage } from "@workit-dev/core/src/secret/page";
import {
  createSecretQuestions,
  FIELD_OFF,
  NOT_RUN,
  type SecretQuestion,
} from "@workit-dev/core/src/secret/questions";
import { refusal, runWithSecret } from "@workit-dev/core/src/secret/run";
import {
  isSecretFieldMode,
  SECRET_FIELD_MODES,
  secretFieldMode,
  writeSecretFieldMode,
} from "@workit-dev/core/src/secret/setting";
import { emit, fail, ok, type Io } from "../output";

const USAGE =
  'workit secret run --name "<what>" --why "<reason>" [--env <VAR>] -- <command> | workit secret [set on|off [--workspace]]';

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

const MEANS = {
  on: "an agent may ask you to type a password or a code for one command into a hidden field",
  off: "no field opens; an agent gives you the command to run yourself",
} as const;

/** `workit secret [set on|off [--workspace]]`: what holds here, or a change of it. */
const setting = (argv: string[], io: Io): number => {
  const invalid = (error: string) => emit(io, fail("invalid_input", error, { unblock: USAGE }));
  const [verb, set, ...rest] = argv;
  const here = rest[0] === "--workspace";
  if (
    verb !== undefined &&
    (verb !== "set" || !isSecretFieldMode(set) || rest.length > (here ? 1 : 0))
  )
    return invalid(
      `set takes ${SECRET_FIELD_MODES.join(" or ")}, and --workspace for this workspace alone`,
    );
  const workspace = workspaceNameOf(io.cwd);
  if (here && !workspace)
    return emit(io, fail("not_found", "this folder is in no workspace of workspaces.json"));
  if (isSecretFieldMode(set))
    try {
      writeSecretFieldMode(set, here ? workspace : null);
    } catch (error) {
      return emit(io, fail("unavailable", (error as Error).message));
    }
  const mode = secretFieldMode(io.cwd);
  return emit(io, ok({ secretField: mode, workspace }), () =>
    set !== undefined && mode !== set
      ? `secret field: ${set} everywhere else; the workspace ${workspace} has its own: ${mode} (change it with --workspace)`
      : `secret field: ${mode}${here ? ` in ${workspace}` : ""}: ${MEANS[mode]}`,
  );
};

export async function run(argv: string[], io: Io): Promise<number> {
  if (argv[0] !== "run") return setting(argv, io);
  const asked = parse(argv);
  if (!asked)
    return emit(io, fail("invalid_input", "one command and what it needs", { unblock: USAGE }));
  if (secretFieldMode(io.cwd) === "off") return emit(io, fail("blocked", FIELD_OFF));
  const refused = refusal(asked);
  if (refused) return emit(io, fail("invalid_input", refused, { unblock: USAGE }));
  if (readAway(io.env)) return emit(io, fail("blocked", NOT_RUN.no_answer));
  const questions = createSecretQuestions({ field: 30_000, answer: ANSWER_MS });
  const stopped = new AbortController();
  const stop = (): void => stopped.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const question: SecretQuestion = {
    ...asked,
    cwd: io.cwd,
    asker: { kind: "host", name: hostLabel(io.env), folder: path.basename(io.cwd) },
  };
  let page: SecretPage | null = null;
  const answer = await questions.ask(
    question,
    async (id) => {
      page = await openSecretPage(questions, id, configuredLocale());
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
