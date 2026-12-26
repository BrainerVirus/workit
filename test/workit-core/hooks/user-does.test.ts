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
import { appendObserved } from "@/packages/workit-core/src/ledger";
import { readCatchUp } from "@/packages/workit-core/src/catch-up";
import { recapLines } from "@/packages/workit-core/src/catch-up-agent";
import { personLines } from "@/packages/workit-core/src/catch-up-person";
import { wordsFor } from "@/packages/workit-core/src/catch-up-words";
import { exactIn, sharedExact } from "@/packages/workit-core/src/hooks/needs-code";
import { twinsOf } from "@/packages/workit-core/src/hooks/needs-likeness";
import { takeSettled } from "@/packages/workit-core/src/hooks/needs-reader";
import { leaveToPerson } from "@/packages/workit-core/src/hooks/needs-you";
import {
  laterRow,
  readAsks,
  reopenAsk,
  settleAsk,
  shortId,
} from "@/packages/workit-core/src/needs-you";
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
    answers: (text: string): string => {
      const out = hookOutput(
        say("stop", { last_assistant_message: text, stop_hook_active: false }),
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
    /** What the agent gets after a compaction. */
    compacted: (): string =>
      hookOutput(
        say(host === "codex" ? "session-start" : "session-start-compact", { source: "compact" }),
      ) ?? "",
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
  "%s: Given an item that the person does, When the agent lists the same command in new words, Then the stop is free, their next message tells it in one line, and one line closes the repeat",
  (host) => {
    const session = leftToThem(host);
    expect(session.open()).toEqual([COLOR]);
    expect(session.theirs()).toEqual([LOGIN]);
    expect(session.writes()).toContain("the user does these themselves, do not list them again");
    expect(session.writes()).not.toContain("the user does these themselves");

    // No model turn of its own.
    expect(session.answers(list(LOGIN_AGAIN))).toBe("");
    expect(session.open()).toEqual([COLOR, LOGIN_AGAIN]);
    const again = session.idOf(LOGIN_AGAIN);
    const note = session.writes();
    expect(note).toContain(
      `[${again}] \`acme auth login\` (theirs, [${session.idOf(LOGIN)}]). Only a repeat`,
    );
    expect(session.writes()).not.toContain("Only a repeat");
    session.answers(`- Settled: repeated [${again}]`);
    expect(session.open()).toEqual([COLOR]);
    expect(session.theirs()).toEqual([LOGIN]);
  },
);

test("Given a hint that was wrong, When the agent says that the item is new, or nothing, Then it stays open and the hint does not come again", () => {
  const session = leftToThem();
  session.answers(list(LOGIN_AGAIN));
  expect(session.writes()).toContain("Really new: leave it open");
  session.answers("It is new: the token expired.");
  expect(session.writes()).not.toContain("Only a repeat");
  session.answers(list(`[${session.idOf(LOGIN_AGAIN)}] ${LOGIN_AGAIN}`));
  expect(session.writes()).not.toContain("Only a repeat");
  expect(session.open()).toEqual([COLOR, LOGIN_AGAIN]);
});

test("Given five repeats in one answer, Then one line has them all, three by name", () => {
  const session = leftToThem();
  session.answers(
    list(
      ...["now", "today", "first", "again", "soon"].map((when) => `Do \`acme auth login\` ${when}`),
    ),
  );
  const note = session.writes();
  expect(note.split("Only a repeat")).toHaveLength(2);
  expect(note.split("(theirs, [")).toHaveLength(4);
  expect(note).toContain("· 2 more. Only a repeat");
});

test("Given an open or a forgotten item with the same command, Then there is no hint: nobody answered it", () => {
  const session = sessionOf("claude-code");
  session.answers(list(LOGIN));
  session.writes();
  session.answers(list(LOGIN_AGAIN));
  expect(session.writes()).not.toContain("Only a repeat");
  for (let turn = 0; turn < 7; turn++) session.writes();
  expect(session.open()).toEqual([]);
  session.answers(list("The build stops until `acme auth login` ran"));
  expect(session.writes()).not.toContain("Only a repeat");
});

test("Given an item that the person agreed to or answered, When its path is listed again, Then the hint says that they answered it", () => {
  const session = sessionOf("claude-code");
  const plan = "Is `docs/plan.md` good enough to share?";
  session.answers(list(plan));
  settleAsk(session.cwd, session.actor, session.find(plan));
  session.answers(list("Read `docs/plan.md` and say yes"));
  expect(session.writes()).toMatch(/`docs\/plan\.md` \(answered, \[[0-9a-f]{6}\]\)/);
});

test("Given open items that name one file or one command, Then each has a row of its own: one click never closes two", () => {
  for (const items of [
    ["Delete `docs/plan.md` now", "Translate `docs/plan.md` to Spanish"],
    ["Should I run `acme db reset`?", "Would `acme db reset` hurt the demo?"],
    ["Reset staging with `acme db reset`", "Reset production with `acme db reset`"],
    [LOGIN, LOGIN_AGAIN],
  ]) {
    const session = sessionOf("claude-code");
    session.answers(list(...items));
    expect(twinsOf(session.asks().open).map((row) => row.length)).toEqual([1, 1]);
  }
});

test("Given an item that is over, When it is listed again in the same words, Then the hint names it each time", () => {
  const session = leftToThem();
  for (let time = 0; time < 2; time++) {
    const id = session.idOf(LOGIN);
    session.answers(list(time ? LOGIN : `[${id}] ${LOGIN}`));
    expect(session.open()).toContain(LOGIN);
    expect(session.writes()).toContain(`[${id}] (theirs; if so, \`- Yours: <what> [${id}]\`)`);
    session.answers(`- Yours: the login [${id}]`);
    expect(session.theirs()).toEqual([LOGIN]);
    session.writes();
  }
  // Also one without any code.
  settleAsk(session.cwd, session.actor, session.find(COLOR));
  session.answers(list(COLOR));
  expect(session.writes()).toContain(`[${session.idOf(COLOR)}] (answered). Only a repeat`);
});

test("Given a merge that the person does, When it is merged, Then it is over: neither theirs nor back on its day", () => {
  const session = sessionOf("claude-code");
  session.answers(list("Merge #12"));
  leaveToPerson(session.cwd, session.actor, session.find("Merge #12"), Date.now() + 4 * 86_400_000);
  appendObserved(session.cwd, {
    type: "pr.merged",
    pr: 12,
    branch: "feat/x",
    actor: session.actor,
  });
  const all = () => {
    const read = readAsks(session.cwd, null);
    if (!read.ok) throw new Error(read.error);
    return [...read.value.open, ...read.value.theirs];
  };
  expect(all()).toEqual([]);
  expect(session.writes()).not.toContain("Merge #12");
  setSystemTime(Date.now() + 3.5 * 86_400_000);
  expect(all()).toEqual([]);
  expect(session.writes()).not.toContain("Merge #12");
});

test.each(["claude-code", "codex"] as const)(
  "%s: Given the person's item and an open one, When a compaction ends, Then the recap has both, and the next message tells neither again",
  (host) => {
    const session = leftToThem(host);
    const recap = session.compacted();
    expect(recap).toContain(COLOR);
    expect(recap).toContain("the person does these themselves");
    expect(recap).toContain("acme auth login");
    const note = session.writes();
    expect(note).not.toContain(COLOR);
    expect(note).not.toContain("acme auth login");
  },
);

test("Given damaged data in any field that the recap reads, Then what does not come from that field is still there", () => {
  const at = new Date().toISOString();
  const note = { id: "n", at, branch: null, why: null };
  const state: Record<string, unknown> = {
    view: "session",
    session: "s-a",
    now: at,
    away: null,
    needsYou: [{ item: "a1b2c3d4", at, text: "ASKED", via: "list" }],
    theirs: [{ item: "b1b2c3d4", at, text: "THEIRS" }],
    next: { ...note, text: "NEXT" },
    movedOn: false,
    ready: [],
    worked: { at, branch: "WORKED", title: "x", pr: null, state: null, checks: null },
    open: [{ branch: "OPEN", title: "OPEN", pr: null, checks: null, worktree: null }],
    rules: [{ ...note, text: "RULE" }],
    decisions: [{ ...note, text: "DECISION" }],
    decided: [{ ...note, text: "DECIDED", undo: "git revert x" }],
    noted: [{ item: "c1b2c3d4", at, kind: "wish", text: "NOTED", why: null, forPerson: false }],
    running: [{ kind: "check", name: "RUNS", branch: null, since: at, ref: "1" }],
    trouble: [{ kind: "check", name: "FAILS", branch: null, head: null, at, id: "r" }],
    done: {
      since: at,
      cut: false,
      merged: [{ pr: 1, title: "MERGED", branch: null, sha: null, at, isNew: true }],
      released: [{ tag: "RELEASED", at }],
    },
  };
  const compacted: Record<string, unknown> = {
    since: "2020-01-01T00:00:00.000Z",
    summary: "nothing",
    slices: ["SLICE"],
    elsewhere: [
      {
        at: "2020-01-01",
        repo: "r",
        branch: "ELSEWHERE",
        title: "x",
        pr: 2,
        state: "open",
        checks: null,
      },
    ],
    host: {
      helpers: [
        { id: "h1", agent: "x", what: "HELPS", state: "running", at: 1 },
        { id: "h2", agent: "x", what: "HELPED", state: "succeeded", at: 1 },
      ],
      shells: [{ id: "sh", command: "SHELL", what: "" }],
    },
  };
  const checkout = { branch: "b", head: "abc", dirty: ["DIRTY"], dirtyCount: 1 };
  /** What may go with a field: its own entries, and those that it decides about. */
  const own: Record<string, string[]> = {
    needsYou: ["ASKED"],
    theirs: ["THEIRS"],
    next: ["NEXT"],
    worked: ["WORKED"],
    open: ["OPEN"],
    rules: ["RULE"],
    decisions: ["DECISION"],
    decided: ["DECIDED"],
    noted: ["NOTED"],
    running: ["RUNS"],
    trouble: ["FAILS"],
    done: ["MERGED", "RELEASED"],
    "done.merged": ["MERGED", "RELEASED"],
    "done.released": ["MERGED", "RELEASED"],
    // Without a time the merges are taken to be in the summary.
    since: ["MERGED", "RELEASED"],
    slices: ["SLICE"],
    elsewhere: ["ELSEWHERE"],
    host: ["HELPS", "HELPED", "SHELL"],
    "host.helpers": ["HELPS", "HELPED"],
    "host.shells": ["SHELL"],
    "checkout.dirty": ["DIRTY"],
    "checkout.dirtyCount": ["DIRTY"],
  };
  const words = [...new Set(Object.values(own).flat())];
  const recap = (use: "full" | "compacted" | "brief", ...parts: unknown[]): string =>
    recapLines(parts[0] as never, use, parts[1] as never, parts[2] as never).join("\n");
  const inside = (whole: Record<string, unknown>, part: string) =>
    Object.keys(whole[part] as object).map(
      (key) =>
        [
          `${part}.${key}`,
          (bad: unknown) => ({ ...whole, [part]: { ...(whole[part] as object), [key]: bad } }),
        ] as const,
    );
  const fields = (whole: Record<string, unknown>) =>
    Object.keys(whole).map((key) => [key, (bad: unknown) => ({ ...whole, [key]: bad })] as const);
  for (const use of ["full", "compacted", "brief"] as const) {
    const all = words.filter((word) => recap(use, state, checkout, compacted).includes(word));
    expect(all.length, use).toBeGreaterThan(use === "brief" ? 3 : 10);
    for (const bad of [undefined, null, 7, "x", {}, [null], [{}]]) {
      const cases = [
        ...[...fields(state), ...inside(state, "done")].map(
          ([name, damage]) => [name, damage(bad), checkout, compacted] as const,
        ),
        ...[...fields(compacted), ...inside(compacted, "host")].map(
          ([name, damage]) => [name, state, checkout, damage(bad)] as const,
        ),
        ...fields(checkout).map(
          ([name, damage]) => [`checkout.${name}`, state, damage(bad), compacted] as const,
        ),
      ];
      for (const [name, ...parts] of cases) {
        // A true `movedOn` makes the next step an old note, which a brief leaves out.
        const text = recap(use, ...parts);
        const kept = all.filter(
          (word) => !own[name]?.includes(word) && !(name === "movedOn" && word === "NEXT"),
        );
        expect(
          kept.filter((word) => !text.includes(word)),
          `${use} ${name} ${JSON.stringify(bad)}`,
        ).toEqual([]);
      }
    }
  }
  const broken = { ...state, running: null };
  expect(recap("compacted", broken, null, compacted)).toMatch(
    /\nrunning:\n {2}left out, Workit could not write it/,
  );
});

test("Given an item that came back for its day, When the person says Later, Then it comes back the next day, and taken back it has its day still; one without a day stays away", () => {
  const session = sessionOf("claude-code");
  const [now, day] = [new Date().setHours(18, 0, 0, 0), 86_400_000];
  setSystemTime(now);
  const upload = "Upload the signed form";
  session.answers(list(LOGIN, upload));
  session.writes();
  leaveToPerson(session.cwd, session.actor, session.find(upload), now + 5 * day);
  setSystemTime(now + 4.1 * day);
  expect(session.open()).toContain(upload);
  const later = (text: string) => {
    const ask = session.find(text);
    leaveToPerson(session.cwd, session.actor, ask, null, laterRow(ask));
  };
  later(upload);
  later(LOGIN);
  expect(session.open()).toEqual([]);
  // The next morning, not a whole day later.
  setSystemTime(now + 4.8 * day);
  expect(session.open()).toEqual([upload]);
  later(upload);
  const read = readAsks(session.cwd, null);
  const [ask] = read.ok ? read.value.theirs.filter(({ text }) => text === upload) : [];
  expect(ask.clicked).toBe(true);
  reopenAsk(session.cwd, session.actor, ask);
  expect(session.find(upload)).toMatchObject({ due: expect.any(String) });
  setSystemTime(now + 60 * day);
  expect(session.open()).toEqual([upload]);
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
