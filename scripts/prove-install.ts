#!/usr/bin/env bun
// Installs, upgrades, uses and removes this checkout's Workit the way a person
// does, on the system it runs on, with the real Claude Code, Codex and OpenCode
// from npm (CI job "install", docs/agents/testing.md#install-on-every-system).
// Everything happens in temporary homes; the packages come from a registry on
// this machine that serves the packed candidate. No login and no model turn.
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { AGENT_SESSION_VARS } from "../packages/workit-cli/src/admin/host-permissions";
import { launcherDir } from "../packages/workit-core/src/core/cli-locate";
import { SUPPORT_MATRIX } from "../packages/workit-core/src/core/support-matrix";
import { NpmSilent, startCandidateRegistry } from "../test/shared/helpers/candidate-registry";
import {
  isolatedEnv,
  packReleaseCandidate,
  readTarballFile,
  REPO_ROOT,
} from "../test/shared/helpers/packages";

/** The release people upgrade from. */
const PREVIOUS = "4.1.0";
const HOST_PACKAGES = [
  `@anthropic-ai/claude-code@${SUPPORT_MATRIX.claudeCode.cli}`,
  `@openai/codex@${SUPPORT_MATRIX.codex.cli}`,
  `@opencode/cli@${SUPPORT_MATRIX.opencode.current}`,
];
const HOSTS = "claude-code,codex,opencode";
const WINDOWS = process.platform === "win32";
const COMMAND_TIMEOUT_MS = 150_000;

type Env = Record<string, string>;
type Ran = { status: number; out: string; stdout: string };
type Home = {
  dir: string;
  env: Env;
  project: string;
  /** Where a command that npm itself installed goes (Windows, 4.1.0). */
  npmPrefix: string;
};

const failures: { step: string; reason: string; silent: boolean }[] = [];
const started = Date.now();
/** What npm left unanswered, asked of the registry once it runs. */
let npmSilence = (): string[] => [];

/** One named step: a failure is kept and the next steps still run, so one run shows every fault. */
const step = async <T>(name: string, run: () => T | Promise<T>): Promise<T | undefined> => {
  const began = Date.now();
  // A hiccup that an earlier step got over is not this step's.
  npmSilence();
  const took = () => `${Math.round((Date.now() - began) / 1000)} s`;
  try {
    const result = await run();
    console.log(`ok    ${name} (${took()})${typeof result === "string" ? `: ${result}` : ""}`);
    return result;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const unanswered = npmSilence();
    const silent = error instanceof NpmSilent || unanswered.length > 0;
    failures.push({ step: name, reason: unanswered[0] ?? reason, silent });
    console.log(`FAIL  ${name} (${took()}): ${reason}`);
    return undefined;
  }
};

const need = (holds: unknown, why: string): void => {
  if (!holds) throw new Error(why);
};

const pathKey = (env: Env): string =>
  Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";

/** Never the sync spawn: the registry answers from this process, which must stay free meanwhile. */
const run = (
  env: Env,
  command: string,
  args: string[],
  options: { cwd?: string; input?: string; shell?: boolean } = {},
): Promise<Ran> => {
  const file = options.shell ? command : Bun.which(command, { PATH: env[pathKey(env)] });
  if (!file) return Promise.resolve({ status: 127, out: `${command} is not on PATH`, stdout: "" });
  // Windows starts a .cmd only through its shell.
  const batch = WINDOWS && /\.(?:cmd|bat)$/i.test(file);
  const quoted = (value: string) => (batch && /[^\w.@/:=-]/.test(value) ? `"${value}"` : value);
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(quoted(file), args.map(quoted), {
      cwd: options.cwd ?? env.USERPROFILE ?? env.HOME,
      env,
      shell: options.shell ?? batch,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let ended = false;
    const end = (status: number, why = "") => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      resolve({ status, stdout, out: `${stdout}\n${stderr}${why}` });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      end(-1, `\nno end after ${COMMAND_TIMEOUT_MS / 1000} s`);
    }, COMMAND_TIMEOUT_MS);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
    child.on("error", (error) => end(-1, `\n${error.message}`));
    // A background service the command started may keep the pipes open.
    child.on("exit", (code) => setTimeout(() => end(code ?? -1), 500));
    child.on("close", (code) => end(code ?? -1));
  });
};

const must = async (what: string, running: Promise<Ran>): Promise<Ran> => {
  const result = await running;
  need(result.status === 0, `${what} exited ${result.status}\n${result.out.trim().slice(-6000)}`);
  return result;
};

const json = (file: string): any => JSON.parse(readFileSync(file, "utf8"));
const text = (file: string): string => (existsSync(file) ? readFileSync(file, "utf8") : "");

/** A home as a person has it: on Windows `Path` and USERPROFILE, and no HOME. */
const makeHome = async (
  base: string,
  name: string,
  bin: string,
  registry: string,
  market: string,
): Promise<Home> => {
  const dir = path.join(base, name);
  const project = path.join(dir, "project");
  const npmPrefix = path.join(base, `${name}-npm`);
  mkdirSync(project, { recursive: true });
  writeFileSync(
    path.join(dir, ".npmrc"),
    // Codex's marketplace names npm's own registry: only the scope's wins over that.
    `registry=${registry}\n@workit-dev:registry=${registry}\nfetch-retries=5\naudit=false\nfund=false\nupdate-notifier=false\n`,
  );
  writeFileSync(
    path.join(dir, ".gitconfig"),
    [
      "[user]\n\tname = Alice\n\temail = alice@example.com",
      `[url "${pathToFileURL(market).href}"]`,
      "\tinsteadOf = https://github.com/BrainerVirus/workit.git",
      "\tinsteadOf = git@github.com:BrainerVirus/workit.git",
      "",
    ].join("\n"),
  );
  const env = isolatedEnv(dir, { DISABLE_AUTOUPDATER: "1", WORKIT_UPDATE_CHECK: "0" });
  for (const key of Object.keys(env))
    if (
      (AGENT_SESSION_VARS as readonly string[]).includes(key) ||
      /^(?:CLAUDE|CODEX_|OPENCODE|npm_|NPM_)/.test(key)
    )
      delete env[key];
  if (WINDOWS) {
    delete env.HOME;
    env.HOMEDRIVE = path.parse(dir).root.slice(0, 2);
    env.HOMEPATH = dir.slice(2);
    // Codex asks Windows for the profile, whatever USERPROFILE says.
    env.CODEX_HOME = path.join(dir, ".codex");
  }
  const key = pathKey(env);
  env[key] = [launcherDir(env), npmPrefix, bin, env[key]].join(path.delimiter);
  await must("git init", run(env, "git", ["init", "-q", project]));
  return { dir, env, project, npmPrefix };
};

/** The marketplace files of this checkout as the git repository the hosts clone. */
const makeMarketplace = (base: string): string => {
  const dir = path.join(base, "marketplace");
  mkdirSync(path.join(dir, ".agents", "plugins"), { recursive: true });
  mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
  for (const file of [".agents/plugins/marketplace.json", ".claude-plugin/marketplace.json"])
    writeFileSync(path.join(dir, file), readFileSync(path.join(REPO_ROOT, file)));
  const git = (...args: string[]) => {
    const result = spawnSync(
      "git",
      ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      { encoding: "utf8", timeout: 30_000 },
    );
    need(result.status === 0, `git ${args[0]}: ${result.stderr}`);
  };
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "marketplace");
  return dir;
};

const files = (home: Home) => ({
  claudeSettings: path.join(home.dir, ".claude", "settings.json"),
  claudePlugins: path.join(home.dir, ".claude", "plugins", "installed_plugins.json"),
  codexConfig: path.join(home.dir, ".codex", "config.toml"),
  codexRules: path.join(home.dir, ".codex", "rules", "workit.rules"),
  codexOwnRules: path.join(home.dir, ".codex", "rules", "mine.rules"),
  codexCache: path.join(home.dir, ".codex", "plugins", "cache", "workit", "workit"),
  opencode: path.join(home.dir, ".config", "opencode", "opencode.json"),
});

const list = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []);

type OpencodePlugin = { version?: string; status?: string };

/** What the real OpenCode says of the plugin, once its service has loaded it. */
const opencodePlugin = async (home: Home, wanted?: string): Promise<OpencodePlugin> => {
  let seen: OpencodePlugin = {};
  let last = "";
  for (let look = 0; look < 40; look += 1) {
    const args = ["api", "plugin.list", "-H", `x-opencode-directory:${home.dir}`];
    const answer = await run(home.env, "opencode", args);
    last = answer.out;
    try {
      const entry = JSON.parse(answer.stdout).data.find((item: any) =>
        /@workit-dev\/opencode/.test(String(item?.source?.target)),
      );
      if (entry) seen = { version: entry.source.version, status: entry.state?.status };
    } catch {
      // Not ready yet.
    }
    if (seen.status === "active" && (!wanted || seen.version === wanted)) return seen;
    await Bun.sleep(1000);
  }
  throw new Error(
    `OpenCode lists the plugin as ${JSON.stringify(seen)}, not active${wanted ? ` ${wanted}` : ""}\n${last.trim().slice(-300)}`,
  );
};

/** One version everywhere, each read from the part itself. */
const versions = async (home: Home, wanted: string): Promise<string> => {
  const at = files(home);
  const cli = await run(home.env, "workit", ["--version"]);
  const found = {
    workit: /\d+\.\d+\.\d+/.exec(cli.stdout)?.[0] ?? cli.out.trim(),
    "claude-code": (existsSync(at.claudePlugins)
      ? (json(at.claudePlugins).plugins["workit@workit"] ?? [])
      : []
    )
      .map((entry: { version: string }) => entry.version)
      .join(","),
    codex: list(at.codexCache).join(","),
    opencode: (await opencodePlugin(home, wanted)).version ?? "",
  };
  const line = Object.entries(found)
    .map(([part, version]) => `${part} ${version || "none"}`)
    .join(", ");
  need(
    Object.values(found).every((version) => version === wanted),
    `not ${wanted} everywhere: ${line}`,
  );
  return line;
};

/** Doctor rows that are right after an install nobody has used yet, and why. */
const ALWAYS = {
  codex_hooks: "Codex runs plugin hooks once the person trusts them in /hooks",
  heavy_scope: "a CI runner has no systemd user session",
};
const FIRST_START = { codex_agents: "Workit's Codex launcher copies them when Codex first starts" };

const doctor = async (home: Home, explained: Record<string, string>): Promise<string> => {
  const result = await run(home.env, "workit", ["doctor", "--json"], { cwd: home.project });
  let checks: { id: string; status: string; detail: string }[];
  try {
    const report = JSON.parse(result.stdout);
    checks = report.checks ?? report.data.checks;
  } catch {
    throw new Error(`doctor exited ${result.status} without a report\n${result.out.slice(-3000)}`);
  }
  const bad = checks.filter((check) => check.status === "fail" || check.status === "warn");
  const open = bad.filter((check) => !explained[check.id]);
  need(
    open.length === 0,
    `doctor: ${open.map((check) => `${check.status} ${check.id}: ${check.detail}`).join("\n")}`,
  );
  return `${checks.length} rows${bad.map((check) => `; ${check.id} is explained: ${explained[check.id]}`).join("")}`;
};

/** The hook command exactly as the installed plugin registers it, with a session start on stdin. */
const hook = async (home: Home, host: "claude-code" | "codex"): Promise<string> => {
  const at = files(home);
  const root =
    host === "codex"
      ? path.join(at.codexCache, list(at.codexCache)[0] ?? "")
      : String(json(at.claudePlugins).plugins["workit@workit"][0].installPath);
  const entry = json(path.join(root, "hooks", "hooks.json")).hooks.SessionStart[0].hooks[0] as {
    command: string;
    commandWindows?: string;
    args?: string[];
  };
  const command = (WINDOWS && entry.commandWindows) || entry.command;
  // `workit setup` has installed it: on Linux and macOS no hook starts `node` itself.
  const line = [command, ...(entry.args ?? [])].join(" ");
  need(line.includes("start.sh") === !WINDOWS, `${host} starts its hooks with ${line}`);
  const filled = (value: string) => value.replace(/\$\{(?:CLAUDE_)?PLUGIN_ROOT\}/g, root);
  const input = JSON.stringify({
    session_id: "prove-install",
    cwd: home.project,
    hook_event_name: "SessionStart",
    source: "startup",
    transcript_path: null,
    permission_mode: "default",
    model: "none",
  });
  const env = { ...home.env, PLUGIN_ROOT: root, CLAUDE_PLUGIN_ROOT: root };
  const result = await must(
    `${host} SessionStart hook`,
    run(env, filled(command), (entry.args ?? []).map(filled), {
      cwd: home.project,
      input,
      shell: !entry.args,
    }),
  );
  const context = JSON.parse(result.stdout).hookSpecificOutput?.additionalContext ?? "";
  need(/workit/i.test(context), `the hook gave no Workit context: ${result.out.slice(0, 1000)}`);
  return `SessionStart gave ${context.length} characters of context`;
};

const OWN_CLAUDE_RULE = "Bash(make build)";
const OWN_OPENCODE_RULE = { action: "shell", resource: "make build*", effect: "allow" };
const OWN_CODEX_RULE = 'prefix_rule(pattern=["make","build"], decision="allow")\n';
const OWN_CODEX_SETTING = "[tui]\nanimations = false\n";

const edit = (file: string, change: (value: any) => void): void => {
  const value = existsSync(file) ? json(file) : {};
  change(value);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};

/** One rule and one setting of the person's own for each host. */
const addOwn = (home: Home): void => {
  const at = files(home);
  edit(at.claudeSettings, (value) => {
    ((value.permissions ??= {}).allow ??= []).push(OWN_CLAUDE_RULE);
    value.spinnerTipsEnabled = false;
  });
  edit(at.opencode, (value) => {
    (value.permissions ??= []).push(OWN_OPENCODE_RULE);
    value.theme = "system";
  });
  mkdirSync(path.dirname(at.codexOwnRules), { recursive: true });
  writeFileSync(at.codexOwnRules, OWN_CODEX_RULE);
  writeFileSync(at.codexConfig, `${text(at.codexConfig)}\n${OWN_CODEX_SETTING}`);
};

const ownKept = (home: Home): string => {
  const at = files(home);
  const claude = json(at.claudeSettings);
  const opencode = json(at.opencode);
  const lost = Object.entries({
    "Claude Code's rule": claude.permissions?.allow?.includes(OWN_CLAUDE_RULE),
    "Claude Code's setting": claude.spinnerTipsEnabled === false,
    "OpenCode's rule": opencode.permissions?.some((rule: unknown) =>
      Bun.deepEquals(rule, OWN_OPENCODE_RULE),
    ),
    "OpenCode's setting": opencode.theme === "system",
    "Codex's rule": text(at.codexOwnRules) === OWN_CODEX_RULE,
    "Codex's setting": /\[tui\]\r?\nanimations = false/.test(text(at.codexConfig)),
  }).flatMap(([what, kept]) => (kept ? [] : [what]));
  need(lost.length === 0, `lost: ${lost.join(", ")}`);
  return "a rule and a setting of each host";
};

/** The bytes a second run must leave alone. */
const snapshot = async (home: Home): Promise<Record<string, string>> => {
  const at = files(home);
  const agents = path.join(home.dir, ".codex", "agents");
  const watched = [
    at.claudeSettings,
    at.claudePlugins,
    at.codexConfig,
    at.codexRules,
    at.codexOwnRules,
    at.opencode,
    ...list(agents).map((name) => path.join(agents, name)),
  ];
  return {
    ...Object.fromEntries(watched.map((file) => [file, text(file)])),
    [at.codexCache]: list(at.codexCache).join(),
    workit: (await run(home.env, "workit", ["--version"])).stdout,
  };
};

const unchanged = (before: Record<string, string>, after: Record<string, string>): void => {
  const changed = Object.keys({ ...before, ...after }).filter((at) => before[at] !== after[at]);
  need(changed.length === 0, `the second run changed ${changed.join(", ")}`);
};

/** The picker of `workit uninstall`, the only place that also removes the command, in a real terminal. */
const uninstall = async (home: Home): Promise<string> => {
  const file = Bun.which("workit", { PATH: home.env[pathKey(home.env)] });
  need(file, "workit is not on PATH");
  let screen = "";
  const command = WINDOWS ? ["cmd.exe", "/d", "/c", file!] : [file!];
  const child = Bun.spawn([...command, "uninstall"], {
    cwd: home.dir,
    env: { ...home.env, TERM: "xterm-256color" },
    terminal: { cols: 200, rows: 100, data: (_terminal, chunk) => (screen += String(chunk)) },
  });
  const shows = async (words: string) => {
    for (let look = 0; look < 120; look += 1) {
      if (screen.includes(words)) return;
      await Bun.sleep(500);
    }
    child.kill();
    throw new Error(`the picker never showed "${words}"\n${screen.slice(-3000)}`);
  };
  const [space, down, enter] = [" ", "\u001b[B", "\r"];
  await shows("Enter to continue");
  // OpenCode, Cursor, Codex, Pi, Claude Code, the command.
  for (const key of [space, down, down, space, down, down, space, down, space, enter]) {
    child.terminal!.write(key);
    await Bun.sleep(300);
  }
  await shows("Apply uninstall?");
  child.terminal!.write("y");
  const timer = setTimeout(() => child.kill(), COMMAND_TIMEOUT_MS);
  const code = await child.exited;
  clearTimeout(timer);
  need(code === 0, `workit uninstall exited ${code}\n${screen.slice(-5000)}`);
  return "hosts and command, in a terminal";
};

/** Files that stay by design, below the home. Any other file named after Workit is a leftover. */
const KEPT: [RegExp, string][] = [
  [/^(?:\.config|AppData\/Roaming)\/workit\//, "the person's Workit settings"],
  [
    /^(?:\.local\/state\/workit|AppData\/Local\/workit(?!\/install\/))\//,
    "Workit's records and the copies of the files it edited",
  ],
  [/^project\/\.git\/workit\//, "the project's own ledger"],
  [/^\.claude\/plugins\/cache\//, "Claude Code's cache of a plugin it no longer has"],
  [/^(?:\.cache|AppData\/Local)\/opencode\//, "OpenCode's package cache"],
];

const leftovers = (home: Home): string => {
  const at = files(home);
  const found: string[] = [];
  const kept = new Set<string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      const name = path.relative(home.dir, file).split(path.sep).join("/");
      if (/^(?:\.npm|AppData\/Local\/npm-cache)$/.test(name)) continue;
      if (entry.isDirectory()) walk(file);
      else if (/workit/i.test(name)) {
        const why = KEPT.find(([pattern]) => pattern.test(name));
        if (why) kept.add(why[1]);
        else found.push(name);
      }
    }
  };
  walk(home.dir);
  for (const file of [at.claudeSettings, at.claudePlugins, at.codexConfig, at.opencode])
    if (/workit/i.test(text(file)))
      found.push(`${path.relative(home.dir, file)} still names Workit`);
  need(found.length === 0, `left behind:\n${found.slice(0, 40).join("\n")}`);
  return `kept by design: ${[...kept].join("; ")}`;
};

/**
 * On Windows 4.1.0 starts neither npm nor a host's command, so its `install`
 * and `upgrade` fail there: the command came from npm, the plugins from the
 * hosts' own commands, and the way up is npx. Goes once PREVIOUS is later.
 */
const installPreviousByHand = async (home: Home): Promise<void> => {
  const at = files(home);
  const cli = ["install", "--global", "--prefix", home.npmPrefix, `@workit-dev/cli@${PREVIOUS}`];
  await must("npm install of the command", run(home.env, "npm", cli));
  for (const [host, ...args] of [
    ["claude", "plugin", "marketplace", "add", "BrainerVirus/workit"],
    ["claude", "plugin", "install", "workit@workit", "--scope", "user"],
    ["codex", "plugin", "marketplace", "add", "https://github.com/BrainerVirus/workit.git"],
    ["codex", "plugin", "add", "workit@workit"],
  ])
    await must(`${host} ${args.join(" ")}`, run(home.env, host, args));
  edit(at.opencode, (value) => {
    value.plugins = ["@workit-dev/opencode"];
  });
};

const proveUpgrade = async (home: Home, candidate: string, release: () => void): Promise<void> => {
  const workit = (...args: string[]) =>
    must(`workit ${args.join(" ")}`, run(home.env, "workit", args));
  const installed = await step(`${PREVIOUS}: install`, async () => {
    if (WINDOWS) await installPreviousByHand(home);
    else {
      const cli = `@workit-dev/cli@${PREVIOUS}`;
      const args = ["-y", cli, "upgrade", "--hosts=none", "--cli", "--yes"];
      await must("npx upgrade --cli", run(home.env, "npx", args));
      await workit("install", `--hosts=${HOSTS}`, "--yes");
    }
    await workit("setup", "--yes");
    return versions(home, PREVIOUS);
  });
  // The next steps say nothing about an install that is not there.
  if (!installed) return;
  addOwn(home);
  release();
  await step(`upgrade to ${candidate}`, async () => {
    if (WINDOWS) {
      const args = ["-y", "@workit-dev/cli@latest", "upgrade", "--yes"];
      await must("npx upgrade", run(home.env, "npx", args));
      const old = ["uninstall", "--global", "--prefix", home.npmPrefix, "@workit-dev/cli"];
      await must("npm uninstall of the old copy", run(home.env, "npm", old));
    } else await workit("upgrade", "--yes");
    return versions(home, candidate);
  });
  await step("upgrade: own settings kept", () => ownKept(home));
  await step("upgrade: a second run changes nothing", async () => {
    const before = await snapshot(home);
    await workit("upgrade", "--yes");
    unchanged(before, await snapshot(home));
  });
  await step("upgrade: doctor", () => doctor(home, ALWAYS));
  const gone = await step("upgrade: uninstall", () => uninstall(home));
  if (gone) await step("upgrade: nothing left", () => leftovers(home));
  await step("upgrade: own settings kept by the uninstall", () => ownKept(home));
};

const proveFresh = async (home: Home, candidate: string, tarball: string): Promise<void> => {
  const installed = await step("fresh: npx <tarball> init --yes", async () => {
    const spec = `file:${path.relative(home.dir, realpathSync(tarball)).split(path.sep).join("/")}`;
    await must("init", run(home.env, "npx", ["-y", spec, "init", "--yes"]));
    return versions(home, candidate);
  });
  if (!installed) return;
  await step("fresh: doctor", () => doctor(home, { ...ALWAYS, ...FIRST_START }));
  await step("fresh: Claude Code hook", () => hook(home, "claude-code"));
  await step("fresh: Codex hook", () => hook(home, "codex"));
  await step("fresh: OpenCode loads the plugin", async () => {
    const seen = await opencodePlugin(home, candidate);
    return `${seen.version} ${seen.status}`;
  });
  const gone = await step("fresh: uninstall", () => uninstall(home));
  if (gone) await step("fresh: nothing left", () => leftovers(home));
};

const main = async (): Promise<void> => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-prove-install-")));
  const homes: Home[] = [];
  let stop = () => {};
  try {
    const packs = await step("pack the six packages", () => packReleaseCandidate());
    if (!packs) return;
    const cli = packs.find((pack) => pack.packageName === "@workit-dev/cli")!;
    const candidate = String(JSON.parse(readTarballFile(cli.tarball, "package.json")).version);
    const registry = await step(`npm serves ${PREVIOUS}`, () =>
      startCandidateRegistry({ packs, previous: PREVIOUS }),
    );
    if (!registry) return;
    stop = registry.stop;
    npmSilence = registry.silent;
    const market = makeMarketplace(base);
    const prefix = path.join(base, "hosts");
    const bin = WINDOWS ? prefix : path.join(prefix, "bin");
    const home = async (name: string) => {
      const made = await makeHome(base, name, bin, registry.url, market);
      homes.push(made);
      return made;
    };

    const old = await home("upgrade");
    // 4.1.0 installs into Codex only once Codex was started.
    mkdirSync(path.join(old.dir, ".codex"));
    const hosts = await step("install the hosts from npm", async () => {
      const args = ["install", "--global", "--prefix", prefix, ...HOST_PACKAGES];
      await must("npm install", run(old.env, "npm", args));
      const found: string[] = [];
      for (const name of ["claude", "codex", "opencode"])
        found.push((await must(name, run(old.env, name, ["--version"]))).stdout.trim());
      return found.join(", ");
    });
    if (!hosts) return;
    await proveUpgrade(old, candidate, registry.release);
    // OpenCode's service has one port for the whole machine: the next home needs it.
    await run(old.env, "opencode", ["service", "stop"]);
    registry.release();
    await proveFresh(await home("fresh"), candidate, cli.tarball);
  } finally {
    for (const { env } of homes) await run(env, "opencode", ["service", "stop"]);
    stop();
    try {
      rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Windows keeps a file in use; the runner goes away with it.
    }
  }
};

await main();
const took = `${Math.round((Date.now() - started) / 1000)} s on ${process.platform} ${process.arch}`;
if (failures.length === 0) console.log(`\nWorkit installs, upgrades, runs and leaves: ${took}`);
else {
  console.log(`\n${failures.length} step(s) failed, ${took}`);
  for (const { step: name, reason, silent } of failures) {
    const first = reason.split("\n", 1)[0];
    console.log(
      silent
        ? `::error title=npm did not answer::"${name}": ${first}. This says nothing about Workit: run the job again.`
        : `::error title=install::"${name}" failed: ${first}`,
    );
  }
  process.exitCode = 1;
}
