// A question that agy asks with its question tool waits for the person, and their answer closes it.
// The payloads came from the real app (test/fixtures/antigravity).
import { afterAll, afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { handleAntigravityHook } from "@/packages/workit-antigravity/hooks/workit-hook";
import { endAway, setAway } from "@/packages/workit-core/src/catch-up-away";
import { readAsks } from "@/packages/workit-core/src/needs-you";
import { antigravityFixture, tempRoot } from "./hook-fixtures";

const roots: string[] = [];
afterEach(() => void endAway(process.env));
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const repo = (): string => {
  const root = realpathSync(tempRoot("workit-agy-questions-"));
  roots.push(root);
  const made = spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root, timeout: 30_000 });
  if (made.status !== 0) throw new Error(String(made.stderr));
  mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  return root;
};

const send = (cwd: string, name: string, extra: Record<string, unknown> = {}) =>
  handleAntigravityHook({ ...antigravityFixture(`agy-1.6.7/${name}`, cwd), ...extra });
const asks = (cwd: string) => {
  const read = readAsks(cwd, null);
  if (!read.ok) throw new Error(read.error);
  return read.value;
};
const open = (cwd: string) => asks(cwd).open.map(({ text }) => text);
const answered = (cwd: string) =>
  readFileSync(path.join(cwd, ".git", "workit", "ledger", "ledger.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.includes('"answered"'))
    .map((line) => (JSON.parse(line) as { answer?: string }).answer ?? null);

test("G the app asks, W the person answers, T the question waited until then and is closed with the option they chose", () => {
  const cwd = repo();
  expect(send(cwd, "pre-tool-use-ask-question")).toEqual({});
  expect(open(cwd)).toEqual(["Which color?"]);
  expect(send(cwd, "post-tool-use-ask-question-answered")).toEqual({});
  expect(open(cwd)).toEqual([]);
  expect(answered(cwd)).toEqual(["Blue"]);
});

test("G the app asks, W the person passes the question over, T it stays open", () => {
  const cwd = repo();
  send(cwd, "pre-tool-use-ask-question");
  send(cwd, "post-tool-use-ask-question");
  expect(open(cwd)).toEqual(["Which color?"]);
});

test("G three questions in one call, W the person answers, T each gets its own answer, and their own words are not kept", () => {
  const cwd = repo();
  send(cwd, "pre-tool-use-ask-question-three");
  expect(asks(cwd).open.map(({ text, recommend }) => [text, recommend])).toEqual([
    ["Which color?", "Red"],
    ["Which fruits?", undefined],
    ["Which name?", undefined],
  ]);
  send(cwd, "post-tool-use-ask-question-three");
  expect(open(cwd)).toEqual([]);
  expect(answered(cwd)).toEqual(["Blue", "Apple, Pear, green", null]);
});

test("G three questions, W the person passes the second over and writes more lines for the third, T only the second stays open", () => {
  const cwd = repo();
  send(cwd, "pre-tool-use-ask-question-three");
  send(cwd, "post-tool-use-ask-question-three", {
    result: "A1: Blue\nA2: User Skipped\nA3: Zoe\nA4: is no answer",
  });
  expect(open(cwd)).toEqual(["Which fruits?"]);
});

test("G the person is away, W the app is about to ask, T the question is parked and the agent goes on", () => {
  const cwd = repo();
  setAway(process.env, null);
  const out = send(cwd, "pre-tool-use-ask-question-three");
  expect(out.decision).toBe("deny");
  expect(out.reason).toContain("the user is away");
  expect(out.reason).toContain("Parked for them as");
  expect(open(cwd)).toHaveLength(3);
});
