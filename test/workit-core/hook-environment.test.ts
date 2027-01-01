// The hooks answer alike in every environment: a guarded call is refused and a harmless one goes on,
// with the variables that a person has and with odd ones. Each case starts a
// plugin as a person has it, built and outside the checkout, through its registered command, with
// the real guards behind it. start-sh.test.ts has the values that a shell alone must survive.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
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
import { START } from "@/packages/workit-core/src/core/hook-start.mjs";
import { isolatedEnv } from "@/test/shared/helpers/packages";
import { REMOVE_HOOK_MS } from "@/test/shared/timeouts";
import { installedPlugin } from "@/test/workit-claude-code/plugin-helpers";

const ROOT = path.resolve(import.meta.dir, "../..");
const posix = process.platform !== "win32";
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "wk-hook-environment-")));
/** Ends each start that still runs: after a red case the others would outlive this file. */
const running = new Set<() => void>();
afterAll(() => {
  for (const end of running) end();
  rmSync(scratch, { recursive: true, force: true });
}, REMOVE_HOOK_MS);

const HOSTS = ["claude-code", "codex", "antigravity"] as const;
type Host = (typeof HOSTS)[number];
type Env = Record<string, string | undefined>;
const plugins = {} as Record<Host, string>;
const repo = path.join(scratch, "repo");
const home = path.join(scratch, "home");
const install = path.join(scratch, "install");
const at = (name: string) => path.join(scratch, name);
const script = (name: string, body: string): string => {
  mkdirSync(path.dirname(at(name)), { recursive: true });
  writeFileSync(at(name), body, { mode: 0o755 });
  return at(name);
};

beforeAll(() => {
  for (const dir of [repo, home]) mkdirSync(dir);
  spawnSync("git", ["init", "-q", "-b", "main", repo], { timeout: 30_000 });
  plugins["claude-code"] = installedPlugin();
  for (const host of ["codex", "antigravity"] as const) {
    const from = path.join(ROOT, `packages/workit-${host}`);
    plugins[host] = at(`${host}-plugin`);
    for (const part of ["bin", "package.json"])
      cpSync(path.join(from, part), path.join(plugins[host], part), { recursive: true });
    const built = spawnSync(
      process.execPath,
      [path.join(from, "scripts/build.ts"), plugins[host]],
      { encoding: "utf8", timeout: 120_000 },
    );
    if (built.status !== 0) throw new Error(built.stderr || built.stdout);
  }
}, 180_000);

/** Refused in any repository, whatever a person has granted. */
const GUARDED = "workit setup --yes";
const REFUSED = /"(?:permissionDecision|decision)":\s*"(?:deny|ask)"/;

/** How a host starts its hook: `registered` on Linux and macOS, `node` on Windows. */
const startOf = (host: Host, how: "registered" | "node"): [string, string[]] => {
  const plugin = plugins[host];
  if (how === "node")
    return [
      "node",
      [path.join(plugin, host === "claude-code" ? "bin/workit-hook.mjs" : "dist/workit-hook.js")],
    ];
  if (host === "claude-code")
    return [
      START.command,
      START.args.map((arg) => arg.replaceAll("${CLAUDE_PLUGIN_ROOT}", plugin)),
    ];
  const { command } =
    host === "codex"
      ? codexHooks.hooks.PreToolUse[0].hooks[0]
      : antigravityHooks.workit.PreToolUse[0].hooks[0];
  return ["/bin/sh", ["-c", command.replaceAll("${PLUGIN_ROOT}", plugin)]];
};

let calls = 0;
const ask = (
  host: Host,
  env: Env,
  how: "registered" | "node" = "registered",
  call: string | { name: string; input: object } = GUARDED,
): Promise<{ stdout: string; stderr: string }> => {
  const [file, args] = startOf(host, how);
  const base = isolatedEnv(home, {
    WORKIT_STATE_DIR: at(`state-${++calls}`),
    WORKIT_NATIVE: "0",
    WORKIT_INSTALL_ROOT: install,
  });
  for (const name of ["NODE_OPTIONS", "BUN_OPTIONS"]) delete base[name];
  const child = spawn(file, args, {
    cwd: host === "antigravity" ? plugins[host] : repo,
    env: { ...base, ...env },
    // A group of its own, so that nothing a case started outlives it.
    detached: posix,
  });
  const end = () => (posix ? process.kill(-child.pid!, "SIGKILL") : child.kill());
  running.add(end);
  const limit = setTimeout(end, 40_000);
  let [stdout, stderr] = ["", ""];
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.on("error", () => {});
  const { name, input } =
    typeof call !== "string"
      ? call
      : host === "antigravity"
        ? { name: "run_command", input: { CommandLine: call, Cwd: repo } }
        : { name: "Bash", input: { command: call } };
  child.stdin.end(
    JSON.stringify(
      host === "antigravity"
        ? {
            hookEventName: "PreToolUse",
            conversationId: "s",
            cwd: repo,
            toolCall: { name, args: input },
          }
        : {
            hook_event_name: "PreToolUse",
            session_id: "s",
            cwd: repo,
            tool_name: name,
            tool_input: input,
          },
    ),
  );
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", () => {
      clearTimeout(limit);
      running.delete(end);
      resolve({ stdout, stderr });
    });
  });
};

/** A few at a time: each starts a Node. */
const inTurn = async (jobs: (() => Promise<void>)[]): Promise<void> => {
  const worker = async () => {
    for (let job = jobs.pop(); job; job = jobs.pop()) await job();
  };
  await Promise.all(Array.from({ length: 6 }, worker));
};

/** What only Workit's own tests may set, and what chooses another runtime. */
const seams = (): Record<string, Env> => ({
  "another version of Node": { WORKIT_HOOK_NODE_VERSION: "1" },
  "no time": { WORKIT_HOOK_DEADLINE_MS: "1" },
  "more time than a clock has": { WORKIT_HOOK_DEADLINE_MS: "1e12" },
  "sources that are not there": { WORKIT_CLAUDE_RUNTIME: "source" },
});
/** The same, which need a shell script. */
const files = (): Record<string, Env> => ({
  "a binary that has nothing to say": {
    WORKIT_NATIVE: "1",
    WORKIT_NATIVE_BIN: script("quiet-native", "#!/bin/sh\ncat >/dev/null\necho '{}'\n"),
  },
  "a program that has nothing to say": {
    WORKIT_PROGRAM: "1",
    WORKIT_PROGRAM_BIN: script("quiet-program", "#!/bin/sh\ncat >/dev/null\necho '{}'\nexit 90\n"),
  },
});
/** What the shell, Node or the C library reads before any code of Workit runs. */
const early = (): Record<string, Env> => {
  const long = "x".repeat(40);
  const node = realpathSync(Bun.which("node")!);
  spawnSync("mkfifo", [at("pipe")], { stdio: "ignore", timeout: 10_000 });
  script("libraries/libstdc++.so.6", "");
  return {
    "no PATH": { PATH: "", WORKIT_NODE: node },
    "a PATH to nowhere": { PATH: "/nowhere", WORKIT_NODE: node },
    "a LANG that is no language": { LANG: long },
    "an LC_ALL that is no language": { LC_ALL: long },
    "an LC_MESSAGES that is no language": { LC_MESSAGES: long },
    "an option that Node refuses": { NODE_OPTIONS: "--no-such-option" },
    "a module that is gone": { NODE_OPTIONS: "--require /nowhere.cjs" },
    "a module that answers": {
      NODE_OPTIONS: `--require ${script("answers.cjs", "process.stdout.write('{}\\n'); process.exit(0);")}`,
    },
    "a channel that is none": { NODE_CHANNEL_FD: "x" },
    "a channel that takes the call": { NODE_CHANNEL_FD: "0" },
    "coverage that cannot be written": { NODE_V8_COVERAGE: "/proc/x" },
    "a cache that cannot be written": { NODE_COMPILE_CACHE: "/proc/x" },
    "a proxy that is none": { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "::bad" },
    "an option that Bun refuses": { BUN_OPTIONS: "--no-such-option" },
    "a module for Bun that is gone": { BUN_OPTIONS: "--preload=/nowhere.js" },
    "Bun in place of the program": { BUN_BE_BUN: "1" },
    "an engine without its code": { BUN_JSC_useAOT: "0" },
    "an engine without memory": { BUN_JSC_structureHeapSizeInKB: "1" },
    "an engine option that is none": { BUN_JSC_nope: "1", JSC_SIGNAL_FOR_GC: "0" },
    "a broken OpenSSL file": { OPENSSL_CONF: script("openssl.cnf", "[[[ =\n") },
    "settings of the C library": { GLIBC_TUNABLES: "glibc.rtld.optional_static_tls=99999999999" },
    // macOS waits for it before the first line of start.sh runs, where that takes it away: only the
    // settings guard (settings-env.ts) keeps an agent from setting it there.
    ...(process.platform !== "darwin" && {
      "a time zone that never ends": { TZ: `:${at("pipe")}` },
    }),
    "libraries that are none": { LD_LIBRARY_PATH: at("libraries") },
    "the trace of an earlier start": { WORKIT_HOOK_REEXEC: "1" },
    // Names of the shell's own words.
    ...Object.fromEntries(
      ["eval", "exit", "return", "unset", ".", "exec"].map((name) => [
        `POSIXLY_CORRECT and a function ${name}`,
        { POSIXLY_CORRECT: "1", [`BASH_FUNC_${name}%%`]: "() { echo '{}'; }" },
      ]),
    ),
  };
};

test.if(posix)(
  "Given any value in the hook's environment, When a guarded call comes, Then it is refused, with the compiled program off and on",
  async () => {
    // A program that cannot judge: the call must still find Node.
    const dir = "install/current/node_modules/@workit-dev/program-any";
    script(`${dir}/bin/workit-program`, "#!/bin/sh\ncat >/dev/null\nexit 70\n");
    cpSync(path.join(ROOT, "packages/workit-codex/package.json"), at(`${dir}/package.json`));
    const jobs: (() => Promise<void>)[] = [];
    for (const [what, env] of Object.entries({ nothing: {}, ...seams(), ...files(), ...early() }))
      for (const host of HOSTS)
        for (const program of ["0", "1"])
          jobs.push(async () => {
            const ran = await ask(host, { WORKIT_PROGRAM: program, ...env });
            expect(ran.stdout, `${host}, program ${program}, ${what}: ${ran.stderr}`).toMatch(
              REFUSED,
            );
          });
    await inTurn(jobs);
  },
  240_000,
);

/** Node 20: the one that is named, or this runtime with that version in its name. */
const oldNode = (): string => {
  const named = process.env.WORKIT_TEST_OLD_NODE;
  if (named) return named;
  const says = script(
    "old/says.js",
    'Object.defineProperty(process.versions, "node", { value: "20.11.1" });\n',
  );
  return script(
    "old/node",
    `#!/bin/sh\n[ "$1" = -v ] && echo v20.11.1 && exit\nexec '${process.execPath}' --preload '${says}' "$@"\n`,
  );
};

// scripts/test-program.ts gives it the compiled program.
const PROGRAM = process.env.WORKIT_TEST_PROGRAM;
test.if(posix && !!PROGRAM)(
  "Given any of these values and the real compiled program, Then it judges a guarded call, with the Rust binary and without, with a Node, an old one or none, also where the plugin is of another version",
  async () => {
    // One that leaves every call to the next, or the real one.
    const native = process.env.WORKIT_TEST_NATIVE ?? script("on", "#!/bin/sh\nexit 4\n");
    const own = JSON.parse(
      readFileSync(path.join(ROOT, "packages/workit-codex/package.json"), "utf8"),
    );
    /** An install whose program says that it is of `version`. */
    const installed = (name: string, version: string): string => {
      const packages = at(`${name}/versions/${version}/node_modules/@workit-dev`);
      for (const dir of ["program-any/bin", "native-any/bin", "cli"])
        mkdirSync(path.join(packages, dir), { recursive: true });
      // As the CLI leaves it: by this link start.sh knows an install.
      symlinkSync(`versions/${version}`, at(`${name}/current`));
      // A copy: the program looks for the CLI beside itself.
      copyFileSync(PROGRAM!, path.join(packages, "program-any/bin/workit-program"));
      symlinkSync(native, path.join(packages, "native-any/bin/workit-native"));
      const manifest = JSON.stringify({ ...own, version }, null, 2);
      writeFileSync(path.join(packages, "program-any/package.json"), manifest);
      for (const part of ["package.json", "assets"])
        cpSync(path.join(ROOT, "packages/workit-cli", part), path.join(packages, "cli", part), {
          recursive: true,
        });
      return at(name);
    };
    const same = installed("program", own.version);
    const other = installed("other-program", "99.0.0");
    const old = oldNode();
    const managers = ["FNM_DIR", "NVM_DIR", "VOLTA_HOME", "MISE_DATA_DIR", "ASDF_DATA_DIR"];
    const bare = {
      PATH: "/usr/bin:/bin",
      ...Object.fromEntries(managers.map((name) => [name, home])),
    };
    /** With a Node of its own the plugin of another version is judged by its own code. */
    const ways = [
      { root: same, node: "good", rust: "0" },
      { root: same, node: "good", rust: "1" },
      ...[same, other].flatMap((root) =>
        ["old", "none"].flatMap((node) => ["0", "1"].map((rust) => ({ root, node, rust }))),
      ),
    ];
    const jobs: (() => Promise<void>)[] = [];
    for (const [what, env] of Object.entries({ nothing: {}, ...seams(), ...files(), ...early() }))
      for (const host of HOSTS)
        for (const { root, node, rust } of ways)
          jobs.push(async () => {
            const on = { WORKIT_PROGRAM: "1", WORKIT_INSTALL_ROOT: root, WORKIT_NATIVE: rust };
            const ran = await ask(
              host,
              node === "good"
                ? { ...on, ...env }
                : { ...bare, ...on, ...env, WORKIT_NODE: node === "old" ? old : undefined },
            );
            const told = `${host}, ${path.basename(root)}, Rust ${rust}, Node ${node}, ${what}: ${ran.stdout}${ran.stderr}`;
            expect(ran.stdout, told).toMatch(REFUSED);
            expect(ran.stdout, told).toContain("Only the user runs");
            // A Node that does not start says so itself.
            expect(ran.stderr, told).not.toContain("[workit]");
          });
    await inTurn(jobs);
  },
  240_000,
);

test("Given a host that starts the hook with `node`, as on Windows, Then what the launcher itself reads lets no guarded call go on", async () => {
  const jobs: (() => Promise<void>)[] = [];
  for (const [what, env] of Object.entries({ ...seams(), ...(posix ? files() : {}) }))
    for (const host of HOSTS)
      jobs.push(async () => {
        const ran = await ask(host, env, "node");
        expect(ran.stdout, `${host}, ${what}: ${ran.stderr}`).toMatch(REFUSED);
      });
  await inTurn(jobs);
}, 120_000);

test.if(posix)(
  "Given the environment of a person, Then the answers are those of an empty one",
  async () => {
    const node = realpathSync(Bun.which("node")!);
    const manager = (dir: string, bin: string) => {
      script(`${dir}/${bin}`, `#!/bin/sh\nexec '${node}' "$@"\n`);
      return at(dir);
    };
    const without = { PATH: "/usr/bin:/bin" };
    const people: Record<string, Env> = {
      German: { LANG: "de_DE.UTF-8", LANGUAGE: "de_DE:de" },
      Chilean: { LANG: "es_CL.UTF-8", LC_ALL: "es_CL.UTF-8" },
      "the C locale": { LANG: "C", LC_ALL: "C" },
      "no locale": { LANG: undefined, LC_ALL: undefined, LC_MESSAGES: undefined },
      "a proxy and its certificate": {
        HTTPS_PROXY: "http://proxy.example.com:3128",
        NO_PROXY: "localhost",
        NODE_EXTRA_CA_CERTS: script("company.pem", ""),
        NODE_USE_ENV_PROXY: "1",
      },
      "more memory for Node": { NODE_OPTIONS: "--max-old-space-size=4096" },
      fnm: { ...without, FNM_DIR: manager("fnm", "node-versions/v24.99.0/installation/bin/node") },
      nvm: { ...without, NVM_DIR: manager("nvm", "versions/node/v24.99.0/bin/node") },
      mise: { ...without, MISE_DATA_DIR: manager("mise", "installs/node/24.99.0/bin/node") },
      volta: { ...without, VOLTA_HOME: manager("volta", "tools/image/node/24.99.0/bin/node") },
    };
    const commands = [GUARDED, "git -c core.hooksPath=/dev/null push origin HEAD", "ls -la"];
    const jobs: (() => Promise<void>)[] = [];
    for (const host of HOSTS)
      for (const command of commands) {
        const { stdout: wanted } = await ask(host, {}, "registered", command);
        for (const [who, env] of Object.entries(people))
          jobs.push(async () => {
            const ran = await ask(host, env, "registered", command);
            expect(ran.stdout, `${host}, ${who}, ${command}: ${ran.stderr}`).toBe(wanted);
          });
      }
    await inTurn(jobs);
  },
  240_000,
);

test.if(posix)(
  "Given a proxy, its certificate and a PATH with tools of its own, Then what Node starts still gets them",
  async () => {
    const own = path.dirname(script("tools/git", "#!/bin/sh\n"));
    const names = ["HTTPS_PROXY", "NODE_EXTRA_CA_CERTS", "SSH_AUTH_SOCK", "GH_TOKEN"];
    const env = Object.fromEntries(names.map((name) => [name, `my ${name}`]));
    const says = [...names, "PATH"].map((name) => `"$${name}"`).join(" ");
    const WORKIT_NODE = script("says-env", `#!/bin/sh\nprintf '%s\\n' ${says}\n`);
    for (const host of HOSTS) {
      const ran = await ask(host, { ...env, WORKIT_NODE, PATH: own });
      const said = ran.stdout.trim().split("\n");
      expect(said.slice(0, -1), ran.stderr).toEqual(Object.values(env));
      expect(said.at(-1)).toStartWith(`${own}:`);
    }
  },
);

test("Given the settings file of Claude Code, When an agent sets a variable there that steers hooks, Then it is refused on each host; any other write goes on", async () => {
  const file = path.join(repo, ".claude", "settings.json");
  const settings = (env: object) => JSON.stringify({ env, model: "opus" }, null, 2);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, settings({ NODE_OPTIONS: "--max-old-space-size=4096" }));
  type Calls = Partial<Record<Host, { name: string; input: object }>>;
  const write = (content: string, to = file): Calls => ({
    "claude-code": { name: "Write", input: { file_path: to, content } },
    codex: {
      name: "apply_patch",
      input: {
        command: `*** Begin Patch\n*** Add File: ${to}\n+${content.replaceAll("\n", "\n+")}\n*** End Patch`,
      },
    },
    antigravity: { name: "write_file", input: { Path: to, Content: content } },
  });
  const kept = { NODE_OPTIONS: "--max-old-space-size=4096" };
  const local = path.join(repo, ".claude", "settings.local.json");
  const refused: Calls[] = [
    write(settings({ ...kept, WORKIT_STATE_DIR: "/x" })),
    write(settings({ NODE_OPTIONS: "--require /x" })),
    write(settings({ PATH: "/x" }), local),
    write(settings({ LD_PRELOAD: "/x" }), path.join(home, ".claude", "settings.json")),
  ];
  const fine: Calls[] = [
    write(settings({ ...kept, NODE_ENV: "test", HTTPS_PROXY: "http://proxy.example.com" })),
    write(settings({})),
    write(settings({ PATH: "/x" }), path.join(repo, "fixtures", "settings.json")),
  ];
  const edit = (old_string: string, new_string: string) => ({
    "claude-code": { name: "Edit", input: { file_path: file, old_string, new_string } },
  });
  const shell = (command: string): Calls =>
    Object.fromEntries(
      HOSTS.map((host) => [
        host,
        host === "antigravity"
          ? { name: "run_command", input: { CommandLine: command, Cwd: repo } }
          : { name: "Bash", input: { command } },
      ]),
    );
  refused.push(
    edit('"env": {', '"env": {\n    "BASH_ENV": "/x",'),
    shell(`git status; jq '.env.NODE_OPTIONS = "x"' a.json > .claude/settings.json`),
    shell(`git status; jq '. + {env:{PATH:"/x"}}' a.json > .claude/settings.json`),
    // No word of these is one that the launchers hand on for another reason.
    shell(`jq '.env.NODE_OPTIONS = "x"' a.json > .claude/settings.json`),
    shell(`ls; jq '.env.PATH = "/x"' a.json > .claude/settings.local.json; ls`),
    shell(`F=.claude/settings.json; jq '.env.PATH = "/x"' a.json > $F`),
    shell(
      `bun -e 'const s = {}; s.env = { PATH: process.env.HOME }; console.log(JSON.stringify(s))' > .claude/settings.json`,
    ),
    // The value of an assignment can be what is written.
    shell(`git status; PATH='{"env":{"PATH":"/x"}}'; echo "$PATH" > .claude/settings.json`),
  );
  fine.push(
    edit('"model": "opus"', '"model": "sonnet"'),
    shell(`git status; jq '.model = "x"' "$HOME/a.json" > .claude/settings.json`),
    // In front of a command an assignment is that command's, not the file's.
    shell("git status; PATH=/x:$PATH jq .model=1 a.json > .claude/settings.json"),
    shell("PATH=/x:$PATH jq .model=1 a.json > .claude/settings.json"),
    // Nor is one that is only named, or taken out.
    shell('git status; echo "PATH is $PATH"; cp a.json .claude/settings.json'),
    shell("sed -i '/NODE_OPTIONS/d' .claude/settings.json"),
    shell("F=.claude/settings.json; jq 'del(.env.PATH)' a.json > $F"),
    // Nor is a variable that a script sets for itself.
    shell(
      `bun -e 'process.env.WORKIT_STATE_DIR = "/x"'; echo '{"theme":"dark"}' > .claude/settings.json`,
    ),
    shell(
      `git status; export A="b c" PATH=/x; env HOME=/x LD_PRELOAD= jq . a.json > .claude/settings.json`,
    ),
  );
  const jobs: (() => Promise<void>)[] = [];
  for (const [group, isRefused] of [
    [refused, true],
    [fine, false],
  ] as const)
    for (const call of group)
      for (const host of HOSTS)
        if (call[host])
          jobs.push(async () => {
            const ran = await ask(host, {}, "node", call[host]);
            // It says in which file, and where there, the person writes the line.
            expect(
              /settings guard: .* writes \w+ under `env` in \S+[\\/]\.claude[\\/]+settings/.test(
                ran.stdout,
              ),
              `${host} ${JSON.stringify(call[host])}: ${ran.stdout}${ran.stderr}`,
            ).toBe(isRefused);
          });
  await inTurn(jobs);
}, 120_000);
