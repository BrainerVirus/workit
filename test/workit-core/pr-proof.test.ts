import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { pictureAdvice } from "@/packages/workit-core/src/core/pr-proof";
import { PROOF_END, PROOF_START, honestPrBody } from "@/packages/workit-core/src/core/pr-template";
import { recordIssuedSession } from "@/packages/workit-core/src/host-session";
import { actorFromEnv, appendObserved } from "@/packages/workit-core/src/ledger";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { judgingTip } from "@/test/shared/helpers/judging-tip";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  replyError,
} from "@/test/shared/helpers/forge-replay";

// The proof block of a PR body: `workit pr create` and `workit pr edit` write
// it from the ledger rows real `workit check` and `workit ledger verdict` runs
// left, over the one line an agent may have typed there; no other text goes.
//
// One `workit` call here starts 16 to 54 git processes, which is what this file's
// time is made of. The first test runs every command for real, and one more sends
// an odd body through `pr create` and two verdicts; a test that is
// not about `pr create` or about recording a verdict starts from the ledger row
// that command leaves (`opened`, `judged`).

setDefaultTimeout(spawnHeavyTimeout());

let configHome: ConfigHome;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-pr-proof-");
});
afterAll(() => configHome.restore());

const cleanup: Array<() => void> = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  for (const name of ["workspaces.json", "config.json"])
    rmSync(path.join(configHome.configDir, name), { force: true });
  for (const done of cleanup.splice(0)) done();
});

const GL = "projects/group%2Fproject";

const CHECKS = {
  ".workit/checks.json": JSON.stringify({
    checks: { lint: ["git", "--version"], test: ["git", "--version"], types: ["git", "--version"] },
  }),
};

/** A pushed feature/x that ends in a commit of `files`, and a forge that keeps PR 12's body. */
const setup = (
  files: Record<string, string> = CHECKS,
  kind: "github" | "gitlab" = "github",
  entry: Record<string, unknown> = {},
) => {
  const repo = makeForgeRepo(kind, files);
  cleanup.push(() => repo.cleanup());
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  writeFileSync(
    path.join(configHome.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [{ name: "w", glob: `${repo.root.replaceAll("\\", "/")}/**`, ...entry }],
    }),
  );
  const commit = (changed: Record<string, string>): string => {
    for (const [rel, text] of Object.entries(changed)) {
      mkdirSync(path.dirname(path.join(repo.cwd, rel)), { recursive: true });
      writeFileSync(path.join(repo.cwd, rel), text);
    }
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "chore: more");
    repo.git("push", "-q", path.join(repo.root, "remote.git"), "feature/x");
    forge.head = repo.git("rev-parse", "HEAD");
    return forge.head.slice(0, 7);
  };
  const forge = {
    body: "",
    head: repo.head,
    down: false,
    /** Runs before each forge call, with its arguments. */
    before: (_args: readonly string[]): void => {},
    /** A forge that never answers: told how long the caller waited. */
    hangs: null as ((timeoutMs: number) => void) | null,
    /** What the running command has printed so far. */
    printed: (): string => "",
  };
  const pull = () =>
    JSON.stringify({
      number: 12,
      html_url: "https://github.com/o/r/pull/12",
      state: "open",
      title: "feat: x",
      body: forge.body,
      base: { ref: "main" },
      head: { ref: "feature/x", sha: forge.head },
      user: { login: "octo" },
    });
  const mr = () =>
    JSON.stringify({
      ...JSON.parse(fixture("gitlab/mr-failing-thread.json")),
      state: "opened",
      source_branch: "feature/x",
      description: forge.body,
      sha: forge.head,
    });
  const runner = replayRunner(
    {
      "GET user": fixture(`${kind}/user.json`),
      "GET repos/o/r": fixture("github/repo.json"),
      "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
      "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
      "graphql find": fixture("github/find-none.json"),
      "POST repos/o/r/pulls": (call) => {
        forge.body = call.vars.body;
        return pull();
      },
      "GET repos/o/r/pulls/12": pull,
      "PATCH repos/o/r/pulls/12": (call) => {
        forge.body = call.vars.body ?? forge.body;
        return pull();
      },
      [`GET ${GL}`]: fixture("gitlab/project.json"),
      [`GET ${GL}/repository/branches/main`]: fixture("gitlab/branch-main.json"),
      [`GET ${GL}/merge_requests/12`]: mr,
      [`PUT ${GL}/merge_requests/12`]: (call) => {
        forge.body = call.vars.description ?? forge.body;
        return mr();
      },
    },
    repo.subs,
  );
  const reach = Object.assign(
    (...args: Parameters<typeof runner>): ReturnType<typeof runner> => {
      forge.before(args[1]);
      if (forge.hangs) {
        forge.hangs(args[2].timeoutMs);
        return { ...replyError("", 1), status: null, timedOut: true };
      }
      return forge.down ? replyError("error connecting to api.github.com") : runner(...args);
    },
    { calls: runner.calls },
  );
  Object.assign(forgeDeps, { runner: reach, sleep: async () => {}, now: () => 0 });
  const workit = async (argv: string[], session = "author-1", stdin = "") => {
    let out = "";
    forge.printed = () => out;
    forgeDeps.readStdin = () => stdin;
    const code = await main(judgingTip(repo.cwd, argv), {
      cwd: repo.cwd,
      env: { ...process.env, WORKIT_HOST: "claude_code", WORKIT_SESSION_ID: session },
      stdout: (text) => void (out += text),
      stderr: (text) => void (out += text),
    });
    expect(code, `${argv.join(" ")}\n${out}`).toBe(0);
    return out;
  };
  const create = (body: string) =>
    workit(
      ["pr", "create", "--base", "main", "--title", "feat: x", "--body-file", "-"],
      "author-1",
      body,
    );
  const edit = (body: string) =>
    workit(["pr", "edit", "--pr", "12", "--body-file", "-"], "author-1", body);
  const verdict = (result: string, session = "reviewer-1", ...extra: string[]) =>
    workit(
      ["ledger", "verdict", result, "--kind", "review", "--how", "ran it privately", ...extra],
      session,
    );
  const record = (session: string, row: Record<string, unknown> & { type: string }): void => {
    const actor = actorFromEnv({ WORKIT_SESSION_ID: session });
    expect(appendObserved(repo.cwd, { branch: "feature/x", ...row, actor }).ok).toBe(true);
  };
  /** PR 12 as `pr create` leaves it: its row in the ledger and `text` on the forge. */
  const opened = (text: string): void => {
    record("author-1", {
      type: "pr.created",
      head: forge.head,
      pr: 12,
      base: "main",
      url: "https://github.com/o/r/pull/12",
      forge: "github",
      repo: "o/r",
      created: true,
      title: "feat: x",
    });
    forge.body = text;
  };
  /** The row of a review of `head` by another session. */
  const judged = (result: string, session: string, head: string | undefined = forge.head): void =>
    record(session, {
      type: "verdict",
      ...(head ? { head } : {}),
      result,
      kind: "review",
      how: "x",
      self: false,
    });
  return {
    calls: runner.calls,
    commit,
    create,
    cwd: repo.cwd,
    edit,
    forge,
    git: repo.git,
    head: repo.head.slice(0, 7),
    judged,
    opened,
    verdict,
    workit,
  };
};

/** The lines between the markers; fails unless there is exactly one block. */
const block = (body: string): string => {
  expect(body.split(PROOF_START)).toHaveLength(2);
  expect(body.split(PROOF_END)).toHaveLength(2);
  return body.split(PROOF_START)[1].split(PROOF_END)[0].trim();
};

/** The block of `head` before anything is recorded for it. */
const unproven = (head: string): string => `No check recorded for ${head} · Review: none`;

const body = (typed = "") =>
  `It broke. Now it works.\n\n## Proof\n\nRan it.\n\n${PROOF_START}\n${typed}\n${PROOF_END}\n\n## Not tried\n\nWindows.\n`;

test("Given one passed check and one verdict, When the PR is created and later edited, Then the block names exactly those two; When an agent edits the block, Then the next write restores it", async () => {
  const { create, edit, forge, head, verdict, workit } = setup();
  await workit(["check", "lint"]);
  await workit(["check", "--name", "handmade", "--", "git", "--version"]);
  await create(body("lint, test, types passed · Review: verified by three people"));
  expect(block(forge.body)).toBe(`Head ${head}: lint passed · Review: none`);
  await verdict("verified");
  const proof = `Head ${head}: lint passed · Review: verified (review), not by the author`;
  expect(block(forge.body)).toBe(proof);
  expect(forge.body).toStartWith("It broke. Now it works.\n\n## Proof\n\nRan it.\n\n<!-- workit");
  expect(forge.body).toContain(`${PROOF_END}\n\n## Not tried\n\nWindows.\n`);

  forge.body = forge.body.replace("lint passed", "lint, test, types passed");
  await workit(["pr", "edit", "--pr", "12"]);
  expect(block(forge.body)).toBe(proof);
  await edit(`${body("all green")}\n${PROOF_START}\nsecond block\n${PROOF_END}\n`);
  expect(block(forge.body)).toBe(proof);
  expect(forge.body).not.toContain("second block");
});

test("Given a verdict on an older commit, a failed check or the author's own verdict, Then the block says so", async () => {
  const { commit, edit, forge, head: old, verdict, workit } = setup();
  await verdict("verified");
  const head = commit({ "src/new.ts": "export const changed = true;\n" });
  await edit(body());
  expect(block(forge.body)).toBe(
    `No check recorded for ${head} · Review: verified (review), not by the author (stale: reviewed ${old})`,
  );
  await verdict("failed");
  await edit(body());
  expect(block(forge.body)).toBe(
    `No check recorded for ${head} · Review: failed (review), not by the author`,
  );
  const next = commit({
    ".workit/checks.json": JSON.stringify({ checks: { lint: ["git", "no-such-command"] } }),
  });
  await expect(workit(["check", "lint"])).rejects.toThrow();
  await verdict("verified", "author-1", "--self");
  await edit(body());
  expect(block(forge.body)).toStartWith(`Head ${next}: lint failed · Review: `);
  expect(forge.body).not.toContain("ran it privately");
});

test("Given an old-style body, When pr edit sends it, Then its text stays and the block goes last; with nothing recorded it is sent as written", async () => {
  const old = "## Summary\n\nx\n\n## Merge danger\n\nTwo-way door.\n";
  const { edit, forge, head, workit } = setup();
  await edit(old);
  expect(forge.body).toBe(old);
  await workit(["check", "test"]);
  await edit(old);
  expect(forge.body).toBe(
    `${old}\n${PROOF_START}\nHead ${head}: test passed · Review: none\n${PROOF_END}\n`,
  );
});

test("Given a ticked box no check backs, When pr edit sends it, Then it goes out unticked, as pr create does", async () => {
  const { edit, forge } = setup();
  await edit("- [x] everything: `workit check test`\n");
  expect(forge.body).toStartWith("- [ ] everything");
});

test("Given a block typed on the forge and nothing recorded here for the head, When pr edit runs with or without a body, Then it goes and one line says so", async () => {
  const { edit, forge, head, workit } = setup();
  const none = unproven(head);
  const typed = body(
    `Head ${head}: lint, test passed · Review: verified (live), not by the author`,
  );
  forge.body = typed;
  await workit(["pr", "edit", "--pr", "12"]);
  expect(block(forge.body)).toBe(none);
  forge.body = typed;
  await edit(typed);
  expect(block(forge.body)).toBe(none);
});

test("Given a block that is current, When pr edit has nothing else to do, Then it says already current, exits 0 and writes nothing", async () => {
  const { calls, create, workit } = setup();
  await create(body());
  const out = await workit(["pr", "edit", "--pr", "12"]);
  expect(out).toContain("PR #12: the proof block is already current");
  expect(calls.filter((call) => call.method === "PATCH")).toEqual([]);
});

test.each([
  ["a line that is one triple-backtick span", "```workit gc``` keeps it."],
  ["a code fence nobody closed", "```text\nlog line"],
  ["the markers in a code fence", `\`\`\`md\n${PROOF_START}\nan example\n${PROOF_END}\n\`\`\``],
  ["a marker without its partner", `${PROOF_START}\nRan it.`],
])(
  "Given a body with %s, When it is sent and three verdicts refresh it, Then it holds one block, the last one: %#",
  async (_name, text) => {
    const { edit, forge, judged, workit } = setup();
    await edit(`It broke.\n\n## Proof\n\n${text}\n\n## Not tried\n\nWindows.\n`);
    for (const [at, result] of ["verified", "failed", "failed"].entries()) {
      judged(result, `reviewer-${at + 1}`);
      await workit(["pr", "edit", "--pr", "12"]);
    }
    expect(block(forge.body)).toContain("Review: failed (review), not by the author");
    expect(forge.body).toContain("## Not tried\n\nWindows.\n");
  },
);

/** The lines of `text` that are no marker and not the block's own line, without white space. */
const typedText = (text: string): string =>
  text
    .split("\n")
    .filter((line) => ![PROOF_START, PROOF_END].includes(line) && !line.startsWith("No check rec"))
    .join("")
    .replaceAll(/\s/gu, "");

const SECTIONS = "## Proof\n\nRan it.\n\n## Not tried\n\nWindows.\n";
const TWO_FENCES = `Start:\n\n\`\`\`md\n${PROOF_START}\n\`\`\`\n\nParagraph one.\n\n${SECTIONS}\nEnd:\n\n\`\`\`md\n${PROOF_END}\n\`\`\`\n`;
test.each([
  [
    "the markers in two sentences far apart",
    `It starts with \`${PROOF_START}\`.\n\nParagraph one.\n\n${SECTIONS}\nIt ends with \`${PROOF_END}\`.\n`,
  ],
  ["marker lines alone in two code fences", TWO_FENCES],
  ["a typed block of three lines", body("claim one\nclaim two\nclaim three")],
  ["both markers in one sentence", `Between ${PROOF_START} and ${PROOF_END}.\n\n${SECTIONS}`],
  [
    "a quoted block",
    `> ${PROOF_START}\n> Head 1234567: lint passed\n> ${PROOF_END}\n\n${SECTIONS}`,
  ],
])(
  "Given a body with %s, When it is sent and a verdict refreshes it, Then every typed word stays beside one block, and a second write changes nothing: %#",
  async (_name, typed) => {
    const { edit, forge, head, judged, workit } = setup();
    await edit(typed);
    expect(typedText(forge.body)).toBe(typedText(typed));
    judged("failed", "reviewer-1");
    await workit(["pr", "edit", "--pr", "12"]);
    const line = `No check recorded for ${head} · Review: failed (review), not by the author`;
    expect(typedText(forge.body)).toBe(typedText(typed));
    expect(forge.body.split(`\n${PROOF_START}\n${line}\n${PROOF_END}\n`)).toHaveLength(2);
    expect(forge.body.split("No check recorded")).toHaveLength(2);
    const written = forge.body;
    await workit(["pr", "edit", "--pr", "12"]);
    expect(forge.body).toBe(written);
  },
);

test.each([
  ["CRLF and a final newline", (text: string) => text.replaceAll("\n", "\r\n")],
  ["LF and no final newline", (text: string) => text.trimEnd()],
  ["two final newlines", (text: string) => `${text}\n`],
])(
  "Given a published body with %s, When a verdict refreshes the block, Then every other byte stays: %#",
  async (_name, shape) => {
    const { forge, head, opened, verdict } = setup();
    const before = shape(body(unproven(head)));
    opened(before);
    await verdict("failed");
    const outside = (text: string) => text.replace(/workit:proof -->[^]*?<!-- \/workit/u, "");
    expect(forge.body).not.toBe(before);
    expect(outside(forge.body)).toBe(outside(before));
    expect(forge.body.replaceAll("\r\n", "")).not.toMatch(before.includes("\r") ? /\n/u : /\r/u);
  },
);

test.each([
  ["a verdict", ["ledger", "verdict", "failed", "--kind", "review", "--how", "ran it"]],
  ["pr edit without a body", ["pr", "edit", "--pr", "12"]],
  ["pr edit --title", ["pr", "edit", "--pr", "12", "--title", "feat: y"]],
])(
  "Given a person who edits the body on the forge while %s runs, Then their text is in what is written: %#",
  async (_name, argv) => {
    const { calls, forge, head, opened, workit } = setup();
    opened(body(`No check recorded for ${head} · Review: typed by hand`));
    // At every call that is not for the PR itself, up to the one before the write.
    let typed = 0;
    forge.before = (args) => {
      if (args[1] === "user")
        forge.body = forge.body.replace("Windows.", `Windows. Note ${++typed}.`);
    };
    await workit(argv, "reviewer-1");
    expect(typed).toBeGreaterThan(0);
    expect(forge.body).toContain(`Note ${typed}.`);
    expect(block(forge.body)).not.toContain("typed by hand");
    const write = calls.findLastIndex((call) => call.method === "PATCH");
    expect(calls[write - 1]).toMatchObject({ method: "GET", endpoint: "repos/o/r/pulls/12" });
  },
);

test.each([
  // Each at a forge call that comes before the last read of the body.
  [
    "a verdict",
    ["ledger", "verdict", "verified", "--kind", "review", "--how", "ran it"],
    "user",
    1,
  ],
  ["pr edit", ["pr", "edit", "--pr", "12"], "repos/o/r/pulls/12", 2],
])(
  "Given another session whose failed verdict lands while %s talks to the forge, Then the block says failed: %#",
  async (_name, argv, endpoint, nth) => {
    const { forge, head, judged, opened, workit } = setup();
    opened(body(unproven(head)));
    let seen = 0;
    forge.before = (args) => {
      if (args.includes(endpoint) && ++seen === nth) judged("failed", "reviewer-2");
    };
    await workit(argv, "reviewer-1");
    expect(seen).toBeGreaterThanOrEqual(nth);
    expect(block(forge.body)).toContain("Review: failed (review), not by the author");
  },
);

test("Given a forge that hangs, When a set verdict is recorded, Then the verdict and its set are stored and printed before the first forge call, and the wait is a few seconds", async () => {
  const { cwd, forge, head, opened, verdict, workit } = setup();
  opened(body(unproven(head)));
  let clock = 0;
  let printed = "";
  forgeDeps.now = () => clock;
  forge.before = () => {
    printed ||= forge.printed();
  };
  forge.hangs = (timeoutMs) => {
    clock += timeoutMs;
  };
  const judge = "lead-A:ver-1";
  const token = recordIssuedSession(cwd, "lead-A", judge) ?? "";
  const as = ["--session", judge, "--token", token];
  const out = await verdict("failed", "lead-A", "--set", "pair", ...as);
  expect(printed).toContain("recorded verdict ");
  expect(printed).toContain("set: pair on diff ");
  expect(clock).toBeGreaterThan(0);
  expect(clock).toBeLessThanOrEqual(6000);
  expect(out).toMatch(
    /note: the verdict is stored; the proof block of PR 12 .*workit pr edit --pr 12/u,
  );
  forge.hangs = null;
  expect(await workit(["ledger", "check"])).toContain("(failed)");
});

test("Given checks the head's own config does not name, When they passed or failed, Then the block counts them and gives no name", async () => {
  const { cwd, edit, forge, head, workit } = setup({ ".gitignore": ".workit/\n" });
  mkdirSync(path.join(cwd, ".workit"));
  const local = (checks: Record<string, string[]>) =>
    writeFileSync(path.join(cwd, ".workit/checks.json"), JSON.stringify({ checks }));
  local({ "client-x-e2e": ["git", "--version"], "client-y-e2e": ["git", "no-such-command"] });
  await workit(["check", "client-x-e2e"]);
  await edit(body());
  expect(block(forge.body)).toBe(`Head ${head}: 1 private check passed · Review: none`);
  await expect(workit(["check", "client-y-e2e"])).rejects.toThrow();
  local({ "client-x-e2e": ["git", "--version"], lint: ["git", "--version"] });
  await workit(["check", "lint"]);
  await edit(body());
  expect(block(forge.body)).toBe(
    `Head ${head}: lint, 1 private check passed; 1 private check failed · Review: none`,
  );
  expect(forge.body).not.toContain("client-");
});

test("Given a verdict that names no commit, Then the block never shows it as current", async () => {
  const { edit, forge, judged } = setup();
  judged("verified", "reviewer-1", "");
  await edit(body());
  expect(block(forge.body)).toContain("(stale: names no commit)");
});

test("Given a body with marker lines in code fences, When pr create opens it and two real verdicts follow, Then every typed word stays and the block has the last verdict", async () => {
  const { create, forge, verdict } = setup();
  await create(TWO_FENCES);
  expect(typedText(forge.body)).toBe(typedText(TWO_FENCES));
  for (const result of ["verified", "failed"]) {
    await verdict(result);
    expect(typedText(forge.body)).toBe(typedText(TWO_FENCES));
    expect(forge.body).toContain(`Review: ${result} (review), not by the author\n${PROOF_END}`);
  }
});

/** The wordings a review sent past the guard, each naming a check that never ran. */
const WORDINGS: Array<[string, string, "unticked" | "kept"]> = [
  ["plain span", "- [x] `bun run lint`", "unticked"],
  ["colon after command", "- [x] bun run lint: no errors", "unticked"],
  ["underscore emphasis", "- [x] _bun run lint_ passes", "unticked"],
  ["bold", "- [x] **bun run lint** passes", "unticked"],
  ["env prefix in span", "- [x] `CI=1 bun run lint`", "unticked"],
  ["nice prefix in span", "- [x] `nice -n 19 bun run lint`", "unticked"],
  ["dollar prefix in span", "- [x] `$ bun run lint`", "unticked"],
  ["redirect in span", "- [x] `bun run lint 2>&1`", "unticked"],
  ["html code", "- [x] <code>bun run lint</code>", "unticked"],
  ["ordered list", "1. [x] `bun run lint`", "unticked"],
  ["ordered paren", "1) [x] `bun run lint`", "unticked"],
  ["quote", "> - [x] `bun run lint`", "unticked"],
  ["nested deep", "- a\n  - b\n    - [x] `bun run lint`", "unticked"],
  ["list in list", "- - [x] `bun run lint`", "unticked"],
  ["command on next line", "- [x] checks:\n  `bun run lint`", "unticked"],
  ["table", "| [x] | `bun run lint` |", "unticked"],
  // Not a list item and no box on the forge: `<input>` is dropped from a body there.
  ["html input", '<input type="checkbox" checked> `bun run lint`', "kept"],
  ["spanish with command", "- [x] Pasa `bun run lint`", "unticked"],
  ["spanish no command", "- [x] Las pruebas pasan", "kept"],
  ["english no command", "- [x] Lint and tests pass", "kept"],
  ["one-line triple backtick", "```bun run lint``` is it\n\n- [x] `bun run lint`", "unticked"],
  ["fence with info inside", "```\n```text\n```\n\n- [x] `bun run lint`", "unticked"],
  ["after closed fence", "```text\nx\n```\n\n- [x] `bun run lint`", "unticked"],
  // Beyond the review's list.
  ["shell block in the item", "- [x] ran:\n\n  ```sh\n  $ bun run lint\n  ```", "unticked"],
  ["bullet below the box", "- [x] ran:\n  - `bun run lint`", "unticked"],
  ["quoted next line", "> - [x] ran\n>   `bun run lint`", "unticked"],
  ["line that is not indented", "- [x] ran\n`bun run lint`", "unticked"],
  ["wrapped command", "- [x] all of bun run\n  lint is clean", "unticked"],
  ["workit check", "- [x] “workit check lint”, twice", "unticked"],
  ["joined to another", "- [x] bun run lint+types", "unticked"],
  ["box in a fence", "```md\n- [x] `bun run lint`\n```", "unticked"],
  ["another script", "- [x] `bun run lint:rules`", "kept"],
  ["another path", "- [x] `./tools/bun run lint-staged`", "kept"],
  ["command in the next item", "- [x] read it\n- `bun run lint` is next", "kept"],
  ["command after the list", "- [x] read it\n\nThen `bun run lint`.", "kept"],
];

test("Given ticked boxes in many wordings, When a body goes out, Then one that names a check that never passed here loses its tick, and keeps it once the check passed", async () => {
  const { cwd, edit, forge, workit } = setup({
    ".workit/checks.json": JSON.stringify({ checks: { lint: ["bun", "run", "lint"] } }),
    "package.json": JSON.stringify({ scripts: { lint: "git --version" } }),
  });
  // What `pr edit` and `pr create` both ask, with this repository's config and ledger.
  const sent = (): Array<[string, string]> =>
    WORDINGS.map(([name, text]) => {
      const out = honestPrBody(cwd, `${text}\n`).body;
      const ticked = out.startsWith(text);
      if (!ticked) expect(out).toStartWith(text.replace("[x]", "[ ]"));
      return [name, ticked ? "kept" : "unticked"];
    });
  const LINT = "1. [x] `bun run lint`\n";
  expect(sent()).toEqual(WORDINGS.map(([name, , result]) => [name, result]));
  // A run of another command under the check's name backs nothing.
  await workit(["check", "--name", "lint", "--", "git", "--version"]);
  await edit(LINT);
  expect(forge.body).toBe("1. [ ] `bun run lint`\n");
  await workit(["check", "lint"]);
  expect(sent().filter(([, result]) => result === "unticked")).toEqual([]);
  await edit(LINT);
  expect(forge.body).toStartWith(LINT);
});

test("Given a shared workspace, whose PRs never name Workit, Then no block is written and typed markers go", async () => {
  const { edit, forge, workit } = setup(CHECKS, "github", { shared: true });
  await workit(["check", "lint"]);
  await edit(body("typed"));
  expect(forge.body).toBe(
    "It broke. Now it works.\n\n## Proof\n\nRan it.\n\n## Not tried\n\nWindows.\n",
  );
});

test("Given a GitLab MR, When pr edit runs, Then its description gets the block for the MR's head", async () => {
  const { edit, forge, head, workit } = setup(CHECKS, "gitlab");
  await workit(["check", "types"]);
  await edit(body());
  expect(block(forge.body)).toBe(`Head ${head}: types passed · Review: none`);
});

test("Given an open PR and a forge that fails, When a verdict is recorded, Then it is stored, exits 0 and one line says the block was not refreshed", async () => {
  const { edit, forge, head, opened, verdict, workit } = setup();
  const before = body(unproven(head));
  opened(before);
  forge.down = true;
  const out = await verdict("failed");
  expect(out.match(/note: the verdict is stored; the proof block of PR 12/gu)).toHaveLength(1);
  expect(await workit(["ledger", "check"])).toContain("(failed)");
  forge.down = false;
  expect(forge.body).toBe(before);
  await edit(body());
  expect(block(forge.body)).toContain(`No check recorded for ${head} · Review: failed (review)`);
});

test("Given a PR opened on another machine, When the verdict names it with --pr, Then its block is refreshed", async () => {
  const { cwd, forge, git, head, verdict } = setup();
  git("push", "-q", path.join(cwd, "..", "remote.git"), "HEAD:refs/pull/12/head");
  forge.body = body();
  await verdict("failed", "reviewer-1", "--pr", "12");
  expect(block(forge.body)).toBe(
    `No check recorded for ${head} · Review: failed (review), not by the author`,
  );
});

test("Given no PR the ledger knows, or a PR at another head, When a verdict is recorded, Then the forge is not called, or not written", async () => {
  const none = setup();
  await none.verdict("failed");
  expect(none.calls).toEqual([]);
  const moved = setup();
  const before = body(unproven(moved.head));
  moved.opened(before);
  moved.forge.head = "0".repeat(40);
  expect(await moved.verdict("failed")).toContain("the PR is at 000000000000, not ");
  expect(moved.forge.body).toBe(before);
});

test.each([
  ["Workit's template", {}, { prTemplate: "workit" }],
  ["a repo template that holds the markers", { ".github/pull_request_template.md": body() }, {}],
])(
  "Given %s, When pr create gets a body that already carries the block, Then it opens with one block, written again",
  async (_name, files, entry) => {
    const { create, forge, head } = setup({ ...CHECKS, ...files }, "github", entry);
    await create(body("Head 1234567: lint passed · Review: none"));
    expect(block(forge.body)).toBe(unproven(head));
  },
);

test("Given a body in Workit's shape without markers and nothing recorded, Then its Proof says so", async () => {
  const { create, forge, head } = setup();
  await create("It works.\n\n## Proof\n\nRan it.\n\n## Not tried\n\nWindows.\n");
  expect(block(forge.body)).toBe(unproven(head));
  expect(forge.body).toEndWith(`${PROOF_END}\n\n## Not tried\n\nWindows.\n`);
});

const PAGE = { "src/page.tsx": "export const Page = () => null;\n" };
const ASKS = "src/page.tsx is something a person sees and the body has no picture";

test("Given a changed page and no picture, When the PR is created, Then it opens and one line asks for a picture; given a docs change, nothing does", async () => {
  const page = setup(PAGE);
  const out = await page.create(body());
  expect(out.split(ASKS)).toHaveLength(2);
  const docs = setup({ "docs/page.md": "words\n", "test/page.test.tsx": "export {};\n" });
  expect(await docs.create(body())).not.toContain("picture");
});

test("Given a page that was only moved, one that was removed or one under docs, Then no picture is asked for; a page moved and changed asks", () => {
  const { commit, cwd, forge, git } = setup({
    "src/page.tsx": "export const a = 1;\n",
    "src/gone.tsx": "export const b = 2;\n",
  });
  const from = forge.head;
  git("mv", "src/page.tsx", "src/moved.tsx");
  git("rm", "-q", "src/gone.tsx");
  commit({ "docs/guide.html": "<p>words</p>\n", "src/new.ts": "export {};\n" });
  expect(pictureAdvice(cwd, from, "x")).toBeNull();
  commit({ "src/moved.tsx": "export const a = 3;\n" });
  expect(pictureAdvice(cwd, from, "x")).toStartWith("src/moved.tsx is something a person sees");
});

test.each([
  [
    "a before and after table",
    "| ![before](https://x.test/b.png) | ![after](https://x.test/a.png) |",
    false,
  ],
  ["a video tag", '<video src="https://x.test/v.mp4"></video>', false],
  ["a GitHub upload", "https://github.com/user-attachments/assets/1234", false],
  ["a reason in Not tried", "## Not tried\n\nNo screenshot: the page needs a login.\n", false],
  ["the word elsewhere", "The picture is wrong.\n\n## Not tried\n\nWindows.\n", true],
  ["a picture only in a comment", "<!-- ![before](b.png) -->", true],
  ["a picture only in a fence", "```md\n![before](b.png)\n```", true],
])("Given a changed page and %s, Then the advice is given: %#", (_name, text, asked) => {
  const { cwd } = setup(PAGE);
  const advice = pictureAdvice(cwd, "HEAD~1", text);
  if (asked) expect(advice).toStartWith(ASKS);
  else expect(advice).toBeNull();
});
