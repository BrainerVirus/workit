import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  NATIVE_BIN_ENV,
  NATIVE_HOOK_ENV,
  nativeBinaryName,
  nativePlatformPackage,
  nativePlatformTarget,
  probeNativeBinary,
  readNativeFallbacks,
  recordNativeFallback,
  resolveNativeBinary,
  runNativeHookFastPath,
} from "@/packages/workit-core/src/core/native-bin";

const makeTempDir = (prefix: string): string =>
  mkdtempSync(path.join(os.tmpdir(), `workit-native-bin-${prefix}-`));

test("G platform and arch inputs, W nativeBinaryName, nativePlatformTarget, and nativePlatformPackage run, T Windows uses .exe and only the 6 supported targets map", () => {
  expect(nativeBinaryName("win32")).toBe("workit-native.exe");
  expect(nativeBinaryName("darwin")).toBe("workit-native");
  expect(nativeBinaryName("linux")).toBe("workit-native");

  expect(nativePlatformTarget("linux", "x64")).toBe("linux-x64");
  expect(nativePlatformTarget("darwin", "arm64")).toBe("darwin-arm64");
  expect(nativePlatformTarget("win32", "arm64")).toBe("win32-arm64");
  expect(nativePlatformTarget("freebsd", "x64")).toBeNull();

  expect(nativePlatformPackage("linux", "x64")).toBe("@workit-dev/native-linux-x64");
  expect(nativePlatformPackage("darwin", "arm64")).toBe("@workit-dev/native-darwin-arm64");
  expect(nativePlatformPackage("win32", "arm64")).toBe("@workit-dev/native-win32-arm64");
  expect(nativePlatformPackage("freebsd", "x64")).toBeNull();
  expect(nativePlatformPackage("linux", "ia32")).toBeNull();
});

test("G env, optional-package, bundled multi-arch/single-arch, and checkout paths, W resolveNativeBinary runs, T precedence order holds and missing env never falls through", () => {
  const dir = makeTempDir("resolve");
  try {
    const target = nativePlatformTarget("linux", "x64")!;
    const exe = nativeBinaryName("linux");
    const envBin = path.join(dir, "custom", exe);
    const optPkgJson = path.join(dir, "opt-pkg", "package.json");
    const optPkgBin = path.join(dir, "opt-pkg", "bin", exe);
    const ownedPkgBin = path.join(
      dir,
      "install",
      "current",
      "node_modules",
      "@workit-dev",
      "native-linux-x64",
      "bin",
      exe,
    );
    const pluginMultiBin = path.join(dir, "plugin", "bin", target, exe);
    const ownedBin = path.join(dir, "install", "bin", exe);
    const releaseBin = path.join(dir, "repo", "target", "release", exe);

    for (const file of [
      envBin,
      optPkgJson,
      optPkgBin,
      ownedPkgBin,
      pluginMultiBin,
      ownedBin,
      releaseBin,
    ]) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "x");
    }

    // 1. Env override wins over everything.
    expect(
      resolveNativeBinary({
        env: { [NATIVE_BIN_ENV]: envBin, WORKIT_INSTALL_ROOT: path.join(dir, "install") },
        platform: "linux",
        arch: "x64",
        pluginRoots: [path.join(dir, "plugin")],
        checkoutRoot: path.join(dir, "repo"),
        resolvePackage: () => optPkgJson,
      }),
    ).toEqual({ path: envBin, source: "env" });

    // Missing explicit env never falls through.
    expect(
      resolveNativeBinary({
        env: {
          [NATIVE_BIN_ENV]: path.join(dir, "does-not-exist"),
          WORKIT_INSTALL_ROOT: path.join(dir, "install"),
        },
        platform: "linux",
        arch: "x64",
        pluginRoots: [path.join(dir, "plugin")],
        checkoutRoot: path.join(dir, "repo"),
        resolvePackage: () => optPkgJson,
      }),
    ).toBeNull();

    // 2a. Optional platform npm package resolved via module resolution beats bundled and checkout.
    expect(
      resolveNativeBinary({
        env: { WORKIT_INSTALL_ROOT: path.join(dir, "install") },
        platform: "linux",
        arch: "x64",
        pluginRoots: [path.join(dir, "plugin")],
        checkoutRoot: path.join(dir, "repo"),
        resolvePackage: (spec) =>
          spec === "@workit-dev/native-linux-x64/package.json" ? optPkgJson : null,
      }),
    ).toEqual({ path: optPkgBin, source: "optional-package" });

    // 2b. Optional platform package inside owned install's current/node_modules.
    expect(
      resolveNativeBinary({
        env: { WORKIT_INSTALL_ROOT: path.join(dir, "install") },
        platform: "linux",
        arch: "x64",
        pluginRoots: [path.join(dir, "plugin")],
        checkoutRoot: path.join(dir, "repo"),
        resolvePackage: () => null,
      }),
    ).toEqual({ path: ownedPkgBin, source: "optional-package" });

    // 3a. Multi-arch bundled plugin directory (`bin/<os>-<cpu>/workit-native`).
    expect(
      resolveNativeBinary({
        env: { WORKIT_INSTALL_ROOT: path.join(dir, "empty-install") },
        platform: "linux",
        arch: "x64",
        pluginRoots: [path.join(dir, "plugin")],
        checkoutRoot: path.join(dir, "repo"),
        resolvePackage: () => null,
      }),
    ).toEqual({ path: pluginMultiBin, source: "bundled" });

    // 3b. Single-arch `<installRoot>/bin/workit-native`.
    rmSync(ownedPkgBin);
    expect(
      resolveNativeBinary({
        env: { WORKIT_INSTALL_ROOT: path.join(dir, "install") },
        platform: "linux",
        arch: "x64",
        checkoutRoot: path.join(dir, "repo"),
        resolvePackage: () => null,
      }),
    ).toEqual({ path: ownedBin, source: "bundled" });

    // 4. Local monorepo checkout (`target/release`).
    expect(
      resolveNativeBinary({
        env: { WORKIT_INSTALL_ROOT: path.join(dir, "empty-install") },
        platform: "linux",
        arch: "x64",
        checkoutRoot: path.join(dir, "repo"),
        resolvePackage: () => null,
      }),
    ).toEqual({ path: releaseBin, source: "checkout" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("G recorded native fallback files and unrelated hook-runs, W readNativeFallbacks runs, T only valid fallback records return sorted", () => {
  const dir = makeTempDir("fallbacks");
  const state = path.join(dir, "state");
  try {
    expect(readNativeFallbacks({ WORKIT_STATE_DIR: state })).toEqual([]);

    recordNativeFallback("codex_cli", "spawn error: ENOENT", { WORKIT_STATE_DIR: state });
    recordNativeFallback("codex_cli", "killed by signal SIGSEGV", { WORKIT_STATE_DIR: state });
    recordNativeFallback("claude_code", "workit-native binary not found", {
      WORKIT_STATE_DIR: state,
    });
    // Non-fallback and malformed files must be ignored.
    const runsDir = path.join(state, "hook-runs");
    writeFileSync(
      path.join(runsDir, "codex_cli__PreToolUse.json"),
      JSON.stringify({
        host: "codex_cli",
        event: "PreToolUse",
        at: new Date().toISOString(),
        count: 1,
      }),
    );
    writeFileSync(path.join(runsDir, "broken__native_fallback__failed.json"), "{not-json");

    const found = readNativeFallbacks({ WORKIT_STATE_DIR: state });
    expect(found).toHaveLength(2);
    const codex = found.find((r) => r.host === "codex_cli")!;
    const claude = found.find((r) => r.host === "claude_code")!;
    expect(codex.count).toBe(2);
    expect(codex.failure).toBe("killed by signal SIGSEGV");
    expect(claude.count).toBe(1);
    expect(claude.failure).toBe("workit-native binary not found");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("G disabled, missing, broken, fast-allow, and needs-runtime cases, W runNativeHookFastPath runs, T opt-in gating and fallback telemetry hold", () => {
  const dir = makeTempDir("fastpath");
  const state = path.join(dir, "state");
  const fakeBin = path.join(dir, nativeBinaryName());
  try {
    writeFileSync(fakeBin, "not a real executable");

    const disabled = runNativeHookFastPath("codex_cli", "{}", {
      env: { WORKIT_STATE_DIR: state },
    });
    expect(disabled).toEqual({ handled: false, reason: "disabled" });
    expect(existsSync(path.join(state, "hook-runs"))).toBe(false);

    const missing = runNativeHookFastPath("codex_cli", "{}", {
      env: {
        [NATIVE_HOOK_ENV]: "1",
        [NATIVE_BIN_ENV]: path.join(dir, "absent"),
        WORKIT_STATE_DIR: state,
      },
    });
    expect(missing).toMatchObject({ handled: false, reason: "missing" });
    const fallbackFile = path.join(state, "hook-runs", "codex_cli__native_fallback__failed.json");
    expect(existsSync(fallbackFile)).toBe(true);
    expect(JSON.parse(readFileSync(fallbackFile, "utf8")).count).toBe(1);

    const allowed = runNativeHookFastPath("codex_cli", '{"hook_event_name":"PreToolUse"}', {
      env: {
        [NATIVE_HOOK_ENV]: "1",
        [NATIVE_BIN_ENV]: fakeBin,
        WORKIT_STATE_DIR: state,
      },
      spawn: () => ({
        status: 0,
        signal: null,
        stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse"}}\n',
        stderr: "",
        error: undefined,
      }),
    });
    expect(allowed).toEqual({
      handled: true,
      stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse"}}\n',
      exitCode: 0,
    });

    const needsRuntime = runNativeHookFastPath("codex_cli", '{"hook_event_name":"PreToolUse"}', {
      env: {
        [NATIVE_HOOK_ENV]: "1",
        [NATIVE_BIN_ENV]: fakeBin,
        WORKIT_STATE_DIR: state,
      },
      spawn: () => ({
        status: 4,
        signal: null,
        stdout: "",
        stderr: "",
        error: undefined,
      }),
    });
    expect(needsRuntime).toEqual({ handled: false, reason: "needs_runtime" });
    expect(JSON.parse(readFileSync(fallbackFile, "utf8")).count).toBe(1);

    const crashed = runNativeHookFastPath("codex_cli", "{}", {
      env: {
        [NATIVE_HOOK_ENV]: "1",
        [NATIVE_BIN_ENV]: fakeBin,
        WORKIT_STATE_DIR: state,
      },
      spawn: () => ({
        status: null,
        signal: "SIGSEGV",
        stdout: "",
        stderr: "",
        error: undefined,
      }),
    });
    expect(crashed).toMatchObject({ handled: false, reason: "broken" });
    expect(JSON.parse(readFileSync(fallbackFile, "utf8")).count).toBe(2);

    const silentCompact = runNativeHookFastPath(
      "claude-code",
      '{"hook_event_name":"PreCompact","session_id":"s1"}',
      {
        env: {
          [NATIVE_HOOK_ENV]: "1",
          [NATIVE_BIN_ENV]: fakeBin,
          WORKIT_STATE_DIR: state,
        },
        spawn: () => ({
          status: 0,
          signal: null,
          stdout: "",
          stderr: "",
          error: undefined,
        }),
      },
    );
    expect(silentCompact).toEqual({ handled: true, stdout: "", exitCode: 0 });

    const emptyNonCompact = runNativeHookFastPath(
      "claude-code",
      '{"hook_event_name":"PreToolUse","session_id":"s1"}',
      {
        env: {
          [NATIVE_HOOK_ENV]: "1",
          [NATIVE_BIN_ENV]: fakeBin,
          WORKIT_STATE_DIR: state,
        },
        spawn: () => ({
          status: 0,
          signal: null,
          stdout: "",
          stderr: "",
          error: undefined,
        }),
      },
    );
    expect(emptyNonCompact).toMatchObject({ handled: false, reason: "broken" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("G a missing or non-version binary, W probeNativeBinary runs, T it reports broken cleanly", () => {
  const dir = makeTempDir("probe");
  try {
    const missing = probeNativeBinary(path.join(dir, "nope"));
    expect(missing.ok).toBe(false);

    if (process.platform !== "win32") {
      const badVer = path.join(dir, "bad-ver");
      writeFileSync(badVer, "#!/bin/sh\necho 'something-else 1.0.0'\n");
      chmodSync(badVer, 0o755);
      const probed = probeNativeBinary(badVer);
      expect(probed.ok).toBe(false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")(
  "G Claude Code workit-hook.mjs under WORKIT_NATIVE_HOOK=1, W workit-native exits 0 with empty stdout on PreCompact/PostCompact, T launcher exits 0 silently with zero native_fallback records",
  () => {
    const dir = makeTempDir("claude-compact-launcher");
    try {
      const state = path.join(dir, "state");
      const config = path.join(dir, "config");
      const stub = path.join(dir, "workit-native");
      mkdirSync(state, { recursive: true });
      mkdirSync(config, { recursive: true });
      writeFileSync(stub, "#!/bin/sh\ncat >/dev/null\nexit 0\n");
      chmodSync(stub, 0o755);

      const launcher = path.resolve(
        import.meta.dir,
        "../../../packages/workit-claude-code/bin/workit-hook.mjs",
      );
      for (const eventName of ["PreCompact", "PostCompact"] as const) {
        const res = spawnSync("node", [launcher], {
          input: JSON.stringify({
            hook_event_name: eventName,
            session_id: "s-compact",
            cwd: dir,
          }),
          encoding: "utf8",
          timeout: 15_000,
          env: {
            ...process.env,
            PATH: process.env.PATH ?? "",
            WORKIT_NATIVE_HOOK: "1",
            WORKIT_NATIVE_BIN: stub,
            WORKIT_STATE_DIR: state,
            WORKIT_CONFIG_DIR: config,
          },
        });
        expect(res.status, eventName).toBe(0);
        expect(res.stdout, eventName).toBe("");
      }
      expect(readNativeFallbacks(process.env, state)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
