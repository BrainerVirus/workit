// The compiled program (docs/agents/compiled.md): its switch, and what a hook launcher does
// when the program is damaged, blocked or stuck. A guarded command must be refused each time.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  askProgram,
  findProgram,
  PROGRAM_TARGETS,
  programFile,
  programOn,
  programPackage,
  programTarget,
  startedAt,
} from "@/packages/workit-core/src/core/program-bin.mjs";
import { readHookRuns } from "@/packages/workit-core/src/hooks/hook-runs";
import { isolatedEnv } from "@/test/shared/helpers/packages";
import { steerablePlugin } from "@/test/workit-claude-code/plugin-helpers";

const ROOT = path.resolve(import.meta.dir, "../..");
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "wk-program-bin-")));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
  // Left set, every later test file of this process refuses what it may skip (core/compiled.ts).
  delete (globalThis as { workitProgramFailed?: boolean }).workitProgramFailed;
});

test("Given the switch as it is committed, Then Linux and macOS get the program, Windows only when a person asks for it", () => {
  // Turning a system on or off is a decision of its own (docs/agents/compiled.md#turning-a-system-on).
  expect(PROGRAM_TARGETS).toEqual(["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64"]);
  for (const target of PROGRAM_TARGETS) expect(programOn({}, target), target).toBe(true);
  expect(programOn({}, "win32-x64")).toBe(false);
  expect(programOn({ WORKIT_PROGRAM: "1" }, "win32-x64")).toBe(true);
  expect(programOn({ WORKIT_PROGRAM: " off " }, "linux-x64")).toBe(false);
});

test("Given Claude Code's launcher, which can import no bundle, Then its copy of program-bin.mjs is the same file", () => {
  expect(
    readFileSync(path.join(ROOT, "packages/workit-claude-code/bin/program-bin.mjs"), "utf8"),
  ).toBe(readFileSync(path.join(ROOT, "packages/workit-core/src/core/program-bin.mjs"), "utf8"));
});

test("Given an installed program, When code of another version looks for it, Then it is passed over", () => {
  const install = path.join(scratch, "install");
  const root = path.join(install, "current/node_modules", programPackage(programTarget()));
  mkdirSync(path.join(root, "bin"), { recursive: true });
  const file = path.join(root, "bin", programFile());
  writeFileSync(file, "");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "5.1.0" }));
  const env = { WORKIT_INSTALL_ROOT: install };
  expect(findProgram("5.1.0", env)?.file).toBe(file);
  expect(findProgram("5.2.0", env)).toBeNull();
  rmSync(file);
  expect(findProgram("5.1.0", env)).toBeNull();
});

/** Programs that do not answer, as shell scripts; and what doctor is told of each. */
const BROKEN: Record<string, { body: string | null; says: RegExp; mode?: number }> = {
  absent: { body: null, says: /ENOENT/ },
  empty: { body: "", says: /ENOEXEC|gave no answer/ },
  "no program": { body: "\u007fELF and then nothing", says: /ENOEXEC|gave no answer|exited/ },
  blocked: { body: "#!/bin/sh\necho '{}'\n", says: /EACCES/, mode: 0o644 },
  "stopped by the system": { body: "#!/bin/sh\nkill -9 $$\n", says: /SIGKILL/ },
  "unable to judge": { body: "#!/bin/sh\ncat >/dev/null; exit 70\n", says: /exited 70/ },
  silent: { body: "#!/bin/sh\ncat >/dev/null\n", says: /gave no answer/ },
  "of another mind": {
    body: `#!/bin/sh\ncat >/dev/null; echo '{"result":"ok"}'\n`,
    says: /gave no answer/,
  },
  "cut off in its answer": {
    body: "#!/bin/sh\ncat >/dev/null; printf '{\"hookSpecific'\n",
    says: /gave no answer/,
  },
};

type Host = "claude-code" | "codex" | "antigravity";
const launcher = (host: Host): [string, string] =>
  host === "claude-code"
    ? ["node", path.join(steerablePlugin(), "bin/workit-hook.mjs")]
    : [process.execPath, path.join(ROOT, `packages/workit-${host}/hooks/launcher.ts`)];

const ask = (
  host: Host,
  name: string,
  env: Record<string, string>,
  command = GUARDED,
  args: string[] = [],
) => {
  const dir = path.join(scratch, `${host} ${name}`);
  const repo = path.join(dir, "repo");
  const state = path.join(dir, "state");
  mkdirSync(repo, { recursive: true });
  mkdirSync(state, { recursive: true });
  spawnSync("git", ["init", "-q", "-b", "feature/x", repo], { timeout: 30_000 });
  const [runtime, script] = launcher(host);
  const run = spawnSync(runtime, [script, ...args], {
    input: JSON.stringify(
      host === "antigravity"
        ? {
            hookEventName: "PreToolUse",
            conversationId: "s",
            workspacePaths: [repo],
            toolCall: { name: "run_command", args: { CommandLine: command, Cwd: repo } },
          }
        : {
            hook_event_name: "PreToolUse",
            session_id: "s",
            cwd: repo,
            tool_name: "Bash",
            tool_input: { command },
          },
    ),
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...isolatedEnv(path.join(dir, "home")),
      WORKIT_STATE_DIR: state,
      WORKIT_NATIVE: "0",
      WORKIT_CLAUDE_RUNTIME: "dist",
      WORKIT_PROGRAM: "1",
      ...env,
    },
  });
  const rows = readHookRuns(state).filter((row) => row.event === "program_fallback");
  return { ...run, rows };
};
/** Refused in any repository, whatever a person has granted; the other also when time runs out. */
const GUARDED = "workit setup --yes";
const LATE = "git push --force origin HEAD:main";
const REFUSED = /"(?:permissionDecision|decision)":\s*"(?:deny|ask)"/;

/** The fake programs are shell scripts; scripts/prove-program-install.ts breaks real ones on Windows. */
const posix = process.platform !== "win32";

for (const host of ["claude-code", "codex", "antigravity"] as const) {
  test.if(posix)(
    `Given ${host} and a program that does not answer, When a guarded command comes, Then Node refuses it and one line and one row say why`,
    () => {
      const wanted = ask(host, "none", { WORKIT_PROGRAM: "0" });
      expect(wanted.stdout, wanted.stderr).toMatch(REFUSED);
      for (const [name, { body, says, mode = 0o755 }] of Object.entries(BROKEN)) {
        const file = path.join(scratch, `${host} ${name}.program`);
        if (body !== null) {
          writeFileSync(file, body);
          chmodSync(file, mode);
        }
        const run = ask(host, name, { WORKIT_PROGRAM_BIN: file });
        expect(run.stdout, `${name}: ${run.stderr}`).toMatch(REFUSED);
        expect(run.status, name).toBe(0);
        expect(run.stderr.trim().split("\n"), name).toEqual([
          expect.stringMatching(/^\[workit\] the compiled program did not answer .*; Node does\./),
        ]);
        expect(run.rows, name).toHaveLength(1);
        expect(run.rows[0].failure, name).toMatch(says);
      }
    },
    120_000,
  );

  test.if(posix)(
    `Given ${host} and a program that hangs, When a guarded command comes, Then it is refused within the hook's own limit`,
    () => {
      const file = path.join(scratch, `${host} hangs.program`);
      writeFileSync(file, "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
      const late = { WORKIT_PROGRAM_BIN: file, WORKIT_HOOK_DEADLINE_MS: "1500" };
      for (const command of [GUARDED, LATE]) {
        const run = ask(host, `hangs ${command.slice(0, 3)}`, late, command);
        expect(run.error).toBeUndefined();
        expect(run.stdout, command + run.stderr).toMatch(REFUSED);
        expect(run.rows).toHaveLength(1);
      }
      // So too where bin/start.sh asked it, and began long ago.
      const before = ["--asked", " program", String(Date.now() - 50_000)];
      const after = ask(host, "after start.sh", {}, GUARDED, before);
      expect(after.stdout).toMatch(REFUSED);
      expect(after.stdout).toContain("not judged");
    },
    60_000,
  );
}

test("Given the time at which a launcher says that the call began, Then one that no hook can have counts for nothing", () => {
  const now = Date.now();
  expect(startedAt(String(now - 20_000), now)).toBe(now - 20_000);
  for (const odd of [undefined, "", "0", "1", "-5", "NaN", "1e99", "Infinity", "x".repeat(9999)])
    expect(startedAt(odd, now), odd).toBeUndefined();
  for (const off of [-61_000, -9e6, 1, 9e6])
    expect(startedAt(String(now + off), now), String(off)).toBeUndefined();
});

test("Given odd values in the environment, Then each launcher judges the call as ever", () => {
  for (const host of ["claude-code", "codex", "antigravity"] as const)
    for (const since of [1, Date.now() - 20_000, Date.now() + 9e6]) {
      const env = {
        WORKIT_PROGRAM: "0",
        WORKIT_HOOK_ASKED: "native program",
        WORKIT_PROGRAM_ASKED: "1",
        WORKIT_PROGRAM_STARTED: String(since),
      };
      const run = ask(host, "odd environment", env);
      expect(run.stdout, `${host} ${since}: ${run.stderr}`).toMatch(REFUSED);
      expect(run.stdout, host).not.toContain("not judged");
    }
}, 60_000);

test.if(posix)(
  "Given what a program prints, Then only an answer that a hook can give is taken for one",
  () => {
    const said = path.join(scratch, "said");
    const file = path.join(scratch, "says.program");
    writeFileSync(file, `#!/bin/sh\ncat >/dev/null; cat '${said}'\n`, { mode: 0o755 });
    const env = { ...process.env, WORKIT_PROGRAM: "1", WORKIT_PROGRAM_BIN: file };
    const taken = (stdout: string, event = "PreToolUse"): boolean => {
      writeFileSync(said, stdout);
      const payload = JSON.stringify({ hook_event_name: event });
      const asked = askProgram({ script: "x", version: "1.0.0", payload, limitMs: 1e9, env });
      return asked !== null && !("failed" in asked);
    };
    for (const answer of [
      "{}",
      '{"hookSpecificOutput":{"permissionDecision":"deny"},"systemMessage":"m"}',
      '{"decision":"block","reason":"r"}',
      '{"injectSteps":[{}]}',
      '{"overwrite":{"CommandLine":"ls"}}',
    ])
      expect(taken(answer), answer).toBe(true);
    for (const other of [
      "",
      "[]",
      "null",
      '"ok"',
      "true",
      '{"result":"ok"}',
      '{"decision":1}',
      '{"hookSpecificOutput":"deny"}',
      '{"injectSteps":{}}',
      '{"overwrite":[]}',
      "{}{}",
    ])
      expect(taken(other), other).toBe(false);
    // Claude Code reads this one as plain words, and these two are asked by the plugin's own mod.
    expect(taken("Keep the task list.\n", "PreCompact")).toBe(true);
    expect(taken("", "PreCompact")).toBe(true);
    expect(taken('{"text":"t"}', "WorkitCompact")).toBe(true);
    expect(taken('{"isOff":true}', "WorkitCatchUp")).toBe(true);
    expect(taken("no JSON", "WorkitCatchUp")).toBe(false);
  },
);

test("Given the program started by a launcher, Then the hook's time counts from the launcher's start", () => {
  const script = path.join(scratch, "started.ts");
  writeFileSync(
    script,
    `import { setCompiledParts } from ${JSON.stringify(path.join(ROOT, "packages/workit-core/src/core/compiled.ts"))};
setCompiledParts({} as never, 12345);
const { PROCESS_START } = await import(${JSON.stringify(path.join(ROOT, "packages/workit-core/src/hooks/deadline.ts"))});
console.log(PROCESS_START);
`,
  );
  const run = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 30_000 });
  expect(run.stdout.trim(), run.stderr).toBe("12345");
});

test("Given the program without its ytrack guard, When a YouTrack write comes, Then it is refused, never passed", () => {
  // In a process of its own: a process is the compiled program or it is not.
  const config = path.join(scratch, "youtrack.json");
  writeFileSync(config, JSON.stringify({ baseUrl: "https://youtrack.invalid" }));
  const script = path.join(scratch, "no-guard.ts");
  writeFileSync(
    script,
    `import { setCompiledParts } from ${JSON.stringify(path.join(ROOT, "packages/workit-core/src/core/compiled.ts"))};
import { runYtrackGate } from ${JSON.stringify(path.join(ROOT, "packages/workit-core/src/hooks/ytrack-loader.ts"))};
const gone = () => { throw new Error("gone"); };
const guard = process.argv[2] === "throws" ? gone : () => ({});
setCompiledParts({ "catch-up.js": gone, "workit-hook.js": gone, "ytrack-guard.js": guard }, 0);
console.log(JSON.stringify(runYtrackGate(process.cwd(), "ytrack issue delete X-1", "posix", false)));
`,
  );
  for (const how of ["throws", "holds no guard"]) {
    const run = spawnSync(process.execPath, [script, how], {
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, WORKIT_YOUTRACK_CONFIG: config },
    });
    expect(JSON.parse(run.stdout), how + run.stderr).toMatchObject({ kind: "deny" });
  }
});

test.if(posix)(
  "Given a program that answers, When a hook call comes, Then its answer is the launcher's, byte for byte",
  () => {
    const file = path.join(scratch, "answers.program");
    writeFileSync(file, `#!/bin/sh\ncat >/dev/null; printf '{"reason":"%s"}\\n' "$1"\n`, {
      mode: 0o755,
    });
    for (const host of ["claude-code", "codex", "antigravity"] as const) {
      const run = ask(host, "answers", { WORKIT_PROGRAM_BIN: file });
      expect(run.stdout, run.stderr).toBe(`{"reason":"${realpathSync(launcher(host)[1])}"}\n`);
      expect(run.rows).toEqual([]);
    }
  },
  60_000,
);
