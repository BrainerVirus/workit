import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  installedHostApp,
  isCodexWorkitInstalled,
  planHostInstall,
  findHostExecutable,
  hostCommand,
  makeCodexHome,
  resolveWindowsShimEntry,
  runHostCommand,
  runHostInstall,
} from "@/packages/workit-cli/src/admin/host-install";
import { CODEX_MARKETPLACE } from "@/packages/workit-cli/src/upgrade/codex-marketplace";

const temp = (prefix: string) => mkdtempSync(path.join(os.tmpdir(), prefix));
const executable = (file: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "#!/usr/bin/env node\n", { mode: 0o755 });
};

test("Codex setup uses the registered marketplace and stops duplicate registration", () => {
  const home = temp("workit-codex-install-home-");
  const bin = temp("workit-codex-install-bin-");
  try {
    executable(path.join(bin, "node"));
    executable(path.join(bin, "codex"));
    const commands = planHostInstall("codex", { home, cwd: home, env: { HOME: home, PATH: bin } });
    expect(commands.slice(1).map((command) => command.args.slice(-3))).toEqual([
      ["plugin", "marketplace", "list"],
      ["marketplace", "add", "https://github.com/BrainerVirus/workit.git"],
      ["plugin", "add", "workit@workit"],
    ]);
    const ran: string[] = [];
    const result = runHostInstall(commands, (command) => {
      ran.push(command.purpose);
      return {
        exitCode: 0,
        stdout: command.purpose.includes("already registered") ? "workit" : "",
        stderr: "",
      };
    });
    expect(result.ok).toBe(true);
    expect(ran).toEqual([
      "Check the Node.js 24+ package runtime requirement",
      "Check whether the Workit marketplace is already registered",
      "Install the Workit Codex plugin",
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test("a fresh Codex install registers marketplace workit and plugin workit@workit", () => {
  // Codex names the marketplace after .agents/plugins/marketplace.json.
  const manifest = JSON.parse(
    readFileSync(path.resolve(import.meta.dir, "../../.agents/plugins/marketplace.json"), "utf8"),
  );
  expect(manifest.name).toBe("workit");
  expect(CODEX_MARKETPLACE).toBe("workit");
  expect(manifest.plugins.map((plugin: { name: string }) => plugin.name)).toEqual(["workit"]);
});

test("Codex setup moves an install registered under the old marketplace name to workit@workit", () => {
  const oldName = ["workflow", "toolkit"].join("-");
  const home = temp("workit-codex-migrate-home-");
  const bin = temp("workit-codex-migrate-bin-");
  try {
    executable(path.join(bin, "node"));
    executable(path.join(bin, "codex"));
    // An installed plugin cache: setup would otherwise skip Codex as installed.
    const cached = path.join(home, ".codex", "plugins", "cache", oldName, "workit", "8.0.0");
    mkdirSync(path.join(cached, ".codex-plugin"), { recursive: true });
    writeFileSync(
      path.join(cached, ".codex-plugin", "plugin.json"),
      JSON.stringify({
        name: "workit",
        repository: "https://github.com/BrainerVirus/workit",
      }),
    );
    writeFileSync(
      path.join(home, ".codex", "config.toml"),
      `[marketplaces.${oldName}]\nsource = "https://github.com/BrainerVirus/workit.git"\n\n[plugins."workit@${oldName}"]\nenabled = true\n`,
    );
    for (const mode of ["install", "upgrade"] as const) {
      const commands = planHostInstall("codex", {
        home,
        cwd: home,
        env: { HOME: home, PATH: bin },
        mode,
      });
      expect(commands.slice(1).map((command) => command.args.slice(-4).join(" "))).toEqual([
        `plugin marketplace remove ${oldName}`,
        "plugin marketplace add https://github.com/BrainerVirus/workit.git",
        "plugin add workit@workit",
        `plugin remove workit@${oldName}`,
      ]);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test("OpenCode keeps native setup but refuses an unqualified scoped upgrade", () => {
  expect(planHostInstall("opencode")).toEqual([]);
  expect(() => planHostInstall("opencode", { mode: "upgrade" })).toThrow(
    /cannot target the Workit server plugin for a scoped update.*registration was preserved/,
  );
});

test("host install stops after a failed native command", () => {
  const result = runHostInstall(
    [
      { command: "codex", args: ["plugin", "marketplace", "add"], purpose: "marketplace" },
      { command: "codex", args: ["plugin", "add"], purpose: "plugin" },
    ],
    (command) => ({
      exitCode: command.purpose === "marketplace" ? 1 : 0,
      stdout: "",
      stderr: "offline",
    }),
  );
  expect(result.ok).toBe(false);
  expect(result.results).toHaveLength(1);
});

test("desktop detection checks installed app paths without treating config directories as hosts", () => {
  const seen: string[] = [];
  const mac = installedHostApp("codex", "/Users/example", {}, "darwin", (candidate) => {
    seen.push(candidate);
    return candidate === "/Applications/Codex.app";
  });
  expect(mac).toBe(true);
  expect(seen).toContain("/Applications/Codex.app");

  const windows = installedHostApp(
    "opencode",
    "C:\\Users\\example",
    {
      LOCALAPPDATA: "C:\\Users\\example\\AppData\\Local",
    },
    "win32",
    (candidate) =>
      candidate === "C:\\Users\\example\\AppData\\Local\\Programs\\OpenCode\\OpenCode.exe",
  );
  expect(windows).toBe(true);
});

test("Windows npm shims resolve a known JavaScript entrypoint without invoking cmd.exe", () => {
  const shim = "C:\\Users\\example\\AppData\\Roaming\\npm\\codex.cmd";
  const expected =
    "C:\\Users\\example\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js";
  const source = `@echo off\r\n"%~dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`;
  const entry = resolveWindowsShimEntry(source, shim, (candidate) => candidate === expected);
  expect(entry).toBe(expected);
});

// The shims as npm 11 writes them.
const DIR = "C:\\Users\\example\\npm";
test.each([
  [
    "claude",
    `@ECHO off\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n`,
    `${DIR}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`,
  ],
  [
    "codex",
    `IF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`,
    `${DIR}\\node_modules\\@openai\\codex\\bin\\codex.js`,
  ],
  [
    "yarn's codex",
    `@"%~dp0\\..\\Data\\global\\node_modules\\.bin\\codex.cmd"   %*\r\n`,
    "C:\\Users\\example\\Data\\global\\node_modules\\.bin\\codex.cmd",
  ],
  [
    ".bin/codex",
    `@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\..\\@openai\\codex\\bin\\codex.js" %*\r\n)\r\n`,
    "C:\\Users\\example\\npm\\@openai\\codex\\bin\\codex.js",
  ],
  [
    "npm",
    `SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"\r\nSET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"\r\n"%NODE_EXE%" "%NPM_CLI_JS%" %*\r\n`,
    `${DIR}\\node_modules\\npm\\bin\\npm-cli.js`,
  ],
])("Given the .cmd of %s, Then what it starts is found", (name, shim, entry) => {
  expect(resolveWindowsShimEntry(shim, `${DIR}\\${name}.cmd`, () => true)).toBe(entry);
});

test.skipIf(process.platform !== "win32")(
  "Given npm's shell script beside a .cmd, When Windows looks the host up in `Path`, Then the .cmd wins",
  () => {
    const bin = temp("workit-windows-lookup-");
    try {
      executable(path.join(bin, "codex"));
      executable(path.join(bin, "codex.cmd"));
      expect(findHostExecutable("codex", { home: bin, env: { Path: bin } })).toBe(
        path.join(bin, "codex.cmd"),
      );
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "win32")(
  "Given Volta's codex.cmd, When Workit runs codex, Then volta.exe gets its name",
  () => {
    const bin = temp("workit-windows-volta-");
    try {
      writeFileSync(path.join(bin, "codex.cmd"), "@echo off\r\nvolta run %~n0 %*\r\n");
      writeFileSync(path.join(bin, "volta.exe"), "");
      const { command, args } = hostCommand("codex", ["plugin"], { env: { Path: bin } });
      expect([command, ...args]).toEqual([path.join(bin, "volta.exe"), "run", "codex", "plugin"]);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  },
);

test("native registration verification follows Codex version caches", () => {
  const home = temp("workit-host-verify-home-");
  const codexHome = path.join(home, ".codex");
  const codexPackage = path.join(codexHome, "plugins", "cache", "workit", "workit", "2.0.2");
  try {
    mkdirSync(path.join(codexPackage, ".codex-plugin"), { recursive: true });
    writeFileSync(
      path.join(codexPackage, ".codex-plugin", "plugin.json"),
      JSON.stringify({ name: "workit", repository: "https://github.com/BrainerVirus/workit" }),
    );
    expect(isCodexWorkitInstalled(home, { CODEX_HOME: codexHome })).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("native command context routes HOME and host data directories into the injected home", () => {
  const home = temp("workit-host-run-home-");
  try {
    const result = runHostCommand(
      {
        command: process.execPath,
        args: [
          "-e",
          "process.stdout.write(JSON.stringify([process.env.HOME,process.env.CODEX_HOME,process.env.XDG_CONFIG_HOME]))",
        ],
        purpose: "test isolated environment",
      },
      { home },
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      home,
      path.join(home, ".codex"),
      path.join(home, ".config"),
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Given Codex was never started, When a host command runs, Then it makes no folder; an install makes Codex's own", () => {
  const home = temp("workit-codex-first-start-");
  const codexHome = path.join(home, ".codex");
  try {
    runHostCommand({ command: process.execPath, args: ["-e", "0"], purpose: "look" }, { home });
    makeCodexHome(home, { CODEX_HOME: path.join(home, "elsewhere") });
    expect(readdirSync(home)).toEqual([]);
    makeCodexHome(home);
    expect(existsSync(codexHome)).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
