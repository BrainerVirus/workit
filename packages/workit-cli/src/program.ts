// The entry of the compiled program (scripts/build-program.ts, docs/agents/compiled.md):
// Workit's command, and the hooks and MCP servers of its plugins, in one
// executable that needs no Node. It takes the place of `node` in front of the
// same entry script (`<program> <package>/dist/index.js <args>`), so what starts
// Workit's code, and what Workit starts itself with, names the same script for both.
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { runInThisContext } from "node:vm";
import { setCompiledParts } from "@workit-dev/core/src/core/compiled";
import {
  ANSWERED_EXIT,
  ASKED_BY_SHELL_ENV,
  FOR_PLUGIN,
  STARTED_ENV,
  STARTED_SUFFIX,
  startedAt,
} from "@workit-dev/core/src/core/program-bin.mjs";
import { userHome } from "@workit-dev/core/src/core/workit-paths.mjs";
import { NPM_STAND_IN } from "./install/node";
import pkg from "../package.json" with { type: "json" };

const began = startedAt(process.env[STARTED_ENV]) ?? performance.timeOrigin;
const byShell = process.env[ASKED_BY_SHELL_ENV] === "1";
// Meant for this process alone.
delete process.env[STARTED_ENV];
delete process.env[ASKED_BY_SHELL_ENV];

setCompiledParts(
  {
    "catch-up.js": () => import("../../workit-claude-code/src/catch-up"),
    "workit-hook.js": () => import("../../workit-claude-code/src/hook"),
    "ytrack-guard.js": () =>
      require("@workit-dev/core/src/hooks/ytrack-guard") as typeof import("@workit-dev/core/src/hooks/ytrack-guard"),
  },
  began,
);

/** For the launcher, which made the file (install/launcher.ts): this program does start. */
const sayStarted = (): void => {
  try {
    writeFileSync(`${process.execPath}${STARTED_SUFFIX}`, "1", { flag: "r+" });
  } catch {
    // Not installed, or not ours to write: the launcher asks again.
  }
};

/** Claude Code may have put a copy of its plugin there that starts `node`. */
const lookAtClaude = async (): Promise<void> => {
  const { startClaudeHooksWithoutNode } = await import("./admin/claude-hooks");
  try {
    startClaudeHooksWithoutNode(userHome(process.env), process.env);
  } catch {
    // No home directory: no plugin to look at.
  }
};

const cli = async (): Promise<unknown> => {
  sayStarted();
  return (await import("./main")).runCli();
};

/** The entry scripts the program holds, by package and path. */
const ENTRIES: Record<string, Record<string, () => Promise<unknown>>> = {
  "@workit-dev/cli": { "dist/index.js": cli },
  "@workit-dev/claude-code": {
    "dist/workit.js": cli,
    "bin/workit-hook.mjs": () => import("../../workit-claude-code/bin/workit-hook.mjs"),
  },
  "@workit-dev/codex": {
    "dist/workit-hook.js": () => import("../../workit-codex/hooks/launcher"),
    "dist/launch-mcp.js": async () => (await import("./program-mcp")).codexServer(),
  },
  "@workit-dev/antigravity": {
    "dist/workit-hook.js": () => import("../../workit-antigravity/hooks/launcher"),
    "dist/launch-mcp.js": async () => (await import("./program-mcp")).antigravityServer(),
  },
};

/** The compiled copy of the entry script `file`; null for any other file, or one of another version. */
const entryAt = (file: string): (() => Promise<unknown>) | null => {
  try {
    const real = realpathSync(file);
    const root = path.resolve(path.dirname(real), "..");
    const { name, version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    if (version !== pkg.version) return null;
    return ENTRIES[name]?.[path.relative(root, real).split(path.sep).join("/")] ?? null;
  } catch {
    return null;
  }
};

/** After a hook: bin/start.sh is told that this program judged the call. */
const answered = async (): Promise<void> => {
  if (!byShell) return;
  // Registered last, so what the hook's own exit handler decides is already in.
  process.once("exit", (code) => {
    if (Number(process.exitCode ?? code) === 0) process.exitCode = ANSWERED_EXIT;
  });
  await lookAtClaude();
};

const [own, first, ...rest] = [process.argv[0] ?? process.execPath, ...process.argv.slice(2)];
if (first === "-e") {
  // One of Workit's own small scripts, as `node -e` runs it.
  const [source = "", ...args] = rest;
  process.argv = [own, ...args];
  Object.assign(globalThis, { require: createRequire(process.execPath) });
  runInThisContext(source);
} else if (first === NPM_STAND_IN) {
  process.exitCode = await (await import("./install/registry")).npmStandIn(rest);
} else if (first === "--program-version") {
  process.stdout.write(`workit-program ${pkg.version}\n`);
} else if (first === FOR_PLUGIN) {
  if (await (await import("./program-plugin")).servePlugin(rest)) await answered();
  else {
    process.stderr.write(`workit-program: Workit ${pkg.version} does not know ${rest.join(" ")}\n`);
    process.exitCode = 126;
  }
} else {
  const entry = first === undefined ? null : entryAt(first);
  if (entry) {
    process.argv = [own, path.resolve(first), ...rest];
    await entry();
    await answered();
  } else {
    process.stderr.write(`workit-program: ${first} is no entry of Workit ${pkg.version}\n`);
    process.exitCode = 126;
  }
}
