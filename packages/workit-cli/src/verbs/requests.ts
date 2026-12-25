// `workit requests` (docs/specs/requests.md): what the person asked for in this
// repository, as a small model took it down beside their sessions. `--drop <id>`
// corrects it. `--review` puts each message of the last week beside what was
// taken down from it, so that the person can count what is missing and what is
// too much: that count decides whether the list is good enough to be shown.
// `--forget` erases the words, of one request or all there are on this machine:
// the ledger has only ids. When nothing is read, the list says why.
import { parseArgs } from "node:util";
import { actorFromEnv } from "@workit-dev/core/src/ledger";
import {
  dropRequest,
  forgetRequest,
  readRequests,
  reviewRequests,
  whyNotRead,
  type PersonRequest,
  type ReadMessage,
} from "@workit-dev/core/src/requests";
import { endRequests } from "@workit-dev/core/src/hooks/requests";
import { endOld, eraseAll } from "@workit-dev/core/src/requests-texts";
import { createStyle } from "../style";
import { emit, fail, ok, type Io } from "../output";

const USAGE = "workit requests [--all] | --review | --drop <id> | --forget [<id>] [--json]";

const flat = (text: string): string => text.replace(/\s+/gu, " ");
const day = (at: string): string => at.slice(0, 10);

type Light = (part: string) => string;
/** The request inside its sentence: bold on a terminal, else between »«. */
const lightFor = (io: Io): Light => {
  const { enabled, bold } = createStyle({
    stream: io.terminals?.stdout,
    env: io.env,
    json: io.json,
  });
  return (part) => (enabled ? bold(part) : `»${part}«`);
};

const quoted = (words: string, part?: string, light?: Light): string => {
  if (words === "(erased)") return words;
  const [all, own] = [flat(words), flat(part ?? "")];
  // Behind a heading that may say the same.
  const at = own && own !== all && light ? all.lastIndexOf(own) : -1;
  return at < 0 ? `"${all}"` : `"${all.slice(0, at)}${light!(own)}${all.slice(at + own.length)}"`;
};

const requestLines = (request: PersonRequest, light: Light): string[] => {
  const { id, at, words, part, title, before, state, droppedBy } = request;
  const end =
    state === "dropped" ? `  (dropped${droppedBy === "person" ? " by your words" : ""})` : "";
  return [
    `  ${id}  ${day(at)}  ${title ? `${title}  (the small model's title)` : quoted(words, part, light)}${end}`,
    ...(title ? [`          ${quoted(words, part, light)}`] : []),
    ...(before ?? []).map((old) => `          before: "${flat(old)}"`),
  ];
};

const HOW = {
  read: "nothing taken down",
  waiting: "not read yet",
  failed: "not read: the small model gave no usable answer",
  expired: "not read: nobody could read it within a day, or its words were erased",
  withheld: "not read and not kept: it may hold a password or a key",
} as const;

const messageLines = (
  { at, text, how, taken, refused }: ReadMessage,
  nth: number,
  light: Light,
): string[] => [
  `${nth + 1}. ${at.slice(0, 16).replace("T", " ")}  ${text === null ? "(erased)" : flat(text)}`,
  ...taken.map(({ what, id, words, part }) => `     ${what} [${id}] ${quoted(words, part, light)}`),
  ...(taken.length ? [] : [`     ${HOW[how]}`]),
  ...(refused ? [`     ${refused} line${refused === 1 ? "" : "s"} left out: no proof`] : []),
];

const review = (io: Io): number => {
  const read = reviewRequests(io.cwd, io.env);
  if (!read.ok) return emit(io, fail(read.code, read.error));
  const messages = read.value;
  const light = lightFor(io);
  const taken = messages.flatMap((each) => each.taken);
  const count = (kind: string): number => taken.filter(({ what }) => what === kind).length;
  const counts = {
    messages: messages.length,
    taken: count("asked") + count("again"),
    changed: count("changed"),
    dropped: count("dropped"),
    unread: messages.filter(({ how }) => how !== "read").length,
  };
  return emit(io, ok({ ...counts, list: messages }), () => [
    ...messages.flatMap((each, nth) => messageLines(each, nth, light)),
    `The last 7 days: ${counts.messages} messages, ${counts.taken} requests taken down, ${counts.changed} changed, ${counts.dropped} dropped, ${counts.unread} messages not read.`,
    ...(messages.length
      ? [
          "Count by hand: the requests that are missing under their message, and the lines that are no request.",
        ]
      : []),
    ...whyNotRead(io.cwd, { env: io.env }),
  ]);
};

const forget = (io: Io, id: string | undefined): number => {
  try {
    if (id === undefined) {
      const erased = eraseAll(io.env);
      return emit(io, ok({ erased }), () =>
        erased
          ? "erased: the words of every message and request, in all repositories on this machine"
          : "nothing to erase",
      );
    }
    const read = readRequests(io.cwd, { env: io.env });
    if (!read.ok) return emit(io, fail(read.code, read.error));
    const named = id.length < 6 ? [] : read.value.filter(({ item }) => item.startsWith(id));
    if (named.length !== 1)
      return emit(
        io,
        fail("not_found", `--forget takes the id of one request, not "${id}"`, {
          unblock: "workit requests --all",
        }),
      );
    forgetRequest(io.cwd, named[0], io.env);
    return emit(
      io,
      ok({ erased: named[0].id }),
      () => `erased: the words of ${named[0].id} and the messages they stood in`,
    );
  } catch (error) {
    return emit(io, fail("unavailable", (error as Error).message));
  }
};

const drop = (io: Io, id: string): number => {
  const read = readRequests(io.cwd, { env: io.env });
  if (!read.ok) return emit(io, fail(read.code, read.error));
  const open = read.value.filter(({ state }) => state === "asked");
  const named = id.length < 6 ? [] : open.filter(({ item }) => item.startsWith(id));
  if (named.length !== 1)
    return emit(
      io,
      fail("not_found", `--drop takes the id of one open request, not "${id}"`, {
        unblock: open.length ? "workit requests" : "nothing is open",
      }),
    );
  const [request] = named;
  const row = dropRequest(io.cwd, actorFromEnv(io.env), request, io.env);
  if (!row.ok) return emit(io, fail(row.code, row.error));
  return emit(io, ok({ dropped: request }), () => `dropped: ${quoted(request.words)}`);
};

export async function run(argv: string[], io: Io): Promise<number> {
  const invalid = (error: string) => emit(io, fail("invalid_input", error, { unblock: USAGE }));
  let values;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: {
        all: { type: "boolean" },
        review: { type: "boolean" },
        drop: { type: "string" },
        forget: { type: "boolean" },
        json: { type: "boolean" },
      },
      allowPositionals: true,
    }));
  } catch (error) {
    return invalid((error as Error).message);
  }
  if (
    [values.all, values.review, values.forget, values.drop !== undefined].filter(Boolean).length > 1
  )
    return invalid("one of --all, --review, --forget and --drop");
  if (positionals.length > (values.forget ? 1 : 0))
    return invalid(`unexpected argument "${positionals.at(-1)}"`);
  if (values.drop !== undefined) return drop(io, values.drop.trim());
  if (values.forget) return forget(io, positionals[0]?.trim());
  endRequests(io.env);
  endOld(io.env);
  if (values.review) return review(io);
  const read = readRequests(io.cwd, { env: io.env });
  if (!read.ok) return emit(io, fail(read.code, read.error));
  const why = whyNotRead(io.cwd, { env: io.env });
  const requests = read.value.filter(({ state }) => values.all || state === "asked");
  return emit(io, ok({ requests, notRead: why }), () => [
    ...(requests.length
      ? requests.flatMap((each) => requestLines(each, lightFor(io)))
      : ["Nothing taken down is open."]),
    ...why,
  ]);
}
