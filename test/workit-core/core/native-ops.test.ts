import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isNativeOpsEnabled,
  NATIVE_OPS_ENV,
  nativeCheckList,
  nativeCheckRun,
  nativeGcMarkers,
  nativeGcStore,
  nativePs,
} from "@workit-dev/core/src/core/native-ops";
import { readLedger } from "@workit-dev/core/src/ledger-file";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const NATIVE_BIN_CANDIDATES = [
  path.join(
    REPO_ROOT,
    "target",
    "debug",
    process.platform === "win32" ? "workit-native.exe" : "workit-native",
  ),
  path.join(
    REPO_ROOT,
    "target",
    "release",
    process.platform === "win32" ? "workit-native.exe" : "workit-native",
  ),
];
const NATIVE_BIN = NATIVE_BIN_CANDIDATES.find((candidate) => fs.existsSync(candidate)) ?? null;

describe("native-ops opt-in bridge", () => {
  test("isNativeOpsEnabled is strictly opt-in (default off)", () => {
    expect(isNativeOpsEnabled({})).toBe(false);
    expect(isNativeOpsEnabled({ [NATIVE_OPS_ENV]: "0" })).toBe(false);
    expect(isNativeOpsEnabled({ [NATIVE_OPS_ENV]: "true" })).toBe(false);
    expect(isNativeOpsEnabled({ [NATIVE_OPS_ENV]: "1" })).toBe(true);
  });

  test("returns missing_binary when WORKIT_NATIVE_BIN points to absent path", () => {
    const res = nativePs({
      env: { WORKIT_NATIVE_BIN: "/nonexistent/workit-native-missing" },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("missing_binary");
  });

  test("maps exit 4 needsRuntime JSON payload to needs_runtime without treating it as broken", () => {
    const res = nativeCheckRun(["test"], {
      binaryPath: "/fake/workit-native",
      spawn: () => ({
        status: 4,
        signal: null,
        stdout: JSON.stringify({ needsRuntime: true, reason: "heavy_lease" }),
        stderr: "",
        error: undefined,
      }),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("needs_runtime");
      expect(res.reason).toBe("heavy_lease");
    }
  });

  test.skipIf(!NATIVE_BIN)(
    "live workit-native check --record writes a ledger row that TypeScript readLedger verifies cleanly",
    () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "workit-native-ops-"));
      try {
        const repo = path.join(tmp, "repo");
        const state = path.join(tmp, "state");
        fs.mkdirSync(repo, { recursive: true });
        fs.mkdirSync(state, { recursive: true });
        const gitEnv = {
          ...process.env,
          PATH: process.env.PATH ?? "",
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        };
        const runGit = (args: string[], cwd?: string) =>
          spawnSync("git", args, {
            ...(cwd ? { cwd } : {}),
            env: gitEnv,
            timeout: 15_000,
            stdio: ["ignore", "pipe", "pipe"],
          });
        expect(runGit(["init", "-q", "-b", "main", repo]).status).toBe(0);
        fs.writeFileSync(path.join(repo, "README.md"), "# ops\n");
        expect(runGit(["add", "README.md"], repo).status).toBe(0);
        expect(runGit(["commit", "-q", "-m", "init"], repo).status).toBe(0);
        fs.mkdirSync(path.join(repo, ".workit"), { recursive: true });
        fs.writeFileSync(
          path.join(repo, ".workit", "checks.json"),
          JSON.stringify({
            checks: { lint: "git --version", test: "git status" },
            groups: { ci: ["lint", "test"] },
          }),
        );

        const env = { ...process.env, WORKIT_STATE_DIR: state };

        const psRes = nativePs({ binaryPath: NATIVE_BIN!, env });
        expect(psRes.ok).toBe(true);
        if (psRes.ok) expect(psRes.data.processes).toEqual([]);

        const listRes = nativeCheckList({ binaryPath: NATIVE_BIN!, cwd: repo, env });
        expect(listRes.ok).toBe(true);
        if (listRes.ok) {
          expect(listRes.data.source).toBe(".workit/checks.json");
          expect(listRes.data.checks.map((c) => c.name).toSorted()).toEqual(["lint", "test"]);
        }

        const heavyRes = nativeCheckRun(["test"], { binaryPath: NATIVE_BIN!, cwd: repo, env });
        expect(heavyRes.ok).toBe(false);
        if (!heavyRes.ok) {
          expect(heavyRes.code).toBe("needs_runtime");
          expect(heavyRes.reason).toBe("heavy_lease");
        }

        const run1 = nativeCheckRun(["lint"], { binaryPath: NATIVE_BIN!, cwd: repo, env });
        expect(run1.ok).toBe(true);
        const run2 = nativeCheckRun(["--no-lease", "--reason", "test", "test"], {
          binaryPath: NATIVE_BIN!,
          cwd: repo,
          env,
        });
        expect(run2.ok).toBe(true);

        const ledger = readLedger(repo, { integrity: true });
        expect(ledger.ok).toBe(true);
        if (ledger.ok) {
          expect(ledger.value.rows.length).toBe(2);
          expect(ledger.value.integrity?.unverified ?? []).toEqual([]);
          expect(ledger.value.integrity?.chained).toBe(2);
        }

        const storeGc = nativeGcStore({ binaryPath: NATIVE_BIN!, repo, env });
        expect(storeGc.ok).toBe(true);
        if (storeGc.ok) expect(storeGc.data.missing).toBe(true);

        const markersGc = nativeGcMarkers({ binaryPath: NATIVE_BIN!, repo, env, dryRun: true });
        expect(markersGc.ok).toBe(true);
        if (markersGc.ok) expect(markersGc.data.dryRun).toBe(true);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );
});
