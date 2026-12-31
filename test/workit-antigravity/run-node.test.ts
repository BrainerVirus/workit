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

test.skipIf(process.platform === "win32")(
  "G a node on the PATH that ran and failed, W the command goes on, T no second Node runs without the payload",
  () => {
    const { tools, home, state, node, run } = app();
    writeFileSync(path.join(tools, "node"), "#!/bin/sh\nexit 3\n");
    chmodSync(path.join(tools, "node"), 0o755);
    node(path.join(tools, "agy-node"), "own");
    const out = run({ WORKIT_NODE: node(path.join(home, "chosen"), "chosen") });
    expect(out.stdout).toBe("{}\n");
    expect(readHookRuns(state)).toEqual([]);
  },
);
