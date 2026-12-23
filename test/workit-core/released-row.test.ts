// `released`: one ledger row per release tag, whoever looks first.
import { afterAll, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { titleField } from "@/packages/workit-core/src/forge/report";
import { readLedger } from "@/packages/workit-core/src/ledger";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const RELEASE = path.resolve(import.meta.dir, "../../packages/workit-core/src/git/release.ts");

test("Given processes that see the same new release at once, When each records it, Then the tag has one released row", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-released-"));
  roots.push(root);
  const repo = path.join(root, "repo");
  const git = (...args: string[]) =>
    spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      timeout: 30_000,
    });
  git("init", "-q", "-b", "main", repo);
  git("-C", repo, "commit", "-q", "--allow-empty", "-m", "init");
  mkdirSync(path.join(root, "ready"));
  // Each child waits for the go file, then records every tag in the same order.
  const script = path.join(root, "record.ts");
  writeFileSync(
    script,
    `import { existsSync, writeFileSync } from "node:fs";
import { recordReleased } from ${JSON.stringify(RELEASE)};
const [root, repo, n] = process.argv.slice(2);
writeFileSync(root + "/ready/" + n, "");
while (!existsSync(root + "/go")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
for (let i = 0; i < 12; i++)
  recordReleased(repo, { host: "cli", session: n, agentId: null }, { tag: "v1.0." + i, head: "a".repeat(40) });
`,
  );
  const children = ["a", "b", "c"].map((name) => {
    const child = spawn(process.execPath, [script, root, repo, name], {
      stdio: "inherit",
      timeout: 60_000,
      env: {
        ...process.env,
        PATH: process.env.PATH ?? "",
        WORKIT_CONFIG_DIR: path.join(root, "config"),
        WORKIT_STATE_DIR: path.join(root, "state"),
      },
    });
    return new Promise<number | null>((resolve) => child.on("exit", resolve));
  });
  while (!["a", "b", "c"].every((name) => existsSync(path.join(root, "ready", name))))
    await Bun.sleep(5);
  writeFileSync(path.join(root, "go"), "");
  expect(await Promise.all(children)).toEqual([0, 0, 0]);
  const ledger = readLedger(repo, { integrity: true });
  if (!ledger.ok) throw new Error(ledger.error);
  const tags = ledger.value.rows
    .filter((row) => row.type === "released")
    .map((row) => String(row.tag));
  expect(tags.toSorted((a, b) => (a < b ? -1 : 1))).toEqual(
    ["0", "1", "10", "11", "2", "3", "4", "5", "6", "7", "8", "9"].map((n) => `v1.0.${n}`),
  );
  expect(ledger.value.integrity?.unverified).toEqual([]);
}, 90_000);

test("Given a title with an emoji across the 200th character, When a row keeps it, Then the emoji is whole", () => {
  const title = `${"a".repeat(199)}🦓 stripes`;
  expect(titleField(title)).toEqual({ title: `${"a".repeat(199)}🦓` });
});
