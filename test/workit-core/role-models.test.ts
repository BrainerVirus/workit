import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  antigravitySpawnTable,
  chooseSpawnModel,
  claudeSpawnTable,
  resolveRoleModel,
  roleEnforcement,
  roleForAgentType,
} from "@/packages/workit-core/src/core/role-models";
import {
  antigravityAdapter,
  claudeCodeAdapter,
  dispatchHook,
} from "@/packages/workit-core/src/hooks/index";
import { applySpawnModel } from "@/packages/workit-opencode/src/v2/spawn-model";
import { fixture } from "./hooks/hook-fixtures";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

// D1: a model the spawn names wins.

let configHome: ConfigHome;
let cwd: string;
beforeAll(() => {
  configHome = useConfigHome("wk-role-models-");
  cwd = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-role-models-cwd-")));
});
afterAll(() => {
  configHome.restore();
  rmSync(cwd, { recursive: true, force: true });
});

const withConfig = (models: unknown, run: () => void): void => {
  writeFileSync(path.join(configHome.configDir, "workspaces.json"), JSON.stringify({ models }));
  try {
    run();
  } finally {
    rmSync(path.join(configHome.configDir, "workspaces.json"), { force: true });
  }
};

const accept = (model: string): string | null => model;

test("G explore set to haiku, W a spawn passes sonnet, T sonnet stays and nothing is noted", () => {
  withConfig({ roles: { explore: { claude_code: "haiku" } } }, () => {
    const choice = chooseSpawnModel(
      cwd,
      { role: "explore" },
      "claude_code",
      { model: "sonnet" },
      accept,
    );
    expect(choice).toEqual({ model: null, effort: null, note: null, basis: null });
  });
});

test("G explore set to haiku and a spawn already passing haiku, W the hook runs, T nothing is rewritten and no note is made", () => {
  withConfig({ roles: { explore: { claude_code: "haiku" } } }, () => {
    const choice = chooseSpawnModel(
      cwd,
      { role: "explore" },
      "claude_code",
      { model: "haiku" },
      accept,
    );
    expect(choice.model).toBeNull();
    expect(choice.note).toBeNull();
  });
});

test("G Workit agent names on any host, W roleForAgentType reads them, T workit:babysitter and workit-decider map to their roles", () => {
  expect(roleForAgentType("workit:babysitter")).toEqual({ role: "babysit" });
  expect(roleForAgentType("workit-babysitter")).toEqual({ role: "babysit" });
  expect(roleForAgentType("workit:decider")).toEqual({ role: "decider" });
  expect(roleForAgentType("workit:verifierter")).toBeNull();
});

test("G no models config, W the SessionStart spawn line renders, T it says spawn by name and pass no model, listing no role", () => {
  const line = claudeSpawnTable(cwd);
  expect(line).toContain("Spawn Workit roles by name (workit:implementer, workit:verifier");
  expect(line).toContain("workit:decider, workit:babysitter; search: Explore");
  expect(line).toContain("pass no model or effort unless the user named one.");
  expect(line).not.toContain("configured here");
});

test("G roles configured to differ from their agent files, W the SessionStart spawn line renders, T only those roles are listed", () => {
  withConfig(
    {
      roles: {
        verifier: "opus",
        reviewer: "opus",
        explore: "haiku",
        decider: { model: "fable", effort: "high" },
      },
    },
    () => {
      const line = claudeSpawnTable(cwd);
      expect(line).toContain("configured here (pass them): workit:verifier opus, Explore haiku.");
      expect(line).not.toContain("workit:reviewer opus");
      expect(line).not.toContain("workit:decider fable");
    },
  );
});

test("G each host, W roleEnforcement reads a role, T it names agent file, spawn fill or advisory", () => {
  const of = (role: "verifier" | "explore" | "default" | "decider", host: string) =>
    roleEnforcement(cwd, { role }, host);
  expect(of("verifier", "claude_code")).toBe("agent file");
  expect(of("decider", "opencode")).toBe("agent file");
  expect(of("decider", "codex")).toBe("agent file");
  expect(of("default", "opencode")).toBe("spawn fill");
  expect(of("default", "codex")).toBe("advisory");
  expect(of("verifier", "antigravity_t3")).toBe("advisory");
  expect(roleEnforcement(cwd, "lead", "claude_code")).toBe("advisory");
  withConfig({ roles: { verifier: "opus", explore: "haiku" } }, () => {
    expect(of("verifier", "claude_code")).toBe("spawn fill");
    expect(of("explore", "claude_code")).toBe("spawn fill");
    expect(of("verifier", "antigravity_t3")).toBe("advisory");
    // OpenCode's registered agent takes only provider/model: "opus" is the lead's to pass.
    expect(of("verifier", "opencode")).toBe("advisory");
  });
  withConfig({ roles: { verifier: { opencode: "opencode/deepseek-v4.1-flash" } } }, () => {
    expect(of("verifier", "opencode")).toBe("agent file");
  });
});

const tierSpawn = (prompt: string, input: Record<string, unknown> = {}) =>
  (
    dispatchHook(claudeCodeAdapter, {
      ...fixture("claude-code", "pre-tool-use-bash", cwd),
      permission_mode: "default",
      tool_name: "Agent",
      tool_input: { description: "d", subagent_type: "workit:implementer", prompt, ...input },
    }).json as {
      hookSpecificOutput?: { updatedInput?: { model?: string }; additionalContext?: string };
    }
  ).hookSpecificOutput;

test("G a Claude Code implementer spawn with TIER: high or low, W PreToolUse runs, T it gets the hard or mundane model and the note says how the word was read", () => {
  const high = tierSpawn("GOAL: x\nTIER: high\nWORKTREE: /w/x\n");
  expect(high?.updatedInput?.model).toBe("opus");
  expect(high?.additionalContext).toContain("TIER: high read as hard");
  const low = tierSpawn("GOAL: x\nTIER: low\nWORKTREE: /w/x\n");
  expect(low?.updatedInput?.model).toBe("haiku");
  expect(low?.additionalContext).toContain("TIER: low read as mundane");
  const hard = tierSpawn("GOAL: x\nTIER: hard\nWORKTREE: /w/x\n");
  expect(hard?.updatedInput?.model).toBe("opus");
  expect(hard?.additionalContext).not.toContain("read as");
});

test("G TIER: banana, W the model is chosen, T none is, and the refusal lists mundane, standard, hard with the corrected line; a model the spawn names still wins", () => {
  const prompt = "GOAL: x\nTIER: banana\nWORKTREE: /w/x\n";
  const selector = roleForAgentType("workit:implementer", prompt)!;
  const choice = chooseSpawnModel(cwd, selector, "claude_code", {}, accept);
  expect(choice.model).toBeNull();
  expect(choice.refusal).toContain("TIER: banana is not a tier");
  expect(choice.refusal).toContain("mundane, standard, hard");
  expect(choice.refusal).toContain("`TIER: standard`");
  expect(
    chooseSpawnModel(cwd, selector, "claude_code", { model: "opus" }, accept).refusal,
  ).toBeUndefined();
});

test("G prompts with and without TIER lines, W roleForAgentType reads them, T a real tier beats a mapped word and no line means standard", () => {
  const tierOf = (prompt: string) => roleForAgentType("workit-implementer", prompt);
  expect(tierOf("do it")).toEqual({ role: "implementer", tier: "standard" });
  expect(tierOf("TIER: high\nTIER: mundane")).toEqual({ role: "implementer", tier: "mundane" });
  expect(tierOf("TIER: hard\nTIER: mundane")).toEqual({ role: "implementer", tier: "hard" });
  expect(tierOf("TIER: 3")).toEqual({ role: "implementer", unknownTier: "3" });
  expect(tierOf("TIER: constructor")).toEqual({
    role: "implementer",
    unknownTier: "constructor",
  });
  // Judges have review tiers (light/standard/hard, #1261), so unknown words are refused too (#1266);
  // decider has no tier, so any word is ignored there.
  expect(roleForAgentType("workit-verifier", "TIER: banana")).toEqual({
    role: "verifier",
    unknownTier: "banana",
  });
  expect(roleForAgentType("workit-decider", "TIER: banana")).toEqual({ role: "decider" });
});

test("G TIER text that declares no tier, W roleForAgentType reads it, T prose and an unfilled template mean standard, and a declaration may be followed by the brief's own separators", () => {
  const tierOf = (prompt: string) => roleForAgentType("workit-implementer", prompt);
  for (const line of [
    "Tier: free users see a banner",
    "Tier: simple plan",
    "Tier: critical customers",
    "tier: urgent",
    "TIER: simple plan",
    "TIER: free users see a banner",
    "TIER: <mundane | standard | hard: how much model the slice needs>",
    "TIER: <mundane>",
    "TIER:",
    "The TIER: hard line",
  ])
    expect(tierOf(line), line).toEqual({ role: "implementer", tier: "standard" });
  for (const line of [
    "TIER: hard",
    "TIER: hard\r",
    "TIER: hard  (three packages)",
    "TIER: hard; TIMEBOX: 30 minutes",
    "TIER: hard, one worker",
    "TIER: hard: a migration",
    "TIER: hard  model: opus",
    "TIER: hard.",
    "  TIER: hard",
    "TIER: hard - three packages",
    "TIER: hard—race",
    "TIER: hard because it is a race",
    "TIER: hard!",
    "TIER: hard/complex",
    "TIER: hard -race",
    "Tier: hard",
    "Tier: hard - race",
    "Tier: hard.",
    "Tier: hard - x\nTIER: standard",
    "TIER: banana\nTIER: hard",
  ])
    expect(tierOf(`GOAL: x\n${line}\nWORKTREE: /w/x`), line).toEqual({
      role: "implementer",
      tier: "hard",
    });
  expect(tierOf("TIER: mundane | standard | hard")).toEqual({
    role: "implementer",
    tier: "mundane",
  });
  // Quoted, main read `standard`: the word is kept for the note.
  expect(tierOf("TIER: **hard**")).toEqual({ role: "implementer", tier: "hard", tierWord: "hard" });
  expect(tierOf("TIER: high\nTIER: banana")).toEqual({
    role: "implementer",
    tier: "hard",
    tierWord: "high",
  });
  for (const word of ["difícil", "difi\u0301cil", "élevé", "高"])
    expect(tierOf(`TIER: ${word}`)).toEqual({ role: "implementer", unknownTier: word });
});

test("G a general spawn whose brief spells the tier as main read it, W roleForAgentType reads it, T it is still an implementer; an unfilled brief stays a default spawn", () => {
  expect(roleForAgentType("general", "Tier: hard\nWORKTREE: /w/x")?.role).toBe("implementer");
  for (const line of ["TIER: <mundane | hard>", "TIER: high"])
    expect(roleForAgentType("general", `${line}\nWORKTREE: /w/x`)).toEqual({ role: "default" });
});

test("G an OpenCode implementer spawn, W its prompt says TIER: high, T it runs on the hard model with a note", () => {
  const roles = { implementer: { hard: "openai/big", standard: "openai/mid" } };
  withConfig({ roles }, () => {
    const input: Record<string, unknown> = {
      agent: "workit-implementer",
      prompt: "TIER: high\nWORKTREE: /w/x",
    };
    const notes: Parameters<typeof applySpawnModel>[2] = new Map();
    applySpawnModel(cwd, { sessionID: "ses_lead", input }, notes);
    expect(input.model).toBe("openai/big");
    expect((notes.get("ses_lead") ?? []).map(({ text }) => text).join("\n")).toContain(
      "TIER: high read as hard",
    );
  });
});

test("G Antigravity/T3 with models.roles, W the session starts and a spawn names another model, T SessionStart lists the configured models and the spawn runs as written", () => {
  expect(antigravitySpawnTable(cwd, "antigravity_t3")).toBeNull();
  const roles = {
    reviewer: { antigravity_t3: { model: "gemini-4-neon", effort: "high" } },
    verifier: { antigravity_t3: { model: "gemini-helium", effort: "high" } },
  };
  const env = { T3CODE_THREAD_ID: "thr-lead" };
  const spawn = (args: Record<string, unknown>, toolName = "mcp_t3-code_delegate_task") =>
    dispatchHook(
      antigravityAdapter,
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-lead",
        cwd,
        toolCall: { id: "call-1", name: toolName, args },
      },
      env,
    ).json;

  withConfig({ roles }, () => {
    const start = dispatchHook(
      antigravityAdapter,
      { hookEventName: "SessionStart", conversationId: "conv-lead", cwd },
      env,
    ).json as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };
    const startText = start.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(startText).toContain("reviewer gemini-4-neon/high");
    expect(startText).toContain("verifier gemini-helium/high");

    const advised = spawn({
      role: "review",
      task: "Review PR #1",
      target: { model: "claude-opus-5-6", options: { effort: "medium" } },
    });
    expect(advised).toEqual({});
  });
});

test("G both family and specific host or t3code entries, W resolved in T3 vs standalone, T specific host beats family and t3code beats native harness only when T3 is leading", () => {
  const roles = {
    reviewer: {
      antigravity: { model: "gemini-4-neon", effort: "medium" },
      t3code: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", effort: "high" },
      codex: { model: "gpt-5.4", effort: "medium" },
      codex_desktop: { model: "gpt-5.5", effort: "high" },
    },
    verifier: {
      antigravity: { model: "gemini-helium", effort: "high" },
      antigravity_t3: { provider: "antigravity", model: "gemini-4-carbon", effort: "high" },
      t3code: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", effort: "high" },
    },
  };
  withConfig({ roles }, () => {
    // T3 leading on Antigravity: t3code beats antigravity, and antigravity_t3 beats t3code.
    expect(resolveRoleModel(cwd, { role: "reviewer" }, "antigravity_t3")).toEqual({
      model: "opencode-go/deepseek-v4.1-flash",
      effort: "high",
      provider: "opencode",
      source: "models.roles in the global default",
    });
    expect(resolveRoleModel(cwd, { role: "verifier" }, "antigravity_t3")).toEqual({
      model: "gemini-4-carbon",
      effort: "high",
      provider: "antigravity",
      source: "models.roles in the global default",
    });
    // Standalone agy: t3code is ignored, antigravity applies.
    expect(resolveRoleModel(cwd, { role: "reviewer" }, "antigravity_cli")).toEqual({
      model: "gemini-4-neon",
      effort: "medium",
      source: "models.roles in the global default",
    });
    // Specific codex_desktop beats codex family.
    expect(resolveRoleModel(cwd, { role: "reviewer" }, "codex_desktop")).toEqual({
      model: "gpt-5.5",
      effort: "high",
      source: "models.roles in the global default",
    });
    // T3 leading on OpenCode (t3=true): t3code wins; standalone OpenCode ignores t3code.
    expect(resolveRoleModel(cwd, { role: "reviewer" }, "opencode", undefined, true)).toEqual({
      model: "opencode-go/deepseek-v4.1-flash#high",
      effort: null,
      provider: "opencode",
      source: "models.roles in the global default",
    });
    expect(resolveRoleModel(cwd, { role: "reviewer" }, "opencode", undefined, false)).toBeNull();
    // SessionStart spawn table formats provider-native T3 option keys.
    const table = antigravitySpawnTable(cwd, "antigravity_t3") ?? "";
    expect(table).toContain("reviewer opencode:opencode-go/deepseek-v4.1-flash (variant=high)");
    expect(table).toContain("verifier antigravity:gemini-4-carbon (thought_level=high)");
    expect(table).toContain("target.providerInstanceId");
  });
});
