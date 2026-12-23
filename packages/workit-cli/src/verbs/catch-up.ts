// `workit catch-up` (docs/specs/catch-up.md): for now its first part, what
// waits for the person. Inside a host it shows the session's own, in a
// terminal the repository's; `--done <n>` closes the one with that number.
import { parseArgs } from "node:util";
import { actorFromEnv } from "@workit-dev/core/src/ledger";
import { settleAsk, waitingForPerson, type OpenAsk } from "@workit-dev/core/src/needs-you";
import { emit, fail, ok, type Io } from "../output";

const USAGE = "workit catch-up [--done <n>] [--json]";

const lineOf = (ask: OpenAsk, at: number): string =>
  `  ${at + 1}. ${ask.via === "text" ? "? " : ""}${ask.text}${ask.recommend ? `  (recommended: ${ask.recommend})` : ""}`;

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
  const needsYou = read.value;
  if (done === undefined)
    return emit(io, ok({ needsYou }), () =>
      needsYou.length ? ["Needs you", ...needsYou.map(lineOf)] : "Needs you   nothing",
    );
  const ask = /^[1-9]\d*$/.test(done) ? needsYou[Number(done) - 1] : undefined;
  if (!ask)
    return emit(
      io,
      fail("not_found", `nothing that waits for you has the number ${done}`, {
        unblock: "workit catch-up lists the numbers",
      }),
    );
  const row = settleAsk(io.cwd, actor, ask);
  if (!row.ok) return emit(io, fail(row.code, row.error));
  return emit(io, ok({ closed: ask }), () => `closed: ${ask.text}`);
}
