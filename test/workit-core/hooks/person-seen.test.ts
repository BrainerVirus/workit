// `person.seen`: the prompt hook records when the person typed a message to a
// lead session, at most once a minute, and never a word of it.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync } from "node:fs";
import path from "node:path";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
} from "@/packages/workit-core/src/hooks/index";
import { buildHandoff, readLedger } from "@/packages/workit-core/src/ledger";
import { tempRoot } from "./hook-fixtures";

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

const repo = (store = true) => {
  const root = tempRoot("workit-person-seen-");
  roots.push(root);
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
      cwd: root,
      timeout: 30_000,
    });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  if (store) mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  return root;
};

const HOSTS = [
  { host: "claude_code", adapter: claudeCodeAdapter, file: "claude-code" },
  { host: "codex_cli", adapter: codexAdapter, file: "codex" },
] as const;
type Host = (typeof HOSTS)[number];

/** The captured UserPromptSubmit payload of `host`, with this prompt. */
const submit = (host: Host, cwd: string, prompt: string, extra: Record<string, unknown> = {}) => {
  const captured = JSON.parse(
    readFileSync(
      path.join(import.meta.dir, `../../fixtures/hooks/${host.file}/user-prompt-submit.json`),
      "utf8",
    ),
  );
  const out = dispatchHook(host.adapter, { ...captured, cwd, prompt, ...extra }, {});
  expect(out.error).toBeNull();
};
const seen = (cwd: string) => {
  const ledger = readLedger(cwd);
  if (!ledger.ok) throw new Error(ledger.error);
  return ledger.value.rows.filter((row) => row.type === "person.seen");
};

const SECRET = "please rename the zebra column";

for (const host of HOSTS) {
  test(`${host.host}: Given a typed message, When the prompt hook runs, Then one person.seen row names the session and no file keeps the text`, () => {
    const cwd = repo();
    submit(host, cwd, SECRET);
    expect(seen(cwd)).toEqual([
      expect.objectContaining({
        observer: "host_hook",
        actor: { host: host.host, session: expect.stringContaining("-session-1"), agentId: null },
      }),
    ]);
    const store = path.join(cwd, ".git", "workit");
    const files = readdirSync(store, { recursive: true, withFileTypes: true }).filter((item) =>
      item.isFile(),
    );
    for (const file of files)
      expect(readFileSync(path.join(file.parentPath, file.name), "utf8")).not.toContain("zebra");
  });

  test(`${host.host}: Given a host block, a relayed message, or a command that a program could have sent, When the prompt hook runs, Then no row`, () => {
    const cwd = repo();
    for (const prompt of [
      "<task-notification>\n<status>completed</status>\n</task-notification>",
      "[SYSTEM NOTIFICATION - NOT USER INPUT]\ndone",
      '<agent-message from="verifier">the build is broken</agent-message>',
      "<subagent_notification>\n{}\n</subagent_notification>",
      "<local-command-stdout>ok</local-command-stdout>",
      "<bash-input>git status</bash-input>",
      "<command-name>/compact</command-name>",
      "/compact",
      "/workit:ship the branch",
      "   ",
    ])
      submit(host, cwd, prompt);
    submit(host, cwd, SECRET, { agent_id: "agent-1", agent_type: "verifier" });
    expect(seen(cwd)).toEqual([]);
  });
}

test("Given a message that starts with a path or a plain tag, When the prompt hook runs, Then it counts as typed", () => {
  for (const prompt of ["/tmp/x.log has the error", "<div> is not closed"]) {
    const cwd = repo();
    submit(HOSTS[0], cwd, prompt);
    expect(seen(cwd)).toHaveLength(1);
  }
});

test("Given several messages, When they come within a minute, Then one row; another session and a later minute get their own", () => {
  const cwd = repo();
  submit(HOSTS[0], cwd, "one");
  submit(HOSTS[0], cwd, "two");
  expect(seen(cwd)).toHaveLength(1);
  submit(HOSTS[0], cwd, "three", { session_id: "other" });
  expect(seen(cwd)).toHaveLength(2);
  const hooks = path.join(cwd, ".git", "workit", "hooks");
  const ago = new Date(Date.now() - 61_000);
  for (const name of readdirSync(hooks).filter((file) => file.endsWith(".seen")))
    utimesSync(path.join(hooks, name), ago, ago);
  submit(HOSTS[0], cwd, "four");
  expect(seen(cwd)).toHaveLength(3);
});

test("Given `claude -p` or a repository Workit does not manage, When the prompt hook runs, Then nothing is written", () => {
  process.env.CLAUDE_CODE_ENTRYPOINT = "sdk-cli";
  const cwd = repo();
  submit(HOSTS[0], cwd, SECRET);
  expect(seen(cwd)).toEqual([]);
  process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
  const other = repo(false);
  submit(HOSTS[0], other, SECRET);
  expect(existsSync(path.join(other, ".git", "workit"))).toBe(false);
});

test("Given a person.seen row, When a handoff lists the recent steps, Then it is not one of them", () => {
  const cwd = repo();
  submit(HOSTS[0], cwd, SECRET);
  const brief = buildHandoff(cwd);
  expect(brief.ok && brief.value.recent).toEqual([]);
});

/** As Claude Code 2.1.358 sent it; the id is new for each paste. */
const paste = (text: string, id = "a1dc") =>
  `\n\n<pasted_content id="${id}">\n${text}\n</pasted_content id="${id}">\n`;

test.each([
  ["only a paste", paste("line one of a log")],
  ["words and a paste", `look at this${paste("line one of a log")}`],
  ["two pastes", paste("one") + paste("two", "b2ef")],
  ["a pasted host block", paste("<task-notification>\ndone\n</task-notification>")],
  ["a pasted command", paste("/compact")],
])("Given a message that is %s, Then it counts as typed", (_name, prompt) => {
  const cwd = repo();
  submit(HOSTS[0], cwd, prompt);
  expect(seen(cwd)).toHaveLength(1);
});

test("Given a background result, a relayed message or a command that has a paste in it, Then it does not count", () => {
  const cwd = repo();
  for (const prompt of [
    `<task-notification>\n${paste("done")}</task-notification>`,
    `${paste("done")}<task-notification>\ndone\n</task-notification>`,
    `[SYSTEM NOTIFICATION - NOT USER INPUT]${paste("done")}`,
    `<agent-message from="verifier">${paste("done")}</agent-message>`,
    `/loop 20m look at${paste("a log")}`,
  ])
    submit(HOSTS[0], cwd, prompt);
  submit(HOSTS[0], cwd, paste("done"), { source: "loop_wakeup" });
  submit(HOSTS[0], cwd, paste("done"), { agent_id: "agent-1", agent_type: "verifier" });
  expect(seen(cwd)).toEqual([]);
});
