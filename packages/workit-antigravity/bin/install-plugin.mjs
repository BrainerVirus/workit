#!/usr/bin/env node
// Standalone installer invoked by `workit install --hosts=antigravity`.
// Copies the built plugin bundle into `<target>` and links it into each `--link <dir>`.
import { cpSync, existsSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serveWithoutNode } from "./mcp-start.mjs";

const PAYLOAD = [
  "plugin.json",
  "hooks.json",
  "mcp_config.json",
  "package.json",
  "rules",
  "bin",
  "dist",
  "skills",
];

/**
 * CA-14 guard: only touch exact `<...>/config/plugins/workit` paths.
 * Rejects relative paths, `..` traversal, and arbitrary directories before any `rmSync`.
 */
const isValidPluginTarget = (candidate) => {
  if (!candidate || !path.isAbsolute(candidate)) return false;
  const resolved = path.resolve(candidate);
  const parts = resolved.split(path.sep).filter(Boolean);
  if (parts.length < 3) return false;
  if (
    parts[parts.length - 1] !== "workit" ||
    parts[parts.length - 2] !== "plugins" ||
    parts[parts.length - 3] !== "config"
  ) {
    return false;
  }
  const parent = path.dirname(resolved);
  if (existsSync(parent)) {
    try {
      const realParent = realpathSync(parent);
      const realParts = realParent.split(path.sep).filter(Boolean);
      if (
        realParts.length < 2 ||
        realParts[realParts.length - 1] !== "plugins" ||
        realParts[realParts.length - 2] !== "config"
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
};

const normalizePathForCompare = (candidate) => {
  const resolved = path.resolve(candidate);
  try {
    return path.join(realpathSync(path.dirname(resolved)), path.basename(resolved));
  } catch {
    return resolved;
  }
};

const isSamePath = (a, b) =>
  path.resolve(a) === path.resolve(b) || normalizePathForCompare(a) === normalizePathForCompare(b);

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
let target = "";
const links = [];

for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--target") target = args[++i] ?? "";
  else if (args[i] === "--link") {
    const dir = args[++i];
    if (dir) links.push(dir);
  }
}

if (!isValidPluginTarget(target) || links.some((linkPath) => !isValidPluginTarget(linkPath))) {
  process.stderr.write(
    "usage: install-plugin.mjs --target <abs-.../config/plugins/workit> [--link <abs-.../config/plugins/workit>...]\n",
  );
  process.exitCode = 64;
} else {
  const resolvedTarget = path.resolve(target);
  mkdirSync(path.dirname(resolvedTarget), { recursive: true });
  rmSync(resolvedTarget, { recursive: true, force: true });
  mkdirSync(resolvedTarget, { recursive: true });
  for (const entry of PAYLOAD) {
    const from = path.join(source, entry);
    if (existsSync(from)) cpSync(from, path.join(resolvedTarget, entry), { recursive: true });
  }
  serveWithoutNode(resolvedTarget);
  let linkedCount = 0;
  for (const rawLinkPath of links) {
    const linkPath = path.resolve(rawLinkPath);
    // Never replace the canonical target with a self-referential symlink.
    if (isSamePath(linkPath, resolvedTarget)) continue;
    mkdirSync(path.dirname(linkPath), { recursive: true });
    rmSync(linkPath, { recursive: true, force: true });
    if (process.platform === "win32") cpSync(resolvedTarget, linkPath, { recursive: true });
    else symlinkSync(resolvedTarget, linkPath, "dir");
    linkedCount += 1;
  }
  process.stdout.write(
    `installed ${resolvedTarget}${linkedCount ? ` (+${linkedCount} T3 link(s))` : ""}\n`,
  );
}
