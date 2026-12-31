#!/usr/bin/env bun
// A trial that ships nothing (#1539): could a host's static hook entry start the compiled
// program without Node, and what does it do when the program is missing or damaged?
//
//   bun scripts/try-hooks-without-node.ts <workit-program>
//
// Claude Code starts `command` with `args` and no shell, from a program made by Bun; Codex and
// Antigravity hand one string to a shell (`sh -c`, `cmd.exe /C`). Each is done here as they do it.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { isolatedEnv } from "../test/shared/helpers/packages";

const WINDOWS = process.platform === "win32";
const program = path.resolve(process.argv[2]);
const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-try-hooks-")));
const plugin = path.join(base, "with space", "plugin");
const repo = path.join(base, "repo");
mkdirSync(repo, { recursive: true });
cpSync(path.resolve(import.meta.dir, "../packages/workit-claude-code"), plugin, {
  recursive: true,
  filter: (file) => !/[\\/]node_modules/.test(file),
});
const script = path.join(plugin, "bin", "workit-hook.mjs");
const starter = path.join(plugin, "bin", "hook");
const installed = path.join(base, WINDOWS ? "workit-program.exe" : "workit-program");
copyFileSync(program, installed);
chmodSync(installed, 0o755);
const env = {
  ...isolatedEnv(path.join(base, "home")),
  WORKIT_NATIVE: "0",
  WORKIT_CLAUDE_RUNTIME: "dist",
};
spawnSync("git", ["init", "-q", repo], { timeout: 30_000 });

// Holds the call, so that Node can still judge it when the program did not.
const SH = `#!/bin/sh
call=$(cat)
if answer=$(printf '%s' "$call" | "${installed}" "$1") 2>/dev/null && [ -n "$answer" ]; then
  printf '%s\\n' "$answer"
  exit 0
fi
printf '%s' "$call" | exec node "$1"
`;
if (WINDOWS) copyFileSync(program, `${starter}.exe`);
else writeFileSync(starter, SH, { mode: 0o755 });

const call = (command: string): string =>
  JSON.stringify({
    hook_event_name: "PreToolUse",
    session_id: "try",
    cwd: repo,
    tool_name: "Bash",
    tool_input: { command },
  });
const GUARDED = call("workit setup --yes");

type Ran = { code: number | string | null; out: string; ms: number };
const exec =
  (file: string, ...args: string[]) =>
  (input: string): Ran => {
    const began = performance.now();
    try {
      const run = Bun.spawnSync([file, ...args], {
        env,
        cwd: repo,
        stdin: Buffer.from(input),
        timeout: 60_000,
      });
      return { code: run.exitCode, out: run.stdout.toString(), ms: performance.now() - began };
    } catch (error) {
      return {
        code: String(error).split("\n")[0].slice(0, 120),
        out: "",
        ms: performance.now() - began,
      };
    }
  };
const shell =
  (line: string, cwd = repo) =>
  (input: string): Ran => {
    const began = performance.now();
    const run = spawnSync(line, {
      shell: true,
      input,
      env,
      cwd,
      encoding: "utf8",
      timeout: 60_000,
    });
    return {
      code: run.status ?? String(run.error),
      out: run.stdout,
      ms: performance.now() - began,
    };
  };

const hosts: Record<string, (input: string) => Ran> = {
  "today: node, then the program": exec("node", script),
  "Claude Code: command + args": exec(starter, script),
  "Codex: one string, absolute": shell(`"${starter}" "${script}"`),
  "Antigravity: one string, relative": shell(`"./bin/hook" "./bin/workit-hook.mjs"`, plugin),
};
const verdict = (ran: Ran): string =>
  /"permissionDecision":\s*"(?:deny|ask)"/.test(ran.out)
    ? "refused"
    : `PASSED (${ran.code}, ${ran.out.trim().slice(0, 60) || "no answer"})`;

const measure = (when: string): void => {
  console.log(`== ${when}, ${process.platform} ${process.arch}`);
  for (const [name, run] of Object.entries(hosts)) {
    if (name.startsWith("today"))
      Object.assign(env, { WORKIT_PROGRAM: "1", WORKIT_PROGRAM_BIN: installed });
    const times = (input: string): number => {
      const all = Array.from({ length: 11 }, () => run(input).ms).toSorted((a, b) => a - b);
      return Math.round(all[5]);
    };
    const said = verdict(run(GUARDED));
    console.log(`${name}: ls ${times(call("ls"))} ms, guarded ${times(GUARDED)} ms, ${said}`);
    for (const key of ["WORKIT_PROGRAM", "WORKIT_PROGRAM_BIN"]) delete env[key as keyof typeof env];
  }
};

try {
  measure("the program is there");
  if (WINDOWS) {
    writeFileSync(starter, SH);
    measure("and a script of the same name beside it");
    rmSync(starter);
    writeFileSync(`${starter}.exe`, "damaged");
    measure("the program is damaged");
    rmSync(`${starter}.exe`);
  } else {
    writeFileSync(installed, "damaged");
    measure("the program is damaged");
    rmSync(installed);
  }
  measure("the program is missing");
} finally {
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
