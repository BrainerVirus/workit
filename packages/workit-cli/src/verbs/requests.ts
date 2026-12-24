// `workit requests` (docs/specs/requests.md): what the person asked for in this
// repository, as a small model took it down beside their sessions. `--drop <id>`
// corrects it. `--review` puts each message of the last week beside what was
// taken down from it, so that the person can count what is missing and what is
// too much: that count decides whether the list is good enough to be shown.
// `--forget` erases the messages, which are kept beside the ledger. When nothing
// is read, the list says why.
import { parseArgs } from "node:util";
import { actorFromEnv } from "@workit-dev/core/src/ledger";
import {
  dropRequest,
  readRequests,
  reviewRequests,
  whyNotRead,
  type PersonRequest,
  type ReadMessage,
} from "@workit-dev/core/src/requests";
import { endRequests } from "@workit-dev/core/src/hooks/requests";
import { eraseTexts, requestStore } from "@workit-dev/core/src/requests-texts";
import { emit, fail, ok, type Io } from "../output";

const USAGE = "workit requests [--all] | --review | --drop <id> | --forget [--json]";

const flat = (text: string): string => text.replace(/\s+/gu, " ");
const day = (at: string): string => at.slice(0, 10);

const requestLines = ({ id, at, words, before, state, droppedBy }: PersonRequest): string[] => [
  `  ${id}  ${day(at)}  "${flat(words)}"${state === "dropped" ? `  (dropped${droppedBy === "person" ? " by your words" : ""})` : ""}`,
  ...(before ?? []).map((old) => `          before: "${flat(old)}"`),
];

const HOW = {
  read: "nothing taken down",
  waiting: "not read yet",
  failed: "not read: the small model gave no usable answer",
  expired: "not read: nobody could read it within a day, or its words were erased",
  withheld: "not read and not kept: it talks of a password or a key",
} as const;

const messageLines = ({ at, text, how, taken, refused }: ReadMessage, nth: number): string[] => [
  `${nth + 1}. ${at.slice(0, 16).replace("T", " ")}  ${text === null ? "(words not kept)" : flat(text)}`,
  ...taken.map(({ what, id, words }) => `     ${what} [${id}] "${flat(words)}"`),
  ...(taken.length ? [] : [`     ${HOW[how]}`]),
  ...(refused ? [`     ${refused} line${refused === 1 ? "" : "s"} left out: no proof`] : []),
];

const review = (io: Io): number => {
  const read = reviewRequests(io.cwd);
  if (!read.ok) return emit(io, fail(read.code, read.error));
  const messages = read.value;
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
    ...messages.flatMap(messageLines),
    `The last 7 days: ${counts.messages} messages, ${counts.taken} requests taken down, ${counts.changed} changed, ${counts.dropped} dropped, ${counts.unread} messages not read.`,
    ...(messages.length
      ? [
          "Count by hand: the requests that are missing under their message, and the lines that are no request.",
        ]
      : []),
    ...whyNotRead(io.cwd),
  ]);
};

const forget = (io: Io): number => {
  const store = requestStore(io.cwd);
  try {
    const erased = store ? eraseTexts(store) : 0;
    return emit(
      io,
      ok({ erased }),
      () =>
        `erased: ${erased} message${erased === 1 ? "" : "s"}. The short words of each request stay in the ledger, which has no erase; --drop closes one.`,
    );
  } catch (error) {
    return emit(io, fail("unavailable", (error as Error).message));
  }
};

const drop = (io: Io, id: string): number => {
  const read = readRequests(io.cwd);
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
  const row = dropRequest(io.cwd, actorFromEnv(io.env), request);
  if (!row.ok) return emit(io, fail(row.code, row.error));
  return emit(io, ok({ dropped: request }), () => `dropped: "${flat(request.words)}"`);
};

export async function run(argv: string[], io: Io): Promise<number> {
  const invalid = (error: string) => emit(io, fail("invalid_input", error, { unblock: USAGE }));
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        all: { type: "boolean" },
        review: { type: "boolean" },
        drop: { type: "string" },
        forget: { type: "boolean" },
        json: { type: "boolean" },
      },
      allowPositionals: false,
    }));
  } catch (error) {
    return invalid((error as Error).message);
  }
  if (
    [values.all, values.review, values.forget, values.drop !== undefined].filter(Boolean).length > 1
  )
    return invalid("one of --all, --review, --forget and --drop");
  if (values.drop !== undefined) return drop(io, values.drop.trim());
  if (values.forget) return forget(io);
  endRequests(io.cwd);
  if (values.review) return review(io);
  const read = readRequests(io.cwd);
  if (!read.ok) return emit(io, fail(read.code, read.error));
  const why = whyNotRead(io.cwd);
  const requests = read.value.filter(({ state }) => values.all || state === "asked");
  return emit(io, ok({ requests, notRead: why }), () => [
    ...(requests.length ? requests.flatMap(requestLines) : ["Nothing taken down is open."]),
    ...why,
  ]);
}
