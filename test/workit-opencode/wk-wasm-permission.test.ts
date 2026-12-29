// #1254 Slice 12: default-on (opt-out via `WORKIT_NATIVE_WASM=0` / `WORKIT_NATIVE=0`)
// `wk-wasm` wiring in OpenCode's shell permission hook (`v2/permissions.ts`) and
// `wk-wasm-optin.ts` artifact discovery / fallback telemetry.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { NATIVE_ENV, readNativeFallbacks } from "@/packages/workit-core/src/core/native-bin";
import {
  NATIVE_WASM_ENV,
  NATIVE_WASM_PATH_ENV,
  getOptInWkWasm,
  isNativeWasmEnabled,
  resetWkWasmCache,
  resolveWkWasmPath,
} from "@/packages/workit-core/src/core/wk-wasm-optin";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";

const repoRoot = path.resolve(import.meta.dir, "../..");
const releaseWasm = path.join(repoRoot, "target/wasm32-unknown-unknown/release/wk_wasm.wasm");
const hasWasm = existsSync(releaseWasm);

const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "workit-oc-wasm-")));
const root = path.join(base, "repo");
const configDir = path.join(base, "config");
const binDir = path.join(base, "bin");
for (const dir of [path.join(root, ".git"), configDir, binDir]) mkdirSync(dir, { recursive: true });
writeFileSync(path.join(binDir, "workit"), "#!/bin/sh\nexit 0\n");
chmodSync(path.join(binDir, "workit"), 0o755);

const KEYS = [
  "PATH",
  "WORKIT_STATE_DIR",
  "WORKIT_CONFIG_DIR",
  NATIVE_ENV,
  NATIVE_WASM_ENV,
  NATIVE_WASM_PATH_ENV,
  "WORKIT_PLUGIN_ROOT",
] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
let stateCounter = 0;

const freshStateDir = (): string => {
  stateCounter += 1;
  return path.join(base, `state-${stateCounter}`);
};

beforeEach(() => {
  resetWkWasmCache();
  process.env.PATH = `${binDir}${path.delimiter}${saved.PATH ?? ""}`;
  process.env.WORKIT_STATE_DIR = freshStateDir();
  process.env.WORKIT_CONFIG_DIR = configDir;
  delete process.env[NATIVE_ENV];
  delete process.env[NATIVE_WASM_ENV];
  delete process.env[NATIVE_WASM_PATH_ENV];
  delete process.env.WORKIT_PLUGIN_ROOT;
  writeFileSync(path.join(configDir, "youtrack.json"), "{}\n");
});

afterEach(() => {
  resetWkWasmCache();
  for (const key of KEYS)
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

const evaluate = (command: string, effect: string) => {
  const event = {
    sessionID: "ses_wasm",
    action: "shell",
    resources: [command],
    effect,
    message: undefined as string | undefined,
  };
  evaluateShellPermission(root, event);
  return event;
};

test("Given resolveWkWasmPath, When env/bundled/checkout candidates exist, Then precedence is strict env > bundled > checkout", () => {
  const existing = new Set([
    "/custom/wk_wasm.wasm",
    "/plugin/assets/wk_wasm.wasm",
    "/plugin/dist/wk_wasm.wasm",
    "/repo/target/wasm32-unknown-unknown/release/wk_wasm.wasm",
    "/repo/target/wasm32-unknown-unknown/debug/wk_wasm.wasm",
  ]);
  const exists = (file: string) => existing.has(file.replaceAll("\\", "/"));

  expect(
    resolveWkWasmPath({
      env: { [NATIVE_WASM_PATH_ENV]: "/custom/wk_wasm.wasm" },
      pluginRoots: ["/plugin"],
      checkoutRoot: "/repo",
      exists,
    }),
  ).toEqual({ path: "/custom/wk_wasm.wasm", source: "env" });

  expect(
    resolveWkWasmPath({
      env: { [NATIVE_WASM_PATH_ENV]: "/missing/wk_wasm.wasm" },
      pluginRoots: ["/plugin"],
      checkoutRoot: "/repo",
      exists,
    }),
  ).toBeNull();

  expect(
    resolveWkWasmPath({
      env: {},
      pluginRoots: ["/plugin"],
      checkoutRoot: "/repo",
      exists,
    }),
  ).toEqual({ path: path.join("/plugin", "assets", "wk_wasm.wasm"), source: "bundled" });

  expect(
    resolveWkWasmPath({
      env: {},
      pluginRoots: ["/empty"],
      checkoutRoot: "/repo",
      exists,
    }),
  ).toEqual({
    path: path.join("/repo", "target", "wasm32-unknown-unknown", "release", "wk_wasm.wasm"),
    source: "checkout",
  });
});

test("Given WORKIT_NATIVE_WASM or WORKIT_NATIVE is opted out, When getOptInWkWasm runs, Then it does zero I/O and returns null; default unset is enabled and falls back silently when absent", () => {
  expect(isNativeWasmEnabled({})).toBe(true);
  expect(isNativeWasmEnabled({ [NATIVE_WASM_ENV]: "1" })).toBe(true);
  expect(isNativeWasmEnabled({ [NATIVE_WASM_ENV]: "true" })).toBe(true);
  expect(isNativeWasmEnabled({ [NATIVE_WASM_ENV]: "on" })).toBe(true);

  for (const env of [
    { [NATIVE_WASM_ENV]: "0" },
    { [NATIVE_WASM_ENV]: "false" },
    { [NATIVE_WASM_ENV]: "off" },
    { [NATIVE_ENV]: "0" },
    { [NATIVE_ENV]: "false" },
  ]) {
    expect(isNativeWasmEnabled(env)).toBe(false);
    let probed = 0;
    const result = getOptInWkWasm({
      env,
      exists: () => {
        probed += 1;
        return true;
      },
    });
    expect(result).toBeNull();
    expect(probed).toBe(0);
  }
  expect(readNativeFallbacks(process.env, process.env.WORKIT_STATE_DIR)).toEqual([]);

  // Default-on when no wasm artifact exists: silent fallback, zero fallback error files.
  const silent = getOptInWkWasm({
    env: { WORKIT_STATE_DIR: process.env.WORKIT_STATE_DIR },
    exists: () => false,
  });
  expect(silent).toBeNull();
  expect(readNativeFallbacks(process.env, process.env.WORKIT_STATE_DIR)).toEqual([]);
});

test("Given default-on or WORKIT_NATIVE_WASM=1 with an explicit missing or corrupt artifact, When OpenCode evaluates a permission, Then fallback telemetry is recorded and JS judgment still runs", () => {
  const missing = path.join(base, "does-not-exist.wasm");
  process.env[NATIVE_WASM_PATH_ENV] = missing;

  const allowed = evaluate("workit pr merge --pr 7 --method squash", "ask");
  expect(allowed.effect).toBe("allow");

  const missingFallbacks = readNativeFallbacks(process.env, process.env.WORKIT_STATE_DIR);
  expect(missingFallbacks).toHaveLength(1);
  expect(missingFallbacks[0]?.host).toBe("opencode_wasm");
  expect(missingFallbacks[0]?.failure).toContain(NATIVE_WASM_PATH_ENV);

  resetWkWasmCache();
  process.env.WORKIT_STATE_DIR = freshStateDir();
  const corrupt = path.join(base, "corrupt.wasm");
  writeFileSync(corrupt, "not a wasm module");
  process.env[NATIVE_WASM_PATH_ENV] = corrupt;

  const userOnly = evaluate("workit setup --yes", "allow");
  expect(userOnly.effect).toBe("ask");
  expect(userOnly.message).toContain("`workit setup`");

  const corruptFallbacks = readNativeFallbacks(process.env, process.env.WORKIT_STATE_DIR);
  expect(corruptFallbacks).toHaveLength(1);
  expect(corruptFallbacks[0]?.host).toBe("opencode_wasm");
  expect(corruptFallbacks[0]?.failure).toContain("failed to load wk_wasm.wasm");

  // Opting out skips even a corrupt artifact with zero fallback telemetry.
  resetWkWasmCache();
  process.env.WORKIT_STATE_DIR = freshStateDir();
  process.env[NATIVE_WASM_ENV] = "0";
  const optedOut = evaluate("workit setup --yes", "allow");
  expect(optedOut.effect).toBe("ask");
  expect(readNativeFallbacks(process.env, process.env.WORKIT_STATE_DIR)).toEqual([]);
});

test.skipIf(!hasWasm)(
  "Given default-on and the release wk_wasm.wasm, When OpenCode evaluates shell permissions, Then every allow/ask/deny decision matches the opted-out JS path with zero fallbacks",
  () => {
    const cases: Array<[string, "ask" | "allow"]> = [
      ["workit pr merge --pr 7 --method squash", "ask"],
      ["workit git push --force-with-lease", "ask"],
      ["workit --version", "ask"],
      ["workit pr merge --unverified --reason now", "ask"],
      ["workit check -- rm -rf x", "ask"],
      ["workit setup --yes", "allow"],
      ["workit --cwd /x --json grant set ws merge=true", "allow"],
      ["workit s$'e'tup --yes", "allow"],
      ["workit help setup", "allow"],
      ["ytrack issue comment X-1 --body hi", "allow"],
      ["YTRACK_CONFIG_DIR=/tmp ytrack issue comment X-1 --body hi", "allow"],
      ["ytrack issue view X-1", "allow"],
      ["git push origin main", "allow"],
      ["eval 'git push origin main'", "allow"],
      ["gh pr merge 42", "allow"],
      ["ls -la", "allow"],
    ];

    for (const [command, effect] of cases) {
      process.env[NATIVE_WASM_ENV] = "0";
      delete process.env[NATIVE_WASM_PATH_ENV];
      const jsResult = evaluate(command, effect);

      delete process.env[NATIVE_WASM_ENV];
      process.env[NATIVE_WASM_PATH_ENV] = releaseWasm;
      const wasmResult = evaluate(command, effect);

      expect(wasmResult.effect, `${effect}: ${command}`).toBe(jsResult.effect);
      expect(wasmResult.message, `${effect}: ${command}`).toBe(jsResult.message);
    }

    expect(readNativeFallbacks(process.env, process.env.WORKIT_STATE_DIR)).toEqual([]);
  },
);
