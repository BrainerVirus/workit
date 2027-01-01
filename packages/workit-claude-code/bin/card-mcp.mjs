#!/usr/bin/env node
// The server of the catch-up card (.mcp.json), which only T3 Code can draw. Claude Code starts the
// server of a plugin in every session, so elsewhere this one says that it has no tool. It must not end:
// the list of servers would call it failed. So it waits as `cat`, in 1 MB instead of the 45 MB of Node.
// Plain JavaScript on node: builtins, like the other launchers (bin/workit-hook.mjs).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readSync, writeSync } from "node:fs";
import path from "node:path";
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

const answerTo = ({ method, params }) =>
  method === "initialize"
    ? {
        result: {
          protocolVersion: params.protocolVersion,
          capabilities: {},
          serverInfo: { name: "workit", version: "1.0.0" },
        },
      }
    : { error: { code: -32601, message: "Method not found" } };

/** The lines are read one by one without the stream of Node, which would leave a pipe that `cat` cannot wait on. */
const answerNothing = () => {
  const cat = ["/bin/cat", "/usr/bin/cat"].find((file) => existsSync(file));
  const chunk = Buffer.alloc(65_536);
  for (let rest = ""; ;) {
    const size = readSync(0, chunk);
    if (size === 0) return;
    const lines = (rest + chunk.toString("utf8", 0, size)).split("\n");
    rest = lines.pop();
    for (const line of lines) {
      const message = JSON.parse(line);
      const { id, method } = message;
      if (id !== undefined)
        writeSync(1, `${JSON.stringify({ jsonrpc: "2.0", id, ...answerTo(message) })}\n`);
      // Until Claude Code closes the pipe. Where a process cannot become another one (Windows) Node waits.
      if (method === "notifications/initialized" && cat && process.execve)
        process.execve(cat, ["cat"], {});
    }
  }
};

const serve = async () => {
  // From a checkout, as the hooks.
  if (!existsSync(entry) && existsSync(source))
    return spawnSync("bun", [source], { stdio: "inherit", timeout: FOR_THE_SESSION });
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
