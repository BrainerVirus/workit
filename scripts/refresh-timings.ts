#!/usr/bin/env bun
// Refreshes test/timings/<leg>.json, which bun balances the CI shards by, from
// the durations the last green runs on main measured (each shard uploads its
// own). Needs an authenticated `gh`. Usage: bun scripts/refresh-timings.ts [runs]
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CI_LEGS } from "./test";

type Timings = { version: 1; files: Record<string, number> };

const ROOT = path.resolve(import.meta.dir, "..");

/** The median duration of every test file that still exists, by path. */
export function mergeTimings(
  shards: readonly Timings[],
  exists: (file: string) => boolean,
): Timings {
  const seen = new Map<string, number[]>();
  for (const { files } of shards)
    for (const [file, ms] of Object.entries(files))
      if (exists(file)) seen.set(file, [...(seen.get(file) ?? []), ms]);
  const median = (values: number[]): number =>
    values.toSorted((a, b) => a - b)[Math.floor((values.length - 1) / 2)] ?? 0;
  return {
    version: 1,
    files: Object.fromEntries(
      [...seen]
        .toSorted(([a], [b]) => (a < b ? -1 : 1))
        .map(([file, values]) => [file, median(values)]),
    ),
  };
}

const gh = (args: string[]): string => {
  const run = spawnSync("gh", args, {
    encoding: "utf8",
    timeout: 120_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (run.status !== 0)
    throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${run.stderr.trim()}`);
  return run.stdout;
};

if (import.meta.main) {
  const runs = process.argv[2] ?? "3";
  if (!/^[1-9]\d*$/.test(runs)) {
    console.error("usage: bun scripts/refresh-timings.ts [runs]");
    process.exit(2);
  }
  const listed = JSON.parse(
    gh(
      `run list --branch main --workflow CI --event push --status success --limit ${runs} --json databaseId`.split(
        " ",
      ),
    ),
  ) as { databaseId: number }[];
  const dir = mkdtempSync(path.join(os.tmpdir(), "workit-timings-"));
  try {
    for (const { databaseId } of listed)
      gh([
        "run",
        "download",
        String(databaseId),
        "--pattern",
        "timings-*",
        "--dir",
        path.join(dir, String(databaseId)),
      ]);
    for (const leg of CI_LEGS) {
      const shards = readdirSync(dir)
        .flatMap((run) =>
          readdirSync(path.join(dir, run)).map((shard) =>
            path.join(dir, run, shard, `${leg}.json`),
          ),
        )
        .filter((file) => existsSync(file))
        .map((file) => JSON.parse(readFileSync(file, "utf8")) as Timings);
      if (shards.length === 0) throw new Error(`no ${leg} timings in the last ${runs} runs`);
      const merged = mergeTimings(shards, (file) => existsSync(path.join(ROOT, file)));
      writeFileSync(
        path.join(ROOT, `test/timings/${leg}.json`),
        `${JSON.stringify(merged, null, 2)}\n`,
      );
      console.log(`${leg}: ${Object.keys(merged.files).length} files from ${shards.length} shards`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
