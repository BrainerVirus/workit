// `workit sessions ask <id|prefix> <question> [--host <h>] [--print]` asks a
// host run headless (default: the session's own host) a question about a
// session, from the session's cwd. The prompt is the question plus the resume
// brief's pointers (source host, id, transcript path, git and ledger state);
// the host reads the transcript itself. Workit never writes a host format.
import type { HostName } from "@workit-dev/core/src/store/index-db/schema";
import { emit, fail, type Io } from "../../output";
import { launchFrom, resumeBrief } from "./resume";
import type { SessionsArgs } from "./shared";

export const USAGE = "workit sessions ask <id|prefix> <question> [--host <host>] [--print]";

/** Each host's one-shot, non-interactive form: it prints the answer and exits. */
const HEADLESS: Record<HostName, (prompt: string) => string[]> = {
  "claude-code": (prompt) => ["claude", "-p", prompt],
  codex: (prompt) => ["codex", "exec", prompt],
  opencode: (prompt) => ["opencode", "run", prompt],
  cursor: (prompt) => ["agent", "-p", prompt],
  pi: (prompt) => ["pi", "-p", prompt],
};

export const ask = (args: SessionsArgs, io: Io): Promise<number> | number => {
  const [prefix, ...words] = args.words;
  const question = words.join(" ").trim();
  if (!prefix || !question)
    return emit(io, fail("invalid_input", `ask takes a session id and a question: ${USAGE}`));
  return launchFrom(
    io,
    args,
    prefix,
    (session) => {
      const host = args.filter.host ?? session.host;
      const brief = resumeBrief(
        io,
        session,
        `Answer a question about ${session.host} session ${session.id} from its transcript; read only, change nothing`,
      );
      const prompt = `${brief}\n\nQuestion: ${question}`;
      const { host: from, id, cwd } = session;
      return { host, id, cwd, argv: HEADLESS[host](prompt), from, prompt };
    },
    (data) =>
      `asking ${data.host} (${data.argv.slice(0, 2).join(" ")}): the question and the session's brief go to that host`,
  );
};
