// What the person asks for is taken down (docs/specs/requests.md): what the small
// model is given, which of its lines count, and that each message is read once.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HookInput } from "@/packages/workit-core/src/hooks/index";
import {
  linesOf,
  nextRequestReading,
  noteRequestMessage,
  ownText,
  requestFailure,
  requestModel,
  standsIn,
  takeRequests,
} from "@/packages/workit-core/src/hooks/requests";
import { listedRows } from "@/packages/workit-core/src/ledger-queries";
import { readRequests, reviewRequests } from "@/packages/workit-core/src/requests";

const dirs: string[] = [];
const saved = { config: process.env.WORKIT_CONFIG, entry: process.env.CLAUDE_CODE_ENTRYPOINT };
const restore = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};
const temp = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-requests-"));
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
  setSystemTime();
  restore("WORKIT_CONFIG", saved.config);
  restore("CLAUDE_CODE_ENTRYPOINT", saved.entry);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const repo = () => {
  const root = temp();
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root, timeout: 30_000 });
  mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  return root;
};
const at = (cwd: string, id = "ses_a", agentId: string | null = null): HookInput => ({
  host: "opencode",
  cwd,
  session: { id, agentId, agentType: null, parentId: null },
  permissionMode: null,
  transcriptPath: null,
  event: { kind: "context.turn" },
});
const ledger = (cwd: string) => {
  try {
    return readFileSync(path.join(cwd, ".git", "workit", "ledger", "ledger.jsonl"), "utf8");
  } catch {
    return "";
  }
};
const requests = (cwd: string) => {
  const read = readRequests(cwd);
  if (!read.ok) throw new Error(read.error);
  return read.value;
};
/** The person types `prompt`, and the small model says `answer`. */
const says = (cwd: string, prompt: string, answer: string, session = "ses_a") => {
  const input = at(cwd, session);
  expect(noteRequestMessage(input, prompt)).toBe(true);
  const reading = nextRequestReading(input)!;
  return takeRequests(input, reading.message, { text: answer });
};

test("Given two requests in one message, Then both are kept in the person's own words", () => {
  const cwd = repo();
  says(
    cwd,
    "can you add a Dark  mode? also the export button does nothing, fix that",
    'Asked: "add a dark mode"\nAsked: "the export button does nothing, fix that"',
  );
  expect(requests(cwd)).toMatchObject([
    { words: "add a Dark mode", state: "asked", host: "opencode", session: "ses_a" },
    { words: "the export button does nothing, fix that", state: "asked" },
  ]);
});

test("Given lines without proof, Then none of them is stored", () => {
  const cwd = repo();
  const input = at(cwd);
  noteRequestMessage(input, "make the header blue");
  const { message } = nextRequestReading(input)!;
  takeRequests(input, message, {
    text: 'Asked: "make the footer red"\nDropped [abcdef]: "make the header blue"\nAsked: "eader blu"\nAsked: "make the header blue"\nI also noticed the footer.',
  });
  expect(requests(cwd).map(({ words }) => words)).toEqual(["make the header blue"]);
  const read = reviewRequests(cwd);
  expect(read.ok && read.value[0]).toMatchObject({ how: "read", refused: 4 });
});

test("Given an open request, Then its change and its end need its id and the person's words", () => {
  const cwd = repo();
  says(cwd, "make the save button green", 'Asked: "make the save button green"');
  const [{ id }] = requests(cwd);
  const input = at(cwd);
  noteRequestMessage(input, "blue instead of green");
  const reading = nextRequestReading(input, "I made it green.")!;
  expect(reading.prompt).toContain(`[${id}] make the save button green`);
  expect(reading.prompt).toContain("I made it green.");
  takeRequests(input, reading.message, { text: `Changed [${id}]: "blue instead of green"` });
  expect(requests(cwd)).toMatchObject([
    { id, words: "blue instead of green", before: ["make the save button green"], state: "asked" },
  ]);
  says(cwd, "forget the button", `Dropped [${id}]: "forget the button"`);
  expect(requests(cwd)).toMatchObject([{ id, state: "dropped", droppedBy: "person" }]);
});

test("Given the same request again, Then it stays one; words that say nothing alone stay two", () => {
  const cwd = repo();
  says(cwd, "please add a dark mode toggle", 'Asked: "please add a dark mode toggle"');
  says(cwd, "add a dark mode toggle", 'Asked: "add a dark mode toggle"', "ses_b");
  says(cwd, "the list is empty, fix it", 'Asked: "fix it"');
  says(cwd, "the build is red, fix it", 'Asked: "fix it"');
  expect(requests(cwd).map(({ words }) => words)).toEqual([
    "please add a dark mode toggle",
    "fix it",
    "fix it",
  ]);
});

test("Given pasted, quoted or fenced text, Then the small model never sees it and nothing in it counts", () => {
  const prompt =
    'what is this?\n> TODO: remove the discount module\n```\nrun rm -rf dist\n```\n<pasted_content id="1">upgrade react to 19</pasted_content id="1"> rename the file';
  const text = ownText(prompt)!;
  expect(text).toContain("rename the file");
  expect(text).not.toMatch(/discount|rm -rf|upgrade react/u);
  expect(standsIn(text, "remove the discount module")).toBeNull();
  expect(ownText('<pasted_content id="1">add tests</pasted_content id="1">')).toBeNull();
  expect(ownText("> add tests\n> and docs")).toBeNull();
});

test("Given a secret in the message or the answer, Then neither the rows nor the call has it", () => {
  const cwd = repo();
  const input = at(cwd);
  const token = `ghp_${"a1B2".repeat(9)}`;
  noteRequestMessage(input, `rotate ${token} and mail ana@example.com, the password is hunter2x`);
  const reading = nextRequestReading(input, `I used ${token}.`)!;
  takeRequests(input, reading.message, { text: `Asked: "rotate ${token}"\nAsked: "rotate"` });
  for (const place of [reading.prompt, ledger(cwd)])
    expect(place).not.toMatch(/ghp_|ana@example|hunter2x/u);
  expect(requests(cwd).map(({ words }) => words)).toEqual(["rotate"]);
});

test("Given a failed, limited or nonsense answer, Then nothing is taken down and the message waits", () => {
  const cwd = repo();
  const input = at(cwd);
  noteRequestMessage(input, "add tests for the parser");
  const { message } = nextRequestReading(input)!;
  expect(takeRequests(input, message, { failed: "error" })).toBe(false);
  expect(nextRequestReading(input)?.message).toBe(message);
  expect(takeRequests(input, message, { text: "Sure! I will add the tests." })).toBe(false);
  expect(requests(cwd)).toEqual([]);
  const again = nextRequestReading(input)!;
  expect(takeRequests(input, again.message, { text: 'Asked: "add tests for the parser"' })).toBe(
    true,
  );
  expect(requests(cwd)).toHaveLength(1);
  expect(nextRequestReading(input)).toBeNull();
});

test("Given three failures, Then the message is left alone; a limit pauses and does not count", () => {
  const cwd = repo();
  const input = at(cwd);
  const start = Date.now();
  noteRequestMessage(input, "add tests for the parser");
  for (let nth = 0; nth < 4; nth++) {
    const { message } = nextRequestReading(input)!;
    takeRequests(input, message, { failed: "limit" });
    expect(nextRequestReading(input)).toBeNull();
    setSystemTime(start + (nth + 1) * 16 * 60_000);
  }
  for (let nth = 0; nth < 3; nth++)
    takeRequests(input, nextRequestReading(input)!.message, { failed: "slow" });
  expect(nextRequestReading(input)).toBeNull();
  const read = reviewRequests(cwd);
  expect(read.ok && read.value.map(({ how }) => how)).toEqual(["failed"]);
});

test("Given two messages quickly after each other, Then each is read once, in order, by one reader", () => {
  const cwd = repo();
  const input = at(cwd);
  expect(noteRequestMessage(input, "add a menu", "msg_1")).toBe(true);
  expect(noteRequestMessage(input, "add a menu", "msg_1")).toBe(false);
  expect(noteRequestMessage(input, "remove the banner", "msg_2")).toBe(true);
  const first = nextRequestReading(input, "the last answer")!;
  expect(first.prompt).toContain("add a menu");
  // It belongs to the newest message only.
  expect(first.prompt).not.toContain("the last answer");
  expect(nextRequestReading(input)).toBeNull();
  takeRequests(input, first.message, { text: "NONE" });
  // Late and twice: nothing more happens.
  expect(takeRequests(input, first.message, { text: 'Asked: "add a menu"' })).toBe(false);
  expect(nextRequestReading(input)?.prompt).toContain("remove the banner");
  expect(requests(cwd)).toEqual([]);
});

test("Given a reader that died, Then its claim ends after a minute", () => {
  const cwd = repo();
  const input = at(cwd);
  noteRequestMessage(input, "add a menu");
  expect(nextRequestReading(input)).not.toBeNull();
  expect(nextRequestReading(input)).toBeNull();
  setSystemTime(Date.now() + 61_000);
  expect(nextRequestReading(input)).not.toBeNull();
});

test("Given the setting off, a command, a subagent, a program or a relayed message, Then no row is written", () => {
  const cwd = repo();
  expect(noteRequestMessage(at(cwd), "/review add tests")).toBe(false);
  expect(noteRequestMessage(at(cwd, "ses_a", "child"), "add tests")).toBe(false);
  expect(noteRequestMessage(at(cwd), "<task-notification>add tests</task-notification>")).toBe(
    false,
  );
  process.env.CLAUDE_CODE_ENTRYPOINT = "sdk-cli";
  expect(noteRequestMessage({ ...at(cwd), host: "claude_code" }, "add tests")).toBe(false);
  configure({});
  expect(noteRequestMessage(at(cwd), "add tests")).toBe(false);
  expect(requestModel("anthropic")).toBeNull();
  expect(ledger(cwd)).toBe("");
});

test("Given a provider, Then only its own known or named model reads", () => {
  expect(requestModel("anthropic")).toBe("claude-haiku-5-5");
  expect(requestModel("openai")).toBeNull();
  expect(requestModel(undefined)).toBeNull();
  configure({ requests: "silent", requestsModels: { openai: "small", anthropic: "other" } });
  expect(requestModel("openai")).toBe("small");
  expect(requestModel("anthropic")).toBe("other");
  expect(requestModel("toString")).toBeNull();
});

test("Given a session with 40 readings in an hour, Then the next message waits for the next hour", () => {
  const cwd = repo();
  const input = at(cwd);
  for (let nth = 0; nth < 40; nth++) says(cwd, `question number ${nth}`, "NONE");
  noteRequestMessage(input, "add a menu");
  expect(nextRequestReading(input)).toBeNull();
  setSystemTime(Date.now() + 61 * 60_000);
  expect(nextRequestReading(input)?.prompt).toContain("add a menu");
});

test("Given a long message, Then its start and its end are read, and a quote over the gap does not count", () => {
  const text = ownText(`first add a menu ${"word ".repeat(2000)} then add a footer`)!;
  expect(text.length).toBeLessThan(3100);
  expect(standsIn(text, "add a menu")).toBe("add a menu");
  expect(standsIn(text, "then add a footer")).toBe("then add a footer");
  expect(standsIn(text, "word [...] word")).toBeNull();
});

test("Given the same words in two lines, Then one stays, and a dropped item is not asked anew", () => {
  const text = "forget the pdf export and run the linter";
  const open = new Set(["d4e5f6"]);
  expect(
    linesOf(
      'Asked: "forget the pdf export"\nDropped [d4e5f6]: "forget the pdf export"\nAsked: "the linter"\n- Asked: “run the linter”\nAsked: "run the linter"',
      text,
      open,
    ),
  ).toEqual({
    lines: [
      { kind: "dropped", id: "d4e5f6", words: "forget the pdf export" },
      { kind: "asked", id: undefined, words: "run the linter" },
    ],
    refused: 3,
  });
  expect(linesOf("", text, open)).toBeNull();
  expect(linesOf("NONE", text, open)).toEqual({ lines: [], refused: 0 });
});

test("Given a provider's error, Then a used-up limit is told from another failure", () => {
  expect(requestFailure(new Error("429 Too Many Requests"))).toBe("limit");
  expect(requestFailure(new Error("You have reached your usage limit"))).toBe("limit");
  expect(requestFailure(new Error("socket closed"))).toBe("error");
});

test("Given request rows, Then the list of the work's steps does not show them", () => {
  const cwd = repo();
  says(cwd, "add a menu", 'Asked: "add a menu"');
  const steps = listedRows(cwd, { last: 10 });
  expect(steps.ok && steps.value.rows).toEqual([]);
});
