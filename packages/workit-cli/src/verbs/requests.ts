// `workit requests` (docs/specs/requests.md): what the person asked for in this
// repository, as a small model took it down beside their sessions. `--drop <id>`
// corrects it. `--review` puts each message of the last week beside what was
// taken down from it, so that the person can count what is missing and what is
// too much: that count decides whether the list is good enough to be shown.
import { parseArgs } from "node:util";
import { requestsSetting } from "@workit-dev/core/src/core/config";
import { actorFromEnv } from "@workit-dev/core/src/ledger";
import {
  dropRequest,
  readRequests,
  reviewRequests,
  type PersonRequest,
  type ReadMessage,
} from "@workit-dev/core/src/requests";
import { emit, fail, ok, type Io } from "../output";

const USAGE = "workit requests [--all] | --review | --drop <id> [--json]";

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
} as const;

const messageLines = ({ at, text, how, taken, refused }: ReadMessage, nth: number): string[] => [
  `${nth + 1}. ${at.slice(0, 16).replace("T", " ")}  ${flat(text)}`,
  ...taken.map(({ what, id, words }) => `     ${what} [${id}] "${flat(words)}"`),
  ...(taken.length ? [] : [`     ${HOW[how]}`]),
  ...(refused ? [`     ${refused} line${refused === 1 ? "" : "s"} left out: no proof`] : []),
];

const review = (io: Io): number => {
  const read = reviewRequests(io.cwd);
  if (!read.ok) return emit(io, fail(read.code, read.error));
  const messages = read.value;
  const taken = messages.flatMap((each) => each.taken).filter(({ what }) => what !== "dropped");
  const unread = messages.filter(({ how }) => how !== "read").length;
  const counts = { messages: messages.length, taken: taken.length, unread };
  return emit(io, ok({ ...counts, list: messages }), () => [
    ...messages.flatMap(messageLines),
    `The last 7 days: ${counts.messages} messages, ${counts.taken} requests taken down, ${counts.unread} messages not read.`,
    ...(messages.length
      ? [
          "Count by hand: the requests that are missing under their message, and the lines that are no request.",
        ]
      : []),
  ]);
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
        json: { type: "boolean" },
      },
      allowPositionals: false,
    }));
  } catch (error) {
    return invalid((error as Error).message);
  }
  if ([values.all, values.review, values.drop !== undefined].filter(Boolean).length > 1)
    return invalid("one of --all, --review and --drop");
  if (values.drop !== undefined) return drop(io, values.drop.trim());
  if (values.review) return review(io);
  const read = readRequests(io.cwd);
  if (!read.ok) return emit(io, fail(read.code, read.error));
  const { mode } = requestsSetting();
  const requests = read.value.filter(({ state }) => values.all || state === "asked");
  return emit(io, ok({ mode, requests }), () => [
    ...(requests.length ? requests.flatMap(requestLines) : ["Nothing taken down is open."]),
    ...(mode === "off"
      ? ['Off: set "requests": "silent" in Workit\'s config.json to take down what you ask for.']
      : []),
  ]);
}
