import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RELEASE_PACKAGES } from "@/packages/workit-core/scripts/analyze-release-scope";
import { PROGRAM_TARGETS, programPackage } from "@/packages/workit-core/src/core/program-bin.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ADAPTERS = RELEASE_PACKAGES.filter((pkg) => pkg !== "workit-core");

const core = (dir: string) =>
  JSON.parse(readFileSync(path.join(dir, "packages/workit-core/package.json"), "utf8"));

test("rewrite-workspace-deps.ts: workspace:* → ^<core version> in all platform packages", () => {
  const sandbox = mkdtempSync(path.join(os.tmpdir(), "wf-rewrite-"));
  for (const pkg of RELEASE_PACKAGES) {
    mkdirSync(path.join(sandbox, "packages", pkg), { recursive: true });
    cpSync(
      path.join(repoRoot, `packages/${pkg}/package.json`),
      path.join(sandbox, `packages/${pkg}/package.json`),
    );
  }
  mkdirSync(path.join(sandbox, "packages/workit-codex/.codex-plugin"), { recursive: true });
  cpSync(
    path.join(repoRoot, "packages/workit-codex/.codex-plugin/plugin.json"),
    path.join(sandbox, "packages/workit-codex/.codex-plugin/plugin.json"),
  );
  mkdirSync(path.join(sandbox, "packages/workit-claude-code/.claude-plugin"), { recursive: true });
  cpSync(
    path.join(repoRoot, "packages/workit-claude-code/.claude-plugin/plugin.json"),
    path.join(sandbox, "packages/workit-claude-code/.claude-plugin/plugin.json"),
  );
  cpSync(
    path.join(repoRoot, "packages/workit-antigravity/plugin.json"),
    path.join(sandbox, "packages/workit-antigravity/plugin.json"),
  );
  const script = path.join(repoRoot, "packages/workit-core/scripts/rewrite-workspace-deps.ts");
  const run = spawnSync("bun", [script, sandbox], { encoding: "utf8" });
  expect(run.status, run.stderr).toBe(0);

  const version = core(sandbox).version;
  for (const pkg of ADAPTERS) {
    const data = JSON.parse(
      readFileSync(path.join(sandbox, `packages/${pkg}/package.json`), "utf8"),
    );
    for (const name of Object.keys(data.dependencies ?? {})) {
      if (name.startsWith("@workit-dev/")) {
        expect(data.dependencies[name]).toBe(`^${version}`);
      }
    }
    expect(JSON.stringify(data)).not.toContain("workspace:*");
  }
  expect(JSON.stringify(core(sandbox))).not.toContain("workspace:*");
  for (const manifest of [
    "workit-claude-code/.claude-plugin/plugin.json",
    "workit-antigravity/plugin.json",
  ]) {
    const plugin = JSON.parse(readFileSync(path.join(sandbox, "packages", manifest), "utf8"));
    expect(plugin.version, manifest).toBe(version);
  }
});

test("rewrite-workspace-deps.ts: every prepared adapter dependency equals the prepared core version even when pinned", () => {
  const sandbox = mkdtempSync(path.join(os.tmpdir(), "wf-rewrite-pinned-"));
  try {
    const coreData = JSON.parse(
      readFileSync(path.join(repoRoot, "packages/workit-core/package.json"), "utf8"),
    );
    coreData.version = "0.4.0";
    for (const pkg of RELEASE_PACKAGES) {
      const file = path.join(sandbox, `packages/${pkg}/package.json`);
      const data = JSON.parse(
        readFileSync(path.join(repoRoot, `packages/${pkg}/package.json`), "utf8"),
      );
      if (pkg === "workit-core") {
        data.version = coreData.version;
      } else {
        for (const name of Object.keys(data.dependencies ?? {})) {
          if (name.startsWith("@workit-dev/")) data.dependencies[name] = "^0.3.0";
        }
      }
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
    }
    mkdirSync(path.join(sandbox, "packages/workit-codex/.codex-plugin"), { recursive: true });
    writeFileSync(
      path.join(sandbox, "packages/workit-codex/.codex-plugin/plugin.json"),
      `${JSON.stringify({ version: "0.4.0" }, null, 2)}\n`,
    );
    mkdirSync(path.join(sandbox, "packages/workit-claude-code/.claude-plugin"), {
      recursive: true,
    });
    writeFileSync(
      path.join(sandbox, "packages/workit-claude-code/.claude-plugin/plugin.json"),
      `${JSON.stringify({ version: "0.4.0" }, null, 2)}\n`,
    );
    writeFileSync(
      path.join(sandbox, "packages/workit-antigravity/plugin.json"),
      `${JSON.stringify({ version: "0.4.0" }, null, 2)}\n`,
    );
    const script = path.join(repoRoot, "packages/workit-core/scripts/rewrite-workspace-deps.ts");
    const run = spawnSync("bun", [script, sandbox], { encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    for (const pkg of ADAPTERS) {
      const data = JSON.parse(
        readFileSync(path.join(sandbox, `packages/${pkg}/package.json`), "utf8"),
      );
      for (const name of Object.keys(data.dependencies ?? {})) {
        if (name.startsWith("@workit-dev/")) {
          expect(data.dependencies[name]).toBe(`^${coreData.version}`);
        }
      }
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("rewrite-workspace-deps.ts: repo package.jsons keep workspace:* for dev (script runs on sandbox only)", () => {
  for (const pkg of ADAPTERS) {
    const data = JSON.parse(
      readFileSync(path.join(repoRoot, `packages/${pkg}/package.json`), "utf8"),
    );
    for (const name of Object.keys(data.dependencies ?? {})) {
      if (name === "@workit-dev/core") {
        expect(data.dependencies[name]).toBe("workspace:*");
      }
    }
  }
});

test("rewrite-workspace-deps.ts: pins every internal @workit-dev dependency including CLI adapter deps", () => {
  const sandbox = mkdtempSync(path.join(os.tmpdir(), "wf-rewrite-closure-"));
  try {
    for (const pkg of RELEASE_PACKAGES) {
      const file = path.join(sandbox, `packages/${pkg}/package.json`);
      const data = JSON.parse(
        readFileSync(path.join(repoRoot, `packages/${pkg}/package.json`), "utf8"),
      );
      if (pkg === "workit-cli") {
        data.dependencies["@workit-dev/opencode"] = "workspace:*";
      }
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
    }
    mkdirSync(path.join(sandbox, "packages/workit-codex/.codex-plugin"), { recursive: true });
    cpSync(
      path.join(repoRoot, "packages/workit-codex/.codex-plugin/plugin.json"),
      path.join(sandbox, "packages/workit-codex/.codex-plugin/plugin.json"),
    );
    mkdirSync(path.join(sandbox, "packages/workit-claude-code/.claude-plugin"), {
      recursive: true,
    });
    cpSync(
      path.join(repoRoot, "packages/workit-claude-code/.claude-plugin/plugin.json"),
      path.join(sandbox, "packages/workit-claude-code/.claude-plugin/plugin.json"),
    );
    cpSync(
      path.join(repoRoot, "packages/workit-antigravity/plugin.json"),
      path.join(sandbox, "packages/workit-antigravity/plugin.json"),
    );
    const script = path.join(repoRoot, "packages/workit-core/scripts/rewrite-workspace-deps.ts");
    const run = spawnSync("bun", [script, sandbox], { encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);

    const cli = JSON.parse(
      readFileSync(path.join(sandbox, "packages/workit-cli/package.json"), "utf8"),
    );
    const version = core(sandbox).version;
    for (const name of Object.keys(cli.dependencies ?? {})) {
      if (name.startsWith("@workit-dev/")) {
        expect(cli.dependencies[name], name).toBe(`^${version}`);
      }
    }
    expect(JSON.stringify(cli)).not.toContain("workspace:*");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("rewrite-workspace-deps.ts: stamps exact @workit-dev/native-* optionalDependencies on CLI only when WORKIT_NATIVE_RELEASE_DIR is set", () => {
  const EXPECTED_NATIVE_PACKAGES = [
    "@workit-dev/native-linux-x64",
    "@workit-dev/native-linux-arm64",
    "@workit-dev/native-darwin-arm64",
    "@workit-dev/native-darwin-x64",
    "@workit-dev/native-win32-x64",
    "@workit-dev/native-win32-arm64",
  ] as const;

  // Committed workit-cli/package.json on main must stay free of unpublished native deps.
  const repoCli = JSON.parse(
    readFileSync(path.join(repoRoot, "packages/workit-cli/package.json"), "utf8"),
  ) as { optionalDependencies?: Record<string, string> };
  expect(JSON.stringify(repoCli)).not.toContain("@workit-dev/program-");
  for (const name of EXPECTED_NATIVE_PACKAGES) {
    expect(repoCli.optionalDependencies?.[name]).toBeUndefined();
  }

  const sandbox = mkdtempSync(path.join(os.tmpdir(), "wf-rewrite-native-"));
  try {
    for (const pkg of RELEASE_PACKAGES) {
      mkdirSync(path.join(sandbox, "packages", pkg), { recursive: true });
      cpSync(
        path.join(repoRoot, `packages/${pkg}/package.json`),
        path.join(sandbox, `packages/${pkg}/package.json`),
      );
    }
    mkdirSync(path.join(sandbox, "packages/workit-codex/.codex-plugin"), { recursive: true });
    cpSync(
      path.join(repoRoot, "packages/workit-codex/.codex-plugin/plugin.json"),
      path.join(sandbox, "packages/workit-codex/.codex-plugin/plugin.json"),
    );
    mkdirSync(path.join(sandbox, "packages/workit-claude-code/.claude-plugin"), {
      recursive: true,
    });
    cpSync(
      path.join(repoRoot, "packages/workit-claude-code/.claude-plugin/plugin.json"),
      path.join(sandbox, "packages/workit-claude-code/.claude-plugin/plugin.json"),
    );
    cpSync(
      path.join(repoRoot, "packages/workit-antigravity/plugin.json"),
      path.join(sandbox, "packages/workit-antigravity/plugin.json"),
    );

    const script = path.join(repoRoot, "packages/workit-core/scripts/rewrite-workspace-deps.ts");
    const envWithoutNative: NodeJS.ProcessEnv = { ...process.env, PATH: process.env.PATH ?? "" };
    delete envWithoutNative.WORKIT_NATIVE_RELEASE_DIR;

    const withoutNative = spawnSync("bun", [script, sandbox], {
      encoding: "utf8",
      timeout: 30_000,
      env: envWithoutNative,
    });
    expect(withoutNative.status, withoutNative.stderr).toBe(0);
    const cliUnstamped = JSON.parse(
      readFileSync(path.join(sandbox, "packages/workit-cli/package.json"), "utf8"),
    ) as { optionalDependencies?: Record<string, string> };
    expect(cliUnstamped.optionalDependencies).toBeUndefined();

    // Now simulate release checkout with bumped core version and WORKIT_NATIVE_RELEASE_DIR set.
    const coreFile = path.join(sandbox, "packages/workit-core/package.json");
    const coreJson = JSON.parse(readFileSync(coreFile, "utf8")) as { version: string };
    coreJson.version = "5.2.0";
    writeFileSync(coreFile, `${JSON.stringify(coreJson, null, 2)}\n`);

    const withNative = spawnSync("bun", [script, sandbox], {
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...envWithoutNative,
        PATH: process.env.PATH ?? "",
        WORKIT_NATIVE_RELEASE_DIR: path.join(sandbox, ".native-release"),
      },
    });
    expect(withNative.status, withNative.stderr).toBe(0);

    const cliStamped = JSON.parse(
      readFileSync(path.join(sandbox, "packages/workit-cli/package.json"), "utf8"),
    ) as { optionalDependencies?: Record<string, string> };
    expect(cliStamped.optionalDependencies).toEqual({
      "@workit-dev/native-linux-x64": "5.2.0",
      "@workit-dev/native-linux-arm64": "5.2.0",
      "@workit-dev/native-darwin-arm64": "5.2.0",
      "@workit-dev/native-darwin-x64": "5.2.0",
      "@workit-dev/native-win32-x64": "5.2.0",
      "@workit-dev/native-win32-arm64": "5.2.0",
      ...Object.fromEntries(PROGRAM_TARGETS.map((target) => [programPackage(target), "5.2.0"])),
    });

    // Non-CLI adapters stay free of native optionalDependencies.
    for (const pkg of ADAPTERS.filter((p) => p !== "workit-cli")) {
      const other = JSON.parse(
        readFileSync(path.join(sandbox, `packages/${pkg}/package.json`), "utf8"),
      ) as { optionalDependencies?: Record<string, string> };
      expect(other.optionalDependencies, pkg).toBeUndefined();
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
