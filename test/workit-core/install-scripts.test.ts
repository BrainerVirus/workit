import { afterAll, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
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
import { fileURLToPath } from "node:url";
import { WORKIT_METHOD_SKILLS } from "@/packages/workit-core/src/core/skill-manifests";
import { envWithSupportedNode, stripsWorkitKey } from "@/test/shared/helpers/env";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// The installers end in a full offline doctor, which spawns every host CLI and
// npm/npx it finds on PATH (a hook run and a launcher probe each fall back to
// `npx --offline`). On a developer PATH that started the user's real npx, npm,
// workit, opencode and codex several times per doctor run, and gh/ssh to
// github.com from a GitHub checkout: most of a test's wall time on a loaded
// machine, and real network calls. These fakes shadow them and fail at once,
// as an empty npm cache and an unreachable registry would.
const FAKE_TOOLS: Record<string, string> = {
  npx: "npm error code ENOTCACHED",
  npm: "npm error code ECONNREFUSED",
  gh: "gh: no network in the install-scripts fixture",
  glab: "glab: no network in the install-scripts fixture",
  ssh: "ssh: no network in the install-scripts fixture",
  "systemd-run": "systemd-run: no user manager in the install-scripts fixture",
  workit: "workit: not installed in the install-scripts fixture",
  opencode: "opencode: not installed in the install-scripts fixture",
  codex: "codex: not installed in the install-scripts fixture",
  claude: "claude: not installed in the install-scripts fixture",
};
let fakeToolsDir: string | null = null;
const fakeTools = (): string => {
  if (fakeToolsDir) return fakeToolsDir;
  fakeToolsDir = mkdtempSync(path.join(os.tmpdir(), "wk-install-fake-tools-"));
  for (const [name, message] of Object.entries(FAKE_TOOLS))
    writeFileSync(
      path.join(fakeToolsDir, name),
      `#!/bin/sh\necho ${JSON.stringify(message)} >&2\nexit 1\n`,
      { mode: 0o755 },
    );
  return fakeToolsDir;
};
afterAll(() => {
  if (fakeToolsDir) rmSync(fakeToolsDir, { recursive: true, force: true });
});

// Variables that would point a fixture run at the user's real config, state,
// host homes or forge credentials.
const REAL_HOME_ENV =
  /^(WORKIT_|XDG_(CONFIG|DATA|STATE|CACHE)_HOME$|CODEX_HOME$|CLAUDE_CONFIG_DIR$|CLAUDE_ENV_FILE$|GH_|GITHUB_TOKEN$|GLAB_|GITLAB_TOKEN$)/;

/** The fixture env: a fixture HOME, the supported-node shim, Bun, the fakes, then the caller's PATH. */
const fixtureEnv = (home: string, extra: Record<string, string> = {}) => {
  const env = envWithSupportedNode({ HOME: home, ...extra });
  for (const key of Object.keys(env))
    if (REAL_HOME_ENV.test(key) && !(key in extra)) delete env[key];
  const [nodeShim, ...rest] = env.PATH.split(path.delimiter);
  env.PATH = [nodeShim, fakeTools(), path.dirname(process.execPath), ...rest].join(path.delimiter);
  return env;
};
const installEnv = (home: string, stub: string, extra: Record<string, string> = {}) =>
  fixtureEnv(home, { WORKIT_DEV: stub, ...extra });
function bashAvailable(): boolean {
  if (process.platform === "win32") return false;
  return spawnSync("bash", ["--version"], { encoding: "utf8" }).status === 0;
}

// flock is util-linux; macOS ships no flock, so sync fixtures that
// need a working sync only run where flock exists (the missing-flock test
// covers flock-absence platforms instead).
function flockAvailable(): boolean {
  return spawnSync("bash", ["-c", "command -v flock"], { encoding: "utf8" }).status === 0;
}

function copyCoreSources(stub: string) {
  mkdirSync(path.join(stub, "node_modules", "@workit-dev"), { recursive: true });
  symlinkSync(
    path.join(repoRoot, "node_modules", "zod"),
    path.join(stub, "node_modules", "zod"),
    "dir",
  );
  symlinkSync(
    path.join(stub, "packages/workit-core"),
    path.join(stub, "node_modules", "@workit-dev", "core"),
    "dir",
  );
  mkdirSync(path.join(stub, "packages/workit-cli/src/admin"), { recursive: true });
  mkdirSync(path.join(stub, "packages/workit-cli/scripts"), { recursive: true });
  cpSync(
    path.join(repoRoot, "packages/workit-core/package.json"),
    path.join(stub, "packages/workit-core/package.json"),
  );
  // doctor-check.ts runs the real doctor, whose import graph grows with every
  // row: copy the whole source trees rather than a hand-kept file list (three
  // CI breaks on 2026-11-04 came from a new import missing from that list).
  // Doctor also reads the Antigravity plugin's hooks.
  for (const part of ["workit-core/src", "workit-cli/src", "workit-antigravity/hooks.json"])
    cpSync(path.join(repoRoot, "packages", part), path.join(stub, "packages", part), {
      recursive: true,
    });
  cpSync(
    path.join(repoRoot, "packages/workit-cli/scripts/doctor-check.ts"),
    path.join(stub, "packages/workit-cli/scripts/doctor-check.ts"),
  );
}

function makeStub(pluginTs: string) {
  const stub = mkdtempSync(path.join(os.tmpdir(), "wk-install-stub-"));
  const home = mkdtempSync(path.join(os.tmpdir(), "wk-install-home-"));
  spawnSync("git", ["init", "-q"], { cwd: stub });
  mkdirSync(path.join(stub, "packages/workit-core/scripts/lib"), {
    recursive: true,
  });
  cpSync(
    path.join(repoRoot, "packages/workit-core/scripts/lib/config-dir.sh"),
    path.join(stub, "packages/workit-core/scripts/lib/config-dir.sh"),
  );
  mkdirSync(path.join(stub, "packages/workit-core/src/core"), {
    recursive: true,
  });
  mkdirSync(path.join(stub, "packages/workit-opencode/src"), {
    recursive: true,
  });
  cpSync(
    path.join(repoRoot, "packages/workit-core/scripts/install-opencode-plugin.sh"),
    path.join(stub, "packages/workit-core/scripts/install-opencode-plugin.sh"),
  );
  copyCoreSources(stub);
  writeFileSync(
    path.join(stub, "packages/workit-core/scripts/sync-runtime.sh"),
    "#!/usr/bin/env bash\nexit 0\n",
    { mode: 0o755 },
  );
  writeFileSync(path.join(stub, "packages/workit-opencode/src/plugin.ts"), pluginTs);
  // A real sync-runtime copies the opencode assets into the checkout; the stub
  // sync is a no-op, so mirror the synced layout (AR-11 requires them present).
  writeSyncedOpencodeAssets(stub);
  return { stub, home };
}

// Asset files a completed sync-runtime leaves under the opencode package, so
// the post-install doctor (AR-11/CA-40) can pass on a healthy stub install.
function writeSyncedOpencodeAssets(stub: string) {
  const base = path.join(stub, "packages/workit-opencode/assets");
  const files = WORKIT_METHOD_SKILLS.map((skill) => `skills/${skill}/SKILL.md`);
  for (const rel of files) {
    mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
    writeFileSync(path.join(base, rel), "# stub\n");
  }
}

function runInstall(s: ReturnType<typeof makeStub>) {
  return spawnSync("bash", ["packages/workit-core/scripts/install-opencode-plugin.sh"], {
    cwd: s.stub,
    env: installEnv(s.home, s.stub),
    encoding: "utf8",
  });
}

function makeNestedStub() {
  const stub = mkdtempSync(path.join(os.tmpdir(), "wk-install-nested-stub-"));
  const home = mkdtempSync(path.join(os.tmpdir(), "wk-install-nested-home-"));
  spawnSync("git", ["init", "-q"], { cwd: stub });
  mkdirSync(path.join(stub, "packages/workit-core/scripts/lib"), {
    recursive: true,
  });
  cpSync(
    path.join(repoRoot, "packages/workit-core/scripts/lib/config-dir.sh"),
    path.join(stub, "packages/workit-core/scripts/lib/config-dir.sh"),
  );
  mkdirSync(path.join(stub, "packages/workit-core/src/core"), {
    recursive: true,
  });
  mkdirSync(path.join(stub, "packages/workit-opencode/src"), {
    recursive: true,
  });
  cpSync(
    path.join(repoRoot, "packages/workit-core/scripts/install-opencode-plugin.sh"),
    path.join(stub, "packages/workit-core/scripts/install-opencode-plugin.sh"),
  );
  copyCoreSources(stub);
  writeFileSync(
    path.join(stub, "packages/workit-core/scripts/sync-runtime.sh"),
    '#!/usr/bin/env bash\nprintf "%s" "$WORKIT_DEV" > "$HOME/sync-dev"\n',
    { mode: 0o755 },
  );
  writeFileSync(path.join(stub, "packages/workit-opencode/src/plugin.ts"), "export default {};\n");
  writeSyncedOpencodeAssets(stub);
  mkdirSync(path.join(home, ".config/opencode"), { recursive: true });
  writeFileSync(
    path.join(home, ".config/opencode/opencode.json"),
    JSON.stringify({
      plugins: [
        "@dietrichgebert/ponytail",
        "@workit-dev/opencode",
        `file://${stub}/packages/workit-opencode`,
      ],
    }),
  );
  return { stub, home };
}

test(
  "install-opencode-plugin.sh writes a file:// pin and fails loudly on an empty pinned entry",
  () => {
    if (!bashAvailable()) return;
    const good = makeStub("export default {};\n");
    const empty = makeStub("");
    try {
      const ok = runInstall(good);
      expect(ok.status, ok.stderr).toBe(0);
      const config = JSON.parse(
        readFileSync(path.join(good.home, ".config/opencode/opencode.json"), "utf8"),
      );
      expect(config.plugins).toEqual([
        `file://${good.stub}/packages/workit-opencode/src/plugin.ts`,
      ]);

      const bad = runInstall(empty);
      expect(bad.status).not.toBe(0);
      expect(bad.stderr + bad.stdout).toContain("FATAL: pinned plugin entry missing or empty");
    } finally {
      rmSync(good.stub, { recursive: true, force: true });
      rmSync(good.home, { recursive: true, force: true });
      rmSync(empty.stub, { recursive: true, force: true });
      rmSync(empty.home, { recursive: true, force: true });
    }
  },
  { timeout: 60_000 },
);

test(
  "install-opencode-plugin.sh uses the monorepo root and prioritizes one dev pin",
  () => {
    if (!bashAvailable()) return;
    const fixture = makeNestedStub();
    try {
      const installed = spawnSync(
        "bash",
        ["packages/workit-core/scripts/install-opencode-plugin.sh"],
        {
          cwd: fixture.stub,
          env: installEnv(fixture.home, fixture.stub),
          encoding: "utf8",
        },
      );
      expect(installed.status, installed.stderr).toBe(0);
      expect(readFileSync(path.join(fixture.home, "sync-dev"), "utf8")).toBe(
        realpathSync(fixture.stub),
      );
      const config = JSON.parse(
        readFileSync(path.join(fixture.home, ".config/opencode/opencode.json"), "utf8"),
      );
      expect(config.plugins).toEqual([
        `file://${fixture.stub}/packages/workit-opencode/src/plugin.ts`,
        "@dietrichgebert/ponytail",
      ]);
    } finally {
      rmSync(fixture.stub, { recursive: true, force: true });
      rmSync(fixture.home, { recursive: true, force: true });
    }
  },
  { timeout: 60_000 },
);

test(
  "install-opencode-plugin.sh defaults to the checkout containing the script",
  () => {
    if (!bashAvailable()) return;
    const fixture = makeStub("export default {};\n");
    const share = path.join(fixture.home, ".local/share/workit");
    try {
      mkdirSync(path.join(share, ".git"), { recursive: true });
      mkdirSync(path.join(share, "packages/workit-opencode/src"), {
        recursive: true,
      });
      writeFileSync(
        path.join(share, "packages/workit-opencode/src/plugin.ts"),
        "export default {};\n",
      );
      const { WORKIT_DEV: _ignored, ...env } = fixtureEnv(fixture.home);
      const installed = spawnSync(
        "bash",
        ["packages/workit-core/scripts/install-opencode-plugin.sh"],
        {
          cwd: fixture.stub,
          env,
          encoding: "utf8",
        },
      );

      expect(installed.status, installed.stderr).toBe(0);
      const config = JSON.parse(
        readFileSync(path.join(fixture.home, ".config/opencode/opencode.json"), "utf8"),
      );
      expect(config.plugins).toEqual([
        `file://${realpathSync(fixture.stub)}/packages/workit-opencode/src/plugin.ts`,
      ]);
    } finally {
      rmSync(fixture.stub, { recursive: true, force: true });
      rmSync(fixture.home, { recursive: true, force: true });
    }
  },
  { timeout: 60_000 },
);

test(
  "installers clone from the public HTTPS URL, never SSH (RR-05)",
  () => {
    for (const name of ["install-opencode-plugin.sh", "sync-runtime.sh"]) {
      const src = readFileSync(path.join(repoRoot, "packages/workit-core/scripts", name), "utf8");
      expect(src, name).not.toMatch(/git@github\.com:/);
      expect(src, name).toMatch(/https:\/\/github\.com\//);
    }
  },
  { timeout: 60_000 },
);

function syncEnv(
  home: string,
  runtimeDir: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (stripsWorkitKey(k) || k === "XDG_RUNTIME_DIR" || k === "XDG_CONFIG_HOME") continue;
    env[k] = v;
  }
  env.HOME = home;
  env.XDG_RUNTIME_DIR = runtimeDir;
  return { ...env, ...extra };
}

function runSyncScript(env: Record<string, string>) {
  const res = spawnSync(
    "bash",
    [path.join(repoRoot, "packages/workit-core/scripts/sync-runtime.sh")],
    { env, encoding: "utf8" },
  );
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function makeDependencyFreeCheckout() {
  const checkout = mkdtempSync(path.join(os.tmpdir(), "wk-sync-checkout-"));
  for (const file of ["package.json", "bun.lock"]) {
    cpSync(path.join(repoRoot, file), path.join(checkout, file));
  }
  for (const pkg of ["workit-core", "workit-opencode", "workit-mcp"]) {
    cpSync(path.join(repoRoot, "packages", pkg), path.join(checkout, "packages", pkg), {
      recursive: true,
      filter: (src) =>
        !src.split(path.sep).some((part) => part === "node_modules" || part === "dist"),
    });
  }
  try {
    symlinkSync(path.join(repoRoot, "node_modules"), path.join(checkout, "node_modules"), "dir");
  } catch {
    mkdirSync(path.join(checkout, "node_modules"), { recursive: true });
    cpSync(path.join(repoRoot, "node_modules"), path.join(checkout, "node_modules"), {
      recursive: true,
    });
  }
  return checkout;
}

function writeOfflineBunWrapper(binDir: string, name = "selected-runtime") {
  const wrapper = path.join(binDir, name);
  writeFileSync(
    wrapper,
    `#!/usr/bin/env bash
set -eu
touch "$BUN_LOG" 2>/dev/null || true
if [ "\${1:-}" = "--version" ]; then exec "$REAL_BUN" --version; fi
if [ "\${1:-}" = "install" ]; then
  [ "\${2:-}" = "--frozen-lockfile" ] || exit 41
  printf 'install\n' >> "$BUN_LOG"
  [ "\${FAIL_INSTALL:-0}" = "0" ] || exit 42
  mkdir -p "$PWD/node_modules/@workit-dev" "$PWD/node_modules/@modelcontextprotocol"
  ln -s "$PWD/packages/workit-core" "$PWD/node_modules/@workit-dev/core"
  ln -s "$REAL_NODE_MODULES/@modelcontextprotocol/sdk" "$PWD/node_modules/@modelcontextprotocol/sdk"
  ln -s "$REAL_NODE_MODULES/zod" "$PWD/node_modules/zod"
  exit 0
fi
case "\${1:-}" in
  */packages/workit-mcp/scripts/build.ts)
    grep -qx install "$BUN_LOG" 2>/dev/null || printf 'install\n' >> "$BUN_LOG"
    printf 'build\n' >> "$BUN_LOG"
    [ "\${FAIL_BUILD:-0}" = "0" ] || exit 44
    SRC_ROOT="$(dirname "$REAL_NODE_MODULES")"
    mkdir -p "$PWD/packages/workit-mcp/dist"
    cp "$SRC_ROOT/packages/workit-mcp/dist/"*.js "$PWD/packages/workit-mcp/dist/" 2>/dev/null || true
    exit 0
    ;;
esac
exec "$REAL_BUN" "$@"
`,
    { mode: 0o755 },
  );
  return wrapper;
}

test(
  "sync-runtime fails when the flock utility is missing (RR-05)",
  () => {
    if (!bashAvailable()) return;
    const home = mkdtempSync(path.join(os.tmpdir(), "wk-sync-home-"));
    const runtimeDir = mkdtempSync(path.join(os.tmpdir(), "wk-sync-xdg-"));
    const binDir = mkdtempSync(path.join(os.tmpdir(), "wk-sync-bin-"));
    try {
      const bashPath = spawnSync("bash", ["-c", "command -v bash"], {
        encoding: "utf8",
      }).stdout.trim();
      const dirnamePath = spawnSync("bash", ["-c", "command -v dirname"], {
        encoding: "utf8",
      }).stdout.trim();
      symlinkSync(bashPath, path.join(binDir, "bash"));
      symlinkSync(dirnamePath, path.join(binDir, "dirname"));
      const r = runSyncScript(syncEnv(home, runtimeDir, { PATH: binDir }));
      expect(r.status, r.stderr).not.toBe(0);
      expect(r.stderr).toContain("flock");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(runtimeDir, { recursive: true, force: true });
      rmSync(binDir, { recursive: true, force: true });
    }
  },
  { timeout: 60_000 },
);

test(
  "sync-runtime exits nonzero when the sync lock is already held (RR-05)",
  async () => {
    if (!bashAvailable() || !flockAvailable()) return;
    const home = mkdtempSync(path.join(os.tmpdir(), "wk-sync-home-"));
    const runtimeDir = mkdtempSync(path.join(os.tmpdir(), "wk-sync-xdg-"));
    // The resolver's runtime dir for XDG_RUNTIME_DIR=<runtimeDir> (lib/config-dir.sh workit_runtime_dir).
    mkdirSync(path.join(runtimeDir, "workit"));
    const lock = path.join(runtimeDir, "workit", "sync.lock");
    const marker = path.join(runtimeDir, "lock-held");
    const holder = spawn(
      "bash",
      ["-c", `exec 9>"$1"; flock -n 9 || exit 1; : >"$2"; sleep 30`, "holder", lock, marker],
      { stdio: "ignore" },
    );
    try {
      for (let i = 0; i < 200 && !existsSync(marker); i++) await Bun.sleep(25);
      expect(existsSync(marker), "test holder failed to acquire the sync lock").toBe(true);
      const r = runSyncScript(syncEnv(home, runtimeDir));
      expect(r.status, r.stderr).not.toBe(0);
      expect(r.stderr).toContain("lock");
    } finally {
      holder.kill();
      rmSync(home, { recursive: true, force: true });
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  },
  { timeout: 60_000 },
);

test(
  "sync-runtime fails loudly when updating an existing share clone cannot fetch (RR-05)",
  () => {
    if (!bashAvailable() || !flockAvailable()) return;
    const home = mkdtempSync(path.join(os.tmpdir(), "wk-sync-home-"));
    const runtimeDir = mkdtempSync(path.join(os.tmpdir(), "wk-sync-xdg-"));
    const share = path.join(home, ".local/share/workit");
    try {
      mkdirSync(path.join(share, ".git"), { recursive: true });
      spawnSync("git", ["init", "-q"], { cwd: share });
      spawnSync("git", ["remote", "add", "origin", "https://127.0.0.1:1/workit.git"], {
        cwd: share,
      });
      const r = runSyncScript(syncEnv(home, runtimeDir));
      expect(r.status, r.stderr).not.toBe(0);
      expect(r.stderr).toContain("FATAL");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  },
  { timeout: 60_000 },
);

test(
  "sync-runtime installs frozen dependencies before building the shared MCP server",
  () => {
    if (!bashAvailable() || !flockAvailable()) return;
    const home = mkdtempSync(path.join(os.tmpdir(), "wk-sync-home-"));
    const runtimeDir = mkdtempSync(path.join(os.tmpdir(), "wk-sync-xdg-"));
    const binDir = mkdtempSync(path.join(os.tmpdir(), "wk-sync-bin-"));
    const dev = makeDependencyFreeCheckout();
    const log = path.join(binDir, "bun.log");
    try {
      const bun = writeOfflineBunWrapper(binDir);
      const env = syncEnv(home, runtimeDir, {
        WORKIT_DEV: dev,
        BUN: bun,
        BUN_LOG: log,
        REAL_BUN: process.execPath,
        REAL_NODE_MODULES: path.join(repoRoot, "node_modules"),
        PATH: `${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin`,
      });
      const r = runSyncScript(env);
      expect(r.status, r.stderr).toBe(0);
      expect(readFileSync(log, "utf8")).toBe("install\nbuild\n");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(runtimeDir, { recursive: true, force: true });
      rmSync(binDir, { recursive: true, force: true });
      rmSync(dev, { recursive: true, force: true });
    }
  },
  { timeout: 60_000 },
);

test(
  "sync-runtime fails loudly when Bun cannot be found",
  () => {
    if (!bashAvailable() || !flockAvailable()) return;
    const home = mkdtempSync(path.join(os.tmpdir(), "wk-sync-home-"));
    const runtimeDir = mkdtempSync(path.join(os.tmpdir(), "wk-sync-xdg-"));
    const binDir = mkdtempSync(path.join(os.tmpdir(), "wk-sync-bin-"));
    const dev = mkdtempSync(path.join(os.tmpdir(), "wk-sync-dev-"));
    try {
      for (const tool of ["bash", "chmod", "dirname", "flock", "mkdir", "rm", "rsync"]) {
        symlinkSync(
          spawnSync("bash", ["-c", `command -v ${tool}`], {
            encoding: "utf8",
          }).stdout.trim(),
          path.join(binDir, tool),
        );
      }
      mkdirSync(path.join(dev, "packages/workit-opencode/src"), {
        recursive: true,
      });
      writeFileSync(
        path.join(dev, "packages/workit-opencode/src/plugin.ts"),
        "export default {};\n",
      );

      const r = runSyncScript(syncEnv(home, runtimeDir, { WORKIT_DEV: dev, PATH: binDir }));
      expect(r.status, r.stderr).not.toBe(0);
      expect(r.stderr).toContain("Bun");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(runtimeDir, { recursive: true, force: true });
      rmSync(binDir, { recursive: true, force: true });
      rmSync(dev, { recursive: true, force: true });
    }
  },
  { timeout: 60_000 },
);

test(
  "sync-runtime does not fall back when configured BUN is invalid",
  () => {
    if (!bashAvailable() || !flockAvailable()) return;
    const home = mkdtempSync(path.join(os.tmpdir(), "wk-sync-home-"));
    const runtimeDir = mkdtempSync(path.join(os.tmpdir(), "wk-sync-xdg-"));
    const binDir = mkdtempSync(path.join(os.tmpdir(), "wk-sync-bin-"));
    const dev = makeDependencyFreeCheckout();
    const fallback = path.join(binDir, "fallback-used");
    try {
      writeFileSync(
        path.join(binDir, "bun"),
        `#!/usr/bin/env bash\ntouch "${fallback}"\nexit 0\n`,
        {
          mode: 0o755,
        },
      );
      const configured = path.join(binDir, "missing-bun");
      const r = runSyncScript(
        syncEnv(home, runtimeDir, {
          WORKIT_DEV: dev,
          BUN: configured,
          PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
        }),
      );
      expect(r.status, r.stderr).not.toBe(0);
      expect(r.stderr).toContain(`BUN is set but unusable: ${configured}`);
      expect(existsSync(fallback)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(runtimeDir, { recursive: true, force: true });
      rmSync(binDir, { recursive: true, force: true });
      rmSync(dev, { recursive: true, force: true });
    }
  },
  { timeout: 60_000 },
);

test(
  "sync-runtime treats empty BUN as unset and does not skip a broken home Bun",
  () => {
    if (!bashAvailable() || !flockAvailable()) return;
    const runtimeDir = mkdtempSync(path.join(os.tmpdir(), "wk-sync-xdg-"));
    const binDir = mkdtempSync(path.join(os.tmpdir(), "wk-sync-bin-"));
    const dev = makeDependencyFreeCheckout();
    const pathBunUsed = path.join(binDir, "path-bun-used");
    const makeHome = (brokenHomeBun: boolean) => {
      const home = mkdtempSync(path.join(os.tmpdir(), "wk-sync-home-"));
      if (brokenHomeBun) {
        mkdirSync(path.join(home, ".bun/bin"), { recursive: true });
        writeFileSync(path.join(home, ".bun/bin/bun"), "#!/usr/bin/env bash\nexit 9\n", {
          mode: 0o755,
        });
      }
      return home;
    };
    const pathBun = path.join(binDir, "bun");
    writeFileSync(pathBun, `#!/usr/bin/env bash\ntouch "${pathBunUsed}"\nexit 0\n`, {
      mode: 0o755,
    });
    const emptyHome = makeHome(false);
    const brokenHome = makeHome(true);
    try {
      const empty = runSyncScript(
        syncEnv(emptyHome, runtimeDir, {
          WORKIT_DEV: dev,
          BUN: "",
          PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
        }),
      );
      expect(existsSync(pathBunUsed), empty.stderr).toBe(true);

      rmSync(pathBunUsed, { force: true });
      const broken = runSyncScript(
        syncEnv(brokenHome, runtimeDir, {
          WORKIT_DEV: dev,
          PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
        }),
      );
      expect(broken.status).not.toBe(0);
      expect(existsSync(pathBunUsed)).toBe(false);
    } finally {
      rmSync(emptyHome, { recursive: true, force: true });
      rmSync(brokenHome, { recursive: true, force: true });
      rmSync(runtimeDir, { recursive: true, force: true });
      rmSync(binDir, { recursive: true, force: true });
      rmSync(dev, { recursive: true, force: true });
    }
  },
  { timeout: 60_000 },
);
