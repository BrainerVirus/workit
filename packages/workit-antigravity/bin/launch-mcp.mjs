#!/usr/bin/env node
// Antigravity MCP entry (mcp_config.json runs `bin/launch-mcp.mjs`).
// Plain JavaScript on node: builtins so it starts on an older PATH node and
// re-execs on Node 24+ via node-resolve.mjs if needed.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  HOOK_NODE_REEXEC_ENV,
  floorMessage,
  floorOfRange,
  resolveHookNode,
} from "./node-resolve.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = path.join(root, "dist", "launch-mcp.js");
const found = process.env.WORKIT_HOOK_NODE_VERSION || process.versions.node;
let range;
try {
  range = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).engines?.node;
} catch {
  range = undefined;
}
const floor = floorOfRange(range);
const tooOld = floor ? floorMessage(found, floor, range) : null;
if (tooOld && floor) {
  const hit = process.env[HOOK_NODE_REEXEC_ENV]
    ? null
    : resolveHookNode({ env: process.env, floor });
  if (hit) {
    const child = spawn(hit.path, [entry], {
      stdio: "inherit",
      env: { ...process.env, PATH: process.env.PATH ?? "", [HOOK_NODE_REEXEC_ENV]: "1" },
      windowsHide: true,
    });
    child.on("exit", (code) => {
      process.exitCode = code === null ? 1 : code;
    });
    child.on("error", () => {
      process.exitCode = 1;
    });
  } else {
    process.stderr.write(
      `[workit] Antigravity MCP server unavailable: ${tooOld}; install Node 24 or run \`workit setup\` from a Node 24 shell\n`,
    );
    process.exitCode = 1;
  }
} else {
  await import(pathToFileURL(entry).href);
}
