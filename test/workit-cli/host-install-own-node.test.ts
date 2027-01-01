// An old Node first on PATH, Workit running on a new one: the Antigravity
// plugin still installs and upgrades, run by Workit's own Node and its npx.
// Both Nodes are fakes (shell scripts) and npx is a fake: nothing is downloaded.
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  hostCommand,
  hostEnv,
  planHostInstall,
  runHostCommand,
  runHostInstall,
} from "@/packages/workit-cli/src/admin/host-install";
import { runUpgradeCommand, type UpgradeDeps } from "@/packages/workit-cli/src/upgrade";

const bun = process.execPath;
const temps: string[] = [];
afterEach(() => {
  Object.defineProperty(process, "execPath", { value: bun, configurable: true, writable: true });
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const script = (file: string, body: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
  chmodSync(file, 0o755);
};

/** `old/bin` first on PATH (Node 22 and its npx); `new/bin` as fnm lays a Node out. */
const machine = () => {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-own-node-")));
  temps.push(home);
  const oldBin = path.join(home, "old/bin");
  const newNode = path.join(home, "new/bin/node");
  script(
    path.join(oldBin, "node"),
    `#!/bin/sh\n[ "$1" = --version ] && { echo v22.23.4; exit 0; }\necho "ran on the old Node" >&2\nexit 1\n`,
  );
  script(path.join(oldBin, "npx"), `#!/bin/sh\necho "the old npx ran" >&2\nexit 1\n`);
  script(
    newNode,
    `#!/bin/sh\n[ "$1" = --version ] && { echo v24.0.0; exit 0; }\nexec "${bun}" "$@"\n`,
  );
  // Like the real one: npx starts the package's `#!/usr/bin/env node` program,
  // so PATH decides which Node that program gets.
  const npxCli = path.join(home, "new/lib/node_modules/npm/bin/npx-cli.js");
  script(
    npxCli,
    `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const run = spawnSync("node", [${JSON.stringify(path.join(home, "installer.js"))}, ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(run.status ?? 1);
`,
  );
  symlinkSync("../lib/node_modules/npm/bin/npx-cli.js", path.join(home, "new/bin/npx"));
  writeFileSync(
    path.join(home, "installer.js"),
    `const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const target = args[args.indexOf("--target") + 1];
const version = args.find((a) => a.startsWith("--package=")).split("@").at(-1);
fs.mkdirSync(path.join(target, "dist"), { recursive: true });
for (const file of ["plugin.json", "hooks.json", "mcp_config.json"])
  fs.writeFileSync(path.join(target, file), JSON.stringify({ name: "workit" }));
fs.writeFileSync(path.join(target, "dist/workit-hook.js"), "");
fs.writeFileSync(path.join(target, "package.json"), JSON.stringify({ name: "@workit-dev/antigravity", version }));
`,
  );
  const env = { HOME: home, PATH: oldBin, WORKIT_ANTIGRAVITY_DIR: "" };
  return { home, env, oldBin, newNode, npxCli };
};

const workitRunsOn = (node: string) =>
  Object.defineProperty(process, "execPath", { value: node, configurable: true, writable: true });

const target = (home: string) => path.join(home, ".gemini/config/plugins/workit");

/** Antigravity 4.3.0 installed, 4.4.0 on a fake registry; host commands really run. */
const installed = (m: ReturnType<typeof machine>) => {
  mkdirSync(path.join(target(m.home), "dist"), { recursive: true });
  for (const file of ["plugin.json", "hooks.json", "mcp_config.json"])
    writeFileSync(path.join(target(m.home), file), JSON.stringify({ name: "workit" }));
  writeFileSync(path.join(target(m.home), "dist/workit-hook.js"), "");
  writeFileSync(
    path.join(target(m.home), "package.json"),
    JSON.stringify({ name: "@workit-dev/antigravity", version: "4.3.0" }),
  );
  const ran: string[] = [];
  const out: string[] = [];
  const deps: UpgradeDeps = {
    home: m.home,
    env: m.env,
    run: (command, args) => {
      if (command === "npm") {
        if (args[2] === "version") return { status: 0, stdout: "4.4.0\n" };
        if (args[2] === "dist.tarball")
          return { status: 0, stdout: "https://registry.invalid/a.tgz\n" };
        const past = new Date(Date.now() - 600 * 60_000).toISOString();
        return {
          status: 0,
          stdout: JSON.stringify({ versions: ["4.4.0"], time: { "4.4.0": past } }),
        };
      }
      ran.push([command, ...args].join(" "));
      const step = hostCommand(command, args, { home: m.home, env: m.env });
      const result = runHostCommand(step, { home: m.home, env: m.env });
      return { status: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    },
    processes: () => [],
    doctor: () => ({ checks: [] }),
    out: { write: (text) => void out.push(text) },
    checkTarball: async () => 200,
    loginPath: () => null,
  };
  return { deps, ran, out };
};

test.skipIf(process.platform === "win32")(
  "Given Node 22 first on PATH and Workit on Node 24, When Antigravity is installed, Then Workit's Node and its npx run it",
  () => {
    const m = machine();
    workitRunsOn(m.newNode);
    const steps = planHostInstall("antigravity", { home: m.home, cwd: m.home, env: m.env });
    expect(steps.map((step) => step.command)).toEqual([m.newNode, m.newNode]);
    expect(steps[1].args.slice(0, 4)).toEqual([
      m.npxCli,
      "-y",
      "--package=@workit-dev/antigravity@latest",
      "workit-antigravity-install",
    ]);
    const result = runHostInstall(steps, undefined, { home: m.home, env: m.env });
    expect(result.results.map((one) => one.result.stderr).join("")).toBe("");
    expect(result.ok).toBe(true);
    expect(existsSync(path.join(target(m.home), "plugin.json"))).toBe(true);
  },
);

test.skipIf(process.platform === "win32")(
  "Given Node 22 first on PATH and Workit on Node 24, When upgrade refreshes Antigravity, Then the preview prints the command that runs",
  async () => {
    const m = machine();
    workitRunsOn(m.newNode);
    const { deps, ran, out } = installed(m);
    expect(await runUpgradeCommand(["--hosts=antigravity", "--json"], deps), out.join("")).toBe(0);
    const [planned] = JSON.parse(out.join("")).entries[0].commands;
    expect([planned.command, ...planned.args.slice(0, 2)]).toEqual([m.newNode, m.npxCli, "-y"]);
    out.length = 0;
    const code = await runUpgradeCommand(["--hosts=antigravity", "--yes"], deps);
    expect(code, out.join("")).toBe(0);
    expect(ran.filter((line) => line.includes("workit-antigravity-install"))).toEqual([
      [planned.command, ...planned.args].join(" "),
    ]);
    expect(
      JSON.parse(readFileSync(path.join(target(m.home), "package.json"), "utf8")).version,
    ).toBe("4.4.0");
  },
);

test.skipIf(process.platform === "win32")(
  "Given only Node 22, When the Antigravity install is planned, Then one plain line names it and says what to do",
  () => {
    const m = machine();
    const plan = () => planHostInstall("antigravity", { home: m.home, cwd: m.home, env: m.env });
    expect(plan).toThrow(
      `Workit needs Node.js 24 or newer, but found Node 22.23.4 at ${path.join(m.oldBin, "node")}: switch this terminal to Node 24 (install it first if you have none) and run this again`,
    );
  },
);

test.skipIf(process.platform === "win32")(
  "Given only Node 22, When upgrade plans Antigravity, Then its row is that one line and npx never runs",
  async () => {
    const m = machine();
    const { deps, ran, out } = installed(m);
    expect(await runUpgradeCommand(["--hosts=antigravity", "--yes"], deps)).toBe(1);
    expect(out.join("")).toMatch(
      /antigravity +FAILED +Workit needs Node\.js 24 or newer, but found Node 22\.23\.4 at /,
    );
    expect(ran).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "Given Workit runs on a binary named node-24, as on Fedora, When Antigravity is installed, Then that binary runs it",
  () => {
    const m = machine();
    const node24 = path.join(path.dirname(m.newNode), "node-24");
    symlinkSync("node", node24);
    workitRunsOn(node24);
    const steps = planHostInstall("antigravity", { home: m.home, cwd: m.home, env: m.env });
    expect(steps.map((step) => step.command)).toEqual([node24, node24]);
  },
);

test.skipIf(process.platform === "win32")(
  "Given another Node 24 first on PATH, When a host command runs, Then PATH stays as it is",
  () => {
    const m = machine();
    const other = path.join(m.home, "other/bin");
    script(path.join(other, "node"), "#!/bin/sh\necho v24.1.0\n");
    workitRunsOn(m.newNode);
    const PATH = [other, m.oldBin].join(path.delimiter);
    expect(hostEnv(m.home, { ...m.env, PATH }).PATH).toBe(PATH);
  },
);
