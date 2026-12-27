import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { SLOW_TEST_TIMEOUT_MS } from "@/test/shared/helpers/packages";

// Every doctor run spawns git/node/host probes; on a loaded machine single
// tests measured past bun's 5 s default (2026-10-14). Windows keeps the 60 s
// scripts/test.ts gives this file.
setDefaultTimeout(process.platform === "win32" ? 60_000 : 20_000);
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  checkGithubIdentity,
  checkGitLabIdentity,
  githubHostFromRemote,
  githubIdentityFinding,
  gitlabIdentityFinding,
  runDoctor,
  type DoctorCheck,
  type DoctorReport,
} from "@/packages/workit-cli/src/admin/doctor";
import { OPENCODE_NPM_PIN } from "@/packages/workit-cli/src/admin/registration";
import { SUPPORT_MATRIX } from "@/packages/workit-core/src/core/support-matrix";
import { readVcsConfig } from "@/packages/workit-core/src/core/vcs-config";
import { readSetupState } from "@/packages/workit-cli/src/admin/setup-state";
import { readWorkspacesResult } from "@/packages/workit-core/src/core/workspaces";
import { binDirWithRuntimes, makeDoctorFixture } from "@/test/shared/helpers/doctor-fixture";

// The offline doctor engine (DG-07/DG-08, CA-09): one fixture tree, one broken
// surface at a time, assert the typed check + nonzero exitCode, then repair the
// fixture and assert it clears.

const check = (report: DoctorReport, id: string): DoctorCheck =>
  report.checks.find((c) => c.id === id)!;

const fixture = makeDoctorFixture();

const run = (overrides: { env?: NodeJS.ProcessEnv; cwd?: string } = {}) =>
  runDoctor({
    host: "cli",
    home: fixture.home,
    configDir: fixture.configDir,
    stateDir: fixture.stateDir,
    dev: fixture.dev,
    cwd: overrides.cwd ?? fixture.cwd,
    env: overrides.env,
  });

// Installer mode (DG-09/AR-11): the installers enforce an explicit required set
// — selected-host runtime/assets/launcher/registration, malformed config, and
// required utilities — while optional parity checks may downgrade to warnings.
const runInstaller = (overrides: { env?: NodeJS.ProcessEnv; cwd?: string } = {}) =>
  runDoctor({
    host: "cli",
    home: fixture.home,
    configDir: fixture.configDir,
    stateDir: fixture.stateDir,
    dev: fixture.dev,
    cwd: overrides.cwd ?? fixture.cwd,
    env: overrides.env,
    installer: true,
  });

const repoRoot = path.resolve(import.meta.dir, "..", "..");

// Fix helpers mutate a file then restore the original content at teardown.
const writeConfig = (p: string, content: string, mode?: number) => {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, content, mode === undefined ? "utf8" : { encoding: "utf8", mode });
};

afterAll(() => fixture.cleanup());

test("doctor is offline and a healthy fixture is fully green with exitCode 0", () => {
  const report = run();
  expect(report.offline).toBe(true);
  expect(report.ok).toBe(true);
  expect(report.exitCode).toBe(0);
  expect(report.summary.failed).toBe(0);
  expect(report.host).toBe("cli");
  expect(report.checks.length).toBeGreaterThanOrEqual(11);
  for (const c of report.checks) {
    expect(c.status, c.id).not.toBe("fail");
  }
  expect(report.fixes).toEqual([]);
});

test("healthy fixture: canonical install yields no stale_install finding", () => {
  const report = run();
  const stale = check(report, "stale_install");
  expect(stale.status).toBe("pass");
  expect(stale.detail).not.toMatch(/stale/i);
});

test("opencode @latest cache behind published runtime is stale_install fail", () => {
  const cacheRoot = path.join(
    fixture.home,
    ".cache",
    "opencode",
    "packages",
    "@workit-dev",
    "opencode@latest",
  );
  const pkgDir = path.join(cacheRoot, "node_modules", "@workit-dev", "opencode");
  mkdirSync(pkgDir, { recursive: true });
  writeConfig(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: OPENCODE_NPM_PIN, version: "0.11.0" }),
  );
  writeConfig(fixture.opencodeConfig, JSON.stringify({ plugins: [OPENCODE_NPM_PIN] }));
  try {
    const report = runDoctor({
      host: "opencode",
      home: fixture.home,
      configDir: fixture.configDir,
      stateDir: fixture.stateDir,
      cwd: fixture.cwd,
      opencodePackageCacheDir: cacheRoot,
      env: { ...process.env, WORKIT_DOCTOR_STALE_REGISTRY_VERSION: "1.0.4" },
    });
    expect(report.offline).toBe(false);
    const stale = check(report, "stale_install");
    expect(stale.status).toBe("fail");
    expect(stale.detail).toContain("0.11.0");
    expect(stale.detail).toContain("1.0.4");
    expect(stale.fix).toContain(cacheRoot);
  } finally {
    rmSync(cacheRoot, { recursive: true, force: true });
    writeConfig(
      fixture.opencodeConfig,
      JSON.stringify({ plugins: [`file://${fixture.dev}/packages/workit-opencode/src/plugin.ts`] }),
    );
  }
});

test("opencode @latest cache matching published runtime passes", () => {
  const cacheRoot = path.join(fixture.root, "oc-cache-ok");
  const pkgDir = path.join(cacheRoot, "node_modules", "@workit-dev", "opencode");
  mkdirSync(pkgDir, { recursive: true });
  writeConfig(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: OPENCODE_NPM_PIN, version: "1.0.4" }),
  );
  writeConfig(fixture.opencodeConfig, JSON.stringify({ plugins: [`${OPENCODE_NPM_PIN}@latest`] }));
  try {
    const report = runDoctor({
      host: "opencode",
      home: fixture.home,
      configDir: fixture.configDir,
      stateDir: fixture.stateDir,
      cwd: fixture.cwd,
      opencodePackageCacheDir: cacheRoot,
      env: { ...process.env, WORKIT_DOCTOR_STALE_REGISTRY_VERSION: "1.0.4" },
    });
    const stale = check(report, "stale_install");
    expect(stale.status).toBe("pass");
    expect(stale.detail).toContain("1.0.4");
  } finally {
    rmSync(cacheRoot, { recursive: true, force: true });
    writeConfig(
      fixture.opencodeConfig,
      JSON.stringify({ plugins: [`file://${fixture.dev}/packages/workit-opencode/src/plugin.ts`] }),
    );
  }
});

test("opencode exact version pin skips registry comparison", () => {
  writeConfig(fixture.opencodeConfig, JSON.stringify({ plugins: [`${OPENCODE_NPM_PIN}@1.0.4`] }));
  try {
    const report = runDoctor({
      host: "opencode",
      home: fixture.home,
      configDir: fixture.configDir,
      stateDir: fixture.stateDir,
      cwd: fixture.cwd,
      env: { ...process.env, WORKIT_DOCTOR_STALE_REGISTRY_VERSION: "9.9.9" },
    });
    expect(report.offline).toBe(true);
    const stale = check(report, "stale_install");
    expect(stale.status).toBe("pass");
    expect(stale.detail).toContain("exact version");
  } finally {
    writeConfig(
      fixture.opencodeConfig,
      JSON.stringify({ plugins: [`file://${fixture.dev}/packages/workit-opencode/src/plugin.ts`] }),
    );
  }
});

test("opencode cache registry-unreachable yields warning, not stale_install", () => {
  const cacheRoot = path.join(fixture.root, "oc-cache-unreachable");
  const pkgDir = path.join(cacheRoot, "node_modules", "@workit-dev", "opencode");
  mkdirSync(pkgDir, { recursive: true });
  writeConfig(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: OPENCODE_NPM_PIN, version: "0.11.0" }),
  );
  writeConfig(fixture.opencodeConfig, JSON.stringify({ plugins: [OPENCODE_NPM_PIN] }));
  try {
    const report = runDoctor({
      host: "opencode",
      home: fixture.home,
      configDir: fixture.configDir,
      stateDir: fixture.stateDir,
      cwd: fixture.cwd,
      opencodePackageCacheDir: cacheRoot,
      env: {
        ...process.env,
        WORKIT_DOCTOR_STALE_REGISTRY_CMD: path.join(fixture.root, "no-registry-bin", "npm-fail"),
      },
    });
    expect(check(report, "registry_unreachable").status).toBe("warn");
    expect(report.checks.some((c) => c.id === "stale_install" && c.status === "fail")).toBe(false);
  } finally {
    rmSync(cacheRoot, { recursive: true, force: true });
    writeConfig(
      fixture.opencodeConfig,
      JSON.stringify({ plugins: [`file://${fixture.dev}/packages/workit-opencode/src/plugin.ts`] }),
    );
  }
});

test("cli host reports OpenCode @latest cache lag", () => {
  const cacheRoot = path.join(fixture.root, "oc-cache-cli");
  const pkgDir = path.join(cacheRoot, "node_modules", "@workit-dev", "opencode");
  mkdirSync(pkgDir, { recursive: true });
  writeConfig(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: OPENCODE_NPM_PIN, version: "0.11.0" }),
  );
  writeConfig(fixture.opencodeConfig, JSON.stringify({ plugins: [OPENCODE_NPM_PIN] }));
  try {
    const report = runDoctor({
      host: "cli",
      home: fixture.home,
      configDir: fixture.configDir,
      stateDir: fixture.stateDir,
      dev: fixture.dev,
      cwd: fixture.cwd,
      opencodePackageCacheDir: cacheRoot,
      env: { ...process.env, WORKIT_DOCTOR_STALE_REGISTRY_VERSION: "1.0.4" },
    });
    const stale = check(report, "stale_install");
    expect(stale.status).toBe("fail");
    expect(stale.detail).toContain("OpenCode @latest cache");
  } finally {
    rmSync(cacheRoot, { recursive: true, force: true });
    writeConfig(
      fixture.opencodeConfig,
      JSON.stringify({ plugins: [`file://${fixture.dev}/packages/workit-opencode/src/plugin.ts`] }),
    );
  }
});

test("detects a stale opencode pin and clears once re-pinned", () => {
  writeConfig(
    fixture.opencodeConfig,
    JSON.stringify({
      plugins: ["workit-opencode@git+file:///nonexistent/stale"],
    }),
  );
  const report = run();
  expect(report.exitCode).not.toBe(0);
  expect(check(report, "stale_pin").status).toBe("fail");
  expect(check(report, "stale_pin").fix).toBeTruthy();

  writeConfig(
    fixture.opencodeConfig,
    JSON.stringify({
      plugins: [`file://${fixture.dev}/packages/workit-opencode/src/plugin.ts`],
    }),
  );
  expect(check(run(), "stale_pin").status).toBe("pass");
});

test("warns when Workit is registered only under the deprecated plugin key", () => {
  writeConfig(
    fixture.opencodeConfig,
    JSON.stringify({
      plugin: [`file://${fixture.dev}/packages/workit-opencode/src/plugin.ts`],
    }),
  );
  const row = check(run(), "stale_pin");
  expect(row.status).toBe("warn");
  expect(row.detail).toContain('"plugins"');
  expect(row.fix).toBe("workit setup --hosts=opencode");
});

test("detects a stale git+file workit pin and clears once re-pinned", () => {
  writeConfig(
    fixture.opencodeConfig,
    JSON.stringify({
      plugins: ["@workit-dev/opencode@git+file:///legacy"],
    }),
  );
  const report = run();
  expect(report.exitCode).not.toBe(0);
  const stale = check(report, "stale_pin");
  expect(stale.status).toBe("fail");
  expect(stale.detail).toContain("stale workit pin");
  expect(stale.fix).toBeTruthy();

  writeConfig(
    fixture.opencodeConfig,
    JSON.stringify({
      plugins: [`file://${fixture.dev}/packages/workit-opencode/src/plugin.ts`],
    }),
  );
  expect(check(run(), "stale_pin").status).toBe("pass");
});

test("detects a workit pin pointing at a deleted file and clears once restored", () => {
  const plugin = path.join(fixture.dev, "packages/workit-opencode/src/plugin.ts");
  writeConfig(fixture.opencodeConfig, JSON.stringify({ plugins: [`file://${plugin}`] }));
  rmSync(plugin, { force: true });
  try {
    const report = run();
    expect(report.exitCode).not.toBe(0);
    const stale = check(report, "stale_pin");
    expect(stale.status).toBe("fail");
    expect(stale.detail).toContain("missing file");
    expect(stale.fix).toBeTruthy();
  } finally {
    writeConfig(plugin, "export default {};\n");
  }
  expect(check(run(), "stale_pin").status).toBe("pass");
});

test("accepts a string plugin entry (not just an array) when checking the pin", () => {
  writeConfig(
    fixture.opencodeConfig,
    JSON.stringify({
      plugins: `file://${fixture.dev}/packages/workit-opencode/src/plugin.ts`,
    }),
  );
  try {
    expect(check(run(), "stale_pin").status).toBe("pass");
  } finally {
    writeConfig(
      fixture.opencodeConfig,
      JSON.stringify({
        plugins: [`file://${fixture.dev}/packages/workit-opencode/src/plugin.ts`],
      }),
    );
  }
});

test("detects mixed core versions across adapters and clears once aligned", () => {
  const opencodePkg = path.join(fixture.dev, "packages/workit-opencode/package.json");
  const good = opencodePkg;
  const original = JSON.parse(readFileSync(good, "utf8"));
  try {
    writeConfig(
      good,
      JSON.stringify({
        ...original,
        dependencies: {
          ...original.dependencies,
          "@workit-dev/core": "^0.3.0",
        },
      }),
    );
    const report = run();
    expect(report.exitCode).not.toBe(0);
    expect(check(report, "versions").status).toBe("fail");
    expect(check(report, "versions").fix).toBeTruthy();
  } finally {
    writeConfig(good, JSON.stringify(original));
  }
  expect(check(run(), "versions").status).toBe("pass");
});

test("detects an out-of-matrix opencode SDK pin as mixed versions", () => {
  const opencodePkg = path.join(fixture.dev, "packages/workit-opencode/package.json");
  const original = JSON.parse(readFileSync(opencodePkg, "utf8"));
  try {
    writeConfig(
      opencodePkg,
      JSON.stringify({
        ...original,
        dependencies: {
          ...original.dependencies,
          "@opencode/plugin": "0.9.0",
        },
      }),
    );
    const report = run();
    expect(check(report, "versions").status).toBe("fail");
    expect(report.exitCode).not.toBe(0);
  } finally {
    writeConfig(opencodePkg, JSON.stringify(original));
  }
  expect(check(run(), "versions").status).toBe("pass");
});

test("detects missing assets and clears once restored", () => {
  const asset = path.join(
    fixture.dev,
    "packages/workit-opencode/assets/skills/workit-shape/SKILL.md",
  );
  rmSync(asset, { force: true });
  try {
    const report = run();
    expect(report.exitCode).not.toBe(0);
    expect(check(report, "assets").status).toBe("fail");
    expect(check(report, "assets").fix).toBeTruthy();
  } finally {
    writeConfig(asset, "# workit-shape\n");
  }
  expect(check(run(), "assets").status).toBe("pass");
});

test("runtime judges the running node: no PATH node warns, an older one is info", () => {
  const emptyBin = path.join(fixture.root, "empty-bin");
  mkdirSync(emptyBin, { recursive: true });
  const report = run({ env: { ...process.env, PATH: emptyBin } });
  expect(check(report, "runtime").status).toBe("warn");
  expect(check(report, "runtime").detail).toContain(process.versions.node);
  expect(check(report, "runtime").fix).toBeTruthy();

  expect(check(run(), "runtime").status).toBe("pass");

  if (process.platform === "win32") return;
  const oldBin = path.join(fixture.root, "old-node-bin");
  mkdirSync(oldBin, { recursive: true });
  writeFileSync(path.join(oldBin, "node"), "#!/bin/sh\necho v22.19.0\n", { mode: 0o755 });
  const older = run({
    env: { ...process.env, PATH: `${oldBin}${path.delimiter}${process.env.PATH ?? ""}` },
  });
  expect(check(older, "runtime").status).toBe("info");
  expect(check(older, "runtime").detail).toContain("v22.19.0");
  expect(check(older, "runtime").fix).toBeUndefined();
});

test(
  "detects a missing utility (git absent) and warns when flock is absent",
  () => {
    const bin = binDirWithRuntimes(fixture.root);
    const report = run({ env: { ...process.env, PATH: bin } });
    expect(report.exitCode).not.toBe(0);
    expect(check(report, "utility").status).toBe("fail");
    expect(check(report, "utility").fix).toBeTruthy();

    const full = run();
    expect(check(full, "utility").status).not.toBe("fail");
    // binDirWithRuntimes copies node+bun on win32 (no symlinks); the copy of
    // both runtimes can exceed the default 5s per-test budget.
  },
  { timeout: 60_000 },
);

test("detects duplicate opencode registration and clears once deduplicated", () => {
  writeConfig(
    fixture.opencodeConfig,
    JSON.stringify({
      plugins: [
        "@workit-dev/opencode@git+file:///legacy",
        `file://${fixture.dev}/packages/workit-opencode/src/plugin.ts`,
      ],
    }),
  );
  const report = run();
  expect(report.exitCode).not.toBe(0);
  expect(check(report, "duplicate_registration").status).toBe("fail");
  expect(check(report, "duplicate_registration").fix).toBeTruthy();

  writeConfig(
    fixture.opencodeConfig,
    JSON.stringify({
      plugins: [`file://${fixture.dev}/packages/workit-opencode/src/plugin.ts`],
    }),
  );
  expect(check(run(), "duplicate_registration").status).toBe("pass");
});

test("detects malformed config files and clears once repaired", () => {
  writeConfig(path.join(fixture.configDir, "config.json"), "{not valid json");
  try {
    const report = run();
    expect(report.exitCode).not.toBe(0);
    expect(check(report, "malformed_config").status).toBe("fail");
    expect(check(report, "malformed_config").fix).toBeTruthy();
  } finally {
    rmSync(path.join(fixture.configDir, "config.json"), { force: true });
  }
  expect(check(run(), "malformed_config").status).toBe("pass");
});

test(
  "AR-07: non-object config shapes are flagged malformed, never healthy",
  () => {
    const configFile = path.join(fixture.configDir, "config.json");
    for (const content of ["null", '"just a string"', "42", "[]", "[1, 2, 3]"]) {
      writeConfig(configFile, content);
      const report = run();
      expect(check(report, "malformed_config").status, content).toBe("fail");
      expect(check(report, "malformed_config").detail, content).toContain("config.json");
    }
    rmSync(configFile, { force: true });
    expect(check(run(), "malformed_config").status).toBe("pass");
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "AR-07: doctor agrees with the readers on malformed shapes",
  () => {
    const vcsFile = path.join(fixture.configDir, "vcs.json");
    const wsFile = path.join(fixture.configDir, "workspaces.json");
    const prev = process.env.WORKIT_CONFIG;
    process.env.WORKIT_CONFIG = fixture.configDir;
    try {
      for (const content of ["null", "42"]) {
        writeConfig(vcsFile, content);
        expect(check(run(), "malformed_config").status, content).toBe("fail");
        expect(readVcsConfig().status).toBe("malformed");
        expect(readVcsConfig().error).toContain(vcsFile);
        expect(readSetupState(fixture.configDir).vcs.status).toBe("malformed");

        writeConfig(wsFile, content);
        expect(readWorkspacesResult(fixture.configDir).status).toBe("malformed");
        expect(readWorkspacesResult(fixture.configDir).error).toContain(wsFile);
        expect(readSetupState(fixture.configDir).workspaces.status).toBe("malformed");
      }
    } finally {
      if (prev === undefined) delete process.env.WORKIT_CONFIG;
      else process.env.WORKIT_CONFIG = prev;
      rmSync(vcsFile, { force: true });
      rmSync(wsFile, { force: true });
    }
    expect(check(run(), "malformed_config").status).toBe("pass");
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "AR-07: doctor agrees with the readers on malformed youtrack.json shapes",
  () => {
    const ytFile = path.join(fixture.configDir, "youtrack.json");
    try {
      for (const content of ["null", "42"]) {
        writeConfig(ytFile, content);
        expect(check(run(), "malformed_config").status, content).toBe("fail");
        expect(check(run(), "malformed_config").detail, content).toContain("youtrack.json");
        expect(readSetupState(fixture.configDir).youtrack.status, content).toBe("malformed");
        expect(readSetupState(fixture.configDir).youtrack.error, content).toContain(ytFile);
      }
    } finally {
      rmSync(ytFile, { force: true });
    }
    expect(check(run(), "malformed_config").status).toBe("pass");
  },
  SLOW_TEST_TIMEOUT_MS,
);

test("detects a workspace mismatch and clears once the glob matches", () => {
  const workspacesFile = path.join(fixture.configDir, "workspaces.json");
  writeConfig(
    workspacesFile,
    JSON.stringify({
      workspaces: [{ name: "other", glob: `${fixture.root}/elsewhere/**` }],
    }),
  );
  const cwd = path.join(fixture.root, "repo");
  mkdirSync(cwd);
  expect(
    spawnSync("git", ["init", "-q", cwd], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 20_000,
    }).status,
  ).toBe(0);
  const report = run({ cwd });
  expect(report.exitCode).not.toBe(0);
  expect(check(report, "workspace_mismatch")).toEqual({
    id: "workspace_mismatch",
    status: "fail",
    detail: `current directory ${cwd} does not match any configured workspace`,
    fix: `Add a workspace glob matching this directory to ${workspacesFile}, or ask the user to run \`workit init\` in a terminal`,
  });

  writeConfig(
    workspacesFile,
    JSON.stringify({
      workspaces: [{ name: "current", glob: `${fixture.cwd}/**` }],
    }),
  );
  expect(check(run(), "workspace_mismatch").status).toBe("pass");
});

test("G the home folder, in no git repository and no workspace, W doctor runs, T it exits 0 with an info line and lists no overlap", () => {
  writeConfig(
    path.join(fixture.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        { name: "wide", glob: `${fixture.home}/code/**` },
        { name: "narrow", glob: `${fixture.home}/code/app/**` },
      ],
    }),
  );
  const report = run({ cwd: fixture.home });
  expect(report.checks.filter((one) => one.status === "fail")).toEqual([]);
  expect(report.exitCode).toBe(0);
  expect(check(report, "workspace_mismatch").status).toBe("info");
  expect(JSON.stringify(report)).not.toContain("overlap");
  // Two that tie are a fault of the file wherever it is read.
  writeConfig(
    path.join(fixture.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        { name: "wide", glob: `${fixture.home}/code/**` },
        { name: "narrow", glob: `${fixture.home}/code/app/**` },
        { name: "twin", glob: `${fixture.home}/code/*` },
      ],
    }),
  );
  const tied = run({ cwd: fixture.home });
  expect(tied.exitCode).toBe(0);
  expect(check(tied, "workspace_mismatch").status).toBe("info");
  expect(check(tied, "workspace_mismatch").detail).toContain("(ambiguous)");
  expect(check(tied, "workspace_mismatch").detail).not.toContain("wins at");
});

test("G a models.roles entry with an unknown role and host, W doctor runs, T workspace_mismatch warns naming both and the fix", () => {
  const workspacesFile = path.join(fixture.configDir, "workspaces.json");
  writeConfig(
    workspacesFile,
    JSON.stringify({
      workspaces: [
        {
          name: "current",
          glob: `${fixture.cwd}/**`,
          models: { roles: { judge: { claude_code: "opus" }, verifier: { vim: "sonnet" } } },
        },
      ],
    }),
  );
  const found = check(run(), "workspace_mismatch");
  expect(found.status).toBe("warn");
  expect(found.detail).toContain("judge: unknown role");
  expect(found.detail).toContain("verifier.vim: unknown host");
  expect(found.fix).toContain("models.roles");
});

test("doctor surfaces typed workspace errors without throwing through identity checks", () => {
  const workspacesFile = path.join(fixture.configDir, "workspaces.json");
  writeConfig(
    workspacesFile,
    JSON.stringify({
      workspaces: [
        { name: "current", glob: `${fixture.cwd}/**`, branchPolicy: { preset: "not-a-preset" } },
      ],
    }),
  );
  const report = run();
  expect(check(report, "workspace_mismatch").status).toBe("fail");
  expect(check(report, "workspace_mismatch").detail).toContain("unsupported branch preset");
  const identity = checkGithubIdentity(
    { cwd: fixture.cwd, configDir: fixture.configDir, env: {} },
    identityProbes(),
  );
  expect(identity.status).toBe("fail");
  expect(identity.detail).toContain("unsupported branch preset");
});

test("stale_pin fails fragile pnpm dlx file:// pins", () => {
  writeConfig(
    fixture.opencodeConfig,
    JSON.stringify({
      plugins: [
        "file:///Users/me/Library/Caches/pnpm/dlx/abc/node_modules/@workit-dev/opencode/dist/plugin.js",
      ],
    }),
  );
  const report = run();
  expect(check(report, "stale_pin").status).toBe("fail");
  expect(check(report, "stale_pin").detail).toContain("cache path");
  writeConfig(fixture.opencodeConfig, JSON.stringify({ plugins: ["@workit-dev/opencode"] }));
  expect(check(run(), "stale_pin").status).toBe("pass");
});

test("detects unwritable log dir and clears once writable", () => {
  const logsBlocker = path.join(fixture.stateDir, "logs");
  rmSync(logsBlocker, { recursive: true, force: true });
  writeConfig(logsBlocker, "a file where the logs dir should be");
  try {
    const report = run();
    expect(report.exitCode).not.toBe(0);
    expect(check(report, "log_writable").status).toBe("fail");
    expect(check(report, "log_writable").fix).toBeTruthy();
  } finally {
    rmSync(logsBlocker, { force: true });
  }
  expect(check(run(), "log_writable").status).toBe("pass");
});

test("log writability probe leaves no stray file behind", () => {
  const logsDir = path.join(fixture.stateDir, "logs");
  writeConfig(path.join(logsDir, "doctor-probe.tmp"), '{"probe":true}\n');
  const report = run();
  expect(check(report, "log_writable").status).toBe("pass");
  expect(readdirSync(logsDir).filter((f) => f.startsWith("doctor-probe"))).toEqual([]);
});

test("no network code path runs: the report marks offline and never spawns network tools", () => {
  const report = run();
  expect(report.offline).toBe(true);
  expect(report).not.toHaveProperty("network");
});

// Installer-health fixtures (AR-11/CA-40): removing any required selected-host
// surface must fail the installer run with a specific fix, never a warning.
// Each removal maps to its own typed check/fix.
const expectInstallerFailure = (id: string, fixKeyword: string) => {
  const report = runInstaller();
  expect(report.ok, JSON.stringify(report.checks)).toBe(false);
  expect(report.exitCode).toBe(1);
  const failing = report.checks.find((c) => c.id === id)!;
  expect(failing.status).toBe("fail");
  expect(failing.fix).toBeTruthy();
  expect(failing.fix, id).toContain(fixKeyword);
  expect(report.fixes.some((f) => f.id === id)).toBe(true);
};

test("installer fails when a selected-host asset is missing", () => {
  const asset = path.join(
    fixture.dev,
    "packages/workit-opencode/assets/skills/workit-shape/SKILL.md",
  );
  rmSync(asset, { force: true });
  try {
    expectInstallerFailure("assets", "Reinstall or rebuild");
  } finally {
    writeConfig(asset, "# workit-shape\n");
  }
  expect(check(runInstaller(), "assets").status).toBe("pass");
});

test("installer fails when a selected-host launcher entry is missing", () => {
  const entry = path.join(fixture.dev, "packages/workit-cli/src/index.tsx");
  rmSync(entry, { force: true });
  try {
    expectInstallerFailure("launcher", "Rebuild");
  } finally {
    writeConfig(entry, "export {};\n");
  }
  expect(check(runInstaller(), "launcher").status).toBe("pass");
});

// The installer runs under a Node 24+ that already satisfies the engines
// floor; a PATH without node only leaves host hooks without a runtime.
test("installer warns when no node is on PATH for host hooks", () => {
  const emptyBin = path.join(fixture.root, "empty-bin");
  mkdirSync(emptyBin, { recursive: true });
  const report = runInstaller({ env: { ...process.env, PATH: emptyBin } });
  expect(check(report, "runtime").status).toBe("warn");
  expect(check(report, "runtime").fix).toContain("on PATH");
});

test(
  "installer fails when a required utility (git) is missing",
  () => {
    const bin = binDirWithRuntimes(fixture.root);
    const report = runInstaller({ env: { ...process.env, PATH: bin } });
    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(check(report, "utility").status).toBe("fail");
    expect(check(report, "utility").fix).toContain("Install git");
    // binDirWithRuntimes copies node+bun on win32 (no symlinks); the copy of
    // both runtimes can exceed the default 5s per-test budget.
  },
  { timeout: 60_000 },
);

test("installer fails on a broken selected-host registration", () => {
  writeConfig(
    fixture.opencodeConfig,
    JSON.stringify({
      plugins: ["workit-opencode@git+file:///nonexistent/stale"],
    }),
  );
  try {
    expectInstallerFailure("stale_pin", "workit init");
  } finally {
    writeConfig(
      fixture.opencodeConfig,
      JSON.stringify({
        plugins: [`file://${fixture.dev}/packages/workit-opencode/src/plugin.ts`],
      }),
    );
  }
  expect(check(runInstaller(), "stale_pin").status).toBe("pass");
});

test("installer fails on malformed config", () => {
  const configFile = path.join(fixture.configDir, "config.json");
  writeConfig(configFile, "{not valid json");
  try {
    expectInstallerFailure("malformed_config", "Repair the malformed config");
  } finally {
    rmSync(configFile, { force: true });
  }
  expect(check(runInstaller(), "malformed_config").status).toBe("pass");
});

test("installer downgrades optional parity checks to warnings, not failures", () => {
  const opencodePkg = path.join(fixture.dev, "packages/workit-opencode/package.json");
  const original = JSON.parse(readFileSync(opencodePkg, "utf8"));
  try {
    writeConfig(
      opencodePkg,
      JSON.stringify({
        ...original,
        dependencies: {
          ...original.dependencies,
          "@workit-dev/core": "^0.3.0",
        },
      }),
    );
    const report = runInstaller();
    expect(report.ok).toBe(true);
    expect(report.exitCode).toBe(0);
    expect(check(report, "versions").status).toBe("warn");
  } finally {
    writeConfig(opencodePkg, JSON.stringify(original));
  }
  expect(check(runInstaller(), "versions").status).toBe("pass");
});

test(
  "AR-14: negative fixtures never leak raw git usage/fatal dumps into the suite output",
  () => {
    // Suites whose fixtures run git against missing revisions and non-repos.
    const noisy = ["test/workit-core/repo.test.ts", "test/workit-core/repo-context.test.ts"];
    for (const file of noisy) expect(existsSync(path.join(repoRoot, file)), file).toBe(true);
    const r = spawnSync("bun", ["test", ...noisy.map((file) => `./${file}`)], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 300_000,
    });
    expect(r.status, r.stderr.slice(0, 2000)).toBe(0);
    const output = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
    expect(output).not.toMatch(/usage: git diff/);
    expect(output).not.toMatch(/fatal: /);
  },
  { timeout: 300_000 },
);

test("codex pin passes when absent, is info when newer, warns when older, passes on match", () => {
  const emptyBin = path.join(fixture.root, "codex-empty-bin");
  mkdirSync(emptyBin, { recursive: true });
  expect(check(run({ env: { ...process.env, PATH: emptyBin } }), "codex_pin").status).toBe("pass");
  // Stub executables only run on POSIX; Windows asserts the absent case above.
  if (process.platform === "win32") return;
  const bin = path.join(fixture.root, "codex-stub-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    path.join(bin, "codex"),
    '#!/usr/bin/env bash\necho "codex-cli ${CODEX_STUB_VERSION:-0.154.0}"\n',
    { mode: 0o755 },
  );
  // #265: a cask-updated Codex newer than the qualified pin is not a problem.
  const newer = run({
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      CODEX_STUB_VERSION: "9.0.0",
    },
  });
  expect(check(newer, "codex_pin").status).toBe("info");
  expect(check(newer, "codex_pin").detail).toContain(SUPPORT_MATRIX.codex.cli);
  expect(check(newer, "codex_pin").fix).toBeUndefined();
  const older = run({
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      CODEX_STUB_VERSION: "0.1.0",
    },
  });
  expect(check(older, "codex_pin").status).toBe("warn");
  expect(check(older, "codex_pin").detail).toContain(SUPPORT_MATRIX.codex.cli);
  expect(check(older, "codex_pin").fix).toBeTruthy();
  const matched = run({
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      CODEX_STUB_VERSION: SUPPORT_MATRIX.codex.cli,
    },
  });
  expect(check(matched, "codex_pin").status).toBe("pass");
});

// github_identity: divergent authenticated identities warn naming logins only;
// agreement, empty surfaces, and missing remotes pass without any probing.
const identityProbes = (overrides: Record<string, () => string | null> = {}) => ({
  origin: () => "git@github.com:owner/repo.git",
  ghLogin: () => "personal",
  sshLogin: () => "work",
  ...overrides,
});

const identityConfigDir = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "workit-doctor-identity-"));
  writeFileSync(
    path.join(dir, "vcs.json"),
    JSON.stringify({ provider: "github", github: { host: "github.com" } }),
  );
  return dir;
};

test("github_identity warns on divergent surfaces without leaking secrets", () => {
  const found = githubIdentityFinding([
    { surface: "gh CLI", login: "personal" },
    { surface: "SSH", login: "work" },
  ]);
  expect(found).toMatchObject({ id: "github_identity", status: "warn" });
  expect(found.detail).toContain('"personal"');
  expect(found.detail).toContain('"work"');
  expect(found.detail).not.toContain("secrettoken");
  expect(found.fix).toContain("gh auth");
  expect(found.fix).not.toContain('"personal"');
  expect(found.fix).not.toContain('"work"');
});

test("github_identity passes on agreement, emptiness, and unparseable remotes", () => {
  expect(githubIdentityFinding([{ surface: "gh CLI", login: "a" }]).status).toBe("pass");
  expect(githubIdentityFinding([]).status).toBe("pass");
  expect(githubHostFromRemote("git@github.com:o/r.git")).toBe("github.com");
  expect(githubHostFromRemote("https://ghe.example.com/o/r")).toBe("ghe.example.com");
  expect(githubHostFromRemote("not a remote")).toBe(null);
});

test("checkGithubIdentity passes without a remote and warns on stubbed divergence", () => {
  const dir = identityConfigDir();
  try {
    const noRemote = checkGithubIdentity(
      { cwd: dir, configDir: dir, env: {} },
      { ...identityProbes(), origin: () => null },
    );
    expect(noRemote).toMatchObject({ id: "github_identity", status: "pass" });
    const divergent = checkGithubIdentity({ cwd: dir, configDir: dir, env: {} }, identityProbes());
    expect(divergent.status).toBe("warn");
    expect(divergent.detail).toContain("SSH");
    const agreed = checkGithubIdentity(
      { cwd: dir, configDir: dir, env: {} },
      { ...identityProbes(), sshLogin: () => "personal" },
    );
    expect(agreed.status).toBe("pass");
    expect(
      checkGithubIdentity(
        { cwd: dir, configDir: dir, env: {} },
        { ...identityProbes(), ghLogin: () => null },
      ).status,
    ).toBe("fail");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GitLab doctor uses glab identity and never probes gh for a GitLab checkout", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "workit-doctor-gitlab-identity-"));
  const previous = process.env.WORKIT_VCS_CONFIG;
  writeFileSync(
    path.join(dir, "vcs.json"),
    JSON.stringify({ provider: "gitlab", gitlab: { host: "gitlab.example.test" } }),
  );
  process.env.WORKIT_VCS_CONFIG = path.join(dir, "vcs.json");
  try {
    let ghCalls = 0;
    let gitlabHost = "";
    const probes = {
      origin: () => "git@gitlab.example.test:group/repo.git",
      ghLogin: () => {
        ghCalls += 1;
        return "wrong-cli";
      },
      glabLogin: (env: NodeJS.ProcessEnv) => {
        gitlabHost = env.GITLAB_HOST ?? "";
        return "work";
      },
      sshLogin: () => "work",
    };
    expect(checkGithubIdentity({ cwd: dir, configDir: dir, env: {} }, probes)).toMatchObject({
      id: "github_identity",
      status: "pass",
    });
    expect(checkGitLabIdentity({ cwd: dir, configDir: dir, env: {} }, probes)).toMatchObject({
      id: "gitlab_identity",
      status: "pass",
    });
    expect(gitlabHost).toBe("gitlab.example.test");
    expect(ghCalls).toBe(0);
    expect(
      gitlabIdentityFinding([
        { surface: "glab CLI", login: "work" },
        { surface: "SSH", login: "personal" },
      ]),
    ).toMatchObject({ id: "gitlab_identity", status: "warn" });
  } finally {
    if (previous === undefined) delete process.env.WORKIT_VCS_CONFIG;
    else process.env.WORKIT_VCS_CONFIG = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor uses a workspace provider for custom SSH-host aliases", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "workit-doctor-workspace-provider-"));
  const previous = process.env.WORKIT_VCS_CONFIG;
  const configPath = path.join(dir, "vcs.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      provider: "gitlab",
      github: { host: "github.com" },
      gitlab: { host: "gitlab.com" },
    }),
  );
  writeFileSync(
    path.join(dir, "workspaces.json"),
    JSON.stringify({
      workspaces: [{ name: "personal", glob: `${dir}/**`, vcs: { provider: "github" } }],
    }),
  );
  process.env.WORKIT_VCS_CONFIG = configPath;
  try {
    let githubHost = "";
    let glabCalls = 0;
    const probes = {
      origin: () => "git@work-gh:owner/repo.git",
      ghLogin: (env: NodeJS.ProcessEnv) => {
        githubHost = env.GH_HOST ?? "";
        return "work";
      },
      glabLogin: () => {
        glabCalls += 1;
        return "wrong";
      },
      sshLogin: () => "work",
    };
    expect(checkGithubIdentity({ cwd: dir, configDir: dir, env: {} }, probes)).toMatchObject({
      id: "github_identity",
      status: "pass",
    });
    expect(checkGitLabIdentity({ cwd: dir, configDir: dir, env: {} }, probes)).toMatchObject({
      id: "gitlab_identity",
      status: "pass",
    });
    expect(githubHost).toBe("github.com");
    expect(glabCalls).toBe(0);
  } finally {
    if (previous === undefined) delete process.env.WORKIT_VCS_CONFIG;
    else process.env.WORKIT_VCS_CONFIG = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor uses the default GitHub API host when the SSH alias has no host config", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "workit-doctor-github-alias-default-"));
  const previous = process.env.WORKIT_VCS_CONFIG;
  const configPath = path.join(dir, "vcs.json");
  writeFileSync(configPath, JSON.stringify({ provider: "github" }));
  writeFileSync(
    path.join(dir, "workspaces.json"),
    JSON.stringify({
      workspaces: [{ name: "personal", glob: `${dir}/**`, vcs: { provider: "github" } }],
    }),
  );
  process.env.WORKIT_VCS_CONFIG = configPath;
  try {
    let apiHost = "";
    const result = checkGithubIdentity(
      { cwd: dir, configDir: dir, env: {} },
      {
        origin: () => "git@work-gh:owner/repo.git",
        ghLogin: (env) => {
          apiHost = env.GH_HOST ?? "";
          return "work";
        },
        sshLogin: () => "work",
      },
    );
    expect(result).toMatchObject({ id: "github_identity", status: "pass" });
    expect(apiHost).toBe("github.com");
  } finally {
    if (previous === undefined) delete process.env.WORKIT_VCS_CONFIG;
    else process.env.WORKIT_VCS_CONFIG = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Given a managed worktree whose gh login differs from its source checkout (#1168), When checkGithubIdentity runs, Then doctor warns naming both logins and how to fix it without suggesting gh auth switch", () => {
  const dir = identityConfigDir();
  const source = path.join(dir, "work", "repo");
  const worktree = path.join(dir, "state", "worktrees", "repo", "slice");
  mkdirSync(source, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  try {
    const divergent = checkGithubIdentity(
      { cwd: worktree, configDir: dir, env: {} },
      {
        origin: () => "https://github.com/acme/repo.git",
        ghLogin: (_env, cwd) => (cwd === source ? "alice-work" : "alice-personal"),
        sshLogin: () => null,
        sourceCheckout: () => source,
      },
    );
    expect(divergent).toMatchObject({ id: "github_identity", status: "warn" });
    expect(divergent.detail).toContain('"alice-personal"');
    expect(divergent.detail).toContain('"alice-work"');
    expect(divergent.detail).toContain(source);
    expect(divergent.fix).toContain("--git-common-dir");
    expect(divergent.fix).not.toContain("auth switch");

    const missingInWorktree = checkGithubIdentity(
      { cwd: worktree, configDir: dir, env: {} },
      {
        origin: () => "https://github.com/acme/repo.git",
        ghLogin: (_env, cwd) => (cwd === source ? "alice-work" : null),
        sshLogin: () => null,
        sourceCheckout: () => source,
      },
    );
    expect(missingInWorktree).toMatchObject({ id: "github_identity", status: "warn" });
    expect(missingInWorktree.detail).toContain("not authenticated");
    expect(missingInWorktree.detail).toContain('"alice-work"');

    const aligned = checkGithubIdentity(
      { cwd: worktree, configDir: dir, env: {} },
      {
        origin: () => "https://github.com/acme/repo.git",
        ghLogin: () => "alice-work",
        sshLogin: () => "alice-work",
        sourceCheckout: () => source,
      },
    );
    expect(aligned).toMatchObject({ id: "github_identity", status: "pass" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Workit 3 ships only the OpenCode V2 plugin entry: an OpenCode 1.x CLI fails
// with the pin-to-2.x / upgrade fix; 2.x passes; no CLI skips.
test.skipIf(process.platform === "win32")(
  "opencode_version fails an OpenCode 1.x host with the stay-on-2.x fix",
  () => {
    const bin = binDirWithRuntimes(fixture.root);
    const opencode = path.join(bin, "opencode");
    const withVersion = (version: string) => {
      writeFileSync(opencode, `#!/bin/sh\necho "${version}"\n`, { mode: 0o755 });
      return check(run({ env: { ...process.env, PATH: bin } }), "opencode_version");
    };
    try {
      const old = withVersion("1.18.34");
      expect(old.status).toBe("fail");
      expect(old.detail).toContain(
        `older than the supported minimum ${SUPPORT_MATRIX.opencode.minimum}`,
      );
      expect(old.fix).toContain("upgrade OpenCode");
      expect(old.fix).not.toContain("workit-opencode@2");
      expect(old.fix).not.toContain('"plugin"');
      expect(withVersion("opencode v2.0.21").status).toBe("pass");
    } finally {
      rmSync(opencode, { force: true });
    }
    expect(check(run({ env: { ...process.env, PATH: bin } }), "opencode_version").status).toBe(
      "pass",
    );
  },
  { timeout: 60_000 },
);

test("doctor reads Workit pins from both the `plugins` (2.x) and `plugin` keys", () => {
  const original = readFileSync(fixture.opencodeConfig, "utf8");
  const checkoutPin = `file://${fixture.dev}/packages/workit-opencode`;
  try {
    writeConfig(fixture.opencodeConfig, JSON.stringify({ plugins: [checkoutPin, "other"] }));
    expect(check(run(), "stale_pin").status).toBe("pass");
    expect(check(run(), "duplicate_registration").status).toBe("pass");

    writeConfig(
      fixture.opencodeConfig,
      JSON.stringify({ plugins: [checkoutPin], plugin: [OPENCODE_NPM_PIN] }),
    );
    expect(check(run(), "duplicate_registration").status).toBe("fail");
  } finally {
    writeConfig(fixture.opencodeConfig, original);
  }
});

test(
  "workit_on_path: warns without failing when workit is missing or older than a host plugin",
  () => {
    const opencodeCachePkg = path.join(
      fixture.home,
      ".cache/opencode/packages/@workit-dev/opencode@latest/node_modules/@workit-dev/opencode/package.json",
    );
    const fakeRoot = mkdtempSync(path.join(tmpdir(), "wk-doctor-workit-"));
    const pathWithout = (process.env.PATH ?? "")
      .split(path.delimiter)
      .filter(
        (dir) =>
          dir && !["workit", "workit.cmd", "workit.exe"].some((n) => existsSync(path.join(dir, n))),
      )
      .join(path.delimiter);
    // Each fake lives in its own dir: the doctor probes a binary once per identity.
    // win32 gets the `workit.cmd` shim npm installs; elsewhere a shell script.
    const win = process.platform === "win32";
    const withScript = (name: string, body: string) => {
      const dir = path.join(fakeRoot, name);
      mkdirSync(dir, { recursive: true });
      const script = win ? `@echo off\r\n${body}\r\n` : `#!/bin/sh\n${body}\n`;
      writeFileSync(path.join(dir, win ? "workit.cmd" : "workit"), script, { mode: 0o755 });
      return run({ env: { ...process.env, PATH: `${dir}${path.delimiter}${pathWithout}` } });
    };
    const withFake = (version: string) => withScript(version, `echo ${version}`);
    try {
      writeConfig(
        opencodeCachePkg,
        JSON.stringify({ name: "@workit-dev/opencode", version: "9.2.0" }),
      );
      const baseline = withFake("9.2.0");
      const current = check(baseline, "workit_on_path");
      expect(current.status).toBe("pass");
      expect(current.detail).toContain("workit 9.2.0");

      // A CLI newer than the plugin is normal: plugins republish only on payload change.
      expect(check(withFake("9.3.0"), "workit_on_path").status).toBe("pass");

      const older = withFake("9.1.4");
      const stale = check(older, "workit_on_path");
      expect(stale.status).toBe("warn");
      expect(stale.detail).toContain("9.1.4");
      expect(stale.fix).toContain("npx -y @workit-dev/cli@9.2.0 upgrade --cli");
      expect(stale.fix).toContain("npx -y @workit-dev/cli@9.2.0");
      expect(older.exitCode).toBe(baseline.exitCode);
      expect(older.fixes.map((f) => f.id)).not.toContain("workit_on_path");

      const missing = run({ env: { ...process.env, PATH: pathWithout } });
      const absent = check(missing, "workit_on_path");
      expect(absent.status).toBe("warn");
      expect(absent.detail).toBe("no workit on PATH");
      expect(absent.fix).toContain("npx -y @workit-dev/cli@9.2.0 upgrade --cli");
      expect(missing.exitCode).toBe(baseline.exitCode);

      const broken = withScript("broken", win ? "exit /b 3" : "exit 3");
      expect(check(broken, "workit_on_path").status).toBe("warn");
      expect(check(broken, "workit_on_path").detail).toContain("does not run");
    } finally {
      rmSync(path.join(fixture.home, ".cache/opencode"), { recursive: true, force: true });
      rmSync(fakeRoot, { recursive: true, force: true });
    }
  },
  SLOW_TEST_TIMEOUT_MS,
);
