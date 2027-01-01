import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { OPERATION_FAMILIES } from "@/packages/workit-core/src/core";
import { WORKIT_DIR_OVERRIDES } from "@/packages/workit-core/src/core/workit-paths.mjs";
import { codexCapabilities, detectCodexSurface } from "@/packages/workit-codex/hooks/workit-hook";

const packageRoot = path.resolve(import.meta.dir, "../../packages/workit-codex");

test("Codex plugin ships the current manifest layout and the canonical method skills", () => {
  const manifest = JSON.parse(
    readFileSync(path.join(packageRoot, ".codex-plugin/plugin.json"), "utf8"),
  );
  const packageJson = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
  expect(packageJson.publishConfig).toEqual({ access: "public" });
  expect(manifest.skills).toBe("./skills/");
  expect(manifest.hooks).toBeUndefined();
  // The manifest wires skills and MCP only; hooks ship as the separate
  // hooks.json bundle, so the manifest must not advertise a Hooks capability.
  expect(manifest.interface.capabilities).toEqual(["MCP", "Task continuity"]);
  expect(manifest.mcpServers).toBe("./.mcp.json");
  // skills/ is generated at build time (git-ignored); the packed tarball's
  // copy is checked by the packaging tier (packed-launcher.test.ts).
  expect(packageJson.files).toContain("skills/");
  expect(existsSync(path.join(packageRoot, "hooks/hooks.json"))).toBe(true);
  expect(existsSync(path.join(packageRoot, ".mcp.json"))).toBe(true);
  const hooks = JSON.parse(readFileSync(path.join(packageRoot, "hooks/hooks.json"), "utf8"));
  for (const event of ["SessionStart", "SubagentStart", "SubagentStop"])
    expect(hooks.hooks[event]).toEqual([
      {
        matcher: "*",
        hooks: [{ type: "command", command: "node ${PLUGIN_ROOT}/dist/workit-hook.js" }],
      },
    ]);
  // PreToolUse matches mutating tools only (never "*", which would spawn Node on every read-only tool).
  expect(hooks.hooks.PreToolUse).toEqual([
    {
      matcher: "Bash|unified-exec|apply_patch|Edit|Write",
      hooks: [{ type: "command", command: "node ${PLUGIN_ROOT}/dist/workit-hook.js" }],
    },
  ]);
  expect(hooks.hooks.PreToolUse[0].matcher).not.toBe("*");
  // Stop control runs git and reads the ledger: bounded like Claude Code's Stop
  // (20 s, above the hook's own 8 s deadline, #309).
  expect(hooks.hooks.Stop).toEqual([
    {
      hooks: [{ type: "command", command: "node ${PLUGIN_ROOT}/dist/workit-hook.js", timeout: 20 }],
    },
  ]);
  const mcp = JSON.parse(readFileSync(path.join(packageRoot, ".mcp.json"), "utf8"));
  expect(mcp.mcpServers.workit).toMatchObject({ args: ["bin/launch-mcp.mjs"], cwd: "." });
  // Codex gives a server few variables of its own: without these the card of T3 Code is not offered,
  // or the server looks in another folder than the hooks (tried in the app on 2026-12-31).
  expect(mcp.mcpServers.workit.env_vars).toEqual([
    "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
    ...WORKIT_DIR_OVERRIDES.config,
    ...WORKIT_DIR_OVERRIDES.state,
    "XDG_CONFIG_HOME",
    "XDG_STATE_HOME",
  ]);
});

test("Codex MCP capabilities are conservative and surface detection is diagnostic only", () => {
  expect(detectCodexSurface({ CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "Codex Desktop" })).toBe(
    "codex_desktop",
  );
  expect(detectCodexSurface({ CODEX_ELECTRON_RESOURCES_PATH: "/desktop" })).toBe("codex_desktop");
  expect(detectCodexSurface({})).toBe("codex_cli");
  expect(
    codexCapabilities("codex_cli").find((item) => item.name === "known_product_writes"),
  ).toMatchObject({
    assurance: "unavailable",
  });
  expect(
    codexCapabilities("codex_desktop").find((item) => item.name === "native_subagents"),
  ).toMatchObject({
    assurance: "unavailable",
  });
  expect(
    codexCapabilities("codex_cli", { preToolUse: true }).find(
      (item) => item.name === "known_product_writes",
    ),
  ).toMatchObject({ assurance: "unavailable" });
  expect(
    codexCapabilities("codex_desktop", { preToolUse: true }).find(
      (item) => item.name === "known_product_writes",
    )?.refs,
  ).toEqual([{ kind: "host", host: "codex_desktop", handle: "PreToolUse" }]);
});

test("shared MCP families remain the sole Codex tool surface", async () => {
  expect(OPERATION_FAMILIES).toEqual(["task", "finding", "decision", "worker"]);
});
