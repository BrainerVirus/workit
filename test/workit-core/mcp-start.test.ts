// core/mcp-start.mjs: on Linux and macOS the installers have Antigravity start Workit's MCP server
// through bin/start.sh, and elsewhere as the plugin is shipped (docs/agents/compiled.md).
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { installAntigravityPlugin } from "@/packages/workit-cli/src/admin/antigravity-install";
import { SERVE, serveWithoutNode } from "@/packages/workit-core/src/core/mcp-start.mjs";
import { isolatedEnv } from "@/test/shared/helpers/packages";

const ROOT = path.resolve(import.meta.dir, "../..");
const PLUGIN = path.join(ROOT, "packages/workit-antigravity");
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "wk-mcp-start-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const shipped = readFileSync(path.join(PLUGIN, "mcp_config.json"), "utf8");
const configIn = (root: string) => readFileSync(path.join(root, "mcp_config.json"), "utf8");
const here = process.platform === "win32" ? JSON.parse(shipped).mcpServers.workit : SERVE;

test("Given the plugin's installer, which can import no bundle, Then its copy of mcp-start.mjs is the same file", () => {
  expect(readFileSync(path.join(PLUGIN, "bin/mcp-start.mjs"), "utf8")).toBe(
    readFileSync(path.join(ROOT, "packages/workit-core/src/core/mcp-start.mjs"), "utf8"),
  );
});

test("Given an installed copy, Then only Linux and macOS change how the server starts", () => {
  const root = path.join(scratch, "copy");
  mkdirSync(root);
  cpSync(path.join(PLUGIN, "mcp_config.json"), path.join(root, "mcp_config.json"));
  serveWithoutNode(root, "win32");
  expect(configIn(root)).toBe(shipped);
  serveWithoutNode(root, "darwin");
  expect(JSON.parse(configIn(root))).toEqual({ mcpServers: { workit: SERVE } });
});

test("Given either installer, Then the installed server starts as this system needs, and the source stays as it is", () => {
  const source = path.join(scratch, "source");
  for (const part of ["bin", "hooks.json", "mcp_config.json", "package.json", "plugin.json"])
    cpSync(path.join(PLUGIN, part), path.join(source, part), { recursive: true });
  mkdirSync(path.join(source, "dist"));
  cpSync(path.join(PLUGIN, "hooks/launcher.ts"), path.join(source, "dist/workit-hook.js"));

  const home = path.join(scratch, "home");
  const { canonical } = installAntigravityPlugin({ sourceDir: source, home, env: { HOME: home } });
  expect(JSON.parse(configIn(canonical)).mcpServers.workit).toEqual(here);

  const target = path.join(scratch, "other/config/plugins/workit");
  const ran = spawnSync("node", [path.join(source, "bin/install-plugin.mjs"), "--target", target], {
    encoding: "utf8",
    timeout: 30_000,
    env: isolatedEnv(home),
  });
  expect(ran.status, ran.stderr).toBe(0);
  expect(JSON.parse(configIn(target)).mcpServers.workit).toEqual(here);
  expect(configIn(source)).toBe(shipped);
});
