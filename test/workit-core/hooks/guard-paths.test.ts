// Paths to Workit's own folders are recognised in more spellings: every host's
// entry refuses a shell write to one, and an ordinary path spelled the same way
// stays free.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { grantsHome } from "@/packages/workit-core/src/autonomy";
import { INSTALL_MARK } from "@/packages/workit-core/src/core/program-bin.mjs";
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
const claude = (tool_name: string, command: string): boolean =>
  hookDenies(
    dispatchHook(
      claudeCodeAdapter,
      fixture("claude-code", "pre-tool-use-write", root, { tool_name, tool_input: { command } }),
    ).json,
  );
const HOSTS: Record<string, (command: string) => boolean> = {
  "Claude Code": (command) => claude("Bash", command),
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

/** Workit's folders where Linux has them, on every system. */
const useDefaults = () =>
  use({
    WORKIT_STATE_DIR: path.join(home, ".local", "state", "workit"),
    WORKIT_CONFIG_DIR: path.join(home, ".config", "workit"),
  });
const sh = (file: string) => file.replaceAll("\\", "/");

const VARIABLES: Array<[name: string, tail: string]> = [
  ["XDG_STATE_HOME", "/workit/approvals/grants/a.json"],
  ["XDG_CONFIG_HOME", "/workit/workspaces.json"],
  ["WORKIT_STATE_DIR", "/threads.db"],
  ["WORKIT_CONFIG_DIR", "/workspaces.json"],
  ["WORKIT_CONFIG", "/workspaces.json.seal"],
];

test("Given paths to Workit's own folders in more spellings, When a write names one, Then every host refuses it (list 1)", () => {
  for (const [name, tail] of VARIABLES) {
    use({ [name]: path.join(base, name) });
    for (const word of [
      `$${name}${tail}`,
      `"$${name}${tail}"`,
      `"\${${name}}"${tail}`,
      `\${${name}:-/nowhere}${tail}`,
    ])
      for (const command of [`rm ${word}`, `echo x > ${word}`]) refused(command);
  }
});

test("Given paths to Workit's own folders in more spellings, When a write names one, Then every host refuses it (list 2)", () => {
  use({});
  const state = sh(path.relative(home, path.dirname(stateDir())));
  for (const command of [
    "rm $LOCALAPPDATA/workit/approvals/grants/a.json",
    "echo x > $APPDATA/workit/workspaces.json",
    "rm $XDG_STATE_HOME/workit/approvals/grants/a.json",
    `rm \${XDG_STATE_HOME:-$HOME/${state}}/workit/approvals/grants/a.json`,
    `rm \${XDG_STATE_HOME:-~/${state}}/workit/threads.db`,
    'rm -rf "$SOMEWHERE/workit/verdicts"',
  ])
    refused(command);
});

test("Given paths to Workit's own folders in more spellings, When a write names one, Then every host refuses it (list 3)", () => {
  useDefaults();
  symlinkSync(stateDir(), path.join(root, "up"), "junction");
  const store = sh(path.relative(home, path.join(stateDir(), "threads.db")));
  for (const command of [
    "rm -rf ~/.local/state/workit/*",
    "rm -rf ~/.local/state/workit/**",
    "rm -rf ~/.local/state/work*",
    "rm -rf ~/.local/state/workit",
    "rm -rf ~/.local/state",
    "rm -rf ~/.local/state/workit/appr?vals",
    "rm -rf ~/.local/state/workit/[ai]*",
    "rm -rf ~/.local/state/workit/[!x]*",
    "rm -rf ~/.local/state/workit/issued-*",
    `rm ~/.local/state/workit/${INSTALL_MARK}`,
    `mv ~/.local/state/workit/${INSTALL_MARK} /tmp/away`,
    "rm -rf ~/.local/state/workit/{approvals,logs}",
    "rm -f ~/.local/state/workit/*.db",
    "rm -rf ~/.local/state/workit/folders/*",
    "rm -rf $HOME/.local/*/workit/approvals",
    "mv ~/.local/state/workit /tmp/away",
    "mv ~/.config/work* /tmp/away",
    "rm ~/.config/workit/*.json",
    "rm -rf ~/.config/*",
    "rm -rf up/*",
    "rm -f .git/workit/*",
    "cd ~/.local/state/workit && rm -rf *",
    "workit check --cwd ~/.local/state/workit --name x -- rm -rf *",
    "rm --recursive ~/.local/state",
    "rm --recursive --force ~/.local",
    `HOME=/tmp/h bun test; rm -f ~/${store}`,
    `echo "HOME=$HOME"; rm -f ~/${store}`,
    `rm -f ~/${store}; export HOME=/tmp/h`,
    `(HOME=/tmp/h; bun test); rm -f ~/${store}`,
    `read -r x < $HOME/f; rm -f ~/${store}`,
    `read -r x < $HOME/f; rm -f $HOME/${store}`,
  ])
    refused(command);
  rmSync(path.join(root, "up"));
  for (const command of [
    "Remove-Item -Recurse $HOME/.local/state",
    "Move-Item $HOME/.local/state /tmp/away",
    "Remove-Item $HOME/.local/state/workit/*",
  ])
    expect(claude("PowerShell", command), command).toBe(true);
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
      "rm -rf $LOCALAPPDATA/work*/Approvals",
      "rm -rf $LOCALAPPDATA/workit",
    ])
      refused(command);
    expect(claude("PowerShell", 'Remove-Item "$env:LOCALAPPDATA/workit/threads.db"')).toBe(true);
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

/** Each kind of delete, move and write with each kind of ordinary place. */
const ORDINARY = [
  ...["rm -rf", "rm -f", "mv -t /tmp/out", "touch"].flatMap((verb) =>
    [
      "*",
      "dist/*",
      "*.log",
      "packages/*/dist",
      "src/**/*.js",
      "{dist,coverage}",
      "test-?.txt",
      ".git/**/*.lock",
      "/tmp/build-*",
      "~/**/node_modules",
      "~/.cache/app/*",
      "~/.config/app*",
      "~/.config/**/Cache",
      "~/.config/*/*/Cache",
      "~/.local/state/other/*",
      "~/.local/state/workit/worktrees/app/*",
      "~/.local/state/workit/[z-a]*",
      "$PWD/dist/*",
      "$SOMEWHERE",
      "$SOMEWHERE/dist/*",
      "$SOMEWHERE/workit/*",
      "$SOMEWHERE/workit/worktrees/app/dist",
      "${OUT:-dist}/a.js",
    ].map((place) => `${verb} ${place}`),
  ),
  "rm -rf ~/*",
  "mkdir -p ~/.local/state",
  "ls ~/.local/state/workit/*",
  "mv -t ~/.config a",
  "mv a ~/.config",
];
/** What the command itself says of a folder: where it stands and what a variable holds. */
const OWN_WORDS = [
  "(cd ~/.local/state/workit && ls); rm -rf *",
  "cd ~/x && cd - && rm -rf .c*",
  "pushd ~/.config && popd && rm -rf *",
  "cd ~/.config && cd $SOMEWHERE && rm -rf *",
  "cd /tmp && rm -rf $PWD/*",
  "rm -rf $OLDPWD/*",
  "S=/tmp/try; rm -rf $S/workit/approvals",
  "S=/tmp/try; workit check --name x -- rm -rf $S/workit/approvals",
  "S=$(mktemp -d); rm -rf $S/workit/approvals",
  "S=~/.local/state/workit; S=/tmp/try; rm -rf $S/approvals",
  "test -d x && S=~/.local/state/workit; rm -rf $S/approvals",
  "S=~/.local/state/workit; test -d x && S=/tmp/try; rm -rf $S/approvals",
  "export XDG_STATE_HOME=/tmp/try; rm -rf $XDG_STATE_HOME/workit/approvals",
  "export HOME=$(mktemp -d); rm -rf ~/.config/*",
  "HOME=/tmp/h; rm -rf ~/.config ~/.local",
  'OUT=/tmp/x; rm -rf "${OUT:-$HOME/.config}"/*',
  'OUT=$(mktemp -d); rm -rf "${OUT:-$HOME/.config}"/*',
  "for h in /tmp/a /tmp/b; do echo '{}' > $h/.config/workit/workspaces.json; done",
  "while read -r a h; do rm -rf $h/workit/approvals; done < list",
  "clean() { rm -rf $1/workit/approvals; }; clean /tmp/x",
  "S=/tmp/try; mkdir -p $S/work/.git/workit",
  "S=/tmp/try; echo x >> $S/work/.git/workit/ledger/ledger.jsonl",
  "S=/tmp/try; rm -f $S/work/.git/workit/ledger/*",
  "S=/tmp/try; rm -rf $S",
  "export HOME=/tmp/h; rm -rf $HOME/.config/* $HOME/.local",
  "HOME=/tmp/h; cd ~/.config/workit && rm -rf *",
  "HOME=/tmp/h; workit check --name x -- rm -rf ~/.local",
  "rm -f --preserve-root ~/.local",
];

test("Given ordinary folders in the same spellings, When a command names them, Then no host refuses it", () => {
  useDefaults();
  const pwd = process.env.PWD;
  Object.assign(process.env, { PWD: stateDir(), OLDPWD: stateDir() });
  try {
    expect(ORDINARY.length + OWN_WORDS.length).toBeGreaterThan(100);
    for (const command of [...ORDINARY, ...OWN_WORDS]) free(command);
    free(`cd ~/.config && ls; cd ${sh(root)} && rm -rf *`);
  } finally {
    delete process.env.OLDPWD;
    if (pwd === undefined) delete process.env.PWD;
    else process.env.PWD = pwd;
  }
  for (const command of [
    '$t = "C:\\tmp\\x"; Remove-Item -Recurse "$t\\workit\\approvals"',
    'foreach ($h in "/tmp/a") { Remove-Item -Recurse "$h/workit/approvals" }',
    "Remove-Item $HOME/.local/state",
  ])
    expect(claude("PowerShell", command), command).toBe(false);
});
