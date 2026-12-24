// bun test preload (bunfig.toml): a test, or a process it starts, that opens
// the store (`<git common dir>/workit`) of the checkout the tests run from
// fails, named with its file and what it opened (#1336). store-guard.cjs, the
// first preload, does the refusing; this file aims it, hands it to child
// processes and reports.
//
// A child whose env drops NODE_OPTIONS and BUN_OPTIONS is not covered: CI
// compares the whole store around each tier (scripts/test.ts). bun skips the
// preloads when it starts in another directory, so task-fixtures.ts imports this.
import "./store-guard.cjs";
import { afterAll, afterEach } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { storeOf } from "./store-dir";

// Set already: a guard test aims the inner run at a store of its own.
process.env.WORKIT_TEST_REAL_STORE ??= storeOf(path.resolve(import.meta.dir, "../.."));
// In this run's temp root (run-temp-setup.ts), or, without the preloads, the system's.
const log = path.join(tmpdir(), `store-guard-${process.pid}.log`);
process.env.WORKIT_TEST_STORE_LOG = log;

const guard = path.join(import.meta.dir, "store-guard.cjs").replaceAll("\\", "/");
const addOption = (key: string, option: string): void => {
  const current = process.env[key] ?? "";
  if (!current.includes(option)) process.env[key] = `${current} ${option}`.trim();
};
addOption("NODE_OPTIONS", `--require "${guard}"`);
// Bun reads quotes only around a whole option.
addOption("BUN_OPTIONS", guard.includes(" ") ? `"--preload=${guard}"` : `--preload=${guard}`);

const report = (): void => {
  if (!existsSync(log)) return;
  const text = readFileSync(log, "utf8");
  rmSync(log, { force: true });
  throw new Error(
    [
      `${path.relative(process.cwd(), Bun.main)} opened the store of the checkout the tests run from:`,
      ...[...new Set(text.trimEnd().split("\n"))].map((line) => `  ${line}`),
      "Give the call a temp repo as its cwd, and keep TMPDIR outside the checkout (docs/agents/testing.md#the-checkouts-own-store).",
    ].join("\n"),
  );
};
afterEach(report);
afterAll(report); // a beforeAll or afterAll hook, or a child that outlived its test
