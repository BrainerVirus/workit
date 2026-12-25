import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { spawn as startProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { exhaustedProviders, markExhausted } from "@/packages/workit-core/src/core/model-fallback";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { claudeProjectSlug } from "@/packages/workit-core/src/hooks/model-limit";
import {
  applySpawnModel,
  injectLeadSwitch,
  injectSpawnNotes,
  observeSubagentLimit,
  type SpawnNotes,
} from "@/packages/workit-opencode/src/v2/spawn-model";
import { PLUGIN_DIR, runHook } from "@/test/workit-claude-code/plugin-helpers";
import { useConfigHome, type ConfigHome } from "../../shared/grant-home";
import { fixture } from "./hook-fixtures";

// #655: the host hook sees a worker die on a usage limit, marks the provider
// exhausted, tells the lead to re-dispatch once, and the next spawn of the
// role falls back.

let configHome: ConfigHome;
const saved = {
  state: process.env.WORKIT_STATE_DIR,
  claude: process.env.CLAUDE_CONFIG_DIR,
};
let cwd: string;
let claudeDir: string;
const dirs: string[] = [];
const temp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};
const reset = (): void => {
  process.env.WORKIT_STATE_DIR = temp("wk-model-limit-state-");
  claudeDir = temp("wk-model-limit-claude-");
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  cwd = temp("wk-model-limit-cwd-");
};
beforeAll(() => {
  configHome = useConfigHome("wk-model-limit-");
  reset();
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  rmSync(path.join(configHome.configDir, "workspaces.json"), { force: true });
  reset();
});
afterAll(() => {
  configHome.restore();
  for (const [key, value] of [
    ["WORKIT_STATE_DIR", saved.state],
    ["CLAUDE_CONFIG_DIR", saved.claude],
  ] as const)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

const LIMIT = "You've hit your weekly limit · resets 7pm (America/Santiago)";

/** A subagent transcript as Claude Code writes it: spawn prompt first, the API error last. */
const transcript = (
  prompt: string,
  last: Record<string, unknown>,
  agent = "a1",
  agentType = "workit:verifier",
): void => {
  const dir = path.join(claudeDir, "projects", claudeProjectSlug(cwd), "session-1", "subagents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `agent-${agent}.meta.json`), JSON.stringify({ agentType }));
  writeFileSync(
    path.join(dir, `agent-${agent}.jsonl`),
    [
      { type: "user", message: { role: "user", content: prompt } },
      {
        type: "assistant",
        message: { model: "claude-opus-5", content: [{ type: "text", text: "working" }] },
      },
      last,
    ]
      .map((line) => JSON.stringify(line))
      .join("\n"),
  );
};
const apiError = (text: string) => ({
  type: "assistant",
  isApiErrorMessage: true,
  error: "rate_limit",
  message: { model: "<synthetic>", content: [{ type: "text", text }] },
});

type Out = { hookSpecificOutput?: { additionalContext?: string } };
const spawn = (input: Record<string, unknown>): Out =>
  dispatchHook(claudeCodeAdapter, {
    ...fixture("claude-code", "pre-tool-use-bash", cwd),
    tool_name: "Agent",
    tool_input: { description: "d", prompt: "do it", ...input },
  }).json;

test("G a Claude Code worker whose transcript ends on the weekly-limit API error, W the next Agent spawn runs, T Anthropic is exhausted and the lead is told once to send it again after the reset", () => {
  transcript("GOAL: x\nWORKTREE: /w", apiError(LIMIT));
  const out = spawn({ subagent_type: "workit:verifier" });
  expect(exhaustedProviders().map((one) => one.provider)).toEqual(["anthropic"]);
  const context = out.hookSpecificOutput?.additionalContext ?? "";
  expect(context).toContain("died on a usage limit");
  expect(context).toContain("send it again after the reset, with the same prompt");
  expect(
    spawn({ subagent_type: "workit:verifier" }).hookSpecificOutput?.additionalContext ?? "",
  ).not.toContain("died on a usage limit");
});

test("G an Opus limit and a reviewer with Opus first, W its worker died of it, T it is sent again at once where Sonnet is named next, and after the reset where only a model of another host is", () => {
  const told = (...reviewer: string[]) => {
    reset();
    writeFileSync(
      path.join(configHome.configDir, "workspaces.json"),
      JSON.stringify({ models: { roles: { reviewer } } }),
    );
    transcript(
      "Review it",
      apiError("Opus weekly limit reached · resets 7pm (UTC)"),
      "a1",
      "workit:reviewer",
    );
    return spawn({ subagent_type: "Explore" }).hookSpecificOutput?.additionalContext ?? "";
  };
  expect(told("opus", "sonnet")).toContain("its role now runs on the next model in its list");
  expect(told("opus", "openai/gpt-5.5")).toContain("send it again after the reset");
});

test("G a Claude Code lead whose own session hit the limit, W it spawns, T it is told to go on elsewhere; with whenUsedUp off it hears nothing and the limit is marked all the same", () => {
  const told = (whenUsedUp: string) => {
    reset();
    writeFileSync(
      path.join(configHome.configDir, "workspaces.json"),
      JSON.stringify({ models: { whenUsedUp } }),
    );
    const dir = path.join(claudeDir, "projects", claudeProjectSlug(cwd));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "lead-1.jsonl"), JSON.stringify(apiError(LIMIT)));
    const out = spawn({ subagent_type: "workit:verifier" });
    expect(exhaustedProviders().map((one) => one.provider)).toEqual(["anthropic"]);
    return out.hookSpecificOutput?.additionalContext ?? "";
  };
  expect(told("ask")).toContain("continue on another host or after the reset");
  const off = told("off");
  expect(off).not.toContain("this session hit a usage limit");
  expect(off).not.toMatch(/another (?:host|provider)|models\.lead/u);
});

test("G a worker whose own final report discusses a usage limit, W the next spawn runs, T nothing is marked exhausted", () => {
  transcript("GOAL: x", {
    type: "assistant",
    message: {
      model: "claude-opus-5",
      content: [{ type: "text", text: "Done: Workit now parses the usage limit text." }],
    },
  });
  spawn({ subagent_type: "workit:verifier" });
  expect(exhaustedProviders()).toEqual([]);
});

const OPENCODE_LIST = {
  models: { roles: { verifier: { opencode: ["anthropic/claude-sonnet-5", "openai/gpt-5.5"] } } },
};

test("G an OpenCode verifier whose subagent call errors on a usage limit, W the next verifier spawn runs, T it gets the second model and the lead is told to re-dispatch", () => {
  writeFileSync(path.join(configHome.configDir, "workspaces.json"), JSON.stringify(OPENCODE_LIST));
  const notes: SpawnNotes = new Map();
  const first = { agent: "workit-verifier", prompt: "verify x" } as Record<string, unknown>;
  applySpawnModel(cwd, { sessionID: "lead", input: first }, notes);
  // The registered workit-verifier agent already runs on the primary model.
  expect(first.model).toBeUndefined();
  notes.clear();
  observeSubagentLimit(
    cwd,
    { sessionID: "lead", input: first, error: new Error(`AI_APICallError: 429 ${LIMIT}`) },
    notes,
  );
  const second = { agent: "workit-verifier", prompt: "verify x" } as Record<string, unknown>;
  applySpawnModel(cwd, { sessionID: "lead", input: second }, notes);
  expect(second.model).toBe("openai/gpt-5.5");
  const system: Array<{ type: "text"; text: string }> = [];
  injectSpawnNotes(notes, "lead", system);
  expect(system.map((one) => one.text).join("\n")).toContain("Re-dispatch it once");
});

test("G an OpenCode lead on an exhausted provider, W its context builds twice, T one switch notice names the next lead model", () => {
  writeFileSync(
    path.join(configHome.configDir, "workspaces.json"),
    JSON.stringify({
      models: { lead: { opencode: ["anthropic/claude-opus-5", "openai/gpt-5.5"] } },
    }),
  );
  const notes: SpawnNotes = new Map();
  observeSubagentLimit(
    cwd,
    { sessionID: "lead", input: { model: "anthropic/claude-opus-5" }, error: LIMIT },
    notes,
  );
  const told = new Set<string>();
  const system: Array<{ type: "text"; text: string }> = [];
  injectLeadSwitch(cwd, "lead", "anthropic/claude-opus-5", told, system);
  injectLeadSwitch(cwd, "lead", "anthropic/claude-opus-5", told, system);
  expect(system).toHaveLength(1);
  expect(system[0].text).toContain("Switch the lead to openai/gpt-5.5 with /models");
});

test("G a completed OpenCode subagent whose short report mentions a usage limit or a 429, W the plugin's execute.after runs, T only an error is read and nothing is marked", () => {
  const source = readFileSync(
    path.join(import.meta.dir, "../../../packages/workit-opencode/src/v2/plugin.ts"),
    "utf8",
  );
  expect(source).toMatch(/if \(event\.status !== "completed"\)\s+observeSubagentLimit\(/u);
  for (const report of [
    "Done: I added a usage limit banner to the settings page.",
    "Done: handles a 429 with retry-after: 3600.",
  ])
    observeSubagentLimit(
      cwd,
      { sessionID: "lead", input: { model: "anthropic/claude-sonnet-5" }, error: report },
      new Map(),
    );
  expect(exhaustedProviders()).toEqual([]);
});

const subagentStop = (last: string, agentId = "a1") => ({
  hook_event_name: "SubagentStop",
  session_id: "lead-1",
  transcript_path: "/tmp/x.jsonl",
  cwd,
  permission_mode: "default",
  stop_hook_active: false,
  agent_id: agentId,
  agent_type: "workit:implementer",
  agent_transcript_path: "/tmp/a.jsonl",
  last_assistant_message: last,
});

test("G a Claude Code worker that stops on a usage limit, W SubagentStop runs, T Anthropic is marked exhausted at once and the stop is not blocked (W2.19)", () => {
  const out = dispatchHook(claudeCodeAdapter, subagentStop(LIMIT));
  expect(out.json).toEqual({});
  expect(exhaustedProviders().map((one) => one.provider)).toEqual(["anthropic"]);
});

test("G a worker whose final report only discusses limits, W SubagentStop runs, T nothing is marked exhausted (W2.19)", () => {
  dispatchHook(claudeCodeAdapter, subagentStop("Done: Workit now parses the usage limit text."));
  dispatchHook(claudeCodeAdapter, subagentStop(`Report.\n${"x".repeat(1200)}\n${LIMIT}`, "a2"));
  expect(exhaustedProviders()).toEqual([]);
});

test("G the Claude Code launcher, W a SubagentStop carries a usage limit, T it loads the runtime and marks the provider; a plain stop stays on the fast path (W2.19)", () => {
  const env = {
    WORKIT_STATE_DIR: process.env.WORKIT_STATE_DIR,
    CLAUDE_CONFIG_DIR: claudeDir,
  };
  const plain = runHook(PLUGIN_DIR, subagentStop("All done.", "a3"), env);
  expect(plain.status, plain.stderr).toBe(0);
  expect(exhaustedProviders()).toEqual([]);
  const limited = runHook(PLUGIN_DIR, subagentStop(LIMIT, "a4"), env);
  expect(limited.status, limited.stderr).toBe(0);
  expect(limited.json).toEqual({});
  expect(exhaustedProviders().map((one) => one.provider)).toEqual(["anthropic"]);
}, 60_000);

test("G four hook processes that see the same ten deaths, W each scans the transcripts at once, T each worker is sent again by one of them", async () => {
  const agents = Array.from({ length: 10 }, (_, n) => `w${n}`);
  for (const agent of agents) transcript(`GOAL: ${agent}`, apiError(LIMIT), agent);
  const gate = temp("wk-model-limit-gate-");
  const script = `
    import { scanClaudeTranscripts } from ${JSON.stringify(
      path.join(import.meta.dir, "../../../packages/workit-core/src/hooks/model-limit.ts"),
    )};
    import { existsSync, writeFileSync } from "node:fs";
    const [gate, me, cwd] = process.argv.slice(-3);
    writeFileSync(gate + "/ready-" + me, "");
    while (!existsSync(gate + "/go")) {}
    process.stdout.write(JSON.stringify(scanClaudeTranscripts(cwd, process.env)));
  `;
  const runs = [0, 1, 2, 3].map(
    (me) =>
      new Promise<string[]>((done, fail) => {
        const child = startProcess(process.execPath, ["-e", script, gate, String(me), cwd], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (chunk) => (out += chunk));
        child.stderr.on("data", (chunk) => (err += chunk));
        child.on("close", (code) => (code === 0 ? done(JSON.parse(out)) : fail(new Error(err))));
      }),
  );
  const ready = (async () => {
    while (readdirSync(gate).length < 4) await Bun.sleep(5);
    writeFileSync(path.join(gate, "go"), "");
  })();
  const [notes] = await Promise.all([Promise.all(runs), ready]);
  const again = notes.flat().filter((note) => note.includes("send it again after the reset"));
  expect(again.map((note) => /worker agent-(w\d)/u.exec(note)?.[1] ?? "").toSorted()).toEqual(
    agents,
  );
}, 60_000);

const minutes = (count: number): string => new Date(Date.now() + count * 60_000).toISOString();

/** A lead's transcript: a prompt sent at `asked`, answered by `model` in two entries. */
const leadTranscript = (asked: string, model = "claude-opus-5", tokens = 40): string => {
  const dir = path.join(claudeDir, "projects", claudeProjectSlug(cwd));
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "lead-1.jsonl");
  const answer = (uuid: string, parentUuid: string) => ({
    type: "assistant",
    uuid,
    parentUuid,
    timestamp: minutes(0),
    message: { model, usage: { output_tokens: tokens }, content: [{ type: "text", text: "ok" }] },
  });
  writeFileSync(
    file,
    [
      { type: "user", uuid: "u1", parentUuid: null, timestamp: asked, message: { content: "go" } },
      { type: "attachment", uuid: "x1", parentUuid: "u1", timestamp: minutes(0) },
      answer("a1", "x1"),
      answer("a2", "a1"),
    ]
      .map((line) => JSON.stringify(line))
      .join("\n"),
  );
  return file;
};
const leadStop = (transcript_path: string) =>
  dispatchHook(claudeCodeAdapter, {
    hook_event_name: "Stop",
    session_id: "lead-1",
    transcript_path,
    cwd,
    permission_mode: "default",
    stop_hook_active: false,
    last_assistant_message: "ok",
  });
const days = (count: number) => new Date(Date.now() + count * 86_400_000);
const keys = () => exhaustedProviders().map((one) => one.provider);

test("G Anthropic exhausted for 5 days, W a Claude Code session answers a prompt sent after the mark and stops, T the mark is gone; an answer to an earlier prompt, or one without a token, leaves it", () => {
  markExhausted("anthropic", days(5), LIMIT, new Date(Date.now() - 10 * 60_000));
  leadStop(leadTranscript(minutes(-20)));
  leadStop(leadTranscript(minutes(-5), "claude-opus-5", 0));
  leadStop(leadTranscript(minutes(-5), "<synthetic>"));
  expect(keys()).toEqual(["anthropic"]);
  leadStop(leadTranscript(minutes(-5)));
  expect(keys()).toEqual([]);
});

test("G an Opus limit, W a Sonnet lead spawns the reviewer, T the mark stays; after an Opus answer the next spawn has no note", () => {
  markExhausted("anthropic/opus", days(5), "limit", new Date(Date.now() - 10 * 60_000));
  leadTranscript(minutes(-5), "claude-sonnet-5-5");
  spawn({ subagent_type: "workit:reviewer" });
  expect(keys()).toEqual(["anthropic/opus"]);
  leadTranscript(minutes(-5));
  expect(spawn({ subagent_type: "workit:reviewer" }).hookSpecificOutput).toBeUndefined();
  expect(keys()).toEqual([]);
});

test("G a worker that died of a limit 10 minutes ago and a lead that has answered since, W the lead spawns, T nothing is marked and the lead is told to send the worker again", () => {
  transcript("GOAL: x", { ...apiError("You've hit your weekly limit"), timestamp: minutes(-10) });
  leadTranscript(minutes(-5));
  const context =
    spawn({ subagent_type: "workit:verifier" }).hookSpecificOutput?.additionalContext ?? "";
  expect(keys()).toEqual([]);
  expect(context).toContain("the limit of anthropic is over by now");
  expect(context).toContain("Re-dispatch it once with the same prompt.");
});
