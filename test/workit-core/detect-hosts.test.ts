import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  detectHosts,
  emptyDetection,
  preselectedPlatforms,
} from "@/packages/workit-cli/src/admin/detect-hosts";

const tmp = (prefix: string) => mkdtempSync(path.join(os.tmpdir(), prefix));

function envWith(home: string, bins: string): NodeJS.ProcessEnv {
  return { HOME: home, PATH: bins };
}

test("empty home detects nothing and configures nothing", () => {
  const home = tmp("wf-detect-empty-");
  const bins = tmp("wf-detect-empty-bin-");
  try {
    const found = detectHosts({ env: envWith(home, bins) });
    for (const host of ["opencode", "codex", "claude-code"] as const) {
      expect(found[host], host).toEqual({ detected: false, configured: false });
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(bins, { recursive: true, force: true });
  }
});

test("CLI on PATH detects the host without configuring it", () => {
  const home = tmp("wf-detect-bin-");
  const bins = tmp("wf-detect-bin-dir-");
  try {
    writeFileSync(path.join(bins, "opencode"), "#!/usr/bin/env bash\n", { mode: 0o755 });
    writeFileSync(path.join(bins, "codex"), "#!/usr/bin/env bash\n", { mode: 0o755 });
    const found = detectHosts({ home, env: envWith(home, bins) });
    expect(found.opencode).toEqual({ detected: true, configured: false });
    expect(found.codex).toEqual({ detected: true, configured: false });
    expect(found["claude-code"].detected).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(bins, { recursive: true, force: true });
  }
});

test("config directories do not detect host presence; registrations mark configured", () => {
  const home = tmp("wf-detect-cfg-");
  const bins = tmp("wf-detect-cfg-bin-");
  try {
    mkdirSync(path.join(home, ".config", "opencode"), { recursive: true });
    writeFileSync(
      path.join(home, ".config", "opencode", "opencode.json"),
      JSON.stringify({ plugins: ["@workit-dev/opencode"] }),
      "utf8",
    );
    mkdirSync(path.join(home, ".codex"), { recursive: true });
    const found = detectHosts({ env: envWith(home, bins) });
    expect(found.opencode).toEqual({ detected: false, configured: true });
    expect(found.codex).toEqual({ detected: false, configured: false });
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(bins, { recursive: true, force: true });
  }
});

test("version-manager CLIs detect without a PATH entry", () => {
  const home = tmp("wf-detect-fnm-");
  const bins = tmp("wf-detect-fnm-bin-");
  try {
    // fnm layout: node-versions/<v>/installation/bin/<tool>.
    const fnmBin = path.join(home, ".local", "share", "fnm", "node-versions", "v22.19.0");
    mkdirSync(path.join(fnmBin, "installation", "bin"), { recursive: true });
    writeFileSync(path.join(fnmBin, "installation", "bin", "codex"), "#!/usr/bin/env bash\n", {
      mode: 0o755,
    });
    // nvm layout: versions/node/<v>/bin/<tool>.
    const nvmBin = path.join(home, ".nvm", "versions", "node", "v22.19.0", "bin");
    mkdirSync(nvmBin, { recursive: true });
    writeFileSync(path.join(nvmBin, "opencode"), "#!/usr/bin/env bash\n", { mode: 0o755 });
    const found = detectHosts({ home, env: envWith(home, bins) });
    expect(found.codex).toEqual({ detected: true, configured: false });
    expect(found.opencode).toEqual({ detected: true, configured: false });
    expect(found["claude-code"].detected).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(bins, { recursive: true, force: true });
  }
});

test("preselectedPlatforms includes all detected supported hosts", () => {
  const found = {
    ...emptyDetection(),
    opencode: { detected: true, configured: false },
    codex: { detected: true, configured: false },
  };
  expect(preselectedPlatforms(found)).toEqual(["opencode", "codex"]);
  expect(preselectedPlatforms(emptyDetection())).toEqual([]);
});
