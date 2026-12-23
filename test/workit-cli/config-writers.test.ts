// Two processes change different settings of one Workit config file at the same
// moment (audit S11): both changes survive. The first writer runs the real code
// on Node with node:fs patched to stop right before it replaces the file.
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { applySetupPreview, buildSetupPreview } from "@/packages/workit-cli/src/admin/setup";
import { createInitialDraft } from "@/packages/workit-cli/src/wizard-state";
import { configDir } from "@/packages/workit-core/src/core/workit-paths.mjs";

setDefaultTimeout(60_000);

const NODE = Bun.which("node") ?? "";
const REPO = path.resolve(import.meta.dir, "../..");
const dirs: string[] = [];
const temp = () => {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-config-writers-")));
  dirs.push(dir);
  return dir;
};
let built = "";
beforeAll(async () => {
  built = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-config-writers-build-")));
  const entry = path.join(built, "entry.ts");
  const from = (file: string) => JSON.stringify(path.join(REPO, "packages", file));
  writeFileSync(
    entry,
    `import { grantsHome, shownGrantsDir, writeGrants } from ${from("workit-core/src/autonomy.ts")};
import { runGrant } from ${from("workit-cli/src/verbs/grant.ts")};
import fs from "node:fs";
import { applyWorkspaceBranchPolicy } from ${from("workit-core/src/core/workspace-branch-policy.ts")};
import { mergeConfigValues, readConfig, writeConfig } from ${from("workit-core/src/core/config.ts")};
import { applySetupPreview, buildSetupPreview } from ${from("workit-cli/src/admin/setup.ts")};
import { runWorkspace } from ${from("workit-cli/src/verbs/workspace.ts")};
import { writeUpdatesMode } from ${from("workit-cli/src/update-settings.ts")};
const dir = process.env.WORKIT_CONFIG;
// Grants are read from the account's home: here only ever this test's.
grantsHome.resolve = () => process.env.HOME;
if (shownGrantsDir() !== dir) throw new Error("the grants dir is not the test's: " + shownGrantsDir());
const must = (result) => { if (!result.ok) throw new Error(JSON.stringify(result)); };
const setup = (workspaces) => {
  const values = { platforms: [], locale: "es-CL", branchPreset: "gitflow", branchAllowed: "", branchProtected: "", baseUrl: "", vcsProvider: "skip", workspaces, applyProject: false };
  const options = { dir, cwd: dir, env: process.env, home: process.env.HOME };
  // Read by the preview, before the pause.
  const preview = buildSetupPreview(values, options);
  return () => must(applySetupPreview(preview, { ...options, configDir: dir, stateDir: dir + "/state" }));
};
const verb = (run, argv, env, answer) => async () => {
  let out = "";
  const io = { cwd: dir, env, json: false, stdout: (text) => void (out += text), stderr: (text) => void (out += text) };
  const deps = { interactive: () => answer !== undefined, ask: async () => "", confirm: async () => answer };
  if ((await run(argv, io, deps)) !== 0) throw new Error(out);
};
const AGENT = { ...process.env, CLAUDECODE: "1" };
export const writers = {
  userLowers: () => verb(runGrant, ["set", "w", "pr=false"], process.env, true),
  agentKeeps: () => verb(runGrant, ["set", "w", "pr=true"], AGENT),
  setupLate: () => {
    const write = setup([]);
    fs.writeFileSync(dir + "/config.json", '{"locale":"en","localeOptions":["fr"]}');
    return write;
  },
  grant: () => () => must(writeGrants("w", [{ kind: "push", value: false }], dir)),
  endpoint: () => () => must(writeGrants("w", [], dir, "green")),
  policy: () => () => must(applyWorkspaceBranchPolicy({ workspace_root: process.env.CHECKOUT, env: process.env })),
  init: () => { const next = mergeConfigValues({ locale: "es-CL" }, readConfig()); return () => writeConfig(next); },
  updates: () => () => { const error = writeUpdatesMode(process.env, "off"); if (error) throw new Error(error); },
  setup: () => setup([]),
  workspace: () => verb(runWorkspace, ["set", "w", "docs=when-user-facing"], process.env),
};
`,
  );
  const out = await Bun.build({ entrypoints: [entry], target: "node", format: "esm" });
  expect(out.success, out.logs.join("\n")).toBe(true);
  writeFileSync(path.join(built, "writers.mjs"), await out.outputs[0].text());
  writeFileSync(
    path.join(built, "write.mjs"),
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const [name, file, gate, ready] = process.argv.slice(2);
const { writers } = await import("./writers.mjs");
const write = writers[name]();
let paused = !gate;
for (const [call, at] of [["renameSync", 1], ["writeFileSync", 0]]) {
  const real = fs[call];
  fs[call] = (...args) => {
    if (!paused && args[at] === file) {
      paused = true;
      fs.closeSync(fs.openSync(ready, "w"));
      for (let waited = 0; !fs.existsSync(gate) && waited < 1_500; waited += 10)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    return real(...args);
  };
}
syncBuiltinESMExports();
await write();
`,
  );
});
afterAll(() => rmSync(built, { recursive: true, force: true }));
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const world = (name: "config.json" | "workspaces.json", entry: object = {}) => {
  const home = temp();
  const dir = configDir({ HOME: home, USERPROFILE: home });
  const checkout = path.join(home, "repo");
  mkdirSync(dir, { recursive: true });
  mkdirSync(checkout);
  const file = path.join(dir, name);
  const glob = `${checkout.split(path.sep).join("/")}/**`;
  writeFileSync(
    file,
    name === "config.json"
      ? '{"locale":"en"}\n'
      : `${JSON.stringify({ workspaces: [{ name: "w", glob, ...entry }] })}\n`,
  );
  const run = async (writer: string, gate = "", ready = "") => {
    const child = Bun.spawn([NODE, path.join(built, "write.mjs"), writer, file, gate, ready], {
      cwd: home,
      env: {
        ...process.env,
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        WORKIT_CONFIG: dir,
        CHECKOUT: checkout,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    return { code, err };
  };
  return { home, dir, file, run, read: () => JSON.parse(readFileSync(file, "utf8")) };
};

/** `first` stops just before it replaces the file, `second` runs, then `first` goes on. */
const together = async (w: ReturnType<typeof world>, first: string, second: string) => {
  const [gate, ready] = [path.join(w.home, "gate"), path.join(w.home, "ready")];
  const one = w.run(first, gate, ready);
  for (let waited = 0; !existsSync(ready) && waited < 20_000; waited += 10) await Bun.sleep(10);
  expect(existsSync(ready), "the first writer never reached the file").toBe(true);
  const two = await w.run(second);
  writeFileSync(gate, "");
  const done = await one;
  return [done, two] as const;
};
const bothWrite = async (w: ReturnType<typeof world>, first: string, second: string) => {
  for (const done of await together(w, first, second)) expect(done.code, done.err).toBe(0);
};

test.each([
  ["init", "updates"],
  ["updates", "init"],
  ["setup", "updates"],
  ["updates", "setup"],
])(
  "Given %s and %s write config.json at once, Then the locale and the updates mode both survive",
  async (first, second) => {
    const w = world("config.json");
    await bothWrite(w, first, second);
    expect(w.read()).toMatchObject({ locale: "es-CL", updates: "off" });
  },
);

test.each([
  ["grant", "policy"],
  ["policy", "grant"],
])(
  "Given %s and %s write workspaces.json at once, Then the grant and the branch policy both survive",
  async (first, second) => {
    const w = world("workspaces.json");
    await bothWrite(w, first, second);
    const [entry] = w.read().workspaces;
    expect(entry.autonomy).toEqual({ push: false });
    expect(entry.branchPolicy).toBeDefined();
  },
);

test.each([
  ["workspace", "grant"],
  ["grant", "workspace"],
])(
  "Given %s set and %s set write workspaces.json at once, Then the docs mode and the grant both survive",
  async (first, second) => {
    const w = world("workspaces.json");
    await bothWrite(w, first, second);
    expect(w.read().workspaces[0]).toMatchObject({
      docs: "when-user-facing",
      autonomy: { push: false },
    });
  },
);

test("Given two grant sets at once, Then both survive", async () => {
  const w = world("workspaces.json");
  await bothWrite(w, "grant", "endpoint");
  expect(w.read().workspaces[0]).toMatchObject({
    autonomy: { push: false },
    defaultEndpoint: "green",
  });
});

const WRITERS = [
  ["init", "config.json"],
  ["updates", "config.json"],
  ["setup", "config.json"],
  ["grant", "workspaces.json"],
  ["policy", "workspaces.json"],
  ["workspace", "workspaces.json"],
] as const;

test.each(WRITERS)(
  "Given a lock left by a writer killed before it wrote its pid, or whose pid is reused, When %s writes %s, Then the write goes through",
  async (writer, name) => {
    for (const holder of ["", `${process.pid} reused\n`]) {
      const w = world(name);
      const before = readFileSync(w.file, "utf8");
      writeFileSync(`${w.file}.lock`, holder);
      // Left four seconds ago: a writer holds it for milliseconds.
      const then = (Date.now() - 4_000) / 1000;
      utimesSync(`${w.file}.lock`, then, then);
      const done = await w.run(writer);
      expect(done.code, done.err).toBe(0);
      expect(readFileSync(w.file, "utf8")).not.toBe(before);
      expect(existsSync(`${w.file}.lock`)).toBe(false);
    }
  },
);

/** A group of this user's that a new file does not get, when there is one. */
const otherGroup = process.getgroups?.().find((gid) => gid !== process.getgid?.());

test.skipIf(process.platform === "win32").each(WRITERS)(
  "Given a linked file with its own mode and group, When %s writes %s, Then the link, the mode and the group stay",
  async (writer, name) => {
    const w = world(name);
    const target = path.join(w.home, "dotfiles.json");
    renameSync(w.file, target);
    if (otherGroup !== undefined) chownSync(target, -1, otherGroup);
    chmodSync(target, 0o660);
    const { uid, gid } = statSync(target);
    symlinkSync(target, w.file);
    const before = readFileSync(target, "utf8");
    const done = await w.run(writer);
    expect(done.code, done.err).toBe(0);
    expect(lstatSync(w.file).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).not.toBe(before);
    expect(statSync(target)).toMatchObject({ uid, gid });
    expect(statSync(target).mode & 0o777).toBe(0o660);
  },
);

test("Given the user lowers a grant while an agent sets it as it was, Then the agent's raise is refused", async () => {
  const w = world("workspaces.json", { autonomy: { pr: true } });
  const [user, agent] = await together(w, "userLowers", "agentKeeps");
  expect(user.code, user.err).toBe(0);
  expect(w.read().workspaces[0].autonomy).toEqual({ pr: false });
  expect(agent.code).not.toBe(0);
  expect(agent.err).toContain("grant_raise_refused: raising pr");
});

test("Given an agent sets a grant as it was while the user lowers it, Then the lower value stays", async () => {
  const w = world("workspaces.json", { autonomy: { pr: true } });
  await bothWrite(w, "agentKeeps", "userLowers");
  expect(w.read().workspaces[0].autonomy).toEqual({ pr: false });
});

test("Given localeOptions change after setup's preview, When setup applies, Then they stay", async () => {
  const w = world("config.json");
  const done = await w.run("setupLate");
  expect(done.code, done.err).toBe(0);
  expect(w.read()).toMatchObject({ locale: "es-CL", localeOptions: ["fr"] });
});

test("Given a grant lowered after the setup wizard opened, When the wizard applies an edited workspace, Then it is refused and the grant stays lowered", () => {
  const w = world("workspaces.json", { autonomy: { pr: true } });
  const before = process.env.WORKIT_CONFIG;
  process.env.WORKIT_CONFIG = w.dir;
  try {
    const { values } = createInitialDraft();
    const lowered = w.read();
    lowered.workspaces[0].autonomy.pr = false;
    writeFileSync(w.file, JSON.stringify(lowered));
    const edited = {
      ...values,
      workspaces: values.workspaces.map((entry) => ({
        ...entry,
        docs: "when-user-facing" as const,
      })),
    };
    const options = { cwd: w.home, home: w.home, env: { ...process.env, HOME: w.home } };
    const preview = buildSetupPreview(edited, { ...options, dir: w.dir });
    const result = applySetupPreview(preview, {
      ...options,
      configDir: w.dir,
      stateDir: path.join(w.home, "state"),
    });
    expect(w.read().workspaces[0].autonomy.pr).toBe(false);
    expect(result.ok).toBe(false);
  } finally {
    if (before === undefined) delete process.env.WORKIT_CONFIG;
    else process.env.WORKIT_CONFIG = before;
  }
});
