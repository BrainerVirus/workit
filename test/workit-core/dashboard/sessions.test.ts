// `workit dashboard` sessions management (#1057 step 10): the sources and the
// retention the dashboard sets live in index.db, so every syncIndex honours
// them; and any transcript text the dashboard shows is stripped of terminal
// escapes and HTML-escaped first.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { shownText, shownTexts } from "@/packages/workit-core/src/dashboard/text";
import { openIndexDb } from "@/packages/workit-core/src/store/index-db/schema";
import {
  readIndexSettings,
  writeIndexSettings,
} from "@/packages/workit-core/src/store/index-db/settings";
import { listSessions, syncIndex } from "@/packages/workit-core/src/store/index-db/sync";

const DAY = 86_400_000;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const setup = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-dashboard-sessions-"));
  dirs.push(root);
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    WORKIT_STATE_DIR: path.join(root, "state"),
    WORKIT_CLAUDE_PROJECTS_DIR: path.join(root, "projects"),
    WORKIT_CODEX_DIR: path.join(root, "no-codex"),
    WORKIT_OPENCODE_DATA_DIR: path.join(root, "no-opencode"),
  };
  return { root, env };
};

/** A one-message Claude Code transcript last written at `ms`. */
const transcript = (env: NodeJS.ProcessEnv, id: string, ms: number): void => {
  const dir = path.join(env.WORKIT_CLAUDE_PROJECTS_DIR ?? "", "-proj");
  mkdirSync(dir, { recursive: true });
  const base = { sessionId: id, cwd: "/repo", timestamp: new Date(ms).toISOString() };
  const message = {
    id: `msg_${id}`,
    role: "assistant",
    model: "claude-opus-5-5",
    content: [{ type: "text", text: "done" }],
    usage: { input_tokens: 10, output_tokens: 1 },
  };
  const file = path.join(dir, `${id}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ ...base, type: "assistant", message })}\n`);
  utimesSync(file, ms / 1000, ms / 1000);
};

const withStore = <T>(
  env: NodeJS.ProcessEnv,
  body: (store: ReturnType<typeof openIndexDb>) => T,
): T => {
  const store = openIndexDb(env);
  try {
    return body(store);
  } finally {
    store.close();
  }
};

test("Given no settings, Then every source is enabled and the index keeps every session", () => {
  const { env } = setup();
  expect(withStore(env, readIndexSettings)).toEqual({ disabledHosts: [], retentionDays: null });
});

test("Given a source disabled in the dashboard, When syncIndex runs, Then it skips that host and reports it disabled", () => {
  const { env } = setup();
  transcript(env, "a", Date.now());
  const { hosts, sessions } = withStore(env, (store) => {
    writeIndexSettings(store, { disabledHosts: ["claude-code"], retentionDays: null });
    return { hosts: syncIndex(store, env), sessions: listSessions(store) };
  });
  expect(hosts.find((host) => host.host === "claude-code")).toEqual({
    host: "claude-code",
    found: false,
    read: 0,
    disabled: true,
  });
  expect(sessions).toEqual([]);

  const enabled = withStore(env, (store) => {
    writeIndexSettings(store, { disabledHosts: [], retentionDays: null });
    syncIndex(store, env);
    return listSessions(store);
  });
  expect(enabled.map((session) => session.id)).toEqual(["a"]);
});

test("Given a retention of N days, When syncIndex runs, Then sessions not updated in N days leave the index and are not read again", () => {
  const { env } = setup();
  const now = Date.now();
  transcript(env, "old", now - 40 * DAY);
  transcript(env, "new", now - DAY);
  withStore(env, (store) => syncIndex(store, env));
  const kept = withStore(env, (store) => {
    writeIndexSettings(store, { disabledHosts: [], retentionDays: 30 });
    const hosts = syncIndex(store, env);
    return { hosts, ids: listSessions(store).map((session) => session.id) };
  });
  expect(kept.ids).toEqual(["new"]);
  const again = withStore(env, (store) => syncIndex(store, env));
  expect(again.find((host) => host.host === "claude-code")?.read).toBe(0);
  expect(withStore(env, readIndexSettings)).toEqual({ disabledHosts: [], retentionDays: 30 });
});

test("Given transcript text with HTML and ANSI, When shown, Then it is escaped and stripped", () => {
  const raw =
    "\u001b[31m<script>alert('x')</script>\u001b[0m & \u001b]0;title\u0007\"q\"\u0000\u0008";
  expect(shownText(raw)).toBe(
    "&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt; &amp; &quot;q&quot;",
  );
  expect(shownTexts({ a: [raw, 1, null], b: { c: "<i>" } })).toEqual({
    a: [shownText(raw), 1, null],
    b: { c: "&lt;i&gt;" },
  });
});
