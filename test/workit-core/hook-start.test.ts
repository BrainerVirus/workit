// core/hook-start.mjs: on Linux and macOS the installed Claude Code plugin starts its hooks through
// bin/start.sh, and everywhere else, and in a checkout, as it is shipped (docs/agents/compiled.md).
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startClaudeHooksWithoutNode } from "@/packages/workit-cli/src/admin/claude-hooks";
import { START, startWithoutNode } from "@/packages/workit-core/src/core/hook-start.mjs";
import { installedPlugin, PLUGIN_DIR } from "@/test/workit-claude-code/plugin-helpers";
import { isolatedEnv } from "@/test/shared/helpers/packages";

const ROOT = path.resolve(import.meta.dir, "../..");
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "wk-hook-start-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const hooksFile = (root: string) => path.join(root, "hooks", "hooks.json");
const shipped = readFileSync(hooksFile(PLUGIN_DIR), "utf8");
type Hook = { command: string; args?: string[] };
const hooksIn = (text: string): Hook[] =>
  (Object.values(JSON.parse(text).hooks) as { hooks: Hook[] }[][])
    .flat()
    .flatMap((group) => group.hooks);

let n = 0;
/** The plugin where Claude Code puts it, in a home of its own. */
const installed = (under = "plugins/cache/workit/workit/5.2.0") => {
  const home = path.join(scratch, `home-${++n}`);
  const root = path.join(home, ".claude", under);
  for (const part of ["bin", "hooks", ".claude-plugin"])
    cpSync(path.join(PLUGIN_DIR, part), path.join(root, part), { recursive: true });
  return { home, root, text: () => readFileSync(hooksFile(root), "utf8") };
};

test("Given Claude Code's launcher, which can import no bundle, Then its copy of hook-start.mjs is the same file", () => {
  expect(readFileSync(path.join(PLUGIN_DIR, "bin/hook-start.mjs"), "utf8")).toBe(
    readFileSync(path.join(ROOT, "packages/workit-core/src/core/hook-start.mjs"), "utf8"),
  );
});

test.if(process.platform !== "win32")(
  "Given the installed plugin on Linux or macOS, Then every hook starts through start.sh and nothing else in the file changes",
  () => {
    for (const platform of ["linux", "darwin"] as const) {
      const at = installed();
      expect(startWithoutNode(at.root, platform)).toBe(true);
      for (const { command, args } of hooksIn(at.text())) expect({ command, args }).toEqual(START);
      const back = JSON.parse(at.text(), (_key, value) => {
        if (value?.command !== START.command) return value;
        const args = ["${CLAUDE_PLUGIN_ROOT}/bin/workit-hook.mjs"];
        return { ...value, command: "node", args };
      });
      expect(back).toEqual(JSON.parse(shipped));
      const changed = at.text();
      expect(startWithoutNode(at.root, platform)).toBe(false);
      expect(at.text()).toBe(changed);
      expect(readdirSync(path.join(at.root, "hooks")).toSorted()).toEqual(
        readdirSync(path.join(PLUGIN_DIR, "hooks")).toSorted(),
      );
    }
  },
);

test("Given Windows, a checkout, a release without start.sh or a file that cannot be read, Then the hooks start as they did", () => {
  const windows = installed();
  expect(startWithoutNode(windows.root, "win32")).toBe(false);
  expect(windows.text()).toBe(shipped);

  const checkout = installed("code/workit/packages/workit-claude-code");
  expect(startWithoutNode(checkout.root, "linux")).toBe(false);
  expect(checkout.text()).toBe(shipped);

  // A folder that is only named as Claude Code's, the whole profile in git, and links to a checkout.
  const named = installed("cache/workit/workit/5.2.0");
  expect(startWithoutNode(named.root, "linux")).toBe(false);
  expect(named.text()).toBe(shipped);
  const tracked = installed();
  mkdirSync(path.join(tracked.home, ".git"));
  expect(startWithoutNode(tracked.root, "linux")).toBe(false);
  expect(tracked.text()).toBe(shipped);
  if (process.platform !== "win32") {
    for (const part of ["", "hooks", "hooks/hooks.json"]) {
      const source = installed("code/packages/workit-claude-code");
      const at = installed();
      rmSync(path.join(at.root, part), { recursive: true });
      symlinkSync(path.join(source.root, part), path.join(at.root, part));
      expect(startWithoutNode(at.root, "linux"), part).toBe(false);
      expect(source.text(), part).toBe(shipped);
      expect(at.text(), part).toBe(shipped);
    }
  }

  const older = installed();
  rmSync(path.join(older.root, "bin/start.sh"));
  expect(startWithoutNode(older.root, "linux")).toBe(false);
  expect(older.text()).toBe(shipped);

  const torn = installed();
  writeFileSync(hooksFile(torn.root), shipped.slice(0, 900));
  expect(startWithoutNode(torn.root, "linux")).toBe(false);
  expect(torn.text()).toBe(shipped.slice(0, 900));
});

test.if(process.platform !== "win32")(
  "Given a plugin that Claude Code updated by itself, When a session starts, Then from the next one on its hooks start without Node",
  () => {
    const at = installed();
    cpSync(path.join(installedPlugin(), "dist"), path.join(at.root, "dist"), { recursive: true });
    cpSync(path.join(PLUGIN_DIR, "package.json"), path.join(at.root, "package.json"));
    const hook = (event: string) =>
      spawnSync("node", [path.join(at.root, "bin/workit-hook.mjs")], {
        input: JSON.stringify({ hook_event_name: event, session_id: "s", cwd: at.home }),
        encoding: "utf8",
        timeout: 30_000,
        env: { ...isolatedEnv(at.home), CLAUDE_PLUGIN_ROOT: at.root, WORKIT_NATIVE: "0" },
      });
    expect(hook("UserPromptSubmit").status).toBe(0);
    expect(at.text()).toBe(shipped);
    const start = hook("SessionStart");
    expect(start.status, start.stderr).toBe(0);
    expect(start.stdout).toContain("additionalContext");
    expect(new Set(hooksIn(at.text()).map(({ command }) => command))).toEqual(
      new Set([START.command]),
    );
  },
  60_000,
);

test("Given setup or upgrade, Then it is the plugins Claude Code has on record whose hooks change", () => {
  const at = installed();
  const claude = path.join(at.home, ".claude");
  mkdirSync(path.join(claude, "plugins"), { recursive: true });
  const other = path.join(claude, "plugins/cache/other/workit/1.0.0");
  cpSync(at.root, other, { recursive: true });
  writeFileSync(
    path.join(claude, "plugins/installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: { "workit@workit": [{ scope: "user", installPath: at.root, version: "5.2.0" }] },
    }),
  );
  startClaudeHooksWithoutNode(at.home, { HOME: at.home }, "win32");
  expect(at.text()).toBe(shipped);
  startClaudeHooksWithoutNode(at.home, { HOME: at.home });
  const wanted = process.platform === "win32" ? "node" : START.command;
  expect(hooksIn(at.text())[0].command).toBe(wanted);
  expect(readFileSync(hooksFile(other), "utf8")).toBe(shipped);
});

test.if(process.platform !== "win32")(
  "Given a copy of the plugin that Claude Code put there by itself, When any workit command runs, Then its hooks start without Node, but a managed copy's stay",
  () => {
    const at = installed();
    const managed = path.join(path.dirname(at.root), "9.0.0");
    cpSync(at.root, managed, { recursive: true });
    const record = (scope: string, installPath: string) => ({ scope, installPath });
    writeFileSync(
      path.join(at.home, ".claude/plugins/installed_plugins.json"),
      JSON.stringify({
        plugins: {
          "workit@workit": [
            // Of a project that this command does not run in.
            { ...record("project", at.root), projectPath: "/elsewhere" },
            record("managed", managed),
          ],
        },
      }),
    );
    const main = path.join(ROOT, "packages/workit-cli/src/main.ts");
    const ran = spawnSync(process.execPath, [main, "--version"], {
      encoding: "utf8",
      timeout: 30_000,
      env: isolatedEnv(at.home),
    });
    expect(ran.status, ran.stderr).toBe(0);
    expect(hooksIn(at.text())[0].command).toBe(START.command);
    expect(readFileSync(hooksFile(managed), "utf8")).toBe(shipped);
  },
  60_000,
);
