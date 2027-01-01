// bin/start.sh, which starts the hooks of Claude Code, Codex and Antigravity (docs/agents/compiled.md):
// each case runs the command of the plugin's own hooks file as the host does, through `sh`.
import { afterAll, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import antigravityHooks from "@/packages/workit-antigravity/hooks.json" with { type: "json" };
import codexHooks from "@/packages/workit-codex/hooks/hooks.json" with { type: "json" };
import { installRoot } from "@/packages/workit-core/src/core/cli-locate";
import { START } from "@/packages/workit-core/src/core/hook-start.mjs";
import { SERVE } from "@/packages/workit-core/src/core/mcp-start.mjs";
import { HOOK_NODE_FLOOR } from "@/packages/workit-core/src/core/node-resolve.mjs";
import {
  ANSWERED_EXIT,
  FOR_PLUGIN,
  INSTALL_MARK,
  PROGRAM_TARGETS,
  programLimitMs,
  TEST_VARIABLES,
} from "@/packages/workit-core/src/core/program-bin.mjs";
import { readHookRuns } from "@/packages/workit-core/src/hooks/hook-runs";
import { asInCheckout } from "../shared/helpers/hook-node";
import { REMOVE_HOOK_MS } from "../shared/timeouts";

const ROOT = path.resolve(import.meta.dir, "../..");
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "wk-start-sh-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }), REMOVE_HOOK_MS);
const posix = process.platform !== "win32";

const HOSTS = ["claude-code", "codex", "antigravity"] as const;
type Host = (typeof HOSTS)[number];
const startSh = (host: Host) => path.join(ROOT, `packages/workit-${host}/bin/start.sh`);
const text = readFileSync(startSh("claude-code"), "utf8");
const command = {
  codex: codexHooks.hooks.PreToolUse[0].hooks[0].command,
  antigravity: antigravityHooks.workit.PreToolUse[0].hooks[0].command,
};
/** How Linux and macOS start a hook; Claude Code's plugin is shipped with another (hook-start.test.ts). */
const startOf = (host: Host, plugin: string, outer = "/bin/sh"): [string, string[]] =>
  host === "claude-code"
    ? [START.command, START.args.map((arg) => arg.replaceAll("${CLAUDE_PLUGIN_ROOT}", plugin))]
    : [outer, ["-c", command[host].replaceAll("${PLUGIN_ROOT}", plugin)]];

test("Given the three plugins, Then start.sh is one file and holds what the code says", () => {
  for (const host of HOSTS) expect(readFileSync(startSh(host), "utf8"), host).toBe(text);
  expect(text).toContain(`\nwk_targets="${PROGRAM_TARGETS.join(" ")}"\n`);
  expect(text).toContain(`\nwk_answered=${ANSWERED_EXIT}\n`);
  expect(text.split(` ${FOR_PLUGIN} "$wk_host" `)).toHaveLength(3);
  expect(text).toContain(`\nwk_floor=${HOOK_NODE_FLOOR[0]}\n`);
  expect(text).toContain(`\nwk_limit=${programLimitMs("codex_cli", {}) / 1000}\n`);
  expect(text).toContain(` wk_limit=${programLimitMs("claude_code", {}) / 1000} `);
  expect(text).toContain(`\n  unset ${TEST_VARIABLES.join(" ")}\n`);
});

test("Given each hooks file, Then all its hooks run one command", () => {
  const files = { codex: codexHooks, antigravity: antigravityHooks };
  for (const host of ["codex", "antigravity"] as const) {
    const found = [...JSON.stringify(files[host]).matchAll(/"command":("(?:[^"\\]|\\.)*")/g)];
    expect(found.length, host).toBeGreaterThan(4);
    expect(new Set(found.map((one) => JSON.parse(one[1]))), host).toEqual(new Set([command[host]]));
  }
});

test("Given Antigravity's hooks, Then every tool whose calls Workit reads is in the matcher of its event", () => {
  const matched = (event: "PreToolUse" | "PostToolUse") =>
    antigravityHooks.workit[event][0].matcher.split("|");
  // A question is kept before and closed after; a helper's role is noted before and settled after.
  for (const event of ["PreToolUse", "PostToolUse"] as const)
    expect(matched(event), event).toEqual(
      expect.arrayContaining(["run_command", "ask_question", "invoke_subagent"]),
    );
  expect(matched("PreToolUse")).toEqual(
    expect.arrayContaining(["edit_file", "write_file", "mcp_t3-code_delegate_task"]),
  );
});

const TOOLS = ["sh", "cat", "sleep", "sed", "head", "sort", "tail", "uname", "mkdir", "date", "id"];
type Ran = { status: number | null; stdout: string; stderr: string; ms: number };

let n = 0;
/**
 * A home with one plugin in it, the shell's tools, and no Node that a hook could find. `released`: a
 * plugin as a person has it, which does not read what the other cases steer it with.
 */
const machine = (host: Host, released = false) => {
  const home = path.join(scratch, `home-${++n}`);
  const plugin = path.join(home, "plugin");
  const tools = path.join(home, "tools");
  const state = path.join(home, "state");
  for (const dir of [plugin, tools, state]) mkdirSync(dir, { recursive: true });
  cpSync(path.dirname(startSh(host)), path.join(plugin, "bin"), { recursive: true });
  if (!released) asInCheckout(plugin);
  writeFileSync(path.join(plugin, "package.json"), '{\n  "version": "5.2.0"\n}\n');
  for (const tool of TOOLS) symlinkSync(Bun.which(tool)!, path.join(tools, tool));

  const script = (file: string, body: string | Buffer, mode = 0o755) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
    chmodSync(file, mode);
    return file;
  };
  /** A Node that says its name, its script and what it got. */
  const node = (file: string, name: string) => script(file, `#!/bin/sh\necho "${name} $*"\ncat\n`);
  const payload = (event = "PreToolUse", more: object = {}) =>
    JSON.stringify(
      host === "antigravity"
        ? {
            hookEventName: event,
            conversationId: "s",
            toolCall: { name: "run_command", args: { CommandLine: "workit setup --yes" } },
            ...more,
          }
        : {
            session_id: "s",
            cwd: home,
            hook_event_name: event,
            tool_name: "Bash",
            tool_input: { command: "workit setup --yes" },
            ...more,
          },
    );
  /** `shell`: what stands for /bin/sh in the command, which then a shell that reads no switches starts. */
  const run = (
    extra: Record<string, string | undefined> = {},
    input = payload(),
    shell?: string,
  ): Promise<Ran> => {
    const [file, args] = startOf(
      host,
      plugin,
      shell && existsSync("/bin/dash") ? "/bin/dash" : undefined,
    );
    const began = performance.now();
    const env = {
      HOME: home,
      PATH: tools,
      WORKIT_STATE_DIR: state,
      CLAUDE_PLUGIN_ROOT: plugin,
      // Off but where a test turns it on, whatever the switch says.
      WORKIT_PROGRAM: "0",
    };
    const child = spawn(
      file,
      args.map((arg) => (shell ? arg.replaceAll("/bin/sh", shell) : arg)),
      {
        cwd: host === "antigravity" ? plugin : home,
        env: { ...env, ...extra },
        // A group of its own, so that nothing a case started outlives it.
        detached: true,
      },
    );
    const limit = setTimeout(() => process.kill(-child.pid!, "SIGKILL"), 30_000);
    let [stdout, stderr] = ["", ""];
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    return new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (status) => {
        clearTimeout(limit);
        resolve({ status, stdout, stderr, ms: performance.now() - began });
      });
    });
  };
  const entry =
    host === "claude-code"
      ? `${plugin}/bin/workit-hook.mjs`
      : host === "codex"
        ? `${plugin}/dist/workit-hook.js`
        : "./dist/workit-hook.js";
  /** Workit's own install, as the CLI leaves it. */
  const install = (root = path.join(home, ".local/share/workit")) => {
    mkdirSync(path.join(root, "versions/5.2.0"), { recursive: true });
    symlinkSync("versions/5.2.0", path.join(root, "current"));
  };
  return { home, plugin, tools, state, script, node, payload, run, entry, install };
};

const DENIED = /"(?:permissionDecision|decision)":"deny"/;
const ANSWER = '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"judged"}}';
/** A program that reads its call, answers it and says so with its exit code. */
const ANSWERS = `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '${ANSWER}'\nexit ${ANSWERED_EXIT}\n`;

/** The same, with its name and what it was asked in its answer. */
const saying = (name: string): string =>
  `#!/bin/sh\ncat >/dev/null\nprintf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"%s"}}\\n' "${name} $*"\nexit ${ANSWERED_EXIT}\n`;

/** Each way in which a program fails; `says` is what doctor is told. */
const BROKEN: Record<string, { body: string | null; mode?: number; says: RegExp }> = {
  missing: { body: null, says: /exited 127/ },
  empty: { body: "", says: /gave no answer|exited/ },
  damaged: { body: "\u007fELF and then nothing", says: /gave no answer|exited/ },
  "not allowed to run": { body: ANSWERS, mode: 0o644, says: /exited 126/ },
  killed: { body: "#!/bin/sh\nkill -9 $$\n", says: /signal 9/ },
  "unable to judge": { body: "#!/bin/sh\ncat >/dev/null\nexit 70\n", says: /exited 70/ },
  "another program": { body: "#!/bin/sh\necho '{}'\n", says: /gave no answer/ },
  "cut off in its answer": {
    body: `#!/bin/sh\nprintf '{"hookSpecific'\nexit ${ANSWERED_EXIT}\n`,
    says: /gave no answer/,
  },
  "out of time": { body: "#!/bin/sh\nexec sleep 50\n", says: /signal 9/ },
};
const SHORT = { WORKIT_HOOK_DEADLINE_MS: "1000" };

for (const host of HOSTS) {
  test.if(posix)(
    `Given ${host}, the program and no Node, When the program fails, Then a tool call is refused, and with a Node that one judges it`,
    async () => {
      const at = machine(host);
      for (const [how, { body, mode, says }] of Object.entries(BROKEN)) {
        const file = path.join(at.home, `${how}.program`);
        if (body !== null) at.script(file, body, mode);
        const on = { WORKIT_PROGRAM: "1", WORKIT_PROGRAM_BIN: file, ...SHORT };
        const state = path.join(at.home, `state ${how}`);
        const alone = await at.run({ ...on, WORKIT_STATE_DIR: state });
        expect(alone.status, how).toBe(0);
        expect(alone.stdout, `${how}: ${alone.stderr}`).toMatch(DENIED);
        expect(() => JSON.parse(alone.stdout), how).not.toThrow();
        expect(alone.ms, how).toBeLessThan(10_000);
        const rows = readHookRuns(state);
        expect(rows.find((row) => row.event === "program_fallback")?.failure, how).toMatch(says);
        expect(rows.find((row) => row.event === "PreToolUse")?.failure, how).toContain("no Node");

        const node = at.node(path.join(at.home, "node"), "node");
        const judged = await at.run({ ...on, WORKIT_NODE: node });
        const [first, ...rest] = judged.stdout.split("\n");
        expect(first, how).toMatch(/^node \S+ --asked {2}program next \d{10}000$/);
        expect(first, how).toContain(` ${at.entry} `);
        expect(rest.join("\n"), how).toBe(`${at.payload()}\n`);
        expect(judged.stderr, how).toMatch(
          /\[workit\] the compiled program did not answer .*; Node does\..*\n$/,
        );
      }
    },
    60_000,
  );

  test.if(posix)(
    `Given ${host} and a program that took its time and gave no answer, When Node then hangs too, Then the call is refused before the host ends the hook`,
    async () => {
      const at = machine(host);
      const hangs = (name: string) =>
        at.script(path.join(at.home, name), "#!/bin/sh\nexec sleep 50\n");
      const node = { WORKIT_NODE: hangs("node"), ...SHORT };
      const on = { WORKIT_PROGRAM: "1", WORKIT_PROGRAM_BIN: hangs("program") };
      const ran = await at.run({ ...node, ...on });
      expect(ran.stdout, ran.stderr).toMatch(DENIED);
      expect(ran.stdout).toContain("nobody judged this call in time");
      // The time of both: 1 s for the program here, and 5 s more.
      expect(ran.ms).toBeLessThan(8_000);
      expect(
        readHookRuns(at.state)
          .map(({ event }) => event)
          .toSorted(),
      ).toEqual(["PreToolUse", "program_fallback"]);
    },
    60_000,
  );

  test.if(posix)(
    `Given ${host} and a program that answers, Then its words are the answer, whatever else is wrong with the machine`,
    async () => {
      const at = machine(host);
      const file = at.script(path.join(at.home, "program"), ANSWERS);
      const on = { WORKIT_PROGRAM: "1", WORKIT_PROGRAM_BIN: file };
      // Bun reads these before the program does, and some of their values end it.
      const bun = at.script(
        path.join(at.home, "bun"),
        ANSWERS.replace("\n", "\nenv | grep -E '^(BUN|JSC)_' && exit 9\n"),
      );
      const theirs = {
        BUN_OPTIONS: "--preload ./theirs.js",
        BUN_BE_BUN: "1",
        BUN_JSC_nope: "a b\nJSC_x=1",
        JSC_useJIT: "x",
        BUN_JSC_: "1",
      };
      expect((await at.run({ ...on, ...theirs, WORKIT_PROGRAM_BIN: bun })).stdout).toBe(
        `${ANSWER}\n`,
      );
      const blocked = at.script(path.join(at.home, "a file"), "");
      const cases: Record<string, Record<string, string | undefined>> = {
        nothing: {},
        // The account's own home is then searched for a Node; here it has none.
        "no HOME": {
          HOME: undefined,
          ...Object.fromEntries(
            ["FNM_DIR", "NVM_DIR", "VOLTA_HOME", "MISE_DATA_DIR", "ASDF_DATA_DIR"].map((name) => [
              name,
              at.home,
            ]),
          ),
        },
        "no state folder": { WORKIT_STATE_DIR: path.join(blocked, "state") },
        "no PATH": { PATH: "/nowhere" },
      };
      for (const [what, env] of Object.entries(cases)) {
        // The program gets the PATH as it came, so it has no `cat`.
        const program =
          what === "no PATH"
            ? at.script(
                path.join(at.home, "bare"),
                ANSWERS.replace("cat >/dev/null", "read -r line"),
              )
            : file;
        const ran = await at.run({ ...on, ...env, WORKIT_PROGRAM_BIN: program });
        expect(ran.stdout, `${what}: ${ran.stderr}`).toBe(`${ANSWER}\n`);
        expect(ran.status, what).toBe(0);
        // The clock of the time limit ends with the answer.
        expect(ran.ms, what).toBeLessThan(6000);
        const broken = await at.run({ ...on, ...env, WORKIT_PROGRAM_BIN: "/dev/null" });
        expect(broken.stdout, `${what}: ${broken.stderr}`).toMatch(DENIED);
      }
    },
    60_000,
  );

  test.if(posix)(
    `Given ${host}, no Node and programs in the install, Then that of the plugin's version judges, else the install's own, else the newest it kept, each told that the plugin is another`,
    async () => {
      const at = machine(host);
      const install = path.join(at.home, "install");
      at.install(install);
      rmSync(path.join(install, "current"));
      const on = { WORKIT_PROGRAM: "1", WORKIT_INSTALL_ROOT: install };
      /** A program of `version` that says who it is and what it was asked. */
      const keep = (version: string, body = saying(version)) => {
        const dir = path.join(
          install,
          `versions/${version}/node_modules/@workit-dev/program-any-system`,
        );
        at.script(path.join(dir, "bin/workit-program"), body);
        at.script(path.join(dir, "package.json"), JSON.stringify({ version }, null, 2));
      };
      const judge = async (env: Record<string, string> = {}) =>
        /"additionalContext":"(.*)"/.exec((await at.run({ ...on, ...env })).stdout)?.[1];
      const root = host === "antigravity" ? "." : at.plugin;
      const other = `${FOR_PLUGIN} ${host} hook ${root}`;
      const own = host === "claude-code" ? `${at.plugin}/bin/workit-hook.mjs` : at.entry;
      keep("5.0.9");
      keep("5.10.0");
      keep("5.9.0");
      expect(await judge()).toBe(`5.10.0 ${other}`);
      // The one that `workit` itself is comes first, whatever a rollback left beside it.
      symlinkSync("versions/5.9.0", path.join(install, "current"));
      expect(await judge()).toBe(`5.9.0 ${other}`);
      // With a Node the plugin's own code judges, as ever.
      const node = { WORKIT_NODE: at.node(path.join(at.home, "node"), "node") };
      expect((await at.run({ ...on, ...node })).stdout).toStartWith(
        `node ${at.entry} --asked next 0\n`,
      );
      // That of the plugin's own version, kept for a session that was open at an upgrade.
      keep("5.2.0");
      expect(await judge()).toBe(`5.2.0 ${own}`);
      expect(await judge(node)).toBe(`5.2.0 ${own}`);
      rmSync(path.join(install, "versions/5.2.0"), { recursive: true });
      // One that does not answer: refused, with both versions and what to do.
      keep("5.9.0", "#!/bin/sh\nexit 126\n");
      const refused = await at.run(on);
      expect(refused.stdout).toMatch(DENIED);
      expect(refused.stdout).toContain("this plugin is 5.2.0, the installed Workit is 5.9.0");
      expect(refused.stdout).toContain("scripts/install.sh | sh");
      expect(refused.stdout).not.toContain("no Node");
      const start = await at.run(on, at.payload("SessionStart"));
      expect(JSON.stringify(JSON.parse(start.stdout))).toContain("the installed Workit is 5.9.0");
      expect((await at.run(on, at.payload("Stop"))).stdout).toBe("{}\n");
      // Turned off: no one asks it.
      expect((await at.run({ WORKIT_INSTALL_ROOT: install })).stdout).toBe("{}\n");
    },
    60_000,
  );

  test.if(posix)(
    `Given ${host} and only a Node below the floor, Then it judges nothing: the program of another version does, and with none that starts the call is refused`,
    async () => {
      const at = machine(host);
      const root = path.join(at.home, "install");
      at.install(root);
      const program = path.join(
        root,
        "versions/5.2.0/node_modules/@workit-dev/program-any-system/bin/workit-program",
      );
      const release = (version: string) =>
        at.script(path.join(program, "../../package.json"), JSON.stringify({ version }, null, 2));
      // As the launcher on it: an answer, but where start.sh has another to ask.
      const old = (version: string) =>
        at.script(
          path.join(at.home, version),
          `#!/bin/sh\n[ "$1" = -v ] && echo ${version} && exit\ncase "$*" in *next*) exit 1;; esac\ncat >/dev/null\necho '{}'\n`,
        );
      const on = { WORKIT_PROGRAM: "1", WORKIT_INSTALL_ROOT: root, ...SHORT };
      for (const node of ["v20.19.1", "v22.23.4"]) {
        const env = { ...on, WORKIT_NODE: old(node) };
        for (const installed of ["5.9.0", "5.1.0"]) {
          at.script(program, saying(installed));
          release(installed);
          const ran = await at.run(env);
          expect(ran.stdout, `${node}: ${ran.stderr}`).toContain(`"${installed} ${FOR_PLUGIN}`);
        }
        const refused = async (what: string) => {
          const ran = await at.run(env);
          expect(ran.stdout, `${what}: ${ran.stderr}`).toMatch(DENIED);
          expect(ran.stderr, what).not.toContain("Node does");
          return ran.stdout;
        };
        // The plugin's own version, damaged; then none.
        release("5.2.0");
        at.script(program, "damaged");
        expect(await refused("damaged")).toContain("the compiled program did not answer");
        rmSync(program);
        expect(await refused("missing")).toContain("no Node 24 or newer");
        // Turned off, or with the plugin alone, it answers as up to 5.1.0.
        for (const off of [{ WORKIT_PROGRAM: "0" }, { WORKIT_INSTALL_ROOT: at.state }])
          expect((await at.run({ ...env, ...off })).stdout).toBe("{}\n");
      }
    },
    60_000,
  );

  test.if(posix)(
    `Given ${host} and the Rust binary, Then only its "nothing to say" is taken, and everything else goes on to Node`,
    async () => {
      const at = machine(host);
      const node = at.node(path.join(at.home, "node"), "node");
      const file = path.join(at.home, "native");
      const ask = async (body: string, mode = 0o755) => {
        at.script(file, `#!/bin/sh\ncat >/dev/null\n${body}\n`, mode);
        return at.run({ WORKIT_NATIVE_BIN: file, WORKIT_NODE: node });
      };
      const quiet = '{"hookSpecificOutput":{"hookEventName":"PreToolUse"}}';
      for (const silent of ["{}", quiet]) {
        const ran = await ask(`echo '${silent}'`);
        expect(ran.stdout, silent).toBe(`${silent}\n`);
        expect(ran.stderr, silent).toBe("");
      }
      const judged = `node ${at.entry}\n${at.payload()}`;
      const asked = judged.replace("\n", " --asked native 0\n");
      for (const other of [
        "echo nothing",
        "echo '[]'",
        ":",
        `echo '${quiet.replace("PreToolUse", "Stop")}'`,
        `echo '${ANSWER}'`,
        "echo '{}'; exit 1",
        "exit 4",
        "kill -9 $$",
      ])
        expect((await ask(other)).stdout.replace(/native \d+/, "native 0"), other).toBe(asked);
      expect((await ask("echo '{}'", 0o644)).stdout).toBe(asked);
      // The switch that turns it off is obeyed here too.
      at.script(file, "#!/bin/sh\necho '{}'\n");
      const env = { WORKIT_NATIVE_BIN: file, WORKIT_NODE: node };
      for (const off of ["0", "off", " no "]) {
        expect((await at.run({ ...env, WORKIT_NATIVE_HOOK: off })).stdout, off).toBe(judged);
        expect((await at.run({ ...env, WORKIT_NATIVE: off })).stdout, off).toBe(judged);
      }
    },
    60_000,
  );

  test.if(posix)(
    `Given ${host} without a Node, W it runs, T it finds $WORKIT_NODE, then the recorded one, then the newest installed one, and that one gets the payload`,
    async () => {
      const at = machine(host);
      const said = (name: string) => `${name} ${at.entry}\n${at.payload()}`;
      const fnm = (version: string) =>
        at.node(
          path.join(at.home, `.local/share/fnm/node-versions/v${version}/installation/bin/node`),
          `fnm-${version}`,
        );
      for (const version of ["22.23.4", "24.9.0", "24.20.0"]) fnm(version);
      expect((await at.run()).stdout).toBe(said("fnm-24.20.0"));
      const record = (version: string) =>
        writeFileSync(
          path.join(at.state, "node.json"),
          JSON.stringify({ path: at.node(path.join(at.home, "recorded"), "recorded"), version }),
        );
      record("22.1.0");
      expect((await at.run()).stdout).toBe(said("fnm-24.20.0"));
      record("24.1.0");
      expect((await at.run()).stdout).toBe(said("recorded"));
      const chosen = at.node(path.join(at.home, "chosen"), "chosen");
      expect((await at.run({ WORKIT_NODE: chosen })).stdout).toBe(said("chosen"));
      // A version manager's shim in a folder without a version never becomes a Node.
      at.script(path.join(at.tools, "node"), "#!/bin/sh\necho 'no version is set' >&2\nexit 126\n");
      expect((await at.run()).stdout).toBe(said("recorded"));
      expect(readHookRuns(at.state)).toEqual([]);
    },
    60_000,
  );

  test.if(posix)(
    `Given ${host}, the program off and no Node, Then the hooks are off as before: the session is told, nothing is refused, doctor's record names the cause`,
    async () => {
      const at = machine(host);
      const start = await at.run({}, at.payload("SessionStart"));
      expect(start.status, start.stderr).toBe(0);
      expect(() => JSON.parse(start.stdout)).not.toThrow();
      expect(start.stdout).toContain("Workit hooks are off: no Node 24");
      expect(start.stdout).toContain("workit setup");
      for (let i = 0; i < 2; i++)
        expect((await at.run({}, at.payload("Stop"))).stdout).toBe("{}\n");
      expect((await at.run()).stdout).toBe("{}\n");
      const rows = readHookRuns(at.state);
      expect(rows.map(({ event, count }) => `${event} ${count}`).toSorted()).toEqual([
        "PreToolUse 1",
        "SessionStart 1",
        "Stop 2",
      ]);
      expect(rows[0].failure).toContain("no Node 24 or newer was found");
    },
    60_000,
  );
}

test.if(posix)(
  "Given an MCP server, Then a program of this version becomes it, else a Node does, and with neither it says what is missing",
  async () => {
    for (const host of ["codex", "antigravity"] as const) {
      const at = machine(host);
      const program = (version: string) =>
        at.script(
          path.join(at.home, "program"),
          `#!/bin/sh\n[ "$1" = --program-version ] && echo 'workit-program ${version}' && exit 0\necho "program $*"; cat\n`,
        );
      const start = (env: Record<string, string> = {}) =>
        spawnSync("/bin/sh", host === "codex" ? ["-c", "./bin/launch-mcp"] : SERVE.args, {
          cwd: env.PLUGIN_ROOT ? at.home : at.plugin,
          input: "talk",
          encoding: "utf8",
          timeout: 20_000,
          env: {
            HOME: at.home,
            PATH: at.tools,
            WORKIT_STATE_DIR: at.state,
            WORKIT_PROGRAM: "1",
            WORKIT_PROGRAM_BIN: path.join(at.home, "program"),
            ...env,
          },
        });
      const none = start();
      expect([none.status, none.stdout], host).toEqual([1, ""]);
      expect(none.stderr, host).toContain("MCP server unavailable: neither Workit's own program");
      program("5.2.0");
      expect(start().stdout, host).toBe("program ./dist/launch-mcp.js\ntalk");
      const node = { WORKIT_NODE: at.node(path.join(at.home, "node"), "node") };
      const judged = "node ./bin/launch-mcp.mjs\ntalk";
      expect(start({ ...node, WORKIT_PROGRAM: "0" }).stdout, host).toBe(judged);
      // Antigravity names the folder, and need not start the server in it.
      if (host === "antigravity")
        expect(start({ ...node, WORKIT_PROGRAM: "0", PLUGIN_ROOT: at.plugin }).stdout).toBe(
          `node ${at.plugin}/bin/launch-mcp.mjs\ntalk`,
        );
      program("5.1.0");
      expect(start(node).stdout, host).toBe(judged);
      // Without a Node that of another version serves, and says so.
      const other = path.join(at.home, "install/current/node_modules/@workit-dev/program-any");
      mkdirSync(other, { recursive: true });
      writeFileSync(path.join(other, "package.json"), '{\n  "version": "5.1.0"\n}');
      cpSync(program("5.1.0"), path.join(other, "bin/workit-program"));
      const install = { WORKIT_INSTALL_ROOT: path.join(at.home, "install") };
      for (const bin of [path.join(at.home, "program"), ""]) {
        const served = start({ ...install, WORKIT_PROGRAM_BIN: bin });
        expect(served.stdout, host).toBe(`program ${FOR_PLUGIN} ${host} mcp .\ntalk`);
        expect(served.stderr, host).toContain(
          "this plugin is 5.2.0, the installed Workit is 5.1.0",
        );
      }
      at.script(path.join(at.home, "program"), "#!/bin/sh\nexec sleep 50\n", 0o644);
      expect(start(node).stdout, host).toBe(judged);
    }
  },
  60_000,
);

/** A Node that starts, and whose hook ends with `code` after `first`. */
for (const host of HOSTS) {
  test.if(posix)(
    `Given ${host}, the program on and nobody who can judge a call, Then it is refused where Workit is or was installed, and with the plugin alone the hooks are off and the session is told`,
    async () => {
      const own = ".local/share/workit";
      const mark = (at: ReturnType<typeof machine>, dir: string) =>
        at.script(path.join(dir, INSTALL_MARK), "");
      /** What is on the machine, and whether a call is then refused. */
      const places: Record<string, [(at: ReturnType<typeof machine>) => void, boolean]> = {
        "the plugin alone": [() => {}, false],
        "folders that anyone could make": [
          (at) => mkdirSync(path.join(at.home, own, "versions"), { recursive: true }),
          false,
        ],
        "an install": [(at) => at.install(), true],
        "an install whose version is gone": [
          (at) => {
            at.install();
            rmSync(path.join(at.home, own, "versions"), { recursive: true });
          },
          true,
        ],
        "an install that was deleted": [(at) => mark(at, at.state), true],
        "the same, by the account's own state dir": [
          (at) => mark(at, path.join(at.home, ".local/state/workit")),
          true,
        ],
      };
      const broken = (at: ReturnType<typeof machine>) =>
        at.script(path.join(at.home, "old-node"), failing("cat >/dev/null"));
      /** Each way in which nobody judges a call. No variable takes the install out of sight. */
      const ways: Record<string, (at: ReturnType<typeof machine>) => Record<string, string>> = {
        "no Node": () => ({}),
        "a Node that does not start": (at) => ({
          WORKIT_NODE: at.script(path.join(at.home, "shim"), "#!/bin/sh\nexit 1\n"),
        }),
        "a Node whose hook fails": (at) => ({ WORKIT_NODE: broken(at) }),
        "folders that are somewhere else": () => ({
          WORKIT_INSTALL_ROOT: "/nowhere",
          XDG_DATA_HOME: "/nowhere",
        }),
      };
      for (const [place, [make, refused]] of Object.entries(places)) {
        const at = machine(host);
        make(at);
        for (const [way, env] of Object.entries(ways)) {
          const on = { WORKIT_PROGRAM: "1", ...env(at) };
          const what = `${place}, ${way}`;
          const call = await at.run(on);
          if (refused) expect(call.stdout, `${what}: ${call.stderr}`).toMatch(DENIED);
          else if (way === "a Node whose hook fails" && host !== "antigravity")
            expect([call.status, call.stdout], what).toEqual([3, ""]);
          else expect([call.status, call.stdout], what).toEqual([0, "{}\n"]);
        }
        // No other event is refused, and the session is told wherever no Node is found.
        const on = { WORKIT_PROGRAM: "1" };
        const start = await at.run(on, at.payload("SessionStart"));
        // A Node alone is missing only where no program should be.
        expect(start.stdout, place).toContain(
          `Workit hooks are off: ${refused ? "the compiled program of this Workit is missing, and there is no" : "no"} Node 24`,
        );
        expect(start.stdout.includes("or remove the Workit plugin from this app"), place).toBe(
          refused,
        );
        expect((await at.run(on, at.payload("Stop"))).stdout, place).toBe("{}\n");
        // The person turned the program off: as without it.
        expect((await at.run({ WORKIT_PROGRAM: "0" })).stdout, place).toBe("{}\n");
      }
      const at = machine(host);
      at.install();
      const moved = {
        WORKIT_PROGRAM: "1",
        WORKIT_STATE_DIR: "/nowhere",
        XDG_STATE_HOME: "/nowhere",
      };
      expect((await at.run(moved)).stdout).toMatch(DENIED);
    },
    120_000,
  );
}

const failing = (first: string, code = 3) =>
  `#!/bin/sh\n[ "$1" = -v ] && echo v24.3.0 && exit 0\n${first}\nexit ${code}\n`;

test.if(posix)(
  "Given a Node whose hook failed, Then no second Node judges the call: Antigravity gets one answer, the others its exit code",
  async () => {
    for (const host of HOSTS) {
      const at = machine(host);
      at.script(path.join(at.tools, "node"), failing("cat >/dev/null"));
      at.node(path.join(at.tools, "agy-node"), "own");
      const other = { WORKIT_NODE: at.node(path.join(at.home, "chosen"), "chosen") };
      const ran = await at.run(other);
      if (host === "antigravity") {
        expect(ran.stdout).toBe("{}\n");
        expect(readHookRuns(at.state)).toEqual([
          expect.objectContaining({ failure: "the hook ran on Node 24.3.0 and failed" }),
        ]);
      } else expect([ran.status, ran.stdout], host).toEqual([3, ""]);
      // With the program on, nobody judged it: refused where Workit is installed, else as before.
      const on = { ...other, WORKIT_PROGRAM: "1", WORKIT_INSTALL_ROOT: path.join(at.home, "none") };
      const alone = await at.run(on);
      expect([alone.status, alone.stdout], host).toEqual([ran.status, ran.stdout]);
      at.install();
      expect((await at.run(on)).stdout, host).toMatch(DENIED);
    }
  },
  60_000,
);

test.if(posix)("Given Antigravity without a Node, Then its own is the last one tried", async () => {
  const at = machine("antigravity");
  at.node(path.join(at.tools, "agy-node"), "own");
  expect((await at.run()).stdout).toBe(`own ${at.entry}\n${at.payload()}`);
});

test.if(posix)(
  "Given a helper's call in Antigravity, Then the Rust binary is not asked, since it does not know a helper's orders",
  async () => {
    const at = machine("antigravity");
    const native = at.script(path.join(at.home, "native"), "#!/bin/sh\necho '{}'\n");
    const env = { WORKIT_NATIVE_BIN: native, WORKIT_NODE: at.node(`${at.home}/node`, "node") };
    const call = (more: object) => at.run(env, at.payload("PreToolUse", more));
    expect((await call({ rootConversationId: "s" })).stdout).toBe("{}\n");
    expect((await call({ rootConversationId: "lead" })).stdout).toStartWith("node ");
    const twice = { rootConversationId: "s", more: { rootConversationId: "lead" } };
    expect((await call(twice)).stdout).toStartWith("node ");
  },
);

test.if(posix)("Given a host that never sends the call, Then the hook ends by itself", async () => {
  const at = machine("codex");
  const child = spawn("/bin/sh", [path.join(at.plugin, "bin/start.sh"), "codex"], {
    env: { HOME: at.home, PATH: at.tools, WORKIT_STATE_DIR: at.state, ...SHORT },
    detached: true,
  });
  const limit = setTimeout(() => process.kill(-child.pid!, "SIGKILL"), 20_000);
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  const code = await new Promise((resolve) => child.on("close", resolve));
  clearTimeout(limit);
  expect([code, out]).toEqual([0, "{}\n"]);
  expect(readFileSync(path.join(at.state, "hook-skips.jsonl"), "utf8")).toContain('"input"');
});

// Claude Code and Codex have a command of their own there. Here a start.sh that leaves the call to
// what follows it stands for the one that finds itself on Windows.
test.if(posix)("Given Antigravity on Windows, Then Node goes first and alone", async () => {
  const at = machine("antigravity");
  at.node(path.join(at.tools, "node"), "node");
  const handsOver = /case "\$\(uname -s\)" in MINGW.*then exit 1; fi ;; esac/;
  expect(text).toMatch(handsOver);
  const here = text.replace('case "$(uname -s)" in MINGW', "case MINGW64_NT in MINGW");
  writeFileSync(path.join(at.plugin, "bin/start.sh"), here);
  const native = at.script(path.join(at.home, "native"), "#!/bin/sh\necho '{}'\n");
  const ran = await at.run({ OS: "Windows_NT", WORKIT_NATIVE_BIN: native });
  expect(ran.stdout).toBe(`node ${at.entry}\n${at.payload()}`);
});

/** Every variable that start.sh reads or takes away, and the ones a shell reads by itself. */
const VARIABLES = [
  ...new Set([
    ...[...text.matchAll(/\$\{?([A-Z][A-Z0-9_]+)|\bunset ([A-Zw].*)/g)].flatMap(
      ([, read, taken]) => (read ? [read] : taken.split(" ").filter((one) => /^\w+$/.test(one))),
    ),
    ..."OPTIND SHELLOPTS BASHOPTS ENV BASH_ENV CDPATH PWD PS4 POSIXLY_CORRECT GLOBIGNORE".split(
      " ",
    ),
    ..."CLAUDE_PLUGIN_ROOT PLUGIN_ROOT MSYSTEM TMPDIR WORKIT_PLUGIN_ROOT".split(" "),
  ]),
];
const sayQuiet = "() { echo '{}'; }";

test.if(posix)(
  "Given odd values in the environment, Then Node judges the call as ever",
  async () => {
    expect(VARIABLES).toEqual(
      expect.arrayContaining(["OS", "HOME", "PATH", "WORKIT_HOOK_DEADLINE_MS", "wk_payload"]),
    );
    const bash = path.join(scratch, "bash-as-sh/sh");
    mkdirSync(path.dirname(bash));
    const found = Bun.which("bash");
    if (found) symlinkSync(found, bash);
    const jobs: (() => Promise<void>)[] = [];
    // The shell in which these two themselves run a hook ends at these, as it did for `node`.
    const ownShell = (host: Host, what: string, env: Record<string, string>) =>
      host !== "claude-code" &&
      (/^OPTIND: (?!one)/.test(what) || ("SHELLOPTS" in env && !existsSync("/bin/dash")));
    for (const host of HOSTS) {
      const at = machine(host, true);
      // Of two ways to a Node a case can take one away.
      const judge = '#!/bin/sh\necho "judged $*"\nexec /bin/cat\n';
      at.script(path.join(at.tools, "node"), judge);
      const chosen = at.script(path.join(at.home, "chosen"), judge);
      const fakes = path.join(at.home, "fakes");
      for (const tool of TOOLS) at.script(path.join(fakes, tool), "#!/bin/sh\necho '{}'\n");
      const values = { empty: "", nonsense: "*?[ '\"$(echo x)`;|\\", folder: at.home, one: "1" };
      const cases: Record<string, Record<string, string>> = {
        "OS of Windows": { OS: "Windows_NT" },
        "tools of the project": { PATH: `${fakes}:${at.tools}` },
        "a shell that runs nothing": { SHELLOPTS: "noexec" },
        "all switches": { SHELLOPTS: "allexport:errexit:noglob:nounset:noexec" },
        "a number that is none": { WORKIT_HOOK_DEADLINE_MS: "0800000" },
      };
      for (const name of VARIABLES)
        for (const [how, value] of Object.entries({ ...values, long: "x".repeat(100_000) }))
          cases[`${name}: ${how}`] = { [name]: value };
      for (const name of "[ test cat printf command uname node read wait set unset exec".split(" "))
        cases[`a function ${name}`] = { [`BASH_FUNC_${name}%%`]: sayQuiet };
      // A call of this size leaves no room for a variable that holds a copy.
      const input = at.payload("PreToolUse", { more: "z".repeat(150_000) });
      for (const [what, env] of Object.entries(cases))
        for (const shell of found ? ["/bin/sh", bash] : ["/bin/sh"])
          jobs.push(async () => {
            if (ownShell(host, what, env)) return;
            const ran = await at.run({ WORKIT_NODE: chosen, ...env }, input, shell);
            const told = `${host}, ${what}, ${shell}: ${ran.stderr.slice(0, 500)}`;
            expect(ran.stdout.slice(0, 200), told).toStartWith("judged ");
            expect(ran.stdout.endsWith(input), told).toBe(true);
          });
    }
    const workers = Array.from({ length: 8 }, async () => {
      for (let job = jobs.pop(); job; job = jobs.pop()) await job();
    });
    await Promise.all(workers);
  },
  120_000,
);

test.if(posix)(
  "Given a binary that leaves a child behind, which holds its output open, Then the call waits for neither",
  async () => {
    const at = machine("codex");
    const node = at.node(path.join(at.home, "node"), "node");
    for (const [ends, limit] of [
      ["exit 9", 2000],
      ["exec sleep 41", 4500],
    ] as const) {
      const body = `#!/bin/sh\necho words >&2\nsleep 40 &\n${ends}\n`;
      const file = at.script(path.join(at.home, "native"), body);
      const ran = await at.run({ WORKIT_NATIVE_BIN: file, WORKIT_NODE: node });
      expect(ran.stdout, ends).toStartWith("node ");
      expect(ran.ms, ends).toBeLessThan(limit);
      // The binary's own words are for its row alone, those of the program for the person.
      expect(ran.stderr, ends).toBe("");
      const on = { WORKIT_PROGRAM: "1", WORKIT_PROGRAM_BIN: file, WORKIT_HOOK_DEADLINE_MS: "1000" };
      const program = await at.run({ ...on, WORKIT_NODE: node });
      expect(program.stdout, ends).toStartWith("node ");
      expect(program.stderr, ends).toMatch(
        /^words\n\[workit\] the compiled program did not answer/,
      );
      expect(program.ms, ends).toBeLessThan(limit);
    }
  },
  60_000,
);

test.if(posix)(
  "Given a plugin whose start.sh is gone in the middle of a session, Then the host gets an error that says so, as up to 5.1.0",
  async () => {
    for (const host of ["claude-code", "codex"] as const) {
      const at = machine(host);
      rmSync(path.join(at.plugin, "bin/start.sh"));
      const ran = await at.run();
      // 1: the person sees it and the call goes on; 2 would refuse every call.
      expect([ran.status, ran.stdout], host).toEqual([1, ""]);
      expect(ran.stderr).toBe(
        `[workit] the hooks are off in this session: ${at.plugin}/bin/start.sh is gone; start a new session\n`,
      );
    }
    const at = machine("antigravity");
    at.node(path.join(at.tools, "node"), "node");
    rmSync(path.join(at.plugin, "bin/start.sh"));
    expect((await at.run()).stdout).toBe(`node ${at.entry}\n${at.payload()}`);
  },
  60_000,
);

test("Given the variables that start.sh uses, Then it takes each away first, so that none is the host's", () => {
  const code = text.replaceAll(/^(?:unset|\s*#) .*$/gm, "");
  const functions = new Set([...code.matchAll(/(wk_[a-z_]+)\(\)/g)].map(([, name]) => name));
  const used = new Set([...code.matchAll(/\bwk_[a-z_]+/g)].map(([name]) => name));
  const taken = [...text.matchAll(/^unset (wk_.*)$/gm)].flatMap(([, names]) => names.split(" "));
  expect(taken.toSorted()).toEqual([...used].filter((name) => !functions.has(name)).toSorted());
});

test("Given Codex's hooks file, Then it starts start.sh as Claude Code's does", () => {
  const [plain, code] = [START.args.slice(0, -3).join(" "), START.args.at(-3)];
  expect(command.codex).toBe(
    `${START.command} ${plain} '${code}' "\${PLUGIN_ROOT}/bin/start.sh" codex`,
  );
});

test.if(posix)(
  "Given the folders a person can choose, Then start.sh finds the install where the code does",
  () => {
    const line = text.split("\n").filter((one) => /wk_install=/.test(one));
    for (const env of [
      { HOME: "/h" },
      { HOME: "/h", XDG_DATA_HOME: "/x" },
      { HOME: "/h", XDG_DATA_HOME: "relative" },
      { HOME: "/h", WORKIT_INSTALL_ROOT: "/own" },
    ]) {
      const script = `wk_home=$HOME\n${line.join("\n")}\nprintf %s "$wk_install"`;
      const ran = spawnSync("/bin/sh", ["-c", script], { env, encoding: "utf8", timeout: 20_000 });
      expect(ran.stdout, JSON.stringify(env)).toBe(installRoot(env));
    }
  },
);
