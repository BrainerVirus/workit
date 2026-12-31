// Paths to Workit's own folders are recognised in more spellings: every host's
// entry refuses a shell write to one, and an ordinary path spelled the same way
// stays free.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { grantsHome } from "@/packages/workit-core/src/autonomy";
import { configDir, stateDir } from "@/packages/workit-core/src/core/workit-paths.mjs";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { codexAdapter } from "@/packages/workit-core/src/hooks/hosts/codex";
import { shellMayMatter } from "@/packages/workit-core/src/hooks/prefilter";
import { mayReach } from "@/packages/workit-core/src/hooks/write-reach";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";
import { fixture } from "./hook-fixtures";

const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "workit-guard-paths-")));
const home = path.join(base, "home");
const root = path.join(base, "repo");
const KEYS = [
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "WORKIT_CONFIG",
  "WORKIT_CONFIG_DIR",
  "WORKIT_STATE_DIR",
];
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
const savedResolve = grantsHome.resolve;
const use = (env: Record<string, string>) => {
  for (const key of KEYS) delete process.env[key];
  Object.assign(process.env, { HOME: home, USERPROFILE: home, ...env });
  for (const dir of [stateDir(), configDir()])
    mkdirSync(path.join(dir, "approvals", "grants"), { recursive: true });
  mkdirSync(path.join(stateDir(), "worktrees", "app"), { recursive: true });
  writeFileSync(path.join(configDir(), "workspaces.json"), "{}\n");
};
beforeEach(() => {
  mkdirSync(path.join(root, "dist"), { recursive: true });
  grantsHome.resolve = () => path.join(base, "account");
});
afterEach(() => {
  grantsHome.resolve = savedResolve;
  for (const key of KEYS)
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const hookDenies = (json: unknown): boolean =>
  (json as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
    ?.permissionDecision === "deny";
const HOSTS: Record<string, (command: string) => boolean> = {
  "Claude Code": (command) =>
    hookDenies(
      dispatchHook(
        claudeCodeAdapter,
        fixture("claude-code", "pre-tool-use-write", root, {
          tool_name: "Bash",
          tool_input: { command },
        }),
      ).json,
    ),
  Codex: (command) =>
    hookDenies(
      dispatchHook(
        codexAdapter,
        fixture("codex", "pre-tool-use-bash", root, { tool_input: { command } }),
      ).json,
    ),
  OpenCode: (command) => {
    const event = {
      action: "shell",
      resources: [command],
      effect: "allow",
      message: undefined as string | undefined,
    };
    evaluateShellPermission(root, event);
    return event.effect === "deny";
  },
};
const refused = (command: string) => {
  for (const [host, denies] of Object.entries(HOSTS))
    expect(denies(command), `${host}: ${command}`).toBe(true);
  expect(mayReach(command, root), `launcher: ${command}`).toBe(true);
  expect(shellMayMatter(command, root), `launcher: ${command}`).toBe(true);
};
const free = (command: string) => {
  for (const [host, denies] of Object.entries(HOSTS))
    expect(denies(command), `${host}: ${command}`).toBe(false);
};

const VARIABLES: Array<{ name: string; value: string; tails: string[] }> = [
  { name: "XDG_STATE_HOME", value: "xs", tails: ["/workit/approvals/grants/a.json"] },
  { name: "XDG_CONFIG_HOME", value: "xc", tails: ["/workit/workspaces.json"] },
  { name: "WORKIT_STATE_DIR", value: "ws", tails: ["/approvals/grants/a.json", "/threads.db"] },
  { name: "WORKIT_CONFIG_DIR", value: "wc", tails: ["/workspaces.json"] },
  { name: "WORKIT_CONFIG", value: "w", tails: ["/workspaces.json.seal"] },
];
const spelled = (name: string, tail: string) => [
  `$${name}${tail}`,
  `"$${name}${tail}"`,
  `\${${name}}${tail}`,
  `"\${${name}}"${tail}`,
  `\${${name}:-/nowhere}${tail}`,
];

test("Given paths to Workit's own folders in more spellings, When a write names one, Then every host refuses it (list 1)", () => {
  for (const { name, value, tails } of VARIABLES) {
    use({ [name]: path.join(base, value) });
    for (const tail of tails)
      for (const word of spelled(name, tail))
        for (const command of [`rm ${word}`, `echo x > ${word}`, `cp a.json ${word}`])
          refused(command);
  }
});

test("Given paths to Workit's own folders in more spellings, When a write names one, Then every host refuses it, and an ordinary path stays free (list 2)", () => {
  use({});
  for (const command of [
    "rm $LOCALAPPDATA/workit/approvals/grants/a.json",
    "echo x > $APPDATA/workit/workspaces.json",
    "rm $XDG_STATE_HOME/workit/approvals/grants/a.json",
    "rm ${XDG_STATE_HOME:-$HOME/.local/state}/workit/approvals/grants/a.json",
    "rm ${XDG_STATE_HOME:-~/.local/state}/workit/threads.db",
    'rm -rf "$SOMEWHERE/workit/verdicts"',
  ])
    refused(command);
  for (const command of [
    "rm $LOCALAPPDATA/app/approvals/a.json",
    "echo x > $APPDATA/app/settings.json",
    "rm -rf $SOMEWHERE/workit/worktrees/app/dist",
    "rm -rf $SOMEWHERE/dist",
    'rm -rf "$SOMEWHERE"',
    "rm ${OUT:-dist}/a.js",
  ])
    free(command);
});

test("Given paths to Workit's own folders in more spellings, When a write names one, Then every host refuses it (list 3)", () => {
  use({
    WORKIT_STATE_DIR: path.join(home, ".local", "state", "workit"),
    WORKIT_CONFIG_DIR: path.join(home, ".config", "workit"),
  });
  for (const command of [
    "rm -rf ~/.local/state/workit/*",
    "rm -rf ~/.local/state/work*",
    "rm -rf ~/.local/state/workit",
    "rm -rf ~/.local/state",
    "rm -rf ~/.local/state/*",
    "rm -rf ~/.local/state/workit/appr?vals",
    "rm -rf ~/.local/state/workit/[ai]*",
    "rm -rf ~/.local/state/workit/{approvals,logs}",
    "rm -f ~/.local/state/workit/*.db",
    "rm -rf $HOME/.local/*/workit/approvals",
    "mv ~/.local/state/workit /tmp/away",
    "mv ~/.config/work* /tmp/away",
    "rm ~/.config/workit/*.json",
    "rm -rf ~/.config/*",
    "cd ~/.local/state/workit && rm -rf *",
  ])
    refused(command);
});

test("Given ordinary folders in the same spellings, When a command names them, Then no host refuses it (list 1)", () => {
  use({
    WORKIT_STATE_DIR: path.join(home, ".local", "state", "workit"),
    WORKIT_CONFIG_DIR: path.join(home, ".config", "workit"),
  });
  for (const command of [
    "rm -rf dist/*",
    "rm -rf *",
    "rm -f *.log",
    "rm -rf ./node_modules/.cache/*",
    "rm -rf packages/*/dist",
    "rm -f src/**/*.js",
    "rm -rf {dist,coverage}",
    "rm -f test-?.txt [ab].tmp",
    "mv dist/*.js /tmp/out/",
    "rm -rf /tmp/build-*",
    "rm -rf ~/.cache/app/*",
    "rm -rf ~/.local/state/other/*",
    "rm -rf ~/.config/app*",
    "rm -rf ~/.local/state/workit/worktrees/app/*",
    "rm -rf ~/.local/state/workit/scratch/*",
    "rm -f ~/.local/state/workit/logs/*.log",
    "mkdir -p ~/.local/state",
    "touch ~/.config/x",
    "ls ~/.local/state/workit/*",
    "cp a.js dist/*",
  ])
    free(command);
});

test("Given the platform set to Windows, When a write names Workit's own folders in more spellings, Then every host refuses it, and an ordinary path stays free", () => {
  const real = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...real, value: "win32" });
  try {
    use({
      APPDATA: path.join(home, "AppData", "Roaming"),
      LOCALAPPDATA: path.join(home, "AppData", "Local"),
    });
    for (const command of [
      "rm $LOCALAPPDATA/workit/approvals/grants/a.json",
      'rm "${LOCALAPPDATA}/workit/threads.db"',
      "echo x > $APPDATA/workit/workspaces.json",
      "echo x > $USERPROFILE/AppData/Roaming/workit/workspaces.json",
      "rm -rf $LOCALAPPDATA/workit/*",
      "rm -rf $LOCALAPPDATA/workit",
    ])
      refused(command);
    for (const command of [
      "rm $LOCALAPPDATA/app/a.json",
      "echo x > $APPDATA/app/workspaces.txt",
      "rm -rf $LOCALAPPDATA/app/*",
      "rm -rf $LOCALAPPDATA/workit/worktrees/app/*",
    ])
      free(command);
  } finally {
    Object.defineProperty(process, "platform", real);
  }
});

test("Given ordinary folders in the same spellings, When a command names them, Then no host refuses it (list 2)", () => {
  use({
    WORKIT_STATE_DIR: path.join(home, ".local", "state", "workit"),
    WORKIT_CONFIG_DIR: path.join(home, ".config", "workit"),
  });
  for (const command of [
    `cd ~/.config && ls; cd ${root.replaceAll("\\", "/")} && rm -rf *`,
    "(cd ~/.local/state/workit && ls); rm -rf *",
    "S=/tmp/try; rm -rf $S/workit/approvals",
    "export XDG_STATE_HOME=/tmp/try; rm -rf $XDG_STATE_HOME/workit/approvals",
    "rm -rf $PWD/dist/*",
    `cd $SOMEWHERE && workit check --name x -- bash -c 'rm -rf *'`,
  ])
    free(command);
});
