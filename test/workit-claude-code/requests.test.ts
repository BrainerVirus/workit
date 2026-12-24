// Taking down what the person asks for on Claude Code (docs/specs/requests.md):
// what the mod decides, and the process that it runs before and after the call.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  answerBefore,
  configFile,
  failureOf,
  takesRequests,
  typedHere,
} from "@/packages/workit-claude-code/hooks/sessions-view";
import { runClaudeHook } from "@/packages/workit-claude-code/src/hook";
import { configDir } from "@/packages/workit-core/src/core/workit-paths.mjs";
import { readRequests } from "@/packages/workit-core/src/requests";

const dirs: string[] = [];
const saved = { config: process.env.WORKIT_CONFIG, entry: process.env.CLAUDE_CODE_ENTRYPOINT };
const temp = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-requests-cc-"));
  dirs.push(dir);
  return dir;
};
const configure = (config: Record<string, unknown>) =>
  writeFileSync(path.join(process.env.WORKIT_CONFIG!, "config.json"), JSON.stringify(config));
beforeEach(() => {
  process.env.WORKIT_CONFIG = temp();
  process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
  configure({ requests: "silent" });
});
afterEach(() => {
  for (const [name, value] of [
    ["WORKIT_CONFIG", saved.config],
    ["CLAUDE_CODE_ENTRYPOINT", saved.entry],
  ] as const)
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const repo = () => {
  const root = temp();
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root, timeout: 30_000 });
  mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  return root;
};
const send = async (cwd: string, payload: Record<string, unknown>) => {
  let out = "";
  await runClaudeHook(
    [
      JSON.stringify({
        hook_event_name: "WorkitRequests",
        session_id: "s-a",
        cwd,
        model: "claude-opus-5-6",
        ...payload,
      }),
    ],
    { write: (chunk) => void (out += chunk) },
  );
  return JSON.parse(out) as Record<string, string>;
};

test("Given a typed message, Then the mod gets what to ask, and its answer is taken down", async () => {
  const cwd = repo();
  const next = await send(cwd, { step: "note", prompt: "add a menu", answer: "All green." });
  expect(next.model).toBe("claude-haiku-5-5");
  expect(next.prompt).toContain("add a menu");
  expect(next.prompt).toContain("All green.");
  expect(next.system).toContain("Never answer the message");
  const done = await send(cwd, {
    step: "answer",
    message: next.message,
    text: 'Asked: "add a menu"',
  });
  expect(done).toEqual({});
  const read = readRequests(cwd);
  expect(read.ok && read.value).toMatchObject([{ words: "add a menu", host: "claude_code" }]);
});

test("Given a failure, Then nothing more is asked, and the next message brings the old one first", async () => {
  const cwd = repo();
  const first = await send(cwd, { step: "note", prompt: "add a menu" });
  expect(await send(cwd, { step: "answer", message: first.message, failed: "error" })).toEqual({});
  const again = await send(cwd, { step: "note", prompt: "add a footer" });
  expect(again.message).toBe(first.message);
  const second = await send(cwd, { step: "answer", message: again.message, text: "NONE" });
  expect(second.prompt).toContain("add a footer");
});

test("Given the setting off, a slash command or another vendor's model, Then nothing is asked", async () => {
  const cwd = repo();
  expect(await send(cwd, { step: "note", prompt: "/review it" })).toEqual({});
  expect(await send(cwd, { step: "note", prompt: "add a menu", model: "glm-5" })).toEqual({});
  configure({});
  expect(await send(cwd, { step: "note", prompt: "add a menu" })).toEqual({});
  const read = readRequests(cwd);
  expect(read.ok && read.value).toEqual([]);
});

test("Given a prompt, Then only what the person typed here or on their phone counts", () => {
  expect(typedHere({ origin: { kind: "composer" } })).toBe(true);
  expect(typedHere({ origin: { kind: "bridge" } })).toBe(true);
  for (const kind of ["sdk", "plugin", "scheduled-trigger", "peer", "task-notification"])
    expect(typedHere({ origin: { kind } }), kind).toBe(false);
  expect(typedHere({ origin: { kind: "composer" }, command: { name: "review" } })).toBe(false);
  expect(typedHere({})).toBe(false);
});

test("Given the environment, Then the mod reads the config.json that Workit reads", () => {
  const posix = [
    { HOME: "/home/a" },
    { HOME: "/home/a", XDG_CONFIG_HOME: "/x" },
    { HOME: "/home/a", XDG_CONFIG_HOME: "relative" },
    { HOME: "/home/a", WORKIT_CONFIG_DIR: "/w" },
    { HOME: "/home/a", WORKIT_CONFIG: "/v", WORKIT_CONFIG_DIR: "/w" },
  ];
  for (const env of posix)
    expect(path.resolve(configFile(env)!)).toBe(
      path.resolve(configDir(env, "linux"), "config.json"),
    );
  expect(configFile({ APPDATA: "C:\\R", USERPROFILE: "C:\\U" })).toBe("C:\\R/workit/config.json");
  expect(configFile({})).toBeNull();
  expect(takesRequests('{"requests":"silent"}')).toBe(true);
  expect(takesRequests('{"requests":"off"}')).toBe(false);
  expect(takesRequests("{")).toBe(false);
});

test("Given the transcript, Then the answer is the one the person had read", () => {
  const messages = [
    { role: "user", text: "hello" },
    { role: "assistant", text: "Blue or green?" },
    { role: "user", text: "blue" },
    { role: "assistant", text: "Making it blue." },
  ];
  expect(answerBefore(messages, "blue")).toBe("Blue or green?");
  expect(answerBefore(messages.slice(0, 2), "blue")).toBe("Blue or green?");
  expect(answerBefore([], "blue")).toBe("");
});

test("Given a model error, Then a used-up limit is told from another failure", () => {
  expect(failureOf({ reason: "api-error", status: 429 })).toBe("limit");
  expect(failureOf({ reason: "api-error", status: 500 })).toBe("error");
  expect(failureOf({ reason: "timeout" })).toBe("slow");
});
