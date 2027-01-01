// Whether the install has its compiled program (docs/agents/compiled.md), where it should.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { isCompiled } from "@workit-dev/core/src/core/compiled";
import {
  programFile,
  programOn,
  programPackage,
  programTarget,
} from "@workit-dev/core/src/core/program-bin.mjs";
import { ownedPaths, packageDirOf } from "./paths";

/** How to get `workit` back where neither its program nor a Node is left to run it. */
export const INSTALL_SH =
  // react-doctor-disable-next-line react-doctor/plugin-update-trust-risk -- display text only: it is printed for the person, never executed.
  "curl -fsSL https://raw.githubusercontent.com/BrainerVirus/workit/main/scripts/install.sh | sh";

/** On a Linux of musl (Alpine) no compiled program starts: it needs glibc. */
export const onMusl = (platform: NodeJS.Platform = process.platform): boolean => {
  if (platform !== "linux" || isCompiled()) return false;
  try {
    return readdirSync("/lib").some((name) => name.startsWith("ld-musl-"));
  } catch {
    return false;
  }
};

/** Where the program of the current install is, or would be. */
export const programPlace = (
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string =>
  path.join(
    ownedPaths(env, platform).current,
    "node_modules",
    ...programPackage(programTarget(platform)).split("/"),
    "bin",
    programFile(platform),
  );

/** Whether the CLI at `dir` was released with a program for this system. */
const namesProgram = (dir: string): boolean => {
  try {
    const { optionalDependencies } = JSON.parse(
      readFileSync(path.join(dir, "package.json"), "utf8"),
    );
    return programPackage(programTarget()) in (optionalDependencies ?? {});
  } catch {
    return false;
  }
};

/**
 * What is wrong with the program of the current install, which is `version`; null for nothing, or
 * where none belongs: it is off, not for this system, or not of that release.
 */
export const programTrouble = (version: string, env: NodeJS.ProcessEnv): string | null => {
  if (!programOn(env) || onMusl() || !namesProgram(packageDirOf(ownedPaths(env).current)))
    return null;
  const file = programPlace(env);
  if (!existsSync(file)) return "is missing";
  const { stdout } = spawnSync(file, ["--program-version"], {
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  return stdout?.trim() === `workit-program ${version}` ? null : "does not start";
};
