// `workit catch-up`: the session's view inside a host and the repository's in a
// terminal, both outputs, their flags, and `--done <id>`.
import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { terminalDeps } from "@/packages/workit-cli/src/verbs/grant";
import { main } from "@/packages/workit-cli/src/main";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
} from "@/packages/workit-core/src/hooks/index";
import { appendHookObserved } from "@/packages/workit-core/src/ledger";
import { fixture } from "../workit-core/hooks/hook-fixtures";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ask = (root: string, session: string, item: string, row: Record<string, unknown>) =>
  appendHookObserved(root, {
    type: "needs.asked",
    actor: { host: "claude_code", session, agentId: null },
    item,
    via: "list",
    ...row,
  });

/** Session s-a asks two things, s-b one. */
const repo = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-catch-up-"));
  dirs.push(root);
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root, timeout: 30_000 });
  ask(root, "s-a", "a1b2c3d4e5f6", { text: "Blue or green?", recommend: "blue" });
  ask(root, "s-b", "b1b2c3d4e5f6", { text: "Post it?" });
  ask(root, "s-a", "a2b2c3d4e5f6", { text: "Change the lab password" });
  return root;
};

const { PATH } = process.env;
type Terminal = { isTTY: boolean; columns: number };
const run = async (
  cwd: string,
  session: string | null,
  args: string[],
  terminal?: Terminal,
  verb = "catch-up",
) => {
  let out = "";
  let err = "";
  const code = await main([verb, ...args], {
    cwd,
    env: {
      PATH,
      HOME: path.join(cwd, "home"),
      WORKIT_STATE_DIR: path.join(cwd, "state"),
      ...(session ? { WORKIT_SESSION_ID: session } : {}),
    },
    stdout: (text) => void (out += text),
    stderr: (text) => void (err += text),
    ...(terminal ? { terminals: { stdout: terminal } } : {}),
  });
  return { code, out, err };
};

test("Given a lead's orders to a fanout at work, Then --agent tells no rule of the user, and --noted lists the orders as what they are", async () => {
  const root = repo();
  const actor = { host: "claude_code", session: "s-a", agentId: null };
  const at = { fanout: "sail", branch: "feat/sail", slice: "sail", path: root };
  appendHookObserved(root, { type: "fanout.worktree.created", ...at, actor });
  appendHookObserved(root, { type: "standing", fanout: "sail", what: "No push.", actor });
  expect((await run(root, "s-a", ["--agent"])).out).not.toMatch(/^rules|No push/mu);
  expect((await run(root, "s-a", ["--noted"])).out).toEndWith(
    'Orders to helpers at work, not rules of the user: workit ledger standing list\n  "No push."\n',
  );
});

test("Given a rule that a compaction saved, When --done takes its id, Then the recap has it no longer; another session cannot take it", async () => {
  const root = repo();
  appendHookObserved(root, {
    type: "record.kept",
    actor: { host: "claude_code", session: "s-a", agentId: null },
    item: "c1b2c3d4e5f6",
    kind: "rule",
    what: "never work on a Friday.",
  });
  expect((await run(root, "s-a", ["--agent"])).out).toContain(
    'c1b2c3 rule: "never work on a Friday."',
  );
  expect((await run(root, "s-a", ["--noted"])).out).toContain('c1b2c3  rule: "never work');
  expect((await run(root, "s-b", ["--noted"])).out).toBe("Noted at a compaction: nothing\n");
  expect((await run(root, "s-b", ["--done", "c1b2c3"])).code).not.toBe(0);
  expect((await run(root, "s-a", ["--done", "c1b2c3"])).out).toBe(
    "dropped: rule: never work on a Friday.\n",
  );
  expect((await run(root, "s-a", ["--agent"])).out).not.toContain("Friday");
});

test("Given asks of two sessions, When catch-up runs, Then a terminal shows them all and a session its own", async () => {
  const root = repo();
  expect((await run(root, null, [])).out).toBe(
    "Needs you\n  1. Blue or green?   I recommend: blue\n  2. Post it?\n  3. Change the lab password\nDone       nothing\nRunning    nothing\n",
  );
  const own =
    "Needs you\n  1. Blue or green?   I recommend: blue\n  2. Change the lab password\nDone       nothing\nRunning    nothing\n";
  expect((await run(root, "s-a", [])).out).toBe(own);
  expect((await run(root, null, ["--session", "s-a"])).out).toBe(own);
  expect((await run(root, "s-a", ["--repo"])).out).toContain("Post it?");
  expect((await run(root, "s-c", [])).out).toStartWith("Needs you  nothing\n");
});

test("Given --agent, --json and the person's text, Then all three name the same questions, the first two by id", async () => {
  const root = repo();
  const agent = (await run(root, "s-a", ["--agent"])).out;
  expect(agent).toContain("recap of session s-a, on main");
  expect(agent).toContain(
    '  a1b2c3 "Blue or green?" (you recommended: "blue")\n  a2b2c3 "Change the lab password"\n',
  );
  expect(agent).toContain("workit catch-up --done <id>");
  const { data } = JSON.parse((await run(root, "s-a", ["--json"])).out);
  expect(data.needsYou.map(({ id }: { id: string }) => id)).toEqual(["a1b2c3", "a2b2c3"]);
  expect(data).toMatchObject({ view: "session", running: [], trouble: [], next: null });
});

test("Given a terminal, a pipe and NO_COLOR, Then only the terminal gets color, on the labels, and no line is wider than it", async () => {
  const root = repo();
  const screen = (await run(root, null, [], { isTTY: true, columns: 60 })).out;
  if (!process.env.CI) expect(screen).toContain("\u001B[1mNeeds you\u001B[0m\n");
  const bare = screen.replaceAll("\u001B[1m", "").replaceAll("\u001B[0m", "");
  for (const line of bare.split("\n")) expect(line.length).toBeLessThanOrEqual(60);
  expect((await run(root, null, [], { isTTY: false, columns: 60 })).out).not.toContain("\u001B");
});

test("Given a configured locale, Then the labels follow it and the questions stay as written", async () => {
  const root = repo();
  const config = path.join(root, "config");
  mkdirSync(config);
  writeFileSync(path.join(config, "config.json"), JSON.stringify({ locale: "es-CL" }));
  const before = process.env.WORKIT_CONFIG_DIR;
  process.env.WORKIT_CONFIG_DIR = config;
  try {
    expect((await run(root, "s-a", [])).out).toStartWith(
      "Te espera\n  1. Blue or green?   Recomiendo: blue\n",
    );
  } finally {
    if (before === undefined) delete process.env.WORKIT_CONFIG_DIR;
    else process.env.WORKIT_CONFIG_DIR = before;
  }
});

test("Given flags that do not go together or a time that is none, Then it says so and shows the usage", async () => {
  const root = repo();
  for (const args of [
    ["--repo", "--session", "s-a"],
    ["--since", "soon"],
    ["--since", "2999-01-01"],
  ]) {
    const refused = await run(root, null, args);
    expect(refused.code, args.join(" ")).toBe(2);
    expect(refused.err, args.join(" ")).toContain("workit catch-up [--session <id> | --repo]");
  }
  for (const since of ["8h", "2026-01-31"])
    expect((await run(root, null, ["--since", since])).code, since).toBe(0);
});

test("Given open questions, When `workit handoff` runs, Then its brief has them after the next step, and still its own evidence", async () => {
  const root = repo();
  let out = "";
  const code = await main(["handoff", "--next", "paint it"], {
    cwd: root,
    env: { PATH, HOME: path.join(root, "home"), WORKIT_STATE_DIR: path.join(root, "state") },
    stdout: (text) => void (out += text),
    stderr: () => {},
  });
  expect(code).toBe(0);
  const at = ["next:   paint it", '  a1b2c3 "Blue or green?"', "dirty:", "verdict:"].map((text) =>
    out.indexOf(text),
  );
  expect(at.every((each) => each >= 0)).toBe(true);
  expect(at).toEqual(at.toSorted((a, b) => a - b));
});

test("Given an id, When --done names it, Then that one is closed, from a terminal too; a position or an unknown id closes nothing and names the ids", async () => {
  const root = repo();
  expect(await run(root, "s-a", ["--done", "a2b2c3"])).toMatchObject({
    code: 0,
    out: "closed: Change the lab password\n",
  });
  expect((await run(root, null, ["--done", "b1b2c3"])).out).toBe("closed: Post it?\n");
  for (const id of ["1", "0", "x", "a", "b1b2c3"]) {
    const refused = await run(root, null, ["--done", id]);
    expect(refused.code, id).not.toBe(0);
    expect(refused.err, id).toContain("a1b2c3 (Blue or green?)");
  }
  const { data } = JSON.parse((await run(root, null, ["--json"])).out);
  expect(data.needsYou).toMatchObject([{ id: "a1b2c3", session: "s-a", text: "Blue or green?" }]);
});

const RELEASE = "Approve the release text?";
const PASSWORD = "Change the lab password";
const list = (...items: string[]) =>
  `Done.\n\n**Needs you**\n${items.map((item, at) => `${at + 1}. ${item}`).join("\n")}`;

for (const [host, adapter] of [
  ["claude-code", claudeCodeAdapter],
  ["codex", codexAdapter],
] as const) {
  /** A captured payload through the registered hook; what the agent gets with it. */
  const hook = (cwd: string, name: string, own: Record<string, unknown>): string => {
    const before = process.env.CLAUDE_CODE_ENTRYPOINT;
    process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
    try {
      const { error, json } = dispatchHook(adapter, fixture(host, name, cwd, own), {});
      expect(error).toBeNull();
      const { additionalContext } = (json.hookSpecificOutput ?? {}) as Record<string, string>;
      return additionalContext ?? "";
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT;
      else process.env.CLAUDE_CODE_ENTRYPOINT = before;
    }
  };
  const answers = (cwd: string, text: string, own = {}) =>
    hook(cwd, "stop", { last_assistant_message: text, ...own });
  const writes = (cwd: string, own = {}) =>
    hook(cwd, "user-prompt-submit", { prompt: "go on", ...own });

  /** Two questions, a helper reports, and the next list has only the second; nobody writes there again. */
  const leftOut = (): string => {
    const root = mkdtempSync(path.join(os.tmpdir(), "wk-catch-up-"));
    dirs.push(root);
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root, timeout: 30_000 });
    mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
    answers(root, list(RELEASE, PASSWORD));
    answers(root, list(PASSWORD));
    return root;
  };

  test(`${host}: Given a question that the newest list lacks, When nobody writes in that session again, Then everything the person can open names it, a new session's agent hears of it once, and --done closes it from there`, async () => {
    const root = leftOut();
    const row = `Left out of the newest list (1): ${RELEASE}`;
    expect((await run(root, null, [])).out).toStartWith(
      `Needs you\n  1. ${PASSWORD}\n  ${row}\nDone `,
    );
    // It waits for nobody there: a new session has no question of its own.
    expect((await run(root, "new", [])).out).toStartWith(`Needs you  nothing\n  ${row}\n`);
    const { data } = JSON.parse((await run(root, null, ["--json"])).out);
    expect(data.needsYou.map(({ text }: { text: string }) => text)).toEqual([PASSWORD]);
    expect(data.leftOut).toMatchObject([{ text: RELEASE }]);
    const [{ id }] = data.leftOut;
    expect((await run(root, "new", ["--noted"])).out).toContain(`  ${id}  ${RELEASE}`);
    expect((await run(root, "new", ["--agent"])).out).toContain(`  ${id} "${RELEASE}"`);
    expect((await run(root, "new", [], undefined, "handoff")).out).toContain(
      `  ${id} "${RELEASE}"`,
    );
    const first = writes(root, { session_id: "new" });
    expect(first).toContain(`left out of the newest list (1): [${id}] "${RELEASE}"`);
    expect(writes(root, { session_id: "new" })).not.toContain(RELEASE);
    expect((await run(root, "new", ["--done", id])).out).toBe(`closed: ${RELEASE}\n`);
    for (const args of [[], ["--noted"], ["--agent"], ["--repo"]])
      expect((await run(root, "new", args)).out, args.join(" ")).not.toContain(RELEASE);
    expect(writes(root, { session_id: "newer" })).not.toContain(RELEASE);
  });

  test(`${host}: Given a question that the newest list lacks, When the agent lists it again or calls it settled, Then the row goes, and only then`, async () => {
    const root = leftOut();
    const shown = async () => (await run(root, null, [])).out;
    const id = JSON.parse((await run(root, null, ["--json"])).out).data.leftOut[0].id;
    writes(root);
    answers(root, "The tests pass.");
    answers(root, list(PASSWORD));
    expect(await shown()).toContain("Left out of the newest list (1)");
    answers(root, `Done.\n\n- Settled: the text is fine [${id}]`);
    expect(await shown()).not.toContain("Left out");
    expect((await run(root, null, ["--noted"])).out).toContain("(settled: the text is fine)");
    answers(root, list(PASSWORD, RELEASE));
    answers(root, list(PASSWORD));
    expect(await shown()).toContain("Left out of the newest list (1)");
    answers(root, list(PASSWORD, `[${id}] ${RELEASE}`));
    expect(await shown()).not.toContain("Left out");
    expect(await shown()).toContain(`. ${RELEASE}`);
  });
}

test("Given many questions that lists left out, When catch-up runs, Then one short row counts them and names the newest two", async () => {
  const root = repo();
  const actor = { host: "claude_code", session: "s-a", agentId: null };
  for (let at = 1; at <= 4; at++) {
    const item = `e${at}b2c3d4e5f6`;
    ask(root, "s-a", item, { text: `Question ${at} ${"about the page ".repeat(9)}?` });
    appendHookObserved(root, {
      type: "needs.settled",
      actor,
      session: "s-a",
      item,
      how: "left",
      keeps: true,
    });
  }
  const { out } = await run(root, "s-a", []);
  const rows = out.split("\n").filter((line) => line.includes("Left out"));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatch(
    /list \(4\): Question 4 .*…, Question 3 .*…, 2 more: workit catch-up --noted$/u,
  );
  expect(rows[0].length).toBeLessThan(200);
});

test("Given an item that an older version left out of a list, When catch-up runs, Then it is nowhere, and --done and --reopen take its id", async () => {
  const root = repo();
  const actor = { host: "claude_code", session: "s-a", agentId: null };
  const left = { type: "needs.settled", actor, item: "a1b2c3d4e5f6", how: "left" };
  appendHookObserved(root, left);
  for (const args of [[], ["--noted"], ["--agent"], ["--json", "--noted"]]) {
    const { code, out } = await run(root, "s-a", args);
    expect(code, args.join(" ")).toBe(0);
    expect(out, args.join(" ")).not.toContain("Blue or green");
  }
  expect((await run(root, "s-a", ["--reopen", "a1b2c3"])).out).toBe("open again: Blue or green?\n");
  expect((await run(root, "s-a", [])).out).toContain("Blue or green?");
  appendHookObserved(root, left);
  expect((await run(root, null, ["--done", "a1b2c3"])).out).toBe("closed: Blue or green?\n");
});

test("Given --expired, which is gone, When it runs, Then one line says what to use, and nothing fails", async () => {
  const gone = await run(repo(), "s-a", ["--expired"]);
  expect(gone.code).toBe(0);
  expect(gone.out).toBe(
    "--expired is gone, nothing is hidden any more; what was settled or is yours: workit catch-up --noted\n",
  );
});

test("Given an item that a click in the panel closed, When --noted runs, Then it is there with its id, and --reopen opens it again; one that --done closed is not", async () => {
  const root = repo();
  const actor = { host: "opencode", session: "s-a", agentId: null };
  const closed = { type: "needs.settled", actor, session: "s-a", how: "done" };
  appendHookObserved(root, { ...closed, item: "a1b2c3d4e5f6", by: "click" });
  const { out } = await run(root, "s-a", ["--noted"]);
  expect(out).toContain(
    "Closed with a click in the panel: --reopen <id> if one still waits\n  a1b2c3  Blue or green?",
  );
  expect((await run(root, null, ["--reopen", "a1b2c3"])).out).toBe("open again: Blue or green?\n");
  expect((await run(root, null, ["--done", "a1b2c3"])).out).toBe("closed: Blue or green?\n");
  expect((await run(root, "s-a", ["--noted"])).out).not.toContain("a click");
});

test("Given an item that was taken as answered, When --reopen names it, Then it waits again", async () => {
  const root = repo();
  const actor = { host: "opencode", session: "s-a", agentId: null };
  appendHookObserved(root, {
    type: "needs.settled",
    actor,
    session: "s-a",
    item: "a1b2c3d4e5f6",
    how: "answered",
  });
  expect((await run(root, "s-a", [])).out).not.toContain("Blue or green?");
  expect((await run(root, "s-a", ["--reopen", "a1b2c3"])).out).toBe("open again: Blue or green?\n");
  expect((await run(root, "s-a", [])).out).toContain("Blue or green?");
});

test("Given an item that an agent's answer settled, When --noted runs, Then it is there with the closing words, one line counts it, and --reopen opens it again", async () => {
  const root = repo();
  const actor = { host: "claude_code", session: "s-a", agentId: null };
  appendHookObserved(root, { type: "person.seen", actor });
  appendHookObserved(root, {
    type: "needs.settled",
    actor,
    session: "s-a",
    item: "a1b2c3d4e5f6",
    how: "said",
    answer: "none, all still open",
  });
  expect((await run(root, "s-a", [])).out).toContain(
    "1 settled by the agent: workit catch-up --noted",
  );
  expect((await run(root, "s-a", ["--noted"])).out).toContain(
    "Settled, says the agent: --reopen <id> if one still waits, --done <id> if it does not\n  a1b2c3  Blue or green?  (recommended: blue)  (settled: none, all still open)\n",
  );
  const { data } = JSON.parse((await run(root, "s-a", ["--json", "--noted"])).out);
  expect(data).toMatchObject({
    settled: 1,
    settledAsks: [{ id: "a1b2c3", settled: "none, all still open" }],
  });
  expect((await run(root, "s-a", ["--reopen", "ffffff"])).err).toContain("--reopen takes the id");
  expect((await run(root, null, ["--reopen", "a1b2c3"])).out).toBe("open again: Blue or green?\n");
  expect((await run(root, "s-a", [])).out).toContain("Blue or green?");
});

test("Given two questions under one title, When catch-up runs, Then each has its own line, and the person's --done closes the one it names", async () => {
  const root = repo();
  ask(root, "s-a", "c1b2c3d4e5f6", { text: "License: for the CLI?", recommend: "MIT" });
  ask(root, "s-a", "d1b2c3d4e5f6", { text: "License: for the server?" });
  const { out } = await run(root, "s-a", []);
  expect(out).toContain("  3. License: for the CLI?   I recommend: MIT\n");
  expect(out).toContain("  4. License: for the server?\n");
  const typed = spyOn(terminalDeps, "interactive").mockReturnValue(true);
  try {
    expect((await run(root, null, ["--done", "c1b2c3"])).out).toBe(
      "closed: License: for the CLI?\n",
    );
  } finally {
    typed.mockRestore();
  }
  expect((await run(root, "s-a", [])).out).toContain("3. License: for the server?");
});

test("Given items that an agent's answers settled, When catch-up runs, Then it counts those of its own time and an older one whose words say that it is open, and --noted has all", async () => {
  const actor = { host: "claude_code", session: "s-a", agentId: null };
  const at = (days: number) => setSystemTime(new Date(Date.now() - days * 86_400_000));
  const root = (() => {
    at(8);
    const made = repo();
    for (const [item, text] of [
      ["c1b2c3d4e5f6", "Which license?"],
      ["d1b2c3d4e5f6", "Which name?"],
    ])
      ask(made, "s-a", item, { text });
    return made;
  })();
  const settle = (item: string, answer: string) =>
    appendHookObserved(root, {
      type: "needs.settled",
      actor,
      session: "s-a",
      item,
      how: "said",
      answer,
    });
  const seen = () => appendHookObserved(root, { type: "person.seen", actor });
  const count = async () =>
    /(\d+) settled by the agent/.exec((await run(root, "s-a", [])).out)?.[1];
  try {
    seen();
    settle("a1b2c3d4e5f6", "it is blue, in an open source font");
    setSystemTime();
    at(1);
    seen();
    setSystemTime();
    seen();
    expect(await count()).toBeUndefined();
    settle("c1b2c3d4e5f6", "license is MIT");
    expect(await count()).toBe("1");
    at(8);
    settle("d1b2c3d4e5f6", "none, all open");
    setSystemTime();
    expect(await count()).toBe("2");
    const { out } = await run(root, "s-a", ["--noted"]);
    for (const text of ["Blue or green?", "Which license?", "Which name?"])
      expect(out).toContain(text);
    await run(root, "s-a", ["--done", "d1b2c3"]);
    expect(await count()).toBe("1");
    await run(root, "s-a", ["--reopen", "c1b2c3"]);
    expect(await count()).toBeUndefined();
    // Neither is anything else hidden by it, also not an item of an earlier version.
    expect((await run(root, "s-a", [])).out).toContain("Change the lab password");
  } finally {
    setSystemTime();
  }
});

test("Given a ledger with only such rows, When `ledger list` runs, Then it says that rows are hidden and how to see them", async () => {
  const root = repo();
  let out = "";
  await main(["ledger", "list"], {
    cwd: root,
    env: { PATH, HOME: path.join(root, "home") },
    stdout: (text) => void (out += text),
    stderr: () => {},
  });
  expect(out).toContain("3 rows are hidden");
  expect(out).toContain("workit ledger list --type needs.asked");
  expect(out).not.toContain("empty");
});

test("Given --set, Then config.json has it beside what was there, and a word it does not know changes nothing", async () => {
  const root = repo();
  const config = path.join(root, "config");
  const file = path.join(config, "config.json");
  mkdirSync(config);
  writeFileSync(file, JSON.stringify({ locale: "es-CL", somethingNew: 1 }));
  const before = process.env.WORKIT_CONFIG_DIR;
  process.env.WORKIT_CONFIG_DIR = config;
  const read = () => JSON.parse(readFileSync(file, "utf8"));
  try {
    expect((await run(root, null, ["--set", "off"])).out).toBe(
      "catch-up: shows only when you run it\n",
    );
    expect(read()).toEqual({ locale: "es-CL", somethingNew: 1, catchUp: "off" });
    expect((await run(root, null, ["--set", "maybe"])).code).toBe(2);
    expect(read().catchUp).toBe("off");
    expect((await run(root, null, ["--set", "auto"])).code).toBe(0);
    expect(read().catchUp).toBe("auto");
  } finally {
    if (before === undefined) delete process.env.WORKIT_CONFIG_DIR;
    else process.env.WORKIT_CONFIG_DIR = before;
  }
});

test("Given a thing to do, When --user-does takes its id, Then it no longer needs the person, --noted lists it with its day, and --done and --reopen find it", async () => {
  const root = repo();
  const day = new Date(Date.now() + 5 * 86_400_000);
  const due = [day.getFullYear(), day.getMonth() + 1, day.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
  const left = await run(root, "s-a", ["--user-does", "a2b2c3", "--due", due]);
  expect(left.out).toStartWith("the user does it: [a2b2c3] Change the lab password\n");
  const seen = (await run(root, "s-a", [])).out;
  expect(seen).not.toContain("password");
  expect(seen).not.toContain("hidden");
  expect((await run(root, "s-a", ["--noted"])).out).toContain(
    `  a2b2c3  Change the lab password  (due ${due})`,
  );
  const { data } = JSON.parse((await run(root, "s-a", ["--json"])).out);
  expect(data.userDoes.map(({ id }: { id: string }) => id)).toEqual(["a2b2c3"]);
  expect((await run(root, "s-a", ["--reopen", "a2b2c3"])).code).toBe(0);
  expect((await run(root, "s-a", [])).out).toContain("Change the lab password");
  await run(root, "s-a", ["--user-does", "a2b2c3"]);
  expect((await run(root, "s-a", ["--done", "a2b2c3"])).out).toContain("closed: Change the lab");
  expect((await run(root, "s-a", ["--noted"])).out).not.toContain("password");
});

test("Given --user-does without an item of that id, or --due with a day that is over or without an item, Then it changes nothing and says so", async () => {
  const root = repo();
  for (const args of [
    ["--user-does", "1"],
    ["--user-does", "ffffff"],
    ["--user-does", "a2b2c3", "--due", "2020-01-01"],
    ["--user-does", "a2b2c3", "--due", "soon"],
    ["--user-does", "a2b2c3", "--due", "3"],
    ["--user-does", "a2b2c3", "--due", "2099-02-31"],
    ["--user-does", "a2b2c3", "--due", "2099-02-31T10:00"],
    ["--user-does", "a2b2c3", "--due", "2099-13-01"],
    ["--due", "3d"],
  ])
    expect((await run(root, "s-a", args)).code, args.join(" ")).not.toBe(0);
  expect((await run(root, "s-a", [])).out).toContain("Change the lab password");
});

test("Given --due as a day, in days, a weekday, a time or hours, Then the item is due at the end of that day or at that time", async () => {
  // A Thursday.
  const now = new Date(2027, 1, 25, 15, 0).getTime();
  setSystemTime(now);
  try {
    const root = repo();
    for (const [due, at] of [
      ["2027-03-02", new Date(2027, 2, 3)],
      ["2028-02-29", new Date(2028, 2, 1)],
      ["0d", new Date(2027, 1, 26)],
      ["3d", new Date(2027, 2, 1)],
      ["4 days", null],
      ["friday", new Date(2027, 1, 27)],
      ["Thu", new Date(2027, 2, 5)],
      ["2027-02-26T10:30", new Date(2027, 1, 26, 10, 30)],
      ["12h", new Date(now + 12 * 3_600_000)],
    ] as const) {
      const { code, out } = await run(root, "s-a", [
        "--user-does",
        "a2b2c3",
        "--due",
        due,
        "--json",
      ]);
      if (at) expect(JSON.parse(out).data.due, due).toBe(at.toISOString());
      else expect(code, due).not.toBe(0);
    }
  } finally {
    setSystemTime();
  }
});

test("Given a finished branch with a commit and an untouched old branch, When catch-up runs in CLI plain and --agent modes, Then only the finished branch appears under Not landed and disappears when deleted", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-catch-up-not-landed-"));
  dirs.push(root);
  const git = (...args: string[]) =>
    spawnSync(
      "git",
      ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
      { encoding: "utf8", timeout: 30_000 },
    );
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  git("branch", "old/abandoned");
  git("branch", "feat/finished-work");
  appendHookObserved(root, {
    type: "commit.recorded",
    actor: { host: "claude_code", session: "s-a:helper-1", agentId: "helper-1" },
    branch: "feat/finished-work",
    subject: "feat: finished work",
  });

  const plain = await run(root, null, []);
  expect(plain.code).toBe(0);
  expect(plain.out).toContain("Not landed\n  feat/finished-work\n");
  expect(plain.out).not.toContain("old/abandoned");

  const agent = await run(root, null, ["--agent"]);
  expect(agent.code).toBe(0);
  expect(agent.out).toContain(
    'not landed yet, as far as Workit saw:\n  feat/finished-work "finished work"\n',
  );
  expect(agent.out).not.toContain("old/abandoned");

  git("branch", "-D", "feat/finished-work");
  expect((await run(root, null, [])).out).not.toContain("Not landed");
  expect((await run(root, null, ["--agent"])).out).not.toContain("not landed yet");
});
