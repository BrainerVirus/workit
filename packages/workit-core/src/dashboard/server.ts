// `workit dashboard` (#1057 step 10): a local web view of `workit stats` and
// the session index on a loopback listener. It binds 127.0.0.1 only and
// answers a request only when it carries the per-run token (`?token=` or
// `Authorization: Bearer`), a loopback Host on its own port (DNS rebinding)
// and no foreign Origin; it sends no CORS headers. A POST (the only write)
// also needs MUTATION_HEADER, which a cross-site form cannot send.
// node:http, not Bun.serve: the published CLI runs on Node.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { PAGE, SCRIPT, STYLE } from "./page";

const LOOPBACK = "127.0.0.1";
/** The header every POST must carry, set to "1". */
export const MUTATION_HEADER = "x-workit-dashboard";
const MAX_BODY_BYTES = 16 * 1024;

/** The stats a request asks for: `since`/`until` as given (`YYYY-MM-DD`). */
type StatsQuery = { since?: string; until?: string };
/** A JSON body and its HTTP status. */
type Reply = { status: number; body: string };

/** A request for another `/api/` path: a GET, or a POST with its parsed JSON body. */
export type ApiRequest = {
  method: "GET" | "POST";
  path: string;
  query: URLSearchParams;
  body?: unknown;
};

export type Dashboard = {
  /** The page's URL with the token; print it once. */
  url: string;
  address: string;
  port: number;
  close: () => Promise<void>;
};

type Handlers = {
  stats: (query: StatsQuery) => Reply | Promise<Reply>;
  /** Any other `/api/` path; undefined is 404. */
  api?: (request: ApiRequest) => Reply | undefined | Promise<Reply | undefined>;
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

/** The request body parsed as JSON (empty: undefined); throws on bad JSON or an oversized body. */
const readJson = async (req: IncomingMessage): Promise<unknown> => {
  let text = "";
  for await (const chunk of req) {
    text += String(chunk);
    if (text.length > MAX_BODY_BYTES) throw new Error(`body over ${MAX_BODY_BYTES} bytes`);
  }
  return text.trim() ? (JSON.parse(text) as unknown) : undefined;
};

const answer = async (
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  port: number,
  handlers: Handlers,
): Promise<void> => {
  const url = new URL(req.url ?? "/", `http://${LOOPBACK}:${port}`);
  if (!allowed(req, url, token, port)) return error(res, 403, "blocked", "forbidden");
  if (req.method !== "GET" && req.headers[MUTATION_HEADER] !== "1")
    return error(res, 403, "blocked", `a write needs the ${MUTATION_HEADER}: 1 header`);
  const method = req.method === "GET" || req.method === "POST" ? req.method : undefined;
  if (url.pathname === "/" || url.pathname === "/api/stats") {
    if (method !== "GET") return error(res, 405, "invalid_input", `${url.pathname}: GET only`);
    if (url.pathname === "/") return send(res, 200, "text/html", PAGE);
    const query: StatsQuery = {};
    for (const name of ["since", "until"] as const) {
      const value = url.searchParams.get(name);
      if (value) query[name] = value;
    }
    const reply = await handlers.stats(query);
    return send(res, reply.status, "application/json", reply.body);
  }
  if (!url.pathname.startsWith("/api/") || handlers.api === undefined)
    return error(res, 404, "not_found", url.pathname);
  if (method === undefined) return error(res, 405, "invalid_input", "GET or POST only");
  const request: ApiRequest = { method, path: url.pathname, query: url.searchParams };
  if (method === "POST") {
    try {
      request.body = await readJson(req);
    } catch (cause) {
      return error(res, 400, "invalid_input", `a JSON body: ${(cause as Error).message}`);
    }
  }
  const reply = await handlers.api(request);
  if (reply === undefined) return error(res, 404, "not_found", url.pathname);
  send(res, reply.status, "application/json", reply.body);
};

/** Start the listener on 127.0.0.1 (`port` 0 or absent: a free one); rejects when it cannot bind. */
export const startDashboard = (options: Handlers & { port?: number }): Promise<Dashboard> => {
  const token = randomBytes(32).toString("hex");
  let port = 0;
  const server = createServer((req, res) => {
    answer(req, res, token, port, options).catch((cause: unknown) =>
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
