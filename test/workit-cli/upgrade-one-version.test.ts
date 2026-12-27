// One version for all parts: a release publishes its packages one after the
// other, and an upgrade in that window must not leave plugins of one version
// beside the CLI of another. Fake registry and hosts, a temp HOME, no network.
import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { runUpgradeCommand, type UpgradeDeps } from "@/packages/workit-cli/src/upgrade";
import { run as upgradeVerb } from "@/packages/workit-cli/src/verbs/upgrade";
import { main } from "@/packages/workit-cli/src/main";
import { codexInventoryAnswer } from "./codex-fake";

const PARTS = ["cli", "claude-code", "opencode", "codex"] as const;
type Part = (typeof PARTS)[number];
type Versions = Record<Part, string>;
const all = (version: string): Versions => ({
  cli: version,
  "claude-code": version,
  opencode: version,
  codex: version,
});
const MINUTE = 60_000;

/** Every way a CLI is installed; `older` and `newer` hold a second version beside the first. */
type CliInstall =
  | "owned"
  | "npm-global"
  | "owned older, npm-global newer"
  | "owned newer, npm-global older"
  | "package run by path";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const write = (file: string, value: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
};

/**
 * A machine with the four parts installed at `installed`, and a registry that
 * holds each part's published versions and how many minutes ago each came.
 * Every host's own update command installs its package's latest, as the real
 * ones do.
 */
const machine = (
  installed: Versions,
  options: {
    opencodePin?: string;
    /** How the CLI got here (default: the owned install). */
    cliInstall?: CliInstall;
    /** npm's own answer for the publish times: none (a mirror), or that many minutes ahead. */
    time?: "none" | { ahead: number };
  } = {},
) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "wk-upgrade-one-"));
  homes.push(home);
  const now = Date.now();
  const history = (): Record<string, number> => ({ "3.2.0": 9_000, "3.3.0": 600 });
  const registry: Record<Part, Record<string, number>> = {
    cli: history(),
    "claude-code": history(),
    opencode: history(),
    codex: history(),
  };
  const publish = (version: string, parts: readonly Part[], minutesAgo = 5) => {
    for (const part of parts) registry[part][version] = minutesAgo;
  };
  const latest = (part: Part) => Object.keys(registry[part]).at(-1)!;
  const tarballCodes = new Map<string, number>();
  const setTarball = (part: Part, version: string, status: number) => {
    tarballCodes.set(`${part}@${version}`, status);
  };
  const state = { opencode: installed.opencode, codex: installed.codex, offline: false };

  const root = path.join(home, ".local/share/workit");
  const cliAt = (dir: string, version: string) =>
    write(path.join(dir, "node_modules/@workit-dev/cli/package.json"), {
      name: "@workit-dev/cli",
      version,
    });
  const kind = options.cliInstall ?? "owned";
  const own = (version: string) => {
    cliAt(path.join(root, "versions", version), version);
    symlinkSync(path.join("versions", version), path.join(root, "current"));
  };
  const npmGlobal = (version: string) => {
    const prefix = path.join(home, ".local/share/fnm/node-versions/v24.0.0/installation");
    write(path.join(prefix, "bin/node"), "");
    cliAt(path.join(prefix, "lib"), version);
  };
  const byPath = path.join(home, "opt");
  if (kind === "owned") own(installed.cli);
  if (kind === "npm-global") npmGlobal(installed.cli);
  if (kind === "owned older, npm-global newer") {
    own("3.3.0");
    npmGlobal(installed.cli);
  }
  if (kind === "owned newer, npm-global older") {
    own(installed.cli);
    npmGlobal("3.3.0");
  }
  if (kind === "package run by path") {
    cliAt(byPath, installed.cli);
    write(path.join(byPath, "node_modules/@workit-dev/cli/dist/index.js"), "");
  }
  const owned = (): string | undefined => {
    try {
      return JSON.parse(
        readFileSync(path.join(root, "current/node_modules/@workit-dev/cli/package.json"), "utf8"),
      ).version;
    } catch {
      return undefined;
    }
  };
  const plugin = path.join(home, ".claude/plugins/cache/workit/workit/1");
  write(path.join(plugin, ".claude-plugin/plugin.json"), {
    name: "workit",
    repository: "https://github.com/BrainerVirus/workit",
  });
  const claudeFile = path.join(home, ".claude/plugins/installed_plugins.json");
  const claude = (version: string) =>
    write(claudeFile, {
      version: 2,
      plugins: { "workit@workit": [{ installPath: plugin, version, scope: "user" }] },
    });
  claude(installed["claude-code"]);
  write(path.join(home, ".config/workit/config.json"), { locale: "en" });
  write(path.join(home, ".config/opencode/opencode.json"), {
    plugins: [options.opencodePin ?? "@workit-dev/opencode"],
  });
  mkdirSync(path.join(home, "bin"));

  const versions = (): Versions => ({
    cli: owned() ?? installed.cli,
    "claude-code": JSON.parse(readFileSync(claudeFile, "utf8")).plugins["workit@workit"][0].version,
    opencode: state.opencode,
    codex: state.codex,
  });
  /** The commands that change something, in the order they ran. */
  const changes: string[] = [];
  const run: NonNullable<UpgradeDeps["run"]> = (command, args) => {
    const line = `${command} ${args.join(" ")}`;
    if (command === "npm" && args[0] === "view") {
      if (state.offline) return { status: 1, stdout: "", stderr: "ENOTFOUND" };
      const spec = args[1].replace("@workit-dev/", "");
      const [rawPart, exactVersion] = spec.split("@");
      const part = rawPart as Part;
      if (args[2] === "version") return { status: 0, stdout: `${latest(part)}\n` };
      if (args[2] === "dist.tarball") {
        const ver = exactVersion ?? latest(part);
        return {
          status: 0,
          stdout: `https://registry.npmjs.org/@workit-dev/${part}/-/${part}-${ver}.tgz\n`,
        };
      }
      return {
        status: 0,
        stdout: JSON.stringify({
          versions: Object.keys(registry[part]),
          ...(options.time === "none"
            ? {}
            : {
                time: Object.fromEntries(
                  Object.entries(registry[part]).map(([version, minutes]) => [
                    version,
                    new Date(
                      now +
                        ((typeof options.time === "object" ? options.time.ahead : 0) - minutes) *
                          MINUTE,
                    ).toISOString(),
                  ]),
                ),
              }),
        }),
      };
    }
    if (command === "codex") {
      const answer = codexInventoryAnswer(args, [
        {
          name: "workit",
          marketplaceName: "workit",
          version: state.codex,
          source: { source: "npm", package: "@workit-dev/codex" },
        },
      ]);
      if (answer) return answer;
    }
    if (line === "opencode plugin --help")
      return { status: 0, stdout: "Commands:\n  opencode plugin update <name>\n" };
    if (line === "opencode --version") return { status: 0, stdout: "2.5.0\n" };
    if (command === "opencode" && args[0] === "api")
      return { status: 1, stdout: "", stderr: 'Error: unknown command "api"\n' };
    if (line === "opencode plugin list")
      return {
        status: 0,
        stdout: `ID      VERSION  SOURCE\nworkit  ${state.opencode}    @workit-dev/opencode\n`,
      };
    changes.push(line);
    if (command === "node24" && args[1] === "install")
      cliAt(args[args.indexOf("--prefix") + 1], args.at(-1)!.split("@").at(-1)!);
    if (line === "claude plugin update workit@workit") claude(latest("claude-code"));
    if (line === "opencode plugin update @workit-dev/opencode") state.opencode = latest("opencode");
    if (line === "codex plugin add workit@workit --json") state.codex = latest("codex");
    return { status: 0, stdout: "" };
  };
  const out: string[] = [];
  const deps: UpgradeDeps = {
    home,
    run,
    now: () => now,
    processes: () => [],
    doctor: () => ({ checks: [] }),
    out: { write: (text) => void out.push(text) },
    env: { PATH: path.join(home, "bin") },
    installNode: () => ({ node: "node24", npmCli: "npm-cli.js", version: "24.0.0" }),
    pathWorkit: () => ({ path: path.join(home, ".local/bin/workit"), version: versions().cli }),
    removeCopies: async () => false,
    opencodeReady: { timeoutMs: 0, intervalMs: 0, sleep: async () => {} },
    sleep: async () => {},
    checkTarball: async (url) => {
      if (state.offline) return null;
      const match = /@workit-dev\/([^/]+)\/-\/\1-([^/]+)\.tgz$/.exec(url);
      if (!match) return 200;
      return tarballCodes.get(`${match[1]}@${match[2]}`) ?? 200;
    },
    ...(kind === "package run by path"
      ? {
          cliEntry: path.join(byPath, "node_modules/@workit-dev/cli/dist/index.js"),
          reexec: () => undefined,
        }
      : {}),
  };
  const upgrade = async (argv = ["--yes"], extra: UpgradeDeps = {}) => {
    out.length = 0;
    const code = await runUpgradeCommand(argv, { ...deps, ...extra });
    return { code, text: out.join("") };
  };
  return { home, state, publish, setTarball, versions, changes, deps, upgrade };
};

test("Given 4.0.0 on npm for only some parts, When upgrade runs, Then all stay on 3.3.0 and it says what it did not take; run again when all are there, Then all are on 4.0.0", async () => {
  const m = machine(all("3.3.0"));
  m.publish("4.0.0", ["opencode", "codex"]);
  const early = await m.upgrade();
  expect(early.code, early.text).toBe(0);
  expect(m.versions()).toEqual(all("3.3.0"));
  expect(m.changes).toEqual([]);
  expect(early.text).toContain(
    "4.0.0 is still being published (not on npm yet: cli, claude-code); run this again in some minutes",
  );
  m.publish("4.0.0", PARTS);
  const whole = await m.upgrade();
  expect(whole.code, whole.text).toBe(0);
  expect(m.versions()).toEqual(all("4.0.0"));
  expect(whole.text).toMatch(/target +4\.0\.0\n/);
  expect(whole.text).not.toContain("still being published");
});

test("Given the mix of a release that was cut in half, When upgrade runs before the release is complete, Then it names what is ahead and changes nothing; after it, one run repairs the mix", async () => {
  const m = machine({ ...all("3.3.0"), opencode: "4.0.0", codex: "4.0.0" });
  m.publish("4.0.0", ["opencode", "codex"]);
  const early = await m.upgrade();
  expect(early.code, early.text).toBe(0);
  expect(m.changes).toEqual([]);
  for (const host of ["opencode", "codex"])
    expect(early.text).toMatch(
      new RegExp(
        `${host} +skipped .*already on 4\\.0\\.0, ahead of the other parts, and not taken back`,
      ),
    );
  m.publish("4.0.0", PARTS);
  const whole = await m.upgrade();
  expect(whole.code, whole.text).toBe(0);
  expect(m.versions()).toEqual(all("4.0.0"));
  expect(m.changes.some((line) => /^(?:opencode|codex) /.test(line))).toBe(false);
});

test("Given parts below the common version and a host whose update would go past it, Then no part moves, the CLI included", async () => {
  const m = machine(all("3.2.0"));
  m.publish("4.0.0", ["opencode"]);
  const early = await m.upgrade();
  expect(early.code, early.text).toBe(0);
  expect(m.versions()).toEqual(all("3.2.0"));
  expect(m.changes).toEqual([]);
  expect(early.text).toMatch(/cli +skipped .*waits with opencode/);
});

test("Given only the CLI lists 4.0.0 whose tarball is still 404, Then the CLI installs the common 3.3.0, not 4.0.0", async () => {
  const m = machine({ ...all("3.3.0"), cli: "3.2.0" });
  m.publish("4.0.0", ["cli"]);
  m.setTarball("cli", "4.0.0", 404);
  const run = await m.upgrade();
  expect(run.code, run.text).toBe(0);
  expect(m.versions()).toEqual(all("3.3.0"));
  expect(run.text).toContain("4.0.0 is still being published");
  expect(run.text).toContain("tarball not available yet: cli");
});

test("Given a release published 2 minutes ago changed only CLI and Claude Code (both tarballs HTTP 200), Then they upgrade immediately without the 1-hour holdback and unchanged plugins stay current", async () => {
  const m = machine(all("3.3.0"));
  m.publish("3.3.1", ["cli", "claude-code"], 2);
  const run = await m.upgrade();
  expect(run.code, run.text).toBe(0);
  expect(m.versions()).toEqual({ ...all("3.3.0"), cli: "3.3.1", "claude-code": "3.3.1" });
  expect(run.text).toMatch(/target +3\.3\.1\n/);
  expect(run.text).toMatch(/opencode +already current +\(3\.3\.0\)/);
  expect(run.text).toMatch(/codex +already current +\(3\.3\.0\)/);
  expect(run.text).not.toContain("still being published");
});

test("Given all parts list 4.3.0 on npm but the CLI tarball returns 404 (#1423), When upgrade --yes and --check run, Then nothing changes and it says 4.3.0 is still being published", async () => {
  const m = machine(all("3.3.0"));
  m.publish("4.3.0", PARTS, 5);
  m.setTarball("cli", "4.3.0", 404);
  const early = await m.upgrade(["--yes"]);
  expect(early.code, early.text).toBe(0);
  expect(m.versions()).toEqual(all("3.3.0"));
  expect(m.changes).toEqual([]);
  expect(early.text).toContain(
    "4.3.0 is still being published (tarball not available yet: cli); run this again in some minutes",
  );
  const check = await m.upgrade(["--check"]);
  expect(check.code, check.text).toBe(0);
  expect(check.text).toContain("4.3.0 is still being published (tarball not available yet: cli)");
  expect(check.text).not.toContain("update available");
});

test("Given --wait and a CLI tarball that returns 404 until poll 3 (#1423), Then it waits and upgrades all parts once the tarball returns 200", async () => {
  const m = machine(all("3.3.0"));
  m.publish("4.3.0", PARTS, 5);
  m.setTarball("cli", "4.3.0", 404);
  const notes: string[] = [];
  let slept = 0;
  const { code, text } = await m.upgrade(["--yes"], {
    wait: { notice: (line) => void notes.push(line) },
    sleep: async () => {
      if (++slept === 3) m.setTarball("cli", "4.3.0", 200);
    },
  });
  expect(code, text).toBe(0);
  expect(slept).toBe(3);
  expect(notes).toEqual([
    "4.3.0 is still being published (tarball not available yet: cli); waiting for it, at most 20 minutes\n",
  ]);
  expect(m.versions()).toEqual(all("4.3.0"));
});

test("Given CLI 4.4.1 tarball is 200, Claude Code 4.4.1 tarball is 404, and OpenCode/Codex are unchanged at 3.3.0, Then nothing changes and only claude-code is named as missing its tarball", async () => {
  const m = machine(all("3.3.0"));
  m.publish("4.4.1", ["cli", "claude-code"], 2);
  m.setTarball("claude-code", "4.4.1", 404);
  const run = await m.upgrade(["--yes"]);
  expect(run.code, run.text).toBe(0);
  expect(m.versions()).toEqual(all("3.3.0"));
  expect(m.changes).toEqual([]);
  expect(run.text).toContain(
    "4.4.1 is still being published (tarball not available yet: claude-code); run this again in some minutes",
  );
  expect(run.text).toMatch(/opencode +already current +\(3\.3\.0\)/);
  expect(run.text).toMatch(/codex +already current +\(3\.3\.0\)/);
});

test("Given a real HTTP server serving tarballs over loopback (#1423), Then runProbes sends HTTP HEAD, holds on 404, and proceeds on 200", async () => {
  let cliStatus = 404;
  const headPaths: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (request.method === "HEAD") headPaths.push(pathname);
      if (pathname.includes("cli-4.3.0.tgz")) return new Response(null, { status: cliStatus });
      return new Response(null, { status: 200 });
    },
  });
  try {
    const m = machine(all("3.3.0"));
    m.publish("4.3.0", PARTS, 5);
    const { run } = m.deps;
    const localRun: NonNullable<UpgradeDeps["run"]> = (command, args, options) => {
      const answer = run!(command, args, options);
      if (command === "npm" && args[0] === "view" && args[2] === "dist.tarball") {
        const part = args[1].replace("@workit-dev/", "").split("@")[0];
        return {
          status: 0,
          stdout: `http://127.0.0.1:${server.port}/${part}-4.3.0.tgz\n`,
        };
      }
      return answer;
    };
    const early = await m.upgrade(["--yes"], { run: localRun, checkTarball: undefined });
    expect(early.code, early.text).toBe(0);
    expect(m.versions()).toEqual(all("3.3.0"));
    expect(headPaths).toContain("/cli-4.3.0.tgz");
    expect(early.text).toContain("4.3.0 is still being published (tarball not available yet: cli)");

    cliStatus = 200;
    const ready = await m.upgrade(["--yes"], { run: localRun, checkTarball: undefined });
    expect(ready.code, ready.text).toBe(0);
    expect(m.versions()).toEqual(all("4.3.0"));
  } finally {
    await server.stop(true);
  }
});

test("Given a late 404 during CLI or host apply (#1423), Then the failed row says it is still being published in one plain sentence and advises no failing fix command", async () => {
  const mCli = machine(all("3.3.0"));
  mCli.publish("4.3.0", PARTS, 5);
  const { run: runCli } = mCli.deps;
  const cliFail = await mCli.upgrade(["--yes"], {
    run: (command, args, options) =>
      command === "node24" && args[1] === "install"
        ? {
            status: 1,
            stdout: "",
            stderr:
              "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@workit-dev/cli/-/cli-4.3.0.tgz\nnpm error 404\nnpm error A complete log of this run can be found in: /tmp/npm.log\n",
          }
        : runCli!(command, args, options),
  });
  expect(cliFail.code).toBe(1);
  expect(cliFail.text).toContain(
    "4.3.0 is still being published (the package file returned 404); try again in some minutes",
  );
  expect(cliFail.text).not.toContain("fix: npx -y @workit-dev/cli");

  const mHost = machine(all("3.3.0"));
  mHost.publish("4.3.0", PARTS, 5);
  const { run: runHost } = mHost.deps;
  const hostFail = await mHost.upgrade(["--yes"], {
    run: (command, args, options) =>
      command === "codex" && args[1] === "add"
        ? {
            status: 1,
            stdout: "",
            stderr: "npm error code E404\nnpm error 404 Not Found - GET @workit-dev/codex",
          }
        : runHost!(command, args, options),
  });
  expect(hostFail.code).toBe(1);
  expect(hostFail.text).toMatch(
    /codex +FAILED +4\.3\.0 is still being published \(the package file returned 404\); try again in some minutes/,
  );
  expect(hostFail.text).not.toContain("fix: workit upgrade --hosts=codex");
});

test("Given a run for one host beside an older CLI, Then the plugin waits for the CLI and the plain upgrade takes both", async () => {
  const m = machine(all("3.3.0"));
  m.publish("4.0.0", PARTS);
  const one = await m.upgrade(["--hosts=codex", "--yes"]);
  expect(one.code, one.text).toBe(0);
  expect(m.versions()).toEqual(all("3.3.0"));
  expect(one.text).toContain("a plugin is never newer than the CLI");
  await m.upgrade();
  expect(m.versions()).toEqual(all("4.0.0"));
});

test("Given a release long finished that did not change one plugin, Then the others take it and that plugin is current at its own newest", async () => {
  const m = machine(all("3.3.0"));
  m.publish("3.3.1", ["cli", "claude-code"], 120);
  const run = await m.upgrade();
  expect(run.code, run.text).toBe(0);
  expect(m.versions()).toEqual({ ...all("3.3.0"), cli: "3.3.1", "claude-code": "3.3.1" });
  expect(run.text).toMatch(/codex +already current +\(3\.3\.0\)/);
  expect(run.text).not.toContain("still being published");
});

test("Given a newer version that appears between the plan and a host's update, Then that host is left alone and the row says so", async () => {
  const m = machine(all("3.2.0"));
  let looks = 0;
  const { run } = m.deps;
  const { code, text } = await m.upgrade(["--yes"], {
    run: (command, args, options) => {
      // The plan reads OpenCode's version once; the second look is the one before its update.
      if (args[1] === "@workit-dev/opencode" && args[2] === "version" && ++looks === 2)
        m.publish("4.0.0", ["opencode"]);
      return run!(command, args, options);
    },
  });
  expect(code, text).toBe(0);
  expect(m.versions()).toEqual({ ...all("3.3.0"), opencode: "3.2.0" });
  expect(text).toMatch(/opencode +skipped +4\.0\.0 appeared on npm after this run chose 3\.3\.0/);
});

// Kills: the run stops for good at its n-th change, before or after that change took effect.
for (const effect of ["before", "after"] as const)
  test(`Given an upgrade killed at each step, ${effect} the step took effect, When it runs again, Then all parts are on one version`, async () => {
    const steps = machine(all("3.3.0"));
    steps.publish("4.0.0", PARTS);
    await steps.upgrade();
    // CLI, Claude Code (2), OpenCode, Codex (2).
    expect(steps.changes.filter((line) => !line.startsWith("node "))).toHaveLength(6);
    for (let at = 1; at <= steps.changes.length; at += 1) {
      const m = machine(all("3.3.0"));
      m.publish("4.0.0", PARTS);
      const { run } = m.deps;
      await new Promise<void>((killed) => {
        const dead = new Promise<never>(() => {});
        void m.upgrade(["--yes"], {
          runAsync: async (command, args, options) => {
            const read = args.includes("view") || args.includes("list") || command === "opencode";
            if ((!read || args[1] === "update") && m.changes.length + 1 === at) {
              if (effect === "after") run!(command, args, options);
              killed();
              return dead;
            }
            return run!(command, args, options);
          },
        });
      });
      const again = await m.upgrade();
      expect(again.code, `killed at ${at}: ${again.text}`).toBe(0);
      expect(m.versions(), `killed at ${at}`).toEqual(all("4.0.0"));
    }
  });

test("Given --wait and a release that completes while it waits, Then one line says so and all parts take it", async () => {
  const m = machine(all("3.3.0"));
  m.publish("4.0.0", ["opencode", "codex"]);
  const notes: string[] = [];
  let slept = 0;
  const { code, text } = await m.upgrade(["--yes"], {
    wait: { notice: (line) => void notes.push(line) },
    sleep: async () => {
      if (++slept === 3) m.publish("4.0.0", PARTS);
    },
  });
  expect(code, text).toBe(0);
  expect(notes).toEqual([
    "4.0.0 is still being published (not on npm yet: cli, claude-code); waiting for it, at most 20 minutes\n",
  ]);
  expect(m.versions()).toEqual(all("4.0.0"));
});

test("Given --wait and a release that never completes, Then the wait ends at 20 minutes with nothing changed", async () => {
  const m = machine(all("3.3.0"));
  m.publish("4.0.0", ["opencode"]);
  const start = m.deps.now!();
  let clock = start;
  const { code, text } = await m.upgrade(["--yes"], {
    wait: { notice: () => {} },
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
  });
  expect(code, text).toBe(0);
  expect(clock - start).toBe(20 * MINUTE);
  expect(m.versions()).toEqual(all("3.3.0"));
});

test("Given `workit upgrade --wait`, Then the verb takes the flag for the upgrade and leaves it with the read-only forms", async () => {
  const seen: { argv: string[]; waits: boolean }[] = [];
  const upgrade = async (argv: string[], deps: UpgradeDeps) => {
    seen.push({ argv, waits: deps.wait !== undefined });
    return 0;
  };
  await upgradeVerb(["--yes", "--wait"], undefined, { upgrade });
  await upgradeVerb(["--yes"], undefined, { upgrade });
  await upgradeVerb(["--check", "--wait"], undefined, { upgrade });
  expect(seen).toEqual([
    { argv: ["--yes"], waits: true },
    { argv: ["--yes"], waits: false },
    { argv: ["--check", "--wait"], waits: false },
  ]);
});

test("Given an npm-global CLI that PATH still runs after the upgrade, Then every part is on the new version, the exit code is 0 and the one command left is named", async () => {
  const m = machine(all("3.3.0"));
  m.publish("4.0.0", PARTS);
  const other = path.join(m.home, "npm-global/bin/workit");
  const { code, text } = await m.upgrade(["--yes"], {
    pathWorkit: () => ({ path: other, version: "3.3.0" }),
  });
  expect(code, text).toBe(0);
  expect(m.versions()).toEqual(all("4.0.0"));
  expect(text).toMatch(
    /cli +updated +installed 4\.0\.0 .*but PATH runs .*npm-global\/bin\/workit \(3\.3\.0\)/,
  );
  expect(text.match(/fix: /g)).toHaveLength(1);
  expect(text).not.toContain("FAILED");
});

test("Given an exact OpenCode pin, Then it is preserved and does not hold the other parts back", async () => {
  const m = machine(all("3.3.0"), { opencodePin: "@workit-dev/opencode@3.3.0" });
  m.publish("4.0.0", ["cli", "claude-code", "codex"]);
  const { code, text } = await m.upgrade();
  expect(code, text).toBe(0);
  expect(m.versions()).toEqual({ ...all("4.0.0"), opencode: "3.3.0" });
  expect(text).toContain("pinned source preserved");
});

test("Given an offline registry, Then the CLI and Codex say the registry is unavailable, as before, and no version is claimed as target", async () => {
  const m = machine(all("3.3.0"));
  m.state.offline = true;
  const { code, text } = await m.upgrade(["--preview"]);
  expect(code, text).toBe(0);
  expect(text).toContain("CLI registry version unavailable; existing installation preserved");
  expect(text).toMatch(/codex +cannot upgrade: registry version unavailable/);
  expect(text).not.toContain("target");
});

test("Given a prerelease published for some parts, Then the target is the newest stable version all have", async () => {
  const m = machine(all("3.2.0"));
  // npm keeps `latest` on the stable version; the prerelease is only in the history.
  const { run } = m.deps;
  m.publish("4.0.0", ["codex"], 5);
  const { text } = await m.upgrade(["--preview"], {
    run: (command, args, options) => {
      const answer = run!(command, args, options);
      return args.includes("--json") && args[0] === "view"
        ? { ...answer, stdout: answer.stdout.replace('"3.3.0"', '"3.3.0","3.4.0-beta.1"') }
        : answer;
    },
  });
  expect(text).toContain("4.0.0 is still being published");
  expect(text).not.toContain("beta");
});

test("Given the command line, Then `workit upgrade` takes --wait", async () => {
  let err = "";
  const m = machine(all("3.3.0"));
  const code = await main(["upgrade", "--wait", "--hosts=none", "--preview"], {
    env: { ...m.deps.env, HOME: m.home },
    stdout: () => {},
    stderr: (text) => void (err += text),
  });
  expect(code, err).toBe(0);
});

/** Every non-empty choice of the parts that have the new version on npm already. */
const ARRIVED = Array.from({ length: 2 ** PARTS.length }, (_, bits) =>
  PARTS.filter((_part, at) => bits & (1 << at)),
);
const number = (version: string) =>
  version.split(".").reduce((sum, field) => sum * 1_000 + Number(field), 0);

for (const cliInstall of [
  "owned",
  "npm-global",
  "owned older, npm-global newer",
  "owned newer, npm-global older",
  "package run by path",
] as const)
  for (const time of [undefined, "none"] as const)
    test(`Given a CLI on 4.1.0 (${cliInstall}${time ? ", a mirror without times" : ""}), whichever packages have 4.1.0 already, Then no part goes below what is installed, no plugin past the CLI, and the complete release makes all one`, async () => {
      for (const arrived of ARRIVED)
        for (const plugins of ["3.3.0", "4.0.0"]) {
          const m = machine({ ...all(plugins), cli: "4.1.0" }, { cliInstall, time });
          m.publish("4.0.0", PARTS, 300);
          m.publish("4.1.0", arrived);
          const said = `4.1.0 on npm for ${arrived.join(", ") || "none"}, plugins on ${plugins}`;
          const early = await m.upgrade();
          expect(early.code, `${said}: ${early.text}`).toBe(0);
          for (const line of m.changes)
            if (line.startsWith("node24") && line.includes(" install "))
              expect(line, said).toEndWith("@workit-dev/cli@4.1.0");
          const after = m.versions();
          for (const part of ["claude-code", "opencode", "codex"] as const) {
            expect(number(after[part]), `${said}: ${part}`).toBeGreaterThanOrEqual(number(plugins));
            expect(number(after[part]), `${said}: ${part}`).toBeLessThanOrEqual(number("4.1.0"));
          }
          m.publish("4.1.0", PARTS);
          const whole = await m.upgrade();
          expect(whole.code, `${said}: ${whole.text}`).toBe(0);
          expect(m.versions(), said).toEqual(all("4.1.0"));
        }
    }, 15_000);

test("Given an npm-global CLI past the version all plugins have, Then the plan names the CLI's version and who lacks it, and nothing changes", async () => {
  const m = machine({ ...all("4.0.0"), cli: "4.1.0" }, { cliInstall: "npm-global" });
  m.publish("4.0.0", PARTS, 300);
  m.publish("4.1.0", ["opencode", "codex"]);
  const { text } = await m.upgrade();
  expect(text).toContain("4.1.0 is still being published (not on npm yet: claude-code)");
  expect(text).not.toMatch(/4\.1\.0 -> 4\.0\.0/);
  expect(m.changes.filter((line) => !line.startsWith("node24"))).toEqual([]);
  expect(m.versions()).toEqual({ ...all("4.0.0"), cli: "4.1.0" });
});

test("Given a prerelease CLI newer than anything on npm, Then it stays and nothing older is installed over it", async () => {
  for (const cliInstall of ["owned", "npm-global"] as const) {
    const m = machine({ ...all("3.3.0"), cli: "4.1.0-beta.1" }, { cliInstall });
    m.publish("4.0.0", PARTS, 300);
    const { code, text } = await m.upgrade();
    expect(code, text).toBe(0);
    expect(m.versions()).toEqual({ ...all("4.0.0"), cli: "4.1.0-beta.1" });
    expect(m.changes.some((line) => line.includes("@workit-dev/cli@"))).toBe(false);
  }
});

for (const [cli, taken] of [
  ["4.1.0-beta.1", true],
  ["4.0.0-beta.1", false],
] as const)
  test(`Given a CLI on ${cli} and a run for one host, Then its plugin ${taken ? "takes 4.0.0, which the CLI is past" : "waits for the CLI"}`, async () => {
    const m = machine({ ...all("3.3.0"), cli });
    m.publish("4.0.0", PARTS, 300);
    const { code, text } = await m.upgrade(["--hosts=codex", "--yes"]);
    expect(code, text).toBe(0);
    expect(m.versions()).toEqual({ ...all("3.3.0"), cli, codex: taken ? "4.0.0" : "3.3.0" });
    expect(text.includes("a plugin is never newer than the CLI")).toBe(!taken);
  });

test("Given a host whose plugin is newer than what npm serves, Then its own update does not run", async () => {
  const m = machine({ ...all("4.0.0"), "claude-code": "4.1.0-beta.1" });
  m.publish("4.0.0", PARTS, 300);
  await m.upgrade();
  expect(m.versions()["claude-code"]).toBe("4.1.0-beta.1");
  expect(m.changes).toEqual([]);
});

test("Given a mirror without publish times and a release that skipped Codex, Then the others take it", async () => {
  const m = machine(all("3.3.0"), { time: "none" });
  m.publish("3.3.1", ["cli", "claude-code", "opencode"], 9_000);
  const { code, text } = await m.upgrade();
  expect(code, text).toBe(0);
  expect(m.versions()).toEqual({ ...all("3.3.1"), codex: "3.3.0" });
  expect(text).not.toContain("some minutes");
});

test("Given a clock behind npm's, Then the plan says that, not that the release is minutes away", async () => {
  const m = machine(all("3.3.0"), { time: { ahead: 3 * 24 * 60 } });
  m.publish("3.3.1", ["claude-code", "opencode"], 600);
  const { code, text } = await m.upgrade();
  expect(code, text).toBe(0);
  expect(text).toContain("npm's time for 3.3.1 is ahead of this machine's clock");
  expect(text).not.toContain("some minutes");
  expect(m.changes).toEqual([]);
});

test("Given a release that is still arriving, When --check runs, Then it offers only what upgrade would take and says the same line", async () => {
  const m = machine({ ...all("3.3.0"), codex: "4.0.0" });
  m.publish("4.0.0", ["opencode", "codex"]);
  const line =
    "4.0.0 is still being published (not on npm yet: cli, claude-code); run this again in some minutes";
  const check = await m.upgrade(["--check"]);
  expect(check.text).toContain(line);
  expect((await m.upgrade(["--preview"])).text).toContain(line);
  expect(check.text).toMatch(/ opencode +3\.3\.0 -> 3\.3\.0 +current\n/);
  expect(check.text).toMatch(/ codex +4\.0\.0 -> 3\.3\.0 +ahead, not taken back\n/);
  expect(check.text).not.toContain("update available");
  expect(check.text).not.toContain("Everything is current");
  const json = JSON.parse((await m.upgrade(["--check", "--json"])).text);
  expect(json.apply).toBeNull();
  expect(json.arriving).toBe(line);

  const low = machine(all("3.2.0"));
  low.publish("4.0.0", ["opencode"]);
  const waits = await low.upgrade(["--check"]);
  expect(waits.text).toMatch(/ claude-code +3\.2\.0 -> 3\.3\.0 +waits\n/);
  expect(waits.text).not.toContain("Apply with");
});

test("Given an exact pin behind npm, When --check runs, Then it is not offered", async () => {
  const m = machine(all("4.0.0"), { opencodePin: "@workit-dev/opencode@3.3.0" });
  m.state.opencode = "3.3.0";
  m.publish("4.0.0", PARTS, 300);
  const { text } = await m.upgrade(["--check"]);
  expect(text).toMatch(/ opencode +3\.3\.0 -> 4\.0\.0 +pinned, kept\n/);
  expect(text).not.toContain("Apply with");
});

// Ctrl-C at a terminal reaches the whole process group; both of an upgrade's
// temp folders go, and the process still ends by the signal.
for (const phase of ["the probes", "the hand-off to the new CLI"] as const)
  test.skipIf(process.platform === "win32")(
    `Given SIGINT during ${phase}, Then no workit-upgrade-* folder is left and the process ends by SIGINT`,
    async () => {
      const m = machine(all("3.3.0"));
      const tmp = path.join(m.home, "tmp");
      mkdirSync(tmp);
      const bin = path.join(m.home, "bin");
      for (const tool of ["npm", "opencode", "codex", "claude"])
        writeFileSync(
          path.join(bin, tool),
          phase === "the probes" ? "#!/bin/sh\nexec /bin/sleep 30\n" : "#!/bin/sh\nexit 1\n",
          { mode: 0o755 },
        );
      const script = path.join(m.home, "run.ts");
      writeFileSync(
        script,
        `import { spawnSync } from "node:child_process";
import { runUpgradeCommand } from ${JSON.stringify(path.resolve(import.meta.dir, "../../packages/workit-cli/src/upgrade.ts"))};
import { withScratch } from ${JSON.stringify(path.resolve(import.meta.dir, "../../packages/workit-cli/src/upgrade/scratch.ts"))};
const env = { HOME: ${JSON.stringify(m.home)}, PATH: ${JSON.stringify(bin)} };
const code = ${JSON.stringify(phase)} === "the probes"
  ? await runUpgradeCommand(["--preview"], { home: env.HOME, env })
  // The new CLI runs in a spawnSync, which holds this process until the child ends.
  : await withScratch("workit-upgrade-", async () => spawnSync("/bin/sleep", ["30"], { stdio: "ignore", timeout: 60_000 }).status ?? 1);
process.exitCode = code;
`,
      );
      const child = spawn(process.execPath, [script], {
        env: { ...process.env, PATH: process.env.PATH, TMPDIR: tmp },
        stdio: "ignore",
        detached: true,
      });
      const ended = new Promise<NodeJS.Signals | null>((resolve) =>
        child.on("close", (_code, signal) => resolve(signal)),
      );
      const left = () => readdirSync(tmp).filter((name) => name.startsWith("workit-upgrade-"));
      for (let look = 0; !left().length; look += 1) {
        if (look > 1_000) throw new Error("no scratch folder appeared");
        await Bun.sleep(20);
      }
      await Bun.sleep(300);
      process.kill(-child.pid!, "SIGINT");
      expect(await ended).toBe("SIGINT");
      expect(left()).toEqual([]);
    },
    60_000,
  );
