import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { heavyCommandsFile } from "@/packages/workit-core/src/core/heavy";

// `workit lock heavy add` in several real processes on one machine-wide file.

setDefaultTimeout(60_000);

const SRC = path.resolve(import.meta.dir, "../../packages");
const WRITERS = 6;
const ADDS = 10;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("Given several lock heavy add calls at once, When all end, Then every pattern is in", async () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-heavy-race-")));
  dirs.push(dir);
  const env = { ...process.env, WORKIT_STATE_DIR: path.join(dir, "state") };
  const script = path.join(dir, "add.ts");
  writeFileSync(
    script,
    `import { run } from ${JSON.stringify(path.join(SRC, "workit-cli/src/verbs/lock.ts"))};
import { setDefaultLockTimeout } from ${JSON.stringify(path.join(SRC, "workit-core/src/core/store-lock.ts"))};
setDefaultLockTimeout(30_000);
const [writer, startAt] = process.argv.slice(2);
Bun.sleepSync(Math.max(1, Number(startAt) - Date.now()));
for (let n = 0; n < ${ADDS}; n += 1) {
  const code = await run(["heavy", "add", "tool-" + writer + "-" + n], {
    json: true, cwd: process.cwd(), env: process.env, stdout: () => {}, stderr: (text) => console.error(text),
  });
  if (code !== 0) process.exit(code);
}
`,
  );
  const startAt = String(Date.now() + 1_500);
  const codes = await Promise.all(
    Array.from({ length: WRITERS }, (_, writer) => {
      const child = spawn(process.execPath, [script, String(writer), startAt], {
        cwd: dir,
        env,
        stdio: ["ignore", "ignore", "inherit"],
      });
      return new Promise((resolve) => child.on("close", resolve));
    }),
  );
  expect(codes).toEqual(Array.from({ length: WRITERS }, () => 0));
  const { patterns } = JSON.parse(readFileSync(heavyCommandsFile(env), "utf8"));
  expect(patterns).toHaveLength(WRITERS * ADDS);
});
