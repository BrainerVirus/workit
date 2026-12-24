// What waits for the person is said once and kept by Workit
// (docs/specs/say-once.md): the mark a session gets when it starts, what its
// answers then change, how an item closes, and what the agent is told.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
  forgetNote,
  hookOutput,
  markSaidOnce,
  openAsksNote,
  recordAnswerAsks,
  recordPersonSeen,
  type HookInput,
} from "@/packages/workit-core/src/hooks/index";
import { readCatchUp } from "@/packages/workit-core/src/catch-up";
import { recapLines } from "@/packages/workit-core/src/catch-up-agent";
import { personLines } from "@/packages/workit-core/src/catch-up-person";
import { wordsFor } from "@/packages/workit-core/src/catch-up-words";
import { takeSettled } from "@/packages/workit-core/src/hooks/needs-reader";
import { ONCE_TURNS, readAsks, shortId } from "@/packages/workit-core/src/needs-you";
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

const repo = () => {
  const root = tempRoot("workit-said-once-");
  roots.push(root);
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root, timeout: 30_000 });
  mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  return root;
};
const inputOf = (cwd: string): HookInput => ({
  host: "opencode",
  cwd,
  session: { id: "s1", agentId: null, agentType: null, parentId: null },
  permissionMode: null,
  transcriptPath: null,
  event: { kind: "context.turn" },
});

const asks = (cwd: string) => {
  const read = readAsks(cwd, null);
  if (!read.ok) throw new Error(read.error);
  return read.value;
};
const list = (...items: string[]) =>
  `Done.\n\n**Needs you**\n${items.map((item, at) => `${at + 1}. ${item}`).join("\n")}`;
const [BLUE, PASSWORD, TABS] = ["Blue or green button?", "Change the lab password", "Tabs?"];

/** A session under the new rule, unless `old`. */
const session = (old = false) => {
  const input = inputOf(repo());
  if (!old) markSaidOnce(input);
  const open = () => asks(input.cwd).open.map(({ text }) => text);
  return {
    input,
    open,
    hidden: () => asks(input.cwd).expired.map(({ text }) => text),
    answer: (text: string) => recordAnswerAsks(input, text),
    /** The person writes, a minute after their last message; what the agent is told. */
    writes: (text = "go on") => {
      const hooks = path.join(input.cwd, ".git", "workit", "hooks");
      for (const name of readdirSync(hooks))
        if (name.endsWith(".seen")) rmSync(path.join(hooks, name));
      recordPersonSeen(input, text);
      return openAsksNote(input, text) ?? "";
    },
    id: (text: string) => {
      const { open: waits, expired } = asks(input.cwd);
      return shortId([...waits, ...expired].find((ask) => ask.text === text)!);
    },
  };
};

test("Given an open item, When later answers say nothing of it, list only a new one, or say that nothing waits, Then it stays open; under the older rule such a list hides it", () => {
  for (const old of [false, true]) {
    const { open, answer, writes } = session(old);
    answer(list(BLUE));
    writes();
    answer("The tests pass.");
    writes();
    answer(list(PASSWORD));
    expect(open()).toEqual(old ? [PASSWORD] : [BLUE, PASSWORD]);
    writes();
    writes();
    answer("Nothing needs you right now.");
    expect(open()).toEqual(old ? [] : [BLUE, PASSWORD]);
  }
});

test("Given an item that later answers do not repeat, When the person, a handoff or a new session looks, Then each still has it", () => {
  const { input, answer, writes } = session();
  answer(list(BLUE));
  for (let turn = 1; turn < ONCE_TURNS; turn++) {
    writes();
    answer("The tests pass.");
  }
  for (const own of ["s1", null]) {
    const state = readCatchUp(input.cwd, { session: own, env: {}, running: () => [] });
    if (!state.ok) throw new Error(state.error);
    expect(
      personLines(state.value, wordsFor("en"))
        .map(({ text }) => text)
        .join("\n"),
    ).toContain(BLUE);
    expect(recapLines(state.value, "brief").join("\n")).toContain(BLUE);
    expect(recapLines(state.value).join("\n")).toContain(BLUE);
  }
});

test("Given an open item, When a list has only a new one in nearly its words, Then that takes its place under the same id; another question is an item of its own", () => {
  const { input, open, answer, writes } = session();
  answer(list("Should I merge the panel change now?", BLUE));
  writes();
  answer(
    list("OK to merge the panel change as soon as it is ready?", "Merge the search change now?"),
  );
  expect(open().toSorted()).toEqual([
    BLUE,
    "Merge the search change now?",
    "OK to merge the panel change as soon as it is ready?",
  ]);
  const { before } = asks(input.cwd).open.find(({ text }) => text.startsWith("OK"))!;
  expect(before).toEqual(["Should I merge the panel change now?"]);
});

test("Given an open item, When an answer only says that it still waits for it, Then that is no second item; a question or another step is", () => {
  const { open, answer, writes } = session();
  // With nothing open it may be the only sign of a question.
  answer("The colors are drawn.\n\nI'll wait for your answer.");
  expect(open()).toHaveLength(1);
  const next = session();
  next.answer(list(BLUE));
  next.writes();
  next.answer("Name is set. The color is still open, so I'll wait for your answer on that.");
  expect(next.open()).toEqual([BLUE]);
  next.answer("Should I wait for your answer on the color?");
  next.answer("I need your approval to publish it.");
  expect(next.open()).toHaveLength(3);
  writes();
});

test("Given three items, When the answer to the person's message ends with Settled and an id, Then that one closes and the others stay", () => {
  const { open, hidden, answer, writes, id } = session();
  answer(list(BLUE, PASSWORD, TABS));
  // Before the person wrote, the agent cannot answer its own question.
  answer(`Settled: ${id(BLUE)}`);
  expect(open()).toEqual([BLUE, PASSWORD, TABS]);
  writes("blue");
  answer(`Done, it is blue.\n\nSettled: ${id(BLUE)}`);
  expect(open()).toEqual([PASSWORD, TABS]);
  expect(hidden()).toEqual([]);
  // With a new item in the same answer, which it is no part of.
  writes("changed");
  answer(`${list("Merge #7?")}\nSettled: [${id(PASSWORD)}]`);
  expect(open()).toEqual([TABS, "Merge #7?"]);
  // Said open and settled at once: it waits.
  writes("hm");
  answer(`${list(`[${id(TABS)}] ${TABS}`)}\n\nSettled: ${id(TABS)}`);
  expect(open()).toEqual([TABS, "Merge #7?"]);
});

test("Given a line that names ids, When it is read, Then only what stands first after Settled counts, never in a code block or a quote", () => {
  for (const [line, ids] of [
    ["Settled: a1b2c3", ["a1b2c3"]],
    ["**Settled:** `a1b2c3`, [d4e5f6]", ["a1b2c3", "d4e5f6"]],
    ["settled: a1b2c3 (blue) and d4e5f6 (tabs)", ["a1b2c3", "d4e5f6"]],
    ["Settled: a1b2c3; still open: d4e5f6", ["a1b2c3"]],
    ["Settled: none", []],
    ["Not settled: a1b2c3", []],
    ["Settled: a1b2c3d", []],
    ["Settled: button color [a1b2c3]", ["a1b2c3"]],
    ["- **Settled:** open source license [a1b2c3] and the name [`d4e5f6`].", ["a1b2c3", "d4e5f6"]],
    ["Resuelto: licencia [a1b2c3]; el nombre [d4e5f6]", ["a1b2c3", "d4e5f6"]],
    ["Settled: license [a1b2c3]. Still open: name [d4e5f6]", ["a1b2c3"]],
    ["Settled: license [a1b2c3] (the name [d4e5f6] waits)", ["a1b2c3"]],
    ["Settled: license [a1b2c3], but not the name [d4e5f6]", ["a1b2c3"]],
    ["Settled: the license", []],
    ["```\nSettled: a1b2c3\n```", []],
    ["> Settled: a1b2c3", []],
  ] as const)
    expect(takeSettled(`Done.\n${line}`).ids, line).toEqual([...ids]);
  expect(takeSettled("Done.\nSettled: a1b2c3").text).toBe("Done.");
});

test("Given an item the agent was told of, When the person writes again, Then it is not told again; with a new one it gets that one's words and only the id of the first, and all after a compaction", () => {
  const { input, answer, writes, id } = session();
  answer(list(BLUE));
  const first = writes();
  expect(first).toContain(`[${id(BLUE)}] "${BLUE}"`);
  expect(first).toContain("Settled: <what> [<id>]");
  expect(writes()).toBe("");
  answer(list(PASSWORD));
  const second = writes();
  expect(second).toContain(`[${id(PASSWORD)}] "${PASSWORD}"`);
  expect(second).toContain(`Also open: [${id(BLUE)}]`);
  expect(second).not.toContain(BLUE);
  // What the agent closed itself is no news.
  answer(`Settled: ${id(BLUE)}`);
  expect(writes()).toBe("");
  forgetNote(input);
  expect(writes()).toContain(`"${PASSWORD}"`);
});

test("Given an item that nobody settles, When the person wrote past it several times, Then it is hidden and counted, the agent hears of it once, and a list opens it again", () => {
  const { open, hidden, answer, writes } = session();
  answer(list(BLUE));
  for (let turn = 1; turn < ONCE_TURNS; turn++) writes();
  expect(open()).toEqual([BLUE]);
  const last = writes();
  expect([open(), hidden()]).toEqual([[], [BLUE]]);
  expect(last).toContain("nobody settled them");
  expect(last).toContain(BLUE);
  expect(writes()).toBe("");
  answer(list(BLUE));
  expect([open(), hidden()]).toEqual([[BLUE], []]);
  // Repeated after a message, its messages count anew.
  for (let turn = 1; turn < ONCE_TURNS; turn++) writes();
  answer(list(BLUE));
  writes();
  expect(open()).toEqual([BLUE]);
});

for (const { name, adapter, file } of [
  { name: "claude_code", adapter: claudeCodeAdapter, file: "claude-code" },
  { name: "codex_cli", adapter: codexAdapter, file: "codex" },
] as const)
  test(`${name}: Given a session that began before this rule, When it is resumed or compacted, Then it keeps the older text and its lists still hide; one that starts now has the new ones to its end`, () => {
    const cwd = repo();
    const start = (id: string, source: string) =>
      hookOutput(
        dispatchHook(
          adapter,
          fixture(file, file === "codex" ? "session-start" : "session-start-compact", cwd, {
            session_id: id,
            source,
          }),
          {},
        ),
      );
    const say = (id: string, event: string, extra: Record<string, unknown>) =>
      dispatchHook(adapter, fixture(file, event, cwd, { session_id: id, ...extra }), {});
    const turn = (id: string) => {
      say(id, "stop", { last_assistant_message: list(`${BLUE} ${id}`) });
      say(id, "user-prompt-submit", { prompt: "blue" });
      say(id, "stop", { last_assistant_message: list(`${PASSWORD} ${id}`) });
      return asks(cwd).open.filter(({ session: own }) => own === id).length;
    };
    for (const source of ["resume", "compact"])
      expect(start("before", source), source).toContain("repeating all that is still open");
    expect(turn("before")).toBe(1);
    for (const source of ["startup", "resume", "compact"]) {
      const text = start("now", source);
      expect(text, source).toContain("Workit keeps it");
      expect(text, source).not.toContain("repeating all that is still open");
    }
    expect(turn("now")).toBe(2);
  });
