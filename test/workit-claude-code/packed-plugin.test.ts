// S14 packaging gate: the packed npm tarball is the plugin Claude Code
// installs from the marketplace's npm source. It must carry the built
// payload, resolve dist/ (no monorepo next to it), and, when a Claude Code
// CLI is available (WORKIT_CLAUDE_BIN in CI, or `claude` on PATH), pass
// `claude plugin validate --strict` and install from a local marketplace in
// an isolated config dir.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { claudeWorkitInstalls } from "@/packages/workit-cli/src/admin/host-install";
import { fixture, tempRoot, withProtectedMain } from "@/test/workit-core/hooks/hook-fixtures";
import {
  extractTarball,
  listTarball,
  packWorkspacePackages,
  REPO_ROOT,
} from "@/test/shared/helpers/packages";
import { runHook } from "./plugin-helpers";

const PACKAGE = "@workit-dev/claude-code";
const TREE_VERSION = JSON.parse(
  readFileSync(path.join(REPO_ROOT, "packages", "workit-core", "package.json"), "utf8"),
).version as string;
const cleanup: string[] = [];
afterAll(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
});

const packed = () => packWorkspacePackages().find((pack) => pack.packageName === PACKAGE)!;

const claudeBin = (): string | null => {
  const explicit = process.env.WORKIT_CLAUDE_BIN;
  if (explicit) return existsSync(explicit) ? explicit : null;
  const probe = spawnSync("claude", ["--version"], { encoding: "utf8" });
  return probe.status === 0 ? "claude" : null;
};

/** The extracted package laid out as Claude's plugin cache holds it. */
let extracted: string | null = null;
const pluginFromTarball = () => {
  if (extracted) return extracted;
  const { root, packageDir } = extractTarball(packed().tarball);
  cleanup.push(root);
  extracted = packageDir;
  return packageDir;
};

test(
  "the packed tarball carries the built plugin payload and no sources or evals",
  () => {
    const files = listTarball(packed().tarball);
    for (const required of [
      ".claude-plugin/plugin.json",
      "hooks/catch-up-band.tsx",
      "hooks/catch-up-flow.ts",
      "hooks/catch-up-view.ts",
      "hooks/hooks.json",
      "hooks/register.tsx",
      "hooks/requests-flow.ts",
      "hooks/sessions-view.ts",
      "types/index.d.ts",
      "bin/workit-hook.mjs",
      "bin/workit",
      "agents/verifier.md",
      "agents/reviewer.md",
      "agents/implementer.md",
      "dist/workit-hook.js",
      "dist/catch-up.js",
      "dist/requests.js",
      "dist/workit.js",
      "skills/review/SKILL.md",
      "assets/templates/workit-contract.md",
      "package.json",
      "README.md",
    ])
      expect(files, required).toContain(required);
    expect(files.filter((file) => /^(src|scripts|evals)\//.test(file))).toEqual([]);
    const pkg = JSON.parse(readFileSync(path.join(pluginFromTarball(), "package.json"), "utf8"));
    // Release parity: no workspace protocol survives into the published manifest.
    expect(JSON.stringify(pkg)).not.toContain("workspace:");
    const manifest = JSON.parse(
      readFileSync(path.join(pluginFromTarball(), ".claude-plugin", "plugin.json"), "utf8"),
    );
    // The release-time rewrite (rewrite-workspace-deps.ts, which the pack
    // sandbox runs too) mirrors the tree's core version into plugin.json, the
    // version Claude reads. Derived from the tree, so a release on main can't
    // break this; the plugin package.json lockstep is the manifest sync's job
    // (plugin.test.ts).
    expect(manifest.version).toBe(TREE_VERSION);
  },
  { timeout: 300_000 },
);

test(
  "given the packed tarball, the hook launcher resolves dist/ and denies a write to the user's grants file",
  async () => {
    const plugin = pluginFromTarball();
    await withProtectedMain((configDir) => {
      const cwd = tempRoot("workit-claude-packed-");
      cleanup.push(cwd);
      const run = runHook(
        plugin,
        fixture("claude-code", "pre-tool-use-bash", cwd, {
          tool_input: { command: `rm ${configDir.replaceAll("\\", "/")}/workspaces.json` },
        }),
      );
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.stringify(run.json)).toContain('"permissionDecision":"deny"');
    });
    if (process.platform !== "win32") {
      const cli = spawnSync(path.join(plugin, "bin", "workit"), ["--version"], {
        encoding: "utf8",
        env: { ...process.env, WORKIT_SHIM_TRACE: "1" },
        timeout: 60_000,
      });
      expect(cli.status, cli.stderr).toBe(0);
      expect(cli.stderr).toContain("workit-shim: dist");
    }
  },
  { timeout: 300_000 },
);

/**
 * Warnings a newer Claude Code's `plugin validate --strict` raises that Workit
 * accepts: the claude.ai plugin directory refuses a plugin with a bin/ folder,
 * while Claude Code loads it and puts its files on PATH, which is how
 * `workit` reaches the agent's shell. Any other warning still fails (#1060).
 */
const ACCEPTED_WARNINGS = [/^bin: claude\.ai refuses a plugin with files in its bin\/ folder/u];

/** The `❯ <part>: <text>` lines of the validator's warning blocks. */
const warningLines = (output: string): string[] => {
  const found: string[] = [];
  let inWarnings = false;
  for (const line of output.split("\n")) {
    if (/^\S*\s*⚠ Found \d+ /u.test(line)) inWarnings = true;
    else if (/^\S/u.test(line)) inWarnings = false;
    else if (inWarnings) {
      const warning = /^\s+❯ (.+)$/u.exec(line)?.[1];
      if (warning) found.push(warning);
    }
  }
  return found;
};

/** Strict validation passes, or fails only on warnings Workit accepts. */
const expectStrictValid = (run: { status: number | null; stdout: string; stderr: string }) => {
  const output = run.stdout + run.stderr;
  if (run.status === 0) return;
  // An error is never accepted, whatever warnings print beside it.
  expect(/\bFound \d+ errors?\b|^\s*(?:✘\s*)?Error\b/imu.test(output), output).toBe(false);
  const warnings = warningLines(output);
  expect(warnings.length, output).toBeGreaterThan(0);
  expect(
    warnings.filter((warning) => !ACCEPTED_WARNINGS.some((accepted) => accepted.test(warning))),
    output,
  ).toEqual([]);
};

test("given validator output, only the accepted bin/ warning is tolerated and any other strict warning fails", () => {
  const bin =
    "⚠ Found 1 warning:\n\n  ❯ bin: claude.ai refuses a plugin with files in its bin/ folder, though Claude Code loads it.\n\nProvides:\n\n  ❯ bin: workit\n";
  expect(warningLines(bin)).toEqual([
    "bin: claude.ai refuses a plugin with files in its bin/ folder, though Claude Code loads it.",
  ]);
  expect(() => expectStrictValid({ status: 1, stdout: bin, stderr: "" })).not.toThrow();
  const icon =
    "⚠ Found 1 plugin directory warning:\n  ❯ .claude-plugin/plugin.json icon: No icon (ICON_MISSING).\n";
  expect(() => expectStrictValid({ status: 1, stdout: icon, stderr: "" })).toThrow();
  expect(() =>
    expectStrictValid({ status: 1, stdout: "✘ Validation failed", stderr: "" }),
  ).toThrow();
  const withError = `✘ Found 1 error:\n  ❯ plugin.json: name: Required\n\n${bin}`;
  expect(() => expectStrictValid({ status: 1, stdout: withError, stderr: "" })).toThrow();
});

test("given the Claude Code plugin, it ships a square PNG icon the plugin directory accepts", () => {
  const icon = readFileSync(
    path.join(REPO_ROOT, "packages/workit-claude-code/.claude-plugin/icon.png"),
  );
  expect(icon.subarray(1, 4).toString()).toBe("PNG");
  const [width, height] = [icon.readUInt32BE(16), icon.readUInt32BE(20)];
  expect(width).toBe(height);
  expect(width).toBeGreaterThanOrEqual(512);
  expect(width).toBeLessThanOrEqual(2048);
  expect(icon.length).toBeLessThan(2 * 1024 * 1024);
});

const claude = claudeBin();
test.skipIf(claude === null)(
  "given the packed tarball, claude plugin validate --strict passes and a local marketplace installs it",
  () => {
    const plugin = pluginFromTarball();
    const home = mkdtempSync(path.join(os.tmpdir(), "workit-claude-home-"));
    cleanup.push(home);
    const env = {
      ...process.env,
      HOME: home,
      CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
      USERPROFILE: home,
    };
    const run = (args: string[]) =>
      spawnSync(claude!, args, { encoding: "utf8", env, cwd: home, timeout: 120_000 });
    expectStrictValid(run(["plugin", "validate", "--strict", plugin]));
    expectStrictValid(run(["plugin", "validate", "--strict", REPO_ROOT]));
    // A directory marketplace whose entry points at the extracted package
    // stands in for the npm source (same payload, no registry).
    const market = path.join(home, "market");
    mkdirSync(path.join(market, ".claude-plugin"), { recursive: true });
    writeFileSync(
      path.join(market, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        name: "workit",
        description: "packed candidate",
        owner: { name: "BrainerVirus" },
        plugins: [{ name: "workit", description: "packed candidate", source: "./workit" }],
      }),
    );
    spawnSync("cp", ["-R", plugin, path.join(market, "workit")]);
    expect(run(["plugin", "marketplace", "add", market]).status).toBe(0);
    const installed = run(["plugin", "install", "workit@workit"]);
    expect(installed.status, installed.stdout + installed.stderr).toBe(0);
    const installs = claudeWorkitInstalls(home, env);
    expect(installs).toHaveLength(1);
    // Claude records the version plugin.json declares.
    expect(installs[0].version).toBe(
      JSON.parse(readFileSync(path.join(plugin, ".claude-plugin", "plugin.json"), "utf8")).version,
    );
    expect(installs[0].version).toBe(TREE_VERSION);
    expect(existsSync(path.join(installs[0].installPath, "dist", "workit-hook.js"))).toBe(true);
  },
  { timeout: 300_000 },
);
