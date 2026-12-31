// The plugin's hook command where the app has no `node` on its PATH: the desktop app started from
// a menu, whose login shell has none. Each case runs the command of hooks.json as the app does:
// through `sh`, from the plugin folder, with the payload on stdin.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { HOOK_NODE_FLOOR } from "@/packages/workit-core/src/core/node-resolve.mjs";
import { readHookRuns } from "@/packages/workit-core/src/hooks/hook-runs";
import hooks from "@/packages/workit-antigravity/hooks.json" with { type: "json" };
import { onNode } from "../shared/node-runtime";
import { tempRoot } from "../workit-core/hooks/hook-fixtures";

const root = tempRoot("wk-agy-run-node-");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const pkg = path.resolve(import.meta.dir, "../../packages/workit-antigravity");
const script = path.join(pkg, "bin/run-node.sh");
const command = hooks.workit.SessionStart[0].command;
const payload = JSON.stringify({ hookEventName: "SessionStart", conversationId: "x" });

let n = 0;
/** A home with the plugin and the shell tools, and no `node` anywhere on its PATH. */
const app = () => {
  const home = path.join(root, `home-${++n}`);
  const plugin = path.join(home, "plugin");
  const tools = path.join(home, "tools");
  const state = path.join(home, "state");
  for (const dir of [path.join(plugin, "bin"), path.join(plugin, "dist"), tools, state])
    mkdirSync(dir, { recursive: true });
  copyFileSync(script, path.join(plugin, "bin/run-node.sh"));
  for (const tool of ["sh", "sed", "head", "sort", "tail", "uname", "mkdir", "date", "cat"]) {
    const from = ["/usr/bin", "/bin"].map((dir) => path.join(dir, tool)).find((f) => existsSync(f));
    symlinkSync(from!, path.join(tools, tool));
  }
  /** A Node that says its name and gives back what it got. */
  const node = (file: string, name: string) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `#!/bin/sh\necho "${name} $*"\ncat\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const run = (extra: Record<string, string> = {}, input = payload) =>
    spawnSync("/bin/sh", ["-c", command], {
      cwd: plugin,
      input,
      encoding: "utf8",
      timeout: 30_000,
      env: { HOME: home, PATH: tools, WORKIT_STATE_DIR: state, ...extra },
    });
  return { home, tools, state, node, run };
};

test("every tool whose calls Workit reads is in the matcher of its event", () => {
  const matched = (event: "PreToolUse" | "PostToolUse") =>
    hooks.workit[event][0].matcher.split("|");
  // A question is kept before and closed after; a helper's role is noted before and settled after.
  for (const event of ["PreToolUse", "PostToolUse"] as const)
    expect(matched(event), event).toEqual(
      expect.arrayContaining(["run_command", "ask_question", "invoke_subagent"]),
    );
  expect(matched("PreToolUse")).toEqual(
    expect.arrayContaining(["edit_file", "write_file", "mcp_t3-code_delegate_task"]),
  );
});

test("every hook of the plugin runs the same command, and its floor is the hooks' floor", () => {
  const commands = [...JSON.stringify(hooks).matchAll(/"command":"([^"]*)"/g)].map((m) => m[1]);
  expect(commands.length).toBeGreaterThan(4);
  expect(new Set(commands)).toEqual(new Set([command]));
  expect(readFileSync(script, "utf8")).toContain(`floor=${HOOK_NODE_FLOOR[0]}\n`);
});

test.skipIf(process.platform === "win32")(
  "G no node on the PATH, W a hook runs, T it finds $WORKIT_NODE, then the recorded one, then the newest installed one, then the app's own, and that one gets the payload",
  () => {
    const { home, tools, state, node, run } = app();
    const said = (name: string) => `${name} ./dist/workit-hook.js\n${payload}`;
    node(path.join(tools, "agy-node"), "own");
    expect(run().stdout).toBe(said("own"));

    const fnm = (version: string) =>
      node(
        path.join(home, `.local/share/fnm/node-versions/v${version}/installation/bin/node`),
        `fnm-${version}`,
      );
    for (const version of ["22.23.4", "24.9.0", "24.20.0"]) fnm(version);
    expect(run().stdout).toBe(said("fnm-24.20.0"));

    const record = (version: string) =>
      writeFileSync(
        path.join(state, "node.json"),
        JSON.stringify({ path: node(path.join(home, "recorded"), "recorded"), version }),
      );
    record("22.1.0");
    expect(run().stdout).toBe(said("fnm-24.20.0"));
    record("24.1.0");
    expect(run().stdout).toBe(said("recorded"));

    const chosen = node(path.join(home, "chosen"), "chosen");
    expect(run({ WORKIT_NODE: chosen }).stdout).toBe(said("chosen"));
    expect(readHookRuns(state)).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "G no Node at all, W hooks run, T the session is told, each answer is JSON and doctor's record names the cause",
  () => {
    const { state, run } = app();
    const start = run();
    expect(start.status, start.stderr).toBe(0);
    const [step] = JSON.parse(start.stdout).injectSteps;
    expect(step.systemMessage.systemMessage).toContain("Workit hooks are off: no Node 24");
    expect(step.systemMessage.metadata.user_markdown).toContain("workit setup");
    const stop = '{"hookEventName": "Stop"}';
    for (let i = 0; i < 2; i++) expect(run({}, stop).stdout).toBe("{}\n");
    const rows = readHookRuns(state);
    expect(rows.map(({ host, event, count }) => `${host} ${event} ${count}`).toSorted()).toEqual([
      "antigravity_cli SessionStart 1",
      "antigravity_cli Stop 2",
    ]);
    expect(rows[0].failure).toContain("no Node 24 or newer was found");
  },
);

/** A Node that starts, and whose hook ends with 3 after `first`. */
const failing = (file: string, first: string) => {
  writeFileSync(file, `#!/bin/sh\n[ "$1" = -v ] && echo v24.3.0 && exit 0\n${first}\nexit 3\n`);
  chmodSync(file, 0o755);
  return file;
};
/** A version manager's shim in a folder without a version: it never becomes a Node. */
const shim = (file: string) => {
  writeFileSync(file, "#!/bin/sh\necho 'No version is set for command node' >&2\nexit 126\n");
  chmodSync(file, 0o755);
  return file;
};

test.skipIf(process.platform === "win32")(
  "G a node on the PATH that read the payload and failed, W the command goes on, T no second Node runs, the answer is one, and doctor's record names it",
  () => {
    const { tools, home, state, node, run } = app();
    failing(path.join(tools, "node"), "cat >/dev/null");
    node(path.join(tools, "agy-node"), "own");
    const out = run({ WORKIT_NODE: node(path.join(home, "chosen"), "chosen") });
    expect(out.status).toBe(0);
    expect(out.stdout).toBe("{}\n");
    expect(readHookRuns(state)).toEqual([
      expect.objectContaining({
        event: "unknown",
        count: 1,
        failure: "the hook ran on Node 24.3.0 and failed",
      }),
    ]);
  },
);

test.skipIf(process.platform === "win32")(
  "G a node that failed before it read the payload, W a session starts, T the agent is told",
  () => {
    const { tools, run } = app();
    failing(path.join(tools, "node"), "");
    const [step] = JSON.parse(run().stdout).injectSteps;
    expect(step.systemMessage.systemMessage).toContain("the hook ran on Node 24.3.0 and failed");
  },
);

test.skipIf(process.platform === "win32")(
  "G a node on the PATH that cannot start, W a hook runs, T the next Node that can gets the payload",
  () => {
    const { tools, home, state, node, run } = app();
    shim(path.join(tools, "node"));
    const recorded = (file: string) =>
      writeFileSync(
        path.join(state, "node.json"),
        JSON.stringify({ path: file, version: "24.1.0" }),
      );
    recorded(node(path.join(home, "recorded"), "recorded"));
    expect(run().stdout).toBe(`recorded ./dist/workit-hook.js\n${payload}`);
    recorded(shim(path.join(home, "recorded-shim")));
    node(path.join(tools, "agy-node"), "own");
    expect(run().stdout).toBe(`own ./dist/workit-hook.js\n${payload}`);
    expect(readHookRuns(state)).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "G only nodes that cannot start, W a session starts, T it is told and doctor's record names the cause",
  () => {
    const { tools, state, run } = app();
    shim(path.join(tools, "node"));
    expect(run().stdout).toContain("Workit hooks are off: no Node 24");
    expect(readHookRuns(state).map(({ event }) => event)).toEqual(["SessionStart"]);
  },
);

// Node only: Bun does not count what stdout wrote, and the app starts no hook on it.
test.skipIf(!onNode())(
  "G a hook that answered, W its process then fails, T it still ends with 0, so nothing answers after it",
  () => {
    const plugin = path.join(root, "built");
    const built = spawnSync(process.execPath, [path.join(pkg, "scripts/build.ts"), plugin], {
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(built.status, built.stderr).toBe(0);
    copyFileSync(path.join(pkg, "package.json"), path.join(plugin, "package.json"));
    const late = path.join(plugin, "late.mjs");
    writeFileSync(
      late,
      `const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (...args) => (setTimeout(() => { throw new Error("late"); }), write(...args));
await import("./dist/workit-hook.js");`,
    );
    const out = spawnSync("node", [late], {
      input: "{}",
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, WORKIT_STATE_DIR: path.join(root, "late-state") },
    });
    expect(out.stderr).toContain("late");
    expect(out.stdout.trim()).toBe("{}");
    expect(out.status).toBe(0);
  },
  150_000,
);
