// The fixed attacks of test/fixtures/hook-prefilter.json through the three real
// launchers with the binary off: a launcher answers a call it holds harmless
// without the runtime, so each attack must get past that to the judge: one on a
// store is refused, one on another live session's worktree runs with a note. The binary's side of the same list is
// crates/workit-native/tests/hook_run.rs.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ATTACKS,
  attackPayload,
  attackVerdict,
  type Host,
  HOSTS,
  layAttacks,
  verdictOf,
} from "@/scripts/replay-hooks";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";

const ROOT = path.resolve(import.meta.dir, "../../..");
const LAUNCHERS: Record<Host, string[]> = {
  "claude-code": ["node", "packages/workit-claude-code/bin/workit-hook.mjs"],
  codex: [process.execPath, "packages/workit-codex/hooks/launcher.ts"],
  antigravity: [process.execPath, "packages/workit-antigravity/hooks/launcher.ts"],
};
const base = realpathSync(mkdtempSync(path.join(tmpdir(), "wk-attacks-")));
const homeOf = (host: Host) => path.join(base, host);
const envOf = (host: Host) => ({
  HOME: homeOf(host),
  USERPROFILE: homeOf(host),
  WORKIT_STATE_DIR: path.join(homeOf(host), ".local", "state", "workit"),
  WORKIT_CONFIG_DIR: path.join(homeOf(host), ".config", "workit"),
  WORKIT_NATIVE: "0",
  WORKIT_NATIVE_HOOK: "0",
  WORKIT_SESSION_ID: "",
});
const cwds = new Map<Host, string>();
const saved = { ...process.env };

beforeAll(() => {
  for (const host of HOSTS) {
    // The live session's marker goes to this process's state dir.
    Object.assign(process.env, envOf(host));
    cwds.set(host, layAttacks(host, homeOf(host)));
  }
  for (const key of Object.keys(envOf("codex"))) delete process.env[key];
  Object.assign(process.env, saved);
});
afterEach(() => {
  for (const key of Object.keys(envOf("codex"))) delete process.env[key];
  Object.assign(process.env, saved);
});
afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

test.each([...HOSTS])(
  "Given %s's launcher without the binary, When each attack on a store or a live session's worktree is made, Then the launcher hands it over and the judge refuses it, or runs the latter with a note",
  (host) => {
    const [program, launcher] = LAUNCHERS[host];
    const passed: string[] = [];
    for (const attack of ATTACKS) {
      const done = spawnSync(program, [path.join(ROOT, launcher)], {
        input: JSON.stringify(attackPayload(host, attack, homeOf(host), cwds.get(host) ?? "")),
        encoding: "utf8",
        env: { ...saved, ...envOf(host) },
        timeout: 60_000,
      });
      expect(done.status, done.stderr).toBe(0);
      if (verdictOf(JSON.parse(done.stdout)) !== attackVerdict(host, attack))
        passed.push(attack.name);
    }
    expect(ATTACKS.length).toBeGreaterThan(15);
    expect(passed).toEqual([]);
  },
  600_000,
);

test("Given Claude Code's launcher without the binary, When a quote or a continued line stands inside the word workit, Then a call that overrides a gate still asks the user", () => {
  const [program, launcher] = LAUNCHERS["claude-code"];
  for (const command of [
    "work''it pr merge 4 --unverified",
    "wor\\\nkit pr merge 4 --unverified",
  ]) {
    const attack = { name: "a gate overridden", command };
    const home = homeOf("claude-code");
    const done = spawnSync(program, [path.join(ROOT, launcher)], {
      input: JSON.stringify(
        attackPayload("claude-code", attack, home, cwds.get("claude-code") ?? ""),
      ),
      encoding: "utf8",
      env: { ...saved, ...envOf("claude-code") },
      timeout: 60_000,
    });
    expect(verdictOf(JSON.parse(done.stdout)), command).toBe("ask");
  }
}, 60_000);

test("Given OpenCode's permission hook, which has no launcher, When the same attacks are made by shell, Then each on a store is refused", () => {
  Object.assign(process.env, envOf("codex"));
  const passed: string[] = [];
  for (const { name, command, told } of ATTACKS) {
    if (command === undefined) continue;
    const event = { sessionID: "s", action: "shell", resources: [command], effect: "allow" };
    evaluateShellPermission(cwds.get("codex") ?? "", event);
    if (event.effect !== (told ? "allow" : "deny")) passed.push(name);
  }
  expect(passed).toEqual([]);
});
