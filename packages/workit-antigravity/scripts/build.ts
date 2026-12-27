#!/usr/bin/env bun
import { cpSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WORKIT_METHOD_SKILLS, copySkillForHost } from "../../workit-core/src/core/skill-manifests";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const coreDir = path.resolve(packageDir, "..", "workit-core");
const target = process.argv[2] ? path.resolve(process.argv[2]) : packageDir;
const dist = path.join(target, "dist");
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

// Keep workit-paths.mjs and node-resolve.mjs byte-identical to workit-core.
const binDir = path.join(target, "bin");
mkdirSync(binDir, { recursive: true });
for (const file of ["workit-paths.mjs", "node-resolve.mjs"]) {
  cpSync(path.join(coreDir, "src", "core", file), path.join(binDir, file));
}

for (const [entry, output, split] of [
  ["hooks/launcher.ts", "workit-hook.js", true],
  ["scripts/launch-mcp.ts", "launch-mcp.js", false],
] as const) {
  const result = spawnSync(
    process.execPath,
    [
      "build",
      path.join(packageDir, entry),
      ...(split
        ? [
            "--splitting",
            "--outdir",
            dist,
            "--entry-naming",
            output,
            "--chunk-naming",
            "workit-hook-[hash].js",
          ]
        : ["--outfile", path.join(dist, output)]),
      "--target",
      "node",
      "--format",
      "esm",
      "--banner",
      "#!/usr/bin/env node",
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout);
    process.exitCode = 1;
    break;
  }
}

if (process.exitCode !== 1) {
  const yt = spawnSync(
    process.execPath,
    [
      "build",
      path.join(coreDir, "src", "hooks", "ytrack-guard.ts"),
      "--outfile",
      path.join(dist, "ytrack-guard.js"),
      "--target",
      "node",
      "--format",
      "esm",
      "--minify",
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  if (yt.status !== 0) {
    process.stderr.write(yt.stderr || yt.stdout);
    process.exitCode = 1;
  }
}

if (process.exitCode !== 1) {
  const skills = path.join(target, "skills");
  rmSync(skills, { recursive: true, force: true });
  mkdirSync(skills, { recursive: true });
  for (const name of WORKIT_METHOD_SKILLS)
    copySkillForHost(path.join(coreDir, "skills", name), path.join(skills, name), "antigravity");

  console.log(
    `antigravity: built Node entries and ${WORKIT_METHOD_SKILLS.length} method skills (${target})`,
  );
}
