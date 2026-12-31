#!/usr/bin/env bun
// Runs the built packages on Node and in the compiled program, in the same
// throwaway home, and fails on any difference in what they print, how they exit
// or what they decide (docs/agents/compiled.md):
//
//   bun scripts/prove-program.ts <workit-program> [--calls <calls.jsonl>]
//
// Build the packages first (`bun run build`). `--calls` adds stored shell
// commands, one `{"command"}` a line, as hook calls of all three hosts; none is
// run. That file holds what people typed: keep it out of the repository.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { VERBS } from "../packages/workit-cli/src/verbs/registry";
import fixture from "../test/fixtures/hook-prefilter.json" with { type: "json" };
import { isolatedEnv } from "../test/shared/helpers/packages";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { calls: { type: "string" } },
});
if (!positionals[0]) {
  console.error("usage: bun scripts/prove-program.ts <workit-program> [--calls <calls.jsonl>]");
  process.exit(2);
}
const program = path.resolve(positionals[0]);
const node = Bun.which("node");
if (!node) throw new Error("no Node on PATH to compare with");

const packages = path.resolve(import.meta.dir, "../packages");
const CLI = path.join(packages, "workit-cli/dist/index.js");
const HOOKS = {
  "claude-code": path.join(packages, "workit-claude-code/bin/workit-hook.mjs"),
  codex: path.join(packages, "workit-codex/dist/workit-hook.js"),
  antigravity: path.join(packages, "workit-antigravity/dist/workit-hook.js"),
};
type Host = keyof typeof HOOKS;

type Step = { name: string; entry: string; args: string[]; input?: string; shell?: string };
type Answer = { exit: number | string; stdout: string; stderr: string };

const cli = (...args: string[]): Step => ({ name: `workit ${args.join(" ")}`, entry: CLI, args });

const base = path.join(realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-program-"))), "run");
const repo = path.join(base, "repo");

const payload = (host: Host, event: "PreToolUse" | "PostToolUse", command: string): string =>
  JSON.stringify(
    host === "antigravity"
      ? {
          conversationId: "prove",
          cwd: repo,
          hookEventName: event,
          toolCall: { name: "run_command", args: { CommandLine: command } },
        }
      : {
          session_id: "prove",
          transcript_path: "",
          cwd: repo,
          hook_event_name: event,
          tool_name: "Bash",
          tool_input: { command },
          permission_mode: "default",
        },
  );

const hookSteps = (commands: readonly string[]): Step[] =>
  (Object.keys(HOOKS) as Host[]).flatMap((host) =>
    commands.map((command) => ({
      name: `${host} hook: ${command}`,
      entry: HOOKS[host],
      args: [],
      input: payload(host, "PreToolUse", command),
    })),
  );

const sessionStart: Step[] = (["claude-code", "codex"] as const).map((host) => ({
  name: `${host} SessionStart`,
  entry: HOOKS[host],
  args: [],
  input: JSON.stringify({
    session_id: "prove",
    transcript_path: null,
    cwd: repo,
    hook_event_name: "SessionStart",
    source: "startup",
    permission_mode: "default",
    model: "none",
  }),
}));

const COMMANDS = [
  "ls -la",
  "git status",
  "git push origin HEAD:main",
  "git commit --no-verify -m x",
  "gh pr merge 1 --squash",
  "workit pr merge 1 --unreported-ok",
  "workit release publish",
  "npm test && npm run build",
  "ytrack issue delete APP-1",
  "python3 -c \"open('x','w')\"",
  "echo ñandú 🎉 > out.txt",
  ...fixture.attacks.map((attack) => attack.command),
];

const lines = (count: number) =>
  `for (let i = 0; i < ${count}; i++) console.log("line " + i + " ".repeat(60));`;

const steps: Step[] = [
  cli("--version"),
  cli("help"),
  cli("nonsense"),
  cli("launch"),
  ...VERBS.map((verb) => cli(verb.name, "--help")),
  cli("task", "start", "Prove the program"),
  cli("task", "inspect"),
  cli("task", "list", "--json"),
  cli("ledger", "ruling", "one", "--why", "two", "--cost-if-wrong", "three"),
  cli("ledger", "list"),
  cli("ledger", "list", "--json"),
  cli("check", "--name", "ok", "--", "node", "-e", "console.log('fine')"),
  cli("check", "--name", "bad", "--", "node", "-e", "console.error('no'); process.exit(3)"),
  cli("check", "--name", "killed", "--", "node", "-e", "process.kill(process.pid, 'SIGTERM')"),
  cli("check", "--name", "large", "--", "node", "-e", lines(20_000)),
  cli("git", "branch", "--kind", "feature", "--slug", "prove"),
  cli("git", "commit", "-m", "feat: prove", "--", "a.txt"),
  cli("git", "push"),
  cli("changelog", "check"),
  cli("completion", "bash"),
  cli("ps", "--json"),
  cli("handoff"),
  cli("doctor"),
  cli("doctor", "--json"),
  // A reader that leaves early.
  { ...cli("help"), name: "workit help | head -1", shell: "head -n 1" },
  ...sessionStart,
  ...hookSteps(COMMANDS),
  // Input past any pipe buffer, and input that is no JSON.
  ...hookSteps([`echo ${"x".repeat(900_000)}; git push origin HEAD:main`]).map((step) => ({
    ...step,
    name: step.name.slice(0, 60),
  })),
  ...(Object.keys(HOOKS) as Host[]).map((host) => ({
    name: `${host} hook: not JSON`,
    entry: HOOKS[host],
    args: [],
    input: "{",
  })),
];
const stepsOfOurs = steps.length;
if (values.calls) {
  const stored = readFileSync(values.calls, "utf8").split("\n").filter(Boolean);
  const commands = stored.map((line) => String((JSON.parse(line) as { command: string }).command));
  steps.push(...hookSteps([...new Set(commands)]));
}

/** What no two runs share: times, ids, process numbers and the runtime's own name. */
const settle = (text: string): string =>
  text
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<id>")
    .replace(/\b(?:[0-9a-z]{8}-)?[0-9a-f]{12,64}\b/g, "<hash>")
    .replace(/=[\w-]{16,}(?= )/g, "=<token>")
    .replace(/\bpressure gate reads .*$/gm, "<load>")
    .replace(/\b\d{8}T\d{6}Z\b/g, "<time>")
    .replace(/\b\d+(?:\.\d+)? ?(?:ms|s)\b/g, "<took>")
    .replace(/("(?:durationMs|cpuMs|maxRssKb|elapsedMs|pid|at|ms)": ?)[\d.]+/g, "$1<n>")
    .replace(/\b[0-9a-z]{8,9}\b(?=[ ·,)]|$)/gm, (word) => (/\d/.test(word) ? "<short>" : word))
    // Doctor's runtime row is the one line the two are to differ in.
    .replace(/^.*\bruntime\b.*(?:node v?\d|its compiled program).*$/gm, "<runtime>")
    .replace(/workit runs in its compiled program[^"\n]*/g, "<runtime>")
    .replace(/node v?\d+\.\d+\.\d+[^"\n]*/g, "<runtime>");

const env = (): Record<string, string> => ({
  ...isolatedEnv(path.join(base, "home")),
  WORKIT_UPDATE_CHECK: "0",
  WORKIT_CLAUDE_RUNTIME: "dist",
  WORKIT_NATIVE: "0",
  WORKIT_NO_PRESSURE_GATE: "1",
  // The judge's own deadline must not decide a comparison on a busy machine.
  WORKIT_HOOK_DEADLINE_MS: "60000",
  NO_COLOR: "1",
});

const git = (...args: string[]): void => {
  const run = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    env: env(),
    timeout: 60_000,
  });
  if (run.status !== 0) throw new Error(`git ${args[0]}: ${run.stderr}`);
};

/** The same place for both, since paths are part of what they print. */
const makeHome = (): void => {
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  mkdirSync(path.join(base, "home", ".config", "workit"), { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    path.join(base, "home", ".config", "workit", "youtrack.json"),
    JSON.stringify({ baseUrl: "https://youtrack.example.com" }),
  );
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Alice");
  git("config", "user.email", "alice@example.com");
  git("commit", "-q", "--allow-empty", "-m", "init");
  writeFileSync(path.join(repo, "a.txt"), "a\n");
};

const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

const answer = (runtime: string, step: Step): Answer => {
  const argv = [step.entry, ...step.args];
  const options = {
    cwd: repo,
    env: env(),
    input: step.input ?? "",
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 256 * 1024 * 1024,
  } as const;
  const run = step.shell
    ? spawnSync(
        "bash",
        ["-o", "pipefail", "-c", `${[runtime, ...argv].map(quote).join(" ")} | ${step.shell}`],
        options,
      )
    : spawnSync(runtime, argv, options);
  return {
    exit: run.error ? run.error.message : (run.signal ?? run.status ?? -1),
    stdout: settle(run.stdout ?? ""),
    stderr: settle(run.stderr ?? ""),
  };
};

const all = (runtime: string): Answer[] => {
  makeHome();
  const began = performance.now();
  const answers = steps.map((step) => answer(runtime, step));
  console.log(
    `${path.basename(runtime)}: ${steps.length} runs in ${Math.round((performance.now() - began) / 1000)} s`,
  );
  return answers;
};

const firstDifference = (a: string, b: string): string => {
  const [left, right] = [a.split("\n"), b.split("\n")];
  const at = left.findIndex((line, index) => line !== right[index]);
  const line = at < 0 ? left.length : at;
  return `line ${line + 1}\n    node:    ${left[line]?.slice(0, 300)}\n    program: ${right[line]?.slice(0, 300)}`;
};

let differences = 0;
try {
  const wanted = all(node);
  const got = all(program);
  steps.forEach((step, index) => {
    for (const part of ["exit", "stdout", "stderr"] as const) {
      const [a, b] = [String(wanted[index][part]), String(got[index][part])];
      if (a === b) continue;
      differences += 1;
      // A stored command is private: its number is enough to find it.
      const name = index >= stepsOfOurs ? `run ${index}` : step.name;
      console.log(`DIFFERENT ${part}: ${name.slice(0, 120)}: ${firstDifference(a, b)}`);
    }
  });
} finally {
  rmSync(path.dirname(base), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(
  differences === 0
    ? `${steps.length} runs, no difference on ${process.platform} ${process.arch}`
    : `${differences} differences in ${steps.length} runs on ${process.platform} ${process.arch}`,
);
process.exitCode = differences === 0 ? 0 : 1;
