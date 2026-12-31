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
  NATIVE_ENV,
  NATIVE_HOOK_ENV,
  isNativeHookEnabled,
  nativeBinaryName,
  nativeHookToggle,
  nativePlatformPackage,
  nativePlatformTarget,
  probeNativeBinary,
  readNativeFallbacks,
  recordNativeFallback,
  resolveNativeBinary,
  runNativeHookFastPath,
} from "@/packages/workit-core/src/core/native-bin";
import { isHookAnswer } from "@/packages/workit-core/src/core/hook-answer.mjs";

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

test("G default, opt-out, and opt-in env values, W isNativeHookEnabled and nativeHookToggle run, T default is on, 0/false/off disable, and specific overrides master", () => {
  expect(nativeHookToggle({})).toEqual({ enabled: true, explicit: "default" });
  expect(isNativeHookEnabled({})).toBe(true);

  for (const off of ["0", "false", "FALSE", "off", "Off", "no"]) {
    expect(isNativeHookEnabled({ [NATIVE_HOOK_ENV]: off })).toBe(false);
    expect(isNativeHookEnabled({ [NATIVE_ENV]: off })).toBe(false);
  }
  for (const on of ["1", "true", "TRUE", "on", "yes"]) {
    expect(nativeHookToggle({ [NATIVE_HOOK_ENV]: on })).toEqual({ enabled: true, explicit: "on" });
    expect(nativeHookToggle({ [NATIVE_ENV]: on })).toEqual({ enabled: true, explicit: "on" });
  }
  // Specific flag overrides master switch.
  expect(isNativeHookEnabled({ [NATIVE_ENV]: "0", [NATIVE_HOOK_ENV]: "1" })).toBe(true);
  expect(isNativeHookEnabled({ [NATIVE_ENV]: "1", [NATIVE_HOOK_ENV]: "0" })).toBe(false);
});

test("G default-on, opted-out, missing, broken, fast-allow, and needs-runtime cases, W runNativeHookFastPath runs, T default-on silent fallback, opt-out zero I/O, and broken telemetry hold", () => {
  const dir = makeTempDir("fastpath");
  const state = path.join(dir, "state");
  const fakeBin = path.join(dir, nativeBinaryName());
  try {
    writeFileSync(fakeBin, "not a real executable");

    // Opted out via WORKIT_NATIVE_HOOK=0 or WORKIT_NATIVE=0: zero I/O, disabled.
    for (const env of [
      { WORKIT_STATE_DIR: state, [NATIVE_HOOK_ENV]: "0", [NATIVE_BIN_ENV]: fakeBin },
      { WORKIT_STATE_DIR: state, [NATIVE_HOOK_ENV]: "false", [NATIVE_BIN_ENV]: fakeBin },
      { WORKIT_STATE_DIR: state, [NATIVE_ENV]: "off", [NATIVE_BIN_ENV]: fakeBin },
    ]) {
      let probed = 0;
      const disabled = runNativeHookFastPath("codex_cli", "{}", {
        env,
        exists: () => {
          probed += 1;
          return true;
        },
      });
      expect(disabled).toEqual({ handled: false, reason: "disabled" });
      expect(probed).toBe(0);
    }
    expect(existsSync(path.join(state, "hook-runs"))).toBe(false);

    // Default-on when no binary is installed: falls back silently with no fallback error file.
    const silentMissing = runNativeHookFastPath("codex_cli", "{}", {
      env: { WORKIT_STATE_DIR: state },
      exists: () => false,
      resolvePackage: () => null,
    });
    expect(silentMissing).toMatchObject({ handled: false, reason: "missing" });
    expect(existsSync(path.join(state, "hook-runs"))).toBe(false);

    // Explicitly forced WORKIT_NATIVE_HOOK=1 or explicit missing WORKIT_NATIVE_BIN records fallback telemetry.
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

    // Default-on (no WORKIT_NATIVE_HOOK env var needed) runs the native binary when available.
    const allowed = runNativeHookFastPath("codex_cli", '{"hook_event_name":"PreToolUse"}', {
      env: {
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

    // Child exiting cleanly (0 or 4) before draining stdin can surface EPIPE on Linux; treat as clean.
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    const epipeAllowed = runNativeHookFastPath("codex_cli", '{"hook_event_name":"PreToolUse"}', {
      env: { [NATIVE_BIN_ENV]: fakeBin, WORKIT_STATE_DIR: state },
      spawn: () => ({
        status: 0,
        signal: null,
        stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse"}}\n',
        stderr: "",
        error: epipe,
      }),
    });
    expect(epipeAllowed).toEqual({
      handled: true,
      stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse"}}\n',
      exitCode: 0,
    });
    const epipeNeedsRuntime = runNativeHookFastPath("codex_cli", "{}", {
      env: { [NATIVE_BIN_ENV]: fakeBin, WORKIT_STATE_DIR: state },
      spawn: () => ({ status: 4, signal: null, stdout: "", stderr: "", error: epipe }),
    });
    expect(epipeNeedsRuntime).toEqual({ handled: false, reason: "needs_runtime" });
    expect(JSON.parse(readFileSync(fallbackFile, "utf8")).count).toBe(1);

    // Crashing binary always records fallback telemetry even under default-on.
    const crashed = runNativeHookFastPath("codex_cli", "{}", {
      env: {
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

test.skipIf(process.platform === "win32")(
  "G Claude Code hook launcher with a stub workit-native, W invoked with default-on vs opt-out vs missing, T default-on runs native, opt-out skips native, and missing falls back silently",
  () => {
    const dir = makeTempDir("claude-launcher");
    const state = path.join(dir, "state");
    const emptyInstall = path.join(dir, "empty-install");
    const marker = path.join(dir, "ran-native");
    const stub = path.join(dir, "workit-native");
    const launcher = path.resolve(
      import.meta.dir,
      "../../../packages/workit-claude-code/bin/workit-hook.mjs",
    );
    const payload = JSON.stringify({
      hook_event_name: "PreToolUse",
      session_id: "ses_1",
      cwd: dir,
      tool_name: "Read",
      tool_input: { file_path: "README.md" },
    });
    try {
      mkdirSync(emptyInstall, { recursive: true });
      writeFileSync(
        stub,
        `#!/bin/sh
cat >/dev/null
printf "ran" > "${marker}"
printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"from-native"}}\\n'
exit 0
`,
      );
      chmodSync(stub, 0o755);

      // 1. Default-on runs workit-native without WORKIT_NATIVE_HOOK=1.
      const defaultRun = spawnSync("node", [launcher], {
        input: payload,
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          PATH: process.env.PATH ?? "",
          WORKIT_STATE_DIR: state,
          WORKIT_NATIVE_BIN: stub,
          WORKIT_NATIVE_HOOK: "",
          WORKIT_NATIVE: "",
        },
      });
      expect(defaultRun.status, defaultRun.stderr).toBe(0);
      expect(existsSync(marker)).toBe(true);
      expect(JSON.parse(defaultRun.stdout)).toMatchObject({
        hookSpecificOutput: { additionalContext: "from-native" },
      });

      // 2. Opt-out via WORKIT_NATIVE=0 or WORKIT_NATIVE_HOOK=false skips native completely.
      for (const extra of [
        { WORKIT_NATIVE: "0", WORKIT_NATIVE_HOOK: "" },
        { WORKIT_NATIVE: "", WORKIT_NATIVE_HOOK: "false" },
        { WORKIT_NATIVE: "off", WORKIT_NATIVE_HOOK: "" },
      ]) {
        rmSync(marker, { force: true });
        const optOutRun = spawnSync("node", [launcher], {
          input: payload,
          encoding: "utf8",
          timeout: 10_000,
          env: {
            ...process.env,
            PATH: process.env.PATH ?? "",
            WORKIT_STATE_DIR: state,
            WORKIT_NATIVE_BIN: stub,
            ...extra,
          },
        });
        expect(optOutRun.status, optOutRun.stderr).toBe(0);
        expect(existsSync(marker)).toBe(false);
        expect(JSON.parse(optOutRun.stdout)).toEqual({});
      }

      // 3. Default-on with no installed binary falls back silently with zero fallback files.
      const cleanState = path.join(dir, "clean-state");
      const missingRun = spawnSync("node", [launcher], {
        input: payload,
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          PATH: process.env.PATH ?? "",
          WORKIT_STATE_DIR: cleanState,
          WORKIT_INSTALL_ROOT: emptyInstall,
          WORKIT_NATIVE_BIN: "",
          WORKIT_NATIVE_HOOK: "",
          WORKIT_NATIVE: "",
        },
      });
      expect(missingRun.status, missingRun.stderr).toBe(0);
      expect(JSON.parse(missingRun.stdout)).toEqual({});
      expect(readNativeFallbacks({ WORKIT_STATE_DIR: cleanState })).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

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

      for (const expectedVersion of ["workit-native 0.0.0", "workit-native 5.0.1"]) {
        const goodVer = path.join(dir, `good-${expectedVersion.replaceAll(/\W+/g, "-")}`);
        writeFileSync(goodVer, `#!/bin/sh\necho '${expectedVersion}'\n`);
        chmodSync(goodVer, 0o755);
        expect(probeNativeBinary(goodVer)).toEqual({ ok: true, version: expectedVersion });
      }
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

test
  .skipIf(process.platform === "win32")
  .each([
    "0",
    "null",
    "[]",
    '"{}"',
    '{"allowed":true}',
    '{"decision":1}',
    '{"hookSpecificOutput":[]}',
  ])(
  "Given a workit-native that prints %s, When either launcher asks it, Then the TypeScript judge answers and the failure is on record",
  (printed) => {
    const dir = makeTempDir("odd-answer");
    try {
      const state = path.join(dir, "state");
      const stub = path.join(dir, "workit-native");
      writeFileSync(stub, `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '${printed}'\n`);
      chmodSync(stub, 0o755);
      const env = { ...process.env, WORKIT_NATIVE_BIN: stub, WORKIT_STATE_DIR: state };
      const asked = runNativeHookFastPath("codex_cli", '{"hook_event_name":"PreToolUse"}', { env });
      expect(asked).toMatchObject({ handled: false, reason: "broken" });

      const launcher = path.resolve(
        import.meta.dir,
        "../../../packages/workit-claude-code/bin/workit-hook.mjs",
      );
      const ran = spawnSync("node", [launcher], {
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          session_id: "s-odd",
          cwd: dir,
          tool_name: "Read",
          tool_input: { file_path: "README.md" },
        }),
        encoding: "utf8",
        timeout: 15_000,
        env,
      });
      expect(ran.stdout.trim()).not.toBe(printed);
      expect(readNativeFallbacks(env, state).map(({ host }) => host)).toEqual(
        expect.arrayContaining(["claude_code", "codex_cli"]),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("Given Claude Code's launcher, which can import no bundle, Then its copy of hook-answer.mjs is the same file", () => {
  const read = (file: string) =>
    readFileSync(path.resolve(import.meta.dir, "../../../packages", file), "utf8");
  expect(read("workit-claude-code/bin/hook-answer.mjs")).toBe(
    read("workit-core/src/core/hook-answer.mjs"),
  );
});

test("Given what a program prints, Then only what a hook can answer is an answer", () => {
  const on = (event: string) => JSON.stringify({ hook_event_name: event });
  for (const [text, event, expected] of [
    ["{}", "PreToolUse", true],
    ['{"hookSpecificOutput":{},"systemMessage":"m"}', "PreToolUse", true],
    ['{"overwrite":{"CommandLine":"ls"}}', "PreToolUse", true],
    ['{"injectSteps":[{}]}', "PreInvocation", true],
    ['{"overwrite":[]}', "PreToolUse", false],
    ['{"injectSteps":{}}', "PreInvocation", false],
    ["{}{}", "PreToolUse", false],
    ["", "PreToolUse", false],
    ["Keep the task list.", "PreToolUse", false],
    ["Keep the task list.", "PreCompact", true],
    ["", "PostCompact", true],
    ['{"text":"t"}', "WorkitCompact", true],
    ["no JSON", "WorkitCompact", false],
  ] as const)
    expect(isHookAnswer(text, on(event)), `${event}: ${text}`).toBe(expected);
  expect(isHookAnswer("words", "no payload")).toBe(false);
});
