// #1515: the model and effort of a session as its host keeps them. The stores
// are cut down from opencode 2.7.0, Codex (state_5.sqlite) and Claude Code
// 2.1.348: the columns and fields are theirs, the values are made up.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { sessionRanOn } from "@/packages/workit-core/src/core/ledger-model";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-ledger-model-"));
  dirs.push(dir);
  return dir;
};
const actor = (host: string, session: string | null, agentId: string | null = null) => ({
  host,
  session,
  agentId,
});

const opencode = (rows: Array<[id: string, agent: string | null, model: unknown]>) => {
  const dir = temp();
  const db = new Database(path.join(dir, "opencode.db"));
  db.run("CREATE TABLE session_v2 (id text PRIMARY KEY, parent_id text, agent text, model text)");
  db.run(
    "CREATE TABLE session_message (id text PRIMARY KEY, session_id text, type text, seq integer, data text)",
  );
  for (const [id, agent, model] of rows)
    db.run("INSERT INTO session_v2 VALUES (?, NULL, ?, ?)", [
      id,
      agent,
      model === null ? null : JSON.stringify(model),
    ]);
  const says = (session: string, seq: number, model: unknown) =>
    db.run("INSERT INTO session_message VALUES (?, ?, 'assistant', ?, ?)", [
      `${session}-${seq}`,
      session,
      seq,
      JSON.stringify({ agent: "x", model, content: [] }),
    ]);
  return { env: { WORKIT_OPENCODE_DATA_DIR: dir }, says, done: () => db.close() };
};

test("G an OpenCode helper, W its model is asked for, T its last answer says model and effort, before that its session does; no variant and an unknown session stay unknown", () => {
  const opus = { providerID: "claude-agent", id: "opus", variant: "high" };
  const { env, says, done } = opencode([
    ["ses_a", "workit-reviewer", opus],
    ["ses_b", "workit-verifier", { providerID: "local", id: "plain", variant: "default" }],
    ["ses_c", "general", null],
  ]);
  const of = (session: string) => sessionRanOn(env, actor("opencode", session));
  expect(of("ses_lead:ses_a")).toEqual({
    role: "reviewer",
    model: "claude-agent/opus",
    effort: "high",
  });
  says("ses_a", 1, opus);
  says("ses_a", 2, { providerID: "openai", id: "big", variant: "low" });
  expect(of("ses_lead:ses_a")).toEqual({ role: "reviewer", model: "openai/big", effort: "low" });
  expect(of("ses_lead:ses_b")).toEqual({ role: "verifier", model: "local/plain" });
  expect(of("ses_lead:ses_c")).toEqual({ role: "default" });
  expect(of("ses_lead:ses_gone")).toEqual({});
  done();
});

test("G a Codex helper's thread, W its model is asked for, T the thread says it; an older store without the effort says the model alone", () => {
  const store = (columns: string, values: string) => {
    const dir = temp();
    const db = new Database(path.join(dir, "state_5.sqlite"));
    db.run(`CREATE TABLE threads (id TEXT PRIMARY KEY, ${columns})`);
    db.run(`INSERT INTO threads VALUES ('019a-child', ${values})`);
    db.close();
    return { WORKIT_CODEX_DIR: dir };
  };
  const asked = actor("codex_cli", "019a-lead:019a-child");
  expect(
    sessionRanOn(
      store(
        "model TEXT, reasoning_effort TEXT, agent_role TEXT",
        "'gpt-5.5', 'high', 'workit-verifier'",
      ),
      asked,
    ),
  ).toEqual({ role: "verifier", model: "gpt-5.5", effort: "high" });
  expect(sessionRanOn(store("model TEXT", "'gpt-5.5'"), asked)).toEqual({ model: "gpt-5.5" });
});

test("G a Claude Code subagent, W its model is asked for, T its own transcript says it, never the lead's", () => {
  const root = temp();
  const project = path.join(root, "-home-dev-app");
  mkdirSync(path.join(project, "lead-1", "subagents"), { recursive: true });
  const answer = (model: string, effort?: string) =>
    `${JSON.stringify({ type: "assistant", effort, message: { role: "assistant", model, content: [] } })}\n`;
  const file = path.join(project, "lead-1", "subagents", "agent-a1.jsonl");
  writeFileSync(path.join(project, "lead-1.jsonl"), answer("claude-opus-5-6", "high"));
  writeFileSync(file.replace(".jsonl", ".meta.json"), '{"agentType":"workit:reviewer"}');
  // What the host writes for an error is no answer of a model.
  writeFileSync(file, answer("claude-sonnet-5-6", "medium") + answer("<synthetic>"));
  const env = { WORKIT_CLAUDE_PROJECTS_DIR: root };
  const sonnet = { role: "reviewer", model: "claude-sonnet-5-6", effort: "medium" };
  expect(sessionRanOn(env, actor("claude_code", "lead-1:a1"))).toEqual(sonnet);
  expect(sessionRanOn(env, actor("claude_code", "lead-1", "a1"), "stamp")).toEqual(sonnet);
  expect(sessionRanOn(env, actor("claude_code", "lead-1:a2"))).toEqual({});
  // The shell names the lead for each subagent: only a stamped call is known to be the lead's.
  expect(sessionRanOn(env, actor("claude_code", "lead-1"), "none")).toEqual({});
  expect(sessionRanOn(env, actor("claude_code", "lead-1"), "stamp")).toEqual({
    model: "claude-opus-5-6",
    effort: "high",
  });
});

test("G no host, a host that keeps no model, or a store that is no database, W the model is asked for, T it is unknown and nothing fails", () => {
  const dir = temp();
  writeFileSync(path.join(dir, "opencode.db"), "not a database");
  const env = { WORKIT_OPENCODE_DATA_DIR: dir, WORKIT_CLAUDE_PROJECTS_DIR: path.join(dir, "none") };
  for (const [host, session] of [
    ["cli", "s"],
    ["antigravity_cli", "conv-1"],
    ["opencode", "ses_a"],
    ["opencode", null],
    ["claude_code", "lead:a1"],
  ] as const)
    expect(sessionRanOn(env, actor(host, session)), host).toEqual({});
});
