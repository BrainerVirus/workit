// #1057 step 10 (absorbs #330): `workit sessions link <id>` ties a session to
// an issue in threads.db (inferred from its branch, or `--issue`), and
// `workit sessions time <id>` drafts the time spent from the session's
// activity, logging it through a fake `ytrack work-item add` only with --log
// and the user's yes from the host's prompt (the YouTrack write gate), once.
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { inlineAskFor } from "@/packages/workit-core/src/approvals/inline";
import { INLINE_TICKET_ENV, recordInlineAsk } from "@/packages/workit-core/src/approvals/store";

const FIXTURE = path.resolve(import.meta.dir, "../fixtures/index-db/claude-projects");
const SESSION = "33333333-3333-4333-8333-333333333333";
const PLAIN = "22222222-2222-4222-8222-222222222222";

const dirs: string[] = [];
// The approvals store and `youtrack.writes` read the process env, as the CLI does.
const SAVED = ["WORKIT_STATE_DIR", "WORKIT_CONFIG", "WORKIT_YOUTRACK_CONFIG"].map(
  (key) => [key, process.env[key]] as const,
);
afterEach(() => {
  for (const [key, value] of SAVED)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const line = (timestamp: string, type: "user" | "assistant") =>
  JSON.stringify({
    parentUuid: null,
    isSidechain: false,
    cwd: "/home/dev/app",
    sessionId: SESSION,
    gitBranch: "feature/APP-123-x",
    timestamp,
    type,
    message:
      type === "user"
        ? { role: "user", content: "go" }
        : {
            id: `msg_${timestamp}`,
            type: "message",
            role: "assistant",
            model: "claude-opus-5-5",
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 1, output_tokens: 1 },
          },
  });

/** A fake ytrack that appends each argv to calls.log and prints a work item. */
const STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$(dirname "$0")/calls.log"
printf '{"id":"4-21","date":1764979200000,"duration":{"minutes":8}}'
`;

const setup = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-sessions-link-"));
  dirs.push(root);
  const projects = path.join(root, "projects");
  cpSync(FIXTURE, projects, { recursive: true });
  mkdirSync(path.join(projects, "-home-dev-app"));
  // Gaps: 10 min (capped at 5), 2 min, 30 s: 7.5 active minutes over 12.5 wall minutes.
  writeFileSync(
    path.join(projects, "-home-dev-app", `${SESSION}.jsonl`),
    [
      line("2026-12-03T09:00:00.000Z", "user"),
      line("2026-12-03T09:10:00.000Z", "assistant"),
      line("2026-12-03T09:12:00.000Z", "user"),
      line("2026-12-03T09:12:30.000Z", "assistant"),
    ].join("\n") + "\n",
  );
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "ytrack"), STUB);
  chmodSync(path.join(bin, "ytrack"), 0o755);
  process.env.WORKIT_STATE_DIR = path.join(root, "state");
  // An empty config dir: youtrack.writes reads as ask, the default.
  mkdirSync(path.join(root, "config"));
  process.env.WORKIT_CONFIG = path.join(root, "config");
  process.env.WORKIT_YOUTRACK_CONFIG = path.join(root, "no-youtrack.json");
  return {
    root,
    calls: path.join(bin, "calls.log"),
    env: {
      ...process.env,
      WORKIT_STATE_DIR: path.join(root, "state"),
      WORKIT_CLAUDE_PROJECTS_DIR: projects,
      WORKIT_CODEX_DIR: path.join(root, "no-codex"),
      WORKIT_OPENCODE_DATA_DIR: path.join(root, "no-opencode"),
      WORKIT_NO_YTRACK: "",
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    },
  };
};

const cli = async (root: string, env: NodeJS.ProcessEnv, argv: string[]) => {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    cwd: root,
    env,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr };
};

const data = (stdout: string): unknown => (JSON.parse(stdout) as { data: unknown }).data;

type Linked = { session: { host: string; id: string }; issue: string; source: string };
type Draft = {
  issue: string | null;
  issueSource: string | null;
  minutes: number;
  activeMs: number;
  wallMs: number;
  gapCapMs: number;
  estimate: true;
  day: string;
};
type Timed = { draft: Draft; logged: { remoteId: string | null } | null; spawned: boolean };

test("Given a session on branch feature/APP-123-x, When `sessions link <id>` runs, Then it links APP-123 inferred from the branch, and `--issue` overrides it", async () => {
  const { root, env } = setup();
  const inferred = await cli(root, env, ["sessions", "link", "3333", "--json"]);
  expect(inferred.stderr).toBe("");
  expect(inferred.code).toBe(0);
  expect(data(inferred.stdout) as Linked).toMatchObject({
    session: { host: "claude-code", id: SESSION },
    issue: "APP-123",
    source: "branch",
  });

  const manual = await cli(root, env, ["sessions", "link", "3333", "--issue", "OPS-77", "--json"]);
  expect(manual.code).toBe(0);
  expect(data(manual.stdout) as Linked).toMatchObject({ issue: "OPS-77", source: "manual" });

  // The link is stored: time reads it back rather than the branch's issue.
  const timed = await cli(root, env, ["sessions", "time", "3333", "--json"]);
  expect((data(timed.stdout) as Timed).draft).toMatchObject({
    issue: "OPS-77",
    issueSource: "manual",
  });

  const human = await cli(root, env, ["sessions", "link", "3333"]);
  expect(human.stdout).toContain(`APP-123`);

  const none = await cli(root, env, ["sessions", "link", PLAIN, "--json"]);
  expect(none.code).toBe(2);
  expect(none.stdout).toContain("--issue");
  const bad = await cli(root, env, ["sessions", "link", PLAIN, "--issue", "not an issue"]);
  expect(bad.code).toBe(2);
});

test("Given `sessions time <id>`, Then it prints a draft only, with gaps capped at 5 minutes and labelled an estimate, and spawns nothing", async () => {
  const { root, env, calls } = setup();
  const { code, stdout, stderr } = await cli(root, env, ["sessions", "time", "3333", "--json"]);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  const timed = data(stdout) as Timed;
  expect(timed.draft).toEqual({
    host: "claude-code",
    id: SESSION,
    issue: "APP-123",
    issueSource: "branch",
    activeMs: 450_000,
    wallMs: 750_000,
    minutes: 8,
    gapCapMs: 300_000,
    events: 4,
    day: "2026-12-03",
    estimate: true,
    log: `workit sessions time ${SESSION} --log --issue APP-123 --minutes 8 --date 2026-12-03`,
  } as Draft);
  expect(timed.logged).toBeNull();
  expect(timed.spawned).toBe(false);
  expect(existsSync(calls)).toBe(false);

  const human = await cli(root, env, ["sessions", "time", "3333"]);
  expect(human.code).toBe(0);
  expect(human.stdout).toMatch(/estimate/iu);
  expect(human.stdout).toContain("8 min");
  expect(human.stdout).toContain("APP-123");
});

const LOG = ["--log", "--issue", "APP-123", "--minutes", "8", "--date", "2026-12-03"];

/** The ticket the host's prompt hands the call after the person's yes, as the hook records it. */
const hostYes = (root: string, words: string[]): string => {
  const ask = inlineAskFor(words, root);
  expect(ask?.text).toContain("8m on 2026-12-03 on APP-123");
  return recordInlineAsk({
    kind: ask!.kind,
    argvHash: ask!.argvHash,
    contentHash: ask!.contentHash,
    host: "claude_code",
    session: null,
    agent: null,
    toolUseId: "toolu_1",
  }).ticket;
};

test("Given `--log` with no yes from the person, Then it is refused as a YouTrack write needing approval and nothing is spawned", async () => {
  const { root, env, calls } = setup();
  const unasked = await cli(root, env, ["sessions", "time", "3333", ...LOG, "--json"]);
  expect(unasked.code).toBe(3);
  expect(unasked.stdout).toContain("approval_needed");
  expect(unasked.stdout).toContain("workit approve");
  // An agent cannot hand itself a yes: a made-up ticket is refused too.
  const forged = await cli(root, { ...env, [INLINE_TICKET_ENV]: "x".repeat(32) }, [
    "sessions",
    "time",
    "3333",
    ...LOG,
    "--json",
  ]);
  expect(forged.code).toBe(3);
  expect(forged.stdout).toContain("approval_not_bound");
  // --log without the draft's values logs nothing and names the call to run.
  const bare = await cli(root, env, ["sessions", "time", "3333", "--log", "--json"]);
  expect(bare.code).toBe(2);
  expect(bare.stdout).toContain("--minutes 8 --date 2026-12-03");
  expect(existsSync(calls)).toBe(false);
});

test("Given the host's yes on the call, When it is logged, Then ytrack runs once, and logging again finds the stored remote id and spawns nothing", async () => {
  const { root, env, calls } = setup();
  const argv = ["sessions", "time", SESSION, ...LOG, "--json"];
  const first = await cli(root, { ...env, [INLINE_TICKET_ENV]: hostYes(root, argv) }, argv);
  expect(first.stderr).toBe("");
  expect(first.code).toBe(0);
  expect(data(first.stdout) as Timed).toMatchObject({
    spawned: true,
    logged: { remoteId: "4-21" },
  });
  const ran = readFileSync(calls, "utf8").trim().split("\n");
  expect(ran).toHaveLength(1);
  expect(ran[0]).toContain("work-item add APP-123 --duration 8 --date 2026-12-03");

  const again = await cli(root, { ...env, [INLINE_TICKET_ENV]: hostYes(root, argv) }, argv);
  expect(again.code).toBe(0);
  expect(data(again.stdout) as Timed).toMatchObject({
    spawned: false,
    logged: { remoteId: "4-21" },
  });
  expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(1);

  const shown = await cli(root, env, ["sessions", "time", "3333"]);
  expect(shown.stdout).toContain("4-21");
});

test("Given a session with no issue linked or inferable, When `time --log` runs without one, Then it refuses naming `sessions link` and spawns nothing", async () => {
  const { root, env, calls } = setup();
  const { code, stderr } = await cli(root, env, ["sessions", "time", PLAIN, "--log"]);
  expect(code).toBe(2);
  expect(stderr).toContain("sessions link");
  expect(existsSync(calls)).toBe(false);
});
