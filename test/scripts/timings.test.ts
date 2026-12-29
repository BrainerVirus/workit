// The committed shard timings (test/timings/<leg>.json) and their refresh.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { mergeTimings } from "@/scripts/refresh-timings";
import { ciShardArgs, legTestFiles, prepareCiTimings, seedMissingTimings } from "@/scripts/test";
import { REPO_ROOT } from "@/test/shared/helpers/packages";

/** Bun places a file with no timing blindly unless seeded, and drift still wants a refresh. */
const MAX_MISSING = 0.15;

test.each(["ubuntu", "macos", "windows"] as const)(
  "the %s timings know nearly every file its shards run",
  (leg) => {
    const ran = legTestFiles(REPO_ROOT, leg);
    const timings = JSON.parse(
      readFileSync(path.join(REPO_ROOT, `test/timings/${leg}.json`), "utf8"),
    ) as { files: Record<string, number> };
    const missing = ran.filter((file) => timings.files[file] === undefined);
    expect(
      missing.length / ran.length,
      `${missing.length} of ${ran.length} files have no timing: run bun scripts/refresh-timings.ts`,
    ).toBeLessThanOrEqual(MAX_MISSING);
  },
);

test("Given a file measured in three runs and a deleted one, When merged, Then the median stays and the deleted one goes", () => {
  const shard = (ms: number) => ({
    version: 1 as const,
    files: { "b.test.ts": ms, "a.test.ts": 1 },
  });
  const gone = { version: 1 as const, files: { "gone.test.ts": 9 } };
  expect(
    mergeTimings([shard(5), shard(90), shard(7), gone], (file) => file !== "gone.test.ts"),
  ).toEqual({ version: 1, files: { "a.test.ts": 1, "b.test.ts": 7 } });
});

test("Given unmeasured test files, When seedMissingTimings runs, Then they receive the deterministic median weight while measured files keep theirs", () => {
  const current = {
    version: 1 as const,
    files: { "test/a.test.ts": 100, "test/b.test.ts": 400, "test/c.test.ts": 9000 },
  };
  const seeded = seedMissingTimings(current, [
    "test/a.test.ts",
    "test/b.test.ts",
    "test/c.test.ts",
    "test/new-1.test.ts",
    "test/new-2.test.ts",
  ]);
  expect(seeded.missing).toEqual(["test/new-1.test.ts", "test/new-2.test.ts"]);
  expect(seeded.fallbackMs).toBe(400);
  expect(seeded.timings).toEqual({
    version: 1,
    files: {
      "test/a.test.ts": 100,
      "test/b.test.ts": 400,
      "test/c.test.ts": 9000,
      "test/new-1.test.ts": 400,
      "test/new-2.test.ts": 400,
    },
  });
  // When every file is already measured, the original timings object is returned unchanged.
  expect(
    seedMissingTimings(current, ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"]),
  ).toEqual({ timings: current, missing: [], fallbackMs: 400 });
  // Empty timings fall back to a positive default weight so shards still balance.
  const empty = seedMissingTimings({ version: 1, files: {} }, ["test/only.test.ts"]);
  expect(empty.fallbackMs).toBeGreaterThan(0);
  expect(empty.timings.files["test/only.test.ts"]).toBe(empty.fallbackMs);
});

test("Given unmeasured test files, When prepareCiTimings runs, Then test/timings/<leg>.json stays untouched until Bun rewrites the temp file, and a malformed array files field falls back cleanly", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-prepare-timings-"));
  try {
    mkdirSync(path.join(root, "test/timings"), { recursive: true });
    mkdirSync(path.join(root, "test/workit-core"), { recursive: true });
    writeFileSync(path.join(root, "test/workit-core/a.test.ts"), "");
    writeFileSync(path.join(root, "test/workit-core/new.test.ts"), "");
    const target = path.join(root, "test/timings/ubuntu.json");
    const original = `${JSON.stringify({ version: 1, files: { "test/workit-core/a.test.ts": 250 } }, null, 2)}\n`;
    writeFileSync(target, original);

    const prepared = prepareCiTimings("ubuntu", root);
    try {
      // Committed file is never mutated before `bun test` runs.
      expect(readFileSync(target, "utf8")).toBe(original);
      expect(prepared.timingsFile).not.toBe("test/timings/ubuntu.json");
      expect(ciShardArgs("ubuntu", "1/6", prepared.timingsFile)).toContain(
        `--timings=${prepared.timingsFile}`,
      );
      expect(JSON.parse(readFileSync(prepared.timingsFile, "utf8"))).toEqual({
        version: 1,
        files: { "test/workit-core/a.test.ts": 250, "test/workit-core/new.test.ts": 250 },
      });

      // If Bun exits before rewriting the temp file, commit() does not leak synthetic weights.
      prepared.commit();
      expect(readFileSync(target, "utf8")).toBe(original);

      // Once Bun rewrites the temp file with measured shard timings, commit() copies it back.
      const measured = `${JSON.stringify({ version: 1, files: { "test/workit-core/new.test.ts": 312 } })}\n`;
      writeFileSync(prepared.timingsFile, measured);
      prepared.commit();
      expect(readFileSync(target, "utf8")).toBe(measured);
    } finally {
      prepared.cleanup();
    }
    expect(existsSync(prepared.timingsFile)).toBe(false);

    // A malformed JSON array for `files` is ignored rather than treated as an object map.
    writeFileSync(target, JSON.stringify({ version: 1, files: [123] }));
    const malformed = prepareCiTimings("ubuntu", root);
    try {
      const seeded = JSON.parse(readFileSync(malformed.timingsFile, "utf8")) as {
        version: number;
        files: Record<string, number>;
      };
      expect(seeded.files["0"]).toBeUndefined();
      expect(seeded.files["test/workit-core/a.test.ts"]).toBeGreaterThan(0);
      expect(seeded.files["test/workit-core/new.test.ts"]).toBeGreaterThan(0);
    } finally {
      malformed.cleanup();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
