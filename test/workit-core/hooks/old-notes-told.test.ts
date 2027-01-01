// That old notes are deleted in a week reaches the person, and only that starts the week (#1545).
import { afterAll, afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleAntigravityHook } from "@/packages/workit-antigravity/hooks/workit-hook";
import { takeAutoGcNotice, writeAutoGcNotice } from "@/packages/workit-core/src/hooks/auto-gc";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
} from "@/packages/workit-core/src/hooks/index";
import {
  leaveOldNotesLine,
  oldNotesLine,
  oldNotesToldAt,
} from "@/packages/workit-core/src/hooks/old-notes-told";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { repo, roots, seen } from "./catch-up-fixture";
import { antigravityFixture } from "./hook-fixtures";

const LINE = "Workit: the old notes of proj/a are deleted for good in a week.";
const KEYS = [
  "WORKIT_STATE_DIR",
  "CLAUDE_CODE_ENTRYPOINT",
  "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
] as const;
const saved = KEYS.map((key) => [key, process.env[key]] as const);
let home: ConfigHome;
let state = "";
beforeEach(() => {
  home = useConfigHome("workit-old-notes-told-");
  state = mkdtempSync(path.join(os.tmpdir(), "workit-old-notes-told-"));
  roots.push(state);
  process.env.WORKIT_STATE_DIR = state;
  process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
  delete process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE;
});
afterEach(() => {
  setSystemTime();
  home.restore();
  for (const [key, value] of saved)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const HOSTS = [
  { adapter: claudeCodeAdapter, file: "claude-code", start: "session-start-compact" },
  { adapter: codexAdapter, file: "codex", start: "session-start" },
] as const;
type Host = (typeof HOSTS)[number];
const fire = (host: Host, event: string, cwd: string, extra: object = {}) => {
  const captured = readFileSync(
    path.join(import.meta.dir, `../../fixtures/hooks/${host.file}/${event}.json`),
    "utf8",
  );
  const out = dispatchHook(host.adapter, { ...JSON.parse(captured), cwd, ...extra }, {});
  expect(out.error).toBeNull();
  return String(out.json.systemMessage ?? "");
};
const types = (host: Host, cwd: string, prompt: string) =>
  fire(host, "user-prompt-submit", cwd, { prompt });

for (const host of HOSTS) {
  test(`${host.file}: Given the line, When a session starts or a program writes, Then it still waits; the person's own message puts it on their screen, once`, () => {
    const cwd = repo([seen(1)]);
    expect(leaveOldNotesLine(LINE)).toBe(true);
    fire(host, host.start, cwd);
    types(host, cwd, "<task-notification>\n<status>completed</status>\n</task-notification>");
    expect(oldNotesToldAt()).toBeNull();
    expect(oldNotesLine()).toBe(LINE);

    const before = Date.now();
    expect(types(host, cwd, "go on")).toContain(LINE);
    expect(oldNotesToldAt()).toBeGreaterThanOrEqual(before);
    expect(types(host, cwd, "and now")).not.toContain(LINE);
  });

  test(`${host.file}: Given a thread of T3 Code, which draws no line of a hook, Then it waits for another window`, () => {
    process.env.CLAUDE_CODE_ENTRYPOINT = "t3-code";
    process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = "T3 Code";
    const cwd = repo([seen(1)]);
    leaveOldNotesLine(LINE);
    types(host, cwd, "go on");
    expect(oldNotesToldAt()).toBeNull();
    expect(oldNotesLine()).toBe(LINE);
  });
}

test("Given Antigravity's terminal, which draws nothing of a hook, Then the agent is asked once to say it, and it counts only when the answer has it", () => {
  const cwd = repo([seen(1)]);
  const transcriptPath = path.join(state, "antigravity-cli", "transcript_full.jsonl");
  mkdirSync(path.dirname(transcriptPath), { recursive: true });
  const wrote = (type: string, content: string) => {
    const line = { ...antigravityFixture("agy-1.6.7/transcript-answer", cwd), type, content };
    appendFileSync(
      transcriptPath,
      `${JSON.stringify({ ...line, created_at: new Date().toISOString() })}\n`,
    );
  };
  const send = (name: string, extra: object = {}) =>
    JSON.stringify(
      handleAntigravityHook({
        ...antigravityFixture(`agy-1.6.7/${name}`, cwd),
        transcriptPath,
        ...extra,
      }),
    );
  const typed = (lastUserInput: string) => {
    wrote("USER_INPUT", lastUserInput);
    return send("pre-invocation", { lastUserInput });
  };
  leaveOldNotesLine(LINE);
  expect(typed("go on")).toContain(LINE);
  wrote("PLANNER_RESPONSE", "Done.");
  send("stop");
  expect(oldNotesToldAt()).toBeNull();
  // Not at every message; a day later again.
  expect(typed("more")).not.toContain(LINE);
  setSystemTime(new Date(Date.now() + 25 * 60 * 60 * 1000));
  expect(typed("good morning")).toContain(LINE);
  wrote("PLANNER_RESPONSE", `**Good morning.**\n\n${LINE}\n\nNow to your message.`);
  send("stop");
  expect(oldNotesToldAt()).not.toBeNull();
  expect(oldNotesLine()).toBe("");
});

test("Given a line that nobody saw, When other notices come and go, Then it stays; a newer one takes its place, and an empty one takes it away", () => {
  leaveOldNotesLine(LINE);
  writeAutoGcNotice("Removed 2 folders.");
  expect(takeAutoGcNotice()).toBe("Removed 2 folders.");
  expect(oldNotesToldAt()).toBeNull();
  expect(oldNotesLine()).toBe(LINE);
  const more = LINE.replace("proj/a", "proj/a, proj/b");
  expect(leaveOldNotesLine(more)).toBe(true);
  expect(oldNotesLine()).toBe(more);
  leaveOldNotesLine("");
  expect(oldNotesLine()).toBe("");
});

test("Given a stamp from a clock that was ahead, Then nobody was told", () => {
  mkdirSync(path.join(state, "gc"), { recursive: true });
  const stamp = (at: number) => writeFileSync(path.join(state, "gc", "told.stamp"), `${at}\n`);
  stamp(Date.now() + 60_000);
  expect(oldNotesToldAt()).toBeNull();
  stamp(Date.now() - 60_000);
  expect(oldNotesToldAt()).not.toBeNull();
});
