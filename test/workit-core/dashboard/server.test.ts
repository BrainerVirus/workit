// `workit dashboard` server (#1057 step 10): a loopback listener on 127.0.0.1
// that answers only a request carrying its token, a loopback Host and no
// foreign Origin. Requests go through node:http so the test sets Host and
// Origin itself, as a DNS-rebinding page or another site would.
import { afterEach, expect, test } from "bun:test";
import { request } from "node:http";
import { startDashboard, type Dashboard } from "@/packages/workit-core/src/dashboard/server";

const open: Dashboard[] = [];
afterEach(async () => {
  for (const dashboard of open.splice(0)) await dashboard.close();
});

type Reply = { status: number; headers: Record<string, unknown>; body: string };

const get = (
  dashboard: Dashboard,
  pathname: string,
  headers: Record<string, string> = {},
  method = "GET",
): Promise<Reply> =>
  new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: dashboard.port,
        path: pathname,
        method,
        headers: { host: `127.0.0.1:${dashboard.port}`, ...headers },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => void (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });

const STATS = { ok: true, code: "ok", data: { sessions: { lead: 2, subagent: 1 } } };

const start = async (calls: Array<{ since?: string; until?: string }> = []) => {
  const dashboard = await startDashboard({
    stats: (query) => {
      calls.push(query);
      return { status: 200, body: JSON.stringify(STATS) };
    },
  });
  open.push(dashboard);
  return dashboard;
};

test("Given a started dashboard, Then it listens on 127.0.0.1 only, on a free port, and its URL carries a random token", async () => {
  const a = await start();
  const b = await start();
  expect(a.address).toBe("127.0.0.1");
  expect(a.port).toBeGreaterThan(0);
  const url = new URL(a.url);
  expect(url.hostname).toBe("127.0.0.1");
  expect(Number(url.port)).toBe(a.port);
  expect(url.pathname).toBe("/");
  expect(url.searchParams.get("token")).toMatch(/^[0-9a-f]{64}$/u);
  expect(new URL(b.url).searchParams.get("token")).not.toBe(url.searchParams.get("token"));
});

test("Given the token in the URL or as a bearer header, When GET /api/stats, Then 200 with the stats source's JSON and the window passed through", async () => {
  const calls: Array<{ since?: string; until?: string }> = [];
  const dashboard = await start(calls);
  const token = new URL(dashboard.url).searchParams.get("token") ?? "";

  const byQuery = await get(
    dashboard,
    `/api/stats?token=${token}&since=2026-11-02&until=2026-11-08`,
  );
  expect(byQuery.status).toBe(200);
  expect(byQuery.headers["content-type"]).toBe("application/json; charset=utf-8");
  expect(JSON.parse(byQuery.body)).toEqual(STATS);

  const byHeader = await get(dashboard, "/api/stats", { authorization: `Bearer ${token}` });
  expect(byHeader.status).toBe(200);
  expect(JSON.parse(byHeader.body)).toEqual(STATS);
  expect(calls).toEqual([{ since: "2026-11-02", until: "2026-11-08" }, {}]);
});

test("Given a wrong or missing token, a foreign Host or a foreign Origin, When any path is requested, Then 403 and the stats source is never called", async () => {
  const calls: Array<{ since?: string; until?: string }> = [];
  const dashboard = await start(calls);
  const token = new URL(dashboard.url).searchParams.get("token") ?? "";
  const port = dashboard.port;
  const refused: Array<[string, Record<string, string>]> = [
    ["/api/stats", {}],
    [`/api/stats?token=${token}x`, {}],
    ["/api/stats", { authorization: `Bearer ${token.slice(1)}` }],
    ["/nowhere", {}],
    [`/api/stats?token=${token}`, { host: `evil.example:${port}` }],
    [`/api/stats?token=${token}`, { host: "127.0.0.1:1" }],
    [`/api/stats?token=${token}`, { origin: "http://evil.example" }],
    [`/api/stats?token=${token}`, { origin: `https://127.0.0.1:${port}` }],
    [`/api/stats?token=${token}`, { origin: "null" }],
  ];
  for (const [pathname, headers] of refused) {
    const reply = await get(dashboard, pathname, headers);
    expect({ pathname, headers, status: reply.status }).toEqual({ pathname, headers, status: 403 });
  }
  expect(calls).toEqual([]);

  const sameOrigin = await get(dashboard, `/api/stats?token=${token}`, {
    host: `localhost:${port}`,
    origin: `http://localhost:${port}`,
  });
  expect(sameOrigin.status).toBe(200);
});

test("Given the token, When GET /, Then the page is served from the package with no CDN and a CSP; a write method is 405 and an unknown path 404", async () => {
  const dashboard = await start();
  const token = new URL(dashboard.url).searchParams.get("token") ?? "";
  const page = await get(dashboard, `/?token=${token}`);
  expect(page.status).toBe(200);
  expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
  expect(page.body).toContain("/api/stats");
  expect(page.body).not.toMatch(/https?:\/\//u);
  expect(String(page.headers["content-security-policy"])).toContain("default-src 'none'");
  expect(page.headers["referrer-policy"]).toBe("no-referrer");
  expect(page.headers["access-control-allow-origin"]).toBeUndefined();

  expect((await get(dashboard, `/api/stats?token=${token}`, {}, "POST")).status).toBe(405);
  expect((await get(dashboard, `/nowhere?token=${token}`)).status).toBe(404);
});

test("Given a port already taken, When a second dashboard starts on it, Then the start rejects", async () => {
  const first = await start();
  await expect(
    startDashboard({ port: first.port, stats: () => ({ status: 200, body: "{}" }) }),
  ).rejects.toThrow();
});
