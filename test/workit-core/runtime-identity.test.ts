import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bundleHashOfFile,
  isEphemeralCachePath,
  sha256Hex,
} from "@/packages/workit-core/src/core/runtime-identity";

test("ephemeral cache paths are recognized by content, not by caller", () => {
  for (const p of [
    "file:///home/u/.cache/pnpm/dlx/abc/package.json",
    "file:///home/u/.npm/_npx/123/package.json",
    "file:///home/u/.pacquet/x/package.json",
    "/home/u/.bun/install/cache/.bunx-1000/@workit-dev/cli@latest/node_modules/.bin/",
    "/tmp/bunx-1000-@workit-dev/cli@latest/node_modules/@workit-dev/cli/dist/index.js",
    "file:///Users/u/Library/Caches/pnpm/dlx/abc/package.json",
    "file://C:\\Users\\u\\AppData\\Local\\npm-cache\\_npx\\abc\\package.json",
  ])
    expect(isEphemeralCachePath(p), p).toBe(true);
  for (const p of [
    "@workit-dev/opencode",
    "@workit-dev/opencode@latest",
    "file:///home/u/checkout/packages/workit-opencode",
    "/home/u/.cursor/plugins/local/workit",
    "",
  ])
    expect(isEphemeralCachePath(p), p).toBe(false);
});

test("a _npx or dlx directory outside a package manager's cache layout is not a cache", () => {
  for (const p of [
    "/opt/_npx/bin/",
    "/home/u/.nvm/versions/node/v24.1.0/_npx/bin/",
    "/tmp/_npx/123/package.json",
    "/home/u/projects/pnpm/dlx/tool/",
    "/home/u/.npm/_npx/",
    "/home/u/projects/bunx-tools/node_modules/",
    "/home/u/.npm/_npx/not-a-hash/",
  ])
    expect(isEphemeralCachePath(p, {}), p).toBe(false);
});

test("npm_config_cache and XDG_CACHE_HOME move the anchored caches", () => {
  const env = { npm_config_cache: "/data/npmc", XDG_CACHE_HOME: "/data/xdg" };
  expect(isEphemeralCachePath("/data/npmc/_npx/4b6b/node_modules/.bin/", env)).toBe(true);
  expect(isEphemeralCachePath("/data/xdg/pnpm/dlx/abc/node_modules/.bin/", env)).toBe(true);
  expect(isEphemeralCachePath("/data/npmc/_npx/4b6b/node_modules/.bin/", {})).toBe(false);
  expect(isEphemeralCachePath("/data/other/_npx/4b6b/", env)).toBe(false);
});

test("bundle hashes are stable hex digests of the exact bytes", () => {
  expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const dir = mkdtempSync(join(tmpdir(), "workit-hash-"));
  try {
    const file = join(dir, "bundle.js");
    writeFileSync(file, "#!/usr/bin/env node\n// bundle\n");
    expect(bundleHashOfFile(file)).toBe(sha256Hex("#!/usr/bin/env node\n// bundle\n"));
    writeFileSync(file, "#!/usr/bin/env node\n// bundle!\n");
    expect(bundleHashOfFile(file)).not.toBe(sha256Hex("#!/usr/bin/env node\n// bundle\n"));
    expect(bundleHashOfFile(join(dir, "missing.js"))).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
