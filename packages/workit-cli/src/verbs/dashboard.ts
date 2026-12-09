// `workit dashboard [--port <n>]` (#1057 step 10): a local web view of
// `workit stats` and the session index. It prints the token URL once and
// serves until Ctrl-C. /api/stats runs the stats verb with `--json`, so its
// body is exactly what `workit stats --json` prints for the same window;
// /api/sessions and /api/session run `workit sessions list|search|show --json`
// with every string stripped of terminal escapes and HTML-escaped (titles are
// transcript text). /api/settings reads, and a POST sets, the hosts the index
// skips and its retention (index.db's meta table, so every sync honours them).
import { startDashboard, type ApiRequest } from "@workit-dev/core/src/dashboard/server";
import { shownTexts } from "@workit-dev/core/src/dashboard/text";
import { HOSTS, openIndexDb, type HostName } from "@workit-dev/core/src/store/index-db/schema";
import {
  MAX_RETENTION_DAYS,
  readIndexSettings,
  writeIndexSettings,
  type IndexSettings,
} from "@workit-dev/core/src/store/index-db/settings";
import { INDEXED_HOSTS } from "@workit-dev/core/src/store/index-db/sync";
import { emit, fail, ok, type Io } from "../output";
import { run as sessions } from "./sessions";
import { run as stats } from "./stats";

const USAGE = "workit dashboard [--port <n>]";
const SESSIONS_LIMIT = "200";

type Reply = { status: number; body: string };

/** Resolves when the user stops the dashboard (Ctrl-C); tests swap it. */
export const dashboardDeps = {
  stopped: (): Promise<void> =>
    new Promise((resolve) => {
      const done = () => {
        process.off("SIGINT", done);
        process.off("SIGTERM", done);
        resolve();
      };
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
    }),
};

const parsePort = (argv: string[]): number | { bad: string } => {
  let port = 0;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") continue;
    if (arg !== "--port" && !arg.startsWith("--port=")) return { bad: `unknown argument ${arg}` };
    const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[++i];
    port = /^\d{1,5}$/u.test(value ?? "") ? Number(value) : -1;
    if (port < 0 || port > 65_535)
      return { bad: `--port takes a number from 0 to 65535, got ${value ?? "nothing"}` };
  }
  return port;
};

/** A verb's envelope for `argv` (which carries `--json`), with its exit code as an HTTP status. */
const verbReply = async (
  io: Io,
  verb: (argv: string[], io: Io) => Promise<number>,
  argv: string[],
): Promise<Reply> => {
  let body = "";
  const exit = await verb(argv, {
    ...io,
    json: true,
    stdout: (text) => void (body += text),
    stderr: () => {},
    terminals: undefined,
  });
  return { status: exit === 0 ? 200 : exit === 2 ? 400 : 500, body: body.trim() };
};

/** The reply with every string in its JSON stripped and escaped for display. */
const shown = (reply: Reply): Reply => {
  try {
    return { ...reply, body: JSON.stringify(shownTexts(JSON.parse(reply.body))) };
  } catch {
    return { status: 500, body: JSON.stringify({ ok: false, code: "failed", data: {} }) };
  }
};

const envelope = (status: number, body: object): Reply => ({ status, body: JSON.stringify(body) });
const invalid = (error: string): Reply =>
  envelope(400, { ok: false, code: "invalid_input", data: {}, error });

/** The settings a POST body names, or why it does not. */
const parseSettings = (body: unknown): IndexSettings | string => {
  const given = (body ?? {}) as { disabledHosts?: unknown; retentionDays?: unknown };
  const hosts = given.disabledHosts;
  if (!Array.isArray(hosts) || !hosts.every((host) => INDEXED_HOSTS.includes(host as HostName)))
    return `disabledHosts takes a list of ${INDEXED_HOSTS.join(", ")}`;
  const days = given.retentionDays;
  if (
    days !== null &&
    !(typeof days === "number" && Number.isInteger(days) && days > 0 && days <= MAX_RETENTION_DAYS)
  )
    return `retentionDays takes a whole number of days from 1 to ${MAX_RETENTION_DAYS}, or null to keep every session`;
  return { disabledHosts: HOSTS.filter((host) => hosts.includes(host)), retentionDays: days };
};

/** GET or POST /api/settings: the index settings, after saving a POST's. */
const settingsReply = (io: Io, request: ApiRequest): Reply => {
  const next = request.method === "POST" ? parseSettings(request.body) : undefined;
  if (typeof next === "string") return invalid(next);
  const store = openIndexDb(io.env);
  try {
    if (next !== undefined) writeIndexSettings(store, next);
    return envelope(200, {
      ok: true,
      code: "ok",
      data: { settings: readIndexSettings(store), hosts: INDEXED_HOSTS },
    });
  } finally {
    store.close();
  }
};

/** The /api/ paths beyond stats; undefined is 404. */
const apiReply =
  (io: Io) =>
  async (request: ApiRequest): Promise<Reply | undefined> => {
    const query = (name: string): string => request.query.get(name) ?? "";
    if (request.path === "/api/settings") return settingsReply(io, request);
    if (request.method !== "GET") return undefined;
    if (request.path === "/api/sessions") {
      // The sessions verb's own flags, built by name: the dashboard parses only --port.
      const given = { limit: query("limit") || SESSIONS_LIMIT, host: query("host") };
      const filters = Object.entries(given).flatMap(([name, value]) =>
        value ? [`--${name}`, value] : [],
      );
      const argv = query("q")
        ? ["search", "--json", ...filters, "--", query("q")]
        : ["list", "--json", ...filters];
      return shown(await verbReply(io, sessions, argv));
    }
    if (request.path === "/api/session")
      return shown(await verbReply(io, sessions, ["show", "--json", "--", query("id")]));
    return undefined;
  };

export async function run(argv: string[], io: Io): Promise<number> {
  const port = parsePort(argv);
  if (typeof port !== "number") return emit(io, fail("invalid_input", `${port.bad}: ${USAGE}`));
  let dashboard;
  try {
    dashboard = await startDashboard({
      port,
      stats: (query) =>
        verbReply(io, stats, [
          "--json",
          ...(["since", "until"] as const).flatMap((name) =>
            query[name] ? [`--${name}`, query[name]] : [],
          ),
        ]),
      api: apiReply(io),
    });
  } catch (error) {
    return emit(
      io,
      fail("unavailable", `cannot listen on 127.0.0.1:${port}: ${(error as Error).message}`, {
        unblock: "pass a free --port, or omit it for a random one",
      }),
    );
  }
  const view = { url: dashboard.url, port: dashboard.port };
  emit(io, ok(view), (data) => [data.url, "Ctrl-C stops it"]);
  await dashboardDeps.stopped();
  await dashboard.close();
  // Each API request emitted its verb's envelope; the run is recorded with
  // this one, so one bad query does not mark the dashboard run failed.
  return emit({ ...io, stdout: () => {}, stderr: () => {} }, ok(view));
}
