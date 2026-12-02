// #1020: a hook's `Retry as:` does what the denied call did. It keeps leading
// env assignments and a leading `cd` (as `--cwd`), never single-quotes a
// variable or `~` into a literal, and never splits off a step that writes the
// file the call reads. An implementer's env-prefixed `workit check --cwd <wt>`
// is one form the worktree confinement and the cwd guard both accept.
// These tests only dispatch the hook: no command is run.
import "@/test/shared/state-isolation";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { inlineCallDeny, inlineCallIn } from "@/packages/workit-core/src/approvals/inline";
import { cwdRewrite } from "@/packages/workit-core/src/hooks/cwd-normalize";
import { exitPipeGate } from "@/packages/workit-core/src/hooks/exit-pipe";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { fixture } from "@/test/workit-core/hooks/hook-fixtures";

setDefaultTimeout(60_000);

let configHome: ConfigHome;
let root: string;
let lead: string;
let wt: string;
const stateBefore = process.env.WORKIT_STATE_DIR;
const slashed = (text: string): string =>
  process.platform === "win32" ? text.replaceAll("\\", "/") : text;

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const repo = (dir: string): void => {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  for (const [key, value] of [
    ["user.name", "t"],
    ["user.email", "t@t"],
    ["commit.gpgsign", "false"],
    ["core.hooksPath", path.join(root, "no-hooks")],
  ])
    git(dir, "config", key, value);
  writeFileSync(path.join(dir, "package.json"), '{ "name": "app", "version": "1.0.0" }\n');
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "chore: base");
};

beforeAll(async () => {
  configHome = useConfigHome("wk-confine-ft-config-");
  // The long name of the temp dir where Windows has one (RUNNER~1 → runneradmin).
  root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-confine-ft-")));
  process.env.WORKIT_STATE_DIR = path.join(root, "state");
  lead = path.join(root, "app");
  repo(lead);
  const plan = path.join(root, "plan.json");
  writeFileSync(
    plan,
    JSON.stringify({
      name: "wave",
      trunk: "main",
      slices: [
        {
          id: "a",
          branch: "feature/a",
          tier: "standard",
          reason: "parallel",
          scope: ["a.ts"],
          goal: "ship a",
          acceptance: ["Given the app, When a runs, Then it works"],
          verify: ["workit check test"],
          forbidden: ["no edits outside SCOPE"],
        },
      ],
    }),
  );
  const cli = async (argv: string[]) => {
    let stdout = "";
    const code = await main(argv, {
      cwd: lead,
      env: { ...process.env, WORKIT_SESSION_ID: "lead-ft" },
      stdout: (text) => void (stdout += text),
      stderr: () => undefined,
    });
    if (code !== 0) throw new Error(`workit ${argv.join(" ")}: ${stdout}`);
    return JSON.parse(stdout).data;
  };
  await cli(["fanout", "plan", plan, "--json"]);
  wt = (await cli(["fanout", "worktree", "create", "a", "--json"])).path;
  // Commands spell paths with forward slashes, as Git Bash on Windows does (`C:/…`).
  lead = slashed(lead);
  wt = slashed(wt);
});

afterAll(() => {
  if (stateBefore === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = stateBefore;
  configHome.restore();
  rmSync(root, { recursive: true, force: true });
});

type Specific = {
  hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
};
const bash = (command: string, type: string, id: string, cwd = lead) => {
  const payload = fixture("claude-code", "pre-tool-use-write", cwd, {
    tool_name: "Bash",
    // A backslash in a test command is a shell escape; on Windows paths go with forward slashes.
    tool_input: { command: slashed(command) },
  });
  if (id) {
    payload.agent_id = id;
    payload.agent_type = type;
  }
  return (dispatchHook(claudeCodeAdapter, payload, {}).json as Specific).hookSpecificOutput;
};
const implementer = (command: string, cwd = lead) =>
  bash(command, "workit:implementer", "impl-ft", cwd);
const verdict = (out: Specific["hookSpecificOutput"]) => out?.permissionDecision ?? "allow";
const retryLine = (reason = "") => reason.split("\n").find((line) => line.startsWith("Retry as: "));
const retryOf = (command: string): string | undefined => {
  const denied = exitPipeGate(command);
  return denied?.kind === "deny" ? (denied.unblock ?? undefined) : undefined;
};

test("Given an env-prefixed exit-code call piped into tail, When exit-pipe denies it, Then the retry keeps the assignment and drops only the pipe", () => {
  expect(retryOf("JAVA_HOME=/x workit check build | tail")).toBe("JAVA_HOME=/x workit check build");
  expect(
    retryOf("JAVA_HOME=/x MAVEN_OPTS=-Xmx2g workit check --heavy -- mvn verify 2>&1 | tail -30"),
  ).toBe("JAVA_HOME=/x MAVEN_OPTS=-Xmx2g workit check --heavy -- mvn verify");
});

test("Given a --cwd or cd that names a shell variable or ~, When a hook names the retry, Then it is never a single-quoted literal", () => {
  for (const [command, retry] of [
    ['workit check test --cwd "$PWD" | tail', 'workit check test --cwd "$PWD"'],
    ["workit check --cwd $W --list | head", 'workit check --cwd "$W" --list'],
    ['workit check --cwd "${W}/a b" test | tail', 'workit check --cwd "${W}/a b" test'],
    ["cd ~/repo && workit ci wait | tail", "workit ci --cwd ~/repo wait"],
    ['cd "$W" && workit check test | tail', 'workit check --cwd "$W" test'],
  ] as const) {
    const got = retryOf(command);
    expect(got, command).toBe(retry);
    expect(got, command).not.toMatch(/'[$~]/u);
  }
  // A YouTrack write with a variable file keeps it expandable in the plain form.
  const call = inlineCallIn('workit youtrack note X-1 --file "$NOTE" | tee log');
  expect(call).toMatchObject({ plain: false, fix: 'workit youtrack note X-1 --file "$NOTE"' });
});

test("Given a cd before an env-prefixed exit-code call, When exit-pipe names the retry, Then the cd becomes --cwd, unless an assignment's value reads the cwd", () => {
  expect(retryOf("cd /r && PATH=/bun:$PATH workit check test | tail")).toBe(
    "PATH=/bun:$PATH workit check --cwd /r test",
  );
  expect(retryOf("cd /r && CI=1 workit ci wait | tail")).toBe("CI=1 workit ci --cwd /r wait");
  for (const env of ["CFG=x.json", "CFG=./x", "D=$PWD"])
    expect(retryOf(`cd /r && ${env} workit check test | tail`), env).toBe(
      `cd /r && ${env} workit check test`,
    );
});

test("Given a cd-wrapped YouTrack write with a relative file, When it is denied, Then the plain call carries the cd dir as --cwd", () => {
  const call = inlineCallIn("cd /repo && workit youtrack note X-1 --file docs/x.md");
  expect(call).toMatchObject({
    plain: false,
    fix: "workit youtrack --cwd /repo note X-1 --file docs/x.md",
  });
  // The fix is itself plain and runs in /repo, where docs/x.md resolves.
  const fix = call?.plain === false ? call.fix : "";
  expect(inlineCallIn(fix)).toMatchObject({ plain: true, cwd: "/repo" });
  expect(
    inlineCallIn("cd /repo && workit youtrack note X-1 --file ../x.md --cwd sub"),
  ).toMatchObject({
    fix: "workit youtrack --cwd /repo/sub note X-1 --file ../x.md",
  });
});

test("Given a step that writes the file a YouTrack write reads, When it is denied, Then the hint names that step first and never the call alone", () => {
  for (const command of [
    "cat > $F <<EOF\nhi\nEOF\nworkit youtrack note X-1 --file $F",
    "cat > /tmp/n.md <<'EOF'\nhi\nEOF\nworkit youtrack note X-1 --file /tmp/n.md",
    "echo hi | tee /tmp/n.md && workit youtrack note X-1 --file=/tmp/n.md",
  ]) {
    const call = inlineCallIn(command);
    expect(call?.plain, command).toBe(false);
    const fix = call?.plain === false ? call.fix : "";
    const [first, consumer] = fix.split("\n");
    expect(consumer, command).toStartWith("workit youtrack note X-1 --file");
    expect(first, command).toMatch(/^(?:cat|echo|tee)/u);
    expect(inlineCallDeny(fix), command).toContain("run that step as its own call first, then");
  }
  // A name the command set is unset in a call of its own: its value is named, never `$F`.
  const set = inlineCallIn(
    "F=$(mktemp); cat > $F <<EOF\nhi\nEOF\nworkit youtrack note X-1 --file $F",
  );
  expect(set?.plain === false ? set.fix.split("\n")[1] : "").toBe(
    "workit youtrack note X-1 --file <path of $F>",
  );
});

test("Given an implementer running PATH=… workit check --cwd <wt> from the lead's cwd, When the confinement and cwd hooks run, Then that plain form is allowed and each retry is accepted by the other", () => {
  // Bind to the worktree first.
  expect(verdict(implementer(`touch ${wt}/a.ts`, wt))).toBe("allow");
  const plain = `PATH=/bun:$PATH workit check --cwd ${wt} test`;
  expect(verdict(implementer(plain))).toBe("allow");
  expect(
    verdict(implementer(`PATH=/bun:$PATH workit check --cwd ${wt} --name t -- bun test a.ts`)),
  ).toBe("allow");
  // Without --cwd it runs in the lead's checkout: denied, the retry is the plain --cwd form.
  const out = implementer("PATH=/bun:$PATH workit check test");
  expect(verdict(out)).toBe("deny");
  expect(retryLine(out?.permissionDecisionReason)).toBe(`Retry as: ${plain}`);
  // --cwd naming another checkout is still judged there.
  expect(verdict(implementer(`PATH=/bun:$PATH workit check --cwd ${lead} test`))).toBe("deny");
  // The cd chain the confinement used to print is accepted too, and never rewritten.
  expect(verdict(implementer(`cd ${wt} && ${plain}`))).toBe("allow");
  expect(cwdRewrite(`cd ${wt} && ${plain}`)).toBeNull();
});
