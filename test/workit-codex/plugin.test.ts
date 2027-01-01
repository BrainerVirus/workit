import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { OPERATION_FAMILIES } from "@/packages/workit-core/src/core";
import { WORKIT_DIR_OVERRIDES } from "@/packages/workit-core/src/core/workit-paths.mjs";
import { codexCapabilities, detectCodexSurface } from "@/packages/workit-codex/hooks/workit-hook";

/**
 * What a person trusts in Codex: a change of `command` asks them again on Linux and macOS, one of
 * `commandWindows` on Windows. So neither names what answers: bin/start.sh decides that.
 */
const HOOK = {
  type: "command",
  command:
    "/usr/bin/env -u SHELLOPTS -u BASHOPTS -u OPTIND -u POSIXLY_CORRECT /bin/sh -c 'unset -f echo test; " +
    'if test -f "$0"; then . "$0"; fi; ' +
    `echo "[workit] the hooks are off in this session: $0 is gone; start a new session" >&2; exit 1' ` +
    '"${PLUGIN_ROOT}/bin/start.sh" codex',
  commandWindows: "node ${PLUGIN_ROOT}/dist/workit-hook.js",
};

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
        hooks: [HOOK],
      },
    ]);
  // PreToolUse matches mutating tools only (never "*", which would spawn Node on every read-only tool).
  expect(hooks.hooks.PreToolUse).toEqual([
    {
      matcher: "Bash|unified-exec|apply_patch|Edit|Write",
      hooks: [HOOK],
    },
  ]);
  expect(hooks.hooks.PreToolUse[0].matcher).not.toBe("*");
  // Stop control runs git and reads the ledger: bounded like Claude Code's Stop
  // (20 s, above the hook's own 8 s deadline, #309).
  expect(hooks.hooks.Stop).toEqual([
    {
      hooks: [{ ...HOOK, timeout: 20 }],
    },
  ]);
  const mcp = JSON.parse(readFileSync(path.join(packageRoot, ".mcp.json"), "utf8"));
  expect(mcp.mcpServers.workit).toEqual({
    command: "./bin/launch-mcp",
    args: [],
    cwd: ".",
    // Codex gives a server few variables of its own: without the first ones the card of T3 Code is
    // not offered, or the server looks in another folder than the hooks (tried in the app on
    // 2026-12-31). The last three are start.sh's.
    env_vars: [
      "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
      ...WORKIT_DIR_OVERRIDES.config,
      ...WORKIT_DIR_OVERRIDES.state,
      "XDG_CONFIG_HOME",
      "XDG_STATE_HOME",
      "WORKIT_PROGRAM",
      "WORKIT_PROGRAM_BIN",
      "WORKIT_INSTALL_ROOT",
    ],
  });
  // Windows finds the other by PATHEXT; without the bit no other system starts the first.
  expect(existsSync(path.join(packageRoot, "bin/launch-mcp.cmd"))).toBe(true);
  if (process.platform !== "win32")
    expect(statSync(path.join(packageRoot, "bin/launch-mcp")).mode & 0o111).toBe(0o111);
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
