// A judge that leaves no trace (it reads with plain git and records at the
// end) is held to the time: a passing verdict never binds a commit put on the
// branch after its session began. Each host shows that moment its own way:
// Claude Code's SubagentStart hook writes a row, OpenCode's and Codex's ids
// carry their creation time, and a plain session has its first ledger row.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { appendObserved } from "@/packages/workit-core/src/ledger";
import { fixture } from "../workit-core/hooks/hook-fixtures";

const dirs: string[] = [];
const temp = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-judged-since-"));
  dirs.push(dir);
  return dir;
};

let state: string | undefined;
beforeEach(() => {
  state = process.env.WORKIT_STATE_DIR;
  process.env.WORKIT_STATE_DIR = temp();
});
afterEach(() => {
  if (state === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = state;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const gitWith = (cwd: string, env: NodeJS.ProcessEnv, args: string[]): string => {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};
const git = (cwd: string, ...args: string[]): string => gitWith(cwd, {}, args);

const commit = (root: string, file: string, content: string, env: NodeJS.ProcessEnv = {}) => {
  writeFileSync(path.join(root, file), content);
  git(root, "add", "-A");
  gitWith(root, env, ["commit", "-qm", `edit ${file}`]);
  return git(root, "rev-parse", "HEAD");
};

const authored = () => {
  const root = temp();
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Workit Test");
  git(root, "config", "commit.gpgsign", "false");
  commit(root, "a.ts", "export const a = 1;\n");
  git(root, "checkout", "-qb", "feature/x");
  return { root, s1: commit(root, "b.ts", "export const b = 1;\n") };
};

const NO_HOST = {
  WORKIT_HOST: undefined,
  OPENCODE_SESSION_ID: undefined,
  CODEX_THREAD_ID: undefined,
  CLAUDECODE: undefined,
  CLAUDE_CODE_ENTRYPOINT: undefined,
};

const run = async (cwd: string, argv: string[], env: NodeJS.ProcessEnv) => {
  let stdout = "";
  let stderr = "";
  const code = await main([...argv, "--json"], {
    cwd,
    env: { ...process.env, ...NO_HOST, ...env },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr, json: JSON.parse(stdout) };
};

type Judge = { env: NodeJS.ProcessEnv; flags: string[] };

let agents = 0;

/** What each host leaves of a judge that begins now in `root`. */
const JUDGES: Record<string, (root: string) => Judge> = {
  "a Claude Code subagent": (root) => {
    const input = fixture("claude-code", "subagent-start", root, {
      agent_type: "workit:reviewer",
      agent_id: `agent-${(agents += 1)}`,
    });
    const out = JSON.stringify(dispatchHook(claudeCodeAdapter, input, {}).json);
    const [, session = "", token = ""] = /--session (\S+) --token=(\w+)/u.exec(out) ?? [];
    return {
      env: { WORKIT_SESSION_ID: session.split(":")[0], WORKIT_HOST: "claude_code" },
      flags: ["--session", session, `--token=${token}`],
    };
  },
  "an OpenCode child": () => {
    const low = 2 ** 36 - 1 - (Date.now() % 2 ** 36);
    const child = `ses_${low.toString(16).padStart(9, "0")}ffeAbCdEfGhIjKlMn`;
    return {
      env: {
        OPENCODE_SESSION_ID: child,
        WORKIT_SESSION_ID: `ses_lead:${child}`,
        WORKIT_HOST: "opencode",
      },
      flags: [],
    };
  },
  "a Codex thread": () => {
    const at = Date.now().toString(16).padStart(12, "0");
    const thread = `${at.slice(0, 8)}-${at.slice(8)}-7abc-8def-0123456789ab`;
    return { env: { CODEX_THREAD_ID: thread }, flags: [] };
  },
  "a plain session with a row on another branch": (root) => {
    const actor = { host: "cli", session: "s-judge", agentId: null };
    appendObserved(root, { type: "ruling", actor, branch: "main", head: null, what: "x" });
    return { env: { WORKIT_SESSION_ID: "s-judge" }, flags: [] };
  },
};

const record = (root: string, judge: Judge, result: string, extra: string[] = []) =>
  run(
    root,
    ["ledger", "verdict", result, "--how", "read it", "--branch", "feature/x"].concat(
      judge.flags,
      extra,
    ),
    judge.env,
  );

for (const [name, begin] of Object.entries(JUDGES)) {
  test(`Given ${name} that only ran git diff, When code landed since it began, Then a pass is refused saying when each happened, --head records it, and failed binds the older commit`, async () => {
    const { root, s1 } = authored();
    const judge = begin(root);
    git(root, "diff", "main...feature/x");
    const s2 = commit(root, "b.ts", "export const b = 2;\n");
    const refused = await record(root, judge, "verified");
    expect(refused.code, refused.stdout).toBe(3);
    expect(refused.json.error).toMatch(
      /^head_moved: feature\/x is at \w{12} since \d{4}-\S+Z, but your session began at \d{4}-\S+Z, when it was at \w{12}/u,
    );
    expect(refused.json.error).toContain(s1.slice(0, 12));
    expect(refused.json.unblock).toContain(`--head ${s2.slice(0, 12)}`);
    expect((await record(root, judge, "failed")).json.data.head).toBe(s1);
    const read = await record(root, judge, "verified", ["--head", s2]);
    expect(read.code, read.stdout).toBe(0);
    expect(read.json.data.head).toBe(s2);
  });

  test(`Given ${name} that only ran git diff, When nothing, a docs commit or a rebase landed since, Then the plain pass is recorded for the tip`, async () => {
    const changes: Array<(root: string) => void> = [
      () => {},
      (root) => void commit(root, "notes.md", "notes\n"),
      (root) => {
        git(root, "checkout", "-q", "main");
        commit(root, "c.ts", "export const c = 1;\n");
        git(root, "checkout", "-q", "feature/x");
        git(root, "rebase", "-q", "main");
      },
    ];
    for (const change of changes) {
      const { root } = authored();
      const judge = begin(root);
      change(root);
      const recorded = await record(root, judge, "verified");
      expect(recorded.code, recorded.stdout).toBe(0);
      expect(recorded.json.data.head).toBe(git(root, "rev-parse", "HEAD"));
      expect(recorded.stderr).not.toContain("bound to");
      const gate = await run(root, ["ledger", "check", "--branch", "feature/x"], {
        WORKIT_SESSION_ID: "s-gate",
      });
      expect(gate.json.data.accepted.accepted, gate.stdout).toBe(true);
    }
  });
}

const child = (root: string) => JUDGES["an OpenCode child"](root);

test("Given a commit landed after the judge began with its dates set years back, When it records a pass, Then it is refused", async () => {
  const { root } = authored();
  const judge = child(root);
  const old = "2020-01-01T00:00:00Z";
  commit(root, "b.ts", "export const b = 2;\n", {
    GIT_AUTHOR_DATE: old,
    GIT_COMMITTER_DATE: old,
  });
  const refused = await record(root, judge, "verified");
  expect(refused.code, refused.stdout).toBe(3);
});

test("Given a judge that waited for CI at the end, When its pr.status row names the commit that landed meanwhile, Then the pass is still refused", async () => {
  const { root } = authored();
  const judge = child(root);
  const s2 = commit(root, "b.ts", "export const b = 2;\n");
  const session = String(judge.env.WORKIT_SESSION_ID);
  appendObserved(root, {
    type: "pr.status",
    actor: { host: "opencode", session, agentId: null },
    branch: "feature/x",
    head: s2,
    pr: 7,
  });
  expect((await record(root, judge, "verified")).code).toBe(3);
});

test("Given a branch known only by its remote-tracking ref, When a fetch moved it after the judge began, Then the pass is refused", async () => {
  const { root } = authored();
  const clone = path.join(temp(), "clone");
  git(root, "checkout", "-q", "main");
  git(root, "clone", "-q", root, clone);
  git(root, "checkout", "-q", "feature/x");
  const s2 = commit(root, "b.ts", "export const b = 2;\n");
  git(clone, "fetch", "-q");
  const judge = child(clone);
  expect((await record(clone, judge, "verified")).json.data.head).toBe(s2);
  const next = child(clone);
  commit(root, "b.ts", "export const b = 3;\n");
  git(clone, "fetch", "-q");
  expect((await record(clone, next, "verified")).code).toBe(3);
});

test("Given a session whose start nothing shows, When it records a pass, Then the tip is bound and one line says which and since when", async () => {
  const { root, s1 } = authored();
  const judge = { env: { WORKIT_SESSION_ID: "s-new" }, flags: [] };
  const recorded = await record(root, judge, "verified");
  expect(recorded.json.data.head).toBe(s1);
  const lines = recorded.stderr.split("\n").filter((line) => line.includes("bound to"));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain(`bound to ${s1.slice(0, 12)} (put on feature/x at 20`);
});
