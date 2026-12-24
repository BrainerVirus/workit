// `workit away`: only after the person's own message, what it says and records,
// `--park`, `--decided` with its undo command, and how the catch-up lists them.
import { afterEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs, { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { recordPersonSeen } from "@/packages/workit-core/src/hooks/person-seen";
import { appendHookObserved, appendObserved, readLedger } from "@/packages/workit-core/src/ledger";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", ["-C", cwd, "-c", "user.name=a", "-c", "user.email=a@example.com", ...args], {
    timeout: 30_000,
  });

const actor = { host: "claude_code", session: "s-a", agentId: null };
/** The person typed in s-a `ago` minutes ago. */
const repo = (ago: number | null = 1): string => {
  // Resolved: macOS's temp directory is a link.
  const root = fs.realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-away-")));
  dirs.push(root);
  spawnSync("git", ["init", "-q", "-b", "main", root], { timeout: 30_000 });
  git(root, "commit", "-qm", "x", "--allow-empty");
  git(root, "switch", "-qc", "feature/x");
  if (ago !== null)
    appendHookObserved(
      root,
      { type: "person.seen", actor },
      { now: new Date(Date.now() - ago * 60_000) },
    );
  return root;
};

const { PATH } = process.env;
const run = async (
  cwd: string,
  args: string[],
  session: string | null = "s-a",
  verb = "away",
  env = {},
) => {
  let out = "";
  let err = "";
  const code = await main([verb, ...args], {
    cwd,
    env: {
      PATH,
      HOME: path.join(cwd, "home"),
      WORKIT_STATE_DIR: path.join(cwd, ".git", "state"),
      ...(session ? { WORKIT_SESSION_ID: session, WORKIT_HOST: "claude_code" } : {}),
      ...env,
    },
    stdout: (text) => void (out += text),
    stderr: (text) => void (err += text),
  });
  return { code, out, err };
};
/** The person's own terminal: both streams are one, and no agent's name is in the environment. */
const inTerminal = async (cwd: string, args: string[]) => {
  const streams = [process.stdin, process.stdout];
  const known = streams.map((stream) => stream.isTTY);
  for (const stream of streams) stream.isTTY = true;
  try {
    return await run(cwd, args, null);
  } finally {
    for (const [at, stream] of streams.entries()) stream.isTTY = known[at];
  }
};
const isAway = (cwd: string) => existsSync(path.join(cwd, ".git", "state", "away.json"));
const rows = (cwd: string, type: string) => {
  const read = readLedger(cwd);
  return read.ok ? read.value.rows.filter((row) => row.type === type) : [];
};

/** Runs `body` with the hooks on the state directory that `run` gives the CLI in `cwd`. */
const withHooks = async (cwd: string, body: () => Promise<void>) => {
  const known = { ...process.env };
  process.env.WORKIT_STATE_DIR = path.join(cwd, ".git", "state");
  process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
  try {
    await body();
  } finally {
    for (const key of ["WORKIT_STATE_DIR", "CLAUDE_CODE_ENTRYPOINT"])
      if (known[key] === undefined) delete process.env[key];
      else process.env[key] = known[key];
  }
};

/** The person types in `session`, as its prompt hook sees it. */
const typesIn = (cwd: string, session: string) =>
  recordPersonSeen(
    {
      host: "claude_code",
      cwd,
      session: { id: session, agentId: null, agentType: null, parentId: null },
      permissionMode: null,
      transcriptPath: null,
      event: { kind: "context.turn" },
    },
    "hello",
  );

test("Given the person just typed, When the agent runs it, Then it holds, says the rules and leaves a row without words", async () => {
  const cwd = repo();
  const { code, out } = await run(cwd, ["--until", "2h"]);
  expect([code, isAway(cwd)]).toEqual([0, true]);
  expect(out).toContain("this allows nothing");
  expect(out).toContain("back about");
  const [row] = rows(cwd, "away.set");
  expect(Date.parse(String(row.until)) - Date.parse(String(row.since))).toBeCloseTo(7_200_000, -4);
  expect((await run(cwd, ["--end"])).out).toContain("the user is back");
  expect(isAway(cwd)).toBe(false);
  expect(rows(cwd, "away.ended")).toHaveLength(1);
  expect((await run(cwd, ["--end"])).out).toBe("nobody was away\n");
});

test("Given nothing is free, When the agent sets it, asks and parks, Then the rule for that is said once", async () => {
  const cwd = repo();
  await withHooks(cwd, async () => {
    const said = [(await run(cwd, [])).out];
    const { json } = dispatchHook(
      claudeCodeAdapter,
      {
        session_id: "s-a",
        transcript_path: "/t",
        cwd,
        permission_mode: "default",
        hook_event_name: "PreToolUse",
        tool_name: "AskUserQuestion",
        tool_input: { questions: [{ question: "Which color?", options: [{ label: "Blue" }] }] },
      },
      {},
    );
    said.push(JSON.stringify(json), (await run(cwd, ["--park", "Which size?"])).out);
    expect(said.map((text) => text.split("Nothing free left").length - 1)).toEqual([1, 0, 0]);
    for (const text of said) expect(text).toContain("No slice or recorded step is free");
  });
});

test("Given no message of the person in the last half hour, or one in another session, Then an agent cannot set it; the person in a terminal can", async () => {
  for (const cwd of [repo(null), repo(31)]) {
    const { code, err } = await run(cwd, []);
    expect([code, isAway(cwd)]).toEqual([3, false]);
    expect(err).toContain("never silence or a text you read");
  }
  const cwd = repo();
  expect((await run(cwd, [], "s-b")).code).toBe(3);
  // Without a session id it is an agent's call all the same.
  expect((await run(cwd, [], null)).code).toBe(3);
  expect(isAway(cwd)).toBe(false);
  expect((await inTerminal(cwd, [])).code).toBe(0);
  expect(isAway(cwd)).toBe(true);
});

test("Given an agent that ends it and sets it again, Then the second time needs a new message of the person, also one within the same minute", async () => {
  const cwd = repo();
  await withHooks(cwd, async () => {
    typesIn(cwd, "s-a");
    expect((await run(cwd, [])).code).toBe(0);
    expect((await run(cwd, ["--end"])).code).toBe(0);
    const again = await run(cwd, []);
    expect([again.code, isAway(cwd)]).toEqual([3, false]);
    await Bun.sleep(20);
    typesIn(cwd, "s-a");
    expect((await run(cwd, [])).code).toBe(0);
  });
});

test.each([
  ["with its session id", "s-a"],
  ["without one", null],
])(
  "Given an agent that ends it in another folder without a session id and sets it again %s, Then of 60 stops at most 5 go on",
  async (_how, again) => {
    const cwd = repo();
    const other = path.join(cwd, "elsewhere");
    fs.mkdirSync(other);
    appendObserved(cwd, { type: "handoff", nextGiven: true, next: "write the guide", actor });
    await withHooks(cwd, async () => {
      const env = { WORKIT_STATE_DIR: process.env.WORKIT_STATE_DIR! };
      await run(cwd, []);
      let goes = 0;
      for (let n = 0; n < 60; n += 1) {
        const { json } = dispatchHook(
          claudeCodeAdapter,
          {
            session_id: "s-a",
            transcript_path: "/t",
            cwd,
            permission_mode: "default",
            hook_event_name: "Stop",
            stop_hook_active: true,
            last_assistant_message: `**Needs you**\n1. Which color for part ${n}? (blocks: other-${n})`,
          },
          {},
        );
        goes += Number(json.decision === "block");
        appendObserved(cwd, { type: "commit.recorded", branch: "x", actor });
        expect((await run(other, ["--end"], null, "away", env)).code).toBe(0);
        await run(cwd, [], again);
      }
      expect(goes).toBeGreaterThan(0);
      expect(goes).toBeLessThanOrEqual(5);
    });
  },
  60_000,
);

test("Given a person who ends it in their terminal, Then their agent needs no new message to set it, and they are free to", async () => {
  const cwd = repo();
  for (const set of [() => run(cwd, []), () => inTerminal(cwd, [])]) {
    expect((await set()).code).toBe(0);
    expect((await inTerminal(cwd, ["--end"])).code).toBe(0);
  }
  // Also after an agent ended it.
  await run(cwd, []);
  await run(cwd, ["--end"]);
  expect((await run(cwd, [])).code).toBe(3);
  expect((await inTerminal(cwd, [])).code).toBe(0);
});

test("Given a record of the last end that nobody can read, Then an agent does not set it", async () => {
  const cwd = repo();
  await run(cwd, []);
  await run(cwd, ["--end"]);
  fs.writeFileSync(path.join(cwd, ".git", "state", "away-ended.json"), "{");
  expect((await run(cwd, [])).code).toBe(3);
});

test("Given a person who typed in a second session and seconds later ended it in the first, When they say in either that they leave, Then it is set", async () => {
  const cwd = repo();
  await withHooks(cwd, async () => {
    for (const session of ["s-b", "s-a"]) {
      typesIn(cwd, "s-a");
      typesIn(cwd, "s-b");
      expect((await run(cwd, [])).code).toBe(0);
      expect((await run(cwd, ["--end"])).code).toBe(0);
      // Not by what they typed before the end.
      expect((await run(cwd, [], session)).code).toBe(3);
      await Bun.sleep(20);
      typesIn(cwd, session);
      expect((await run(cwd, [], session)).code, session).toBe(0);
      await run(cwd, ["--end"]);
      await Bun.sleep(20);
    }
    // Within a minute, and with no end between: still one row.
    typesIn(cwd, "s-c");
    typesIn(cwd, "s-c");
    const own = rows(cwd, "person.seen").filter(({ actor: by }) => by.session === "s-c");
    expect(own).toHaveLength(1);
  });
});

test("Given a helper, Then it neither sets it nor ends it", async () => {
  const cwd = repo();
  expect((await run(cwd, [], "s-a:child")).code).not.toBe(0);
  expect(isAway(cwd)).toBe(false);
});

test("Given a time that is over or no time, or two things at once, Then nothing is set", async () => {
  const cwd = repo();
  for (const args of [
    ["--until", "2020-01-01T10:00"],
    ["--until", "go on without asking"],
    ["--until", "2h", "--end"],
    ["--piece", "api"],
    ["--undo", "x"],
    ["--allowed", "push"],
  ])
    expect([(await run(cwd, args)).code, isAway(cwd)], args.join(" ")).toEqual([2, false]);
});

test("Given a parked question, Then the catch-up has it with the recommendation and what it blocks; its id adds what was missing", async () => {
  const cwd = repo();
  const secret = ["ghp", "a".repeat(36)].join("_");
  await run(cwd, ["--park", `Rotate ${secret}?`]);
  const { out } = await run(cwd, ["--park", "Which color?"]);
  const id = /\[(\w{6})\]/.exec(out)![1];
  await run(cwd, ["--park", id, "--recommend", "blue", "--piece", "button"]);
  const shown = (await run(cwd, [], "s-a", "catch-up")).out;
  expect(shown).toContain("Which color?   I recommend: blue · blocks button");
  expect(shown).not.toContain(secret);
  expect(shown.match(/Which color/g)).toHaveLength(1);
  expect((await run(cwd, ["--agent"], "s-a", "catch-up")).out).toContain("(blocks: button)");
});

/** A commit on the checked-out branch: its full id. */
const commit = (cwd: string): string => {
  git(cwd, "commit", "-qm", "docs: a", "--allow-empty");
  return git(cwd, "rev-parse", "HEAD").stdout.toString().trim();
};
const choose = (cwd: string, undo = `git revert --no-edit ${commit(cwd)}`) =>
  run(cwd, ["--decided", "kept the old name", "--undo", undo]);

test("Given a choice inside an unpublished branch, Then the person gets it with its whole undo command, and only while they are away", async () => {
  const cwd = repo();
  const here = await choose(cwd);
  expect([here.code, rows(cwd, "decided")]).toEqual([3, []]);
  await run(cwd, []);
  const undo = `git revert --no-edit ${commit(cwd)}`;
  expect((await choose(cwd, undo)).code).toBe(0);
  const shown = (await run(cwd, [], "s-a", "catch-up")).out;
  expect(shown).toContain(`Decided for you\n  1. kept the old name   undo: ${undo}\n`);
  expect((await run(cwd, ["--agent"], "s-a", "catch-up")).out).toContain(
    `"kept the old name" (undo: ${undo}) [feature/x]`,
  );
});

test("Given a branch that was pushed, or the trunk, Then the choice is refused and to be parked", async () => {
  const cwd = repo();
  await run(cwd, []);
  git(cwd, "update-ref", "refs/remotes/origin/feature/x", "HEAD");
  const pushed = await choose(cwd);
  expect([pushed.code, pushed.err.includes("workit away --park")]).toEqual([3, true]);
  // The remote branch is gone again: the push is still known.
  git(cwd, "update-ref", "-d", "refs/remotes/origin/feature/x");
  appendObserved(cwd, { type: "push.verified", branch: "feature/x", actor });
  expect((await choose(cwd)).code).toBe(3);
  git(cwd, "switch", "-q", "main");
  expect((await choose(cwd)).code).toBe(3);
  expect(rows(cwd, "decided")).toEqual([]);
});

/** The user left two seconds ago: git keeps whole seconds, and doubts within one are refused. */
const leave = async (cwd: string) => {
  await run(cwd, []);
  const file = path.join(cwd, ".git", "state", "away.json");
  const since = new Date(Date.now() - 2_000).toISOString();
  fs.writeFileSync(file, JSON.stringify({ since, until: null }));
};

test("Given an undo that could drop later work, Then it is refused; one that names the exact tip is taken, and git refuses it once the branch moved", async () => {
  const cwd = repo();
  await leave(cwd);
  const before = git(cwd, "rev-parse", "HEAD").stdout.toString().trim();
  const tip = commit(cwd);
  const elsewhere = "a1".repeat(20);
  for (const undo of [
    "",
    "git reset --hard HEAD~1",
    `git reset --hard ${before}`,
    "git reset --keep HEAD~1",
    "git revert HEAD",
    "git revert --no-edit HEAD~1",
    `git revert ${tip.slice(0, 8)}`,
    `git revert ${elsewhere}`,
    `git revert ${tip}; rm -rf .`,
    `git revert ${tip}\nrm a`,
    "git push --force origin feature/x",
    `git branch -f feature/x ${before}`,
    "git clean -fd",
    "rm a.txt",
    `git update-ref refs/heads/feature/x ${before}`,
    `git update-ref refs/heads/feature/x ${before} ${before}`,
    `git update-ref refs/heads/main ${before} ${tip}`,
  ])
    expect((await choose(cwd, undo)).code, undo).toBe(2);
  expect(rows(cwd, "decided")).toEqual([]);
  const undo = `update-ref refs/heads/feature/x ${before} ${tip}`;
  expect((await choose(cwd, `git ${undo}`)).code).toBe(0);
  const later = commit(cwd);
  expect(git(cwd, ...undo.split(" ")).status).not.toBe(0);
  expect(git(cwd, "rev-parse", "HEAD").stdout.toString().trim()).toBe(later);
});

test("Given a merge commit, or a move back over commits from before the user left, Then the undo is refused", async () => {
  const cwd = repo();
  const root = git(cwd, "rev-parse", "HEAD").stdout.toString().trim();
  const date = "2026-01-01T00:00:00Z";
  spawnSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "user.name=a",
      "-c",
      "user.email=a@example.com",
      "commit",
      "-qm",
      "old",
      "--allow-empty",
    ],
    { timeout: 30_000, env: { ...process.env, PATH, GIT_COMMITTER_DATE: date } },
  );
  const old = git(cwd, "rev-parse", "HEAD").stdout.toString().trim();
  await leave(cwd);
  const own = commit(cwd);
  const ref = "git update-ref refs/heads/feature/x";
  expect((await choose(cwd, `${ref} ${root} ${own}`)).code).toBe(2);
  expect((await choose(cwd, `${ref} ${old} ${own}`)).code).toBe(0);
  git(cwd, "switch", "-qc", "side", old);
  // Another message: the same one could give the same commit.
  git(cwd, "commit", "-qm", "docs: side", "--allow-empty");
  git(cwd, "switch", "-q", "feature/x");
  git(cwd, "merge", "-q", "--no-ff", "-m", "m", "side");
  const merge = git(cwd, "rev-parse", "HEAD").stdout.toString().trim();
  expect(git(cwd, "rev-list", "--parents", "-n1", merge).stdout.toString().split(" ")).toHaveLength(
    3,
  );
  expect((await choose(cwd, `git revert --no-edit ${merge}`)).code).toBe(2);
});

const revParse = (cwd: string, name: string) =>
  git(cwd, "rev-parse", name).stdout.toString().trim();
/** A commit of the person from an hour before they left, dated so in the reflog too. */
const before = (cwd: string, message: string) => {
  const date = new Date(Date.now() - 3_600_000).toISOString();
  fs.writeFileSync(path.join(cwd, "a.txt"), message);
  git(cwd, "add", "a.txt");
  const dated = { ...process.env, PATH, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date };
  spawnSync(
    "git",
    ["-C", cwd, "-c", "user.name=a", "-c", "user.email=a@example.com", "commit", "-qm", message],
    { timeout: 30_000, env: dated },
  );
  return revParse(cwd, "HEAD");
};

test.each([
  ["amended", ["commit", "-q", "--amend", "--allow-empty", "-m", "better words"]],
  [
    "amended with a new author date",
    ["commit", "-q", "--amend", "--allow-empty", "--reset-author", "-m", "better words"],
  ],
  ["rebased", ["rebase", "-q", "--force-rebase", "HEAD~1"]],
])(
  "Given a person's commit that was %s while they are away, Then no move of the branch takes it back",
  async (_how, change) => {
    const cwd = repo();
    const base = before(cwd, "base");
    const old = before(cwd, "work of the person");
    await leave(cwd);
    expect(git(cwd, ...change).status).toBe(0);
    const theirs = revParse(cwd, "HEAD");
    expect(theirs).not.toBe(old);
    const own = commit(cwd);
    const ref = "git update-ref refs/heads/feature/x";
    const refused = await choose(cwd, `${ref} ${base} ${own}`);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain("git revert --no-edit");
    expect((await choose(cwd, `git revert --no-edit ${own}`)).code).toBe(0);
  },
);

test("Given a person's commit amended while away, Then its revert is no undo of the agent's either", async () => {
  const cwd = repo();
  before(cwd, "work of the person");
  await leave(cwd);
  git(cwd, "commit", "-q", "--amend", "-m", "better words");
  expect((await choose(cwd, `git revert --no-edit ${revParse(cwd, "HEAD")}`)).code).toBe(2);
});

test("Given a branch without a reflog, or one begun while away, Then a move back is refused on the first and taken on the second", async () => {
  const cwd = repo();
  const base = before(cwd, "base");
  await leave(cwd);
  const own = commit(cwd);
  const move = (branch: string) => `git update-ref refs/heads/${branch} ${base} ${own}`;
  fs.rmSync(path.join(cwd, ".git", "logs", "refs", "heads", "feature", "x"));
  expect((await choose(cwd, move("feature/x"))).code).toBe(2);
  git(cwd, "switch", "-qc", "feature/y", base);
  git(cwd, "merge", "-q", "--ff-only", own);
  expect((await choose(cwd, move("feature/y"))).code).toBe(0);
});

test("Given a state directory that cannot be written, Then --end says so and fails, and it still holds", async () => {
  const cwd = repo();
  await run(cwd, []);
  const renamed = spyOn(fs, "renameSync").mockImplementation(() => {
    throw Object.assign(new Error("EROFS: read-only file system"), { code: "EROFS" });
  });
  try {
    const { code, out, err } = await run(cwd, ["--end"]);
    expect([code === 0, out]).toEqual([false, ""]);
    expect(err).toContain("could not end it");
  } finally {
    renamed.mockRestore();
  }
  expect(isAway(cwd)).toBe(true);
  expect(rows(cwd, "away.ended")).toEqual([]);
});
