// bin/start.sh, which starts the hooks of Claude Code, Codex and Antigravity (docs/agents/compiled.md):
// each case runs the command of the plugin's own hooks file as the host does, through `sh`.
import { afterAll, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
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
import { START_COMMAND } from "@/packages/workit-core/src/core/hook-start.mjs";
import { HOOK_NODE_FLOOR } from "@/packages/workit-core/src/core/node-resolve.mjs";
import {
  ANSWERED_EXIT,
  PROGRAM_TARGETS,
  programLimitMs,
} from "@/packages/workit-core/src/core/program-bin.mjs";
import { readHookRuns } from "@/packages/workit-core/src/hooks/hook-runs";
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
  // What Linux and macOS start; the plugin is shipped with another (hook-start.test.ts).
  "claude-code": START_COMMAND,
  codex: codexHooks.hooks.PreToolUse[0].hooks[0].command,
  antigravity: antigravityHooks.workit.PreToolUse[0].hooks[0].command,
};

test("Given the three plugins, Then start.sh is one file and holds what the code says", () => {
  for (const host of HOSTS) expect(readFileSync(startSh(host), "utf8"), host).toBe(text);
  expect(text).toContain(`\nwk_targets="${PROGRAM_TARGETS.join(" ")}"\n`);
  expect(text).toContain(`\nwk_answered=${ANSWERED_EXIT}\n`);
  expect(text).toContain(`\nwk_floor=${HOOK_NODE_FLOOR[0]}\n`);
  expect(text).toContain(`\nwk_limit=${programLimitMs("codex_cli", {}) / 1000}\n`);
  expect(text).toContain(` wk_limit=${programLimitMs("claude_code", {}) / 1000} `);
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
/** A home with one plugin in it, the shell's tools, and no Node that a hook could find. */
const machine = (host: Host) => {
  const home = path.join(scratch, `home-${++n}`);
  const plugin = path.join(home, "plugin");
  const tools = path.join(home, "tools");
  const state = path.join(home, "state");
  for (const dir of [plugin, tools, state]) mkdirSync(dir, { recursive: true });
  cpSync(path.dirname(startSh(host)), path.join(plugin, "bin"), { recursive: true });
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
  const run = (extra: Record<string, string | undefined> = {}, input = payload()): Promise<Ran> => {
    const began = performance.now();
    const env = { HOME: home, PATH: tools, WORKIT_STATE_DIR: state, CLAUDE_PLUGIN_ROOT: plugin };
    const child = spawn("/bin/sh", ["-c", command[host].replaceAll("${PLUGIN_ROOT}", plugin)], {
      cwd: host === "antigravity" ? plugin : home,
      env: { ...env, ...extra },
      // A group of its own, so that nothing a case started outlives it.
      detached: true,
    });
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
  return { home, plugin, tools, state, script, node, payload, run, entry };
};

const DENIED = /"(?:permissionDecision|decision)":"deny"/;
const ANSWER = '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"judged"}}';
/** A program that reads its call, answers it and says so with its exit code. */
const ANSWERS = `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '${ANSWER}'\nexit ${ANSWERED_EXIT}\n`;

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
        expect(judged.stdout, how).toBe(`node ${at.entry}\n${at.payload()}\n`);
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
      // Else the account's own home would be searched for a Node.
      rmSync(path.join(at.tools, "id"));
      at.script(path.join(at.tools, "id"), "#!/bin/sh\necho nobody-of-this-name\n");
      const blocked = at.script(path.join(at.home, "a file"), "");
      const cases: Record<string, Record<string, string | undefined>> = {
        nothing: {},
        "no HOME": { HOME: undefined },
        "no state folder": { WORKIT_STATE_DIR: path.join(blocked, "state") },
        "no PATH": { PATH: "/nowhere" },
      };
      for (const [what, env] of Object.entries(cases)) {
        // An empty PATH has no `cat` for the program either.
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
    `Given ${host} and an installed program, Then it answers only the plugin of its own version`,
    async () => {
      const at = machine(host);
      const install = path.join(at.home, "install");
      const dir = path.join(install, "current/node_modules/@workit-dev/program-any-system");
      at.script(path.join(dir, "bin/workit-program"), ANSWERS);
      const on = { WORKIT_PROGRAM: "1", WORKIT_INSTALL_ROOT: install };
      const release = (version: string) =>
        writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ version }, null, 2)}\n`);
      release("5.2.0");
      expect((await at.run(on)).stdout).toBe(`${ANSWER}\n`);
      release("5.1.0");
      expect((await at.run(on)).stdout).toMatch(DENIED);
      // Off, as it is released: no one asks it.
      release("5.2.0");
      expect((await at.run({ WORKIT_INSTALL_ROOT: install })).stdout).toBe("{}\n");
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
        expect((await ask(other)).stdout, other).toBe(judged);
      expect((await ask("echo '{}'", 0o644)).stdout).toBe(judged);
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
        spawnSync("/bin/sh", ["-c", "./bin/launch-mcp"], {
          cwd: at.plugin,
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
      expect(none.stderr, host).toContain("MCP server unavailable: no Node 24");
      program("5.2.0");
      expect(start().stdout, host).toBe("program ./dist/launch-mcp.js\ntalk");
      const node = { WORKIT_NODE: at.node(path.join(at.home, "node"), "node") };
      const judged = "node ./bin/launch-mcp.mjs\ntalk";
      expect(start({ ...node, WORKIT_PROGRAM: "0" }).stdout, host).toBe(judged);
      program("5.1.0");
      expect(start(node).stdout, host).toBe(judged);
      at.script(path.join(at.home, "program"), "#!/bin/sh\nexec sleep 50\n", 0o644);
      expect(start(node).stdout, host).toBe(judged);
    }
  },
  60_000,
);

/** A Node that starts, and whose hook ends with `code` after `first`. */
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
      // With the program on, nobody judged it.
      const on = { ...other, WORKIT_PROGRAM: "1", WORKIT_INSTALL_ROOT: path.join(at.home, "none") };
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

// Claude Code and Codex have a command of their own there.
test.if(posix)("Given Antigravity on Windows, Then Node goes first and alone", () => {
  const host = "antigravity";
  {
    const at = machine(host);
    at.node(path.join(at.tools, "node"), "node");
    const env = { OS: "Windows_NT", PATH: at.tools, CLAUDE_PLUGIN_ROOT: at.plugin, HOME: at.home };
    const ran = spawnSync(
      "/bin/sh",
      ["-c", command[host].replaceAll("${PLUGIN_ROOT}", at.plugin)],
      { cwd: at.plugin, env, input: at.payload(), encoding: "utf8", timeout: 20_000 },
    );
    expect(ran.stdout, host).toBe(`node ${at.entry}\n${at.payload()}`);
  }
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
