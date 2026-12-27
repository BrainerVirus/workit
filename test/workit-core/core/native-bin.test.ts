import { expect, test } from "bun:test";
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
  probeNativeBinary,
  resolveNativeBinary,
  runNativeHookFastPath,
} from "@/packages/workit-core/src/core/native-bin";

const makeTempDir = (prefix: string): string =>
  mkdtempSync(path.join(os.tmpdir(), `workit-native-bin-${prefix}-`));

test("G platform and arch inputs, W nativeBinaryName and nativePlatformPackage run, T Windows uses .exe and only the 6 supported targets map", () => {
  expect(nativeBinaryName("win32")).toBe("workit-native.exe");
  expect(nativeBinaryName("darwin")).toBe("workit-native");
  expect(nativeBinaryName("linux")).toBe("workit-native");

  expect(nativePlatformPackage("linux", "x64")).toBe("@workit-dev/native-linux-x64");
  expect(nativePlatformPackage("darwin", "arm64")).toBe("@workit-dev/native-darwin-arm64");
  expect(nativePlatformPackage("win32", "arm64")).toBe("@workit-dev/native-win32-arm64");
  expect(nativePlatformPackage("freebsd", "x64")).toBeNull();
  expect(nativePlatformPackage("linux", "ia32")).toBeNull();
});

test("G env, owned install, and checkout binary paths, W resolveNativeBinary runs, T explicit env wins and missing env does not fall through", () => {
  const dir = makeTempDir("resolve");
  try {
    const ownedBin = path.join(dir, "install", "bin", nativeBinaryName());
    const releaseBin = path.join(dir, "repo", "target", "release", nativeBinaryName());
    const envBin = path.join(dir, "custom", nativeBinaryName());
    mkdirSync(path.dirname(ownedBin), { recursive: true });
    mkdirSync(path.dirname(releaseBin), { recursive: true });
    mkdirSync(path.dirname(envBin), { recursive: true });
    writeFileSync(ownedBin, "x");
    writeFileSync(releaseBin, "x");
    writeFileSync(envBin, "x");

    const byEnv = resolveNativeBinary({
      env: { [NATIVE_BIN_ENV]: envBin, WORKIT_INSTALL_ROOT: path.join(dir, "install") },
      checkoutRoot: path.join(dir, "repo"),
    });
    expect(byEnv).toEqual({ path: envBin, source: "env" });

    const missingEnv = resolveNativeBinary({
      env: {
        [NATIVE_BIN_ENV]: path.join(dir, "does-not-exist"),
        WORKIT_INSTALL_ROOT: path.join(dir, "install"),
      },
      checkoutRoot: path.join(dir, "repo"),
    });
    expect(missingEnv).toBeNull();

    const byOwned = resolveNativeBinary({
      env: { WORKIT_INSTALL_ROOT: path.join(dir, "install") },
      checkoutRoot: path.join(dir, "repo"),
    });
    expect(byOwned).toEqual({ path: ownedBin, source: "owned" });

    const byCheckout = resolveNativeBinary({
      env: { WORKIT_INSTALL_ROOT: path.join(dir, "empty-install") },
      checkoutRoot: path.join(dir, "repo"),
    });
    expect(byCheckout).toEqual({ path: releaseBin, source: "checkout" });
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
