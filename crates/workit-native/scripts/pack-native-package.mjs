#!/usr/bin/env node
// Builds a publish-ready `@workit-dev/native-<os>-<cpu>` (Rust) or, with
// `--kind program`, `@workit-dev/program-<os>-<cpu>` (the compiled program,
// docs/agents/compiled.md) platform package
// directory (and optional `.tgz` tarball via `npm pack`) for any of the six
// #1254 targets. Never writes a POSIX script beside `workit-native.exe` on
// Windows (docs/agents/native.md#the-name-on-windows).
//
// Usage:
//   node crates/workit-native/scripts/pack-native-package.mjs \
//     --target <linux-x64|linux-arm64|darwin-arm64|darwin-x64|win32-x64|win32-arm64> \
//     --binary <path-to-workit-native[.exe]> \
//     --version <semver> \
//     --out <dir> \
//     [--kind program] [--stage-only]
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Six #1254 targets. Static musl Linux binaries run on both glibc and musl
 * hosts, so Linux manifests intentionally omit `libc` (npm skips `"libc": ["musl"]`
 * optional packages on glibc Linux hosts such as Ubuntu, Debian, and WSL).
 */
export const NATIVE_TARGETS = {
  "linux-x64": { os: "linux", cpu: "x64", exe: "workit-native" },
  "linux-arm64": { os: "linux", cpu: "arm64", exe: "workit-native" },
  "darwin-arm64": { os: "darwin", cpu: "arm64", exe: "workit-native" },
  "darwin-x64": { os: "darwin", cpu: "x64", exe: "workit-native" },
  "win32-x64": { os: "win32", cpu: "x64", exe: "workit-native.exe" },
  "win32-arm64": { os: "win32", cpu: "arm64", exe: "workit-native.exe" },
};

/** What each kind of platform package holds. glibc alone: `bun compile` makes no program for musl. */
const KINDS = {
  native: { exe: "workit-native", what: "native Rust runtime", directory: "crates/workit-native" },
  program: {
    exe: "workit-program",
    what: "command and hooks, compiled",
    directory: "packages/workit-cli",
    libc: ["glibc"],
  },
};

/**
 * The platform packages of a release: Rust for every system, and the compiled program for
 * those its switch names (PROGRAM_TARGETS in packages/workit-core/src/core/program-bin.mjs).
 * @param {readonly string[]} programTargets
 * @returns {{ kind: "native" | "program", target: string, name: string }[]}
 */
export const platformPackages = (programTargets) =>
  [
    ...Object.keys(NATIVE_TARGETS).map((target) => ({ kind: "native", target })),
    ...programTargets.map((target) => ({ kind: "program", target })),
  ].map((one) => ({ ...one, name: `@workit-dev/${one.kind}-${one.target}` }));

/** @param {string} name */
export const isPlatformPackage = (name) => /^@workit-dev\/(?:native|program)-/.test(name);

/** @param {"native" | "program"} kind @param {string} target */
export const platformExe = (kind, target) =>
  target.startsWith("win32-") ? `${KINDS[kind].exe}.exe` : KINDS[kind].exe;

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function stageNativePackage({ target, binary, version, outDir, kind = "native" }) {
  const spec = NATIVE_TARGETS[target];
  if (!spec) {
    throw new Error(
      `unsupported target "${target}" (expected one of ${Object.keys(NATIVE_TARGETS).join(", ")})`,
    );
  }
  if (!SEMVER_RE.test(version ?? "")) {
    throw new Error(`invalid semver version "${version}"`);
  }
  const src = path.resolve(binary);
  if (!statSync(src).isFile()) {
    throw new Error(`binary is not a regular file: ${src}`);
  }

  const { what, directory, libc } = KINDS[kind];
  const exe = platformExe(kind, target);
  const pkgName = `@workit-dev/${kind}-${target}`;
  const stageDir = path.resolve(outDir, `${kind}-${target}`);
  const binDir = path.join(stageDir, "bin");
  mkdirSync(binDir, { recursive: true });

  const destBin = path.join(binDir, exe);
  copyFileSync(src, destBin);
  if (spec.os !== "win32") chmodSync(destBin, 0o755);
  // The Windows launcher compares it before it starts the program (install/launcher.ts).
  const size = kind === "program" && spec.os === "win32" ? [`bin/${exe}.size`] : [];
  for (const file of size) writeFileSync(path.join(stageDir, file), `${statSync(destBin).size}\n`);

  const manifest = {
    name: pkgName,
    version,
    description: `Workit ${what} for ${target}`,
    license: "MIT",
    repository: {
      type: "git",
      url: "git+https://github.com/BrainerVirus/workit.git",
      directory,
    },
    os: [spec.os],
    cpu: [spec.cpu],
    ...(libc && spec.os === "linux" ? { libc } : {}),
    files: [`bin/${exe}`, ...size],
    bin: {
      [KINDS[kind].exe]: `bin/${exe}`,
    },
    preferUnplugged: true,
    publishConfig: {
      access: "public",
      provenance: true,
    },
  };

  const manifestPath = path.join(stageDir, "package.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return {
    name: pkgName,
    target,
    stageDir,
    manifestPath,
    binaryPath: destBin,
    bytes: statSync(destBin).size,
    manifest,
  };
}

export function packNativePackage(options) {
  const staged = stageNativePackage(options);
  if (options.stageOnly) return { ...staged, tarballPath: null };
  const windows = process.platform === "win32";
  const res = spawnSync(
    "npm",
    ["pack", "--json", "--pack-destination", path.resolve(options.outDir)],
    {
      cwd: staged.stageDir,
      encoding: "utf8",
      shell: windows,
      timeout: 60_000,
    },
  );
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`npm pack failed (${res.status}): ${(res.stderr || res.stdout).trim()}`);
  }
  const parsed = JSON.parse(res.stdout.trim());
  const filename = Array.isArray(parsed) ? parsed[0]?.filename : parsed?.filename;
  if (!filename) throw new Error(`npm pack returned no filename: ${res.stdout.trim()}`);
  return { ...staged, tarballPath: path.resolve(options.outDir, filename) };
}

const parseArgs = (argv) => {
  const out = {
    target: "",
    binary: "",
    version: "",
    outDir: "",
    kind: "native",
    stageOnly: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--stage-only") out.stageOnly = true;
    else if (arg === "--target") out.target = argv[(i += 1)] ?? "";
    else if (arg === "--binary") out.binary = argv[(i += 1)] ?? "";
    else if (arg === "--version") out.version = argv[(i += 1)] ?? "";
    else if (arg === "--kind") out.kind = argv[(i += 1)] ?? "";
    else if (arg === "--out") out.outDir = argv[(i += 1)] ?? "";
    else throw new Error(`unknown argument: ${arg}`);
  }
  return out;
};

if (import.meta.main) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const result = packNativePackage(args);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
  }
}
