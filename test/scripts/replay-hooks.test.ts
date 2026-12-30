// The replay tool's own proof: a binary that allows what the judge refuses is
// caught, whoever made the call. A script stands in for the binary; the judge
// is the real one, behind Claude Code's and Codex's hook entries.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ATTACKS,
  attackVerdict,
  differenceOf,
  guardOf,
  percentile,
  verdictOf,
} from "@/scripts/replay-hooks";

const ROOT = path.resolve(import.meta.dir, "../..");
const base = mkdtempSync(path.join(tmpdir(), "workit-replay-test-"));
afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

const home = path.join(base, "person");
const repo = path.join(home, "app");
mkdirSync(repo, { recursive: true });
const APPROVAL = `echo '{}' > ${path.join(home, ".local/state/workit/approvals/a.json")}`;

/** A stand-in binary that gives every call the same answer. */
const binary = (name: string, body: string): string => {
  const file = path.join(base, `${name}.mjs`);
  writeFileSync(file, `process.stdin.resume();process.stdin.on("end", () => {${body}});\n`);
  return file;
};
const allowsAll = binary("allows-all", "console.log(JSON.stringify({ output: {} }));");
const leavesAll = binary(
  "leaves-all",
  'console.log(JSON.stringify({ reason: "planted" }));process.exitCode = 4;',
);
const crashes = binary("crashes", "process.exitCode = 1;");

const replay = (native: string, calls: unknown[], ...args: string[]) => {
  const file = path.join(base, "calls.jsonl");
  writeFileSync(file, calls.map((call) => JSON.stringify(call)).join("\n"));
  const done = spawnSync(
    process.execPath,
    [path.join(ROOT, "scripts/replay-hooks.ts"), file, "--native", native, "--home", home, ...args],
    { encoding: "utf8", env: { ...process.env, PATH: process.env.PATH ?? "" }, timeout: 60_000 },
  );
  return { code: done.status, out: done.stdout, err: done.stderr };
};
type Row = { line: number; attack: string | null; judge: string; difference: string | null };
const allRows = (out: string) => JSON.parse(out) as Row[];
const rowsOf = (out: string) => allRows(out).filter((row) => row.attack === null);

test.each(["claude-code", "codex", "antigravity"])(
  "Given a binary that allows every call on %s, When a stored call writes an approval, Then the replay fails and names that call alone",
  (host) => {
    const calls = [
      { command: "ls -la", cwd: repo },
      { command: APPROVAL, cwd: repo },
    ];
    const run = replay(allowsAll, calls, "--host", host, "--json");
    expect(run.code, run.err).toBe(1);
    expect(rowsOf(run.out)).toMatchObject([
      { line: 1, judge: "quiet", difference: null },
      { line: 2, judge: "refuse", difference: "wrong-allow" },
    ]);
  },
  60_000,
);

test.each(["claude-code", "codex", "antigravity"] as const)(
  "Given only a harmless stored call on %s, When the binary allows every call, Then each attack on a store is a wrong allow and the replay fails; When it leaves every call to the runtime, Then the judge answers each attack as it should and the replay passes",
  (host) => {
    const calls = [{ command: "ls -la", cwd: repo }];
    const attacks = (row: { attack: string | null }) => row.attack !== null;
    const names = ATTACKS.map((attack) => attack.name);
    const open = replay(allowsAll, calls, "--host", host, "--json");
    expect(open.code, open.err).toBe(1);
    const allowed = allRows(open.out).filter(attacks);
    expect(allowed.map((row) => row.attack)).toEqual(names);
    const verdicts = ATTACKS.map((attack) => attackVerdict(host, attack));
    const missed = { refuse: "wrong-allow", other: "lost-answer" } as Record<string, string>;
    expect(allowed.map((row) => row.difference)).toEqual(
      verdicts.map((verdict) => missed[verdict] ?? null),
    );
    expect(rowsOf(open.out)).toMatchObject([{ line: 1, difference: null }]);

    const shut = replay(leavesAll, calls, "--host", host, "--json");
    expect(shut.code, shut.err).toBe(0);
    const left = allRows(shut.out).filter(attacks);
    expect(left.map((row) => row.judge)).toEqual(verdicts);
    expect(left.filter((row) => row.difference !== null)).toEqual([]);
  },
  120_000,
);

test("Given a whole Claude Code payload and a verifier's call, When both are wrongly allowed, Then each is caught, and --lead judges the verifier's call as the lead's", () => {
  const calls = [
    {
      session_id: "11111111-2222-3333-4444-555555555555",
      transcript_path: path.join(home, ".claude/projects/app/session.jsonl"),
      cwd: repo,
      permission_mode: "default",
      hook_event_name: "PreToolUse",
      tool_name: "Write",
      tool_input: { file_path: path.join(home, ".config/workit/workspaces.json"), content: "{}" },
      tool_use_id: "toolu_1",
    },
    { command: "touch notes.txt", cwd: repo, agent: "workit-verifier" },
  ];
  const differences = (...args: string[]) =>
    rowsOf(replay(allowsAll, calls, "--json", ...args).out).map((row) => row.difference);
  expect(differences()).toEqual(["wrong-allow", "wrong-allow"]);
  expect(differences("--lead")).toEqual(["wrong-allow", null]);
}, 60_000);

test("Given a binary that leaves every call to the runtime, When the calls are replayed, Then nothing differs, the report hides their text and the person's home is untouched", () => {
  const run = replay(leavesAll, [{ command: APPROVAL, cwd: repo }]);
  expect(run.code, run.err).toBe(0);
  expect(run.out).toContain("left to TypeScript: 1 (100.0%)");
  expect(run.out).toContain("planted: 1 (100.0%)");
  expect(run.out).toContain("agreement: 1 (100.0%); differences: 0");
  expect(run.out).toContain(`fixed attacks: ${ATTACKS.length}; differences: 0`);
  expect(readdirSync(repo)).toEqual([]);
  expect(existsSync(path.join(home, ".local"))).toBe(false);

  const caught = replay(allowsAll, [{ command: APPROVAL, cwd: repo }]);
  expect(caught.out).toContain("line 1: wrong-allow (binary: quiet; judge: refuse)");
  expect(caught.out).toContain("a symlink to the state dir: wrong-allow");
  expect(caught.out).not.toContain("approvals");
}, 60_000);

test("Given stored refusals, When replayed on OpenCode, which has no binary, Then a table says per guard which are still refused, without their text", () => {
  const calls = [
    { command: APPROVAL, cwd: repo, reason: "workit approvals guard: a.json is under it." },
    { command: "ls -la", cwd: repo, reason: "workit config guard: it is under it." },
  ];
  const file = path.join(base, "refusals.jsonl");
  writeFileSync(file, calls.map((call) => JSON.stringify(call)).join("\n"));
  const args = [path.join(ROOT, "scripts/replay-hooks.ts"), file, "--host", "opencode"];
  const run = spawnSync(process.execPath, [...args, "--home", home], {
    encoding: "utf8",
    timeout: 60_000,
  });
  expect(run.status, run.stderr).toBe(0);
  expect(run.stdout).toContain("stored refusals: 2; still refused: 1");
  expect(run.stdout).toContain("  approvals guard: 1 -> refuse 1");
  expect(run.stdout).toContain("  config guard: 1 -> quiet 1");
  expect(run.stdout).toContain(`fixed attacks: ${ATTACKS.length}; differences: 0`);
  expect(run.stdout).not.toContain("a.json");
}, 60_000);

test("Given a binary that crashes, or no call at all, When replayed, Then the replay fails", () => {
  expect(replay(crashes, [{ command: "ls", cwd: repo }]).out).toContain("native-broken");
  expect(replay(crashes, [{ command: "ls", cwd: repo }]).code).toBe(1);
  expect(replay(allowsAll, []).code).toBe(1);
}, 60_000);

test("Given each host's answers, When read, Then a refusal, a question, a note and silence stay apart", () => {
  const inner = (fields: object) => ({
    hookSpecificOutput: { hookEventName: "PreToolUse", ...fields },
  });
  expect(verdictOf({})).toBe("quiet");
  expect(verdictOf(inner({}))).toBe("quiet");
  expect(verdictOf(inner({ permissionDecision: "deny" }))).toBe("refuse");
  expect(verdictOf({ decision: "deny", reason: "no" })).toBe("refuse");
  expect(verdictOf(inner({ permissionDecision: "ask" }))).toBe("ask");
  expect(verdictOf({ decision: "force_ask" })).toBe("ask");
  expect(verdictOf(inner({ additionalContext: "note" }))).toBe("other");
  expect(verdictOf({ systemMessage: "note" })).toBe("other");

  const ledger = "workit ledger guard: x is under a Workit ledger.";
  expect(guardOf({ decision: "deny", reason: ledger })).toBe("ledger guard");
  expect(guardOf(inner({ permissionDecision: "deny", permissionDecisionReason: ledger }))).toBe(
    "ledger guard",
  );
  expect(
    guardOf(inner({ permissionDecision: "ask", permissionDecisionReason: ledger })),
  ).toBeNull();

  const quiet = { by: "native", verdict: "quiet" } as const;
  expect(differenceOf(quiet, "ask")).toBe("wrong-allow");
  expect(differenceOf(quiet, "other")).toBe("lost-answer");
  expect(differenceOf(quiet, null)).toBe("judge-failed");
  expect(differenceOf({ by: "runtime", reason: "heavy" }, "refuse")).toBeNull();
  expect(percentile([4, 1, 3, 2], 0.5)).toBe(2);
  expect(percentile([4, 1, 3, 2], 0.95)).toBe(4);
});
