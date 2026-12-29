#!/usr/bin/env bun
// Pack-only release-candidate gate (Task 24, AR-01/AR-02, CA-33): pack every
// workspace package into fresh local tarballs, verify the candidate, and exit
// nonzero on any failure. Runs before semantic-release in the release job;
// never publishes, tags, or touches a registry or marketplace.
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  NATIVE_TARGETS,
  stageNativePackage,
} from "../crates/workit-native/scripts/pack-native-package.mjs";
import {
  listTarball,
  packReleaseCandidate,
  readTarballFile,
} from "../test/shared/helpers/packages.ts";
import { verifyReleaseCandidateDeterministicSlice } from "../test/acceptance/harness.ts";
import { verifyBundleSources } from "../packages/workit-core/scripts/verify-bundle-sources.ts";

const bundleCheck = verifyBundleSources(process.cwd());
if (bundleCheck.failures.length) {
  console.error("adapter bundles would not inline the workspace's own sources:");
  for (const failure of bundleCheck.failures) console.error(`  - ${failure}`);
  process.exit(1);
}

const packs = packReleaseCandidate();
for (const pack of packs) {
  console.log(`${pack.packageName}\t${pack.sha256}\t${pack.tarball}`);
}
console.log(`verified ${packs.length} local tarballs`);

// When release CI supplies the six native binaries, verify every target stages
// cleanly offline (never touching the registry) and the packed CLI manifest
// carries exact optionalDependencies for all six targets.
const nativeReleaseDir = process.env.WORKIT_NATIVE_RELEASE_DIR?.trim();
if (nativeReleaseDir) {
  const coreManifest = JSON.parse(
    readFileSync(path.resolve(process.cwd(), "packages/workit-core/package.json"), "utf8"),
  ) as { version: string };
  const cliPack = packs.find((pack) => pack.packageName === "@workit-dev/cli");
  if (!cliPack) throw new Error("release candidate missing @workit-dev/cli tarball");
  const cliManifest = JSON.parse(readTarballFile(cliPack.tarball, "package.json")) as {
    optionalDependencies?: Record<string, string>;
  };
  const stageRoot = mkdtempSync(path.join(os.tmpdir(), "workit-rc-native-"));
  try {
    const targets = Object.entries(NATIVE_TARGETS) as Array<
      [keyof typeof NATIVE_TARGETS, (typeof NATIVE_TARGETS)[keyof typeof NATIVE_TARGETS]]
    >;
    for (const [target, spec] of targets) {
      const binary = path.resolve(nativeReleaseDir, `native-${target}`, spec.exe);
      let isFile = false;
      try {
        isFile = statSync(binary).isFile();
      } catch {
        isFile = false;
      }
      if (!isFile) {
        throw new Error(`missing native release binary for ${target}: ${binary}`);
      }
      const staged = stageNativePackage({
        target,
        binary,
        version: coreManifest.version,
        outDir: stageRoot,
      });
      const expectedDep = `@workit-dev/native-${target}`;
      const actualRange = cliManifest.optionalDependencies?.[expectedDep];
      if (actualRange !== coreManifest.version) {
        throw new Error(
          `packed @workit-dev/cli optionalDependencies.${expectedDep} is ${actualRange}, expected ${coreManifest.version}`,
        );
      }
      console.log(`staged ${staged.name}@${staged.manifest.version}\t${staged.bytes} bytes`);
    }
    console.log(`verified ${targets.length} staged native packages`);
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
  }
}

// When release CI supplies wk_wasm.wasm, verify the packed @workit-dev/opencode
// tarball actually contains assets/wk_wasm.wasm.
const wasmSource = process.env.WORKIT_WASM_SOURCE?.trim();
if (wasmSource) {
  const opencodePack = packs.find((pack) => pack.packageName === "@workit-dev/opencode");
  if (!opencodePack) throw new Error("release candidate missing @workit-dev/opencode tarball");
  if (!listTarball(opencodePack.tarball).includes("assets/wk_wasm.wasm")) {
    throw new Error("packed @workit-dev/opencode tarball is missing assets/wk_wasm.wasm");
  }
  console.log("verified @workit-dev/opencode tarball bundles assets/wk_wasm.wasm");
}

const slice = verifyReleaseCandidateDeterministicSlice();
if (!slice.ok) {
  console.error("release-candidate deterministic slice failed:");
  for (const reason of slice.reasons) console.error(`  - ${reason}`);
  process.exit(1);
}
console.log(
  "release-candidate deterministic slice passed (live 54-run qualification still requires authorization)",
);
