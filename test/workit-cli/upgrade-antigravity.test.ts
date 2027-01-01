// `workit upgrade` coverage for Google Antigravity + T3 Code plugin installs:
// upgrades, already-current skips, missing T3 Code symlink repairs, broken
// canonical repairs, CLI-bounds-plugin holding, real install-plugin.mjs wiring
// via WORKIT_ANTIGRAVITY_DIR, and 404 apply handling. No live network calls.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  lstatSync,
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
import { runUpgradeCommand, type UpgradeDeps } from "@/packages/workit-cli/src/upgrade";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const REAL_BIN = path.join(REPO_ROOT, "packages/workit-antigravity/bin");

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const write = (file: string, value: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2));
};

const writeAntigravityBundle = (dir: string, version: string) => {
  write(path.join(dir, "plugin.json"), { name: "workit" });
  write(path.join(dir, "hooks.json"), { hooks: {} });
  write(path.join(dir, "mcp_config.json"), { mcpServers: {} });
  write(path.join(dir, "dist/workit-hook.js"), "// hook\n");
  write(path.join(dir, "package.json"), { name: "@workit-dev/antigravity", version });
};

const setupAntigravity = (
  options: {
    cliVersion?: string;
    installedVersion?: string | null;
    t3Providers?: string[];
    linkProviders?: string[];
    registryCli?: string;
    registryAntigravity?: string;
    tarballStatus?: Partial<Record<"cli" | "antigravity", number>>;
  } = {},
) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "wk-upgrade-agy-"));
  homes.push(home);
  const cliVersion = options.cliVersion ?? "4.3.0";
  const installedVersion =
    options.installedVersion === undefined ? "4.3.0" : options.installedVersion;
  const registryCli = options.registryCli ?? "4.4.0";
  const registryAntigravity = options.registryAntigravity ?? "4.4.0";
  const t3Providers = options.t3Providers ?? ["hash-a", "hash-b"];
  const linkProviders = options.linkProviders ?? t3Providers;

  write(path.join(home, ".config/workit/config.json"), { locale: "en" });
  const ownedRoot = path.join(home, ".local/share/workit");
  const cliAt = (dir: string, version: string) =>
    write(path.join(dir, "node_modules/@workit-dev/cli/package.json"), {
      name: "@workit-dev/cli",
      version,
    });
  cliAt(path.join(ownedRoot, "versions", cliVersion), cliVersion);
  symlinkSync(path.join("versions", cliVersion), path.join(ownedRoot, "current"));

  const canonical = path.join(home, ".gemini/config/plugins/workit");
  if (installedVersion !== null) {
    writeAntigravityBundle(canonical, installedVersion);
  }
  const t3Links: string[] = [];
  for (const hash of t3Providers) {
    const configDir = path.join(home, ".t3/userdata/providers/antigravity", hash, "config");
    mkdirSync(path.join(configDir, "plugins"), { recursive: true });
    const linkPath = path.join(configDir, "plugins/workit");
    t3Links.push(linkPath);
    if (installedVersion !== null && linkProviders.includes(hash)) {
      symlinkSync(canonical, linkPath, "dir");
    }
  }

  const calls: Array<{ command: string; args: string[] }> = [];
  const state = { cli: cliVersion };
  const out: string[] = [];
  const now = Date.now();
  const versions = { cli: registryCli, antigravity: registryAntigravity };

  const run: NonNullable<UpgradeDeps["run"]> = (command, args) => {
    calls.push({ command, args });
    if (command === "npm" && args[0] === "view") {
      const part = args[1].replace("@workit-dev/", "").split("@")[0] as "cli" | "antigravity";
      const ver = versions[part] ?? registryCli;
      if (args[2] === "version") return { status: 0, stdout: `${ver}\n` };
      if (args[2] === "dist.tarball")
        return {
          status: 0,
          stdout: `https://registry.npmjs.org/@workit-dev/${part}/-/${part}-${ver}.tgz\n`,
        };
      return {
        status: 0,
        stdout: JSON.stringify({
          versions: ["4.3.0", ...(ver === "4.3.0" ? [] : [ver])],
          time: {
            "4.3.0": new Date(now - 600 * 60_000).toISOString(),
            ...(ver === "4.3.0" ? {} : { [ver]: new Date(now - 2 * 60_000).toISOString() }),
          },
        }),
      };
    }
    if (command === "node24" && args[1] === "install") {
      const ver = args.at(-1)!.split("@").at(-1)!;
      cliAt(args[args.indexOf("--prefix") + 1], ver);
      state.cli = ver;
      return { status: 0, stdout: "" };
    }
    if (command === "npx" && args.includes("workit-antigravity-install")) {
      const pkgArg = args.find((a) => a.startsWith("--package=")) ?? "";
      const targetVersion = pkgArg.split("@").at(-1) ?? registryAntigravity;
      const targetIdx = args.indexOf("--target");
      const targetDir = targetIdx >= 0 ? args[targetIdx + 1] : canonical;
      writeAntigravityBundle(targetDir, targetVersion);
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === "--link" && args[i + 1]) {
          const linkPath = args[i + 1];
          mkdirSync(path.dirname(linkPath), { recursive: true });
          rmSync(linkPath, { recursive: true, force: true });
          symlinkSync(targetDir, linkPath, "dir");
        }
      }
      return { status: 0, stdout: `installed ${targetDir}\n` };
    }
    return { status: 0, stdout: "" };
  };

  const deps: UpgradeDeps = {
    home,
    env: { PATH: path.join(home, "bin") },
    run,
    now: () => now,
    processes: () => [],
    doctor: () => ({ checks: [] }),
    out: { write: (text) => void out.push(text) },
    installNode: () => ({ node: "node24", npmCli: "npm-cli.js", version: "24.0.0" }),
    pathWorkit: () => ({ path: path.join(home, ".local/bin/workit"), version: state.cli }),
    removeCopies: async () => false,
    checkTarball: async (url) => {
      if (url.includes("@workit-dev/cli")) return options.tarballStatus?.cli ?? 200;
      if (url.includes("@workit-dev/antigravity")) return options.tarballStatus?.antigravity ?? 200;
      return 200;
    },
  };

  const upgrade = async (argv: string[], extra: UpgradeDeps = {}) => {
    out.length = 0;
    const code = await runUpgradeCommand(argv, { ...deps, ...extra });
    return { code, text: out.join("") };
  };

  return { home, canonical, t3Links, calls, deps, upgrade };
};

test("Given Antigravity 4.3.0 with two T3 Code providers, When workit upgrade --yes runs against 4.4.0, Then it upgrades the plugin and refreshes both T3 symlinks", async () => {
  const s = setupAntigravity({
    installedVersion: "4.3.0",
    registryCli: "4.4.0",
    registryAntigravity: "4.4.0",
  });
  const { code, text } = await s.upgrade(["--yes"]);
  expect(code, text).toBe(0);
  const npxCall = s.calls.find((c) => c.command === "npx");
  expect(npxCall).toBeDefined();
  expect(npxCall!.args).toEqual([
    "-y",
    "--package=@workit-dev/antigravity@4.4.0",
    "workit-antigravity-install",
    "--target",
    s.canonical,
    "--link",
    s.t3Links[0],
    "--link",
    s.t3Links[1],
  ]);
  const installedPkg = JSON.parse(readFileSync(path.join(s.canonical, "package.json"), "utf8"));
  expect(installedPkg.version).toBe("4.4.0");
  for (const linkPath of s.t3Links) {
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(realpathSync(linkPath)).toBe(realpathSync(s.canonical));
  }
  expect(text).toMatch(/antigravity +updated +4\.3\.0 -> 4\.4\.0; 2 T3 Code links refreshed/);
});

test("Given Antigravity is already current at 4.4.0 with healthy T3 links, When workit upgrade --yes runs, Then it skips Antigravity as already current", async () => {
  const s = setupAntigravity({
    cliVersion: "4.4.0",
    installedVersion: "4.4.0",
    registryCli: "4.4.0",
    registryAntigravity: "4.4.0",
  });
  const { code, text } = await s.upgrade(["--hosts=antigravity", "--yes"]);
  expect(code, text).toBe(0);
  expect(s.calls.some((c) => c.command === "npx")).toBe(false);
  expect(text).toMatch(/antigravity +already current +\(4\.4\.0\)/);
});

test("Given Antigravity is at 4.4.0 but a T3 Code provider link is missing, When --check and upgrade --yes run, Then --check flags the missing link and upgrade restores it", async () => {
  const s = setupAntigravity({
    cliVersion: "4.4.0",
    installedVersion: "4.4.0",
    t3Providers: ["hash-a", "hash-b"],
    linkProviders: ["hash-a"],
    registryCli: "4.4.0",
    registryAntigravity: "4.4.0",
  });
  const check = await s.upgrade(["--check"]);
  expect(check.code, check.text).toBe(0);
  expect(check.text).toContain("T3 Code plugin link missing");

  const { code, text } = await s.upgrade(["--hosts=antigravity", "--yes"]);
  expect(code, text).toBe(0);
  expect(lstatSync(s.t3Links[1]).isSymbolicLink()).toBe(true);
  expect(realpathSync(s.t3Links[1])).toBe(realpathSync(s.canonical));
  expect(text).toMatch(
    /antigravity +updated +reinstalled Antigravity plugin \(4\.4\.0\); 2 T3 Code links refreshed/,
  );
});

test("Given Antigravity is not installed, When workit upgrade --preview runs, Then @workit-dev/antigravity is not probed or planned", async () => {
  const s = setupAntigravity({ installedVersion: null, t3Providers: [] });
  const { code, text } = await s.upgrade(["--preview"]);
  expect(code, text).toBe(0);
  expect(s.calls.some((c) => c.args.some((a) => a.includes("antigravity")))).toBe(false);
  expect(text).not.toContain("antigravity");
});

test("Given --hosts=antigravity beside an older CLI (4.3.0), When 4.4.0 is on npm, Then Antigravity waits for the CLI", async () => {
  const s = setupAntigravity({
    cliVersion: "4.3.0",
    installedVersion: "4.3.0",
    registryCli: "4.4.0",
    registryAntigravity: "4.4.0",
  });
  const { code, text } = await s.upgrade(["--hosts=antigravity", "--yes"]);
  expect(code, text).toBe(0);
  expect(s.calls.some((c) => c.command === "npx")).toBe(false);
  expect(text).toContain("a plugin is never newer than the CLI");
});

test("Given WORKIT_ANTIGRAVITY_DIR points to a local built plugin, When workit upgrade --hosts=antigravity --yes runs, Then the real install-plugin.mjs updates canonical and links T3 providers", async () => {
  const s = setupAntigravity({
    cliVersion: "4.4.0",
    installedVersion: "4.3.0",
    t3Providers: ["hash-a", "hash-b"],
    linkProviders: [],
    registryCli: "4.4.0",
    registryAntigravity: "4.4.0",
  });
  const localPkg = path.join(s.home, "local-antigravity");
  writeAntigravityBundle(localPkg, "4.4.0");
  mkdirSync(path.join(localPkg, "bin"), { recursive: true });
  for (const file of ["install-plugin.mjs", "mcp-start.mjs"])
    cpSync(path.join(REAL_BIN, file), path.join(localPkg, "bin", file));

  const { run } = s.deps;
  const { code, text } = await s.upgrade(["--hosts=antigravity", "--yes"], {
    env: { ...s.deps.env, WORKIT_ANTIGRAVITY_DIR: localPkg },
    run: (command, args, options) => {
      if (command === "node" && args[0]?.endsWith("install-plugin.mjs")) {
        const res = spawnSync(process.execPath, args, {
          encoding: "utf8",
          timeout: 20_000,
        });
        return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
      }
      return run!(command, args, options);
    },
  });
  expect(code, text).toBe(0);
  expect(JSON.parse(readFileSync(path.join(s.canonical, "package.json"), "utf8")).version).toBe(
    "4.4.0",
  );
  for (const linkPath of s.t3Links) {
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(realpathSync(linkPath)).toBe(realpathSync(s.canonical));
  }
});

test("Given a late 404 when npx installs @workit-dev/antigravity, Then the failed row says it is still being published with no failing fix command", async () => {
  const s = setupAntigravity({
    cliVersion: "4.4.0",
    installedVersion: "4.3.0",
    registryCli: "4.4.0",
    registryAntigravity: "4.4.0",
  });
  const { run } = s.deps;
  const { code, text } = await s.upgrade(["--hosts=antigravity", "--yes"], {
    run: (command, args, options) =>
      command === "npx"
        ? {
            status: 1,
            stdout: "",
            stderr:
              "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@workit-dev/antigravity/-/antigravity-4.4.0.tgz",
          }
        : run!(command, args, options),
  });
  expect(code).toBe(1);
  expect(text).toContain(
    "4.4.0 is still being published (the package file returned 404); try again in some minutes",
  );
  expect(text).not.toContain("fix: workit upgrade --hosts=antigravity");
});

test("Given GEMINI_HOME points to a T3 Code provider dir during upgrade, When workit upgrade --hosts=antigravity --yes runs, Then it updates ~/.gemini and refreshes T3 links without self-symlinking", async () => {
  const s = setupAntigravity({
    cliVersion: "5.0.0",
    installedVersion: "4.4.0",
    t3Providers: ["hash-a", "hash-b"],
    linkProviders: ["hash-a", "hash-b"],
    registryCli: "5.0.0",
    registryAntigravity: "5.0.0",
  });
  const localPkg = path.join(s.home, "local-antigravity");
  writeAntigravityBundle(localPkg, "5.0.0");
  mkdirSync(path.join(localPkg, "bin"), { recursive: true });
  for (const file of ["install-plugin.mjs", "mcp-start.mjs"])
    cpSync(path.join(REAL_BIN, file), path.join(localPkg, "bin", file));

  const t3GeminiHome = path.join(s.home, ".t3/userdata/providers/antigravity/hash-a");
  const { run } = s.deps;
  const { code, text } = await s.upgrade(["--hosts=antigravity", "--yes"], {
    env: {
      ...s.deps.env,
      GEMINI_HOME: t3GeminiHome,
      T3_USERDATA_DIR: path.join(s.home, ".t3/userdata"),
      WORKIT_ANTIGRAVITY_DIR: localPkg,
    },
    run: (command, args, options) => {
      if (command === "node" && args[0]?.endsWith("install-plugin.mjs")) {
        const res = spawnSync(process.execPath, args, {
          encoding: "utf8",
          timeout: 20_000,
        });
        return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
      }
      return run!(command, args, options);
    },
  });

  expect(code, text).toBe(0);
  expect(lstatSync(s.canonical).isSymbolicLink()).toBe(false);
  expect(JSON.parse(readFileSync(path.join(s.canonical, "package.json"), "utf8")).version).toBe(
    "5.0.0",
  );
  for (const linkPath of s.t3Links) {
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(realpathSync(linkPath)).toBe(realpathSync(s.canonical));
  }
  expect(text).toMatch(/antigravity +updated +4\.4\.0 -> 5\.0\.0; 2 T3 Code links refreshed/);
});
