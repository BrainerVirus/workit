// `workit catch-up` (docs/specs/catch-up.md): for now its first part, what
// waits for the person. Inside a host it shows the session's own, in a
// terminal the repository's; `--done <id>` closes the one with that id. A
// position is no id: another answer may have moved it.
import { parseArgs } from "node:util";
import { actorFromEnv } from "@workit-dev/core/src/ledger";
import { settleAsk, shortId, waitingForPerson, type OpenAsk } from "@workit-dev/core/src/needs-you";
import { emit, fail, ok, type Io } from "../output";

const USAGE = "workit catch-up [--done <id>] [--json]";

const lineOf = (ask: OpenAsk): string =>
  `  ${shortId(ask)}  ${ask.via === "text" ? "? " : ""}${ask.text}${ask.recommend ? `  (recommended: ${ask.recommend})` : ""}`;

export async function run(argv: string[], io: Io): Promise<number> {
  let done: string | undefined;
  try {
    done = parseArgs({
      args: argv,
      options: { done: { type: "string" }, json: { type: "boolean" } },
      allowPositionals: false,
    }).values.done;
  } catch (error) {
    return emit(io, fail("invalid_input", (error as Error).message, { unblock: USAGE }));
  }
  const actor = actorFromEnv(io.env);
  const read = waitingForPerson(io.cwd, actor.session);
  if (!read.ok) return emit(io, fail(read.code, read.error));
  const open = read.value;
  if (done === undefined)
    return emit(io, ok({ needsYou: open.map((ask) => ({ id: shortId(ask), ...ask })) }), () =>
      open.length ? ["Needs you", ...open.map(lineOf)] : "Needs you   nothing",
    );
  // Six characters as shown; more of them when two items share those.
  const named = done.length < 6 ? [] : open.filter((ask) => ask.item.startsWith(done));
  if (named.length !== 1)
    return emit(
      io,
      fail("not_found", `--done takes the id of one open item, not "${done}"`, {
        unblock: open.length
          ? `workit catch-up --done <id>: ${open.map((ask) => `${named.length ? ask.item : shortId(ask)} (${ask.text})`).join(", ")}`
          : "nothing waits for you",
      }),
    );
  const [ask] = named;
  const row = settleAsk(io.cwd, actor, ask);
  if (!row.ok) return emit(io, fail(row.code, row.error));
  return emit(io, ok({ closed: ask }), () => `closed: ${ask.text}`);
}
