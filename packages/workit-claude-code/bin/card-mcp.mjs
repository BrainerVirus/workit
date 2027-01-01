#!/usr/bin/env node
// The server of the catch-up card (.mcp.json), which only T3 Code can draw. Claude Code starts the
// server of a plugin in every session, so elsewhere this one says that it has nothing and ends: no
// tool, no process and no runtime is loaded.
// Plain JavaScript on node: builtins, like the other launchers (bin/workit-hook.mjs).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  HOOK_NODE_REEXEC_ENV,
  floorMessage,
  floorOfRange,
  reexecOnNode,
  resolveHookNode,
} from "./node-resolve.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = path.join(root, "dist", "card.js");
const source = path.join(root, "src", "card.ts");

/** A server lives as long as its session, not as a hook: the longest time that Node takes. */
const FOR_THE_SESSION = 2 ** 31 - 1;

const answerNothing = () => {
  const lines = readline.createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    const answer =
      method === "initialize"
        ? {
            result: {
              protocolVersion: params.protocolVersion,
              capabilities: {},
              serverInfo: { name: "workit", version: "1.0.0" },
            },
          }
        : { error: { code: -32601, message: "Method not found" } };
    if (id !== undefined)
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...answer })}\n`);
    if (method === "notifications/initialized") lines.close();
  });
};

const serve = async () => {
  // From a checkout, as the hooks.
  if (!existsSync(entry) && existsSync(source))
    return spawnSync("bun", [source], { stdio: "inherit" });
  const { engines } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const floor = floorOfRange(engines?.node);
  const tooOld = floor ? floorMessage(process.versions.node, floor, engines.node) : null;
  if (!tooOld) return import(pathToFileURL(entry).href);
  const hit = process.env[HOOK_NODE_REEXEC_ENV]
    ? null
    : resolveHookNode({ env: process.env, floor });
  if (hit) return reexecOnNode(hit.path, entry, [], process.env, FOR_THE_SESSION);
  process.stderr.write(`[workit] the catch-up card is not available: ${tooOld}\n`);
  return answerNothing();
};

if (process.env.CLAUDE_CODE_ENTRYPOINT === "t3-code") await serve();
else answerNothing();
