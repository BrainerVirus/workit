// A helper that died (docs/specs/catch-up.md): Claude Code's StopFailure of a
// subagent, as 2.1.358 sent it, until the catch-up, and what takes it up.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readCatchUp } from "@/packages/workit-core/src/catch-up";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { shortReason } from "@/packages/workit-core/src/hooks/helper-failed";
import { readLedger } from "@/packages/workit-core/src/ledger";
import { SLOW_TEST_TIMEOUT_MS } from "@/test/shared/helpers/packages";
import { PLUGIN_DIR, runHook } from "@/test/workit-claude-code/plugin-helpers";
import { useConfigHome, type ConfigHome } from "../../shared/grant-home";
import { fixture } from "./hook-fixtures";
import { cleanup, standingRepo } from "./standing-fixture";

setDefaultTimeout(SLOW_TEST_TIMEOUT_MS);

const LEAD = "claude-session-1";
let home: ConfigHome;
let root: string;
beforeEach(() => {
  home = useConfigHome("wk-helper-failed-");
  root = standingRepo().root;
});
afterEach(() => {
  home.restore();
  cleanup();
});

/** What Claude Code keeps of an agent, and the payloads that name it. */
const agent = (id: string, description: string, prompt = "Do it.") => {
  const dir = path.join(root, "session", "subagents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `agent-${id}.meta.json`), JSON.stringify({ description }));
  writeFileSync(
    path.join(dir, `agent-${id}.jsonl`),
    `${JSON.stringify({ type: "user", message: { role: "user", content: prompt } })}\n`,
  );
  return id;
};
const payload = (name: string, extra: Record<string, unknown>) =>
  fixture("claude-code", name, root, {
    transcript_path: path.join(root, "session.jsonl"),
    ...extra,
  });
const failure = (id: string, text = "API Error: 500 the model broke") =>
  payload("stop-failure", { agent_id: id, last_assistant_message: text });
const spawn = (input: Record<string, unknown>) =>
  payload("pre-tool-use-bash", { tool_name: "Agent", tool_input: input });
const send = (raw: unknown) => {
  const out = dispatchHook(claudeCodeAdapter, raw);
  expect(out.error).toBeNull();
  return out.json;
};
const trouble = () => {
  const read = readCatchUp(root, { session: LEAD, env: process.env, running: () => [], stops: [] });
  if (!read.ok) throw new Error(read.error);
  return read.value.trouble.map(({ title, reason, branch }) => [title, reason, branch]);
};

test("Given a subagent that an API error ends, Then the next catch-up has its title and why, once; sent a message, it is gone", () => {
  const id = agent("a1", "Fix the sail");
  expect(send(failure(id))).toEqual({});
  send(failure(id));
  expect(trouble()).toEqual([["Fix the sail", "API Error: 500 the model broke", null]]);
  // Another agent that starts is no answer to it.
  send(payload("subagent-start", { agent_id: "a2" }));
  expect(trouble()).toHaveLength(1);
  send(payload("subagent-start", { agent_id: id }));
  expect(trouble()).toEqual([]);
  send(failure(id, "API Error: 502 again"));
  expect(trouble()).toEqual([["Fix the sail", "API Error: 502 again", null]]);
});

test("Given a subagent that failed in a worktree, When another is launched for that worktree or with the same title, Then it is gone; an unlike or refused launch changes nothing", () => {
  const tree = path.join(root, "tree");
  const made = spawnSync("git", ["worktree", "add", "-q", "-b", "fix/sail", tree], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(made.status, made.stderr).toBe(0);
  send(failure(agent("a1", "Fix the sail", `WORKTREE: ${tree}\nGo.`)));
  send(failure(agent("a2", "Read the docs")));
  expect(trouble().map(([title, , branch]) => [title, branch])).toEqual([
    ["Read the docs", null],
    ["Fix the sail", "fix/sail"],
  ]);
  const launch = (description: string, prompt: string, type = "general-purpose") =>
    send(spawn({ description, prompt, subagent_type: type }));
  launch("Paint the hull", "Go.");
  // Refused: an implementer needs a worktree.
  launch("Read the docs", "Go.", "workit:implementer");
  expect(trouble()).toHaveLength(2);
  launch("Sail, second try", `WORKTREE: ${tree}\nGo on.`);
  expect(trouble().map(([title]) => title)).toEqual(["Read the docs"]);
  launch("Read the docs", "Go.");
  expect(trouble()).toEqual([]);
});

test("Given a stop that is no failure, a usage limit, or an agent of the host's own, Then there is no such row", () => {
  const id = agent("a1", "Fix the sail");
  send(payload("subagent-stop", { agent_id: id, last_assistant_message: "API Error: 500" }));
  send(failure(id, "You've hit your 5-hour limit · resets 11:30pm (America/New_York)"));
  // No file beside it: nobody gave it work.
  send(failure("a-suggestion"));
  expect(trouble()).toEqual([]);
});

test("Given the launcher, Then a subagent's failure and the launch that takes it up reach the runtime, the lead's own failure does not", () => {
  const env = { WORKIT_STATE_DIR: process.env.WORKIT_STATE_DIR };
  const run = (raw: Record<string, unknown>) => {
    const out = runHook(PLUGIN_DIR, raw, env);
    expect(out.status, out.stderr).toBe(0);
    return out.json;
  };
  const { agent_id: _none, ...own } = failure("a1");
  expect(run(own)).toEqual({});
  expect(trouble()).toEqual([]);
  run(failure(agent("a1", "Fix the sail")));
  expect(trouble()).toHaveLength(1);
  // It names its model, so it takes the fast path when nothing waits.
  run(spawn({ description: "Fix the sail", prompt: "Go.", model: "haiku" }));
  expect(trouble()).toEqual([]);
});

test("Given a failure nobody took up, When three days are over, Then its file goes with the next failure", () => {
  send(failure(agent("a1", "Fix the sail")));
  const dir = path.join(root, ".git", "workit", "hooks", "helpers-failed");
  const [file] = readdirSync(dir);
  const old = new Date(Date.now() - 73 * 3_600_000);
  utimesSync(path.join(dir, file), old, old);
  send(failure(agent("a2", "Read the docs")));
  expect(readdirSync(dir)).toHaveLength(1);
  expect(readdirSync(dir)).not.toContain(file);
});

test("Given a repository without a Workit store, Then a failure makes none", () => {
  rmSync(path.join(root, ".git", "workit"), { recursive: true });
  send(failure(agent("a1", "Fix the sail")));
  expect(readdirSync(path.join(root, ".git"))).not.toContain("workit");
});

test("Given an error of a provider, Then the reason is short and has no secret, no body and nothing it quotes of the request", () => {
  const key = `sk-ant-api03-${"a1B2".repeat(12)}`;
  expect(shortReason(`API Error: 401 key ${key} is no good`)).not.toContain(key);
  expect(shortReason('API Error: 400 {"type":"error","message":"what the person wrote"}')).toBe(
    "API Error: 400",
  );
  expect(shortReason('Bad input "please look at my private diary now" at 3')).toBe(
    'Bad input "…" at 3',
  );
  expect(shortReason(`one\n  two ${"word ".repeat(200)}`)).toHaveLength(160);
  // It goes into the ledger that way.
  send(failure(agent("a1", "Fix the sail"), `API Error: 401 key ${key}`));
  const rows = readLedger(root);
  expect(JSON.stringify(rows)).toContain("API Error: 401 key");
  expect(JSON.stringify(rows)).not.toContain(key);
});
