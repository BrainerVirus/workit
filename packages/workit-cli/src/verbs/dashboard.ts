// `workit dashboard [--port <n>]` (#1057 step 10): a read-only local web view
// of `workit stats`. It prints the token URL once and serves until Ctrl-C;
// /api/stats runs the stats verb with `--json`, so its body is exactly what
// `workit stats --json` prints for the same window.
import { startDashboard } from "@workit-dev/core/src/dashboard/server";
import { emit, fail, ok, type Io } from "../output";
import { run as stats } from "./stats";

const USAGE = "workit dashboard [--port <n>]";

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

/** The stats verb's `--json` envelope for a window, with its exit code as an HTTP status. */
const statsReply =
  (io: Io) =>
  async (query: { since?: string; until?: string }): Promise<{ status: number; body: string }> => {
    let body = "";
    const argv = ["--json"];
    for (const name of ["since", "until"] as const) {
      const value = query[name];
      if (value) argv.push(`--${name}`, value);
    }
    const exit = await stats(argv, {
      ...io,
      json: true,
      stdout: (text) => void (body += text),
      stderr: () => {},
      terminals: undefined,
    });
    return { status: exit === 0 ? 200 : exit === 2 ? 400 : 500, body: body.trim() };
  };

export async function run(argv: string[], io: Io): Promise<number> {
  const port = parsePort(argv);
  if (typeof port !== "number") return emit(io, fail("invalid_input", `${port.bad}: ${USAGE}`));
  let dashboard;
  try {
    dashboard = await startDashboard({ port, stats: statsReply(io) });
  } catch (error) {
    return emit(
      io,
      fail("unavailable", `cannot listen on 127.0.0.1:${port}: ${(error as Error).message}`, {
        unblock: "pass a free --port, or omit it for a random one",
      }),
    );
  }
  const shown = { url: dashboard.url, port: dashboard.port };
  emit(io, ok(shown), (data) => [data.url, "read-only; Ctrl-C stops it"]);
  await dashboardDeps.stopped();
  await dashboard.close();
  // Each /api/stats request emitted the stats envelope; the run is recorded
  // with this one, so one bad query does not mark the dashboard run failed.
  return emit({ ...io, stdout: () => {}, stderr: () => {} }, ok(shown));
}
