// The committed shard timings (test/timings/<leg>.json) and their refresh.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { mergeTimings } from "@/scripts/refresh-timings";
import { PACKAGING } from "@/scripts/test";
import { listTests } from "@/scripts/test-affected";
import { REPO_ROOT } from "@/test/shared/helpers/packages";

/** Bun places a file with no timing blindly, so the shards drift apart as these pile up. */
const MAX_MISSING = 0.15;

const files = listTests(REPO_ROOT, "test").map((entry) => entry.file);
const packaging = (file: string) =>
  PACKAGING.some((pattern) => file === pattern || file.startsWith(pattern.replace("**", "")));
const ported = files.filter((file) => /^test\/(?:workit-core|artifacts)\//.test(file));

test.each([
  ["ubuntu", files.filter((file) => !packaging(file))],
  ["macos", ported],
  ["windows", ported],
])("the %s timings know nearly every file its shards run", (leg, ran) => {
  const timings = JSON.parse(
    readFileSync(path.join(REPO_ROOT, `test/timings/${leg}.json`), "utf8"),
  ) as { files: Record<string, number> };
  const missing = ran.filter((file) => timings.files[file] === undefined);
  expect(
    missing.length / ran.length,
    `${missing.length} of ${ran.length} files have no timing: run bun scripts/refresh-timings.ts`,
  ).toBeLessThanOrEqual(MAX_MISSING);
});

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
