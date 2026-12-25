// `npx @workit-dev/cli@latest init` also installs the `workit` command. Every run has a
// temp HOME, a fake npm and a fake OpenCode; the launcher, the PATH probe and
// the host step run for real with the Node that runs the suite.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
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
import os from "node:os";
import path from "node:path";
import { type Io } from "@/packages/workit-cli/src/output";
import { planInitCli } from "@/packages/workit-cli/src/upgrade/init-cli";
import { run } from "@/packages/workit-cli/src/verbs/init";
import { spawnHeavyTimeout, windowsScaled } from "@/test/shared/timeouts";

setDefaultTimeout(spawnHeavyTimeout());

const NODE = Bun.which("node") ?? "";
const RUNNING = "4.2.0";
const scratch = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), "wk-init-cli-"));
const locks: string[] = [];
afterAll(() => {
  for (const dir of locks) chmodSync(dir, 0o755);
  rmSync(scratch, { recursive: true, force: true });
});

const write = (file: string, text: string, mode = 0o644) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  chmodSync(file, mode);
};

/** What npm leaves below `prefix` for the CLI: a package whose entry prints its version. */
const stage = (prefix: string, version: string): string => {
  const pkg = path.join(prefix, "node_modules/@workit-dev/cli");
  write(path.join(pkg, "package.json"), JSON.stringify({ name: "@workit-dev/cli", version }));
  write(
    path.join(pkg, "dist/index.js"),
    `#!/usr/bin/env node\nconsole.log("${version}");\n`,
    0o755,
  );
  return path.join(pkg, "dist/index.js");
};

let count = 0;
/** A home whose `init` was started by npx, with `global` as the version `workit` on PATH has. */
const world = ({ global, extra = {} }: { global?: string; extra?: NodeJS.ProcessEnv } = {}) => {
  const home = path.join(scratch, `home-${(count += 1)}`);
  const bin = path.join(home, "bin");
  const linked = path.join(home, ".local/bin/workit");
  write(path.join(bin, "opencode"), "#!/bin/sh\nexit 0\n", 0o755);
  // The adapter comes from a fixture checkout beside the fake host: no build is needed.
  for (const part of ["workit-opencode", "workit-core/skills"])
    cpSync(
      path.join(import.meta.dir, "../../packages", part),
      path.join(bin, "dev/packages", part),
      { recursive: true, filter: (source) => !source.includes(`${path.sep}node_modules`) },
    );
  symlinkSync(NODE, path.join(bin, "node"));
  if (global) symlinkSync(stage(path.join(home, "global/lib"), global), path.join(bin, "workit"));
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: `${path.dirname(linked)}:${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    WORKIT_STATE_DIR: path.join(home, "state"),
    WORKIT_DEV: path.join(bin, "dev"),
    WORKIT_TEST_RUN: process.env.WORKIT_TEST_RUN,
    ...extra,
  };
  const npm: string[] = [];
  const deps = {
    cliEntry: stage(path.join(home, ".npm/_npx/0a1b"), RUNNING),
    installNode: () => ({ node: NODE, npmCli: "npm-cli.js", version: "24.0.0" }),
    runAsync: async (_command: string, args: string[]) => {
      npm.push(args.at(-1)!);
      stage(args[args.indexOf("--prefix") + 1], args.at(-1)!.split("@").at(-1)!);
      return { status: 0, stdout: "" };
    },
  };
  const init = async (...argv: string[]) => {
    let out = "";
    const add = (text: string) => void (out += text);
    const io: Io = { json: false, cwd: home, env, stdout: add, stderr: add };
    const code = await run(argv, io, deps);
    return { code, out };
  };
  const hosts = () => path.join(home, ".config/opencode/opencode.json");
  return { home, linked, env, deps, npm, init, hosts };
};

test("Given npx and no workit on PATH, When init runs with --yes, Then the running version is the first thing it installs, and the hosts follow", async () => {
  const { init, linked, npm, env, hosts } = world();
  const { code, out } = await init("--yes");
  expect(out.split("\n")[0]).toBe(`+ install the workit command ${RUNNING}: ${linked}`);
  expect(out).toContain(`Installed   ${linked} — workit ${RUNNING}\n`);
  expect(npm).toEqual([`@workit-dev/cli@${RUNNING}`]);
  const shell = spawnSync("/bin/sh", ["-c", "workit --version"], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: windowsScaled(10_000),
  });
  expect(shell.stdout.trim(), shell.stderr).toBe(RUNNING);
  expect(readFileSync(hosts(), "utf8")).toContain("workit-opencode");
  expect(out.indexOf("Installed")).toBeLessThan(out.indexOf("opencode"));
  expect(code, out).toBe(0);
  // A second run finds the command and changes nothing.
  const again = await init("--yes");
  expect(again.out).not.toContain("the workit command");
  expect(npm).toHaveLength(1);
});

test("Given a workit on PATH, Then an equal or newer one is left alone and an older one is updated", () => {
  const lineFor = (global: string) => {
    const { env, deps } = world({ global });
    return planInitCli({ env, ...deps })?.line ?? null;
  };
  expect(lineFor(RUNNING)).toBeNull();
  expect(lineFor("4.10.0")).toBeNull();
  expect(lineFor("4.1.9")).toStartWith(`+ update the workit command 4.1.9 -> ${RUNNING}: `);
});

test("Given a local checkout, Then init offers no command", () => {
  const { env, deps } = world();
  expect(planInitCli({ env, ...deps, cliEntry: import.meta.path })).toBeNull();
});

test("Given --no-cli, Then only the hosts are set up", async () => {
  const { init, npm, linked, hosts } = world();
  const { code, out } = await init("--yes", "--no-cli");
  expect(code, out).toBe(0);
  expect(npm).toEqual([]);
  expect(existsSync(linked)).toBe(false);
  expect(existsSync(hosts())).toBe(true);
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "Given a folder that cannot be written, Then one command that helps is named and the hosts go on",
  async () => {
    const { init, home, hosts } = world();
    const locked = path.join(home, ".local");
    mkdirSync(locked);
    chmodSync(locked, 0o555);
    locks.push(locked);
    const { code, out } = await init("--yes");
    expect(out.match(/^ {2}run: .*$/gmu)).toEqual([
      `  run: sudo chown -R "$(id -un)" ${locked} && chmod -R u+w ${locked} && npx -y @workit-dev/cli@latest upgrade --cli --hosts=none --yes`,
    ]);
    expect(existsSync(hosts()), out).toBe(true);
    expect(code).toBe(1);
  },
);

test("Given the launcher's folder is not on PATH, Then the command is installed, its PATH line is named and init passes", async () => {
  const { init, env, linked, npm } = world();
  env.PATH = env.PATH!.split(":").slice(1).join(":");
  const { code, out } = await init("--yes");
  expect(existsSync(linked)).toBe(true);
  // For every new terminal and for this one.
  const line = `export PATH=${path.dirname(linked)}:"$PATH"`;
  expect(out).toContain(`run: printf '\\n%s\\n' '${line}' >> `);
  expect(out).toContain(` && ${line} && command -v workit`);
  expect(code, out).toBe(0);
  // The next run finds it installed, and still says why no shell does.
  const again = await init("--yes");
  expect(again.out).toContain(`workit ${RUNNING} is installed, but its folder is not on PATH`);
  expect(again.out).toContain(` && ${line} && command -v workit`);
  expect(again.out).not.toContain("Installed   ");
  expect(npm).toHaveLength(1);
  expect(again.code).toBe(0);
});

test("Given bunx, Then its own temporary copy is not taken for an installed command", () => {
  const { home, env, deps } = world();
  const copy = path.join(home, ".bun/install/cache/.bunx-1000/@workit-dev/cli@latest");
  const cliEntry = stage(copy, RUNNING);
  const bin = path.join(copy, "node_modules/.bin");
  mkdirSync(bin);
  symlinkSync(cliEntry, path.join(bin, "workit"));
  const plan = planInitCli({ env: { ...env, PATH: `${bin}:${env.PATH}` }, ...deps, cliEntry });
  expect(plan?.line).toStartWith(`+ install the workit command ${RUNNING}`);
});

test("Given an agent's session, Then --yes is refused with the command for the user, and nothing changes", async () => {
  const { init, npm, hosts } = world({ extra: { CLAUDECODE: "1" } });
  const { code, out } = await init("--yes");
  expect(code).toBe(3);
  expect(out).toContain("hand the user `workit init --yes`");
  expect(npm).toEqual([]);
  expect(existsSync(hosts())).toBe(false);
});
