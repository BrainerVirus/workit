// What the proofs and the measurement of the compiled program share (docs/agents/compiled.md):
// throwaway homes with the command of a packed candidate in them, and its plugins' hooks and MCP
// servers started as the hosts do. Nothing is published, no host is started.
import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { packNativePackage } from "../crates/workit-native/scripts/pack-native-package.mjs";
import { AGENT_SESSION_VARS } from "../packages/workit-cli/src/admin/host-permissions";
import { ownedPaths } from "../packages/workit-cli/src/install/paths";
import { startWithoutNode } from "../packages/workit-core/src/core/hook-start.mjs";
import { serveWithoutNode } from "../packages/workit-core/src/core/mcp-start.mjs";
import {
  PROGRAM_TARGETS,
  programFile,
  programPackage,
  programTarget,
} from "../packages/workit-core/src/core/program-bin.mjs";
import {
  extractTarball,
  isolatedEnv,
  packReleaseCandidate,
  readTarballFile,
  type PackedPackage,
} from "../test/shared/helpers/packages";

export const WINDOWS = process.platform === "win32";

export const target = programTarget();
// Windows' own tar first: the one of Git for Windows takes `C:` for a host.
if (WINDOWS)
  process.env.PATH = `${process.env.SystemRoot}\\System32${path.delimiter}${process.env.PATH}`;
export const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-prove-program-")));

export type Env = Record<string, string>;
export type Ran = { status: number; stdout: string; stderr: string };

export const need = (holds: unknown, why: string): void => {
  if (!holds) throw new Error(why);
};

export const pathKey = (env: Env): string =>
  Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";

/** Not the sync spawn: the registry answers from this process. */
export const run = (
  env: Env,
  file: string,
  args: string[],
  input = "",
  cwd = env.PROJECT,
): Promise<Ran> =>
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

export const must = async (what: string, running: Promise<Ran>): Promise<Ran> => {
  const done = await running;
  need(
    done.status === 0,
    `${what} exited ${done.status}\n${`${done.stdout}\n${done.stderr}`.trim().slice(-3000)}`,
  );
  return done;
};

/** The folders of PATH without a Node, npm or npx in them. */
export const withoutNode = (dir: string): string => {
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

export type Home = { env: Env; workit: string; dir: string };
export const makeHome = async (name: string, registry: string, node: boolean): Promise<Home> => {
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

export const programDir = ({ env }: Home): string =>
  path.join(ownedPaths(env).current, "node_modules", ...programPackage(target).split("/"));
export const programIn = (home: Home): string => path.join(programDir(home), "bin", programFile());

export const sizeOf = (dir: string): { files: number; mb: string } => {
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

export const says = async (home: Home, wanted: string): Promise<Ran> => {
  const said = await must("workit --version", run(home.env, home.workit, ["--version"]));
  need(said.stdout.trim() === wanted, `workit is ${said.stdout.trim()}, not ${wanted}`);
  return said;
};

const NPX = WINDOWS ? "npx.cmd" : "npx";
export const npxUpgrade = (home: Home, spec = "latest"): Promise<Ran> =>
  must(
    `npx ${spec} upgrade`,
    run(home.env, Bun.which(NPX) ?? NPX, [
      "-y",
      `@workit-dev/cli@${spec}`,
      "upgrade",
      "--cli",
      "--hosts=none",
      "--yes",
    ]),
  );

export const HOSTS = ["claude-code", "codex", "antigravity"] as const;
export type Host = (typeof HOSTS)[number];
/** Refused in any repository, whatever a person has granted, and never asked in a window. */
export const GUARDED = "workit install --yes";
export const REFUSED = /"(?:permissionDecision|decision)":\s*"(?:deny|ask)"/;

/** A PreToolUse of a packed plugin, by the command of its hooks file, as the host starts it. */
export const hookCall = (env: Env, host: Host, plugin: string, guarded = GUARDED) => {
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
          toolCall: { name: "run_command", args: { CommandLine: guarded, Cwd: cwd } },
        }
      : {
          session_id: "prove",
          cwd,
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: guarded },
          permission_mode: "default",
        };
  const at = { ...env, WORKIT_CLAUDE_RUNTIME: "dist", CLAUDE_PLUGIN_ROOT: plugin };
  const started = (...parts: string[]) => ({
    env: at,
    command: parts,
    input: JSON.stringify(call),
    cwd: host === "antigravity" ? plugin : cwd,
  });
  // Claude Code starts it with no shell.
  if (args) return started(line, ...args.map(filled));
  if (!WINDOWS) return started("/bin/sh", "-c", line);
  // cmd.exe takes the line as it is, with no quoting of ours.
  const batch = path.join(base, `${host}.cmd`);
  writeFileSync(batch, `@${line}\r\n`);
  return started(batch);
};

/** `event`: another one of the same file's, whose command is the same. */
export const registered = (
  env: Env,
  host: Host,
  plugin: string,
  event = "PreToolUse",
): Promise<Ran> => {
  const { env: at, command, input, cwd } = hookCall(env, host, plugin);
  const call = JSON.stringify({
    ...JSON.parse(input),
    [host === "antigravity" ? "hookEventName" : "hook_event_name"]: event,
    source: "startup",
  });
  return run(at, command[0], command.slice(1), call, cwd);
};

/** The same plugin as a release of `version` has it, in a folder like Claude Code's. */
export const pluginOf = (plugin: string, version: string): string => {
  const dir = path.join(
    base,
    "other",
    version,
    "plugins/cache/workit/workit",
    path.basename(plugin),
  );
  cpSync(plugin, dir, { recursive: true });
  const file = path.join(dir, "package.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
  // None of its own code may run.
  rmSync(path.join(dir, "dist"), { recursive: true, force: true });
  return dir;
};

export type McpHost = "codex" | "antigravity";
/** How a host starts a packed plugin's MCP server, and what it says to get the list of its tools. */
export const mcpServer = (host: McpHost, plugin: string) => {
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
  return {
    file: host === "codex" ? path.join(plugin, command) + (WINDOWS ? ".cmd" : "") : command,
    args: args as string[],
    messages: calls.map((call) => `${JSON.stringify(call)}\n`).join(""),
  };
};

/** Starts it and counts the tools it lists. */
export const mcpTools = async (env: Env, host: McpHost, plugin: string): Promise<number> => {
  const { file, args, messages } = mcpServer(host, plugin);
  const said = await must(`the MCP server of ${host}`, run(env, file, args, messages, plugin));
  const list = said.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find(({ id }) => id === 2);
  need(list?.result.tools.length > 0, `${host} listed no tools\n${said.stdout}${said.stderr}`);
  return list.result.tools.length as number;
};

/** Turns the program on where the switch does not. */
export const ON: Env = PROGRAM_TARGETS.includes(target) ? {} : { WORKIT_PROGRAM: "1" };

const releaseBefore = async (candidate: string): Promise<string> => {
  const answer = await fetch("https://registry.npmjs.org/@workit-dev%2fcli");
  const { versions } = (await answer.json()) as { versions: Record<string, unknown> };
  return Object.keys(versions)
    .filter((one) => !one.includes("-") && Bun.semver.order(one, candidate) < 0)
    .toSorted((a, b) => Bun.semver.order(a, b))
    .at(-1)!;
};

const outDir = path.join(base, "packs");

/** The packed CLI again, of `version` and with these optional dependencies. */
export const packCli = (
  cli: PackedPackage,
  version: string,
  optionalDependencies: Record<string, string>,
): PackedPackage => {
  const { packageDir } = extractTarball(cli.tarball);
  const file = path.join(packageDir, "package.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...manifest, version, optionalDependencies }));
  const into = mkdtempSync(path.join(base, "pack-"));
  const packed = spawnSync("bun", ["pm", "pack", "--destination", into], {
    cwd: packageDir,
    encoding: "utf8",
    timeout: 60_000,
  });
  need(packed.status === 0, `bun pm pack: ${packed.stderr}`);
  return {
    ...cli,
    tarball: path.join(
      into,
      readdirSync(into).find((name) => name.endsWith(".tgz")),
    ),
  };
};

/** This system's program, packed as a release packs it. */
export const packProgram = (binary: string, version: string): PackedPackage & { bytes: number } => {
  mkdirSync(outDir, { recursive: true });
  const packed = packNativePackage({ kind: "program", target, binary, version, outDir });
  return {
    packageName: programPackage(target),
    tarball: packed.tarballPath!,
    sha256: "",
    bytes: packed.bytes,
  };
};

/**
 * What a release from this checkout publishes: the CLI, and its plugins as an install has them.
 * `previous` is the release people come from: the newest on npm before that version.
 */
export const packCandidate = async (from?: string) => {
  const packs = packReleaseCandidate();
  const packed = (name: string) => packs.find((pack) => pack.packageName === name)!;
  const cli = packed("@workit-dev/cli");
  const manifest = JSON.parse(readTarballFile(cli.tarball, "package.json"));
  const version = String(manifest.version);
  const previous = from ?? (await releaseBefore(version));
  const plugins = Object.fromEntries(
    HOSTS.map((host) => [host, extractTarball(packed(`@workit-dev/${host}`).tarball).packageDir]),
  ) as Record<Host, string>;
  const shipped = { ...plugins };
  if (!WINDOWS) {
    // As an install has it (core/hook-start.mjs), in a folder like the one Claude Code makes.
    const installed = path.join(base, "plugins", "cache", "workit", "workit", version);
    cpSync(plugins["claude-code"], installed, { recursive: true });
    need(startWithoutNode(installed), "the hooks of Claude Code go on starting with node");
    plugins["claude-code"] = installed;
  }
  return { cli, manifest, version, previous, plugins, packed: shipped };
};

export const removeBase = (): void => {
  try {
    rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
  } catch {
    // Windows keeps a file in use; the runner goes away with it.
  }
};
