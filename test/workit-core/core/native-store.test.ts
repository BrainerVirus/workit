import { expect, test } from "bun:test";
import path from "node:path";
import { NATIVE_BIN_ENV, NATIVE_ENV } from "@/packages/workit-core/src/core/native-bin";
import {
  NATIVE_STORE_ENV,
  STORE_DIR_ENV,
  isNativeStoreEnabled,
  nativeStoreDoctor,
  nativeStoreList,
  nativeStoreSearch,
  nativeStoreStats,
  nativeStoreVerdicts,
  runNativeStoreCommand,
  storeDir,
} from "@/packages/workit-core/src/core/native-store";

test("G env settings, W isNativeStoreEnabled and storeDir run, T WORKIT_NATIVE_STORE defaults on with opt-out and WORKIT_STORE_DIR follows store.md rules", () => {
  expect(isNativeStoreEnabled({})).toBe(true);
  expect(isNativeStoreEnabled({ [NATIVE_STORE_ENV]: "1" })).toBe(true);
  expect(isNativeStoreEnabled({ [NATIVE_STORE_ENV]: "true" })).toBe(true);
  expect(isNativeStoreEnabled({ [NATIVE_STORE_ENV]: "on" })).toBe(true);
  expect(isNativeStoreEnabled({ [NATIVE_STORE_ENV]: "0" })).toBe(false);
  expect(isNativeStoreEnabled({ [NATIVE_STORE_ENV]: "false" })).toBe(false);
  expect(isNativeStoreEnabled({ [NATIVE_STORE_ENV]: "off" })).toBe(false);
  expect(isNativeStoreEnabled({ [NATIVE_ENV]: "0" })).toBe(false);
  expect(isNativeStoreEnabled({ [NATIVE_ENV]: "0", [NATIVE_STORE_ENV]: "1" })).toBe(true);

  expect(storeDir({ [STORE_DIR_ENV]: "/tmp/custom-store", HOME: "/home/alice" }, "linux")).toBe(
    "/tmp/custom-store",
  );
  expect(storeDir({ HOME: "/home/alice" }, "linux")).toBe(
    path.join("/home/alice", ".local", "share", "workit", "store"),
  );
  expect(storeDir({ HOME: "/home/alice", XDG_DATA_HOME: "/var/data" }, "linux")).toBe(
    path.join("/var/data", "workit", "store"),
  );
});

test("G missing binary, exit 0, exit 3 missing store, exit 1 problem, exit 2 usage, and broken JSON, W runNativeStoreCommand runs, T discriminated results are accurate", () => {
  const missing = runNativeStoreCommand(["stats"], {
    env: { [NATIVE_BIN_ENV]: "/no/such/workit-native" },
    exists: () => false,
  });
  expect(missing.ok).toBe(false);
  if (!missing.ok) {
    expect(missing.code).toBe("missing_binary");
    expect(missing.error).toContain("WORKIT_NATIVE_BIN");
  }

  // Exit 0 with forwarded WORKIT_STORE_DIR and automatic --json.
  let seenArgs: readonly string[] = [];
  let seenStoreDir: string | undefined;
  const stats = nativeStoreStats({
    binaryPath: "/fake/workit-native",
    binarySource: "bundled",
    storeDir: "/tmp/store-a",
    env: { PATH: "/usr/bin" },
    spawn: (_cmd, args, opts) => {
      seenArgs = args;
      seenStoreDir = opts.env[STORE_DIR_ENV];
      return {
        status: 0,
        signal: null,
        stdout: JSON.stringify({ exists: true, store: "/tmp/store-a/workit.db", totalEvents: 12 }),
        stderr: "",
        error: undefined,
      };
    },
  });
  expect(seenArgs).toEqual(["store", "stats", "--json"]);
  expect(seenStoreDir).toBe("/tmp/store-a");
  expect(stats.ok).toBe(true);
  if (stats.ok) {
    expect(stats.exitCode).toBe(0);
    expect(stats.missing).toBe(false);
    expect(stats.data.totalEvents).toBe(12);
    expect(stats.binary.source).toBe("bundled");
  }

  // Exit 3 (missing store) parses JSON cleanly and marks missing=true.
  const docMissing = nativeStoreDoctor({
    binaryPath: "/fake/workit-native",
    spawn: () => ({
      status: 3,
      signal: null,
      stdout: JSON.stringify({
        state: "missing",
        path: "/tmp/store/workit.db",
        problems: [],
        notes: [],
      }),
      stderr: "",
      error: undefined,
    }),
  });
  expect(docMissing.ok).toBe(true);
  if (docMissing.ok) {
    expect(docMissing.exitCode).toBe(3);
    expect(docMissing.missing).toBe(true);
    expect(docMissing.data.state).toBe("missing");
  }

  // Exit 1 preserves parsed problem JSON on failed result.
  const docReadOnly = nativeStoreDoctor({
    binaryPath: "/fake/workit-native",
    spawn: () => ({
      status: 1,
      signal: null,
      stdout: JSON.stringify({
        state: "read-only",
        path: "/tmp/store/workit.db",
        problems: [{ name: "read-only", message: "permission denied" }],
        notes: [],
      }),
      stderr: "",
      error: undefined,
    }),
  });
  expect(docReadOnly.ok).toBe(false);
  if (!docReadOnly.ok) {
    expect(docReadOnly.code).toBe("failed");
    expect(docReadOnly.data?.state).toBe("read-only");
  }

  // Exit 2 maps to usage error.
  const badUsage = runNativeStoreCommand(["bogus"], {
    binaryPath: "/fake/workit-native",
    spawn: () => ({
      status: 2,
      signal: null,
      stdout: "",
      stderr: "usage: workit-native ...",
      error: undefined,
    }),
  });
  expect(badUsage).toMatchObject({ ok: false, code: "usage", exitCode: 2 });

  // Invalid JSON or signal maps to broken.
  const badJson = runNativeStoreCommand(["stats"], {
    binaryPath: "/fake/workit-native",
    spawn: () => ({
      status: 0,
      signal: null,
      stdout: "not json",
      stderr: "",
      error: undefined,
    }),
  });
  expect(badJson).toMatchObject({ ok: false, code: "broken" });

  const killed = runNativeStoreCommand(["stats"], {
    binaryPath: "/fake/workit-native",
    spawn: () => ({
      status: null,
      signal: "SIGSEGV",
      stdout: "",
      stderr: "",
      error: undefined,
    }),
  });
  expect(killed).toMatchObject({ ok: false, code: "broken" });
});

test("G list, verdicts, and search filter options, W typed store helpers run, T flags map cleanly to CLI args", () => {
  const seen: (readonly string[])[] = [];
  const spawn = (_cmd: string, args: readonly string[]) => {
    seen.push(args);
    return {
      status: 0,
      signal: null,
      stdout: JSON.stringify({
        store: "/s/workit.db",
        repo: null,
        events: [],
        verdicts: [],
        hits: [],
        journal: null,
      }),
      stderr: "",
      error: undefined,
    };
  };

  nativeStoreList(
    { repo: "/repo/a", type: "check", branch: "main", pr: 7, all: true, limit: 10 },
    { binaryPath: "/fake/workit-native", spawn },
  );
  nativeStoreVerdicts(
    { repoId: "repo-1", head: "abcdef12", includeVoided: true, limit: 5 },
    { binaryPath: "/fake/workit-native", spawn },
  );
  nativeStoreSearch(
    "sqlite",
    { repo: "/repo/a", kind: "decision", limit: 3 },
    { binaryPath: "/fake/workit-native", spawn },
  );

  expect(seen[0]).toEqual([
    "store",
    "list",
    "--repo",
    "/repo/a",
    "--branch",
    "main",
    "--type",
    "check",
    "--pr",
    "7",
    "--all",
    "--limit",
    "10",
    "--json",
  ]);
  expect(seen[1]).toEqual([
    "store",
    "verdicts",
    "--repo-id",
    "repo-1",
    "--head",
    "abcdef12",
    "--include-voided",
    "--limit",
    "5",
    "--json",
  ]);
  expect(seen[2]).toEqual([
    "store",
    "search",
    "sqlite",
    "--repo",
    "/repo/a",
    "--kind",
    "decision",
    "--limit",
    "3",
    "--json",
  ]);
});
