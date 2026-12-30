// workit doctor `native_runtime` (#1253, #1254): binary discovery, --version
// probe, `store doctor` wiring, central `storeDir` sandbox writability, and
// native-to-JS fallback telemetry.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runDoctor, type DoctorCheck } from "@/packages/workit-cli/src/admin/doctor";
import { readHookRuns } from "@/packages/workit-core/src/hooks/hook-runs";
import {
  NATIVE_BIN_ENV,
  NATIVE_ENV,
  NATIVE_HOOK_ENV,
  recordNativeFallback,
} from "@/packages/workit-core/src/core/native-bin";
import { NATIVE_STORE_ENV, STORE_DIR_ENV } from "@/packages/workit-core/src/core/native-store";
import {
  NATIVE_WASM_ENV,
  NATIVE_WASM_PATH_ENV,
} from "@/packages/workit-core/src/core/wk-wasm-optin";

const scratch = mkdtempSync(path.join(tmpdir(), "workit-doctor-native-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const emptyBin = path.join(scratch, "empty-bin");
mkdirSync(emptyBin, { recursive: true });

let caseNum = 0;
const nativeRow = (extraEnv: Record<string, string> = {}, stateDir?: string): DoctorCheck => {
  const dir = path.join(scratch, `case-${++caseNum}`);
  const home = path.join(dir, "home");
  const configDir = path.join(dir, "config");
  const state = stateDir ?? path.join(dir, "state");
  mkdirSync(home, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  return runDoctor({
    host: "cli",
    home,
    cwd: dir,
    configDir,
    stateDir: state,
    dev: path.join(dir, "no-dev"),
    env: { HOME: home, PATH: emptyBin, ...extraEnv },
    scopeProbe: () => ({
      effective: false,
      supported: false,
      reason: "test",
      delegate: null,
    }),
  }).checks.find((check) => check.id === "native_runtime")!;
};

test("Given no native binary under default-on, When doctor runs, Then native_runtime is informational with JS fallback and never fails", () => {
  const row = nativeRow({
    [NATIVE_BIN_ENV]: path.join(scratch, "absent-native"),
    [NATIVE_WASM_PATH_ENV]: path.join(scratch, "absent.wasm"),
  });
  expect(row.status).toBe("info");
  expect(row.detail).toContain("workit-native not installed");
  expect(row.detail).toContain("default-on; JS fallback active");
});

test("Given WORKIT_NATIVE=0 opt-out, When doctor runs, Then native_runtime reports opted out as informational", () => {
  const row = nativeRow({
    [NATIVE_ENV]: "0",
    [NATIVE_BIN_ENV]: path.join(scratch, "absent-native"),
  });
  expect(row.status).toBe("info");
  expect(row.detail).toContain("native runtime opted out");
  expect(row.detail).toContain("WORKIT_NATIVE=0");
});

test("Given WORKIT_NATIVE_STORE=1 explicitly forced without a binary, When doctor runs, Then native_runtime warns with actionable opt-out fix", () => {
  const row = nativeRow({
    [NATIVE_STORE_ENV]: "1",
    [NATIVE_BIN_ENV]: path.join(scratch, "absent-native"),
  });
  expect(row.status).toBe("warn");
  expect(row.detail).toContain("WORKIT_NATIVE_STORE=1");
  expect(row.fix).toContain("WORKIT_NATIVE_BIN");
  expect(row.fix).toContain("WORKIT_NATIVE_STORE=0");
});

test("Given native fallback records exist, When doctor runs, Then native_runtime warns with host, count, and last cause while hook_runs ignores native_fallback", () => {
  const state = path.join(scratch, "fallback-state");
  recordNativeFallback("codex_cli", "killed by signal SIGSEGV", { WORKIT_STATE_DIR: state });
  recordNativeFallback("codex_cli", "killed by signal SIGSEGV", { WORKIT_STATE_DIR: state });

  const home = path.join(scratch, "fallback-home");
  mkdirSync(home, { recursive: true });
  const report = runDoctor({
    host: "cli",
    home,
    cwd: home,
    configDir: path.join(scratch, "fallback-config"),
    stateDir: state,
    dev: path.join(scratch, "no-dev"),
    env: {
      HOME: home,
      PATH: emptyBin,
      [NATIVE_BIN_ENV]: path.join(scratch, "absent-native"),
    },
    scopeProbe: () => ({
      effective: false,
      supported: false,
      reason: "test",
      delegate: null,
    }),
  });
  const nativeCheck = report.checks.find((c) => c.id === "native_runtime")!;
  expect(nativeCheck.status).toBe("warn");
  expect(nativeCheck.detail).toContain("codex_cli: 2 fallbacks (killed by signal SIGSEGV)");

  // hook_runs must not misreport native_fallback as a JS hook outage.
  const hookRuns = report.checks.find((c) => c.id === "hook_runs")!;
  expect(hookRuns.status).toBe("info");
});

test.skipIf(process.platform === "win32")(
  "Given a healthy stub workit-native binary, When doctor runs, Then native_runtime reports version, source, and store doctor state",
  () => {
    const stubDir = path.join(scratch, "stub-ok");
    mkdirSync(stubDir, { recursive: true });
    const bin = path.join(stubDir, "workit-native");
    writeFileSync(
      bin,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "workit-native 0.0.0"
  exit 0
fi
if [ "$1" = "store" ] && [ "$2" = "doctor" ]; then
  echo '{"state":"missing","path":"/tmp/workit.db","problems":[],"notes":[]}'
  exit 3
fi
exit 2
`,
    );
    chmodSync(bin, 0o755);

    const row = nativeRow({
      [NATIVE_BIN_ENV]: bin,
      [STORE_DIR_ENV]: path.join(stubDir, "store"),
    });
    expect(row.status).toBe("pass");
    expect(row.detail).toContain("workit-native 0.0.0 (env)");
    expect(row.detail).toContain("store missing");
  },
);

test.skipIf(process.platform === "win32")(
  "Given a read-only store reported by workit-native store doctor, When doctor runs under default-on, Then native_runtime fails naming the sandbox storeDir grant; when opted out via WORKIT_NATIVE_STORE=0, Then it warns",
  () => {
    const stubDir = path.join(scratch, "stub-ro");
    mkdirSync(stubDir, { recursive: true });
    const bin = path.join(stubDir, "workit-native");
    const storePath = path.join(stubDir, "locked-store");
    writeFileSync(
      bin,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "workit-native 0.0.0"
  exit 0
fi
if [ "$1" = "store" ] && [ "$2" = "doctor" ]; then
  echo '{"state":"read-only","path":"${storePath}/workit.db","problems":[{"name":"read-only","message":"permission denied"}],"notes":[]}'
  exit 1
fi
exit 2
`,
    );
    chmodSync(bin, 0o755);

    const row = nativeRow({
      [NATIVE_BIN_ENV]: bin,
      [STORE_DIR_ENV]: storePath,
    });
    expect(row.status).toBe("fail");
    expect(row.detail).toContain("store read-only");
    expect(row.detail).toContain("grant sandbox write access");
    expect(row.fix).toContain(storePath);

    const optedOut = nativeRow({
      [NATIVE_BIN_ENV]: bin,
      [NATIVE_STORE_ENV]: "0",
      [STORE_DIR_ENV]: storePath,
    });
    expect(optedOut.status).toBe("warn");
  },
);

test("Given WORKIT_STORE_DIR points to a regular file or under one, When doctor runs, Then native_runtime does not report it writable", () => {
  const filePath = path.join(scratch, "not-a-dir");
  writeFileSync(filePath, "blocker\n");

  const direct = nativeRow({
    [NATIVE_BIN_ENV]: path.join(scratch, "absent-native"),
    [STORE_DIR_ENV]: filePath,
  });
  expect(direct.status).toBe("info");
  expect(direct.detail).toContain("is not writable");

  const nested = nativeRow({
    [NATIVE_BIN_ENV]: path.join(scratch, "absent-native"),
    [STORE_DIR_ENV]: path.join(filePath, "child-store"),
  });
  expect(nested.status).toBe("info");
  expect(nested.detail).toContain("is not writable");
});

test("Given an installed hook launcher that records native_fallback before succeeding in JS, When doctor runs, Then readHookRuns ignores native_fallback and hook_node passes", () => {
  const dir = path.join(scratch, "hook-fallback-pass");
  const home = path.join(dir, "home");
  const state = path.join(dir, "state");
  const pluginDir = path.join(dir, "claude-plugin");
  mkdirSync(path.join(home, ".claude", "plugins"), { recursive: true });
  mkdirSync(path.join(pluginDir, ".claude-plugin"), { recursive: true });
  mkdirSync(path.join(pluginDir, "bin"), { recursive: true });

  writeFileSync(
    path.join(pluginDir, ".claude-plugin", "plugin.json"),
    JSON.stringify({
      name: "workit",
      version: "4.4.1",
      repository: "https://github.com/BrainerVirus/workit",
    }),
  );

  // Register a Claude Code plugin whose launcher writes a native_fallback record
  // (as WORKIT_NATIVE_HOOK=1 does when workit-native is absent) then answers `{}`.
  writeFileSync(
    path.join(home, ".claude", "plugins", "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: {
        "workit@workit": [
          {
            scope: "user",
            installPath: pluginDir,
            version: "4.4.1",
          },
        ],
      },
    }),
  );
  writeFileSync(
    path.join(pluginDir, "bin", "workit-hook.mjs"),
    `import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const dir = path.join(process.env.WORKIT_STATE_DIR, "hook-runs");
mkdirSync(dir, { recursive: true });
writeFileSync(
  path.join(dir, "claude_code__native_fallback__failed.json"),
  JSON.stringify({
    host: "claude_code",
    event: "native_fallback",
    at: new Date().toISOString(),
    count: 1,
    failure: "workit-native binary not found",
  }),
);
process.stdout.write("{}\\n");
`,
  );

  // Verify readHookRuns itself excludes native_fallback directly.
  recordNativeFallback("codex_cli", "workit-native binary not found", { WORKIT_STATE_DIR: state });
  expect(readHookRuns(state)).toEqual([]);

  const report = runDoctor({
    host: "cli",
    home,
    cwd: dir,
    configDir: path.join(dir, "config"),
    stateDir: state,
    dev: path.join(dir, "no-dev"),
    env: {
      HOME: home,
      PATH: process.env.PATH ?? "",
      [NATIVE_HOOK_ENV]: "1",
      [NATIVE_BIN_ENV]: path.join(dir, "absent-native"),
    },
    scopeProbe: () => ({
      effective: false,
      supported: false,
      reason: "test",
      delegate: null,
    }),
  });
  const hookNode = report.checks.find((c) => c.id === "hook_node")!;
  expect(hookNode.status).not.toBe("fail");
  expect(hookNode.detail).toContain("installed hooks ran: claude_code");
});

test("Given WORKIT_NATIVE_WASM=1 explicitly forced without a wasm artifact, When doctor runs, Then native_runtime warns naming WORKIT_WASM_PATH and opt-out fix", () => {
  const row = nativeRow({
    [NATIVE_BIN_ENV]: path.join(scratch, "absent-native"),
    [NATIVE_WASM_ENV]: "1",
    [NATIVE_WASM_PATH_ENV]: path.join(scratch, "absent.wasm"),
  });
  expect(row.status).toBe("warn");
  expect(row.detail).toContain("wk_wasm.wasm not found");
  expect(row.detail).toContain("WORKIT_NATIVE_WASM=1");
  expect(row.fix).toContain(NATIVE_WASM_PATH_ENV);
  expect(row.fix).toContain("WORKIT_NATIVE_WASM=0");
});

test("Given default-on with a wasm artifact present and no native binary, When doctor runs, Then native_runtime passes with wasm source and active summary", () => {
  const wasmFile = path.join(scratch, "fake-wk.wasm");
  writeFileSync(wasmFile, Buffer.alloc(4096));
  const row = nativeRow({
    [NATIVE_BIN_ENV]: path.join(scratch, "absent-native"),
    [NATIVE_WASM_PATH_ENV]: wasmFile,
  });
  expect(row.status).toBe("pass");
  expect(row.detail).toContain("wasm env (4 KB)");
  expect(row.detail).toContain("active: wasm (0 fallbacks)");
});

test.skipIf(process.platform === "win32")(
  "Given healthy workit-native and wk_wasm.wasm under default-on and partial opt-out, When doctor runs, Then native_runtime reports active components and opted-out overrides accurately",
  () => {
    const stubDir = path.join(scratch, "stub-soak");
    mkdirSync(stubDir, { recursive: true });
    const bin = path.join(stubDir, "workit-native");
    const wasmFile = path.join(stubDir, "wk_wasm.wasm");
    writeFileSync(wasmFile, Buffer.alloc(8192));
    writeFileSync(
      bin,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "workit-native 0.0.0"
  exit 0
fi
if [ "$1" = "store" ] && [ "$2" = "doctor" ]; then
  echo '{"state":"healthy","path":"/tmp/workit.db","problems":[],"notes":[]}'
  exit 0
fi
exit 2
`,
    );
    chmodSync(bin, 0o755);

    const row = nativeRow({
      [NATIVE_BIN_ENV]: bin,
      [NATIVE_WASM_PATH_ENV]: wasmFile,
      [STORE_DIR_ENV]: path.join(stubDir, "store"),
    });
    expect(row.status).toBe("pass");
    expect(row.detail).toContain("workit-native 0.0.0 (env)");
    expect(row.detail).toContain("wasm env (8 KB)");
    expect(row.detail).toContain("active: hook+store+wasm (0 fallbacks)");

    const wasmOptOut = nativeRow({
      [NATIVE_BIN_ENV]: bin,
      [NATIVE_WASM_ENV]: "0",
      [NATIVE_WASM_PATH_ENV]: wasmFile,
      [STORE_DIR_ENV]: path.join(stubDir, "store"),
    });
    expect(wasmOptOut.status).toBe("pass");
    expect(wasmOptOut.detail).toContain("active: hook+store (0 fallbacks)");
    expect(wasmOptOut.detail).toContain("opted out: wasm");
  },
);

test.skipIf(process.platform === "win32")(
  "Given OpenCode V2 timestamped npm cache containing assets/wk_wasm.wasm, When doctor runs without WORKIT_WASM_PATH, Then native_runtime reports wasm bundled and active instead of JS fallback",
  () => {
    const dir = path.join(scratch, "opencode-v2-wasm");
    const home = path.join(dir, "home");
    const configDir = path.join(dir, "config");
    const stateDir = path.join(dir, "state");
    const bin = path.join(dir, "workit-native");
    mkdirSync(home, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      bin,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "workit-native 5.0.1"
  exit 0
fi
if [ "$1" = "store" ] && [ "$2" = "doctor" ]; then
  echo '{"state":"healthy","path":"/tmp/workit.db","problems":[],"notes":[]}'
  exit 0
fi
exit 2
`,
    );
    chmodSync(bin, 0o755);

    // Older timestamped cache entry (4 KB) and newer timestamped OpenCode V2 entry (12 KB).
    const olderPkg = path.join(
      home,
      ".cache",
      "opencode",
      "npm",
      "@workit-dev",
      "opencode@latest",
      "1767000000000",
      "node_modules",
      "@workit-dev",
      "opencode",
    );
    const newerPkg = path.join(
      home,
      ".cache",
      "opencode",
      "npm",
      "@workit-dev",
      "opencode@latest",
      "1767062400000",
      "node_modules",
      "@workit-dev",
      "opencode",
    );
    mkdirSync(path.join(olderPkg, "assets"), { recursive: true });
    mkdirSync(path.join(newerPkg, "assets"), { recursive: true });
    writeFileSync(
      path.join(olderPkg, "package.json"),
      JSON.stringify({ name: "@workit-dev/opencode", version: "5.0.0" }),
    );
    writeFileSync(path.join(olderPkg, "assets", "wk_wasm.wasm"), Buffer.alloc(4096));
    writeFileSync(
      path.join(newerPkg, "package.json"),
      JSON.stringify({ name: "@workit-dev/opencode", version: "5.0.0" }),
    );
    writeFileSync(path.join(newerPkg, "assets", "wk_wasm.wasm"), Buffer.alloc(12_288));

    const row = runDoctor({
      host: "cli",
      home,
      cwd: dir,
      configDir,
      stateDir,
      dev: path.join(dir, "no-dev"),
      env: {
        HOME: home,
        PATH: emptyBin,
        [NATIVE_BIN_ENV]: bin,
        [STORE_DIR_ENV]: path.join(dir, "store"),
      },
      scopeProbe: () => ({
        effective: false,
        supported: false,
        reason: "test",
        delegate: null,
      }),
    }).checks.find((c) => c.id === "native_runtime")!;

    expect(row.status).toBe("pass");
    expect(row.detail).toContain("workit-native 5.0.1 (env)");
    expect(row.detail).toContain("wasm bundled (12 KB)");
    expect(row.detail).toContain("active: hook+store+wasm (0 fallbacks)");
    expect(row.detail).not.toContain("wasm: JS fallback");

    // Version-pinned OpenCode V2 cache (`opencode@5.0.0/<timestamp>`) is also discovered.
    const pinnedHome = path.join(dir, "home-pinned");
    const pinnedPkg = path.join(
      pinnedHome,
      ".cache",
      "opencode",
      "npm",
      "@workit-dev",
      "opencode@5.0.0",
      "1767062500000",
      "node_modules",
      "@workit-dev",
      "opencode",
    );
    mkdirSync(path.join(pinnedPkg, "assets"), { recursive: true });
    writeFileSync(path.join(pinnedPkg, "assets", "wk_wasm.wasm"), Buffer.alloc(8192));

    const pinnedRow = runDoctor({
      host: "cli",
      home: pinnedHome,
      cwd: dir,
      configDir,
      stateDir,
      dev: path.join(dir, "no-dev"),
      env: {
        HOME: pinnedHome,
        PATH: emptyBin,
        [NATIVE_BIN_ENV]: path.join(dir, "absent-native"),
      },
      scopeProbe: () => ({
        effective: false,
        supported: false,
        reason: "test",
        delegate: null,
      }),
    }).checks.find((c) => c.id === "native_runtime")!;

    expect(pinnedRow.status).toBe("pass");
    expect(pinnedRow.detail).toContain("wasm bundled (8 KB)");
    expect(pinnedRow.detail).toContain("active: wasm (0 fallbacks)");
  },
);
