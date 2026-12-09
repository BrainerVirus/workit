// `workit dashboard` (#1057 step 10): a read-only web view of `workit stats`
// on a loopback listener. It binds 127.0.0.1 only and answers a request only
// when it carries the per-run token (`?token=` or `Authorization: Bearer`), a
// loopback Host on its own port (DNS rebinding) and no foreign Origin; it
// sends no CORS headers. node:http, not Bun.serve: the published CLI runs on
// Node.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { PAGE, SCRIPT, STYLE } from "./page";

const LOOPBACK = "127.0.0.1";

/** The stats a request asks for: `since`/`until` as given (`YYYY-MM-DD`). */
type StatsQuery = { since?: string; until?: string };
/** A JSON body and its HTTP status. */
type StatsReply = { status: number; body: string };

export type Dashboard = {
  /** The page's URL with the token; print it once. */
  url: string;
  address: string;
  port: number;
  close: () => Promise<void>;
};

const sha256 = (text: string): string =>
  `'sha256-${createHash("sha256").update(text).digest("base64")}'`;

const CSP = [
  "default-src 'none'",
  `script-src ${sha256(SCRIPT)}`,
  `style-src ${sha256(STYLE)}`,
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const send = (res: ServerResponse, status: number, type: string, body: string): void => {
  res.writeHead(status, {
    "content-type": `${type}; charset=utf-8`,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy": CSP,
  });
  res.end(body);
};

const error = (res: ServerResponse, status: number, code: string, message: string): void =>
  send(
    res,
    status,
    "application/json",
    JSON.stringify({ ok: false, code, data: {}, error: message }),
  );

/** True when the request may be answered: loopback Host, no foreign Origin, the token. */
const allowed = (req: IncomingMessage, url: URL, token: string, port: number): boolean => {
  const hosts = [`${LOOPBACK}:${port}`, `localhost:${port}`];
  if (!hosts.includes(req.headers.host ?? "")) return false;
  const origin = req.headers.origin;
  if (origin !== undefined && !hosts.some((host) => origin === `http://${host}`)) return false;
  const bearer = /^Bearer (\S+)$/u.exec(req.headers.authorization ?? "")?.[1];
  return (url.searchParams.get("token") ?? bearer) === token;
};

const answer = async (
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  port: number,
  stats: (query: StatsQuery) => StatsReply | Promise<StatsReply>,
): Promise<void> => {
  const url = new URL(req.url ?? "/", `http://${LOOPBACK}:${port}`);
  if (!allowed(req, url, token, port)) return error(res, 403, "blocked", "forbidden");
  if (req.method !== "GET") return error(res, 405, "invalid_input", "read-only: GET only");
  if (url.pathname === "/") return send(res, 200, "text/html", PAGE);
  if (url.pathname !== "/api/stats") return error(res, 404, "not_found", url.pathname);
  const query: StatsQuery = {};
  for (const name of ["since", "until"] as const) {
    const value = url.searchParams.get(name);
    if (value) query[name] = value;
  }
  const reply = await stats(query);
  send(res, reply.status, "application/json", reply.body);
};

/** Start the listener on 127.0.0.1 (`port` 0 or absent: a free one); rejects when it cannot bind. */
export const startDashboard = (options: {
  port?: number;
  stats: (query: StatsQuery) => StatsReply | Promise<StatsReply>;
}): Promise<Dashboard> => {
  const token = randomBytes(32).toString("hex");
  let port = 0;
  const server = createServer((req, res) => {
    answer(req, res, token, port, options.stats).catch((cause: unknown) =>
      error(res, 500, "failed", cause instanceof Error ? cause.message : String(cause)),
    );
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, LOOPBACK, () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("the dashboard listener has no TCP address"));
        return;
      }
      port = address.port;
      resolve({
        url: `http://${LOOPBACK}:${port}/?token=${token}`,
        address: address.address,
        port,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
};
