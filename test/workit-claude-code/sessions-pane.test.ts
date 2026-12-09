// The Workit sessions pane, a Claude Code mod (hooks/register.tsx): what it
// draws from `workit sessions list --json`, how the plugin ships it, and,
// where a `claude` binary is on PATH, the engine's own validate and test kit.
import { expect, test } from "bun:test";
import { type SpawnSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseSessions, sessionLine } from "@/packages/workit-claude-code/hooks/sessions-view";
import { PLUGIN_DIR } from "./plugin-helpers";

const NOW = 1_800_000_000_000;
const envelope = (sessions: unknown[]) =>
  JSON.stringify({ ok: true, code: "ok", data: { sessions } });

test("given the sessions JSON, the pane rows come newest first with subagents marked", () => {
  const { rows, error } = parseSessions(
    0,
    envelope([
      { host: "opencode", id: "old", subagent: false, updatedMs: NOW - 3_600_000, toolCalls: 2 },
      {
        host: "claude-code",
        id: "agent-abc",
        subagent: true,
        updatedMs: NOW - 60_000,
        model: "sonnet",
        branch: "feature/x",
        toolCalls: 9,
      },
    ]),
  );
  expect(error).toBeNull();
  expect(rows.map((row) => row.id)).toEqual(["agent-abc", "old"]);
  expect(sessionLine(rows[0], NOW)).toBe(
    "  sub claude-code  agent-abc  feature/x  sonnet  1m ago  9 calls",
  );
  expect(sessionLine(rows[1], NOW)).toBe("opencode  old  -  -  1h ago  2 calls");
});

test("given a CLI failure, the pane shows its error instead of rows", () => {
  const refused = JSON.stringify({ ok: false, code: "invalid_input", error: "unknown option" });
  expect(parseSessions(2, refused)).toEqual({ rows: [], error: "unknown option" });
  expect(parseSessions(127, "sh: workit: not found")).toEqual({
    rows: [],
    error: "workit sessions list exited 127 without JSON",
  });
});

test("the plugin names the mod module beside its command hooks and ships its files", () => {
  const read = (file: string) => JSON.parse(readFileSync(path.join(PLUGIN_DIR, file), "utf8"));
  expect(read("hooks/hooks.json").modules).toEqual(["./register.tsx"]);
  expect(read(".claude-plugin/plugin.json").types).toBe("./types/index.d.ts");
  expect(read("package.json").files).toEqual(
    expect.arrayContaining(["hooks/register.tsx", "hooks/sessions-view.ts", "types/"]),
  );
});

const SPAWN: SpawnSyncOptionsWithStringEncoding = {
  encoding: "utf8",
  timeout: 50_000,
  stdio: ["ignore", "pipe", "pipe"],
};
const hasClaude = spawnSync("claude", ["--version"], SPAWN).status === 0;

test.skipIf(!hasClaude)(
  "given the installed Claude Code, the mod validates and its pane lists the CLI's sessions",
  () => {
    const validate = spawnSync("claude", ["plugin", "validate", PLUGIN_DIR], SPAWN);
    expect(validate.stdout + validate.stderr).toContain("modules: hooks/register.tsx");
    expect(validate.stdout + validate.stderr).not.toMatch(/Found \d+ errors?/u);

    const dir = mkdtempSync(path.join(tmpdir(), "workit-mod-"));
    try {
      for (const part of [".claude-plugin", "hooks", "types"])
        cpSync(path.join(PLUGIN_DIR, part), path.join(dir, part), { recursive: true });
      cpSync(
        path.join(PLUGIN_DIR, "mod-tests", "sessions-pane.tsx"),
        path.join(dir, "hooks", "sessions-pane.test.tsx"),
      );
      const run = spawnSync("claude", ["plugin", "test", dir], SPAWN);
      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(run.stdout).toContain("2 pass");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  60_000,
);
