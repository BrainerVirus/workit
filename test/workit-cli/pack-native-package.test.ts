// #1254 Slice 13: validates `@workit-dev/native-<os>-<cpu>` platform package
// staging across all six CI targets (os/cpu/libc, .exe naming on Windows,
// executable permissions on Unix, and OIDC provenance config).
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  NATIVE_TARGETS,
  stageNativePackage,
} from "@/crates/workit-native/scripts/pack-native-package.mjs";

const tmp = mkdtempSync(path.join(os.tmpdir(), "workit-pack-native-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test("Given all six #1254 targets, When stageNativePackage runs, Then each staged package has matching os/cpu/libc, provenance, executable bit, and exact bin filename", () => {
  const sampleBin = path.join(tmp, "sample-workit-native");
  writeFileSync(sampleBin, Buffer.from("fake-native-binary-bytes"));

  for (const [target, spec] of Object.entries(NATIVE_TARGETS)) {
    const outDir = path.join(tmp, `out-${target}`);
    const staged = stageNativePackage({
      target,
      binary: sampleBin,
      version: "4.5.0",
      outDir,
    });

    expect(staged.name).toBe(`@workit-dev/native-${target}`);
    const manifest = JSON.parse(readFileSync(staged.manifestPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(manifest.name).toBe(`@workit-dev/native-${target}`);
    expect(manifest.version).toBe("4.5.0");
    expect(manifest.os).toEqual([spec.os]);
    expect(manifest.cpu).toEqual([spec.cpu]);
    if (spec.libc) expect(manifest.libc).toEqual([spec.libc]);
    else expect(manifest.libc).toBeUndefined();
    expect(manifest.bin).toEqual({ "workit-native": `bin/${spec.exe}` });
    expect(manifest.files).toEqual([`bin/${spec.exe}`]);
    expect(manifest.publishConfig).toEqual({ access: "public", provenance: true });

    const binEntries = readdirSync(path.join(staged.stageDir, "bin"));
    expect(binEntries).toEqual([spec.exe]);
    expect(readFileSync(staged.binaryPath).equals(readFileSync(sampleBin))).toBe(true);
    if (spec.os !== "win32" && process.platform !== "win32") {
      expect(statSync(staged.binaryPath).mode & 0o777).toBe(0o755);
    }
  }
});

test("Given an invalid target or semver, When stageNativePackage runs, Then it throws a clear validation error", () => {
  const sampleBin = path.join(tmp, "sample-invalid");
  writeFileSync(sampleBin, "bytes");

  expect(() =>
    stageNativePackage({ target: "freebsd-x64", binary: sampleBin, version: "1.0.0", outDir: tmp }),
  ).toThrow("unsupported target");
  expect(() =>
    stageNativePackage({
      target: "linux-x64",
      binary: sampleBin,
      version: "not-semver",
      outDir: tmp,
    }),
  ).toThrow("invalid semver");
});
