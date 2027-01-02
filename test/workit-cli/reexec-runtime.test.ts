import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { reexecRuntime } from "@/packages/workit-cli/src/install/node";
import {
  programFile,
  programPackage,
  programTarget,
} from "@/packages/workit-core/src/core/program-bin.mjs";

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-reexec-rt-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const makeInstall = (name: string, cliVersion: string, progVersion?: string) => {
  const prefix = path.join(root, name);
  const cliDir = path.join(prefix, "node_modules", "@workit-dev", "cli");
  const entry = path.join(cliDir, "dist", "index.js");
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(path.join(cliDir, "package.json"), JSON.stringify({ version: cliVersion }));
  writeFileSync(entry, "// entry\n");
  let progBin: string | null = null;
  if (progVersion !== undefined) {
    const target = programTarget();
    const progDir = path.join(prefix, "node_modules", ...programPackage(target).split("/"));
    progBin = path.join(progDir, "bin", programFile());
    mkdirSync(path.dirname(progBin), { recursive: true });
    writeFileSync(path.join(progDir, "package.json"), JSON.stringify({ version: progVersion }));
    writeFileSync(progBin, "#!/bin/sh\n");
  }
  return { entry, progBin };
};

test("G a non-compiled Node process, W reexecRuntime runs, T it returns process.execPath directly", () => {
  const { entry } = makeInstall("node-mode", "5.3.0");
  expect(reexecRuntime(entry, {}, { compiled: false, execPath: "/usr/local/bin/node" })).toBe(
    "/usr/local/bin/node",
  );
});

test("G a compiled workit-program upgrading to a version with its own matching workit-program, W reexecRuntime runs with no Node on PATH, T it returns the new version's workit-program", () => {
  const { entry, progBin } = makeInstall("compiled-to-compiled", "5.3.0", "5.3.0");
  expect(
    reexecRuntime(
      entry,
      { PATH: "", WORKIT_PROGRAM: "1" },
      { compiled: true, execPath: "/old/versions/5.2.0/workit-program" },
    ),
  ).toBe(progBin);
});

test("G a compiled workit-program with WORKIT_PROGRAM=0 or no program package beside entry, W reexecRuntime runs, T it never returns the old compiled binary and falls back to null when no Node exists", () => {
  const { entry } = makeInstall("switch-off", "5.3.0", "5.3.0");
  expect(
    reexecRuntime(
      entry,
      { PATH: "", HOME: root, WORKIT_PROGRAM: "0" },
      { compiled: true, execPath: "/old/versions/5.2.0/workit-program" },
    ),
  ).toBeNull();

  const mismatch = makeInstall("version-mismatch", "5.3.0", "5.2.0");
  expect(
    reexecRuntime(
      mismatch.entry,
      { PATH: "", HOME: root, WORKIT_PROGRAM: "1" },
      { compiled: true, execPath: "/old/versions/5.2.0/workit-program" },
    ),
  ).toBeNull();
});
