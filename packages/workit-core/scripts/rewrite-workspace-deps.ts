#!/usr/bin/env bun
// Release-sync before publish: rewrite every internal workspace:* dependency to
// ^<released version> in the platform packages, and mirror the core version +
// canonical URLs into the host plugin manifests. Neither npm nor
// bun rewrites workspace:*, so a packed tarball with it silently drops the
// dependency (RR-01/AR-03). Runs as semantic-release prepareCmd (after the
// version bumps, before the npm publish phase); the writes stay in CI and never
// reach the repo (semantic-release does not commit back).
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { platformPackages } from "../../../crates/workit-native/scripts/pack-native-package.mjs";
import { PROGRAM_TARGETS } from "../src/core/program-bin.mjs";

const root = process.argv[2]
  ? resolve(process.argv[2])
  : resolve(import.meta.dir, "..", "..", "..");
const nativeReleaseDir = process.env.WORKIT_NATIVE_RELEASE_DIR?.trim() ?? "";
const core = JSON.parse(readFileSync(resolve(root, "packages/workit-core/package.json"), "utf8"));
if (!core.version || typeof core.version !== "string") {
  throw new Error(
    `workit-core version missing in ${resolve(root, "packages/workit-core/package.json")}`,
  );
}
for (const pkg of [
  "workit-mcp",
  "workit-cli",
  "workit-opencode",
  "workit-codex",
  "workit-antigravity",
  "workit-claude-code",
]) {
  const file = resolve(root, `packages/${pkg}/package.json`);
  const data = JSON.parse(readFileSync(file, "utf8"));
  // devDependencies too: every adapter bundles core (and the MCP server) into
  // dist/, so they are build-time only (N19) and npm never installs them, but
  // a published manifest must still never carry workspace:*.
  const groups = [data.dependencies, data.devDependencies].filter(Boolean);
  let touched = groups.length > 0;
  for (const deps of groups)
    for (const name of Object.keys(deps)) {
      if (name.startsWith("@workit-dev/")) deps[name] = `^${core.version}`;
    }
  // Release-only stamping: main stays free of unpublished @workit-dev/native-*
  // deps so `bun install --frozen-lockfile` succeeds in dev/CI. At release time
  // WORKIT_NATIVE_RELEASE_DIR is set and workit-cli carries exact semver pins
  // for the optional platform packages: Rust's six, and the compiled program's
  // for each system its switch names.
  if (nativeReleaseDir && pkg === "workit-cli") {
    data.optionalDependencies ??= {};
    for (const { name } of platformPackages(PROGRAM_TARGETS))
      data.optionalDependencies[name] = core.version;
    touched = true;
  }
  if (!touched) continue;
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}
// The root marketplace index carries no release version; only the package
// plugin manifest is versioned at release time.
for (const file of [
  resolve(root, "packages/workit-codex/.codex-plugin/plugin.json"),
  resolve(root, "packages/workit-claude-code/.claude-plugin/plugin.json"),
  resolve(root, "packages/workit-antigravity/plugin.json"),
]) {
  const data = JSON.parse(readFileSync(file, "utf8"));
  data.version = core.version;
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}
