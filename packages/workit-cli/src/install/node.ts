// The Node and npm the owned install runs with: a Node >= 24 found by the
// hooks' resolve order (core/node-resolve.mjs), and that Node's own npm run as
// `node npm-cli.js`, so neither the PATH `npm` nor its `#!/usr/bin/env node`
// shebang can pick another Node's global prefix.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  HOOK_NODE_FLOOR,
  compareVersions,
  parseNodeVersion,
  resolveHookNode,
} from "@workit-dev/core/src/core/node-resolve.mjs";
import { isCompiled } from "@workit-dev/core/src/core/compiled";
import {
  programFile,
  programOn,
  programPackage,
  programTarget,
} from "@workit-dev/core/src/core/program-bin.mjs";
import { realpathOr } from "./paths";

export type InstallNode = { node: string; npmCli: string; version: string | null };

/** `<program> --npm …`: the compiled program answers in npm's place (./registry.ts). */
export const NPM_STAND_IN = "--npm";

/** npm's entry script beside a node binary (its install layout, symlinks followed). */
const npmCliFor = (node: string, platform: NodeJS.Platform = process.platform): string | null => {
  const candidates = [node, realpathOr(node)].flatMap((file) => {
    const bin = path.dirname(file);
    return platform === "win32"
      ? [path.join(bin, "node_modules", "npm", "bin", "npm-cli.js")]
      : [
          path.join(path.dirname(bin), "lib", "node_modules", "npm", "bin", "npm-cli.js"),
          path.join(bin, "node_modules", "npm", "bin", "npm-cli.js"),
        ];
  });
  return candidates.find((file) => existsSync(file)) ?? null;
};

/** The `node` on PATH, when it is one Workit can use. */
const pathNode = (env: NodeJS.ProcessEnv): { node: string; version: string } | null => {
  const run = spawnSync("node", ["-p", "process.execPath + '\\n' + process.version"], {
    encoding: "utf8",
    env,
    timeout: 5_000,
    windowsHide: true,
  });
  const [node, version] = (run.stdout ?? "").trim().split(/\r?\n/);
  const found = parseNodeVersion(version);
  return run.status === 0 && found && compareVersions(found, HOOK_NODE_FLOOR) >= 0
    ? { node, version }
    : null;
};

/**
 * This process's node when it is a Node >= 24, else the hooks' resolve order
 * (WORKIT_NODE, the recorded node, a version-manager scan), and for the compiled
 * program the `node` on PATH too. When none has an npm beside it: the program itself,
 * else null.
 */
export const resolveInstallNode = (
  env: NodeJS.ProcessEnv,
  options: { execPath?: string; version?: string; platform?: NodeJS.Platform } = {},
): InstallNode | null => {
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const version = options.version ?? process.versions.node;
  const own = parseNodeVersion(version);
  const candidates: { node: string; version: string | null }[] = [];
  if (
    /^node(?:\.exe)?$/i.test(path.basename(execPath)) &&
    own &&
    compareVersions(own, HOOK_NODE_FLOOR) >= 0
  )
    candidates.push({ node: execPath, version });
  const resolved = resolveHookNode({ env, floor: HOOK_NODE_FLOOR, platform });
  if (resolved) candidates.push({ node: resolved.path, version: resolved.version });
  const onPath = isCompiled() ? pathNode(env) : null;
  if (onPath) candidates.push(onPath);
  for (const candidate of candidates) {
    const npmCli = npmCliFor(candidate.node, platform);
    if (npmCli) return { ...candidate, npmCli };
  }
  return isCompiled() ? { node: execPath, npmCli: NPM_STAND_IN, version: null } : null;
};

/**
 * The runtime executable that can run `entry` (a newly installed CLI version):
 * - On Node, `process.execPath` runs any version's entry script directly.
 * - On the compiled `workit-program`, `process.execPath` refuses entries of any
 *   other version (program.ts `entryAt`), so prefer the newly installed
 *   version's own `workit-program` when present and enabled, else a resolved
 *   Node >= 24 (never the old compiled binary itself).
 */
export const reexecRuntime = (
  entry: string,
  env: NodeJS.ProcessEnv = process.env,
  options: {
    compiled?: boolean;
    execPath?: string;
    platform?: NodeJS.Platform;
    arch?: NodeJS.Architecture;
  } = {},
): string | null => {
  const compiled = options.compiled ?? isCompiled();
  const execPath = options.execPath ?? process.execPath;
  if (!compiled) return execPath;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const target = programTarget(platform, arch);
  if (programOn(env, target)) {
    try {
      const real = realpathSync(entry);
      const cliRoot = path.resolve(path.dirname(real), "..");
      const targetVersion = JSON.parse(
        readFileSync(path.join(cliRoot, "package.json"), "utf8"),
      ).version;
      const nodeModules = path.resolve(cliRoot, "..", "..");
      const progRoot = path.join(nodeModules, ...programPackage(target).split("/"));
      const progBin = path.join(progRoot, "bin", programFile(platform));
      const progVersion = JSON.parse(
        readFileSync(path.join(progRoot, "package.json"), "utf8"),
      ).version;
      if (
        typeof targetVersion === "string" &&
        progVersion === targetVersion &&
        statSync(progBin).isFile()
      )
        return progBin;
    } catch {
      // No matching compiled program beside `entry`; fall through to Node.
    }
  }
  const resolved = resolveHookNode({ env, floor: HOOK_NODE_FLOOR, platform });
  if (resolved) return resolved.path;
  const onPath = pathNode(env);
  if (onPath) return onPath.node;
  return null;
};
