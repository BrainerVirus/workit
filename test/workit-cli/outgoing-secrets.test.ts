import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { releaseNotesDecision } from "@/packages/workit-core/src/git/release";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { fixture, makeForgeRepo, replayRunner } from "@/test/shared/helpers/forge-replay";

// Nothing that a verb posts holds a secret: refused before the first call. Fake gh, no network.
const BODY = "q7Rk2mXv9LpT4sWz8NbY3cHd6FgJ5aKe1QuV";
const TOKEN = `gh${"p"}_${BODY}`;

let configHome: ConfigHome;
const original = { ...forgeDeps };
const cleanups: (() => void)[] = [];
beforeAll(() => {
  configHome = useConfigHome("wk-outgoing-");
});
afterAll(() => configHome.restore());
afterEach(() => {
  Object.assign(forgeDeps, original);
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const setup = (stdin = "x") => {
  const repo = makeForgeRepo("github");
  cleanups.push(repo.cleanup);
  const runner = replayRunner(
    {
      "GET user": fixture("github/user.json"),
      "GET repos/o/r": fixture("github/repo.json"),
      "POST repos/o/r/issues": JSON.stringify({
        number: 900,
        html_url: "https://github.com/o/r/issues/900",
      }),
    },
    repo.subs,
  );
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0, readStdin: () => stdin });
  return { root: repo.cwd, runner };
};

const run = async (argv: string[], cwd: string, env: NodeJS.ProcessEnv = {}) => {
  let [stdout, stderr] = ["", ""];
  const code = await main([...argv, "--json"], {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "author-1", ...env },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stderr, all: stdout + stderr, json: () => JSON.parse(stdout) };
};

test.each([
  ["pr create --title t --body", [TOKEN]],
  ["pr create --body x --title", [`t ${TOKEN}`]],
  ["pr create --title t --body x --changelog", [`Fixed: ${TOKEN}`]],
  ["pr create --title t --body-file -", []],
  ["pr edit 7 --body-file text.md", []],
  ["pr reply 7 --thread T --body-file text.md", []],
  ["pr merge 7 --subject s --body", [TOKEN]],
  ["issue create --title t --body-file text.md", []],
  ["issue create --body-file safe.md --title", [TOKEN]],
  ["issue comment 7 --body-file -", []],
  ["issue close 7 --reason completed --comment", [TOKEN]],
  ["issue close 7 --reason completed --comment-file=text.md", []],
  ["youtrack note ABC-1 --file text.md", []],
  ["youtrack note ABC-1 --markdown", [TOKEN]],
  ["youtrack time ABC-1 --minutes 5 --text", [TOKEN]],
  ["youtrack update ABC-1 --markdown x --attach text.md", []],
  ["youtrack create --project ABC --summary s --description", [TOKEN]],
  ["git commit --allow-empty -m", [`fix: x\n\n${TOKEN}`]],
  ["git commit --allow-empty -F text.md", []],
  ["git merge -m", [TOKEN]],
  ["changelog apply --entries", [`{"Fixed":["${TOKEN}"]}`]],
  ["changelog apply --entries @text.md", []],
  ["feedback --body-file text.md --post", ["title"]],
])("Given a token in `workit %s`, Then it is refused before any call", async (line, more) => {
  const { root, runner } = setup(`one\n${TOKEN}`);
  writeFileSync(path.join(root, "text.md"), `one\ntwo\nuse ${TOKEN}\n`);
  writeFileSync(path.join(root, "safe.md"), "safe\n");
  const result = await run([...line.split(" "), ...more], root, { PWD: root });
  expect(result.code, result.all).toBe(3);
  expect(result.json().error).toMatch(
    /^secret_in_text: nothing was sent.*line \d+ \(a GitHub token\)/u,
  );
  expect(result.json().unblock).toContain("--allow-secret");
  expect(result.all).not.toContain(BODY);
  expect(runner.calls).toEqual([]);
});

test("Given an agent that passes --allow-secret, Then it is refused, with a secret or without", async () => {
  const { root, runner } = setup("safe");
  for (const flag of [["--allow-secret", "needed"], ["--allow-secret=needed"]]) {
    const argv = ["issue", "create", "--title", TOKEN, "--body-file", "-", ...flag];
    const result = await run(argv, root);
    expect([result.code, result.json().error]).toEqual([
      3,
      expect.stringContaining("only the person passes --allow-secret"),
    ]);
  }
  expect(runner.calls).toEqual([]);
});

test("Given the person at their own terminal with a reason, Then it is sent and the ledger has the reason and no secret", async () => {
  const { root, runner } = setup(`see ${TOKEN}`);
  const was = [process.stdin, process.stdout].map((stream) => ({ stream, isTTY: stream.isTTY }));
  for (const { stream } of was)
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
  try {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) =>
          !/^(?:CLAUDE|CODEX|OPENCODE|CURSOR|PI_|AI_AGENT|AGENT|WORKIT_SESSION)/u.test(name),
      ),
    );
    const { WORKIT_SESSION_ID: _, ...rest } = { WORKIT_SESSION_ID: "", ...env };
    let stdout = "";
    const code = await main(
      [
        "issue",
        "create",
        "--title",
        "t",
        "--body-file",
        "-",
        "--allow-secret",
        `a revoked one, not ${TOKEN}`,
        "--json",
      ],
      { cwd: root, env: rest, stdout: (text) => void (stdout += text), stderr: () => {} },
    );
    expect(code, stdout).toBe(0);
  } finally {
    for (const { stream, isTTY } of was)
      Object.defineProperty(stream, "isTTY", { value: isTTY, configurable: true });
  }
  expect(runner.calls.some((call) => call.method === "POST")).toBe(true);
  const ledger = readFileSync(path.join(root, ".git/workit/ledger/ledger.jsonl"), "utf8");
  expect(ledger).toContain('"type":"secret.allowed"');
  expect(ledger).toContain("a revoked one");
  expect(ledger).not.toContain(BODY);
});

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
};

/** A branch of two commits that raw git made, the first with a token, and a bare remote. */
const toPush = () => {
  const { root, runner } = setup();
  const remote = path.join(path.dirname(root), "remote.git");
  git(root, "remote", "set-url", "--push", "origin", remote);
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  git(root, "switch", "-q", "-c", "feature/raw");
  git(root, "commit", "-q", "--allow-empty", "--no-verify", "-m", `fix: a\n\nused ${TOKEN}`);
  const id = git(root, "rev-parse", "--short", "HEAD");
  git(root, "commit", "-q", "--allow-empty", "--no-verify", "-m", "fix: b");
  return { root, runner, id, sent: () => git(remote, "branch", "--list", "feature/raw") };
};

test("Given a raw commit with a token in its body, When it is pushed, Then the push is refused with the commit and the line", async () => {
  const { root, id, sent } = toPush();
  const result = await run(["git", "push", "--set-upstream"], root);
  expect(result.code, result.all).toBe(3);
  expect(result.json().error).toContain(
    `nothing was sent; the text holds a secret: the message of commit ${id} line 3 (a GitHub token)`,
  );
  expect(result.json().unblock).toMatch(/--amend.*an agent asks the user/u);
  expect(result.json().unblock).not.toContain("of your own");
  expect(result.json().unblock).toContain("someone else's rebased commit");
  expect(result.all).not.toContain(BODY);
  expect(sent()).toBe("");
  // A commit that is on the remote already is not read again.
  git(root, "update-ref", "refs/remotes/origin/there", id);
  const after = await run(["git", "push", "--set-upstream"], root);
  expect(after.code, after.all).toBe(0);
  expect(sent()).toContain("feature/raw");
});

test("Given a commit already on remote A only, When pushed to remote B, Then remote B still scans it and refuses", async () => {
  const { root, id } = toPush();
  const publicRemote = path.join(path.dirname(root), "public.git");
  git(root, "init", "-q", "--bare", publicRemote);
  git(root, "remote", "add", "public", publicRemote);
  git(root, "config", "branch.feature/raw.pushRemote", "public");
  // Remote A (`origin`) already has the commit; target remote B (`public`) does not.
  git(root, "update-ref", "refs/remotes/origin/feature/raw", id);

  const refused = await run(["git", "push", "--set-upstream"], root);
  expect(refused.code, refused.all).toBe(3);
  expect(refused.json().error).toContain(
    `nothing was sent; the text holds a secret: the message of commit ${id} line 3 (a GitHub token)`,
  );
  expect(refused.all).not.toContain(BODY);
  expect(git(publicRemote, "branch", "--list", "feature/raw")).toBe("");

  // Once the target remote (`public`) has the commit, pushing to it is allowed.
  git(root, "update-ref", "refs/remotes/public/feature/raw", id);
  const allowed = await run(["git", "push", "--set-upstream"], root);
  expect(allowed.code, allowed.all).toBe(0);
  expect(git(publicRemote, "branch", "--list", "feature/raw")).toContain("feature/raw");
});

test("Given a raw commit with a token, When `pr create --fill` reads it, Then it is refused with the commit and nothing is posted", async () => {
  const { root, runner, id } = toPush();
  git(root, "remote", "set-url", "--push", "origin", "https://github.com/o/r.git");
  const result = await run(["pr", "create", "--fill", "--base", "main"], root);
  expect(result.code, result.all).toBe(3);
  expect(result.json().error).toContain(`the message of commit ${id} line 3 (a GitHub token)`);
  expect(runner.calls.filter((call) => call.method === "POST")).toEqual([]);
});

test("Given a text that cannot be read for secrets, Then it is refused; a picture is attached with a warning", async () => {
  const { root, runner } = setup();
  writeFileSync(path.join(root, "big.md"), "a\n".repeat(2_200_000));
  writeFileSync(path.join(root, "nul.md"), `a\0${TOKEN}`);
  for (const [file, why] of [
    ["big.md", "is over 4 MB"],
    ["nul.md", "has a NUL byte"],
  ]) {
    const argv = ["issue", "create", "--title", "t", "--body-file", file];
    const result = await run(argv, root, { PWD: root });
    expect([result.code, result.json().error]).toEqual([
      3,
      `text_unread: nothing was sent; --body-file ${file} ${why}, so it cannot be read for secrets`,
    ]);
  }
  const shown = await run(
    ["youtrack", "update", "ABC-1", "--markdown", "x", "--attach", "nul.md", "--show"],
    root,
    { PWD: root },
  );
  expect(shown.stderr).toContain("--attach nul.md has a NUL byte: it was not read for secrets");
  expect(runner.calls).toEqual([]);
});

test("Given a stand-in and a password in plain words, Then it is sent, with a warning for the words", async () => {
  const { root, runner } = setup("GH_TOKEN=<token>\nthe password is hunter\n");
  const result = await run(["issue", "create", "--title", "t", "--body-file", "-"], root);
  expect(result.code, result.all).toBe(0);
  expect(result.stderr).toContain("may tell a password: --body-file (stdin) line 2");
  expect(runner.calls.some((call) => call.method === "POST")).toBe(true);
});

test("Given a changelog section with a token, Then the release notes block the release before a tag", () => {
  const { root } = setup();
  const decision = releaseNotesDecision(root, {
    version: "1.2.0",
    track: null,
    tag: "v1.2.0",
    tagPrefix: "v",
    production: "main",
    changelog: `### Fixed\n\n- the job used ${TOKEN}\n`,
  });
  expect(decision).toMatchObject({
    publish: false,
    blocked: expect.stringContaining("secret_in_text"),
  });
});
