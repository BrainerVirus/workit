#!/usr/bin/env node
// Standalone installer invoked by `workit install --hosts=antigravity`.
// Copies the built plugin bundle into `<target>` and links it into each `--link <dir>`.
import { cpSync, existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

if (!target || !path.isAbsolute(target)) {
  process.stderr.write("usage: install-plugin.mjs --target <abs-dir> [--link <abs-dir>...]\n");
  process.exitCode = 64;
} else {
  mkdirSync(path.dirname(target), { recursive: true });
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  for (const entry of PAYLOAD) {
    const from = path.join(source, entry);
    if (existsSync(from)) cpSync(from, path.join(target, entry), { recursive: true });
  }
  for (const linkPath of links) {
    mkdirSync(path.dirname(linkPath), { recursive: true });
    rmSync(linkPath, { recursive: true, force: true });
    if (process.platform === "win32") cpSync(target, linkPath, { recursive: true });
    else symlinkSync(target, linkPath, "dir");
  }
  process.stdout.write(
    `installed ${target}${links.length ? ` (+${links.length} T3 link(s))` : ""}\n`,
  );
}
