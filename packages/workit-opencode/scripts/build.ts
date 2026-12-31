#!/usr/bin/env bun
// Build the self-contained OpenCode plugin entry (dist/plugin.js) and copy the
// deterministic assets root containing the method skills, rendered for OpenCode.
// Runs from the repo (where workspace deps resolve); target dir defaults to the
// package dir and can be overridden for the pack sandbox.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  WORKIT_METHOD_SKILLS,
  copySkillForHost,
  skillManifestNames,
  validateSkillManifests,
} from "../../workit-core/src/core/skill-manifests";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(scriptDir, "..");
const repoRoot = path.resolve(pkgDir, "..", "..");
const coreDir = path.resolve(pkgDir, "..", "workit-core");
const target = process.argv[2] ? path.resolve(process.argv[2]) : pkgDir;

const isRegularFile = (file: string): boolean => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};
const sourceNames = skillManifestNames(path.join(coreDir, "skills"));
const missingSource = WORKIT_METHOD_SKILLS.filter((name) => !sourceNames.includes(name));
if (missingSource.length)
  throw new Error(`missing Workit method skills: ${missingSource.join(", ")}`);

const dist = path.join(target, "dist");
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

// dist/plugin.js is the server plugin (`.`); dist/tui.js the TUI plugin (`./tui`).
for (const [entry, out] of [
  ["src/index.ts", "plugin.js"],
  ["src/tui/index.ts", "tui.js"],
]) {
  const build = spawnSync(
    "bun",
    [
      "build",
      path.join(pkgDir, entry),
      "--outfile",
      path.join(dist, out),
      "--target",
      "node",
      "--format",
      "esm",
      // The terminal app puts its own copy in the place of this import (src/tui/secret.ts).
      "--define",
      'HOST_DRAWING="@opentui/core"',
      "--external",
      "@opentui/core",
    ],
    { encoding: "utf8" },
  );
  if (build.status !== 0) {
    console.error(build.stderr);
    process.exit(1);
  }
}

// Deterministic assets: only the policy-selected method skills.
const assets = path.join(target, "assets");
rmSync(assets, { recursive: true, force: true });
const skills = path.join(assets, "skills");
mkdirSync(skills, { recursive: true });
for (const name of WORKIT_METHOD_SKILLS) {
  const source = path.join(coreDir, "skills", name);
  if (!existsSync(source)) throw new Error(`missing Workit method skill: ${source}`);
  copySkillForHost(source, path.join(skills, name), "opencode");
}
const packagedWorkitError = validateSkillManifests(
  skills,
  WORKIT_METHOD_SKILLS,
  "opencode Workit packaged skills",
);
if (packagedWorkitError) throw new Error(packagedWorkitError);

// Bundle wk_wasm.wasm into assets/wk_wasm.wasm when supplied by release CI
// (WORKIT_WASM_SOURCE — fails hard if empty or missing so a release never
// ships without Wasm) or automatically when a local release Wasm artifact
// exists.
let bundledWasm = false;
if (process.env.WORKIT_WASM_SOURCE !== undefined) {
  const envWasmSource = process.env.WORKIT_WASM_SOURCE.trim();
  if (!envWasmSource) {
    throw new Error("WORKIT_WASM_SOURCE is set but empty");
  }
  const resolvedWasm = path.resolve(envWasmSource);
  if (!isRegularFile(resolvedWasm)) {
    throw new Error(`WORKIT_WASM_SOURCE is not a regular file: ${resolvedWasm}`);
  }
  copyFileSync(resolvedWasm, path.join(assets, "wk_wasm.wasm"));
  bundledWasm = true;
} else {
  const checkoutWasm = path.join(
    repoRoot,
    "target",
    "wasm32-unknown-unknown",
    "release",
    "wk_wasm.wasm",
  );
  if (isRegularFile(checkoutWasm)) {
    copyFileSync(checkoutWasm, path.join(assets, "wk_wasm.wasm"));
    bundledWasm = true;
  }
}

console.log(
  `opencode: built dist/plugin.js + ${WORKIT_METHOD_SKILLS.length} method skills${bundledWasm ? " + assets/wk_wasm.wasm" : ""} (${target})`,
);
