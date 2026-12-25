// What the person does themselves, and what they have answered, is not asked
// again (docs/specs/say-once.md): the state, the hint for a repeat that names the
// same command or path, and what stays open whatever the hint says.
import { afterAll, afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
  forgetNote,
  hookOutput,
  type HookInput,
} from "@/packages/workit-core/src/hooks/index";
import { readCatchUp } from "@/packages/workit-core/src/catch-up";
import { recapLines } from "@/packages/workit-core/src/catch-up-agent";
import { personLines } from "@/packages/workit-core/src/catch-up-person";
import { wordsFor } from "@/packages/workit-core/src/catch-up-words";
import { exactIn, sharedExact } from "@/packages/workit-core/src/hooks/needs-code";
import { twinsOf } from "@/packages/workit-core/src/hooks/needs-likeness";
import { takeSettled } from "@/packages/workit-core/src/hooks/needs-reader";
import { leaveToPerson } from "@/packages/workit-core/src/hooks/needs-you";
import { readAsks, reopenAsk, settleAsk, shortId } from "@/packages/workit-core/src/needs-you";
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
  setSystemTime();
  if (entry === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT;
  else process.env.CLAUDE_CODE_ENTRYPOINT = entry;
});

const LOGIN = "Sign in to the cloud tool: run `acme auth login`";
const LOGIN_AGAIN = "The upload waits for a login, please do `acme auth login` first";
const COLOR = "Blue or green button?";

const list = (...items: string[]) =>
  `Done.\n\n**Needs you**\n${items.map((item, at) => `${at + 1}. ${item}`).join("\n")}`;

let nth = 0;
/** A session of one host, driven through its own hook payloads. */
const sessionOf = (host: "claude-code" | "codex") => {
  const cwd = tempRoot("workit-user-does-");
  roots.push(cwd);
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd, timeout: 30_000 });
  mkdirSync(path.join(cwd, ".git", "workit"), { recursive: true });
  const id = `u${++nth}`;
  const adapter = host === "codex" ? codexAdapter : claudeCodeAdapter;
  const say = (event: string, extra: Record<string, unknown>) =>
    dispatchHook(adapter, fixture(host, event, cwd, { session_id: id, ...extra }), {});
  hookOutput(
    say(host === "codex" ? "session-start" : "session-start-compact", { source: "startup" }),
  );
  const asks = () => {
    const read = readAsks(cwd, id);
    if (!read.ok) throw new Error(read.error);
    return read.value;
  };
  const texts = (part: "open" | "theirs") => asks()[part].map(({ text }) => text);
  const find = (text: string) => {
    const { open, theirs, expired } = asks();
    return [...open, ...theirs, ...expired].find((ask) => ask.text === text)!;
  };
  return {
    cwd,
    id,
    asks,
    find,
    open: () => texts("open"),
    theirs: () => texts("theirs"),
    idOf: (text: string) => shortId(find(text)),
    actor: { host: "terminal", session: null, agentId: null },
    /** The end of an answer; what the stop hook tells the agent, "" when it may stop. */
    answers: (text: string, active = false): string => {
      const out = hookOutput(
        say("stop", { last_assistant_message: text, stop_hook_active: active }),
      );
      return out ? String(JSON.parse(out).reason ?? "") : "";
    },
    /** The person writes, a minute after their last message; what the agent is told. */
    writes: (prompt = "go on"): string => {
      const hooks = path.join(cwd, ".git", "workit", "hooks");
      for (const name of readdirSync(hooks))
        if (name.endsWith(".seen")) rmSync(path.join(hooks, name));
      return hookOutput(say("user-prompt-submit", { prompt })) ?? "";
    },
    state: () => {
      const read = readCatchUp(cwd, { session: id, env: {}, running: () => [] });
      if (!read.ok) throw new Error(read.error);
      return read.value;
    },
  };
};
type Session = ReturnType<typeof sessionOf>;

/** The agent asked for the login, and the person said that they will do it. */
const leftToThem = (host: "claude-code" | "codex" = "claude-code"): Session => {
  const session = sessionOf(host);
  session.answers(list(LOGIN, COLOR));
  session.writes("I will do the login myself");
  expect(session.answers(`Fine.\n\n- Yours: the login [${session.idOf(LOGIN)}]`)).toBe("");
  return session;
};

test.each(["claude-code", "codex"] as const)(
  "%s: Given an item that the person does, When the agent lists the same command in new words, Then the stop tells it once, and one line closes the repeat",
  (host) => {
    const session = leftToThem(host);
    expect(session.open()).toEqual([COLOR]);
    expect(session.theirs()).toEqual([LOGIN]);
    expect(session.writes()).toContain("the user does these themselves, do not list them again");
    expect(session.writes()).not.toContain("the user does these themselves");

    const hint = session.answers(list(LOGIN_AGAIN));
    // Shown as it is until the agent says something.
    expect(session.open()).toEqual([COLOR, LOGIN_AGAIN]);
    const again = session.idOf(LOGIN_AGAIN);
    expect(hint).toContain(`does this themselves: \`acme auth login\` [${session.idOf(LOGIN)}]`);
    expect(hint).toContain(`- Settled: repeated [${again}]`);
    // It follows the hint, with no message of the person in between.
    expect(session.answers(`- Settled: repeated [${again}]`, true)).toBe("");
    expect(session.open()).toEqual([COLOR]);
    expect(session.theirs()).toEqual([LOGIN]);
  },
);

test("Given a hint that was wrong, When the agent says that the item is new, or nothing, Then it stays open, and no second hint comes for it", () => {
  const session = leftToThem();
  expect(session.answers(list(LOGIN_AGAIN))).toContain("If it is really new");
  expect(session.answers("It is new: the token expired.", true)).toBe("");
  expect(session.writes()).not.toContain("Settled: repeated");
  expect(session.answers(list(`[${session.idOf(LOGIN_AGAIN)}] ${LOGIN_AGAIN}`))).toBe("");
  expect(session.open()).toEqual([COLOR, LOGIN_AGAIN]);
});

test("Given a repeat in a run that a stop hook continued, Then that stop is free, and the next message tells it", () => {
  const session = leftToThem();
  expect(session.answers(list(LOGIN_AGAIN), true)).toBe("");
  expect(session.writes()).toContain(`- Settled: repeated [${session.idOf(LOGIN_AGAIN)}]`);
  expect(session.writes()).not.toContain("Settled: repeated");
});

test("Given an item that the person agreed to or answered, When its path is listed again, Then the hint says that they answered it", () => {
  const session = sessionOf("claude-code");
  const plan = "Is `docs/plan.md` good enough to share?";
  session.answers(list(plan));
  settleAsk(session.cwd, session.actor, session.find(plan));
  expect(session.answers(list("Read `docs/plan.md` and say yes"))).toContain(
    "The user has answered this: `docs/plan.md`",
  );
});

test("Given two different questions that name one file or one command, Then each has a row of its own; two to-dos with one command share a row and keep both ids", () => {
  const rows = (...items: string[]) => {
    const session = sessionOf("claude-code");
    expect(session.answers(list(...items))).toBe("");
    const { open } = session.asks();
    expect(open).toHaveLength(items.length);
    return twinsOf(open).map((row) => row.length);
  };
  expect(rows("Delete `docs/plan.md` now", "Translate `docs/plan.md` to Spanish")).toEqual([1, 1]);
  expect(rows("Should I run `acme db reset`?", "Would `acme db reset` hurt the demo?")).toEqual([
    1, 1,
  ]);
  expect(rows(LOGIN, LOGIN_AGAIN)).toEqual([2]);
});

test("Given the person's item, When the agent lists it by its id, Then it is open again and the agent hears whose it is", () => {
  const session = leftToThem();
  const id = session.idOf(LOGIN);
  expect(session.answers(list(`[${id}] ${LOGIN}`))).toContain(`- Yours: <what> [${id}]`);
  expect(session.open()).toContain(LOGIN);
  session.answers(`- Yours: the login [${id}]`, true);
  expect(session.theirs()).toEqual([LOGIN]);
});

test("Given an item with a day, When that is near, Then it comes back once and the agent hears of it; without a day it never does", () => {
  const session = sessionOf("claude-code");
  const [now, day] = [Date.now(), 86_400_000];
  const upload = "Upload the signed form";
  session.answers(list(LOGIN, upload));
  session.writes();
  leaveToPerson(session.cwd, session.actor, session.find(upload), now + 5 * day);
  leaveToPerson(session.cwd, session.actor, session.find(LOGIN));
  session.writes();
  expect(session.open()).toEqual([]);
  setSystemTime(now + 3.9 * day);
  expect(session.writes()).not.toContain(upload);
  expect(session.open()).toEqual([]);
  setSystemTime(now + 4.1 * day);
  expect(session.writes()).toMatch(/still open for the user[^]*Upload the signed form/);
  expect(session.open()).toEqual([upload]);
  expect(
    personLines(session.state(), wordsFor("en"))
      .map(({ text }) => text)
      .join("\n"),
  ).toContain(`${upload} · yours, due `);
  // Theirs again: the day is over, so nothing brings it back.
  session.answers(`- Yours: the form [${session.idOf(upload)}]`);
  setSystemTime(now + 40 * day);
  expect(session.open()).toEqual([]);
  expect(session.theirs().toSorted()).toEqual([LOGIN, upload]);
});

test("Given the person's item, Then the recap names it as theirs, the person's text does not, --reopen opens it, and a lost note tells it again", () => {
  const session = leftToThem();
  const state = session.state();
  const recap = recapLines(state).join("\n");
  expect(recap).toContain("the person does these themselves, do not list them again:");
  expect(recap).toContain(LOGIN);
  expect(
    personLines(state, wordsFor("en"))
      .map(({ text }) => text)
      .join("\n"),
  ).not.toContain("acme auth login");
  session.writes();
  const input: HookInput = {
    host: "claude_code",
    cwd: session.cwd,
    session: { id: session.id, agentId: null, agentType: null, parentId: null },
    permissionMode: null,
    transcriptPath: null,
    event: { kind: "context.turn" },
  };
  forgetNote(input);
  expect(session.writes()).toContain("the user does these themselves");
  reopenAsk(session.cwd, session.actor, session.find(LOGIN));
  expect(session.open().toSorted()).toEqual([COLOR, LOGIN]);
  expect(session.theirs()).toEqual([]);
});

test("Given a line of the form, Then only the exact one leaves an item to the person", () => {
  for (const line of ["- Yours: the login [a1b2c3]", "**Yours:** the login [a1b2c3]"])
    expect(takeSettled(`Ok.\n\n${line}`).closed, line).toEqual([
      { id: "a1b2c3", words: "the login", theirs: true },
    ]);
  for (const line of [
    "- Yours: a1b2c3",
    "- Yours: the login [a1b2c3] [b1b2c3]",
    "- Yours: the login [a1b2c3] when you can",
    "- The login is yours [a1b2c3]",
    "> - Yours: the login [a1b2c3]",
  ])
    expect(takeSettled(`Ok.\n\n${line}`).closed, line).toEqual([]);
});

test("Given lists of asks, Then a command of three words, one with a path, or a path counts as the same thing, and what comes up for many reasons does not", () => {
  // What one agent may ask in a week: the same thing in new words.
  for (const [one, two] of [
    [LOGIN, LOGIN_AGAIN],
    ["Run ``acme auth login`` once", "Still open: `$ acme auth login`"],
    ["Start `./scripts/seed.sh staging`", "Seed it with `./scripts/seed.sh staging`"],
    ["Upload `out/report-may.pdf`", "Put `./out/report-may.pdf` on the portal"],
    ["Free some room in `/srv/data`", "`/srv/data/` is full, please clean it"],
  ])
    expect(sharedExact(one, two), one).not.toBeNull();
  // One name, another occasion each time.
  for (const [one, two] of [
    ["Merge it into `main`?", "Protect `main`?"],
    ["Answer `yes` to the prompt", "`yes` or `no` for the beta?"],
    ["May I `git push` the fix?", "May I `git push` the docs?"],
    ["Rebase on `origin/main`?", "Reset to `origin/main`?"],
    ["Is `yes/no` enough as an answer?", "Show `yes/no` as buttons?"],
    ["Set `retries` to 3?", "Rename `retries`?"],
    ["Run `acme auth login`", "Run `acme auth logout`"],
    ["Run acme auth login", "Please do acme auth login"],
    ["Run `acme deploy --all --regio…`", "Do `acme deploy --all --regio…`"],
  ])
    expect(sharedExact(one, two), one).toBeNull();
  expect(exactIn("`a b c` and `docs/x.md`")).toEqual({ commands: [], paths: ["docs/x.md"] });
});
