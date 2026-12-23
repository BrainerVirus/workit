// #1057 step 10: `workit ledger check` and `verify-integrity` import
// ledger.jsonl into store.db and compare the copy with readLedger; a copy that
// differs earns a warning, and every read stays on the JSONL.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { openStoreDb } from "@/packages/workit-core/src/store/clone-db/schema";
import { judgingTip } from "@/test/shared/helpers/judging-tip";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const featureRepo = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-ledger-copy-"));
  dirs.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Workit Test");
  git(root, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(root, "a.txt"), "a\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "checkout", "-qb", "feature/x");
  writeFileSync(path.join(root, "feature.txt"), "feature\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "feature work");
  return root;
};

const run = async (cwd: string, argv: string[]) => {
  let stdout = "";
  let stderr = "";
  const code = await main(judgingTip(cwd, argv), {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "s-reviewer" },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

const storeRoot = (root: string): string =>
  path.join(path.resolve(root, git(root, "rev-parse", "--git-common-dir")), "workit");

/** Gives the copy's first row another id, as a broken import would. */
const breakCopy = (root: string): void => {
  const store = openStoreDb(storeRoot(root));
  try {
    store.write((db) =>
      db.run("UPDATE ledger SET id = $id WHERE seq = 1", { id: Buffer.from("other") }),
    );
  } finally {
    store.close();
  }
};

test("G a ledger, W `ledger check` and `verify-integrity` run, T store.db holds a copy whose rows match readLedger", async () => {
  const root = featureRepo();
  expect((await run(root, ["ledger", "verdict", "verified", "--how", "ran it"])).code).toBe(0);
  const check = await run(root, ["ledger", "check", "--json"]);
  expect(check.code).toBe(0);
  const rows = (await run(root, ["ledger", "list", "--json"])).json().data.rows.length;
  expect(rows).toBeGreaterThan(0);
  expect(check.json().data.store).toEqual({
    parity: "match",
    jsonl_rows: rows,
    stored_rows: rows,
    reads: "jsonl",
  });
  const integrity = await run(root, ["ledger", "verify-integrity"]);
  expect(integrity.code).toBe(0);
  expect(integrity.stdout).toContain(`store.db copy: ${rows} row(s) match ledger.jsonl`);
});

test("G a store.db copy that differs from the JSONL, W `ledger check` runs, T it warns, the verdict still reads from the JSONL, and the next check finds the rebuilt copy in step", async () => {
  const root = featureRepo();
  expect((await run(root, ["ledger", "verdict", "verified", "--how", "ran it"])).code).toBe(0);
  expect((await run(root, ["ledger", "check"])).code).toBe(0);
  breakCopy(root);
  const check = await run(root, ["ledger", "check", "--json"]);
  expect(check.code).toBe(0);
  const data = check.json().data;
  expect(data.accepted.accepted).toBe(true);
  expect(data.store).toMatchObject({
    parity: "mismatch",
    mismatch: { seq: 1, reason: "id" },
    reads: "jsonl",
  });
  expect(data.warnings).toContain(
    "store.db's ledger copy differs from ledger.jsonl at row #1 (id); reads stay on ledger.jsonl and the next import rebuilds the copy",
  );
  expect((await run(root, ["ledger", "check", "--json"])).json().data.store.parity).toBe("match");

  breakCopy(root);
  const text = await run(root, ["ledger", "check"]);
  expect(text.code).toBe(0);
  expect(text.stdout).toContain("accepted; review: verified");
  expect(text.stdout).toContain(
    "warning: store.db's ledger copy differs from ledger.jsonl at row #1",
  );
  // That check dropped the copy; this one rebuilds it, then it is broken again.
  expect((await run(root, ["ledger", "check"])).code).toBe(0);
  breakCopy(root);
  const integrity = await run(root, ["ledger", "verify-integrity"]);
  expect(integrity.code).toBe(0);
  expect(integrity.stdout).toContain("ledger intact");
  expect(integrity.stdout).toContain("warning: store.db's ledger copy differs");
});
