// #1254 Slice 13: validates `@workit-dev/native-<os>-<cpu>` platform package
// staging across all six CI targets (os/cpu, no libc on static musl Linux so
// glibc hosts install cleanly, .exe naming on Windows, executable permissions
// on Unix, and OIDC provenance config).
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

const EXPECTED_TARGETS = [
  { target: "linux-x64", os: "linux", cpu: "x64", exe: "workit-native" },
  { target: "linux-arm64", os: "linux", cpu: "arm64", exe: "workit-native" },
  { target: "darwin-arm64", os: "darwin", cpu: "arm64", exe: "workit-native" },
  { target: "darwin-x64", os: "darwin", cpu: "x64", exe: "workit-native" },
  { target: "win32-x64", os: "win32", cpu: "x64", exe: "workit-native.exe" },
  { target: "win32-arm64", os: "win32", cpu: "arm64", exe: "workit-native.exe" },
] as const;

test("Given all six #1254 targets, When stageNativePackage runs, Then each staged package matches the independent target table with no libc filter on static Linux", () => {
  expect(Object.keys(NATIVE_TARGETS).toSorted()).toEqual(
    EXPECTED_TARGETS.map((entry) => entry.target).toSorted(),
  );

  const sampleBin = path.join(tmp, "sample-workit-native");
  writeFileSync(sampleBin, Buffer.from("fake-native-binary-bytes"));

  for (const expected of EXPECTED_TARGETS) {
    const outDir = path.join(tmp, `out-${expected.target}`);
    const staged = stageNativePackage({
      target: expected.target,
      binary: sampleBin,
      version: "4.5.0",
      outDir,
    });

    expect(staged.name).toBe(`@workit-dev/native-${expected.target}`);
    const manifest = JSON.parse(readFileSync(staged.manifestPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(manifest.name).toBe(`@workit-dev/native-${expected.target}`);
    expect(manifest.version).toBe("4.5.0");
    expect(manifest.os).toEqual([expected.os]);
    expect(manifest.cpu).toEqual([expected.cpu]);
    expect(manifest.libc).toBeUndefined();
    expect(manifest.bin).toEqual({ "workit-native": `bin/${expected.exe}` });
    expect(manifest.files).toEqual([`bin/${expected.exe}`]);
    expect(manifest.publishConfig).toEqual({ access: "public", provenance: true });

    const binEntries = readdirSync(path.join(staged.stageDir, "bin"));
    expect(binEntries).toEqual([expected.exe]);
    expect(readFileSync(staged.binaryPath).equals(readFileSync(sampleBin))).toBe(true);
    if (expected.os !== "win32" && process.platform !== "win32") {
      expect(statSync(staged.binaryPath).mode & 0o777).toBe(0o755);
    }
  }
});

test("Given the compiled program, When it is staged, Then only Windows gets its size beside it, for the launcher", () => {
  const binary = path.join(tmp, "sample-program");
  writeFileSync(binary, "twelve bytes");
  const files = (target: string) => {
    const outDir = path.join(tmp, `program-${target}`);
    const staged = stageNativePackage({
      target,
      binary,
      version: "4.5.0",
      outDir,
      kind: "program",
    });
    for (const file of staged.manifest.files)
      if (file.endsWith(".size"))
        expect(readFileSync(path.join(staged.stageDir, file), "utf8")).toBe("12\n");
    return staged.manifest.files;
  };
  expect(files("win32-x64")).toEqual(["bin/workit-program.exe", "bin/workit-program.exe.size"]);
  expect(files("linux-x64")).toEqual(["bin/workit-program"]);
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
