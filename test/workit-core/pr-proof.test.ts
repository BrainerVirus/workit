import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { pictureAdvice } from "@/packages/workit-core/src/core/pr-proof";
import { PROOF_END, PROOF_START } from "@/packages/workit-core/src/core/pr-template";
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
// left, and nothing an agent types between the markers survives.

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

/** A pushed feature/x with three configured checks, and a forge that keeps PR 12's body. */
const setup = (kind: "github" | "gitlab" = "github", entry: Record<string, unknown> = {}) => {
  const repo = makeForgeRepo(kind);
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
  const commit = (files: Record<string, string>): string => {
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(repo.cwd, rel)), { recursive: true });
      writeFileSync(path.join(repo.cwd, rel), text);
    }
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "chore: more");
    repo.git("push", "-q", path.join(repo.root, "remote.git"), "feature/x");
    forge.head = repo.git("rev-parse", "HEAD");
    return forge.head.slice(0, 7);
  };
  const forge = { body: "", head: repo.head, down: false };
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
    (...args: Parameters<typeof runner>): ReturnType<typeof runner> =>
      forge.down ? replyError("error connecting to api.github.com") : runner(...args),
    { calls: runner.calls },
  );
  Object.assign(forgeDeps, { runner: reach, sleep: async () => {}, now: () => 0 });
  const workit = async (argv: string[], session = "author-1", stdin = "") => {
    let out = "";
    forgeDeps.readStdin = () => stdin;
    const code = await main(judgingTip(repo.cwd, argv), {
      cwd: repo.cwd,
      env: { ...process.env, WORKIT_SESSION_ID: session },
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
  return {
    calls: runner.calls,
    commit,
    create,
    cwd: repo.cwd,
    edit,
    forge,
    git: repo.git,
    verdict,
    workit,
  };
};

const CHECKS = {
  ".workit/checks.json": JSON.stringify({
    checks: { lint: ["git", "--version"], test: ["git", "--version"], types: ["git", "--version"] },
  }),
};

/** The lines between the markers; fails unless there is exactly one block. */
const block = (body: string): string => {
  expect(body.split(PROOF_START)).toHaveLength(2);
  expect(body.split(PROOF_END)).toHaveLength(2);
  return body.split(PROOF_START)[1].split(PROOF_END)[0].trim();
};

const body = (typed = "") =>
  `It broke. Now it works.\n\n## Proof\n\nRan it.\n\n${PROOF_START}\n${typed}\n${PROOF_END}\n\n## Not tried\n\nWindows.\n`;

test("Given one passed check and one verdict, When the PR is created and later edited, Then the block names exactly those two; When an agent edits the block, Then the next write restores it", async () => {
  const { commit, create, edit, forge, verdict, workit } = setup();
  const head = commit(CHECKS);
  await workit(["check", "lint"]);
  await workit(["check", "--name", "handmade", "--", "git", "--version"]);
  await create(body("lint, test, types passed · Review: verified by three people"));
  expect(block(forge.body)).toBe(`Head ${head}: lint passed · Review: none`);
  await verdict("verified");
  const proof = `Head ${head}: lint passed · Review: verified (review), not by the author`;
  expect(block(forge.body)).toBe(proof);
  expect(forge.body).toStartWith("It broke. Now it works.\n\n## Proof\n\nRan it.\n\n<!-- workit");
  expect(forge.body).toContain(`${PROOF_END}\n\n## Not tried\n\nWindows.`);

  forge.body = forge.body.replace("lint passed", "lint, test, types passed");
  await workit(["pr", "edit", "--pr", "12"]);
  expect(block(forge.body)).toBe(proof);
  await edit(`${body("all green")}\n${PROOF_START}\nsecond block\n${PROOF_END}\n`);
  expect(block(forge.body)).toBe(proof);
  expect(forge.body).not.toContain("second block");
});

test("Given a verdict on an older commit, a failed check or the author's own verdict, Then the block says so", async () => {
  const { commit, edit, forge, verdict, workit } = setup();
  const old = commit(CHECKS);
  await verdict("verified");
  const head = commit({ "src/new.ts": "export const changed = true;\n" });
  await edit(body());
  expect(block(forge.body)).toBe(
    `Head ${head}: no check recorded · Review: verified (review), not by the author (stale: reviewed ${old})`,
  );
  await verdict("failed");
  await edit(body());
  expect(block(forge.body)).toBe(
    `Head ${head}: no check recorded · Review: failed (review), not by the author`,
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
  const { commit, edit, forge, workit } = setup();
  const head = commit(CHECKS);
  await edit(old);
  expect(forge.body).toBe(old);
  await workit(["check", "test"]);
  await edit(old);
  expect(forge.body).toBe(
    `${old}\n${PROOF_START}\nHead ${head}: test passed · Review: none\n${PROOF_END}`,
  );
});

test("Given a ticked box no check backs, When pr edit sends it, Then it goes out unticked, as pr create does", async () => {
  const { commit, edit, forge } = setup();
  commit(CHECKS);
  await edit("- [x] everything: `workit check test`\n");
  expect(forge.body).toStartWith("- [ ] everything");
});

test("Given a machine whose ledger holds nothing for the head, When it edits the PR, Then the block another machine wrote stays", async () => {
  const { commit, edit, forge } = setup();
  commit(CHECKS);
  forge.body = body("Head 1234567: lint passed · Review: none");
  await edit(body("typed by hand"));
  expect(block(forge.body)).toBe("Head 1234567: lint passed · Review: none");
});

test("Given markers quoted in a code fence, Then they are text, and the block goes to the end of the Proof section", async () => {
  const { commit, edit, forge, workit } = setup();
  commit(CHECKS);
  await workit(["check", "lint"]);
  const quoted = `\`\`\`md\n${PROOF_START}\nan example\n${PROOF_END}\n\`\`\``;
  await edit(`## Proof\n\n${quoted}\n\n## Not tried\n\nWindows.\n`);
  expect(forge.body).toStartWith(`## Proof\n\n${quoted}\n\n${PROOF_START}\nHead `);
  expect(forge.body).toEndWith(`${PROOF_END}\n\n## Not tried\n\nWindows.`);
});

test("Given a shared workspace, whose PRs never name Workit, Then no block is written and typed markers go", async () => {
  const { commit, edit, forge, workit } = setup("github", { shared: true });
  commit(CHECKS);
  await workit(["check", "lint"]);
  await edit(body("typed"));
  expect(forge.body).toBe(
    "It broke. Now it works.\n\n## Proof\n\nRan it.\n\n## Not tried\n\nWindows.",
  );
});

test("Given a GitLab MR, When pr edit runs, Then its description gets the block for the MR's head", async () => {
  const { commit, edit, forge, workit } = setup("gitlab");
  const head = commit(CHECKS);
  await workit(["check", "types"]);
  await edit(body());
  expect(block(forge.body)).toBe(`Head ${head}: types passed · Review: none`);
});

test("Given an open PR and a forge that fails, When a verdict is recorded, Then it is stored, exits 0 and one line says the block was not refreshed", async () => {
  const { commit, create, edit, forge, verdict, workit } = setup();
  const head = commit(CHECKS);
  await create(body());
  const before = forge.body;
  forge.down = true;
  const out = await verdict("failed");
  expect(out.match(/note: the verdict is stored; the proof block of PR 12/gu)).toHaveLength(1);
  expect(await workit(["ledger", "check"])).toContain("(failed)");
  forge.down = false;
  expect(forge.body).toBe(before);
  await edit(body());
  expect(block(forge.body)).toContain(`Head ${head}: no check recorded · Review: failed (review)`);
});

test("Given a PR opened on another machine, When the verdict names it with --pr, Then its block is refreshed", async () => {
  const { commit, cwd, forge, git, verdict } = setup();
  const head = commit(CHECKS);
  git("push", "-q", path.join(cwd, "..", "remote.git"), "HEAD:refs/pull/12/head");
  forge.body = body();
  await verdict("failed", "reviewer-1", "--pr", "12");
  expect(block(forge.body)).toBe(
    `Head ${head}: no check recorded · Review: failed (review), not by the author`,
  );
});

test("Given no PR the ledger knows, or a PR at another head, When a verdict is recorded, Then the forge is not called, or not written", async () => {
  const none = setup();
  none.commit(CHECKS);
  await none.verdict("failed");
  expect(none.calls).toEqual([]);
  const moved = setup();
  moved.commit(CHECKS);
  await moved.create(body());
  moved.forge.head = "0".repeat(40);
  const before = moved.forge.body;
  expect(await moved.verdict("failed")).toContain("the PR is at 000000000000, not ");
  expect(moved.forge.body).toBe(before);
});

test.each([
  ["Workit's template", {}, { prTemplate: "workit" }],
  ["a repo template that holds the markers", { ".github/pull_request_template.md": body() }, {}],
])(
  "Given %s, When pr create gets a body that already carries the block, Then it opens with one block, written again",
  async (_name, files, entry) => {
    const { commit, create, forge } = setup("github", entry);
    const head = commit({ ...CHECKS, ...files });
    await create(body("Head 1234567: lint passed · Review: none"));
    expect(block(forge.body)).toBe(`Head ${head}: no check recorded · Review: none`);
  },
);

test("Given a body in Workit's shape without markers and nothing recorded, Then its Proof says so", async () => {
  const { commit, create, forge } = setup();
  const head = commit(CHECKS);
  await create("It works.\n\n## Proof\n\nRan it.\n\n## Not tried\n\nWindows.\n");
  expect(block(forge.body)).toBe(`Head ${head}: no check recorded · Review: none`);
  expect(forge.body).toEndWith(`${PROOF_END}\n\n## Not tried\n\nWindows.`);
});

const ASKS = "src/page.tsx is something a person sees and the body has no picture";

test("Given a changed page and no picture, When the PR is created, Then it opens and one line asks for a picture; given a docs change, nothing does", async () => {
  const page = setup();
  page.commit({ "src/page.tsx": "export const Page = () => null;\n" });
  const out = await page.create(body());
  expect(out.split(ASKS)).toHaveLength(2);
  const docs = setup();
  docs.commit({ "docs/page.md": "words\n", "test/page.test.tsx": "export {};\n" });
  expect(await docs.create(body())).not.toContain("picture");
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
  const { commit, cwd, git } = setup();
  commit({ "src/page.tsx": "export const Page = () => null;\n" });
  const advice = pictureAdvice(cwd, git("rev-parse", "HEAD~1"), text);
  if (asked) expect(advice).toStartWith(ASKS);
  else expect(advice).toBeNull();
});
