import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnHeavyTimeout } from "./timeouts";

// The choice this very run made is in the env: each case starts without it.
const MODULE = path.join(import.meta.dir, "node-runtime.ts");

/** Settles the runtime on a PATH whose `node` says `version` (null: no node), then asks `node` what it is. */
const settle = (version: string | null, env: Record<string, string> = {}) => {
  const bin = mkdtempSync(path.join(tmpdir(), "wk-runtime-"));
  if (version !== null) {
    writeFileSync(path.join(bin, "node"), `#!/bin/sh\necho ${version}\n`);
    chmodSync(path.join(bin, "node"), 0o755);
  }
  const script = path.join(bin, "ask.ts");
  writeFileSync(
    script,
    `import { spawnSync } from "node:child_process";
import { settleRuntime } from ${JSON.stringify(MODULE)};
settleRuntime();
const ask = (...args: string[]) => spawnSync("node", args, { encoding: "utf8" }).stdout.trim();
console.log(JSON.stringify([ask("--version"), ask("-p", "process.versions.bun ?? ''"), Bun.which("node")]));`,
  );
  const cwd = path.join(bin, "cwd");
  mkdirSync(cwd);
  const run = spawnSync(process.execPath, [script], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      PATH: `${bin}:/bin`,
      ...env,
    },
  });
  return { status: run.status, said: run.stderr.trim(), asked: run.stdout.trim() };
};

// The stand-ins are sh scripts; on Windows only the CI runs exist, always with Node.
const posix = test.skipIf(process.platform === "win32");

posix(
  "Given a supported Node on PATH, Then it runs the shipped code, in CI and outside",
  () => {
    for (const env of [{}, { GITHUB_ACTIONS: "true" }] as Record<string, string>[]) {
      const { said, asked } = settle("v24.1.0", env);
      expect(said).toBe("workit tests: shipped code runs on Node v24.1.0");
      expect(JSON.parse(asked)[0]).toBe("v24.1.0");
    }
  },
  spawnHeavyTimeout(),
);

posix(
  "Given no Node, or an old one, Then Bun answers as node and the line says so",
  () => {
    for (const version of [null, "v22.23.4"]) {
      const { said, asked } = settle(version);
      expect(said).toStartWith(`workit tests: shipped code runs on Bun ${Bun.version} as node (no`);
      if (version) expect(said).toContain(version);
      const [asVersion, bun, which] = JSON.parse(asked) as string[];
      expect(asVersion).toBe(process.version);
      expect(bun).toBe(Bun.version);
      expect(which).toContain("bun-as-node");
    }
  },
  spawnHeavyTimeout(),
);

posix(
  "Given GitHub Actions without a supported Node, Then the run fails, unless the job asks for Bun",
  () => {
    for (const version of [null, "v22.23.4"]) {
      const { status, said } = settle(version, { GITHUB_ACTIONS: "true" });
      expect(status).toBe(1);
      expect(said).toContain("need Node 24+ on PATH in CI");
    }
    const asked = settle("v24.1.0", { GITHUB_ACTIONS: "true", WORKIT_TESTS_ON: "bun" });
    expect(asked.status).toBe(0);
    expect(asked.said).toContain("as node (WORKIT_TESTS_ON=bun)");
  },
  spawnHeavyTimeout(),
);
