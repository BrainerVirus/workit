#!/usr/bin/env bun
// Installs, upgrades, breaks, uses and removes Workit with the compiled program, on the
// system it runs on (docs/agents/compiled.md), in throwaway homes and from a registry on
// this machine that serves the packed candidate. Nothing is published, no host is started.
//
//   bun scripts/prove-program-install.ts <workit-program> [--previous <version>]
//
// Build the packages first (`bun run build`); the program must be of the packages' version.
// --previous is the release people come from: the newest on npm before that version.
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { packNativePackage } from "../crates/workit-native/scripts/pack-native-package.mjs";
import { AGENT_SESSION_VARS } from "../packages/workit-cli/src/admin/host-permissions";
import { ownedPaths } from "../packages/workit-cli/src/install/paths";
import { startWithoutNode } from "../packages/workit-core/src/core/hook-start.mjs";
import { serveWithoutNode } from "../packages/workit-core/src/core/mcp-start.mjs";
import {
  programFile,
  programPackage,
  programTarget,
} from "../packages/workit-core/src/core/program-bin.mjs";
import { startCandidateRegistry } from "../test/shared/helpers/candidate-registry";
import {
  extractTarball,
  isolatedEnv,
  packReleaseCandidate,
  readTarballFile,
  type PackedPackage,
} from "../test/shared/helpers/packages";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { previous: { type: "string" } },
});
if (!positionals[0]) {
  console.error("usage: bun scripts/prove-program-install.ts <workit-program> [--previous <v>]");
  process.exit(2);
}
const binary = path.resolve(positionals[0]);
const WINDOWS = process.platform === "win32";
if (WINDOWS && process.env.CI !== "true") {
  console.error("on Windows this changes the user's own PATH: it runs on a CI machine alone");
  process.exit(2);
}
const target = programTarget();
// Windows' own tar first: the one of Git for Windows takes `C:` for a host.
if (WINDOWS)
  process.env.PATH = `${process.env.SystemRoot}\\System32${path.delimiter}${process.env.PATH}`;
const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-prove-program-")));

type Env = Record<string, string>;
type Ran = { status: number; stdout: string; stderr: string };
let failed = 0;

const need = (holds: unknown, why: string): void => {
  if (!holds) throw new Error(why);
};
const step = async (name: string, run: () => unknown): Promise<boolean> => {
  const began = Date.now();
  const took = () => `${((Date.now() - began) / 1000).toFixed(1)} s`;
  try {
    const said = await run();
    console.log(`ok    ${name} (${took()})${typeof said === "string" ? `: ${said}` : ""}`);
    return true;
  } catch (error) {
    failed += 1;
    console.log(
      `FAIL  ${name} (${took()}): ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
};

const pathKey = (env: Env): string =>
  Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";

/** Not the sync spawn: the registry answers from this process. */
const run = (env: Env, file: string, args: string[], input = "", cwd = env.PROJECT): Promise<Ran> =>
  new Promise((resolve) => {
    const batch = WINDOWS && /\.cmd$/i.test(file);
    const child = spawn(batch ? `"${file}"` : file, args, {
      cwd,
      env,
      shell: batch,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    const timer = setTimeout(() => child.kill("SIGKILL"), 240_000);
    child.on("error", (error) => resolve({ status: -1, stdout, stderr: String(error) }));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: code ?? -1, stdout, stderr });
    });
  });

const must = async (what: string, running: Promise<Ran>): Promise<Ran> => {
  const done = await running;
  need(
    done.status === 0,
    `${what} exited ${done.status}\n${`${done.stdout}\n${done.stderr}`.trim().slice(-3000)}`,
  );
  return done;
};

/** The folders of PATH without a Node, npm or npx in them. */
const withoutNode = (dir: string): string => {
  if (WINDOWS)
    return (process.env[pathKey(process.env as Env)] ?? "")
      .split(path.delimiter)
      .filter((one) => !["node.exe", "npm.cmd"].some((name) => existsSync(path.join(one, name))))
      .join(path.delimiter);
  // /usr/bin may hold a Node beside everything else: only the names that are needed.
  const bin = path.join(dir, "tools");
  mkdirSync(bin, { recursive: true });
  for (const name of [
    "sh",
    "bash",
    "git",
    "tar",
    "gzip",
    "sed",
    "head",
    "ps",
    "cat",
    "uname",
    "curl",
    "grep",
    "cut",
    "mktemp",
    "mkdir",
    "rm",
    "sleep",
    "sort",
    "tail",
    "date",
    "id",
  ]) {
    const found = Bun.which(name);
    if (found) symlinkSync(found, path.join(bin, name));
  }
  return bin;
};

type Home = { env: Env; workit: string; dir: string };
const makeHome = async (name: string, registry: string, node: boolean): Promise<Home> => {
  const dir = path.join(base, name);
  const project = path.join(dir, "project");
  mkdirSync(project, { recursive: true });
  writeFileSync(
    path.join(dir, ".npmrc"),
    `registry=${registry}\naudit=false\nfund=false\nupdate-notifier=false\n`,
  );
  const env = isolatedEnv(dir, { WORKIT_UPDATE_CHECK: "0", PROJECT: project });
  for (const key of Object.keys(env))
    if (
      (AGENT_SESSION_VARS as readonly string[]).includes(key) ||
      /^(?:CLAUDE|CODEX_|OPENCODE|npm_|NPM_)/.test(key)
    )
      delete env[key];
  // A version manager of the person who runs this holds a Node too.
  if (!node)
    for (const key of ["FNM_DIR", "NVM_DIR", "VOLTA_HOME", "MISE_DATA_DIR", "ASDF_DATA_DIR"])
      delete env[key];
  env.npm_config_registry = registry;
  env.npm_config_cache = path.join(dir, ".npm");
  const { linked } = ownedPaths(env);
  const key = pathKey(env);
  env[key] = [path.dirname(linked), node ? env[key] : withoutNode(dir)].join(path.delimiter);
  // A new terminal finds it too, as after the installer's own advice.
  for (const rc of [".profile", ".bash_profile", ".bashrc", ".zshenv", ".zshrc"])
    writeFileSync(path.join(dir, rc), `export PATH='${path.dirname(linked)}':"$PATH"\n`);
  // Windows has no such file: a new terminal reads the user's PATH from the registry.
  if (WINDOWS) {
    const folder = path.dirname(linked).replaceAll("'", "''");
    const set = `[Environment]::SetEnvironmentVariable('Path', '${folder};' + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')`;
    const said = await run({ ...process.env, PROJECT: project } as Env, "powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      set,
    ]);
    need(said.status === 0, `the user's PATH: ${said.stderr}`);
  }
  const git = await run({ ...process.env, PROJECT: project } as Env, "git", ["init", "-q", "."]);
  need(git.status === 0, `git init: ${git.stderr}`);
  return { env, workit: linked, dir };
};

const programDir = ({ env }: Home): string =>
  path.join(ownedPaths(env).current, "node_modules", ...programPackage(target).split("/"));
const programIn = (home: Home): string => path.join(programDir(home), "bin", programFile());

const sizeOf = (dir: string): { files: number; mb: string } => {
  let files = 0;
  let bytes = 0;
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const file = path.join(at, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) {
        files += 1;
        bytes += statSync(file).size;
      }
    }
  };
  walk(realpathSync(dir));
  return { files, mb: (bytes / 1024 / 1024).toFixed(1) };
};

/** Which runtime answers, in doctor's own words. */
const runtime = async (home: Home, on: boolean): Promise<"program" | "node"> => {
  const env = on ? { ...home.env, WORKIT_PROGRAM: "1" } : home.env;
  const said = await run(env, home.workit, ["doctor", "--json"]);
  const report = JSON.parse(said.stdout);
  const checks: { id: string; detail: string }[] = report.checks ?? report.data.checks;
  const row = checks.find((check) => check.id === "runtime")!;
  return /compiled program/.test(row.detail) ? "program" : "node";
};

const version = async (home: Home, wanted: string): Promise<Ran> => {
  const said = await must("workit --version", run(home.env, home.workit, ["--version"]));
  need(said.stdout.trim() === wanted, `workit is ${said.stdout.trim()}, not ${wanted}`);
  return said;
};

const NPX = WINDOWS ? "npx.cmd" : "npx";
const npxUpgrade = (home: Home, on: boolean, spec = "latest"): Promise<Ran> =>
  must(
    `npx ${spec} upgrade`,
    run(on ? { ...home.env, WORKIT_PROGRAM: "1" } : home.env, Bun.which(NPX) ?? NPX, [
      "-y",
      `@workit-dev/cli@${spec}`,
      "upgrade",
      "--cli",
      "--hosts=none",
      "--yes",
    ]),
  );

/** `workit uninstall`'s picker, the one place that removes the command, in a real terminal. */
const uninstall = async (home: Home): Promise<string> => {
  let screen = "";
  const child = Bun.spawn([...(WINDOWS ? ["cmd.exe", "/d", "/c"] : []), home.workit, "uninstall"], {
    cwd: home.dir,
    env: { ...home.env, TERM: "xterm-256color" },
    terminal: { cols: 200, rows: 100, data: (_terminal, chunk) => (screen += String(chunk)) },
  });
  const shows = async (words: string): Promise<void> => {
    for (let look = 0; look < 120; look += 1) {
      if (screen.includes(words)) return;
      await Bun.sleep(500);
    }
    child.kill();
    throw new Error(`the picker never showed "${words}"\n${screen.slice(-2000)}`);
  };
  const [space, down, enter] = [" ", "\u001b[B", "\r"];
  await shows("Enter to continue");
  // The command is the last of the six rows.
  for (const key of [down, down, down, down, down, space, enter]) {
    child.terminal!.write(key);
    await Bun.sleep(300);
  }
  await shows("Apply uninstall?");
  child.terminal!.write("y");
  const code = await Promise.race([child.exited, Bun.sleep(120_000).then(() => -1)]);
  need(code === 0, `workit uninstall exited ${code}\n${screen.slice(-3000)}`);
  const { root, launcher, linked, versions } = ownedPaths(home.env);
  for (const left of [launcher, linked, versions])
    need(!existsSync(left), `${path.relative(root, left)} is still there\n${screen.slice(-3000)}`);
  // Where Windows moves the program that ran the uninstall, until it can be removed.
  const moved = () => readdirSync(root).filter((name) => name.startsWith(".gone-"));
  for (let look = 0; look < 70 && moved().length > 0; look += 1) await Bun.sleep(1000);
  need(moved().length === 0, `left in ${root}: ${moved().join(", ")}`);
  return "launcher, link and versions are gone";
};

/** The hook of the packed Claude Code plugin, as Claude Code starts it. */
const hook = (home: Home, plugin: string, command: string): Promise<Ran> =>
  run(
    {
      ...home.env,
      WORKIT_PROGRAM: "1",
      WORKIT_NATIVE: "0",
      WORKIT_CLAUDE_RUNTIME: "dist",
      CLAUDE_PLUGIN_ROOT: plugin,
    },
    Bun.which("node"),
    [path.join(plugin, "bin", "workit-hook.mjs")],
    JSON.stringify({
      session_id: "prove",
      transcript_path: "",
      cwd: home.env.PROJECT,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command },
      permission_mode: "default",
    }),
  );

const HOSTS = ["claude-code", "codex", "antigravity"] as const;
type Host = (typeof HOSTS)[number];
/** Refused in any repository, whatever a person has granted, and never asked in a window. */
const GUARDED = "workit install --yes";
const REFUSED = /"(?:permissionDecision|decision)":\s*"(?:deny|ask)"/;

/** A PreToolUse of a packed plugin, by the command of its hooks file, as the host starts it. */
const registered = (env: Env, host: Host, plugin: string): Promise<Ran> => {
  const file = path.join(plugin, host === "antigravity" ? "hooks.json" : "hooks/hooks.json");
  const { workit, hooks = workit } = JSON.parse(readFileSync(file, "utf8"));
  const [{ command, commandWindows, args }] = hooks.PreToolUse[0].hooks;
  const filled = (text: string) => text.replaceAll(/\$\{(?:CLAUDE_)?PLUGIN_ROOT\}/g, plugin);
  const line = filled(String((WINDOWS && commandWindows) || command));
  const cwd = env.PROJECT;
  const call =
    host === "antigravity"
      ? {
          hookEventName: "PreToolUse",
          conversationId: "prove",
          workspacePaths: [cwd],
          toolCall: { name: "run_command", args: { CommandLine: GUARDED, Cwd: cwd } },
        }
      : {
          session_id: "prove",
          cwd,
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: GUARDED },
          permission_mode: "default",
        };
  const at = { ...env, WORKIT_CLAUDE_RUNTIME: "dist", CLAUDE_PLUGIN_ROOT: plugin };
  const from = host === "antigravity" ? plugin : cwd;
  // Claude Code starts it with no shell.
  if (args) return run(at, line, args.map(filled), JSON.stringify(call), from);
  if (!WINDOWS) return run(at, "/bin/sh", ["-c", line], JSON.stringify(call), from);
  // cmd.exe takes the line as it is, with no quoting of ours.
  const batch = path.join(base, `${host}.cmd`);
  writeFileSync(batch, `@${line}\r\n`);
  return run(at, batch, [], JSON.stringify(call), from);
};

/** Starts a packed plugin's MCP server as its config says, and counts the tools it lists. */
const mcpTools = async (env: Env, host: "codex" | "antigravity", plugin: string) => {
  const file = path.join(plugin, host === "codex" ? ".mcp.json" : "mcp_config.json");
  // As the installers leave it.
  if (host === "antigravity") serveWithoutNode(plugin);
  const { command, args } = JSON.parse(readFileSync(file, "utf8")).mcpServers.workit;
  const initialize = {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "prove", version: "1" },
  };
  const calls = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: initialize },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ];
  const said = await must(
    `the MCP server of ${host}`,
    run(
      env,
      host === "codex" ? path.join(plugin, command) + (WINDOWS ? ".cmd" : "") : command,
      args,
      calls.map((call) => `${JSON.stringify(call)}\n`).join(""),
      plugin,
    ),
  );
  const list = said.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find(({ id }) => id === 2);
  need(list?.result.tools.length > 0, `${host} listed no tools\n${said.stdout}${said.stderr}`);
  return list.result.tools.length as number;
};

const BROKEN: Record<string, (file: string) => void> = {
  missing: (file) => rmSync(file),
  empty: (file) => truncateSync(file, 0),
  "cut short": (file) => truncateSync(file, Math.floor(statSync(file).size / 3)),
  "another program": (file) => {
    rmSync(file);
    copyFileSync(Bun.which("git"), file);
  },
  ...(WINDOWS
    ? {
        // Its code is negative, as that of a missing DLL or a bad CPU instruction.
        "crashing at its start": (file: string) => {
          const [source, exe] = [path.join(base, "crash.cs"), path.join(base, "crash.exe")];
          writeFileSync(source, "class P { static int Main() { return -1073741819; } }");
          const csc = ["Framework64", "FrameworkArm64", "Framework"]
            .map((name) =>
              path.join(process.env.SystemRoot, "Microsoft.NET", name, "v4.0.30319/csc.exe"),
            )
            .find(existsSync);
          need(csc, "there is no C# compiler here");
          const made = spawnSync(csc, ["/nologo", `/out:${exe}`, source], { timeout: 60_000 });
          need(made.status === 0, `csc: ${made.stdout}`);
          // As long as the program: a wrong size is found before anything starts.
          const bytes = Buffer.alloc(statSync(file).size);
          readFileSync(exe).copy(bytes);
          rmSync(file);
          writeFileSync(file, bytes);
        },
      }
    : {
        "blocked (not executable)": (file: string) => {
          spawnSync("chmod", ["a-x", file], { timeout: 10_000 });
        },
        "says its version, then stops": (file: string) => {
          rmSync(file);
          writeFileSync(
            file,
            `#!/bin/sh\n[ "$1" = --program-version ] && exec echo workit-program\nkill -9 $$\n`,
            { mode: 0o755 },
          );
        },
      }),
};

const releaseBefore = async (candidate: string): Promise<string> => {
  const answer = await fetch("https://registry.npmjs.org/@workit-dev%2fcli");
  const { versions } = (await answer.json()) as { versions: Record<string, unknown> };
  return Object.keys(versions)
    .filter((one) => !one.includes("-") && Bun.semver.order(one, candidate) < 0)
    .toSorted((a, b) => Bun.semver.order(a, b))
    .at(-1)!;
};

const main = async (): Promise<void> => {
  const packs = packReleaseCandidate();
  const packed = (name: string) => packs.find((pack) => pack.packageName === name)!;
  const cli = packed("@workit-dev/cli");
  const manifest = JSON.parse(readTarballFile(cli.tarball, "package.json"));
  const candidate = String(manifest.version);
  const previous = values.previous ?? (await releaseBefore(candidate));
  const plugins = Object.fromEntries(
    HOSTS.map((host) => [host, extractTarball(packed(`@workit-dev/${host}`).tarball).packageDir]),
  ) as Record<Host, string>;
  if (!WINDOWS) {
    // As an install has it (core/hook-start.mjs), in a folder like the one Claude Code makes.
    const installed = path.join(base, "plugins", "cache", "workit", "workit", candidate);
    cpSync(plugins["claude-code"], installed, { recursive: true });
    need(startWithoutNode(installed), "the hooks of Claude Code go on starting with node");
    plugins["claude-code"] = installed;
  }
  const plugin = plugins["claude-code"];
  await step("switch off: the packed CLI names no compiled program", () => {
    need(!JSON.stringify(manifest).includes("workit-dev/program-"), "it does");
    return `${candidate}, ${(statSync(cli.tarball).size / 1024 / 1024).toFixed(1)} MB packed`;
  });

  // The same CLI as a release with the switch on for this system packs it.
  const { packageDir } = extractTarball(cli.tarball);
  writeFileSync(
    path.join(packageDir, "package.json"),
    JSON.stringify({
      ...manifest,
      optionalDependencies: { [programPackage(target)]: candidate },
    }),
  );
  const outDir = path.join(base, "packs");
  mkdirSync(outDir);
  const pack = spawnSync("bun", ["pm", "pack", "--destination", outDir], {
    cwd: packageDir,
    encoding: "utf8",
    timeout: 60_000,
  });
  need(pack.status === 0, `bun pm pack: ${pack.stderr}`);
  const cliOn: PackedPackage = {
    ...cli,
    tarball: path.join(
      outDir,
      readdirSync(outDir).find((name) => name.endsWith(".tgz")),
    ),
  };
  const program = packNativePackage({
    kind: "program",
    target,
    binary,
    version: candidate,
    outDir,
  });
  const programPack: PackedPackage = {
    packageName: programPackage(target),
    tarball: program.tarballPath!,
    sha256: "",
  };
  console.log(
    `packed ${programPack.packageName}: ${(statSync(programPack.tarball).size / 1024 / 1024).toFixed(1)} MB, ${(program.bytes / 1024 / 1024).toFixed(1)} MB unpacked`,
  );

  const off = await startCandidateRegistry({ packs: [cli], previous });
  const on = await startCandidateRegistry({
    packs: [cliOn, programPack],
    previous,
  });
  try {
    const plain = await makeHome("off", off.url, true);
    await step(`switch off: upgrade from ${previous}`, async () => {
      await npxUpgrade(plain, false, previous);
      await version(plain, previous);
      off.release();
      await must("workit upgrade", run(plain.env, plain.workit, ["upgrade", "--cli", "--yes"]));
      await version(plain, candidate);
      need(!existsSync(programDir(plain)), "a compiled program was installed");
      const { launcher, current } = ownedPaths(plain.env);
      need(
        !readFileSync(launcher, "utf8").includes("--program-version"),
        "the launcher names the program",
      );
      need((await runtime(plain, false)) === "node", "Node does not run it");
      const { files, mb } = sizeOf(current);
      return `Node runs it; ${files} files, ${mb} MB`;
    });
    await step("switch off: uninstall", () => uninstall(plain));

    const both = await makeHome("on", on.url, true);
    const installed = await step(`switch on: upgrade from ${previous}`, async () => {
      await npxUpgrade(both, true, previous);
      await version(both, previous);
      on.release();
      const env = { ...both.env, WORKIT_PROGRAM: "1" };
      // The old release writes the old launcher; its successor's own upgrade writes the new one.
      await must("workit upgrade", run(env, both.workit, ["upgrade", "--cli", "--yes"]));
      await npxUpgrade(both, true);
      await version(both, candidate);
      need(existsSync(programIn(both)), "no compiled program was installed");
      need((await runtime(both, true)) === "program", "Node still runs it");
      const { files, mb } = sizeOf(ownedPaths(both.env).current);
      return `the program runs it; ${files} files, ${mb} MB`;
    });
    if (installed) {
      const file = programIn(both);
      const kept = `${file}.kept`;
      copyFileSync(file, kept);
      // The system checks a new file at its first start, for seconds on a slow machine; an install
      // starts the program once by itself.
      await run(both.env, kept, ["--program-version"]);
      const guarded = GUARDED;
      const wanted = await hook(
        { ...both, env: { ...both.env, WORKIT_PROGRAM_BIN: kept } },
        plugin,
        guarded,
      );
      await step("switch on: a guarded command is refused", () => {
        need(
          /"permissionDecision":"(?:deny|ask)"/.test(wanted.stdout),
          wanted.stdout + wanted.stderr,
        );
        need(wanted.stderr === "", wanted.stderr);
      });
      for (const [how, damage] of Object.entries(BROKEN))
        await step(`the program is ${how}: Node takes over`, async () => {
          damage(file);
          const said = await run(both.env, both.workit, ["--version"]);
          const hooked = await hook(both, plugin, guarded);
          renameSync(kept, `${kept}.2`);
          rmSync(file, { force: true });
          copyFileSync(`${kept}.2`, file);
          renameSync(`${kept}.2`, kept);
          // Node's answer, or on a slow machine the refusal of a call that nobody judged in time.
          const late = hooked.stdout.includes("this call was not judged");
          need(
            REFUSED.test(hooked.stdout) && (late || hooked.stdout === wanted.stdout),
            `the hook answered ${hooked.stdout.slice(0, 300)}${hooked.stderr}`,
          );
          const lines = hooked.stderr.trim().split("\n").filter(Boolean);
          need(
            lines.length === (how === "missing" ? 0 : 1) + (late ? 1 : 0),
            `the hook said:\n${hooked.stderr}`,
          );
          if (how.startsWith("says")) return `the hook: ${lines[0]}`;
          need(said.stdout.trim() === candidate, `workit said ${said.stdout}${said.stderr}`);
          const own = said.stderr.trim().split("\n").filter(Boolean);
          need(own.length === 1, `workit said:\n${said.stderr}`);
          return `${own[0]}${late ? "; the hook refused, out of time" : ""}`;
        });
      rmSync(kept, { force: true });
    }
    // With Node there.
    for (const host of HOSTS)
      await step(`the hook of ${host} refuses a guarded command`, async () => {
        const said = await registered(both.env, host, plugins[host]);
        need(REFUSED.test(said.stdout), said.stdout + said.stderr);
      });
    await step("the MCP servers start as the plugins say", async () => {
      await mcpTools(both.env, "codex", plugins.codex);
      await mcpTools(both.env, "antigravity", plugins.antigravity);
    });
    await step("switch on: uninstall", () => uninstall(both));

    const bare = await makeHome("no-node", on.url, false);
    bare.env.WORKIT_PROGRAM = "1";
    const alone = await step("no Node: install", async () => {
      need(!Bun.which("node", { PATH: bare.env[pathKey(bare.env)] }), "there is a Node on PATH");
      const script = path.join(import.meta.dir, WINDOWS ? "install.ps1" : "install.sh");
      const done = await must(
        path.basename(script),
        WINDOWS
          ? run(bare.env, "powershell.exe", [
              "-NoProfile",
              "-ExecutionPolicy",
              "Bypass",
              "-File",
              script,
            ])
          : run(bare.env, "sh", [script]),
      );
      need(existsSync(bare.workit), `no workit after\n${done.stdout}${done.stderr}`);
      await version(bare, candidate);
      need((await runtime(bare, true)) === "program", "not the program");
      const { files, mb } = sizeOf(ownedPaths(bare.env).current);
      return `${files} files, ${mb} MB`;
    });
    if (alone) {
      await step("no Node: use", async () => {
        const use = (...args: string[]) =>
          must(`workit ${args.join(" ")}`, run(bare.env, bare.workit, args));
        await use("task", "start", "Without Node");
        const check = await use("check", "--name", "git", "--", "git", "--version");
        need(/git version/.test(check.stdout + check.stderr), "the check did not run git");
        await use("ledger", "list");
        const again = await use("upgrade", "--cli", "--yes");
        return again.stdout.trim().split("\n").at(-1);
      });
      // On Windows the hooks and the MCP servers start with Node.
      if (!WINDOWS) {
        const file = programIn(bare);
        const kept = `${file}.kept`;
        copyFileSync(file, kept);
        for (const host of HOSTS)
          await step(`no Node: the hooks of ${host}`, async () => {
            const said = await registered(bare.env, host, plugins[host]);
            need(REFUSED.test(said.stdout) && said.stderr === "", said.stdout + said.stderr);
            need(!said.stdout.includes("nobody judged"), said.stdout);
            for (const [how, damage] of Object.entries(BROKEN)) {
              damage(file);
              const broken = await registered(bare.env, host, plugins[host]);
              rmSync(file, { force: true });
              copyFileSync(kept, file);
              need(
                REFUSED.test(broken.stdout) && broken.stdout.includes("nobody judged"),
                `${how}: ${broken.stdout}${broken.stderr}`,
              );
            }
            return `refused by the program, and by the start file when it is ${Object.keys(BROKEN).join(", ")}`;
          });
        rmSync(kept);
        await step("no Node: the MCP servers", async () => {
          const codex = await mcpTools(bare.env, "codex", plugins.codex);
          return `codex ${codex} tools, antigravity ${await mcpTools(bare.env, "antigravity", plugins.antigravity)}`;
        });
      }
      await step("no Node: uninstall", () => uninstall(bare));
    }
  } finally {
    off.stop();
    on.stop();
  }
};

try {
  await main();
} finally {
  try {
    rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
  } catch {
    // Windows keeps a file in use; the runner goes away with it.
  }
}
console.log(
  failed === 0
    ? `Workit's compiled program installs, runs, falls back and leaves on ${target}`
    : `${failed} step(s) failed on ${target}`,
);
process.exitCode = failed === 0 ? 0 : 1;
