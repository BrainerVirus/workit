// `workit sessions show <id|prefix>`: one indexed session in full, with its
// title read from the host's own store at display time (never kept).
import { matchPrefix, sessionTitle } from "@workit-dev/core/src/store/index-db/query";
import type { SessionSummary } from "@workit-dev/core/src/store/index-db/sync";
import { emit, fail, ok, type Io } from "../../output";
import { timeOf, withIndex, withWarnings, type SessionsArgs } from "./shared";

export const USAGE = "workit sessions show <id|prefix>";

const count = (value: number | null): string => (value === null ? "-" : String(value));

const detail = (session: SessionSummary & { title: string | null }): string[] => {
  const { tokens } = session;
  const rows: [string, string][] = [
    ["host", session.host],
    ["id", session.id],
    ["title", session.title ?? "-"],
    ...(session.lead ? [["lead", session.lead] as [string, string]] : []),
    ["cwd", session.cwd ?? "-"],
    ["branch", session.branch ?? "-"],
    ["model", session.model ?? "-"],
    ["started", timeOf(session.startedMs)],
    ["updated", timeOf(session.updatedMs)],
    [
      "tokens",
      `${tokens.total} (input ${count(tokens.input)}, output ${count(tokens.output)}, ` +
        `reasoning ${count(tokens.reasoning)}, cache read ${count(tokens.cacheRead)}, ` +
        `cache write ${count(tokens.cacheWrite)})`,
    ],
  ];
  return rows.map(([label, value]) => `${label.padEnd(9)}${value}`);
};

export const show = (args: SessionsArgs, io: Io): number => {
  const [prefix, ...extra] = args.words;
  if (!prefix || extra.length)
    return emit(io, fail("invalid_input", `show takes one session id or prefix: ${USAGE}`));
  return withIndex(io, ({ sessions, warnings }) => {
    const found = matchPrefix(sessions, prefix);
    if (found.length === 0)
      return emit(
        io,
        fail("invalid_input", `no indexed session id starts with ${prefix}`, {
          unblock: "workit sessions list (or search) shows the indexed ids",
        }),
      );
    if (found.length > 1) {
      const candidates = found.map(({ host, id, updatedMs, cwd }) => ({
        host,
        id,
        updatedMs,
        cwd,
      }));
      return emit(
        io,
        fail(
          "invalid_input",
          `${prefix} matches ${found.length} sessions: ${candidates.map((c) => `${c.host} ${c.id}`).join(", ")}`,
          { data: { candidates }, unblock: "give more of the id" },
        ),
      );
    }
    const session = { ...found[0], title: sessionTitle(io.env, found[0].host, found[0].id) };
    return emit(io, withWarnings(ok({ session }), warnings), (data) => detail(data.session));
  });
};
