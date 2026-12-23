// What waits for the person is kept: the stop hook of each host reads the
// answer's list, the question tool's hooks its questions and answers, and an
// item goes only by one of the four ways out (docs/specs/catch-up.md).
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
  recordAnswerAsks,
} from "@/packages/workit-core/src/hooks/index";
import { appendObserved } from "@/packages/workit-core/src/ledger";
import { waitingForPerson } from "@/packages/workit-core/src/needs-you";
import { fixture, tempRoot } from "./hook-fixtures";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

// The suite may itself run in an agent's shell (`sdk-ts`), which would silence the hook.
const entry = process.env.CLAUDE_CODE_ENTRYPOINT;
beforeEach(() => {
  process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
});
afterEach(() => {
  if (entry === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT;
  else process.env.CLAUDE_CODE_ENTRYPOINT = entry;
});

const repo = (store = true) => {
  const root = tempRoot("workit-needs-you-");
  roots.push(root);
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root, timeout: 30_000 });
  if (store) mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  return root;
};

const HOSTS = [
  { host: "claude_code", adapter: claudeCodeAdapter, file: "claude-code" },
  { host: "codex_cli", adapter: codexAdapter, file: "codex" },
] as const;
type Host = (typeof HOSTS)[number];
const [CLAUDE] = HOSTS;

const send = (host: Host, cwd: string, name: string, overrides: Record<string, unknown>) =>
  expect(dispatchHook(host.adapter, fixture(host.file, name, cwd, overrides), {}).error).toBeNull();
/** The captured Stop payload of `host`, with this answer. */
const answers = (host: Host, cwd: string, message: string, extra = {}) =>
  send(host, cwd, "stop", { last_assistant_message: message, ...extra });
const writes = (host: Host, cwd: string, prompt = "go on") =>
  send(host, cwd, "user-prompt-submit", { prompt });

const open = (cwd: string) => {
  const read = waitingForPerson(cwd, null);
  if (!read.ok) throw new Error(read.error);
  return read.value;
};
const texts = (cwd: string) => open(cwd).map((ask) => ask.text);
const ledger = (cwd: string) => {
  const file = path.join(cwd, ".git", "workit", "ledger", "ledger.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
};

const list = (...items: string[]) =>
  `Done.\n\n**Needs you**\n${items.map((item, at) => `${at + 1}. ${item}`).join("\n")}`;
const COLOR = "Blue or green button? (I recommend: blue)";
const PASSWORD = "Change the lab password";

for (const host of HOSTS) {
  test(`${host.host}: Given an answer that ends with a list, When the stop hook runs, Then its items wait with their recommendation; an answer without a list changes nothing, whatever it says`, () => {
    const cwd = repo();
    answers(host, cwd, list(COLOR, PASSWORD));
    const kept = open(cwd);
    expect(kept).toMatchObject([
      { text: "Blue or green button?", recommend: "blue", via: "list", host: host.host },
      { text: PASSWORD, via: "list" },
    ]);
    for (const message of [
      "Nothing needs you.",
      "**Needs you**: nothing",
      "All is answered and done.",
    ]) {
      writes(host, cwd);
      answers(host, cwd, message);
      expect(texts(cwd), message).toEqual(["Blue or green button?", PASSWORD]);
    }
  });

  test(`${host.host}: Given a newer list that leaves an item out, When the person wrote nothing in between, Then the item stays; once they wrote, it goes`, () => {
    const cwd = repo();
    writes(host, cwd);
    answers(host, cwd, list(COLOR, PASSWORD));
    answers(host, cwd, list(PASSWORD));
    expect(texts(cwd)).toEqual(["Blue or green button?", PASSWORD]);
    // Within the minute of the first message: the row is written all the same.
    writes(host, cwd, "blue");
    answers(host, cwd, list(PASSWORD));
    expect(texts(cwd)).toEqual([PASSWORD]);
  });
}

test("Given the person wrote and the next list repeats an item, When a later list leaves it out, Then it stays until they write again", () => {
  const cwd = repo();
  answers(CLAUDE, cwd, list(COLOR, PASSWORD));
  writes(CLAUDE, cwd, "why is the page slow?");
  answers(CLAUDE, cwd, list(COLOR, PASSWORD));
  answers(CLAUDE, cwd, list(PASSWORD));
  expect(texts(cwd)).toEqual(["Blue or green button?", PASSWORD]);
});

test("Given an item in other words, When a list repeats it, Then it is the same item with the new words; another number is another item", () => {
  const cwd = repo();
  answers(CLAUDE, cwd, list("Merge the installer fix #12? (I recommend: yes)"));
  const [{ item }] = open(cwd);
  answers(CLAUDE, cwd, list("Merge the fix of the installer #12 today?"));
  expect(open(cwd)).toMatchObject([
    { item, text: "Merge the fix of the installer #12 today?", recommend: "yes" },
  ]);
  answers(CLAUDE, cwd, list("Merge the fix of the installer #13 today?"));
  expect(open(cwd)).toHaveLength(2);
  const before = ledger(cwd);
  answers(CLAUDE, cwd, list("Merge the fix of the installer #13 today?"));
  expect(ledger(cwd)).toBe(before);
});

test("Given a question in the text or under another heading, When the stop hook runs, Then it is added, the first unsure, and takes no listed item out", () => {
  const cwd = repo();
  answers(CLAUDE, cwd, list(PASSWORD));
  writes(CLAUDE, cwd);
  answers(CLAUDE, cwd, "The draft is ready.\n\nShould I post it?");
  answers(CLAUDE, cwd, "**Decisions for you**\n- Tabs or one page?");
  expect(open(cwd).map((ask) => [ask.text, ask.via])).toEqual([
    [PASSWORD, "list"],
    ["Should I post it?", "text"],
    ["Tabs or one page?", "list"],
  ]);
});

const QUESTIONS = {
  questions: [
    {
      header: "Layout",
      question: "Tabs or one page?",
      options: [
        { label: "Tabs (Recommended)", description: "fits" },
        { label: "One page", description: "long" },
      ],
    },
    { header: "Name", question: "Which name?", options: [{ label: "Ada" }, { label: "Bob" }] },
  ],
};
const asks = (cwd: string, event: string, extra = {}) =>
  send(CLAUDE, cwd, "pre-tool-use-bash", {
    hook_event_name: event,
    tool_name: "AskUserQuestion",
    tool_input: QUESTIONS,
    ...extra,
  });

test("Given the question tool, When it asks, Then its questions wait; When it returns, Then the answered one is settled with its answer and an unanswered one stays", () => {
  const cwd = repo();
  asks(cwd, "PreToolUse");
  expect(open(cwd)).toMatchObject([
    { text: "Tabs or one page?", recommend: "Tabs", via: "tool" },
    { text: "Which name?", via: "tool" },
  ]);
  asks(cwd, "PostToolUse", { tool_response: { answers: { "Which name?": "Ada" } } });
  expect(texts(cwd)).toEqual(["Tabs or one page?"]);
  expect(ledger(cwd)).toContain('"answer":"Ada"');
});

test("Given an ask to merge or release, When the ledger says it is done, Then it is settled; an ask for more than that stays", () => {
  const cwd = repo();
  const actor = { host: "cli", session: null, agentId: null };
  answers(
    CLAUDE,
    cwd,
    list(
      "Merge #12 and #13?",
      "Release 2.4.0?",
      "Once #12 is merged, which color?",
      "Is the text of #12 fine?",
      "Release 2.4.1?",
    ),
  );
  appendObserved(cwd, { type: "pr.merged", actor, pr: 12 });
  expect(open(cwd)).toHaveLength(5);
  appendObserved(cwd, { type: "pr.status", actor, pr: 13, state: "merged" });
  appendObserved(cwd, { type: "released", actor, version: "2.4.0", tag: "v2.4.0" });
  expect(texts(cwd)).toEqual([
    "Once #12 is merged, which color?",
    "Is the text of #12 fine?",
    "Release 2.4.1?",
  ]);
});

test("Given a secret in a list, a question or an answer, When it is kept, Then the ledger never holds it", () => {
  const cwd = repo();
  const token = `ghp_${"a1B2".repeat(9)}`;
  answers(CLAUDE, cwd, list(`Rotate ${"the old deploy key ".repeat(15)}${token}`));
  const question = `Keep ${token} in the file?`;
  const input = { tool_input: { questions: [{ question, options: [] }] } };
  asks(cwd, "PreToolUse", input);
  asks(cwd, "PostToolUse", {
    ...input,
    tool_response: { answers: { [question]: `no, ${token}` } },
  });
  expect(texts(cwd)).toHaveLength(1);
  expect(ledger(cwd)).toContain("[REDACTED]");
  expect(ledger(cwd)).not.toContain("a1B2a1B2");
});

test("Given a subagent, a program's session or a repository without a Workit store, When an answer has a list, Then nothing is written", () => {
  const cwd = repo();
  answers(CLAUDE, cwd, list(COLOR), { agent_id: "agent-1", agent_type: "verifier" });
  process.env.CLAUDE_CODE_ENTRYPOINT = "sdk-cli";
  answers(CLAUDE, cwd, list(COLOR));
  process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
  expect(ledger(cwd)).toBe("");
  const other = repo(false);
  answers(CLAUDE, other, list(COLOR));
  expect(existsSync(path.join(other, ".git", "workit"))).toBe(false);
});

test("Given two sessions, When one leaves an item out, Then the other's stays", () => {
  const cwd = repo();
  answers(CLAUDE, cwd, list(COLOR));
  answers(CLAUDE, cwd, list(PASSWORD), { session_id: "other" });
  writes(CLAUDE, cwd);
  answers(CLAUDE, cwd, list("Approve the text"));
  expect(texts(cwd)).toEqual([PASSWORD, "Approve the text"]);
  // Reading never fails the hook.
  expect(() => recordAnswerAsks({ session: {} } as never, list(COLOR))).not.toThrow();
});
