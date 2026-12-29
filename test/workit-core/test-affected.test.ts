import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gateCheckNames, loadCheckConfig } from "@/packages/workit-core/src/check-config";
import {
  classifyChangedFiles,
  detectAffectedRunner,
  planTestAffected,
} from "@/packages/workit-core/src/test-affected";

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

const initGitRepo = (files: Record<string, string>): { dir: string; baseSha: string } => {
  const dir = makeTempDir("wk-affected-core-");
  git(dir, "init", "-q", "-b", "main");
  writeFiles(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "chore: initial commit");
  const baseSha = git(dir, "rev-parse", "HEAD");
  return { dir, baseSha };
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("detectAffectedRunner", () => {
  test("Given package.json with vitest in devDependencies, Then auto-detects vitest", () => {
    const dir = makeTempDir("wk-detect-vitest-");
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "acme-app",
        devDependencies: { vitest: "^3.0.0" },
        scripts: { test: "vitest" },
      }),
    });
    const detected = detectAffectedRunner(dir);
    expect(detected.runner).toBe("vitest");
    expect(detected.fullCommand).toEqual(["vitest", "run"]);
  });

  test("Given package.json with jest in scripts.test, Then auto-detects jest even when vitest is also installed", () => {
    const dir = makeTempDir("wk-detect-jest-");
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "acme-app",
        devDependencies: { jest: "^29.0.0", vitest: "^3.0.0" },
        scripts: { test: "jest" },
      }),
    });
    const detected = detectAffectedRunner(dir);
    expect(detected.runner).toBe("jest");
    expect(detected.source).toBe("package.json scripts.test");
    expect(detected.fullCommand).toEqual(["jest"]);
  });

  test("Given package.json with a custom scripts.test flags/env, Then full fallback preserves the package script", () => {
    const dir = makeTempDir("wk-detect-custom-script-");
    writeFiles(dir, {
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "package.json": JSON.stringify({
        name: "acme-app",
        devDependencies: { vitest: "^3.0.0" },
        scripts: { test: "NODE_ENV=test vitest run --project unit" },
      }),
    });
    const detected = detectAffectedRunner(dir);
    expect(detected.runner).toBe("vitest");
    expect(detected.fullCommand).toEqual(["pnpm", "run", "test"]);
  });

  test("Given a repo with jest.config.cjs and no scripts.test, Then detects jest from the config file", () => {
    const dir = makeTempDir("wk-detect-jest-cfg-");
    writeFiles(dir, {
      "package.json": JSON.stringify({ name: "acme-app" }),
      "jest.config.cjs": "module.exports = {};\n",
    });
    const detected = detectAffectedRunner(dir);
    expect(detected.runner).toBe("jest");
    expect(detected.source).toBe("jest.config.cjs");
    expect(detected.fullCommand).toEqual(["jest"]);
  });

  test("Given a Bun repo with bun.lock and bun test script, Then auto-detects bun", () => {
    const dir = makeTempDir("wk-detect-bun-");
    writeFiles(dir, {
      "bun.lock": "{}\n",
      "package.json": JSON.stringify({
        name: "acme-bun",
        scripts: { test: "bun test" },
      }),
    });
    const detected = detectAffectedRunner(dir);
    expect(detected.runner).toBe("bun");
    expect(detected.fullCommand).toEqual(["bun", "test"]);
  });

  test("Given an unsupported runner like mocha in scripts.test, Then runner is null with npm run test fallback", () => {
    const dir = makeTempDir("wk-detect-mocha-");
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "acme-mocha",
        scripts: { test: "mocha" },
      }),
    });
    const detected = detectAffectedRunner(dir);
    expect(detected.runner).toBeNull();
    expect(detected.fullCommand).toEqual(["npm", "run", "test"]);
    expect(detected.unsupportedLabel).toContain("mocha");
  });

  test("Given an explicit runner choice, Then overrides auto-detection", () => {
    const dir = makeTempDir("wk-detect-explicit-");
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "acme-app",
        scripts: { test: "mocha" },
      }),
    });
    const detected = detectAffectedRunner(dir, "vitest");
    expect(detected.runner).toBe("vitest");
    expect(detected.source).toBe("explicit --runner vitest");
    expect(detected.fullCommand).toEqual(["vitest", "run"]);
  });

  test("Given checks.test or scripts.test invoking workit test-affected, Then rejects self-invocation for fullCommand", () => {
    const withVitest = makeTempDir("wk-detect-self-vitest-");
    writeFiles(withVitest, {
      "package.json": JSON.stringify({
        name: "acme-self",
        devDependencies: { vitest: "^3.0.0" },
        scripts: { test: "workit test-affected" },
      }),
      ".workit/checks.json": JSON.stringify({
        checks: { test: ["workit", "test-affected"] },
      }),
    });
    const vitestDetected = detectAffectedRunner(withVitest);
    expect(vitestDetected.runner).toBe("vitest");
    expect(vitestDetected.fullCommand).toEqual(["vitest", "run"]);

    const withoutRunner = makeTempDir("wk-detect-self-none-");
    writeFiles(withoutRunner, {
      "package.json": JSON.stringify({
        name: "acme-self-none",
        scripts: { test: "npx @workit-dev/cli test-affected" },
      }),
    });
    const noneDetected = detectAffectedRunner(withoutRunner);
    expect(noneDetected.runner).toBeNull();
    expect(noneDetected.fullCommand).toBeNull();
  });

  test("Given an explicit unsupported scripts.test like mocha even with vitest in devDependencies, Then does not fall through to vitest", () => {
    const dir = makeTempDir("wk-detect-mocha-with-vitest-");
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "acme-mocha-vitest",
        devDependencies: { vitest: "^3.0.0", mocha: "^10.0.0" },
        scripts: { test: "mocha" },
      }),
    });
    const detected = detectAffectedRunner(dir);
    expect(detected.runner).toBeNull();
    expect(detected.fullCommand).toEqual(["npm", "run", "test"]);
    expect(detected.unsupportedLabel).toContain("mocha");
  });

  test("Given scripts.test invoking multiple supported runners (vitest run && jest), Then treats it as ambiguous and falls back to full suite", () => {
    const dir = makeTempDir("wk-detect-multi-runner-");
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "acme-multi",
        devDependencies: { vitest: "^3.0.0", jest: "^29.0.0" },
        scripts: { test: "vitest run && jest" },
      }),
    });
    const detected = detectAffectedRunner(dir);
    expect(detected.runner).toBeNull();
    expect(detected.fullCommand).toEqual(["npm", "run", "test"]);
    expect(detected.unsupportedLabel).toContain("ambiguous");
  });

  test("Given a task wrapper or placeholder scripts.test with vitest/jest in devDependencies, Then falls through to detect the runner", () => {
    const turboDir = makeTempDir("wk-detect-turbo-");
    writeFiles(turboDir, {
      "package.json": JSON.stringify({
        name: "acme-turbo",
        devDependencies: { vitest: "^3.0.0" },
        scripts: { test: "turbo run test" },
      }),
    });
    const turboDetected = detectAffectedRunner(turboDir);
    expect(turboDetected.runner).toBe("vitest");
    expect(turboDetected.fullCommand).toEqual(["npm", "run", "test"]);

    const placeholderDir = makeTempDir("wk-detect-placeholder-");
    writeFiles(placeholderDir, {
      "package.json": JSON.stringify({
        name: "acme-placeholder",
        devDependencies: { jest: "^29.0.0" },
        scripts: { test: 'echo "Error: no test specified" && exit 1' },
      }),
    });
    const placeholderDetected = detectAffectedRunner(placeholderDir);
    expect(placeholderDetected.runner).toBe("jest");
  });
});

describe("classifyChangedFiles", () => {
  test("Given source and test module edits, Then classifies them as mappable without false positives on vitest.test.ts", () => {
    const result = classifyChangedFiles([
      { path: "src/math.ts", status: "modified" },
      { path: "src/components/Card.vue", status: "added" },
      { path: "test/vitest.test.ts", status: "modified" },
      { path: "test/obsolete.test.ts", status: "deleted" },
    ]);
    expect(result.mappable).toEqual([
      "src/components/Card.vue",
      "src/math.ts",
      "test/vitest.test.ts",
    ]);
    expect(result.unmappable).toEqual([]);
    expect(result.ignored).toEqual(["test/obsolete.test.ts"]);
  });

  test("Given docs-only changes, Then ignores them with zero mappable and zero unmappable files", () => {
    const result = classifyChangedFiles([
      { path: "README.md", status: "modified" },
      { path: "docs/guide.md", status: "added" },
      { path: "docs/diagram.png", status: "added" },
      { path: "CHANGELOG.md", status: "modified" },
      { path: ".github/PULL_REQUEST_TEMPLATE.md", status: "modified" },
    ]);
    expect(result.mappable).toEqual([]);
    expect(result.unmappable).toEqual([]);
    expect(result.ignored).toEqual([
      ".github/PULL_REQUEST_TEMPLATE.md",
      "CHANGELOG.md",
      "README.md",
      "docs/diagram.png",
      "docs/guide.md",
    ]);
  });

  test("Given .mdx, .svg, fixture .txt, and non-doc .md files, Then classifies them as unmappable instead of ignoring them", () => {
    const result = classifyChangedFiles([
      { path: "test/fixtures/expected.txt", status: "modified" },
      { path: "src/prompts/review.md", status: "modified" },
      { path: "src/pages/Guide.mdx", status: "modified" },
      { path: "src/icons/logo.svg", status: "modified" },
    ]);
    expect(result.ignored).toEqual([]);
    expect(result.mappable).toEqual([]);
    expect(result.unmappable.map((entry) => entry.path)).toEqual([
      "test/fixtures/expected.txt",
      "src/prompts/review.md",
      "src/pages/Guide.mdx",
      "src/icons/logo.svg",
    ]);
  });

  test("Given unmappable config, manifest, env, setup, mock, deleted source, or data files, Then names each with its reason", () => {
    const customSetup = new Set(["test/custom-env.ts"]);
    const result = classifyChangedFiles(
      [
        { path: "package.json", status: "modified" },
        { path: "pnpm-lock.yaml", status: "modified" },
        { path: "tsconfig.json", status: "modified" },
        { path: "vitest.config.ts", status: "modified" },
        { path: "jest.config.js", status: "modified" },
        { path: ".env.test", status: "modified" },
        { path: "src/setupTests.ts", status: "modified" },
        { path: "__mocks__/fs.ts", status: "modified" },
        { path: "test/custom-env.ts", status: "modified" },
        { path: "src/removed.ts", status: "deleted" },
        { path: "fixtures/users.json", status: "modified" },
      ],
      customSetup,
    );
    expect(result.mappable).toEqual([]);
    expect(result.unmappable).toEqual([
      { path: "package.json", reason: "package.json is a package manifest or lockfile" },
      { path: "pnpm-lock.yaml", reason: "pnpm-lock.yaml is a package manifest or lockfile" },
      { path: "tsconfig.json", reason: "tsconfig.json is a build or compiler config" },
      { path: "vitest.config.ts", reason: "vitest.config.ts is a test runner config" },
      { path: "jest.config.js", reason: "jest.config.js is a test runner config" },
      { path: ".env.test", reason: ".env.test is an environment file" },
      {
        path: "src/setupTests.ts",
        reason: "src/setupTests.ts is a shared test setup or global mock file",
      },
      {
        path: "__mocks__/fs.ts",
        reason: "__mocks__/fs.ts is a shared test setup or global mock file",
      },
      {
        path: "test/custom-env.ts",
        reason: "test/custom-env.ts is a shared test setup or global mock file",
      },
      { path: "src/removed.ts", reason: "src/removed.ts was deleted" },
      {
        path: "fixtures/users.json",
        reason: "fixtures/users.json is not a mappable source module",
      },
    ]);
  });
});

describe("planTestAffected", () => {
  test("Given a Vitest repo with a branch commit and uncommitted edits, Then selects only changed modules for vitest related", () => {
    const { dir } = initGitRepo({
      "package.json": JSON.stringify({
        name: "acme-vitest",
        devDependencies: { vitest: "^3.0.0" },
        scripts: { test: "vitest run" },
      }),
      "src/math.ts": "export const add = (a: number, b: number) => a + b;\n",
      "src/strings.ts": "export const upper = (s: string) => s.toUpperCase();\n",
    });

    git(dir, "checkout", "-q", "-b", "feature/math");
    writeFiles(dir, {
      "src/math.ts": "export const add = (a: number, b: number) => a + b + 0;\n",
    });
    git(dir, "add", "src/math.ts");
    git(dir, "commit", "-q", "-m", "feat: touch math");
    // Uncommitted working-tree edit + untracked module
    writeFiles(dir, {
      "src/strings.ts": "export const upper = (s: string) => s.trim().toUpperCase();\n",
      "src/new-mod.ts": "export const ok = true;\n",
    });

    const res = planTestAffected(dir);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.mode).toBe("affected");
    expect(res.plan.runner).toBe("vitest");
    expect(res.plan.mappableFiles).toEqual(["src/math.ts", "src/new-mod.ts", "src/strings.ts"]);
    expect(res.plan.argv).toEqual([
      "vitest",
      "related",
      "src/math.ts",
      "src/new-mod.ts",
      "src/strings.ts",
      "--run",
      "--passWithNoTests",
    ]);
  });

  test("Given a Jest repo with one changed module, Then builds jest --findRelatedTests argv", () => {
    const { dir } = initGitRepo({
      "package.json": JSON.stringify({
        name: "acme-jest",
        devDependencies: { jest: "^29.0.0" },
        scripts: { test: "jest" },
      }),
      "src/calc.ts": "export const mul = (a: number, b: number) => a * b;\n",
    });
    writeFiles(dir, {
      "src/calc.ts": "export const mul = (a: number, b: number) => a * b * 1;\n",
    });

    const res = planTestAffected(dir);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.mode).toBe("affected");
    expect(res.plan.runner).toBe("jest");
    expect(res.plan.argv).toEqual([
      "jest",
      "--findRelatedTests",
      "src/calc.ts",
      "--passWithNoTests",
    ]);
  });

  test("Given a package.json change in a repo with .workit/checks.json, Then falls back to the configured full test check and explains why", () => {
    const { dir } = initGitRepo({
      "package.json": JSON.stringify({
        name: "acme-vitest",
        devDependencies: { vitest: "^3.0.0" },
        scripts: { test: "vitest run" },
      }),
      ".workit/checks.json": JSON.stringify({
        checks: {
          test: ["pnpm", "run", "test:full"],
          "test-affected": ["workit", "test-affected"],
        },
      }),
      "src/math.ts": "export const x = 1;\n",
    });
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "acme-vitest",
        version: "1.0.1",
        devDependencies: { vitest: "^3.0.0" },
        scripts: { test: "vitest run" },
      }),
    });

    const res = planTestAffected(dir);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.mode).toBe("full");
    expect(res.plan.reason).toContain("package.json is a package manifest or lockfile");
    expect(res.plan.argv).toEqual(["pnpm", "run", "test:full"]);

    // Verify full-tier gate evidence is untouched: gates.testing still binds to ["test"].
    const config = loadCheckConfig(dir);
    expect(gateCheckNames(config, "testing")).toEqual(["test"]);
  });

  test("Given an inline package.json jest.setupFilesAfterEnv edit, Then falls back to full suite naming that setup file", () => {
    const { dir } = initGitRepo({
      "package.json": JSON.stringify({
        name: "acme-jest",
        devDependencies: { jest: "^29.0.0" },
        jest: { setupFilesAfterEnv: ["<rootDir>/test/helpers/boot.ts"] },
      }),
      "test/helpers/boot.ts": "globalThis.__booted = true;\n",
    });
    writeFiles(dir, {
      "test/helpers/boot.ts": "globalThis.__booted = 2;\n",
    });

    const res = planTestAffected(dir);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.mode).toBe("full");
    expect(res.plan.reason).toContain(
      "test/helpers/boot.ts is a shared test setup or global mock file",
    );
    expect(res.plan.argv).toEqual(["jest"]);
  });

  test("Given a README-only edit, Then selects mode none with zero affected tests and null argv", () => {
    const { dir } = initGitRepo({
      "package.json": JSON.stringify({
        name: "acme-vitest",
        devDependencies: { vitest: "^3.0.0" },
      }),
      "README.md": "# Hello\n",
    });
    writeFiles(dir, { "README.md": "# Hello world\n" });

    const res = planTestAffected(dir);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.mode).toBe("none");
    expect(res.plan.reason).toContain("README.md");
    expect(res.plan.argv).toBeNull();
  });

  test("Given an unsupported runner with a changed source file, Then falls back to full suite and states why", () => {
    const { dir } = initGitRepo({
      "package.json": JSON.stringify({
        name: "acme-mocha",
        scripts: { test: "mocha" },
      }),
      "src/app.js": "export const x = 1;\n",
    });
    writeFiles(dir, { "src/app.js": "export const x = 2;\n" });

    const res = planTestAffected(dir);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.mode).toBe("full");
    expect(res.plan.runner).toBeNull();
    expect(res.plan.reason).toContain("mocha");
    expect(res.plan.argv).toEqual(["npm", "run", "test"]);
  });

  test("Given an explicit invalid --base ref, Then returns invalid_input", () => {
    const { dir } = initGitRepo({
      "package.json": JSON.stringify({
        name: "acme-vitest",
        devDependencies: { vitest: "^3.0.0" },
      }),
    });

    const res = planTestAffected(dir, { base: "refs/heads/does-not-exist" });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("invalid_input");
    expect(res.error).toContain("does-not-exist");
  });

  test("Given a file starting with a dash, Then prefixes ./ so the runner never parses it as a flag", () => {
    const { dir } = initGitRepo({
      "package.json": JSON.stringify({
        name: "acme-vitest",
        devDependencies: { vitest: "^3.0.0" },
      }),
    });
    writeFiles(dir, { "-leading-dash.ts": "export const v = 1;\n" });

    const res = planTestAffected(dir);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.mode).toBe("affected");
    expect(res.plan.argv).toEqual([
      "vitest",
      "related",
      "./-leading-dash.ts",
      "--run",
      "--passWithNoTests",
    ]);
  });

  test("Given an unrelated history where merge-base with default base fails, Then falls back to full suite instead of silently reporting none", () => {
    const { dir } = initGitRepo({
      "package.json": JSON.stringify({
        name: "acme-vitest",
        devDependencies: { vitest: "^3.0.0" },
        scripts: { test: "vitest run" },
      }),
      "src/a.ts": "export const a = 1;\n",
    });
    git(dir, "checkout", "--orphan", "unrelated");
    writeFiles(dir, { "src/a.ts": "export const a = 2;\n" });
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "chore: orphan root");

    const res = planTestAffected(dir);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.mode).toBe("full");
    expect(res.plan.reason).toContain("no merge base");
    expect(res.plan.argv).toEqual(["vitest", "run"]);
  });

  test("Given many changed modules exceeding the command-line length cap, Then falls back to full suite and states why", () => {
    const { dir } = initGitRepo({
      "package.json": JSON.stringify({
        name: "acme-vitest",
        devDependencies: { vitest: "^3.0.0" },
      }),
    });
    const many: Record<string, string> = {};
    for (let index = 0; index < 120; index += 1) {
      many[`src/modules/feature-area-${String(index).padStart(3, "0")}/component.ts`] =
        `export const n = ${index};\n`;
    }
    writeFiles(dir, many);

    const res = planTestAffected(dir, { platform: "win32" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.mode).toBe("full");
    expect(res.plan.reason).toContain("command-line limit");
    expect(res.plan.argv).toEqual(["vitest", "run"]);
  });

  test("Given npm run test full fallback with extraArgs, Then inserts -- before passthrough flags", () => {
    const { dir } = initGitRepo({
      "package.json": JSON.stringify({
        name: "acme-mocha",
        scripts: { test: "mocha" },
      }),
      "src/app.js": "export const x = 1;\n",
    });
    writeFiles(dir, { "src/app.js": "export const x = 2;\n" });

    const res = planTestAffected(dir, { extraArgs: ["--bail"] });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.mode).toBe("full");
    expect(res.plan.argv).toEqual(["npm", "run", "test", "--", "--bail"]);
  });
});
