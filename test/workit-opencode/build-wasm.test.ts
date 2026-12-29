import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT, SLOW_TEST_TIMEOUT_MS } from "@/test/shared/helpers/packages";

const BUILD_SCRIPT = path.join(REPO_ROOT, "packages", "workit-opencode", "scripts", "build.ts");
const tmp = mkdtempSync(path.join(os.tmpdir(), "workit-opencode-wasm-build-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test(
  "Given WORKIT_WASM_SOURCE points to a regular file, When workit-opencode build runs, Then assets/wk_wasm.wasm is copied byte-identically",
  () => {
    const sourceWasm = path.join(tmp, "wk_wasm.wasm");
    const payload = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    writeFileSync(sourceWasm, payload);
    const target = path.join(tmp, "out-present");
    mkdirSync(target, { recursive: true });

    const run = spawnSync("bun", [BUILD_SCRIPT, target], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, PATH: process.env.PATH ?? "", WORKIT_WASM_SOURCE: sourceWasm },
    });
    expect(run.status, run.stderr).toBe(0);
    const dest = path.join(target, "assets", "wk_wasm.wasm");
    expect(existsSync(dest)).toBe(true);
    expect(readFileSync(dest).equals(payload)).toBe(true);
    expect(run.stdout).toContain("assets/wk_wasm.wasm");
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "Given WORKIT_WASM_SOURCE points to a missing path or directory, When workit-opencode build runs, Then it fails loudly so releases never ship without Wasm",
  () => {
    const target = path.join(tmp, "out-missing");
    mkdirSync(target, { recursive: true });

    const missing = spawnSync("bun", [BUILD_SCRIPT, target], {
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        PATH: process.env.PATH ?? "",
        WORKIT_WASM_SOURCE: path.join(tmp, "does-not-exist.wasm"),
      },
    });
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("WORKIT_WASM_SOURCE is not a regular file");

    const dirRun = spawnSync("bun", [BUILD_SCRIPT, target], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, PATH: process.env.PATH ?? "", WORKIT_WASM_SOURCE: tmp },
    });
    expect(dirRun.status).not.toBe(0);
    expect(dirRun.stderr).toContain("WORKIT_WASM_SOURCE is not a regular file");

    const emptyRun = spawnSync("bun", [BUILD_SCRIPT, target], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, PATH: process.env.PATH ?? "", WORKIT_WASM_SOURCE: "" },
    });
    expect(emptyRun.status).not.toBe(0);
    expect(emptyRun.stderr).toContain("WORKIT_WASM_SOURCE is set but empty");
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "Given WORKIT_WASM_SOURCE is unset, When workit-opencode build runs, Then the build succeeds and includes assets/wk_wasm.wasm iff the checkout release artifact exists",
  () => {
    const target = path.join(tmp, "out-unset");
    mkdirSync(target, { recursive: true });
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: process.env.PATH ?? "" };
    delete env.WORKIT_WASM_SOURCE;

    const run = spawnSync("bun", [BUILD_SCRIPT, target], {
      encoding: "utf8",
      timeout: 60_000,
      env,
    });
    expect(run.status, run.stderr).toBe(0);
    const checkoutWasm = path.join(
      REPO_ROOT,
      "target",
      "wasm32-unknown-unknown",
      "release",
      "wk_wasm.wasm",
    );
    expect(existsSync(path.join(target, "assets", "wk_wasm.wasm"))).toBe(existsSync(checkoutWasm));
  },
  SLOW_TEST_TIMEOUT_MS,
);
