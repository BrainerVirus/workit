#!/usr/bin/env bun
// Code-split CLI bundle (#1254): dist/index.js + lazy verb chunks and assets/.
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(scriptDir, "..");
const coreDir = path.resolve(pkgDir, "..", "workit-core");
const target = process.argv[2] ? path.resolve(process.argv[2]) : pkgDir;

const dist = path.join(target, "dist");
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const build = spawnSync(
  process.execPath,
  [
    "build",
    path.join(pkgDir, "src/main.ts"),
    "--splitting",
    "--outdir",
    dist,
    "--entry-naming",
    "index.js",
    "--chunk-naming",
    "chunk-[hash].js",
    "--target",
    "node",
    "--format",
    "esm",
    "--banner",
    "#!/usr/bin/env node",
  ],
  { encoding: "utf8", timeout: 60_000 },
);
if (build.status !== 0) {
  console.error(build.stderr || build.stdout || build.error?.message || "bun build failed");
  process.exit(1);
}
if (process.platform !== "win32") {
  chmodSync(path.join(dist, "index.js"), 0o755);
}

// Deterministic assets: templates (incl. hygiene) for the bundled core.
const assets = path.join(target, "assets");
rmSync(assets, { recursive: true, force: true });
const templatesSrc = path.join(coreDir, "templates");
if (existsSync(templatesSrc)) {
  cpSync(templatesSrc, path.join(assets, "templates"), { recursive: true });
}
process.stdout.write(`cli: built code-split dist/index.js + assets/ (${target})\n`);
