// Two installers at once and an install killed at any step (audit S4): the
// installed CLI always starts. Real processes run installOwned on a temp HOME
// with a fake npm; each forces the bad order by patching node:fs in itself.
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import * as guarded from "@/packages/workit-cli/src/admin/guarded-fs";
import { installOwned, writeLaunchers } from "@/packages/workit-cli/src/install/owned";
import { entryOf, ownedPaths, ownedVersion } from "@/packages/workit-cli/src/install/paths";

setDefaultTimeout(120_000);

const NODE = Bun.which("node") ?? "";
const OWNED = path.resolve(import.meta.dir, "../../packages/workit-cli/src/install/owned.ts");
/** The installer built for Node, where a patched node:fs reaches every importer. */
let built = "";
beforeAll(async () => {
  built = mkdtempSync(path.join(os.tmpdir(), "wk-install-race-build-"));
  const out = await Bun.build({ entrypoints: [OWNED], target: "node", format: "esm" });
  expect(out.success).toBe(true);
  writeFileSync(path.join(built, "owned.mjs"), await out.outputs[0].text());
  writeFileSync(path.join(built, "installer.mjs"), INSTALLER);
});
afterAll(() => rmSync(built, { recursive: true, force: true }));
const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
const tempHome = () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "wk-install-race-"));
  homes.push(home);
  return home;
};
const envOf = (home: string) => ({ HOME: home, LOCALAPPDATA: path.join(home, "local") });

/** What npm leaves in a prefix: a package whose entry prints `version`. */
const stagePackage = (prefix: string, version: string) => {
  const pkg = path.join(prefix, "node_modules/@workit-dev/cli");
  mkdirSync(path.join(pkg, "dist"), { recursive: true });
  writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({ name: "@workit-dev/cli", version }),
  );
  writeFileSync(path.join(pkg, "dist/index.js"), `console.log(${JSON.stringify(version)});\n`);
};

/** An owned install of `versions`, the last one current. */
const installed = (home: string, ...versions: string[]) => {
  const paths = ownedPaths(envOf(home));
  for (const version of versions) stagePackage(path.join(paths.versions, version), version);
  symlinkSync(path.join(paths.versions, versions.at(-1)!), paths.current, "junction");
  return paths;
};

/** What the installed CLI prints, run the way the launcher runs it. */
const runCurrent = (home: string) => {
  const entry = entryOf(ownedPaths(envOf(home)).current);
  const ran = spawnSync(NODE, [entry, "--version"], { encoding: "utf8", timeout: 30_000 });
  return ran.stdout.trim() || ran.stderr;
};

/**
 * The installer process. `mode` is `slow-npm` (its npm waits for `gate`),
 * `pause` (waits for `gate`, at most 2 s, right after the swap), `kill:<n>`
 * (SIGKILL before its n-th filesystem change) or `plain`.
 */
const INSTALLER = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
const [version, mode, gate, ready] = process.argv.slice(2);
const real = { ...fs };
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const waitFor = (file, ms) => {
  for (let waited = 0; !real.existsSync(file) && waited < ms; waited += 10) sleep(10);
};
let changes = 0;
let armed = false;
const killAt = mode.startsWith("kill:") ? Number(mode.slice(5)) : 0;
for (const name of ["renameSync", "rmSync", "unlinkSync", "symlinkSync", "mkdirSync", "writeFileSync", "openSync", "linkSync"])
  fs[name] = (...args) => {
    if (armed && killAt && (changes += 1) === killAt) {
      process.kill(process.pid, "SIGKILL");
      sleep(10_000);
    }
    const result = real[name](...args);
    if (mode === "pause" && name === "renameSync" && path.basename(String(args[1])) === "current") {
      real.writeFileSync(ready, "");
      waitFor(gate, 2_000);
    }
    return result;
  };
syncBuiltinESMExports();
const { installOwned } = await import("./owned.mjs");
const run = async (_command, args) => {
  armed = false;
  const pkg = path.join(args[args.indexOf("--prefix") + 1], "node_modules/@workit-dev/cli");
  if (mode === "slow-npm") {
    real.writeFileSync(ready, "");
    waitFor(gate, 30_000);
    // npm writes into the prefix it was given; it does not make it again.
    if (!real.existsSync(args[args.indexOf("--prefix") + 1])) return { status: 1, stdout: "", stderr: "ENOENT" };
  }
  real.mkdirSync(path.join(pkg, "dist"), { recursive: true });
  real.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@workit-dev/cli", version }));
  real.writeFileSync(path.join(pkg, "dist/index.js"), "console.log(" + JSON.stringify(version) + ");\\n");
  armed = true;
  return { status: 0, stdout: "" };
};
armed = true;
const result = await installOwned(version, {
  env: process.env,
  node: { node: "node", npmCli: "npm-cli.js", version: "24.0.0" },
  run,
});
armed = false;
console.log(JSON.stringify(result));
process.exitCode = result.ok ? 0 : 1;
`;

const installer = (home: string, version: string, mode: string, gate = "", ready = "") =>
  Bun.spawn([NODE, path.join(built, "installer.mjs"), version, mode, gate, ready], {
    env: { ...process.env, PATH: process.env.PATH, ...envOf(home) },
    stdout: "pipe",
    stderr: "pipe",
  });
const finish = async (child: ReturnType<typeof installer>) => {
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out: out + err };
};
const waitFor = async (file: string) => {
  for (let waited = 0; !existsSync(file) && waited < 30_000; waited += 10) await Bun.sleep(10);
  expect(existsSync(file)).toBe(true);
};

test("Given an installer whose npm is still running, When a second one installs, Then both succeed and the CLI starts", async () => {
  const home = tempHome();
  installed(home, "1.0.0");
  const [gate, ready] = [path.join(home, "gate"), path.join(home, "ready")];
  const slow = installer(home, "2.0.0", "slow-npm", gate, ready);
  await waitFor(ready);
  const second = await finish(installer(home, "3.0.0", "plain"));
  writeFileSync(gate, "");
  const first = await finish(slow);
  expect(second.code, second.out).toBe(0);
  expect(first.code, first.out).toBe(0);
  expect(runCurrent(home)).toBe("2.0.0");
});

test("Given an installer between its swap and its cleanup, When a second one swaps, Then the version current points to is never removed", async () => {
  const home = tempHome();
  installed(home, "1.0.0");
  const [gate, ready] = [path.join(home, "gate"), path.join(home, "ready")];
  const first = installer(home, "2.0.0", "pause", gate, ready);
  await waitFor(ready);
  const second = await finish(installer(home, "3.0.0", "plain"));
  writeFileSync(gate, "");
  const done = await finish(first);
  expect(done.code, done.out).toBe(0);
  expect(second.code, second.out).toBe(0);
  expect(runCurrent(home)).toBe("3.0.0");
});

// Windows cannot replace a junction in one step; its launcher covers that kill (below).
test.skipIf(process.platform === "win32").each([
  ["an upgrade", "2.0.0", ["1.0.0", "2.0.0"]],
  ["a reinstall of the current version", "1.0.0", ["1.0.0"]],
])(
  "Given %s killed at any filesystem step, Then the CLI starts and the next install works",
  async (_name, version, allowed) => {
    let step = 1;
    for (; step < 60; step += 1) {
      const home = tempHome();
      installed(home, "0.9.0", "1.0.0");
      const killed = await finish(installer(home, version, `kill:${step}`));
      expect(allowed, `killed at step ${step}`).toContain(runCurrent(home));
      const next = await finish(installer(home, version, "plain"));
      expect(next.code, `after a kill at step ${step}: ${next.out}`).toBe(0);
      expect(runCurrent(home), `after a kill at step ${step}`).toBe(version);
      const { versions } = ownedPaths(envOf(home));
      expect(readdirSync(versions).filter((name) => name.startsWith("."))).toEqual([]);
      if (killed.code === 0) break;
    }
    // The loop ended on a run no kill reached, after several that one did.
    expect(step).toBeGreaterThan(4);
    expect(step).toBeLessThan(60);
  },
);

const fakeNpm = async (_command: string, args: string[]) => {
  stagePackage(args[args.indexOf("--prefix") + 1], args.at(-1)!.split("@").at(-1)!);
  return { status: 0, stdout: "" };
};
const node = { node: NODE, npmCli: "npm-cli.js", version: "24.0.0" };

test("Given Windows refuses to put the new link in place, Then current still points to the old version and the install fails", async () => {
  const home = tempHome();
  const env = envOf(home);
  const { root, current, versions } = ownedPaths(env, "win32");
  stagePackage(path.join(versions, "1.0.0"), "1.0.0");
  symlinkSync(path.join(versions, "1.0.0"), current, "junction");
  const rename = guarded.renameSync;
  let refused = 0;
  const spy = spyOn(guarded, "renameSync").mockImplementation((from, to) => {
    // Every try: the real Windows retries. The old link going back is let through.
    if (String(to) === current && path.basename(String(from)) !== ".current-old") {
      refused += 1;
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    }
    rename(from, to);
  });
  let result;
  try {
    result = await installOwned("2.0.0", { env, platform: "win32", node, run: fakeNpm }).catch(
      (error: Error) => ({ ok: false, reason: error.message }),
    );
  } finally {
    spy.mockRestore();
  }
  expect(refused).toBeGreaterThan(0);
  expect(result.ok).toBe(false);
  expect(ownedVersion(env, "win32")).toBe("1.0.0");
  expect(readdirSync(root).filter((name) => name.startsWith("."))).toEqual([]);
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "Given an old version that cannot be removed, When a new one is installed, Then the install still succeeds",
  async () => {
    const home = tempHome();
    const env = envOf(home);
    const { versions } = installed(home, "0.8.0", "1.0.0");
    const stuck = path.join(versions, "0.8.0");
    chmodSync(stuck, 0o555);
    try {
      const result = await installOwned("2.0.0", { env, node, run: fakeNpm });
      expect(result.ok).toBe(true);
    } finally {
      chmodSync(stuck, 0o755);
    }
    expect(ownedVersion(env)).toBe("2.0.0");
  },
);

/** An install killed between the two renames of a Windows swap. */
const killedInSwap = (home: string, version: string) => {
  const env = envOf(home);
  const paths = ownedPaths(env, "win32");
  const dir = path.join(paths.versions, version);
  stagePackage(dir, version);
  symlinkSync(dir, path.join(paths.root, ".current-old"), "junction");
  return { env, dir, paths };
};

test.if(process.platform === "win32")(
  "Given an install killed inside the swap, When the real workit.cmd runs, Then the old version starts, and the next install removes .current-old",
  async () => {
    const home = tempHome();
    const { env, paths } = killedInSwap(home, "1.0.0");
    writeLaunchers({ env, installNode: NODE });
    const launch = () => {
      const ran = spawnSync(
        process.env.ComSpec ?? "cmd.exe",
        ["/d", "/s", "/c", `""${paths.launcher}" --version"`],
        {
          encoding: "utf8",
          timeout: 30_000,
          windowsVerbatimArguments: true,
          env: { ...process.env, PATH: process.env.PATH, WORKIT_NODE: "" },
        },
      );
      return ran.stdout.trim() || ran.stderr;
    };
    expect(existsSync(paths.current)).toBe(false);
    expect(launch()).toBe("1.0.0");
    expect((await installOwned("2.0.0", { env, node, run: fakeNpm })).ok).toBe(true);
    expect(launch()).toBe("2.0.0");
    expect(readdirSync(paths.root)).not.toContain(".current-old");
  },
);

// `workit uninstall` runs from the launcher it removes; a second line in it was
// read too late, and a finished uninstall ended with exit code 1.
test.if(process.platform === "win32").each([0, 7])(
  "Given the CLI removes the workit.cmd that runs it, When it exits %d, Then so does workit.cmd, without a word",
  async (code) => {
    const { env, paths } = killedInSwap(tempHome(), "1.0.0");
    writeLaunchers({ env, installNode: NODE });
    writeFileSync(
      entryOf(path.join(paths.versions, "1.0.0")),
      `require("node:fs").rmSync(${JSON.stringify(path.dirname(paths.launcher))}, { recursive: true });process.exit(${code});`,
    );
    const ran = spawnSync(
      process.env.ComSpec ?? "cmd.exe",
      ["/d", "/s", "/c", `""${paths.launcher}" uninstall"`],
      { encoding: "utf8", timeout: 30_000, windowsVerbatimArguments: true },
    );
    expect([ran.status, ran.stderr, existsSync(paths.launcher)]).toEqual([code, "", false]);
  },
);

test.each(["1.0.0", "2.0.0"])(
  "Given an install killed inside a Windows swap from 1.0.0, When %s is installed, Then the version still in use is kept until the end and .current-old goes",
  async (version) => {
    const { env, dir, paths } = killedInSwap(tempHome(), "1.0.0");
    const removed: string[] = [];
    const rm = guarded.rmSync;
    const spy = spyOn(guarded, "rmSync").mockImplementation((target, options) => {
      removed.push(String(target));
      rm(target, options);
    });
    let result;
    try {
      result = await installOwned(version, { env, platform: "win32", node, run: fakeNpm });
    } finally {
      spy.mockRestore();
    }
    expect(result.ok).toBe(true);
    // The only copy that starts, and the one the running CLI loads from.
    expect(removed).not.toContain(dir);
    expect(existsSync(entryOf(dir))).toBe(true);
    expect(ownedVersion(env, "win32")).toBe(version);
    expect(readdirSync(paths.root).toSorted()).toEqual(["current", "versions"]);
  },
);
