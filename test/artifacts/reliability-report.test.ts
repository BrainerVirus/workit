import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLogger } from "@/packages/workit-core/src/core/logger";
import { binDirWithRuntimes, makeDoctorFixture } from "@/test/shared/helpers/doctor-fixture";
import {
  isolatedEnv,
  packReleaseCandidate,
  SLOW_TEST_TIMEOUT_MS,
} from "@/test/shared/helpers/packages";
import { buildReliabilityReport } from "@/test/shared/helpers/report";

// Task 23 reliability-report gate: buildReliabilityReport() aggregates the
// doctor checks/fixes, logger event/file counts, install results, and the
// candidate checksums into one deterministic, pack-only evidence document.

const CORE = "@workit-dev/core";
const MCP = "@workit-dev/mcp";
const OPENCODE = "@workit-dev/opencode";
const CLI = "@workit-dev/cli";
const CODEX = "@workit-dev/codex";
const ANTIGRAVITY = "@workit-dev/antigravity";

const tmp = (prefix: string) => mkdtempSync(path.join(os.tmpdir(), prefix));

// A developer's exported CODEX_HOME would point the Codex checks at a real
// install and change the pinned counts.
const hermeticEnv = (home: string, bin: string): Record<string, string> => {
  const env = isolatedEnv(home, { PATH: bin });
  delete env.CODEX_HOME;
  return env;
};

test(
  "default report aggregates the deterministic candidate and an isolated doctor",
  () => {
    const report = buildReliabilityReport({ now: () => new Date(0) });
    expect(report.published).toBe(false);
    expect(report.generated_at).toBe("1970-01-01T00:00:00.000Z");
    expect(report.candidate.map((c) => c.packageName)).toEqual([
      CORE,
      MCP,
      CLI,
      OPENCODE,
      CODEX,
      ANTIGRAVITY,
      "@workit-dev/claude-code",
    ]);
    for (const c of report.candidate) {
      expect(c.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    const packs = packReleaseCandidate();
    expect(report.candidate.map((c) => c.sha256)).toEqual(packs.map((p) => p.sha256));
    // The default env-isolated doctor (node+bun on PATH, no git) is deterministic:
    // exactly the utility check fails (D11/D13); codex_pin and claude_plugin
    // pass (absent).
    // Counts include both provider identity checks (pass with no Git remote)
    // and the workspace_lock check (pass with no metadata lock). No workit is
    // on the isolated PATH, so workit_on_path warns without failing.
    // codex_hooks and codex_agents pass (no Codex install); session_hook passes (no
    // workspace configured); hook_issued_sessions passes (no plugin hook);
    // heavy_scope is info (no systemd-run on the isolated PATH, #325);
    // hook_deadline passes (no hook skips recorded, #309); checks_config
    // passes (no checks config at the repo root, #354); plugin_files passes
    // (no registered host plugin, #394); the *_permissions rows are
    // info (no host permission block, #297); hook_runs and the *_grant_rules
    // rows are info (no hook run recorded, no workspace, #419, #433);
    // codex_session_plugin passes (no Codex process running, #561); updates
    // is info (the launch update check's setting, local files only); hook_node
    // passes (the PATH node meets the floor); legacy_dirs passes (no pre-XDG dir);
    // legacy_scope passes (no pre-1.0.0 install); grant_seal passes (no
    // workspace entries: nothing to seal, #819); stray_workit passes (no
    // .workit state outside a repo, #892); requests is info (off, #1367);
    // native_runtime is info (no workit-native installed and opt-in off, #1253/#1254);
    // helper_models is info (OpenCode's config is there and no role has a model, #1515).
    expect(report.doctor).toEqual({
      ok: false,
      passed: 48,
      warned: 1,
      failed: 1,
      total: 50,
      fixes: 1,
    });
    expect(report.logs).toEqual({ files: 0, events: 0 });
    expect(report.installs).toEqual({ installed: 0, started: 0, required_failures: 0 });
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "report doctor counts are exact against a controlled isolated fixture",
  () => {
    const fixture = makeDoctorFixture();
    const bin = binDirWithRuntimes(fixture.root);
    try {
      const report = buildReliabilityReport({
        now: () => new Date(0),
        doctor: {
          home: fixture.home,
          configDir: fixture.configDir,
          stateDir: fixture.stateDir,
          dev: fixture.dev,
          cwd: fixture.cwd,
          opencodeConfig: fixture.opencodeConfig,
          env: hermeticEnv(fixture.home, bin),
        },
      });
      // node+bun on PATH but no git: exactly the utility check fails; codex_pin passes (absent).
      // session_hook passes (no workspace configured).
      // Counts include both provider identity checks (pass with no Git remote)
      // and the workspace_lock check (pass with no metadata lock); workit_on_path
      // warns (no workit on the isolated PATH); hook_issued_sessions passes (no
      // Claude Code or Codex plugin hook); heavy_scope is info (no
      // systemd-run on the isolated PATH, #325); hook_deadline passes (no
      // hook skips recorded, #309); checks_config passes (no checks config at
      // the repo root, #354); plugin_files passes (no registered host plugin,
      // #394); the *_permissions rows are info (no host permission
      // block, #297); grant_endpoint and grant_remotes pass (no workspace grants, #431, #549); hook_runs and the
      // *_grant_rules rows are info (#419, #433); codex_session_plugin passes
      // (no Codex process running, #561); updates is info (the launch update
      // check's setting, local files only); legacy_dirs passes (no pre-XDG dir);
      // legacy_scope passes (no pre-1.0.0 install); grant_seal passes (no
      // workspace entries: nothing to seal, #819); stray_workit passes (no
      // .workit state outside a repo, #892); requests is info (off, #1367);
      // native_runtime is info (no workit-native installed and opt-in off, #1253/#1254);
      // helper_models is info (OpenCode's config is there and no role has a model, #1515).
      expect(report.doctor).toEqual({
        ok: false,
        passed: 48,
        warned: 1,
        failed: 1,
        total: 50,
        fixes: 1,
      });
    } finally {
      fixture.cleanup();
    }
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "report log counts reflect real logger writes",
  () => {
    const root = tmp("wk-report-log-");
    const stateDir = path.join(root, "state");
    const logDir = path.join(stateDir, "logs");
    mkdirSync(logDir, { recursive: true });
    try {
      const log = createLogger({ stateDir });
      log.info("alpha");
      log.warn("beta", { k: 1 });
      const report = buildReliabilityReport({ now: () => new Date(0), logDir });
      expect(report.logs).toEqual({ files: 1, events: 2 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "report install counts are exact and not hardcoded",
  () => {
    const defaulted = buildReliabilityReport({ now: () => new Date(0) });
    expect(defaulted.installs).toEqual({ installed: 0, started: 0, required_failures: 0 });

    const overridden = buildReliabilityReport({
      now: () => new Date(0),
      installs: { installed: 3, started: 2, required_failures: 1 },
    });
    expect(overridden.installs).toEqual({ installed: 3, started: 2, required_failures: 1 });
  },
  SLOW_TEST_TIMEOUT_MS,
);
