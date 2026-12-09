// `workit dashboard` (#1057 step 10): the verb prints its token URL once,
// serves /api/stats from the same path as `workit stats --json`, and returns
// when stopped. `dashboardDeps.stopped` stands in for Ctrl-C.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { dashboardDeps } from "@/packages/workit-cli/src/verbs/dashboard";

const WINDOW = { since: "2026-11-02", until: "2026-11-08" };
// A transcript title is text the session wrote: markup and terminal escapes.
const TITLE = "\u001b[1m<img src=x onerror=alert(1)>\u001b[0m fix & ship";
const URL_LINE = /http:\/\/127\.0\.0\.1:(\d+)\/\?token=([0-9a-f]{64})/gu;

const dirs: string[] = [];
const realStopped = dashboardDeps.stopped;
afterEach(() => {
  dashboardDeps.stopped = realStopped;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const setup = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-dashboard-"));
  dirs.push(root);
  const project = path.join(root, "projects", "-proj");
  mkdirSync(project, { recursive: true });
  // One Claude Code lead session in the window, so both sides count something.
  const base = { sessionId: "lead-a", cwd: root, timestamp: "2026-11-03T10:00:00.000Z" };
  const message = {
    id: "msg_a",
    role: "assistant",
    model: "claude-opus-5-5",
    content: [{ type: "text", text: "done" }],
    usage: { input_tokens: 100, output_tokens: 10 },
  };
  writeFileSync(
    path.join(project, "lead-a.jsonl"),
    `${[
      { ...base, type: "user", message: { role: "user", content: "go" } },
      { ...base, type: "assistant", message },
      { type: "custom-title", customTitle: TITLE, sessionId: "lead-a" },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n")}\n`,
  );
  const env = {
    ...process.env,
    WORKIT_STATE_DIR: path.join(root, "state"),
    WORKIT_CLAUDE_PROJECTS_DIR: path.join(root, "projects"),
    WORKIT_CODEX_DIR: path.join(root, "no-codex"),
    WORKIT_OPENCODE_DATA_DIR: path.join(root, "no-opencode"),
  };
  return { root, env };
};

/** Start `workit dashboard <argv>` and wait for its URL line. */
const startVerb = async (root: string, env: NodeJS.ProcessEnv, argv: string[] = []) => {
  let stop = () => {};
  dashboardDeps.stopped = () => new Promise<void>((resolve) => void (stop = resolve));
  const out = { stdout: "", stderr: "" };
  const running = main(["dashboard", ...argv], {
    cwd: root,
    env,
    stdout: (text) => void (out.stdout += text),
    stderr: (text) => void (out.stderr += text),
  });
  const deadline = Date.now() + 5000;
  while (!URL_LINE.test(out.stdout) && Date.now() < deadline) {
    URL_LINE.lastIndex = 0;
    await Bun.sleep(10);
  }
  URL_LINE.lastIndex = 0;
  const match = URL_LINE.exec(out.stdout);
  URL_LINE.lastIndex = 0;
  if (!match) throw new Error(`no URL printed: ${out.stdout} ${out.stderr}`);
  return { port: Number(match[1]), token: match[2], out, running, stop: () => stop() };
};

const cli = async (root: string, env: NodeJS.ProcessEnv, argv: string[]) => {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    cwd: root,
    env,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr };
};

const withoutElapsed = (envelope: { data: Record<string, unknown> }) => {
  const { elapsedMs, ...data } = envelope.data;
  expect(typeof elapsedMs).toBe("number");
  return { ...envelope, data };
};

test("Given `workit dashboard`, When started, Then it prints one 127.0.0.1 token URL, GET /api/stats with the token equals `workit stats --json`, and Ctrl-C ends it with exit 0", async () => {
  const { root, env } = setup();
  const verb = await startVerb(root, env);

  const api = await fetch(
    `http://127.0.0.1:${verb.port}/api/stats?since=${WINDOW.since}&until=${WINDOW.until}`,
    { headers: { authorization: `Bearer ${verb.token}` } },
  );
  expect(api.status).toBe(200);
  const served = (await api.json()) as { data: Record<string, unknown> };
  const stats = await cli(root, env, [
    "stats",
    "--since",
    WINDOW.since,
    "--until",
    WINDOW.until,
    "--json",
  ]);
  expect(stats.code).toBe(0);
  expect(served.data.sessions).toEqual({ lead: 1, subagent: 0 });
  expect(withoutElapsed(served)).toEqual(withoutElapsed(JSON.parse(stats.stdout)));

  const wrong = await fetch(`http://127.0.0.1:${verb.port}/api/stats?token=${"0".repeat(64)}`);
  expect(wrong.status).toBe(403);

  verb.stop();
  expect(await verb.running).toBe(0);
  expect(verb.out.stdout.match(URL_LINE)).toHaveLength(1);
  expect(verb.out.stderr).toBe("");
});

test("Given a bad window on /api/stats, Then 400 with the stats verb's invalid_input envelope", async () => {
  const { root, env } = setup();
  const verb = await startVerb(root, env);
  const reply = await fetch(`http://127.0.0.1:${verb.port}/api/stats?since=yesterday`, {
    headers: { authorization: `Bearer ${verb.token}` },
  });
  expect(reply.status).toBe(400);
  expect(await reply.json()).toMatchObject({ ok: false, code: "invalid_input" });
  verb.stop();
  expect(await verb.running).toBe(0);
});

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });

test("Given `--port <n>`, Then it listens on that port; a non-numeric --port is invalid_input and a taken port unavailable", async () => {
  const { root, env } = setup();
  const port = await freePort();
  const verb = await startVerb(root, env, ["--port", String(port)]);
  expect(verb.port).toBe(port);

  const taken = await cli(root, env, ["dashboard", "--port", String(port)]);
  expect(taken.code).toBe(5);
  expect(taken.stderr).toContain(String(port));
  verb.stop();
  expect(await verb.running).toBe(0);

  const bad = await cli(root, env, ["dashboard", "--port", "http"]);
  expect(bad.code).toBe(2);
  expect(bad.stderr).toContain("--port");
});

const api = (
  verb: { port: number; token: string },
  pathname: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
) =>
  fetch(`http://127.0.0.1:${verb.port}${pathname}`, {
    ...init,
    headers: { authorization: `Bearer ${verb.token}`, ...init.headers },
  });

test("Given indexed sessions, When the dashboard lists, searches and shows them, Then it serves the sessions verbs' data with every string escaped and stripped", async () => {
  const { root, env } = setup();
  const verb = await startVerb(root, env);

  const listed = (await (await api(verb, "/api/sessions")).json()) as {
    ok: boolean;
    data: { sessions: Array<{ id: string; host: string }>; total: number };
  };
  expect(listed.ok).toBe(true);
  expect(listed.data.sessions.map((session) => [session.host, session.id])).toEqual([
    ["claude-code", "lead-a"],
  ]);

  const searched = (await (await api(verb, "/api/sessions?q=opus&host=claude-code")).json()) as {
    data: { query: string; total: number };
  };
  expect(searched.data).toMatchObject({ query: "opus", total: 1 });
  const none = (await (await api(verb, "/api/sessions?q=nothing-here")).json()) as {
    data: { total: number };
  };
  expect(none.data.total).toBe(0);

  const shown = await api(verb, "/api/session?id=lead");
  expect(shown.status).toBe(200);
  const body = await shown.text();
  expect(body).not.toContain("<img");
  expect(body).not.toContain("\\u001b");
  const session = (JSON.parse(body) as { data: { session: { id: string; title: string } } }).data
    .session;
  expect(session).toMatchObject({
    id: "lead-a",
    title: "&lt;img src=x onerror=alert(1)&gt; fix &amp; ship",
  });

  expect((await api(verb, "/api/session?id=zzz")).status).toBe(400);
  expect((await api(verb, "/api/sessions?host=nowhere")).status).toBe(400);
  verb.stop();
  expect(await verb.running).toBe(0);
});

test("Given the settings form, When a POST lacks the custom header, Then 403; with it, a disabled source and a retention are saved and the next sync skips that host", async () => {
  const { root, env } = setup();
  const verb = await startVerb(root, env);
  const settings = { disabledHosts: ["claude-code"], retentionDays: 90 };
  const json = { "content-type": "application/json" };

  const bare = await api(verb, "/api/settings", {
    method: "POST",
    headers: json,
    body: JSON.stringify(settings),
  });
  expect(bare.status).toBe(403);

  const write = { ...json, "x-workit-dashboard": "1" };
  const saved = await api(verb, "/api/settings", {
    method: "POST",
    headers: write,
    body: JSON.stringify(settings),
  });
  expect(saved.status).toBe(200);
  const read = (await (await api(verb, "/api/settings")).json()) as {
    data: { settings: unknown; hosts: string[] };
  };
  expect(read.data).toEqual({ settings, hosts: ["claude-code", "codex", "opencode"] });

  for (const bad of [
    { disabledHosts: ["nowhere"], retentionDays: null },
    { disabledHosts: [], retentionDays: 0 },
    { disabledHosts: [], retentionDays: 1.5 },
    { disabledHosts: [] },
  ]) {
    const reply = await api(verb, "/api/settings", {
      method: "POST",
      headers: write,
      body: JSON.stringify(bad),
    });
    expect({ bad, status: reply.status }).toEqual({ bad, status: 400 });
  }

  const list = await cli(root, env, ["sessions", "list", "--json"]);
  const sync = (JSON.parse(list.stdout) as { data: { sync: Array<Record<string, unknown>> } }).data
    .sync;
  expect(sync.find((host) => host.host === "claude-code")).toEqual({
    host: "claude-code",
    found: false,
    read: 0,
    disabled: true,
  });
  verb.stop();
  expect(await verb.running).toBe(0);
});
