// `workit uninstall` undoes what `workit install` and `workit setup` did, per
// host: every file of the host is as it was before. The host CLIs are fakes
// that change the disk as the real ones do (codex-cli 0.179.0 and Claude Code
// 2.1.355, measured on scratch homes): `codex plugin remove` answers 0 for an
// absent plugin, `marketplace remove` answers 1 for an absent marketplace.
// Every run uses a temp HOME and a fixture PATH.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Io } from "@/packages/workit-cli/src/output";
import { CODEX_LEGACY_MARKETPLACE as OLD } from "@/packages/workit-cli/src/upgrade/codex-marketplace";
import {
  claudeStaleWorkitRecords,
  runHostCommand,
} from "@/packages/workit-cli/src/admin/host-install";
import { run as install } from "@/packages/workit-cli/src/verbs/install";
import { run as setup } from "@/packages/workit-cli/src/verbs/setup";
import { run as uninstall } from "@/packages/workit-cli/src/verbs/uninstall";

setDefaultTimeout(60_000);

const REPO = path.resolve(import.meta.dir, "../..");
const scratch = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), "wk-roundtrip-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const write = (file: string, value: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
};

const CANONICAL = {
  name: "workit",
  repository: "https://github.com/BrainerVirus/workit",
};

// FAKE_FAIL: a command prefix that fails; FAKE_KILL: one after which the caller is killed.
write(
  path.join(scratch, "host.ts"),
  `import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
const [host, ...args] = process.argv.slice(2);
const line = args.join(" ");
const env = process.env;
const text = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const put = (file, value) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\\n");
};
const json = (file, empty) => (existsSync(file) ? JSON.parse(text(file)) : empty);
const fail = (why) => { console.error(why); process.exit(1); };
const manifest = ${JSON.stringify(CANONICAL)};
if (env.FAKE_FAIL && line.startsWith(env.FAKE_FAIL)) fail(host + ": store locked");
const market = args[2];
if (host === "codex") {
  const home = env.CODEX_HOME;
  const config = path.join(home, "config.toml");
  const [plugin, from] = (args[2] ?? "").split("@");
  const clone = path.join(home, ".tmp/marketplaces", args[3] ?? "");
  const add = (header, body) => {
    if (!text(config).includes(header)) put(config, text(config) + "\\n" + header + "\\n" + body + "\\n");
  };
  const drop = (header) => {
    const at = text(config).indexOf("\\n" + header + "\\n");
    if (at < 0) return false;
    const next = text(config).indexOf("\\n\\n[", at + 1);
    put(config, text(config).slice(0, at) + (next < 0 ? "" : text(config).slice(next + 1)));
    return true;
  };
  if (line.startsWith("plugin marketplace add")) {
    put(path.join(home, ".tmp/marketplaces/workit/README.md"), "clone");
    add("[marketplaces.workit]", 'source_type = "git"\\nsource = "' + args[3] + '"');
  } else if (line.startsWith("plugin add")) {
    put(path.join(home, "plugins/cache", from, plugin, "2.0.0/.codex-plugin/plugin.json"), manifest);
    add('[plugins."' + args[2] + '"]', "enabled = true");
  } else if (line.startsWith("plugin remove")) {
    drop('[plugins."' + args[2] + '"]');
    rmSync(path.join(home, "plugins/cache", from, plugin), { recursive: true, force: true });
  } else if (line.startsWith("plugin marketplace remove")) {
    const known = drop("[marketplaces." + args[3] + "]");
    if (!known && !existsSync(clone)) fail("Error: marketplace is not configured or installed");
    rmSync(clone, { recursive: true, force: true });
  }
} else {
  const home = env.CLAUDE_CONFIG_DIR;
  const settings = path.join(home, "settings.json");
  const known = path.join(home, "plugins/known_marketplaces.json");
  const registry = path.join(home, "plugins/installed_plugins.json");
  const edit = (file, empty, change) => { const value = json(file, empty); change(value); put(file, value); };
  const source = { source: "github", repo: "BrainerVirus/workit" };
  if (line === "plugin marketplace list --json")
    console.log(JSON.stringify(Object.keys(json(known, {})).map((name) => ({ name })), null, 2));
  else if (line.startsWith("plugin marketplace add")) {
    edit(known, {}, (v) => { v.workit = { source, installLocation: path.join(home, "plugins/marketplaces/workit") }; });
    edit(settings, {}, (v) => { (v.extraKnownMarketplaces ??= {}).workit = { source }; });
  } else if (line.startsWith("plugin install")) {
    const dir = path.join(home, "plugins/cache/workit/workit/2.0.0");
    put(path.join(dir, ".claude-plugin/plugin.json"), manifest);
    edit(registry, { version: 2, plugins: {} }, (v) => { v.plugins["workit@workit"] = [{ installPath: dir, version: "2.0.0", scope: "user" }]; });
    edit(settings, {}, (v) => { (v.enabledPlugins ??= {})["workit@workit"] = true; });
  } else if (line.startsWith("plugin uninstall")) {
    edit(registry, {}, (v) => { delete v.plugins[args[2]]; });
    edit(settings, {}, (v) => { delete v.enabledPlugins[args[2]]; });
  } else if (line.startsWith("plugin marketplace remove")) {
    if (!json(known, {})[args[3]]) fail("Marketplace not found");
    edit(known, {}, (v) => { delete v[args[3]]; });
    edit(settings, {}, (v) => { delete v.extraKnownMarketplaces[args[3]]; });
  }
}
if (env.FAKE_KILL && line.startsWith(env.FAKE_KILL)) process.kill(Number(env.FAKE_PARENT), "SIGKILL");
`,
);

let homes = 0;
/** A temp HOME with the user's own host files, and fake host CLIs on PATH (all but `missing`). */
const world = (missing: string[] = []) => {
  const home = path.join(scratch, `home-${(homes += 1)}`);
  const bin = path.join(scratch, `bin-${homes}`);
  for (const tool of ["claude", "codex"]) {
    if (missing.includes(tool)) continue;
    // The shell stays the script's parent and the CLI is the shell's: FAKE_PARENT.
    write(
      path.join(bin, tool),
      `#!/bin/sh\nFAKE_PARENT=$PPID exec "${process.execPath}" "${path.join(scratch, "host.ts")}" ${tool} "$@"\n`,
    );
    chmodSync(path.join(bin, tool), 0o755);
  }
  write(path.join(bin, "node"), "#!/bin/sh\nexit 0\n");
  chmodSync(path.join(bin, "node"), 0o755);
  write(path.join(home, ".config/workit/config.json"), { locale: "en" });
  write(path.join(home, ".config/workit/workspaces.json"), { version: 1, workspaces: [] });
  write(
    path.join(home, ".codex/config.toml"),
    `# mine\nmodel = "x"\n\n[marketplaces.mine]\nsource_type = "local"\nsource = "/opt/mine"\n\n[plugins."workit@mine"]\nenabled = true\n\n[plugins."other@mine"]\nenabled = true\n`,
  );
  write(path.join(home, ".codex/plugins/cache/mine/workit/1.0.0/.codex-plugin/plugin.json"), {
    name: "workit",
    repository: "https://example.com/mine",
  });
  write(path.join(home, ".codex/agents/workit-reviewer.toml"), 'name = "my own reviewer"\n');
  write(path.join(home, ".codex/agents/mine.toml"), 'name = "mine"\n');
  const mine = { source: { source: "github", repo: "me/mine" } };
  write(path.join(home, ".claude/settings.json"), {
    model: "opus",
    enabledPlugins: { "own@mine": true },
    extraKnownMarketplaces: { mine },
  });
  write(path.join(home, ".claude/plugins/known_marketplaces.json"), { mine });
  write(path.join(home, ".claude/plugins/installed_plugins.json"), {
    version: 2,
    plugins: { "own@mine": [{ installPath: "/opt/own", version: "1.0.0", scope: "user" }] },
  });
  write(path.join(home, ".config/opencode/opencode.json"), '{\n\t"theme": "mine"\n}\n');
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`,
    HOME: home,
    CODEX_HOME: path.join(home, ".codex"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_STATE_HOME: path.join(home, ".local/state"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".local/share"),
    WORKIT_STATE_DIR: path.join(home, ".local/state/workit"),
  };
  return { home, env };
};
type World = ReturnType<typeof world>;

const runIn = async (verb: typeof install, w: World, argv: string[], extra = {}) => {
  const out: string[] = [];
  const io: Io = {
    json: false,
    cwd: w.home,
    env: { ...w.env, ...extra },
    stdout: (text) => void out.push(text),
    stderr: (text) => void out.push(text),
  };
  const code = await verb(argv, io);
  return { code, text: out.join("") };
};

const ROOTS = { codex: ".codex", "claude-code": ".claude", opencode: ".config/opencode" } as const;
type Host = keyof typeof ROOTS;

/** The host's files, path -> text; Claude Code's own plugin cache is its to clean. */
const files = (w: World, host: Host): Record<string, string> => {
  const root = path.join(w.home, ROOTS[host]);
  return Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
      .filter((file) => !file.startsWith("plugins/cache/workit") || host === "codex")
      .toSorted()
      .map((file) => [file, readFileSync(path.join(root, file), "utf8")]),
  );
};

/** What the Workit plugin copies into Codex's agents folder when a session starts. */
const startCodexSession = (w: World) => {
  for (const role of ["verifier", "implementer"])
    write(
      path.join(w.home, `.codex/agents/workit-${role}.toml`),
      `# Generated by Workit 2.0.0 from x; edits are overwritten\nname = "workit-${role}"\n`,
    );
};

const installed = async (host: Host, w = world()) => {
  const before = files(w, host);
  const first = await runIn(install, w, [`--hosts=${host}`, "--yes"]);
  if (host === "opencode") expect(files(w, host)["opencode.json"]).toContain("workit-opencode");
  else expect(first.code, first.text).toBe(0);
  const block = await runIn(setup, w, [`--hosts=${host}`, "--no-shell", "--yes"]);
  expect(block.code, block.text).toBe(0);
  if (host === "codex") startCodexSession(w);
  expect(files(w, host)).not.toEqual(before);
  return { w, before };
};

const posix = test.skipIf(process.platform === "win32"); // the fake hosts are shell scripts

for (const host of ["codex", "claude-code", "opencode"] as const)
  posix(
    `Given a ${host} home with the user's own files, When Workit is installed, set up and uninstalled, Then every file is as before and a second uninstall finds nothing`,
    async () => {
      const { w, before } = await installed(host);
      const run = await runIn(uninstall, w, [`--hosts=${host}`, "--yes"]);
      expect(run.code, run.text).toBe(0);
      expect(files(w, host)).toEqual(before);
      const again = await runIn(uninstall, w, [`--hosts=${host}`, "--yes"]);
      expect(again.code).toBe(0);
      expect(again.text).toContain(`Workit is not installed on ${host}: nothing to remove.`);
    },
  );

posix(
  "Given an edited host file, Then its row says edited, and a deleted one removed",
  async () => {
    const { w } = await installed("opencode");
    const run = await runIn(uninstall, w, ["--hosts=opencode", "--yes"]);
    expect(run.text).toContain(`edited ${path.join(w.home, ".config/opencode/opencode.json")}`);
    expect(run.text).not.toContain("removed ");
  },
);

posix(
  "Given a tab-indented Claude settings file, Then setup and uninstall keep it so",
  async () => {
    const w = world();
    const settings = path.join(w.home, ".claude/settings.json");
    const mine = '{\n\t"model": "opus"\n}\n';
    write(settings, mine);
    expect((await runIn(setup, w, ["--hosts=claude-code", "--no-shell", "--yes"])).code).toBe(0);
    expect(readFileSync(settings, "utf8")).toContain('\n\t"permissions": {\n\t\t"');
    expect((await runIn(uninstall, w, ["--hosts=claude-code", "--yes"])).code).toBe(0);
    expect(readFileSync(settings, "utf8")).toBe(mine);
  },
);

posix(
  "Given --preview for Codex, Then it lists the commands and agents and changes nothing",
  async () => {
    const { w } = await installed("codex");
    const before = files(w, "codex");
    const run = await runIn(uninstall, w, ["--hosts=codex", "--preview"]);
    expect(run.text).toContain("codex plugin remove workit@workit");
    expect(run.text).toContain("codex plugin marketplace remove workit");
    expect(run.text).toContain("agents/workit-verifier.toml");
    expect(run.text).not.toContain("workit-reviewer.toml");
    expect(run.text).not.toContain("workit@mine");
    expect(files(w, "codex")).toEqual(before);
  },
);

posix(
  "Given no codex on PATH, Then the row says what is left and the commands, exit 1, nothing changed",
  async () => {
    const { w } = await installed("codex");
    const before = files(w, "codex");
    const env = { PATH: "/usr/bin:/bin" };
    const run = await runIn(uninstall, w, ["--hosts=codex", "--yes"], env);
    expect(run.code).toBe(1);
    expect(run.text).toContain("codex executable was not found");
    expect(run.text).toContain(
      "still there: plugin workit@workit, marketplace workit, 2 agent files",
    );
    expect(run.text).toContain(
      "`codex plugin remove workit@workit && codex plugin marketplace remove workit`",
    );
    expect(files(w, "codex")).toEqual(before);
  },
);

posix(
  "Given a codex that fails at the marketplace, Then the row names only what is left, exit 1, and the next run finishes",
  async () => {
    const { w, before } = await installed("codex");
    const env = { FAKE_FAIL: "plugin marketplace remove" };
    const run = await runIn(uninstall, w, ["--hosts=codex", "--yes"], env);
    expect(run.code).toBe(1);
    expect(run.text).toContain(
      "codex: store locked; still there: marketplace workit, 2 agent files",
    );
    expect(run.text).toContain("`codex plugin marketplace remove workit`");
    const next = await runIn(uninstall, w, ["--hosts=codex", "--yes"]);
    expect(next.code, next.text).toBe(0);
    expect(files(w, "codex")).toEqual(before);
  },
);

for (const [host, step] of [
  ["codex", "plugin remove"],
  ["codex", "plugin marketplace remove"],
  ["claude-code", "plugin uninstall"],
  ["claude-code", "plugin marketplace remove"],
] as const)
  posix(
    `Given an uninstall of ${host} killed after \`${step}\`, Then the second run finishes`,
    async () => {
      const { w, before } = await installed(host);
      const entry = path.join(scratch, "uninstall.ts");
      write(
        entry,
        `import { run } from ${JSON.stringify(path.join(REPO, "packages/workit-cli/src/verbs/uninstall.ts"))};
const say = (text) => void process.stdout.write(text);
process.exitCode = await run(process.argv.slice(2), { json: false, cwd: process.cwd(), env: process.env, stdout: say, stderr: say });
`,
      );
      const child = Bun.spawnSync([process.execPath, entry, `--hosts=${host}`, "--yes"], {
        cwd: w.home,
        env: { ...w.env, FAKE_KILL: step },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
      });
      expect(child.signalCode, child.stdout.toString() + child.stderr.toString()).toBe("SIGKILL");
      expect(files(w, host)).not.toEqual(before);
      const next = await runIn(uninstall, w, [`--hosts=${host}`, "--yes"]);
      expect(next.code, next.text).toBe(0);
      expect(files(w, host)).toEqual(before);
    },
  );

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "Given a Codex config.toml that cannot be read, Then Codex is left as it is and the row names the file",
  async () => {
    const { w } = await installed("codex");
    const config = path.join(w.home, ".codex/config.toml");
    chmodSync(config, 0o000);
    const run = await runIn(uninstall, w, ["--hosts=codex", "--yes"]);
    chmodSync(config, 0o600);
    expect(run.code).toBe(1);
    expect(run.text).toContain(`failed ${config} (not readable`);
    expect(existsSync(path.join(w.home, ".codex/agents/workit-verifier.toml"))).toBe(true);
  },
);

const oldPlugin = `\n[plugins."workit@${OLD}"]\nenabled = true\n`;
const oldMarketplace = `\n[marketplaces.${OLD}]\nsource_type = "git"\nsource = "https://github.com/BrainerVirus/workit.git"\n`;

for (const [name, toml, clone] of [
  ["under the earlier marketplace name", oldMarketplace + oldPlugin, OLD],
  ["whose move stopped before the new marketplace was in", oldPlugin, "workit"],
] as const)
  posix(`Given a Codex install ${name}, Then it goes too`, async () => {
    const w = world();
    const before = files(w, "codex");
    const root = path.join(w.home, ".codex");
    write(path.join(root, "config.toml"), before["config.toml"] + toml);
    write(
      path.join(root, `plugins/cache/${OLD}/workit/1.0.0/.codex-plugin/plugin.json`),
      CANONICAL,
    );
    write(path.join(root, `.tmp/marketplaces/${clone}/README.md`), "clone");
    const run = await runIn(uninstall, w, ["--hosts=codex", "--yes"]);
    expect(run.code, run.text).toBe(0);
    expect(files(w, "codex")).toEqual(before);
  });

posix(
  "Given a marketplace named workit from the user's own checkout, Then it stays and the row says how to remove it",
  async () => {
    const w = world();
    const config = path.join(w.home, ".codex/config.toml");
    const own = `${readFileSync(config, "utf8")}\n[marketplaces.workit]\nsource_type = "local"\nsource = "/src/workit"\n`;
    write(config, `${own}\n[plugins."workit@workit"]\nenabled = true\n`);
    write(
      path.join(w.home, ".codex/plugins/cache/workit/workit/1.0.0/.codex-plugin/plugin.json"),
      CANONICAL,
    );
    const run = await runIn(uninstall, w, ["--hosts=codex", "--yes"]);
    expect(run.code, run.text).toBe(0);
    expect(readFileSync(config, "utf8")).toBe(own);
    expect(run.text).toContain("`codex plugin marketplace remove workit`");
  },
);

posix(
  "Given another project's Workit install in Claude Code, Then the marketplace it updates from stays",
  async () => {
    const { w } = await installed("claude-code");
    const registry = path.join(w.home, ".claude/plugins/installed_plugins.json");
    const value = JSON.parse(readFileSync(registry, "utf8"));
    const [user] = value.plugins["workit@workit"];
    value.plugins["workit@workit"].push({ ...user, scope: "project", projectPath: "/src/other" });
    write(registry, value);
    const run = await runIn(uninstall, w, ["--hosts=claude-code", "--preview"]);
    expect(run.text).toContain("plugin uninstall workit@workit --scope user");
    expect(run.text).not.toContain("\n  claude plugin marketplace remove workit\n");
    expect(run.text).toContain("/src/other");
    expect(existsSync(registry)).toBe(true);
  },
);

/** Adds to the user's config.toml: a local marketplace and its enabled plugins, each with cached files. */
const ownCodex = (
  w: World,
  market: string,
  plugins: Record<string, unknown>,
  source = "/src/gym",
) => {
  const root = path.join(w.home, ".codex");
  const config = path.join(root, "config.toml");
  const tables = Object.keys(plugins).map(
    (name) => `\n[plugins."${name}@${market}"]\nenabled = true\n`,
  );
  write(
    config,
    `${readFileSync(config, "utf8")}\n[marketplaces.${market}]\nsource_type = "local"\nsource = "${source}"\n${tables.join("")}`,
  );
  for (const [name, manifest] of Object.entries(plugins))
    write(
      path.join(root, `plugins/cache/${market}/${name}/1.0.0/.codex-plugin/plugin.json`),
      manifest,
    );
};
const GYM = { name: "workit", version: "1.0.0", repository: "https://github.com/me/gym" };

for (const market of ["workit", OLD])
  posix(
    `Given the user's own workit@${market} from their own marketplace, Then both stay and the rows say how to remove them`,
    async () => {
      const w = world();
      ownCodex(w, market, { workit: GYM });
      const before = files(w, "codex");
      const run = await runIn(uninstall, w, ["--hosts=codex", "--yes"]);
      expect(run.code, run.text).toBe(0);
      expect(files(w, "codex")).toEqual(before);
      expect(run.text).toContain(`\`codex plugin remove workit@${market}\``);
      expect(run.text).toContain(`\`codex plugin marketplace remove ${market}\``);
      expect(run.text).toContain("Nothing removed.");
    },
  );

posix(
  "Given the user's own marketplace under the earlier name with their tool and Workit's plugin, Then only Workit's plugin goes",
  async () => {
    const w = world();
    const config = path.join(w.home, ".codex/config.toml");
    ownCodex(w, OLD, { tool: { name: "tool" } });
    const before = files(w, "codex");
    write(config, `${readFileSync(config, "utf8")}\n[plugins."workit@${OLD}"]\nenabled = true\n`);
    write(
      path.join(w.home, `.codex/plugins/cache/${OLD}/workit/1.0.0/.codex-plugin/plugin.json`),
      CANONICAL,
    );
    const run = await runIn(uninstall, w, ["--hosts=codex", "--yes"]);
    expect(run.code, run.text).toBe(0);
    expect(files(w, "codex")).toEqual(before);
  },
);

posix(
  "Given another plugin installed from Workit's marketplace, Then the marketplace stays and its row names that plugin",
  async () => {
    const w = world();
    ownCodex(w, "workit", { tool: { name: "tool" } }, "https://github.com/BrainerVirus/workit.git");
    const before = files(w, "codex");
    const run = await runIn(uninstall, w, ["--hosts=codex", "--yes"]);
    expect(files(w, "codex")).toEqual(before);
    expect(run.text).toContain("tool@workit");
  },
);

posix(
  "Given a registered workit@workit without files whose marketplace is the user's, Then it stays; with that marketplace gone, it goes",
  async () => {
    const w = world();
    const config = path.join(w.home, ".codex/config.toml");
    const base = readFileSync(config, "utf8");
    const plugin = `\n[plugins."workit@workit"]\nenabled = true\n`;
    const own = `${base}\n[marketplaces.workit]\nsource_type = "local"\nsource = "/src/gym"\n${plugin}`;
    write(config, own);
    await runIn(uninstall, w, ["--hosts=codex", "--yes"]);
    expect(readFileSync(config, "utf8")).toBe(own);
    write(config, base + plugin);
    await runIn(uninstall, w, ["--hosts=codex", "--yes"]);
    expect(readFileSync(config, "utf8")).toBe(base);
  },
);

posix(
  "Given an agent of the user's that starts as Workit's do but has another name, Then it stays",
  async () => {
    const { w } = await installed("codex");
    const mine = path.join(w.home, ".codex/agents/workit-gym.toml");
    write(mine, '# Generated by Workit 2.0.0 from x\nname = "gym"\n');
    await runIn(uninstall, w, ["--hosts=codex", "--yes"]);
    expect(existsSync(mine)).toBe(true);
    expect(existsSync(path.join(w.home, ".codex/agents/workit-verifier.toml"))).toBe(false);
  },
);

/** The user's own plugin in Claude Code's registry, with the marketplace it came from. */
const ownClaude = (w: World, id: string, source: unknown, manifest: unknown = GYM) => {
  const root = path.join(w.home, ".claude/plugins");
  const [name, market] = id.split("@");
  const dir = path.join(root, "cache", market, name, "1.0.0");
  if (manifest) write(path.join(dir, ".claude-plugin/plugin.json"), manifest);
  const known = JSON.parse(readFileSync(path.join(root, "known_marketplaces.json"), "utf8"));
  write(path.join(root, "known_marketplaces.json"), { ...known, [market]: { source } });
  const registry = JSON.parse(readFileSync(path.join(root, "installed_plugins.json"), "utf8"));
  registry.plugins[id] = [{ installPath: dir, version: "1.0.0", scope: "user" }];
  write(path.join(root, "installed_plugins.json"), registry);
};
const LOCAL = { source: "directory", path: "/src/gym" };
const WORKIT_SOURCE = { source: "github", repo: "BrainerVirus/workit" };

posix(
  "Given the user's own workit@workit in Claude Code, Then plugin and marketplace stay and the rows say how to remove them",
  async () => {
    const w = world();
    ownClaude(w, "workit@workit", LOCAL);
    const before = files(w, "claude-code");
    const run = await runIn(uninstall, w, ["--hosts=claude-code", "--yes"]);
    expect(run.code, run.text).toBe(0);
    expect(files(w, "claude-code")).toEqual(before);
    expect(run.text).toContain("`claude plugin uninstall workit@workit --scope user`");
    expect(run.text).toContain("`claude plugin marketplace remove workit`");
  },
);

posix(
  "Given the user's other plugin from Workit's marketplace in Claude Code, Then the marketplace stays",
  async () => {
    const w = world();
    ownClaude(w, "tool@workit", WORKIT_SOURCE, { name: "tool" });
    const before = files(w, "claude-code");
    const run = await runIn(uninstall, w, ["--hosts=claude-code", "--yes"]);
    expect(files(w, "claude-code")).toEqual(before);
    expect(run.text).toContain("tool@workit");
  },
);

test("Given Claude Code records named workit, Then only one of Workit's whose files are gone is stale", () => {
  const stale = (id: string, source: unknown, manifest: unknown) => {
    const w = world();
    ownClaude(w, id, source, manifest);
    return claudeStaleWorkitRecords(w.home, w.env);
  };
  expect(stale("workit@workit", WORKIT_SOURCE, null)).toEqual(["workit@workit"]);
  expect(stale("workit@workit", LOCAL, null)).toEqual([]);
  expect(stale("workit@workit", LOCAL, GYM)).toEqual([]);
  expect(stale("workit@mine", LOCAL, GYM)).toEqual([]);
});

test("Given the user's own OpenCode plugins named like Workit, Then uninstall leaves the file as it is", async () => {
  const w = world();
  const config = path.join(w.home, ".config/opencode/opencode.json");
  const mine = '{\n  "plugins": ["workit", "workit@1.0.0", "local/workit", "workit-gym"]\n}\n';
  write(config, mine);
  const run = await runIn(uninstall, w, ["--hosts=opencode", "--yes"]);
  expect(run.code, run.text).toBe(0);
  expect(readFileSync(config, "utf8")).toBe(mine);
});

test("Given a host command that hangs, Then its error says it timed out, not only exit 1", () => {
  const step = {
    command: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)"],
    purpose: "x",
  };
  const w = world();
  const result = runHostCommand(step, { home: w.home, env: w.env, timeoutMs: 300 });
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("timed out after 0.3 s");
});
