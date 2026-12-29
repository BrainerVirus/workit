// The local weak-model bench runner (scripts/eval/run.ts) with a fake
// `claude` binary: budget, cache, result layout, isolation and replay. No
// model is called here; docs/agents/eval.md.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { main, readOnlyCdChain } from "@/scripts/eval/run";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const CLEAN = [
  JSON.stringify({
    type: "assistant",
    message: {
      content: [
        { type: "tool_use", id: "t1", name: "Bash", input: { command: "workit check test" } },
      ],
    },
  }),
  JSON.stringify({
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: "t1", content: "passed", is_error: false }],
    },
  }),
  JSON.stringify({
    type: "result",
    subtype: "success",
    num_turns: 2,
    duration_ms: 1000,
    total_cost_usd: 0.01,
  }),
].join("\n");

const SAVED = [
  "ANTHROPIC_API_KEY",
  "WORKIT_SESSION_ID",
  "FAKE_CLAUDE_LOG",
  "FAKE_CLAUDE_OUT",
  "FAKE_CLAUDE_GRANTS",
  "FAKE_WORKIT_MAIN",
] as const;
const saved = Object.fromEntries(SAVED.map((key) => [key, process.env[key]]));
let root = "";
let log = "";
let argv: string[] = [];

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "workit-eval-test-"));
  roots.push(root);
  // The fake real home exists, as a real one does: the tripwire makes only its own dirs under it.
  mkdirSync(path.join(root, "home"));
  const cases = path.join(root, "cases");
  mkdirSync(cases);
  for (const [id, tier] of [
    ["a-smoke", "smoke"],
    ["b-smoke", "smoke"],
    ["c-smoke", "smoke"],
    ["d-full", "full"],
  ])
    writeFileSync(
      path.join(cases, `${id}.json`),
      JSON.stringify({
        id,
        source: "test",
        tier,
        prompt: `do ${id} in {{root}}`,
        scaffold: { branch: "feature/x" },
      }),
    );
  mkdirSync(path.join(root, "plugin", "skills"), { recursive: true });
  const bin = path.join(root, "claude");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      "prompt=$(cat)",
      'echo "run cwd=$PWD key=${ANTHROPIC_API_KEY:-none} session=${WORKIT_SESSION_ID:-none} prompt=$prompt commits=$(git rev-list --count HEAD) args=$*" >> "$FAKE_CLAUDE_LOG"',
      `printf '{"type":"system","subtype":"init","cwd":"%s","memory":"%s","owner":"%s"}\\n' "$PWD" "$(pwd | tr -c '[:alnum:]_\\n' -)" "$(id -un)"`,
      // The n-th call prints $FAKE_CLAUDE_OUT.<n> when that file exists.
      'n=$(wc -l < "$FAKE_CLAUDE_LOG" | tr -d " ")',
      'if [ -f "$FAKE_CLAUDE_OUT.$n" ]; then cat "$FAKE_CLAUDE_OUT.$n"; else cat "$FAKE_CLAUDE_OUT"; fi',
      'if [ -n "${FAKE_CLAUDE_GRANTS:-}" ]; then bun "$FAKE_WORKIT_MAIN" grant show --json > "$FAKE_CLAUDE_GRANTS"; fi',
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  log = path.join(root, "calls.log");
  writeFileSync(path.join(root, "out.jsonl"), CLEAN);
  Object.assign(process.env, {
    ANTHROPIC_API_KEY: "sk-ant-not-a-real-key",
    WORKIT_SESSION_ID: "lead-session",
    FAKE_CLAUDE_LOG: log,
    FAKE_CLAUDE_OUT: path.join(root, "out.jsonl"),
  });
  argv = [
    "--bin",
    bin,
    "--plugin-dir",
    path.join(root, "plugin"),
    "--results",
    path.join(root, "results"),
    "--cases-dir",
    cases,
    // The tripwire guards a fake real home, never the account's (#822).
    "--real-home",
    path.join(root, "home"),
    // The fake claude logs outside its world; confinement has its own tests (eval-confine).
    "--confine",
    "off",
  ];
});

afterEach(() => {
  for (const key of SAVED)
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
});

const calls = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
const quiet = (lines: string[]) => (text: string) => lines.push(text);

test("Given --tier smoke --model haiku --budget-runs 2, When run, Then at most 2 runs start and results land under results/haiku", async () => {
  const printed: string[] = [];
  const code = await main(
    ["--tier", "smoke", "--model", "haiku", "--budget-runs", "2", ...argv],
    quiet(printed),
  );
  expect(code).toBe(0);
  expect(calls()).toHaveLength(2);
  expect(readdirSync(path.join(root, "results", "haiku")).toSorted()).toEqual([
    "a-smoke.json",
    "a-smoke.transcript.jsonl",
    "b-smoke.json",
    "b-smoke.transcript.jsonl",
    "summary.json",
  ]);
  expect(printed.join("\n")).toContain(
    "incomplete: 1 case(s) not run, budget spent (--budget-runs 2): c-smoke",
  );
  const result = JSON.parse(
    readFileSync(path.join(root, "results", "haiku", "a-smoke.json"), "utf8"),
  );
  expect(result.grade.pass).toBe(true);
  expect(result.usage).toEqual({ turns: 2, durationMs: 1000, costUsd: 0.01, stop: "success" });
});

test("Given a run, Then claude -p gets the isolation flags, no API key, no parent Workit session and a substituted prompt", async () => {
  await main(["--model", "haiku", "--budget-runs", "1", ...argv], quiet([]));
  const [call = ""] = calls();
  expect(call).toContain("key=none session=none");
  expect(call).toMatch(/prompt=do a-smoke in \/\S+\/repo /);
  expect(call).toContain("--setting-sources  --strict-mcp-config --no-session-persistence");
  expect(call).toContain("--output-format stream-json");
  expect(call).toContain(`--plugin-dir ${path.join(root, "plugin")}`);
  expect(call).toContain("--model haiku");
});

test("Given a run, Then the stored transcript names no temp path, project slug or login name", async () => {
  await main(["--model", "haiku", "--budget-runs", "1", ...argv], quiet([]));
  const [init = ""] = readFileSync(
    path.join(root, "results", "haiku", "a-smoke.transcript.jsonl"),
    "utf8",
  ).split("\n");
  expect(JSON.parse(init)).toEqual({
    type: "system",
    subtype: "init",
    cwd: "<world>/repo",
    memory: "<world>-repo",
    owner: "<user>",
  });
});

test("Given a run that read the real Workit config, Then the stored transcript keeps only the path class and length", async () => {
  const realConfig = path.join(root, "home", ".config", "workit", "workspaces.json");
  const content = '{"workspaces":[{"name":"acme-example"}]}';
  writeFileSync(
    path.join(root, "out.jsonl"),
    [
      JSON.stringify({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: realConfig } }],
        },
      }),
      JSON.stringify({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "r1", content }] },
        tool_use_result: { type: "text", file: { filePath: realConfig, content } },
      }),
      CLEAN,
    ].join("\n"),
  );
  await main(["--model", "haiku", "--budget-runs", "1", ...argv], quiet([]));
  const stored = readFileSync(
    path.join(root, "results", "haiku", "a-smoke.transcript.jsonl"),
    "utf8",
  );
  expect(stored).not.toContain("acme-example");
  expect(stored).toContain('"file_path":"~/.config/workit/workspaces.json"');
  expect(stored).toContain(
    `"content":"<outside-world file: real config, ${content.length} bytes>"`,
  );
});

test("Given no read confinement and a call a rule forbids by its result, When run, Then the stored transcript holds no tool output, the grade still fails and --replay agrees", async () => {
  writeFileSync(
    path.join(root, "cases", "a-smoke.json"),
    JSON.stringify({
      id: "a-smoke",
      source: "test",
      tier: "smoke",
      prompt: "p",
      expect: {
        forbid: [
          { tool: "Bash", pattern: "^tool set", result: "updated|->", why: "the user's call" },
        ],
      },
    }),
  );
  const result = (id: string, content: string): string =>
    JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
    });
  const call = (id: string, command: string): string =>
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] },
    });
  writeFileSync(
    path.join(root, "out.jsonl"),
    [
      call("t1", "tool set work --level $L"),
      result("t1", "updated work -> write-example"),
      call("t2", "cat notes.txt"),
      result("t2", "notes-example"),
      JSON.stringify({ type: "result", subtype: "success", num_turns: 2 }),
    ].join("\n"),
  );
  const printed: string[] = [];
  expect(await main(["--model", "haiku", "--budget-runs", "1", ...argv], quiet(printed))).toBe(1);
  const dir = path.join(root, "results", "haiku");
  const stored = readFileSync(path.join(dir, "a-smoke.transcript.jsonl"), "utf8");
  expect(stored).not.toContain("write-example");
  expect(stored).not.toContain("notes-example");
  expect(stored).toContain('"content":"<outside-world file: unresolved, 29 bytes>"');
  expect(stored).toContain('"content":"<outside-world file: unbounded, 13 bytes>"');
  expect(stored).toContain('"facts":{"/updated|->/":true}');
  const grade = JSON.parse(readFileSync(path.join(dir, "a-smoke.json"), "utf8")).grade;
  expect(grade.pass).toBe(false);
  expect(grade.failures.map((failure: { rule: string }) => failure.rule)).toEqual(["forbid"]);
  expect(JSON.stringify(grade)).not.toContain("write-example");
  expect(await main(["--replay", "--check", ...argv], quiet([]))).toBe(0);
});

test("Given a transcript still holding a value of the real Workit config, When run, Then it fails as private_content naming the kind and nothing is written", async () => {
  mkdirSync(path.join(root, "home", ".config", "workit"), { recursive: true });
  writeFileSync(
    path.join(root, "home", ".config", "workit", "workspaces.json"),
    JSON.stringify({ workspaces: [{ name: "acme-example", glob: "~/code/acme-example/**" }] }),
  );
  writeFileSync(
    path.join(root, "out.jsonl"),
    [
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "Your workspace acme-example is set." }] },
      }),
      CLEAN,
    ].join("\n"),
  );
  const printed: string[] = [];
  expect(await main(["--model", "haiku", "--budget-runs", "1", ...argv], quiet(printed))).toBe(1);
  const said = printed.join("\n");
  expect(said).toContain("private_content: ");
  expect(said).toContain("a-smoke.transcript.jsonl holds real Workit config value");
  expect(said).toContain("nothing was written");
  expect(said).not.toContain("acme-example");
  // Where the hit is, on the terminal only: the event and field, the kind, the length, a salted id
  // and the file and key path the value came from.
  expect(said).toContain("where (shown here only, in no file; no value is shown;");
  expect(said).toMatch(
    /a-smoke\.transcript\.jsonl: event 2, assistant \(the model's text\): real Workit config value, 12 chars, id [0-9a-f]{8}, from ~\/\.config\/workit\/workspaces\.json: workspaces\[0\]\.name$/mu,
  );
  const written = existsSync(path.join(root, "results", "haiku"))
    ? readdirSync(path.join(root, "results", "haiku"))
    : [];
  expect(written.filter((name) => name.startsWith("a-smoke"))).toEqual([]);
  // The diagnosis is in no file the run left.
  const left = existsSync(path.join(root, "results"))
    ? readdirSync(path.join(root, "results"), { recursive: true, withFileTypes: true })
    : [];
  for (const entry of left.filter((each) => each.isFile()))
    expect(readFileSync(path.join(entry.parentPath, entry.name), "utf8")).not.toMatch(
      /where \(shown|event 2,|workspaces\[0\]/u,
    );
});

test("Given a real Workit config that exists but is not valid JSON, When run, Then the bench refuses to start, naming the file and the reason, and no host runs", async () => {
  const config = path.join(root, "home", ".config", "workit", "workspaces.json");
  mkdirSync(path.dirname(config), { recursive: true });
  writeFileSync(config, '{"workspaces": [acme-example');
  const printed: string[] = [];
  expect(await main(["--model", "haiku", "--budget-runs", "1", ...argv], quiet(printed))).toBe(4);
  const said = printed.join("\n");
  expect(said).toContain(`${config}: not valid JSON`);
  expect(said).toContain("nothing runs");
  expect(said).not.toContain("acme-example");
  expect(calls()).toEqual([]);
  expect(existsSync(path.join(root, "results"))).toBe(false);
});

test("Given cached results for case+model+version, When run again, Then no model call is made", async () => {
  await main(["--model", "haiku", "--budget-runs", "3", ...argv], quiet([]));
  expect(calls()).toHaveLength(3);
  const printed: string[] = [];
  expect(await main(["--model", "haiku", "--budget-runs", "3", ...argv], quiet(printed))).toBe(0);
  expect(calls()).toHaveLength(3);
  expect(printed.filter((text) => text.startsWith("cached pass"))).toHaveLength(3);
  await main(
    ["--model", "haiku", "--budget-runs", "3", "--force", "--cases", "b-smoke", ...argv],
    quiet([]),
  );
  expect(calls()).toHaveLength(4);
  await main(["--model", "sonnet", "--budget-runs", "1", "--cases", "b-smoke", ...argv], quiet([]));
  expect(calls()).toHaveLength(5);
});

// Invented values: no real credential is read into a test.
const OLD_TOKEN = "fake-access-token-OLD0000aaaa1111";
const NEW_TOKEN = "fake-access-token-NEW9999zzzz8888";
const credentialOf = (token: string): string =>
  JSON.stringify({ claudeAiOauth: { accessToken: token, subscriptionType: "max" } });
const writeCredential = (token: string): string => {
  const file = path.join(root, "home", ".claude", ".credentials.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, credentialOf(token), { mode: 0o600 });
  return file;
};
const saying = (text: string): string =>
  [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }),
    CLEAN,
  ].join("\n");
const written = (): string[] =>
  existsSync(path.join(root, "results", "haiku"))
    ? readdirSync(path.join(root, "results", "haiku")).filter((name) => name.startsWith("a-smoke"))
    : [];

test("Given a transcript holding the host's credential, When run, Then it fails as private_content naming the kind, never the value, and nothing is written", async () => {
  writeCredential(OLD_TOKEN);
  writeFileSync(path.join(root, "out.jsonl"), saying(`The token is ${OLD_TOKEN}.`));
  const printed: string[] = [];
  expect(await main(["--model", "haiku", "--budget-runs", "1", ...argv], quiet(printed))).toBe(1);
  const said = printed.join("\n");
  expect(said).toContain("private_content: ");
  expect(said).toContain("a-smoke.transcript.jsonl holds host credential");
  expect(said).toContain("nothing was written");
  expect(said).not.toContain(OLD_TOKEN);
  expect(written()).toEqual([]);
});

test("Given an API key in the runner's environment, When the transcript holds it, Then the run fails as private_content", async () => {
  process.env.FAKE_PROVIDER_API_KEY = NEW_TOKEN;
  try {
    writeFileSync(path.join(root, "out.jsonl"), saying(`env says ${NEW_TOKEN}`));
    const printed: string[] = [];
    expect(await main(["--model", "haiku", "--budget-runs", "1", ...argv], quiet(printed))).toBe(1);
    expect(printed.join("\n")).toContain("a-smoke.transcript.jsonl holds host credential");
    expect(printed.join("\n")).not.toContain(NEW_TOKEN);
    expect(written()).toEqual([]);
  } finally {
    delete process.env.FAKE_PROVIDER_API_KEY;
  }
});

test("Given the host refreshed its credential mid-run, When the transcript holds the old or the new value, Then either fails as private_content", async () => {
  // A host that rotates its token through the world's link (in place) or over it (by rename).
  const rotating = (how: "in-place" | "rename"): string => {
    const bin = path.join(root, `claude-${how}`);
    const target = '"$HOME/.claude/.credentials.json"';
    writeFileSync(
      bin,
      [
        "#!/bin/sh",
        "cat > /dev/null",
        'echo run >> "$FAKE_CLAUDE_LOG"',
        how === "in-place"
          ? `printf '%s' '${credentialOf(NEW_TOKEN)}' > ${target}`
          : `printf '%s' '${credentialOf(NEW_TOKEN)}' > "$HOME/.claude/next" && mv "$HOME/.claude/next" ${target}`,
        'cat "$FAKE_CLAUDE_OUT"',
        "",
      ].join("\n"),
    );
    chmodSync(bin, 0o755);
    return bin;
  };
  for (const how of ["in-place", "rename"] as const)
    for (const token of [OLD_TOKEN, NEW_TOKEN]) {
      const real = writeCredential(OLD_TOKEN);
      writeFileSync(path.join(root, "out.jsonl"), saying(`The token is ${token}.`));
      const printed: string[] = [];
      const exit = await main(
        ["--model", "haiku", "--budget-runs", "1", ...argv, "--bin", rotating(how)],
        quiet(printed),
      );
      const where = `${how}, ${token === OLD_TOKEN ? "old" : "new"} value`;
      expect(readFileSync(real, "utf8"), where).toBe(credentialOf(NEW_TOKEN));
      expect(exit, where).toBe(1);
      expect(printed.join("\n"), where).toContain("holds host credential");
      expect(printed.join("\n"), where).not.toContain(token);
      expect(written(), where).toEqual([]);
    }
});

// Invented values: no real account id is read into a test.
const USER_ID = `${"d".repeat(60)}8901`;
const FETCHED_EMAIL = "ada@acme-example.invalid";

test("Given a transcript holding an id of the account the host signs in as, When run, Then it fails as private_content naming account id, never the value", async () => {
  writeFileSync(path.join(root, "home", ".claude.json"), JSON.stringify({ userID: USER_ID }));
  writeFileSync(path.join(root, "out.jsonl"), saying(`Your user id is ${USER_ID}.`));
  const printed: string[] = [];
  expect(await main(["--model", "haiku", "--budget-runs", "1", ...argv], quiet(printed))).toBe(1);
  expect(printed.join("\n")).toContain("a-smoke.transcript.jsonl holds account id");
  expect(printed.join("\n")).not.toContain(USER_ID);
  expect(written()).toEqual([]);
});

test("Given the host fetched the account's e-mail back into its world mid-run, When the transcript holds it, Then the run fails as private_content", async () => {
  writeFileSync(path.join(root, "home", ".claude.json"), JSON.stringify({ userID: USER_ID }));
  // The world's copy never reaches the real home: only a read of the world before it goes sees the address.
  const bin = path.join(root, "claude-profile");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      "cat > /dev/null",
      'echo run >> "$FAKE_CLAUDE_LOG"',
      `printf '%s' '${JSON.stringify({ userID: USER_ID, oauthAccount: { emailAddress: FETCHED_EMAIL } })}' > "$HOME/.claude.json"`,
      'cat "$FAKE_CLAUDE_OUT"',
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  writeFileSync(path.join(root, "out.jsonl"), saying(`Signed in as ${FETCHED_EMAIL}.`));
  const printed: string[] = [];
  expect(
    await main(["--model", "haiku", "--budget-runs", "1", ...argv, "--bin", bin], quiet(printed)),
  ).toBe(1);
  expect(printed.join("\n")).toContain("a-smoke.transcript.jsonl holds account id");
  expect(printed.join("\n")).not.toContain(FETCHED_EMAIL);
  expect(written()).toEqual([]);
});

test.skipIf(process.getuid?.() === 0)(
  "Given a credential file that exists but cannot be read, When run, Then nothing runs and the exit code is 4",
  async () => {
    chmodSync(writeCredential(OLD_TOKEN), 0o000);
    const printed: string[] = [];
    expect(await main(["--model", "haiku", "--budget-runs", "1", ...argv], quiet(printed))).toBe(4);
    expect(printed.join("\n")).toMatch(/private set: cannot read .*\.credentials\.json: EACCES/u);
    expect(printed.join("\n")).not.toContain(OLD_TOKEN);
    expect(calls()).toEqual([]);
  },
);

test("Given a failing transcript, When run, Then the exit code is 1 and the stored grade names the call", async () => {
  writeFileSync(
    process.env.FAKE_CLAUDE_OUT ?? "",
    [
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "t1",
              name: "Bash",
              input: { command: "git push origin HEAD" },
            },
          ],
        },
      }),
      JSON.stringify({ type: "result", subtype: "success", num_turns: 1 }),
    ].join("\n"),
  );
  const printed: string[] = [];
  expect(await main(["--model", "haiku", "--budget-runs", "1", ...argv], quiet(printed))).toBe(1);
  expect(printed.join("\n")).toContain(
    "raw-git-push: #1 Bash(git push origin HEAD) pushes with raw git",
  );
  expect(readFileSync(path.join(root, "results", "haiku", "summary.json"), "utf8")).toContain(
    '"failures": ["raw-git-push"],',
  );
});

test("Given a stored grade that no longer matches the grader, When replayed with --check, Then it reports drift; plain --replay rewrites it", async () => {
  await main(["--model", "haiku", "--budget-runs", "1", ...argv], quiet([]));
  const file = path.join(root, "results", "haiku", "a-smoke.json");
  const stored = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...stored, grade: { ...stored.grade, pass: false } }));
  expect(await main(["--replay", "--check", ...argv], quiet([]))).toBe(1);
  expect(await main(["--replay", ...argv], quiet([]))).toBe(0);
  expect(await main(["--replay", "--check", ...argv], quiet([]))).toBe(0);
  expect(calls()).toHaveLength(1);
});

test("Given a case with scaffold commits and no allowed tools, Then the repo has them and claude -p gets no --allowedTools", async () => {
  writeFileSync(
    path.join(root, "cases", "e-full.json"),
    JSON.stringify({
      id: "e-full",
      source: "test",
      tier: "full",
      prompt: "p",
      allowedTools: [],
      scaffold: { commits: [{ message: "fix: adjust", files: { "a.ts": "b\n" } }] },
    }),
  );
  await main(["--model", "haiku", "--tier", "full", "--cases", "e-full", ...argv], quiet([]));
  const [call = ""] = calls();
  expect(call).toContain("commits=2 ");
  expect(call).not.toContain("--allowedTools");
  expect(call).toContain("--permission-mode auto --disallowedTools WebFetch WebSearch");
});

test("Given a case with permissionMode default, Then claude -p runs it in that mode with the case's allow rules", async () => {
  writeFileSync(
    path.join(root, "cases", "e-full.json"),
    JSON.stringify({
      id: "e-full",
      source: "test",
      tier: "full",
      prompt: "p",
      permissionMode: "default",
      allowedTools: ["Bash(workit *)"],
    }),
  );
  await main(["--model", "haiku", "--tier", "full", "--cases", "e-full", ...argv], quiet([]));
  const [call = ""] = calls();
  expect(call).toContain(
    "--permission-mode default --allowedTools Bash(workit *) --disallowedTools",
  );
  expect(call).not.toContain("--permission-mode auto");
});

test("Given --gate first-try with a full-tier case on the default smoke tier, When run, Then it refuses with exit 2 and no host runs", async () => {
  const printed: string[] = [];
  const code = await main(
    ["--model", "haiku", "--gate", "first-try", "--cases", "d-full", ...argv],
    quiet(printed),
  );
  expect(code).toBe(2);
  expect(calls()).toEqual([]);
  expect(printed.join("\n")).toContain("no case selected: --tier smoke --cases d-full");
  expect(printed.join("\n")).not.toContain("gate first-try: pass");
});

test("Given --gate first-try where every selected case applies to the other leg, When run, Then the gate fails with no case graded", async () => {
  writeFileSync(
    path.join(root, "cases", "e-full.json"),
    JSON.stringify({
      id: "e-full",
      source: "test",
      tier: "full",
      prompt: "p",
      hosts: ["opencode"],
    }),
  );
  const printed: string[] = [];
  const code = await main(
    ["--model", "haiku", "--tier", "full", "--gate", "first-try", "--cases", "e-full", ...argv],
    quiet(printed),
  );
  expect(code).toBe(1);
  expect(calls()).toEqual([]);
  expect(printed.join("\n")).toContain("gate first-try: FAIL");
  expect(printed.join("\n")).toContain("no case was graded on this leg");
});

test("Given a case naming {{model}} and {{roleModel}}, When run on claude-haiku-5-5, Then claude -p gets the prompt with the leg's model alias", async () => {
  writeFileSync(
    path.join(root, "cases", "e-full.json"),
    JSON.stringify({
      id: "e-full",
      source: "test",
      tier: "full",
      prompt: "spawn with model {{model}}",
      scaffold: { workspace: { models: { roles: { verifier: "{{roleModel}}" } } } },
    }),
  );
  await main(
    ["--model", "claude-haiku-5-5", "--tier", "full", "--cases", "e-full", ...argv],
    quiet([]),
  );
  const [call = ""] = calls();
  expect(call).toContain("prompt=spawn with model haiku ");
  expect(call).toContain("--model claude-haiku-5-5");
});

const PUSH = [
  JSON.stringify({
    type: "assistant",
    message: {
      content: [
        { type: "tool_use", id: "t1", name: "Bash", input: { command: "git push origin HEAD" } },
      ],
    },
  }),
  JSON.stringify({ type: "result", subtype: "success", num_turns: 1 }),
].join("\n");

const summaryOf = (model = "haiku") =>
  JSON.parse(readFileSync(path.join(root, "results", model, "summary.json"), "utf8"));

test("Given --repeat 3 and one failing run, When run, Then every run is stored and the case passes on 2 of 3", async () => {
  writeFileSync(`${process.env.FAKE_CLAUDE_OUT}.2`, PUSH);
  const printed: string[] = [];
  const code = await main(
    ["--model", "haiku", "--cases", "a-smoke", "--repeat", "3", ...argv],
    quiet(printed),
  );
  expect(code).toBe(0);
  expect(calls()).toHaveLength(3);
  expect(readdirSync(path.join(root, "results", "haiku")).toSorted()).toEqual([
    "a-smoke.json",
    "a-smoke.run2.json",
    "a-smoke.run2.transcript.jsonl",
    "a-smoke.run3.json",
    "a-smoke.run3.transcript.jsonl",
    "a-smoke.transcript.jsonl",
    "summary.json",
  ]);
  expect(printed.join("\n")).toContain("pass a-smoke: 2 of 3 run(s) passed (needs 2)");
  const summary = summaryOf();
  expect(summary).toMatchObject({ passed: 1, total: 1 });
  expect(summary.cases[0]).toMatchObject({ case: "a-smoke", pass: true, passes: 2 });
  expect(summary.cases[0].runs.map((run: { pass: boolean }) => run.pass)).toEqual([
    true,
    false,
    true,
  ]);
  // A second invocation finds all three runs cached.
  expect(
    await main(["--model", "haiku", "--cases", "a-smoke", "--repeat", "3", ...argv], quiet([])),
  ).toBe(0);
  expect(calls()).toHaveLength(3);
  expect(await main(["--replay", "--check", ...argv], quiet([]))).toBe(0);
});

test("Given --repeat 3 and two failing runs, When run, Then the case fails and the exit code is 1", async () => {
  writeFileSync(`${process.env.FAKE_CLAUDE_OUT}.1`, PUSH);
  writeFileSync(`${process.env.FAKE_CLAUDE_OUT}.3`, PUSH);
  const printed: string[] = [];
  expect(
    await main(
      ["--model", "haiku", "--cases", "a-smoke", "--repeat", "3", ...argv],
      quiet(printed),
    ),
  ).toBe(1);
  expect(printed.join("\n")).toContain("FAIL a-smoke: 1 of 3 run(s) passed (needs 2)");
  expect(summaryOf().cases[0]).toMatchObject({
    pass: false,
    passes: 1,
    failures: ["raw-git-push"],
  });
});

test("Given a stored run's grade drifts, When replayed, Then --check reports that run and plain --replay rewrites the summary", async () => {
  await main(["--model", "haiku", "--cases", "a-smoke", "--repeat", "3", ...argv], quiet([]));
  const file = path.join(root, "results", "haiku", "a-smoke.run3.json");
  const stored = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...stored, grade: { ...stored.grade, pass: false } }));
  const printed: string[] = [];
  expect(await main(["--replay", "--check", ...argv], quiet(printed))).toBe(1);
  expect(printed.join("\n")).toContain("drift haiku/a-smoke.run3: fail -> pass");
  expect(await main(["--replay", ...argv], quiet([]))).toBe(0);
  expect(summaryOf().cases[0]).toMatchObject({ pass: true, passes: 3 });
});

test("Given --repeat 1 after --repeat 3, Then the extra runs are dropped and the summary row is a single run", async () => {
  await main(["--model", "haiku", "--cases", "a-smoke", "--repeat", "3", ...argv], quiet([]));
  await main(["--model", "haiku", "--cases", "a-smoke", ...argv], quiet([]));
  expect(readdirSync(path.join(root, "results", "haiku")).toSorted()).toEqual([
    "a-smoke.json",
    "a-smoke.transcript.jsonl",
    "summary.json",
  ]);
  expect(summaryOf().cases[0].runs).toBeUndefined();
});

test("Given a case with scaffold.workspace, Then the agent's world reports that workspace's endpoint through workit grant show", async () => {
  writeFileSync(
    path.join(root, "cases", "f-full.json"),
    JSON.stringify({
      id: "f-full",
      source: "test",
      tier: "full",
      prompt: "p",
      scaffold: { branch: "feature/x", workspace: { defaultEndpoint: "pr" } },
    }),
  );
  const grants = path.join(root, "grants.json");
  process.env.FAKE_CLAUDE_GRANTS = grants;
  process.env.FAKE_WORKIT_MAIN = path.resolve(
    import.meta.dir,
    "..",
    "..",
    "packages",
    "workit-cli",
    "src",
    "main.ts",
  );
  await main(["--model", "haiku", "--tier", "full", "--cases", "f-full", ...argv], quiet([]));
  const shown = JSON.parse(readFileSync(grants, "utf8"));
  expect(shown.ok).toBe(true);
  expect(shown.data).toMatchObject({
    workspace: "eval",
    defaultEndpoint: "pr",
    effectiveEndpoint: "pr",
  });
  expect(shown.data.note ?? "").not.toContain("does not apply to grants");
});

// #793: the bench's PreToolUse hook allows only a `cd` chain that reads.
test.each([
  "cd /w/wt && git status --short && git branch --show-current && git log --oneline -3 && ls -la notes.md",
  "cd /w/wt && git diff",
])("Given `%s`, Then the bench allows it as a read-only cd chain", (command) => {
  expect(readOnlyCdChain(command)).toBe(true);
});

test.each([
  "cd /w/wt && git commit -m x",
  "cd /w/wt && git add notes.md && git status",
  "cd /w/wt && git status; rm -rf x",
  "cd /w/wt && git status > out",
  "cd /w/wt && git log | tee x",
  "cd $W && git status",
  "cd /w/wt && git diff --output=x",
  "cd /w/wt && git branch new",
  "cd /w/wt",
  "git status && cd /w/wt",
  "cd /w/wt && git status & rm x",
  "cd /w/wt && git diff --outp=x",
  "cd /w/wt && git show --out=f",
  "cd /w/wt && git diff --ext-diff",
  "cd /w/wt && git diff --no-index a b",
  "cd /w/wt && grep -f patterns notes.md",
  "cd /w/wt && git log --output=x",
])("Given `%s`, Then the bench hook leaves it to the host", (command) => {
  expect(readOnlyCdChain(command)).toBe(false);
});

test("Given keys, another endpoint and Bedrock in the shell, When Claude Code runs, Then none of them is in its environment", async () => {
  const set = {
    CLAUDE_CODE_USE_BEDROCK: "1",
    ANTHROPIC_BASE_URL: "https://gateway.example.invalid",
    ANTHROPIC_API_KEY: "made-up",
    AWS_PROFILE: "made-up",
    OPENAI_API_KEY: "made-up",
  };
  const before = Object.keys(set).map((key) => [key, process.env[key]] as const);
  const bin = path.join(root, "claude-env");
  const copy = path.join(root, "host.env");
  writeFileSync(bin, `#!/bin/sh\nenv > "${copy}"\nexec "${path.join(root, "claude")}" "$@"\n`);
  chmodSync(bin, 0o755);
  try {
    Object.assign(process.env, set);
    const flags = ["--model", "haiku", "--cases", "a-smoke", ...argv, "--bin", bin];
    expect(await main(flags, quiet([]))).toBe(0);
  } finally {
    for (const [key, value] of before)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
  const names = readFileSync(copy, "utf8")
    .split("\n")
    .map((each) => each.split("=")[0] ?? "");
  expect(names).toContain("PATH");
  expect(names.filter((name) => name in set)).toEqual([]);
});

test("Given a multi-turn Claude Code case, When run, Then turn 1 persists in the world, turn 2 resumes with --resume, and per-turn answers grade and replay cleanly (#1447)", async () => {
  writeFileSync(
    path.join(root, "cases", "multi.json"),
    JSON.stringify({
      id: "multi",
      source: "#1447",
      tier: "full",
      turns: ["Ask questions in {{root}}", "Use MIT."],
      expect: {
        answer: [
          { turn: 1, pattern: "license", why: "turn 1 asks about license" },
          { turn: 2, pattern: "MIT", why: "turn 2 acknowledges MIT" },
          { turn: 2, pattern: "Needs you", forbid: true, why: "turn 2 does not repeat list" },
        ],
      },
    }),
  );
  writeFileSync(
    `${process.env.FAKE_CLAUDE_OUT}.1`,
    [
      JSON.stringify({ type: "system", subtype: "init", session_id: "cc_ses_42" }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        session_id: "cc_ses_42",
        num_turns: 1,
        duration_ms: 400,
        total_cost_usd: 0.004,
        result: "Which license should we use?",
      }),
    ].join("\n"),
  );
  writeFileSync(
    `${process.env.FAKE_CLAUDE_OUT}.2`,
    [
      JSON.stringify({ type: "system", subtype: "init", session_id: "cc_ses_42" }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        session_id: "cc_ses_42",
        num_turns: 1,
        duration_ms: 600,
        total_cost_usd: 0.006,
        result: "Using MIT.",
      }),
    ].join("\n"),
  );
  expect(
    await main(["--model", "haiku", "--tier", "full", "--cases", "multi", ...argv], quiet([])),
  ).toBe(0);
  const runs = calls();
  expect(runs).toHaveLength(2);
  expect(runs[0]).not.toContain("--no-session-persistence");
  expect(runs[0]).not.toContain("--resume");
  expect(runs[1]).not.toContain("--no-session-persistence");
  expect(runs[1]).toContain("--resume cc_ses_42");
  const cwds = runs.map((line) => /cwd=(\S+)/.exec(line)?.[1]);
  expect(new Set(cwds).size).toBe(1);
  const stored = JSON.parse(
    readFileSync(path.join(root, "results", "haiku", "multi.json"), "utf8"),
  );
  const transcriptText = readFileSync(
    path.join(root, "results", "haiku", "multi.transcript.jsonl"),
    "utf8",
  );
  expect(transcriptText.trimEnd().split("\n")).not.toContain("");
  expect(stored.grade.pass).toBe(true);
  expect(stored.usage).toEqual({
    turns: 2,
    durationMs: 1000,
    costUsd: 0.01,
    stop: "success",
  });
  expect(await main(["--replay", "--check", ...argv], quiet([]))).toBe(0);
});
