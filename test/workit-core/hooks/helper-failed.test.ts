// A helper that died or was stopped (docs/specs/catch-up.md): Claude Code's hooks
// for it, as 2.1.358 sent them, until the catch-up, and what takes it up.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readCatchUp } from "@/packages/workit-core/src/catch-up";
import { forgetGitDirs } from "@/packages/workit-core/src/git/facts";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { activityDir, activityFile } from "@/packages/workit-core/src/core/procs-stamp";
import { processStartOf } from "@/packages/workit-core/src/core/store-lock";
import { shortReason } from "@/packages/workit-core/src/hooks/helper-failed";
import { appendHookObserved, readLedger } from "@/packages/workit-core/src/ledger";
import { SLOW_TEST_TIMEOUT_MS } from "@/test/shared/helpers/packages";
import { hangGit, restoreGit } from "@/test/shared/helpers/hung-git";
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
  restoreGit();
  // The tests are one process, which must not know the sessions of the last one.
  rmSync(path.dirname(activityDir(process.env, LEAD)), { recursive: true, force: true });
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
const failure = (id: string, text = "API Error: 500 the model failed") =>
  payload("stop-failure", { agent_id: id, last_assistant_message: text });
const spawn = (input: Record<string, unknown>) =>
  payload("pre-tool-use-bash", { tool_name: "Agent", tool_input: input });
const send = (raw: unknown) => {
  const out = dispatchHook(claudeCodeAdapter, raw);
  expect(out.error).toBeNull();
  return out.json;
};
const worktree = (branch: string): string => {
  const tree = path.join(root, "tree");
  const made = spawnSync("git", ["worktree", "add", "-q", "-b", branch, tree], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(made.status, made.stderr).toBe(0);
  return tree;
};
const trouble = (session: string | null = LEAD) => {
  const read = readCatchUp(root, { session, env: process.env, running: () => [], stops: [] });
  if (!read.ok) throw new Error(read.error);
  return read.value.trouble.map(({ title, reason, branch }) => [title, reason, branch]);
};

test("Given a subagent that an API error ends, Then the next catch-up has its title and why, once; sent a message, it is gone", () => {
  const id = agent("a1", "Fix the sail");
  expect(send(failure(id))).toEqual({});
  send(failure(id));
  expect(trouble()).toEqual([["Fix the sail", "API Error: 500 the model failed", null]]);
  // Another agent that starts is no answer to it.
  send(payload("subagent-start", { agent_id: "a2" }));
  expect(trouble()).toHaveLength(1);
  send(payload("subagent-start", { agent_id: id }));
  expect(trouble()).toEqual([]);
  send(failure(id, "API Error: 502 Bad gateway"));
  expect(trouble()).toEqual([["Fix the sail", "API Error: 502 Bad gateway", null]]);
});

test("Given a subagent that failed in a worktree, When another is launched for that worktree or, without one, with the same title, Then it is gone; an unlike or refused launch changes nothing", () => {
  const tree = worktree("fix/sail");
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

/** The branches on which the catch-up shows somebody at work. */
const running = () => {
  const read = readCatchUp(root, { session: LEAD, env: process.env, running: () => [], stops: [] });
  if (!read.ok) throw new Error(read.error);
  return read.value.running.map(({ branch }) => branch);
};
/** The host has no hook for a stopped subagent, only the call that stopped it. */
const taskStop = (id: string, type = "local_agent") =>
  payload("pre-tool-use-bash", {
    hook_event_name: "PostToolUse",
    tool_name: "TaskStop",
    tool_input: { task_id: id },
    tool_response: { message: "Successfully stopped task", task_id: id, task_type: type },
  });
/** The piece that the lead made for a helper. */
const piece = (branch: string, tree: string) =>
  appendHookObserved(root, {
    type: "fanout.worktree.created",
    branch,
    slice: "sail",
    path: tree,
    actor: { host: "claude_code", session: LEAD, agentId: null },
  });

test("Given a helper at work, When the lead stops it, Then it no longer runs and did not fail; sent a message, it is at work again", () => {
  const tree = worktree("fix/sail");
  piece("fix/sail", tree);
  const id = agent("a1", "Fix the sail", `WORKTREE: ${tree}\nGo.`);
  expect(running()).toEqual(["fix/sail"]);
  // A command in the background is no helper.
  expect(runHook(PLUGIN_DIR, taskStop(id, "local_bash"), {}).json).toEqual({});
  expect(running()).toEqual(["fix/sail"]);
  const env = { WORKIT_STATE_DIR: process.env.WORKIT_STATE_DIR };
  expect(runHook(PLUGIN_DIR, taskStop(id), env).json).toEqual({});
  expect([running(), trouble()]).toEqual([[], []]);
  send(payload("subagent-start", { agent_id: id }));
  expect(running()).toEqual(["fix/sail"]);
});

test("Given a helper that the person stopped, of which no hook tells, When the lead's turn ends without it among what is at work, Then it no longer runs", () => {
  const tree = worktree("fix/sail");
  piece("fix/sail", tree);
  const id = agent("a1", "Fix the sail", `WORKTREE: ${tree}\nGo.`);
  send(payload("subagent-start", { agent_id: id }));
  const turnEnds = (...background_tasks: unknown[]) =>
    send(payload("stop", { last_assistant_message: "Done.", background_tasks }));
  turnEnds({ id, type: "subagent", status: "running" });
  expect(running()).toEqual(["fix/sail"]);
  // With a git that hangs nobody can say where it worked: the next turn's end does.
  forgetGitDirs();
  hangGit();
  turnEnds();
  restoreGit();
  forgetGitDirs();
  expect(running()).toEqual(["fix/sail"]);
  turnEnds();
  // Elsewhere the host process is not known, and in doubt it shows.
  const isKnown = process.platform === "linux";
  expect([running(), trouble()]).toEqual([isKnown ? [] : ["fix/sail"], []]);
});

test("Given a helper that is done, When a second agent works in its worktree, or where nobody can say, Then the piece shows; When that one is known to work elsewhere, or is done, Then it does not", () => {
  const tree = worktree("fix/sail");
  piece("fix/sail", tree);
  const env = { WORKIT_STATE_DIR: process.env.WORKIT_STATE_DIR };
  const first = agent("a1", "Fix the sail", `WORKTREE: ${tree}\nGo.`);
  const ends = (id: string) =>
    expect(runHook(PLUGIN_DIR, payload("subagent-stop", { agent_id: id }), env).status).toBe(0);
  // The host writes an agent down only after its start.
  const starts = (id: string) => send(payload("subagent-start", { agent_id: id }));
  /** Through the launcher, which lets such a call pass by itself once the agent is known. */
  const calls = (id: string) =>
    expect(
      runHook(
        PLUGIN_DIR,
        payload("pre-tool-use-bash", { agent_id: id, tool_input: { command: "ls" } }),
        env,
      ).status,
    ).toBe(0);
  const started = (id: string): number => {
    const ledger = readLedger(root);
    if (!ledger.ok) throw new Error(ledger.error);
    return ledger.value.rows.filter(
      ({ type, helper }) => type === "helper.started" && helper === id,
    ).length;
  };
  starts(first);
  ends(first);
  expect(running()).toEqual([]);
  starts("a2");
  expect(running()).toEqual(["fix/sail"]);
  // Nothing says where it works.
  agent("a2", "Read the docs");
  calls("a2");
  expect([running(), started("a2")]).toEqual([["fix/sail"], 0]);
  ends("a2");
  expect(running()).toEqual([]);
  starts("a3");
  agent("a3", "Sail, second try", `WORKTREE: ${tree}\nGo on.`);
  calls("a3");
  calls("a3");
  expect([running(), started("a3")]).toEqual([["fix/sail"], 1]);
  ends("a3");
  expect(running()).toEqual([]);
  const other = path.join(root, "other");
  const made = spawnSync("git", ["worktree", "add", "-q", "-b", "fix/hull", other], {
    cwd: root,
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  expect(made.status).toBe(0);
  starts("a4");
  agent("a4", "Paint the hull", `WORKTREE: ${other}\nGo.`);
  calls("a4");
  expect(running()).toEqual([]);
});

test("Given a helper that ends by itself, Then it no longer runs and did not fail, whatever helpers go on; When the host lists a command, or it launched a helper, Then it shows until nothing is at work", () => {
  const tree = worktree("fix/sail");
  piece("fix/sail", tree);
  const id = agent("a1", "Fix the sail", `WORKTREE: ${tree}\nGo.`);
  const env = { WORKIT_STATE_DIR: process.env.WORKIT_STATE_DIR };
  const hook = (value: object) => expect(runHook(PLUGIN_DIR, value, env).status).toBe(0);
  const starts = () => {
    send(payload("subagent-start", { agent_id: id }));
    expect(running()).toEqual(["fix/sail"]);
  };
  const ends = (...background_tasks: unknown[]) =>
    hook(
      payload("subagent-stop", {
        agent_id: id,
        background_tasks: [{ id, type: "subagent" }, ...background_tasks],
      }),
    );
  const other = { id: "a2", type: "subagent", status: "running" };
  starts();
  ends(other);
  expect([running(), trouble()]).toEqual([[], []]);
  // The host does not say whose command it is.
  starts();
  ends({ id: "b1", type: "shell", status: "running" });
  expect(running()).toEqual(["fix/sail"]);
  send(payload("stop", { last_assistant_message: "Done.", background_tasks: [] }));
  expect(running()).toEqual([]);
  starts();
  hook({ ...spawn({ description: "Look", prompt: "Look.", model: "sonnet" }), agent_id: id });
  ends(other);
  expect(running()).toEqual(["fix/sail"]);
  starts();
  ends();
  expect(running()).toEqual([]);
});

test("Given a helper at work in one terminal, When a second one resumes the session and ends a turn without it, Then it still runs; When its host is gone, Then it does not", () => {
  const tree = worktree("fix/sail");
  piece("fix/sail", tree);
  const id = agent("a1", "Fix the sail", `WORKTREE: ${tree}\nGo.`);
  // This test's own process stands for the first terminal's host.
  const stamp = (pid: number, start: string) => {
    const file = activityFile(process.env, LEAD, id);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `busy ${pid} ${start} ${Date.now()}\n`);
  };
  const resume = () => send(payload("session-start-compact", { source: "resume" }));
  const turnEnds = () =>
    send(payload("stop", { last_assistant_message: "Done.", background_tasks: [] }));
  const alive = processStartOf(process.pid) ?? "-";
  stamp(process.pid, alive);
  turnEnds();
  expect(running()).toEqual(["fix/sail"]);
  resume();
  turnEnds();
  expect(running()).toEqual(["fix/sail"]);
  stamp(2 ** 31 - 2, "1");
  resume();
  expect([running(), trouble()]).toEqual([[], []]);
});

/** Claude Code leaves this session for `next`, or ends: what 2.1.358 sends. */
const leaves = (reason: string, next?: string, from = LEAD) => {
  const at = { session_id: from, transcript_path: path.join(root, "session.jsonl") };
  send(payload("session-end", { ...at, reason }));
  const source = reason;
  if (next)
    send(payload("session-start-compact", { source, session_id: next, transcript_path: null }));
};
const turnEndsIn = (session: string, ...ids: string[]) =>
  send(
    payload("stop", {
      session_id: session,
      transcript_path: path.join(root, "next.jsonl"),
      last_assistant_message: "Done.",
      background_tasks: ids.map((id) => ({ id, type: "subagent", status: "running" })),
    }),
  );
const isLinux = process.platform === "linux";

test("Given a helper at work, When the person clears, Then it still shows, since it goes on in the next session; stopped with Esc, it leaves at the end of the next turn there", () => {
  const tree = worktree("fix/sail");
  piece("fix/sail", tree);
  const id = agent("a1", "Fix the sail", `WORKTREE: ${tree}\nGo.`);
  send(payload("subagent-start", { agent_id: id }));
  leaves("clear", "s-next");
  expect(running()).toEqual(["fix/sail"]);
  turnEndsIn("s-next", id);
  expect(running()).toEqual(["fix/sail"]);
  // A second /clear: the first session is not forgotten.
  leaves("clear", "s-third", "s-next");
  turnEndsIn("s-third");
  expect([running(), trouble()]).toEqual([isLinux ? [] : ["fix/sail"], []]);
  send(payload("subagent-start", { agent_id: id }));
  expect(running()).toEqual(["fix/sail"]);
});

test("Given a helper at work, When the person goes to another session and back with /resume, Then its stamp still says so", () => {
  const tree = worktree("fix/sail");
  piece("fix/sail", tree);
  const id = agent("a1", "Fix the sail", `WORKTREE: ${tree}\nGo.`);
  send(payload("subagent-start", { agent_id: id }));
  leaves("clear", "s-next");
  leaves("resume", LEAD, "s-next");
  const later = readCatchUp(root, {
    session: LEAD,
    env: process.env,
    running: () => [],
    stops: [],
    now: Date.now() + 3 * 3_600_000,
  });
  expect(later.ok && later.value.running.length).toBe(isLinux ? 1 : 0);
});

test("Given helpers of two sessions, When the host of one exits, Then its own are at work no more, and the other's are", () => {
  const tree = worktree("fix/sail");
  piece("fix/sail", tree);
  const id = agent("a1", "Fix the sail", `WORKTREE: ${tree}\nGo.`);
  send(payload("subagent-start", { agent_id: id }));
  leaves("prompt_input_exit", undefined, "s-other");
  expect(running()).toEqual(["fix/sail"]);
  leaves("prompt_input_exit");
  expect([running(), trouble()]).toEqual([isLinux ? [] : ["fix/sail"], []]);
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

test("Given three helpers of one title that failed, When one new helper starts, Then it takes up the newest alone, and never one that has a branch", () => {
  const tree = worktree("fix/sail");
  send(failure(agent("a0", "Review it", `WORKTREE: ${tree}\nGo.`)));
  for (const id of ["a1", "a2", "a3"]) {
    send(failure(agent(id, "Review it"), `API Error: 50${id[1]}`));
    // Two in one millisecond have no newest.
    Bun.sleepSync(3);
  }
  const left = () => trouble().map(([, reason, branch]) => [reason, branch]);
  expect(left()).toHaveLength(4);
  const launch = (prompt: string) =>
    send(spawn({ description: "Review it", prompt, subagent_type: "general-purpose" }));
  launch("Go.");
  expect(left()).toHaveLength(3);
  expect(left()).not.toContainEqual(["API Error: 503", null]);
  launch("Go.");
  launch("Go.");
  launch("Go.");
  expect(left()).toEqual([["API Error: 500 the model failed", "fix/sail"]]);
  launch(`WORKTREE: ${tree}\nGo.`);
  expect(left()).toEqual([]);
});

test("Given a helper that failed, When another lead's helper takes over its branch, Then it is gone in the first lead's view too, and shows again only when it fails again", () => {
  const tree = worktree("fix/sail");
  const id = agent("a1", "Fix the sail", `WORKTREE: ${tree}\nGo.`);
  send(failure(id));
  expect([trouble().length, trouble("s-other").length, trouble(null).length]).toEqual([1, 0, 1]);
  const prompt = `WORKTREE: ${tree}\nGo on.`;
  const input = { description: "Take over", prompt, subagent_type: "general-purpose" };
  send({ ...spawn(input), session_id: "s-other" });
  expect([trouble().length, trouble("s-other").length, trouble(null).length]).toEqual([0, 0, 0]);
  send(payload("subagent-start", { agent_id: id }));
  send(failure(id));
  expect(trouble()).toHaveLength(1);
  send(payload("subagent-start", { agent_id: id }));
  expect(trouble()).toEqual([]);
});

test("Given a failure without a word on why, Then it shows with an empty reason", () => {
  send(payload("stop-failure", { agent_id: agent("a1", "Fix it"), last_assistant_message: null }));
  expect(trouble()).toEqual([["Fix it", "", null]]);
});

test("Given an error of a provider, Then the reason is its code or name and first clause, and no word of the request", () => {
  for (const [error, reason] of [
    ["API Error: 500 Internal server error", "API Error: 500 Internal server error"],
    ["API Error: Connection error.", "API Error: Connection error"],
    ["prompt is too long: 213462 tokens > 200000 maximum", "prompt is too long"],
    ["TypeError: fetch failed", "TypeError: fetch failed"],
    ["connect ECONNREFUSED 127.0.0.1:80", "connect ECONNREFUSED"],
    ["Overloaded", "Overloaded"],
    ["Request timed out.", "Request timed out"],
    ["Timed out after 120000ms", "Timed out"],
    ['API Error: 400 {"type":"error","message":"my diary"}', "API Error: 400"],
    ["", ""],
  ])
    expect(shortReason(error), error).toBe(reason);
  const said = "dear diary";
  for (const quoted of [
    `"${said}"`,
    `'${said}'`,
    `\`${said}\``,
    `“${said}”`,
    `‘${said}’`,
    `«${said}»`,
    `„${said}“`,
    `: ${said}`,
    said,
    "querido diario",
    "año nuevo",
  ])
    expect(shortReason(`Invalid content ${quoted} at 3`), quoted).toBe("Invalid content");
  expect(shortReason(`400 ${said}`)).toBe("400");
  expect(shortReason(said)).toBe("");
  // It goes into the ledger that way.
  const key = `sk-ant-api03-${"a1B2".repeat(12)}`;
  send(failure(agent("a1", "Fix the sail"), `API Error: 401 Invalid key ${key} of ${said}`));
  const rows = JSON.stringify(readLedger(root));
  expect(rows).toContain("API Error: 401 Invalid key");
  expect(rows).not.toContain(key);
  expect(rows).not.toContain(said);
});

test("Given a new subagent in a detached worktree, as a reviewer has one, When it runs its first command, Then its row holds that worktree and no branch", () => {
  const tree = worktree("fix/sail");
  spawnSync("git", ["switch", "-q", "--detach"], { cwd: tree, timeout: 30_000 });
  const id = agent("a1", "Review the sail", `WORKTREE: ${tree}\nGo.`);
  send(payload("pre-tool-use-bash", { agent_id: id, tool_input: { command: "ls" } }));
  const ledger = readLedger(root);
  if (!ledger.ok) throw new Error(ledger.error);
  expect(ledger.value.rows.find(({ type }) => type === "helper.started")).toMatchObject({
    helper: id,
    branch: null,
    worktree: tree,
  });
});

test("Given a subagent in a worktree, When it goes on, Then its row holds the role, tier, model and effort that the host's files name", () => {
  const tree = worktree("fix/sail");
  const id = agent("a1", "Fix the sail", `TIER: standard\nWORKTREE: ${tree}\nGo.`);
  const dir = path.join(root, "session", "subagents");
  writeFileSync(
    path.join(dir, `agent-${id}.meta.json`),
    JSON.stringify({ agentType: "workit:implementer", description: "Fix the sail" }),
  );
  appendFileSync(
    path.join(dir, `agent-${id}.jsonl`),
    `${JSON.stringify({ type: "assistant", effort: "medium", message: { model: "claude-sonnet-5-6", content: [] } })}\n`,
  );
  send(payload("subagent-start", { agent_id: id }));
  const ledger = readLedger(root);
  if (!ledger.ok) throw new Error(ledger.error);
  expect(ledger.value.rows.find(({ type }) => type === "helper.started")).toMatchObject({
    helper: "a1",
    branch: "fix/sail",
    role: "implementer",
    tier: "standard",
    model: "claude-sonnet-5-6",
    effort: "medium",
  });
});
