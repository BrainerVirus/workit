// The compiled program without npm and in the launcher and doctor (docs/agents/compiled.md).
// scripts/prove-program-install.ts does the same with a real program, on each system.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runDoctor } from "@/packages/workit-cli/src/admin/doctor";
import { launcherCmd, launcherScript } from "@/packages/workit-cli/src/install/launcher";
import { writeLaunchers } from "@/packages/workit-cli/src/install/owned";
import { applyOwnedRemoval, planOwnedRemoval } from "@/packages/workit-cli/src/install/remove";
import { planCli } from "@/packages/workit-cli/src/upgrade/plan";
import type { UpgradePlan } from "@/packages/workit-cli/src/upgrade/shared";
import { npmStandIn } from "@/packages/workit-cli/src/install/registry";
import cli from "@/packages/workit-cli/package.json";
import {
  INSTALL_MARK,
  PROGRAM_TARGETS,
  programFile,
  programPackage,
  programTarget,
} from "@/packages/workit-core/src/core/program-bin.mjs";
import { runCheckCommand } from "@/packages/workit-core/src/checks";
import { recordHookFailure } from "@/packages/workit-core/src/hooks/hook-runs";

const scratch = mkdtempSync(path.join(tmpdir(), "wk-program-install-"));
const PROGRAM = programPackage(programTarget());

const packed = (name: string, version: string): Buffer => {
  const dir = mkdtempSync(path.join(scratch, "pack-"));
  mkdirSync(path.join(dir, "package"));
  writeFileSync(path.join(dir, "package/package.json"), JSON.stringify({ name, version }));
  const run = spawnSync("tar", ["-czf", "one.tgz", "package"], { cwd: dir, timeout: 30_000 });
  expect(run.status, String(run.stderr)).toBe(0);
  return readFileSync(path.join(dir, "one.tgz"));
};

/** What the registry says of the program, where not the truth. */
let odd: "gone" | "unnamed" | null = null;
let server: ReturnType<typeof Bun.serve>;
let env: NodeJS.ProcessEnv;
beforeAll(() => {
  const files: Record<string, Buffer> = {
    "@workit-dev/cli": packed("@workit-dev/cli", "9.0.0"),
    [PROGRAM]: packed(PROGRAM, "9.0.0"),
    "@workit-dev/damaged": packed("@workit-dev/damaged", "9.0.0"),
  };
  server = Bun.serve({
    port: 0,
    fetch: (request) => {
      const at = decodeURIComponent(new URL(request.url).pathname).slice(1);
      if (odd === "gone" && at === PROGRAM) return new Response("{}", { status: 404 });
      if (at.endsWith(".tgz")) return new Response(new Uint8Array(files[at.slice(0, -4)]));
      if (!files[at]) return new Response("{}", { status: 404 });
      const sum = createHash("sha512")
        .update(at === "@workit-dev/damaged" ? "something else" : files[at])
        .digest("base64");
      const manifest = {
        name: at,
        version: "9.0.0",
        ...(at === "@workit-dev/cli"
          ? {
              optionalDependencies: {
                ...(odd === "unnamed" ? {} : { [PROGRAM]: "9.0.0" }),
                "@workit-dev/program-other-cpu": "9.0.0",
              },
            }
          : {}),
        dist: { tarball: `${server.url}${at}.tgz`, integrity: `sha512-${sum}` },
      };
      return Response.json({ "dist-tags": { latest: "9.0.0" }, versions: { "9.0.0": manifest } });
    },
  });
  env = { npm_config_registry: String(server.url) };
});
afterAll(() => {
  void server.stop(true);
  rmSync(scratch, { recursive: true, force: true });
});

test("Given no npm, When the CLI is installed, Then it comes with this system's program alone", async () => {
  const prefix = path.join(scratch, "whole");
  expect(await npmStandIn(["install", "--prefix", prefix, "@workit-dev/cli@latest"], env)).toBe(0);
  const at = (name: string) => path.join(prefix, "node_modules", name, "package.json");
  expect(JSON.parse(readFileSync(at("@workit-dev/cli"), "utf8")).version).toBe("9.0.0");
  expect(existsSync(at(PROGRAM))).toBe(true);
  expect(existsSync(at("@workit-dev/program-other-cpu"))).toBe(false);
});

test("Given a download that is not the registry's file, or a release that is not there, Then nothing is installed", async () => {
  for (const spec of ["@workit-dev/damaged@9.0.0", "@workit-dev/cli@9.9.9"]) {
    const prefix = path.join(scratch, spec);
    expect(await npmStandIn(["install", "--prefix", prefix, spec], env), spec).not.toBe(0);
    expect(existsSync(path.join(prefix, "node_modules")), spec).toBe(false);
  }
});

test("Given no npm and a release whose program is not there or not named, Then the install fails: nothing else could run it", async () => {
  for (odd of ["gone", "unnamed"] as const) {
    const prefix = path.join(scratch, odd);
    expect(await npmStandIn(["install", "--prefix", prefix, "@workit-dev/cli@9.0.0"], env)).toBe(1);
  }
  odd = null;
});

test("Given no program installed, Then the launcher of either system says nothing of one; with one, it starts first", () => {
  const options = { root: "/r", installNode: "/n/node" };
  expect(launcherScript(options)).not.toMatch(/program/);
  expect(launcherCmd(options)).not.toMatch(/program/);
  const sh = launcherScript({ ...options, program: "/r/p" });
  expect(sh.indexOf('become "$entry" "$@"')).toBeGreaterThan(0);
  expect(sh.indexOf('become "$entry"')).toBeLessThan(sh.indexOf('exec "$pick"'));
  const cmd = launcherCmd({ ...options, program: "/r/p" });
  const start = cmd.indexOf('"%WORKIT_EXE%" --program-version >nul 2>&1');
  expect(start).toBeGreaterThan(0);
  // A damaged file opens a dialog that waits: its size is compared before it is started.
  const size = cmd.indexOf('if not "%WORKIT_SIZE%"=="%WORKIT_WANT%" goto noprogram');
  expect(size).toBeGreaterThan(0);
  expect(size).toBeLessThan(start);
  // A crash ends in a negative code, which `if errorlevel` takes for a good one.
  expect(cmd).toContain('if "%ERRORLEVEL%"=="0" (');
  expect(cmd).not.toMatch(/if (?:not )?errorlevel/i);
  // Both launchers turn it off by the same words.
  expect(sh).toContain(" in 0|false|off|no) ;;");
  expect(cmd).toContain('for %%V in (0 false off no) do if /i "%WORKIT_PROGRAM%"=="%%V" goto node');
});

test.if(process.platform !== "win32")(
  "Given a program that started once, Then the command starts it once, and again for its version only when it changed or did not come up",
  () => {
    const root = path.join(scratch, "once");
    const program = path.join(root, "bin/workit-program");
    const entry = path.join(root, "current/node_modules/@workit-dev/cli/dist/index.js");
    for (const file of [program, entry]) mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(entry, "");
    const log = path.join(root, "log");
    /** Written long ago, as npm writes it; `up`: whether it comes up and says so. */
    const write = (up: boolean, at = new Date("2020-01-01")) => {
      const says = up ? 'echo 1 >"$0.started"\n  echo ran' : "kill -9 $$";
      writeFileSync(
        program,
        `#!/bin/sh\necho "$1" >>'${log}'\ncase $1 in\n--program-version) ${up ? "echo workit-program 9.0.0" : "kill -9 $$"} ;;\n*) ${says} ;;\nesac\n`,
        { mode: 0o755 },
      );
      utimesSync(program, at, at);
    };
    const launcher = path.join(root, "workit");
    const node = path.join(root, "node");
    writeFileSync(node, "#!/bin/sh\necho node\n", { mode: 0o755 });
    writeFileSync(launcher, launcherScript({ root, installNode: node, program }), { mode: 0o755 });
    /** What the command printed, and what the program was started for. */
    const run = () => {
      rmSync(log, { force: true });
      const bare = { HOME: root, PATH: "/usr/bin:/bin", WORKIT_NODE: node };
      const ran = spawnSync(launcher, ["list"], { env: bare, encoding: "utf8", timeout: 30_000 });
      const starts = readFileSync(log, "utf8").trim().split("\n");
      return { out: ran.stdout, starts, said: ran.stderr };
    };
    const check = "--program-version";
    write(true);
    expect(run()).toEqual({ out: "ran\n", starts: [check, entry], said: "" });
    for (let i = 0; i < 2; i++) expect(run()).toEqual({ out: "ran\n", starts: [entry], said: "" });
    // Another file in its place, as an upgrade or damage leaves it.
    write(true, new Date(Date.now() + 60_000));
    expect(run().starts).toEqual([check, entry]);
    write(true);
    expect(run().starts).toEqual([entry]);
    // Blocked from now on, with nothing to see in the file: one command is lost, and Node does the next.
    write(false);
    expect(run()).toMatchObject({ out: "", starts: [entry] });
    for (let i = 0; i < 2; i++) {
      const next = run();
      expect(next).toMatchObject({ out: "node\n", starts: [check] });
      expect(next.said).toMatch(/^workit: the compiled program .* does not start; Node runs .*\n$/);
    }
    // And with no Node either: one line, with the command that installs it again.
    rmSync(node);
    const last = spawnSync(launcher, ["list"], {
      env: { HOME: root, PATH: "/usr/bin:/bin" },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect([last.status, last.stdout]).toEqual([127, ""]);
    expect(last.stderr).toMatch(
      /^workit: .* does not start and .* no Node 24\+; .*install\.sh \| sh\n$/,
    );
  },
  60_000,
);

test.if(process.platform !== "win32")(
  "Given Bun's own variables in the person's environment, Then the program starts without them, and a check and Node get the one that is theirs",
  async () => {
    const root = path.join(scratch, "bun-options");
    const program = path.join(root, "bin/workit-program");
    const entry = path.join(root, "current/node_modules/@workit-dev/cli/dist/index.js");
    const node = path.join(root, "node");
    const launcher = path.join(root, "workit");
    const print = 'echo "${BUN_OPTIONS-none} ${BUN_BE_BUN-none} ${WORKIT_BUN_OPTIONS-none}"';
    const put = (file: string, text: string) => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `#!/bin/sh\n${text}\n`, { mode: 0o755 });
    };
    put(entry, "");
    put(
      program,
      `[ "$BUN_OPTIONS$BUN_BE_BUN" ] && exit 9\n[ "$1" = --program-version ] && echo 'workit-program 9.0.0' && exit\n${print}`,
    );
    put(node, print);
    writeFileSync(launcher, launcherScript({ root, installNode: node, program }), { mode: 0o755 });
    const run = (extra: Record<string, string>) =>
      spawnSync(launcher, ["list"], {
        env: { HOME: root, PATH: "/usr/bin:/bin", WORKIT_NODE: node, ...extra },
        encoding: "utf8",
        timeout: 30_000,
      }).stdout;
    const theirs = { BUN_OPTIONS: "--preload ./theirs.js", BUN_BE_BUN: "1" };
    expect(run({})).toBe("none none none\n");
    expect(run(theirs)).toBe("none none --preload ./theirs.js\n");
    expect(run({ ...theirs, WORKIT_PROGRAM: "0" })).toBe("--preload ./theirs.js 1 none\n");
    const check = await runCheckCommand(["/bin/sh", "-c", print], {
      cwd: root,
      env: { PATH: "/usr/bin:/bin", WORKIT_BUN_OPTIONS: "--smol" },
    });
    expect(check.log).toBe("--smol none none\n");
  },
);

test("Given an install whose launcher does not name its program, When an upgrade is planned, Then it is written once, an apostrophe in the path or not", () => {
  for (const name of ["plain", "o'brien"]) {
    const home = path.join(scratch, name);
    const root = path.join(home, "install");
    const owned: NodeJS.ProcessEnv = {
      HOME: home,
      PATH: process.env.PATH,
      WORKIT_INSTALL_ROOT: root,
      WORKIT_STATE_DIR: path.join(home, "state"),
      WORKIT_PROGRAM: "0",
    };
    const modules = path.join(root, "versions/9.0.0/node_modules");
    const put = (file: string, text: string) => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    };
    put(
      path.join(modules, "@workit-dev/cli/package.json"),
      JSON.stringify({ name: "@workit-dev/cli", version: "9.0.0" }),
    );
    put(path.join(modules, "@workit-dev/cli/dist/index.js"), "");
    symlinkSync(path.join(root, "versions/9.0.0"), path.join(root, "current"), "junction");
    writeLaunchers({ env: owned, installNode: "" });
    put(path.join(modules, PROGRAM, "bin", programFile()), "");
    const planned = (given: NodeJS.ProcessEnv): boolean => {
      const plan = { release: undefined, skipped: [], failed: [] } as unknown as UpgradePlan;
      planCli(plan, () => ({ status: 0, stdout: "9.0.0\n" }), { env: given, home });
      return plan.cli !== undefined;
    };
    expect(planned(owned), "the switch off").toBe(false);
    const mark = path.join(home, "state", INSTALL_MARK);
    expect(existsSync(mark)).toBe(false);
    const on = { ...owned, WORKIT_PROGRAM: "1" };
    expect(planned(on), name).toBe(true);
    writeLaunchers({ env: on, installNode: "" });
    expect(planned(on), name).toBe(false);
    // bin/start.sh reads it, until Workit is uninstalled.
    expect(existsSync(mark)).toBe(process.platform !== "win32");
    const current = path.join(root, "current");
    // Deleted by hand, all of it: an uninstall still has the mark to remove.
    rmSync(current);
    rmSync(root, { recursive: true });
    rmSync(path.join(home, ".local"), { recursive: true, force: true });
    const left = planOwnedRemoval(on);
    expect(left).toMatchObject(
      process.platform === "win32" ? [] : [{ kind: "remove", part: "mark", path: mark }],
    );
    expect(applyOwnedRemoval({ part: "mark", path: `${mark}s` }, on).status).toBe("failed");
    for (const step of left)
      if (step.kind === "remove") expect(applyOwnedRemoval(step, on).status).toBe("removed");
    expect(existsSync(mark)).toBe(false);
    expect(planOwnedRemoval(on)).toEqual([]);
  }
});

test.if(process.platform !== "win32")(
  "Given an install that is current and whose program is missing or does not start, When an upgrade is planned, Then it is installed again if the registry has it, else one line says so",
  () => {
    const home = path.join(scratch, "trouble");
    const root = path.join(home, "install");
    const on: NodeJS.ProcessEnv = {
      HOME: home,
      PATH: process.env.PATH,
      WORKIT_INSTALL_ROOT: root,
      WORKIT_STATE_DIR: path.join(home, "state"),
      WORKIT_PROGRAM: "1",
    };
    const modules = path.join(root, "versions/9.0.0/node_modules");
    const put = (file: string, text: string) => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text, { mode: 0o755 });
    };
    const release = (optionalDependencies?: object) =>
      put(
        path.join(modules, "@workit-dev/cli/package.json"),
        JSON.stringify({ name: "@workit-dev/cli", version: "9.0.0", optionalDependencies }),
      );
    release({ [PROGRAM]: "9.0.0" });
    put(path.join(modules, "@workit-dev/cli/dist/index.js"), "");
    symlinkSync(path.join(root, "versions/9.0.0"), path.join(root, "current"), "junction");
    const program = path.join(modules, PROGRAM, "bin", programFile());
    const starts = "#!/bin/sh\necho workit-program 9.0.0\n";
    put(program, starts);
    writeLaunchers({ env: on, installNode: "" });
    /** The plan, and how often the registry was asked for the program. */
    const planned = (has: boolean, given = on, stderr = "npm error code E404") => {
      const plan = { skipped: [], failed: [] } as unknown as UpgradePlan;
      let asked = 0;
      const npm = (_command: string, args: string[]) => {
        if (args[1] !== `${PROGRAM}@9.0.0`) return { status: 0, stdout: "9.0.0\n" };
        asked += 1;
        return has ? { status: 0, stdout: "9.0.0\n" } : { status: 1, stdout: "", stderr };
      };
      planCli(plan, npm, { env: given, home });
      const { install, program: why, latest } = plan.cli ?? {};
      return { install, why, latest, said: plan.skipped[0]?.reason, asked };
    };
    const current = { said: "already current (9.0.0)", asked: 0 };
    expect(planned(true)).toMatchObject(current);
    for (const [body, why] of [
      ["#!/bin/sh\nexit 1\n", "does not start"],
      ["#!/bin/sh\necho workit-program 8.0.0\n", "does not start"],
      [null, "is missing"],
    ] as const) {
      if (body === null) rmSync(program);
      else put(program, body);
      expect(planned(true), why).toMatchObject({ install: true, why, latest: "9.0.0", asked: 1 });
      const lacking = planned(false);
      expect(lacking.install, why).toBeUndefined();
      expect(lacking.said).toBe(
        `already current (9.0.0); its compiled program ${why} and the registry does not have ${PROGRAM}@9.0.0, so Node runs Workit`,
      );
      const silent = planned(false, on, "npm error code E502");
      expect(silent.said, why).toContain(`and the registry did not give ${PROGRAM}@9.0.0`);
    }
    // Turned off, or a release that came without one: nothing is missing.
    expect(planned(true, { ...on, WORKIT_PROGRAM: "0" })).toMatchObject(current);
    release();
    expect(planned(true)).toMatchObject(current);
  },
);

let homes = 0;
const row = (
  extra: Record<string, string>,
  stateDir?: string,
  platform: NodeJS.Platform = process.platform,
  id = "compiled_program",
) => {
  const home = path.join(scratch, `home-${(homes += 1)}`);
  mkdirSync(home, { recursive: true });
  return runDoctor({
    host: "cli",
    platform,
    cliVersion: cli.version,
    home,
    cwd: home,
    configDir: path.join(home, "config"),
    stateDir: stateDir ?? path.join(home, "state"),
    dev: path.join(home, "no-dev"),
    env: { HOME: home, PATH: process.env.PATH, ...extra },
    scopeProbe: () => ({ effective: false, supported: false, reason: "test", delegate: null }),
  }).checks.find((check) => check.id === id);
};

test("Given the program runs doctor and no node is on PATH, Then only Windows is told that its hooks need one", () => {
  const holder = globalThis as { workitCompiledParts?: unknown };
  holder.workitCompiledParts = {};
  try {
    const runtime = (platform: NodeJS.Platform) =>
      row({ PATH: path.join(scratch, "no-node") }, undefined, platform, "runtime");
    for (const platform of ["linux", "darwin"] as const)
      expect(runtime(platform), platform).toMatchObject({
        status: "pass",
        detail: expect.stringMatching(/no node is on PATH$/),
      });
    expect(runtime("win32")).toMatchObject({
      status: "warn",
      detail: expect.stringContaining("host hooks need one"),
      fix: expect.stringContaining("Put Node"),
    });
  } finally {
    delete holder.workitCompiledParts;
  }
});

test("Given the program turned off, Then doctor says so; asked for and not installed, that Node runs Workit", () => {
  // No row where no system has it.
  const off = row({ WORKIT_PROGRAM: "0" });
  if (PROGRAM_TARGETS.length === 0) expect(off).toBeUndefined();
  else
    expect(off).toMatchObject({
      status: "info",
      detail: expect.stringMatching(/Node runs Workit$/),
    });
  const absent = row({ WORKIT_PROGRAM: "1" });
  expect(absent?.status).toBe("info");
  expect(absent?.detail).toContain("Node runs Workit");
});

test.if(process.platform !== "win32")(
  "Given a program that starts, does not start, or left a hook to Node, Then doctor says which of them runs Workit",
  () => {
    const program = (name: string, body: string): Record<string, string> => {
      const file = path.join(scratch, name);
      writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return { WORKIT_PROGRAM: "1", WORKIT_PROGRAM_BIN: file };
    };
    const good = program("good", `echo workit-program ${cli.version}`);
    for (const platform of ["linux", "darwin", "win32"] as const)
      expect(row(good, undefined, platform), platform).toMatchObject({
        status: "pass",
        // There the hooks start with Node, which then asks the program.
        detail: `workit-program ${cli.version} runs the command and${platform === "win32" ? ", started by Node," : ""} the hooks`,
      });
    const bad = row(program("bad", "exit 3"));
    expect(bad?.status).toBe("warn");
    expect(bad?.detail).toMatch(/does not start \(exit 3\): Node runs Workit/);
    const state = path.join(scratch, "missed");
    recordHookFailure("codex", "program_fallback", "it was stopped by SIGKILL", {
      WORKIT_STATE_DIR: state,
    });
    const missed = row(good, state);
    expect(missed?.status).toBe("warn");
    expect(missed?.detail).toMatch(/codex 1x \(it was stopped by SIGKILL\)/);
  },
);
