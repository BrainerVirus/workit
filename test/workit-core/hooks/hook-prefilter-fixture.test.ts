// Shared Rust + TypeScript parity fixture for the hook pre-filter (#1254):
// test/fixtures/hook-prefilter.json holds wk-core::hook::prefilter and the
// TypeScript hook pre-filter helpers to the exact same answers.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HEAVY_WORDS, maybeHeavy } from "@/packages/workit-core/src/core/heavy-words";
import {
  deniedUnjudged,
  LATE_DENY_REASON,
  type DeadlineCallKind,
} from "@/packages/workit-core/src/hooks/deadline-class";
import { mayRunUserOnly } from "@/packages/workit-core/src/hooks/delivery-verbs";
import { antigravityAdapter } from "@/packages/workit-core/src/hooks/hosts/antigravity";
import { isWriteTool } from "@/packages/workit-core/src/hooks/hosts/fields";
import { namesGuarded, shellMayMatter } from "@/packages/workit-core/src/hooks/prefilter";
import { namesYtrack } from "@/packages/workit-core/src/hooks/ytrack-word";

const ROOT = path.resolve(import.meta.dir, "../../..");
const FIXTURE = JSON.parse(
  readFileSync(path.join(ROOT, "test/fixtures/hook-prefilter.json"), "utf8"),
) as {
  namesGuarded: Array<{ name: string; text: string; expected: boolean }>;
  namesYtrack: Array<{ name: string; text: string; expected: boolean }>;
  mayRunUserOnly: Array<{ name: string; text: string; expected: boolean }>;
  maybeHeavy: Array<{ name: string; command: string; patterns: string[]; expected: boolean }>;
  deniedUnjudged: Array<{
    name: string;
    kind: DeadlineCallKind;
    text: string;
    agentType: string | null;
    expected: boolean;
  }>;
};

test("Given the shared hook-prefilter fixture, When TypeScript evaluates namesGuarded, Then every case matches, for a state dir set by hand too", () => {
  expect(FIXTURE.namesGuarded.length).toBeGreaterThan(0);
  const env = { WORKIT_STATE_DIR: "/srv/agents", WORKIT_CONFIG_DIR: "/srv/config" };
  for (const item of FIXTURE.namesGuarded) {
    expect(namesGuarded(item.text, env), item.name).toBe(item.expected);
    const moved = item.text.replaceAll("~/.local/state/workit", "/srv/agents");
    expect(namesGuarded(moved, env), `${item.name}, moved`).toBe(item.expected);
  }
});

test("Given a checkout with no task store, When a light command names an agent's worktree or a guarded path, Then only the guarded path goes to the runtime", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "wk-prefilter-shell-"));
  try {
    mkdirSync(path.join(cwd, ".git"));
    // A Windows state dir holds a `:`, so mayReach leaves every command with a `/` to the runtime.
    const agentsOwn = "cat ~/.local/state/workit/worktrees/app/a.ts";
    expect(shellMayMatter(agentsOwn, cwd)).toBe(process.platform === "win32");
    for (const command of ["cat ~/.local/state/workit/threads.db", "git status", "npm test"])
      expect(shellMayMatter(command, cwd), command).toBe(true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("Given the shared hook-prefilter fixture, When TypeScript evaluates namesYtrack, Then every case matches", () => {
  expect(FIXTURE.namesYtrack.length).toBeGreaterThan(0);
  for (const item of FIXTURE.namesYtrack)
    expect(namesYtrack(item.text), item.name).toBe(item.expected);
});

test("Given the shared hook-prefilter fixture, When TypeScript evaluates mayRunUserOnly, Then every case matches", () => {
  expect(FIXTURE.mayRunUserOnly.length).toBeGreaterThan(0);
  for (const item of FIXTURE.mayRunUserOnly)
    expect(mayRunUserOnly(item.text), item.name).toBe(item.expected);
});

test("Given the shared hook-prefilter fixture, When TypeScript evaluates maybeHeavy, Then every case matches", () => {
  expect(FIXTURE.maybeHeavy.length).toBeGreaterThan(0);
  const base = mkdtempSync(path.join(tmpdir(), "wk-prefilter-fixture-"));
  try {
    const cwd = path.join(base, "work");
    mkdirSync(cwd, { recursive: true });
    for (const [index, item] of FIXTURE.maybeHeavy.entries()) {
      const state = path.join(base, `state-${index}`);
      mkdirSync(state, { recursive: true });
      if (item.patterns.length > 0)
        writeFileSync(
          path.join(state, "heavy-commands.json"),
          JSON.stringify({ patterns: item.patterns }),
        );
      expect(maybeHeavy(item.command, cwd, { WORKIT_STATE_DIR: state }), item.name).toBe(
        item.expected,
      );
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("Given the shared hook-prefilter fixture, When TypeScript evaluates deniedUnjudged, Then every case matches", () => {
  expect(FIXTURE.deniedUnjudged.length).toBeGreaterThan(0);
  for (const item of FIXTURE.deniedUnjudged)
    expect(deniedUnjudged(item.kind, item.text, item.agentType), item.name).toBe(item.expected);
});

test("Given wk-core's HEAVY_WORDS constant, When compared with core/heavy-words.ts, Then both word sets are equal", () => {
  const source = readFileSync(path.join(ROOT, "crates/wk-core/src/hook/prefilter.rs"), "utf8");
  const block = /pub const HEAVY_WORDS: &\[&str\] = &\[([\s\S]*?)\];/u.exec(source)?.[1] ?? "";
  const rustWords = [...block.matchAll(/"([^"]+)"/gu)].map((match) => match[1]);
  expect(rustWords.length).toBeGreaterThan(0);
  expect(rustWords.toSorted()).toEqual([...HEAVY_WORDS].toSorted());
});
test("Given workit-native's Antigravity write tool list and envelopes, When compared with TypeScript Antigravity adapter, Then both agree", () => {
  const hookRs = readFileSync(path.join(ROOT, "crates/workit-native/src/hook.rs"), "utf8");
  const block =
    /fn is_antigravity_write[\s\S]*?matches!\(\s*normalized\.as_str\(\),([\s\S]*?)\)/u.exec(
      hookRs,
    )?.[1];
  const rustWriteTools = [...(block ?? "").matchAll(/"([^"]+)"/gu)].map((match) => match[1]);
  expect(rustWriteTools.length).toBeGreaterThan(0);
  for (const name of rustWriteTools) expect(isWriteTool(name), name).toBe(true);
  expect(isWriteTool("edit_file")).toBe(true);
  expect(isWriteTool("write_file")).toBe(true);
  expect(isWriteTool("read_file")).toBe(false);

  // Antigravity protojson envelopes must stay aligned with emit_fast_allow / emit_late_deny.
  expect(antigravityAdapter.render({ kind: "none" }, "PreToolUse").json).toEqual({});
  expect(
    antigravityAdapter.render(
      { kind: "deny", reason: LATE_DENY_REASON, unblock: null },
      "PreToolUse",
    ).json,
  ).toEqual({ decision: "deny", reason: LATE_DENY_REASON });
});
