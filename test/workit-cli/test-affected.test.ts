import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
};

const writeFiles = (root: string, files: Record<string, string>): void => {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
};

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync(
    "git",
    ["-c", "user.email=alice@example.com", "-c", "user.name=Alice", ...args],
    { cwd, encoding: "utf8", timeout: 15_000 },
  );
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
};

/** Install a cross-platform stub binary in `<repo>/node_modules/.bin/<name>` that logs its argv as JSON. */
const installRunnerStub = (repo: string, name: string, logFile: string, exitCode = 0): void => {
  const binDir = path.join(repo, "node_modules", ".bin");
  fs.mkdirSync(binDir, { recursive: true });
  const scriptPath = path.join(binDir, `${name}-stub.mjs`);
  fs.writeFileSync(
    scriptPath,
    [
      'import fs from "node:fs";',
      `const logFile = ${JSON.stringify(logFile)};`,
      `const pathKeys = Object.keys(process.env).filter((k) => k.toUpperCase() === "PATH");`,
      `const entry = { argv: process.argv.slice(2), cwd: process.cwd(), active: process.env.WORKIT_TEST_AFFECTED_ACTIVE ?? null, pathKeys, pathValue: process.env.PATH ?? "" };`,
      `fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");`,
      `console.log("${name}-stub ran: " + process.argv.slice(2).join(" "));`,
      `process.exit(${exitCode});`,
    ].join("\n"),
    "utf8",
  );
  if (process.platform === "win32") {
    const cmdPath = path.join(binDir, `${name}.cmd`);
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
  } else {
    const binPath = path.join(binDir, name);
    fs.writeFileSync(
      binPath,
      `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
      "utf8",
    );
    fs.chmodSync(binPath, 0o755);
  }
};

const runCli = async (cwd: string, argv: string[], extraEnv: Record<string, string> = {}) => {
  const home = makeTempDir("wk-cli-home-");
  let stdout = "";
  let stderr = "";
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    WORKIT_CONFIG: path.join(home, ".config", "workit"),
    WORKIT_STATE_DIR: path.join(home, ".local", "state", "workit"),
    WORKIT_SESSION_ID: "test-affected-cli-session",
    ...extraEnv,
  };
  delete env.WORKIT_WORKSPACE_ROOT;
  const code = await main(argv, {
    cwd,
    env,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr };
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("workit test-affected CLI", () => {
  test("Given a Vitest repo where one module changes, When workit test-affected runs, Then invokes vitest related with only that module", async () => {
    const repo = makeTempDir("wk-cli-vitest-");
    const logFile = path.join(repo, "stub-invocations.jsonl");
    git(repo, "init", "-q", "-b", "main");
    writeFiles(repo, {
      ".gitignore": "node_modules/\nstub-invocations.jsonl\n",
      "package.json": JSON.stringify({
        name: "acme-vitest",
        devDependencies: { vitest: "^3.0.0" },
        scripts: { test: "vitest run" },
      }),
      "src/math.ts": "export const add = (a: number, b: number) => a + b;\n",
      "src/other.ts": "export const noop = () => {};\n",
    });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "chore: seed");
    installRunnerStub(repo, "vitest", logFile);

    writeFiles(repo, {
      "src/math.ts": "export const add = (a: number, b: number) => a + b + 0;\n",
    });

    const result = await runCli(repo, ["test-affected"]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("test-affected (vitest):");
    expect(result.stdout).toContain("vitest related src/math.ts --run --passWithNoTests");

    const calls = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { argv: string[] });
    expect(calls).toHaveLength(1);
    expect(calls[0].argv).toEqual(["related", "src/math.ts", "--run", "--passWithNoTests"]);
  });

  test("Given a Vitest repo where vitest.config.ts changes, When workit test-affected runs, Then falls back to full vitest run and prints why", async () => {
    const repo = makeTempDir("wk-cli-vitest-full-");
    const logFile = path.join(repo, "stub-invocations.jsonl");
    git(repo, "init", "-q", "-b", "main");
    writeFiles(repo, {
      ".gitignore": "node_modules/\nstub-invocations.jsonl\n",
      "package.json": JSON.stringify({
        name: "acme-vitest",
        devDependencies: { vitest: "^3.0.0" },
      }),
      "vitest.config.ts": "export default {};\n",
      "src/math.ts": "export const add = (a: number, b: number) => a + b;\n",
    });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "chore: seed");
    installRunnerStub(repo, "vitest", logFile);

    writeFiles(repo, { "vitest.config.ts": "export default { test: { globals: true } };\n" });

    const result = await runCli(repo, ["test-affected"]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("running full test suite");
    expect(result.stdout).toContain("vitest.config.ts is a test runner config");

    const calls = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { argv: string[] });
    expect(calls).toHaveLength(1);
    expect(calls[0].argv).toEqual(["run"]);
  });

  test("Given a Jest repo with a committed branch change and an uncommitted edit, When workit test-affected runs, Then invokes jest --findRelatedTests for both files", async () => {
    const repo = makeTempDir("wk-cli-jest-");
    const logFile = path.join(repo, "stub-invocations.jsonl");
    git(repo, "init", "-q", "-b", "main");
    writeFiles(repo, {
      ".gitignore": "node_modules/\nstub-invocations.jsonl\n",
      "package.json": JSON.stringify({
        name: "acme-jest",
        devDependencies: { jest: "^29.0.0" },
        scripts: { test: "jest" },
      }),
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 2;\n",
    });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "chore: seed");
    git(repo, "checkout", "-q", "-b", "feature/jest-test");
    writeFiles(repo, { "src/a.ts": "export const a = 10;\n" });
    git(repo, "add", "src/a.ts");
    git(repo, "commit", "-q", "-m", "feat: update a");
    writeFiles(repo, { "src/b.ts": "export const b = 20;\n" });
    installRunnerStub(repo, "jest", logFile);

    const result = await runCli(repo, ["test-affected", "--json"]);
    expect(result.code, result.stderr).toBe(0);
    const envelope = JSON.parse(result.stdout);
    expect(envelope.ok).toBe(true);
    expect(envelope.data.runner).toBe("jest");
    expect(envelope.data.mode).toBe("affected");
    expect(envelope.data.ran).toBe(true);
    expect(envelope.data.argv).toEqual([
      "jest",
      "--findRelatedTests",
      "src/a.ts",
      "src/b.ts",
      "--passWithNoTests",
    ]);

    const calls = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { argv: string[] });
    expect(calls[0].argv).toEqual([
      "--findRelatedTests",
      "src/a.ts",
      "src/b.ts",
      "--passWithNoTests",
    ]);
  });

  test("Given a README-only edit, When workit test-affected runs, Then exits 0 with 0 affected tests and does not invoke the runner", async () => {
    const repo = makeTempDir("wk-cli-docs-");
    const logFile = path.join(repo, "stub-invocations.jsonl");
    git(repo, "init", "-q", "-b", "main");
    writeFiles(repo, {
      ".gitignore": "node_modules/\nstub-invocations.jsonl\n",
      "package.json": JSON.stringify({
        name: "acme-vitest",
        devDependencies: { vitest: "^3.0.0" },
      }),
      "README.md": "# Docs\n",
    });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "chore: seed");
    installRunnerStub(repo, "vitest", logFile);

    writeFiles(repo, { "README.md": "# Updated Docs\n" });

    const result = await runCli(repo, ["test-affected"]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("0 affected tests");
    expect(result.stdout).toContain("README.md");
    expect(fs.existsSync(logFile)).toBe(false);
  });

  test("Given a real Bun test repo, When one module changes then ONLY its importing test runs; when package.json changes then ALL tests run and output says why", async () => {
    const repo = makeTempDir("wk-cli-bun-real-");
    git(repo, "init", "-q", "-b", "main");
    writeFiles(repo, {
      "bun.lock": "{}\n",
      "package.json": JSON.stringify({
        name: "acme-bun-real",
        scripts: { test: "bun test" },
      }),
      "src/alpha.ts": "export const alpha = () => 'alpha';\n",
      "src/beta.ts": "export const beta = () => 'beta';\n",
      "test/alpha.test.ts":
        'import { expect, test } from "bun:test";\nimport { alpha } from "../src/alpha";\ntest("alpha returns alpha", () => { console.log("RAN_ALPHA"); expect(alpha()).toBe("alpha"); });\n',
      "test/beta.test.ts":
        'import { expect, test } from "bun:test";\nimport { beta } from "../src/beta";\ntest("beta returns beta", () => { console.log("RAN_BETA"); expect(beta()).toBe("beta"); });\n',
    });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "chore: seed");

    // 1. Change ONLY src/alpha.ts -> only alpha.test.ts runs!
    writeFiles(repo, { "src/alpha.ts": "export const alpha = () => 'alpha'; // touched\n" });
    const affectedRun = await runCli(repo, ["test-affected"]);
    expect(affectedRun.code, affectedRun.stderr).toBe(0);
    expect(affectedRun.stdout).toContain("RAN_ALPHA");
    expect(affectedRun.stdout).not.toContain("RAN_BETA");

    // 2. Also change package.json -> falls back to full suite (both alpha and beta run) and states why!
    writeFiles(repo, {
      "package.json": JSON.stringify({
        name: "acme-bun-real",
        version: "1.0.1",
        scripts: { test: "bun test" },
      }),
    });
    const fullRun = await runCli(repo, ["test-affected"]);
    expect(fullRun.code, fullRun.stderr).toBe(0);
    expect(fullRun.stdout).toContain("running full test suite");
    expect(fullRun.stdout).toContain("package.json is a package manifest or lockfile");
    expect(fullRun.stdout).toContain("RAN_ALPHA");
    expect(fullRun.stdout).toContain("RAN_BETA");
  });

  test("Given --dry-run, When workit test-affected runs, Then prints the plan without spawning the runner", async () => {
    const repo = makeTempDir("wk-cli-dry-");
    const logFile = path.join(repo, "stub-invocations.jsonl");
    git(repo, "init", "-q", "-b", "main");
    writeFiles(repo, {
      ".gitignore": "node_modules/\nstub-invocations.jsonl\n",
      "package.json": JSON.stringify({
        name: "acme-vitest",
        devDependencies: { vitest: "^3.0.0" },
      }),
      "src/app.ts": "export const app = 1;\n",
    });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "chore: seed");
    installRunnerStub(repo, "vitest", logFile);

    writeFiles(repo, { "src/app.ts": "export const app = 2;\n" });

    const result = await runCli(repo, ["test-affected", "--dry-run", "--json"]);
    expect(result.code, result.stderr).toBe(0);
    const envelope = JSON.parse(result.stdout);
    expect(envelope.ok).toBe(true);
    expect(envelope.data.dryRun).toBe(true);
    expect(envelope.data.ran).toBe(false);
    expect(envelope.data.argv).toEqual([
      "vitest",
      "related",
      "src/app.ts",
      "--run",
      "--passWithNoTests",
    ]);
    expect(fs.existsSync(logFile)).toBe(false);
  });

  test("Given a repo configuring test-affected in .workit/checks.json, When workit check test-affected runs, Then it executes cleanly and records check evidence", async () => {
    const repo = makeTempDir("wk-cli-check-integration-");
    git(repo, "init", "-q", "-b", "main");
    const cliMain = path.resolve(import.meta.dir, "../../packages/workit-cli/src/main.ts");
    writeFiles(repo, {
      "bun.lock": "{}\n",
      "package.json": JSON.stringify({
        name: "acme-configured",
        scripts: { test: "bun test" },
      }),
      ".workit/checks.json": JSON.stringify({
        checks: {
          test: ["bun", "test"],
          "test-affected": [process.execPath, cliMain, "test-affected"],
        },
      }),
      "src/one.ts": "export const one = 1;\n",
      "test/one.test.ts":
        'import { expect, test } from "bun:test";\nimport { one } from "../src/one";\ntest("one", () => expect(one).toBe(1));\n',
    });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "chore: seed");
    writeFiles(repo, { "src/one.ts": "export const one = 1; // edit\n" });

    const result = await runCli(repo, ["check", "test-affected", "--json"]);
    expect(result.code, result.stderr).toBe(0);
    const envelope = JSON.parse(result.stdout);
    expect(envelope.ok).toBe(true);
    expect(envelope.data.name).toBe("test-affected");
    expect(envelope.data.configured).toBe(true);
    expect(envelope.data.exitCode).toBe(0);
  });

  test("Given invalid options, Then returns exit 2 with usage error", async () => {
    const repo = makeTempDir("wk-cli-invalid-");
    const badRunner = await runCli(repo, ["test-affected", "--runner", "mocha"]);
    expect(badRunner.code).toBe(2);
    expect(badRunner.stderr).toContain("--runner must be one of: auto, vitest, jest, bun");

    const badFlag = await runCli(repo, ["test-affected", "--bogus"]);
    expect(badFlag.code).toBe(2);
    expect(badFlag.stderr).toContain("unknown option --bogus");
  });

  test("Given WORKIT_TEST_AFFECTED_ACTIVE=1 in env, When workit test-affected runs, Then fails immediately without recursing", async () => {
    const repo = makeTempDir("wk-cli-recursion-");
    const logFile = path.join(repo, "stub-invocations.jsonl");
    git(repo, "init", "-q", "-b", "main");
    writeFiles(repo, {
      ".gitignore": "node_modules/\nstub-invocations.jsonl\n",
      "package.json": JSON.stringify({
        name: "acme-vitest",
        devDependencies: { vitest: "^3.0.0" },
      }),
      "src/app.ts": "export const app = 1;\n",
    });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "chore: seed");
    installRunnerStub(repo, "vitest", logFile);
    writeFiles(repo, { "src/app.ts": "export const app = 2;\n" });

    const res = await runCli(repo, ["test-affected"], { WORKIT_TEST_AFFECTED_ACTIVE: "1" });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("recursive `workit test-affected` invocation detected");
    expect(fs.existsSync(logFile)).toBe(false);
  });

  test("Given a mixed-case Path env key, When workit test-affected spawns the runner, Then sets WORKIT_TEST_AFFECTED_ACTIVE=1 and deduplicates PATH", async () => {
    const repo = makeTempDir("wk-cli-path-dedupe-");
    const logFile = path.join(repo, "stub-invocations.jsonl");
    git(repo, "init", "-q", "-b", "main");
    writeFiles(repo, {
      ".gitignore": "node_modules/\nstub-invocations.jsonl\n",
      "package.json": JSON.stringify({
        name: "acme-vitest",
        devDependencies: { vitest: "^3.0.0" },
      }),
      "src/app.ts": "export const app = 1;\n",
    });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "chore: seed");
    installRunnerStub(repo, "vitest", logFile);
    writeFiles(repo, { "src/app.ts": "export const app = 2;\n" });

    const home = makeTempDir("wk-cli-path-home-");
    let stdout = "";
    let stderr = "";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: process.env.PATH ?? "",
      Path: process.env.PATH ?? "",
      HOME: home,
      USERPROFILE: home,
      WORKIT_CONFIG: path.join(home, ".config", "workit"),
      WORKIT_STATE_DIR: path.join(home, ".local", "state", "workit"),
      WORKIT_SESSION_ID: "test-affected-path-session",
    };
    delete env.WORKIT_WORKSPACE_ROOT;
    const code = await main(["test-affected"], {
      cwd: repo,
      env,
      stdout: (chunk) => {
        stdout += chunk;
      },
      stderr: (chunk) => {
        stderr += chunk;
      },
    });
    expect(code, `${stdout}\n${stderr}`).toBe(0);
    const calls = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as { active: string | null; pathKeys: string[]; pathValue: string },
      );
    expect(calls).toHaveLength(1);
    expect(calls[0].active).toBe("1");
    expect(calls[0].pathKeys).toEqual(["PATH"]);
    expect(calls[0].pathValue).toContain(path.join(repo, "node_modules", ".bin"));
  });
});
