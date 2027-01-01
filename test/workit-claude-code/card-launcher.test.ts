// The Claude Code plugin's .mcp.json starts bin/card-mcp.mjs in every session. Outside T3 Code it must
// offer nothing and stay, since Claude Code calls a server that ends failed.
import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { bareNodeEnv, scratchDir } from "../shared/helpers/hook-node";

const PKG = path.resolve(import.meta.dir, "../../packages/workit-claude-code");
const LAUNCHER = path.join(PKG, "bin", "card-mcp.mjs");

test("the plugin starts the launcher of the card", () => {
  const { mcpServers } = JSON.parse(readFileSync(path.join(PKG, ".mcp.json"), "utf8"));
  expect(Object.keys(mcpServers)).toEqual(["workit"]);
  expect(JSON.stringify(mcpServers.workit)).toContain("/bin/card-mcp.mjs");
});

test("Given another app than T3 Code, When Claude Code starts the server, Then it offers nothing and stays until the session ends", async () => {
  const child = spawn("node", [LAUNCHER], { env: bareNodeEnv({ CLAUDE_CODE_ENTRYPOINT: "cli" }) });
  const ended = once(child, "exit");
  const say = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const answer = async () => JSON.parse(String((await once(child.stdout, "data"))[0]));
  // Claude Code asks this before, and a server may not know it.
  say({ jsonrpc: "2.0", id: "probe", method: "server/discover", params: {} });
  expect(await answer()).toMatchObject({ id: "probe", error: { code: -32601 } });
  say({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25" } });
  expect(await answer()).toMatchObject({
    id: 0,
    result: { protocolVersion: "2025-11-25", capabilities: {} },
  });
  say({ jsonrpc: "2.0", method: "notifications/initialized" });
  expect(await Promise.race([ended, Bun.sleep(300).then(() => "stays")])).toBe("stays");
  child.stdin.end();
  expect((await ended)[0]).toBe(0);
});

test("Given T3 Code, When Claude Code starts the server, Then it loads the card", () => {
  const root = scratchDir("wk-card-");
  for (const dir of ["bin", "dist"]) mkdirSync(path.join(root, dir));
  for (const file of ["card-mcp.mjs", "node-resolve.mjs", "workit-paths.mjs"])
    copyFileSync(path.join(PKG, "bin", file), path.join(root, "bin", file));
  const pkg = { type: "module", engines: { node: ">=1" } };
  writeFileSync(path.join(root, "package.json"), JSON.stringify(pkg));
  writeFileSync(path.join(root, "dist", "card.js"), 'console.log("CARD-LOADED");\n');
  const { stdout, stderr } = spawnSync("node", [path.join(root, "bin", "card-mcp.mjs")], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20_000,
    encoding: "utf8",
    env: bareNodeEnv({ CLAUDE_CODE_ENTRYPOINT: "t3-code" }),
  });
  expect(stdout, stderr).toContain("CARD-LOADED");
});
