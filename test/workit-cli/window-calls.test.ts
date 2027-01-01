// Who asks the user, per call and host, with and without the allow rules that
// `workit setup` writes for the calls with a window of their own: never two
// questions, never none. The rules are the real ones, each hook gets a payload
// that its host really sent, and each command runs through the CLI's own entry
// with a stand-in for the window program.
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CLAUDE_ALLOW,
  CLAUDE_ASK,
  codexRulesText,
} from "@/packages/workit-cli/src/admin/host-permissions";
import { main } from "@/packages/workit-cli/src/main";
import { createApprovalRequest } from "@/packages/workit-core/src/approvals/store";
import * as verbs from "@/packages/workit-core/src/hooks/delivery-verbs";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
} from "@/packages/workit-core/src/hooks/index";
import { segmentsOf } from "@/packages/workit-core/src/hooks/shell-words";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { ALLOW, standIn } from "../shared/person-window";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wk-window-calls-")));
const repo = path.join(root, "repo");
const asked = path.join(root, "asked");
const zenity = path.join(root, "zenity");
const saved = { ...process.env };
let config: ConfigHome;
let home = "";
let turn = 0;

beforeAll(() => {
  config = useConfigHome("wk-window-calls-config-", { seal: "manual" });
  for (const args of [
    `init -q -b feature/x ${repo}`,
    `-C ${repo} -c user.name=T -c user.email=t@example.invalid -c commit.gpgsign=false commit -q --allow-empty -m x`,
  ])
    expect(spawnSync("git", args.split(" "), { timeout: 30_000 }).status).toBe(0);
  for (const dir of ["sub", "with two  spaces"]) fs.mkdirSync(path.join(repo, dir));
});
afterAll(() => {
  config.restore();
  process.env.WORKIT_STATE_DIR = saved.WORKIT_STATE_DIR;
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => fresh());

/** A home, a state and settings that no call before this one has touched. */
const fresh = (): void => {
  home = path.join(root, `home-${(turn += 1)}`);
  process.env.WORKIT_STATE_DIR = path.join(home, "state");
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  const plugin = path.join(home, ".cursor/plugins/local/workit");
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, "plugin.json"), "{}\n");
  const shop = {
    name: "shop",
    glob: `${repo}/**`,
    vcs: { provider: "github", account: "octo" },
    autonomy: { push: false },
  };
  fs.writeFileSync(
    path.join(config.configDir, "workspaces.json"),
    JSON.stringify({ workspaces: [shop] }),
  );
  fs.rmSync(path.join(config.configDir, "workspaces.json.seal"), { force: true });
  fs.rmSync(asked, { force: true });
  standIn(zenity, asked, ALLOW);
};

type Host = "claude-code" | "codex";
const MARKER = { "claude-code": "CLAUDECODE", codex: "CODEX_THREAD_ID" } as const;

/** Runs the command as the host's shell does; `program`: the window program it can reach. */
const runs = async (command: string, host: Host, program: string | null) => {
  const spy = spyOn(verbs, "windowProgram").mockReturnValue(program);
  let out = "";
  const steps = segmentsOf(command).map(({ words }) => words);
  const cd = steps[0]?.[0] === "cd" ? (steps[0][1] ?? "") : "";
  try {
    const code = await main([...(steps.at(-1) ?? []).slice(1), "--json"], {
      cwd: path.resolve(repo, cd),
      env: {
        HOME: home,
        PATH: process.env.PATH,
        WORKIT_STATE_DIR: process.env.WORKIT_STATE_DIR,
        WORKIT_SESSION_ID: "s1",
        [MARKER[host]]: "1",
      },
      stdout: (text) => void (out += text),
      stderr: () => {},
    });
    return { code, data: JSON.parse(out).data as { id?: string; recorded?: boolean } };
  } finally {
    spy.mockRestore();
  }
};

type Said = {
  permissionDecision?: string;
  permissionDecisionReason?: string;
  updatedInput?: { command: string };
};
/** What the host's hook says of it, on a machine with or without a screen. */
const hookSays = (command: string, host: Host, screen: boolean): Said => {
  const fixture = path.join(import.meta.dir, `../fixtures/hooks/${host}/pre-tool-use-bash.json`);
  const payload = {
    ...JSON.parse(fs.readFileSync(fixture, "utf8")),
    cwd: repo,
    tool_input: { command },
  };
  const names = ["WORKIT_TEST_RUN", "DISPLAY", "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"];
  const before = names.map((name) => [name, process.env[name]] as const);
  const exists = fs.existsSync;
  // A hook only looks for the program and runs none.
  const spy = spyOn(fs, "existsSync").mockImplementation((file) =>
    /zenity|osascript|powershell/u.test(String(file)) ? screen : exists(file),
  );
  try {
    for (const name of names) delete process.env[name];
    process.env.DISPLAY = ":no-such-display";
    const adapter = host === "codex" ? codexAdapter : claudeCodeAdapter;
    return dispatchHook(adapter, payload).json.hookSpecificOutput ?? {};
  } finally {
    spy.mockRestore();
    for (const [name, value] of before)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
};

/** Claude Code's matcher: `*` is any text, and a last ` *` also nothing. */
const claudeMatches = (rule: string, command: string): boolean => {
  const body = /^Bash\((.*)\)$/u.exec(rule)?.[1] ?? "";
  const [start = "", ...rest] = body.split("*");
  if (!rest.length) return command === body;
  if (body.endsWith(" *") && rest.length === 1)
    return command === start.trimEnd() || command.startsWith(start);
  return command.startsWith(start) && rest.every((part) => command.includes(part));
};
/** Codex's matcher: the first words of the call, as `codex execpolicy check` reads them. */
const codexPatterns = (decision: string): string[][] =>
  [...codexRulesText().matchAll(/pattern = (\[[^\]]*\]),\s*decision = "(\w+)"/gu)]
    .filter(([, , said]) => said === decision)
    .map(([, words]) => JSON.parse(words ?? "[]") as string[]);
const allowedBy = (command: string, host: Host): string[] =>
  host === "claude-code"
    ? CLAUDE_ALLOW.filter((rule) => claudeMatches(rule, command))
    : codexPatterns("allow")
        .filter((words) => words.every((word, at) => command.split(" ")[at] === word))
        .map((words) => words.join(" "));

/** Who asks or refuses, in order. `rule`: with the rules for these calls, or only those before them. */
const whoAsks = async (
  written: string,
  host: Host,
  rule: boolean,
  screen: boolean,
): Promise<string> => {
  const who: string[] = [];
  const said = hookSays(written, host, screen);
  const hook = said.permissionDecision;
  // The host judges and runs what the hook makes of it.
  const command = said.updatedInput?.command ?? written;
  if (hook === "deny") return "host refuses";
  const allowed = rule
    ? allowedBy(command, host).length > 0
    : allowedBy(command, host).some((by) => /workit ledger/u.test(by));
  if (host === "claude-code" && (hook === "ask" || !allowed)) who.push("host");
  // Codex runs a call with no rule in its sandbox, where no program reaches the screen.
  const reaches = screen && (host === "claude-code" || allowed);
  const { code, data } = await runs(command, host, reaches ? zenity : null);
  if (fs.existsSync(asked)) who.push("window");
  else if (data?.recorded === false) who.push("nothing approved");
  else if (code !== 0) who.push("refused");
  return who.join(", ") || "nobody";
};

const verdict = async (): Promise<string> => {
  const argv = "workit ledger verdict failed --kind live --how x";
  return `workit ledger void ${(await runs(argv, "claude-code", null)).data.id ?? ""} --reason x`;
};
const approval = (): string =>
  `workit approve ${
    createApprovalRequest(
      {
        kind: "config",
        action: "workit youtrack note APP-1",
        target: { tracker: "https://acme.youtrack.cloud", issue: "APP-1" },
        effect: "posts this comment on APP-1",
        subject: { comment: "x", attachments: [] },
      },
      { session: "s1" },
    ).id
  }`;

/** With a screen and with none: first with the rule, then without it. */
type Row = [with_: [string, string], without: [string, string]];
const CLAUDE: Row = [
  ["window", "host, refused"],
  ["host, window", "host, refused"],
];
const CODEX: Row = [
  ["window", "host refuses"],
  ["refused", "host refuses"],
];
/** Codex: the hook names the call to send instead (its own test below). */
const REFUSED: Row = [
  ["host refuses", "host refuses"],
  ["host refuses", "host refuses"],
];
const FREE: Row = [
  ["nobody", "nobody"],
  ["host", "host"],
];
test.each<[string, string | (() => string | Promise<string>), Row, Row]>([
  ["a raise", "workit grant set shop merge=true", CLAUDE, CODEX],
  ["a raise after a cd", "cd sub && workit grant set shop merge=true", CLAUDE, REFUSED],
  [
    "a raise after a cd to the folder it names",
    () => `cd ${repo}/sub && workit --cwd ${repo}/sub grant set shop merge=true`,
    CLAUDE,
    REFUSED,
  ],
  ["a raise, the folder first", "workit --cwd sub grant set shop merge=true", CLAUDE, REFUSED],
  ["the seal after a cd", "cd sub && workit workspace seal", CLAUDE, REFUSED],
  // No user-only call for the hook, which so says nothing where no window can open.
  [
    "a raise by unset",
    "workit grant unset shop push",
    [
      ["window", "refused"],
      ["host, window", "host, refused"],
    ],
    [
      ["window", "refused"],
      ["refused", "refused"],
    ],
  ],
  ["the seal", "workit workspace seal", CLAUDE, CODEX],
  ["setup", "workit setup --hosts=codex --yes", CLAUDE, CODEX],
  ["setup without --yes", "workit setup --hosts=codex", ...bothRefuse()],
  ["uninstall", "workit uninstall --hosts=cursor --yes", CLAUDE, CODEX],
  // The `ledger` rule allows it, with these rules or without.
  [
    "a void",
    verdict,
    [
      ["window", "host, refused"],
      ["window", "host, refused"],
    ],
    [
      ["window", "host refuses"],
      ["window", "host refuses"],
    ],
  ],
  // Claude Code's own question is the one that counts there.
  [
    "an approval",
    approval,
    [
      ["host, nothing approved", "host, nothing approved"],
      ["host, nothing approved", "host, nothing approved"],
    ],
    [
      ["window", "host refuses"],
      ["nothing approved", "host refuses"],
    ],
  ],
  // Stricter only: nobody has to allow it.
  ["a lower grant by unset", "workit grant unset shop merge", FREE, [FREE[0], FREE[0]]],
])("Given %s, Then one asks or refuses, never two, never none", async (_, call, claude, codex) => {
  const row = async (host: Host): Promise<Row> => {
    const cell = async (rule: boolean, screen: boolean) => {
      fresh();
      return whoAsks(typeof call === "string" ? call : await call(), host, rule, screen);
    };
    return [
      [await cell(true, true), await cell(true, false)],
      [await cell(false, true), await cell(false, false)],
    ];
  };
  expect(await row("claude-code")).toEqual(claude);
  expect(await row("codex")).toEqual(codex);
});

/** A call that the CLI refuses in any agent's shell before it opens a window. */
function bothRefuse(): [Row, Row] {
  return [
    [
      ["refused", "host, refused"],
      ["host, refused", "host, refused"],
    ],
    [
      ["refused", "host refuses"],
      ["refused", "host refuses"],
    ],
  ];
}

test.each([
  "workit --session s2 grant set shop merge=true",
  "env WORKIT_SESSION_ID=s2 workit grant set shop merge=true",
  "WORKIT_SESSION_ID=s2 workit setup --yes",
  "workit grant raise shop merge",
  "workit grant settle shop",
  "workit setups --yes",
  "workit uninstaller --yes",
  "workit install --hosts=codex --yes",
  "workit upgrade --yes",
  "workit init",
  "workit workspace sealed",
  // These write some settings with no question, so no rule may cover them.
  "workit workspace set shop changelog=update",
  "workit workspace add x --glob /x/**",
  "workit workspace rm shop",
  "workit feedback x --post",
])("Given `%s`, Then no allow rule of either host covers it", (command) => {
  expect(allowedBy(command, "claude-code")).toEqual([]);
  expect(allowedBy(command, "codex")).toEqual([]);
});

test.each([
  "workit --session s2 grant set shop merge=true",
  "workit --session=s2 workspace seal",
  "env -u CLAUDECODE workit setup --yes",
  "workit grant set shop merge=true && workit workspace seal",
])("Given `%s` on a machine with a screen, Then the hook decides and not the rule", (command) => {
  expect(hookSays(command, "claude-code", true).permissionDecision).toBe("ask");
  expect(hookSays(command, "codex", true).permissionDecision).toBe("deny");
});

test.each([
  ["a folder", "sub", "window"],
  ["one with spaces", '"with two  spaces"', "window"],
  // As the `cd` would have failed: nobody is asked and nothing is written.
  ["one that does not exist", "/no/such/folder", "refused"],
])(
  "Given %s in a `cd` before the call, Then both hosts get it in the form of the rule, with that folder",
  async (_, dir, expected) => {
    const call = `workit grant set --cwd ${dir} shop merge=true`;
    for (const written of [
      `cd ${dir} && workit grant set shop merge=true`,
      `cd ${dir} && workit grant  set shop merge=true`,
      `workit --cwd ${dir} grant set shop merge=true`,
      // A relative `--cwd` after a `cd` is another folder, so that form stays as it is.
      ...(dir.startsWith("/")
        ? [`cd ${dir} && workit --cwd ${dir} grant set shop merge=true`]
        : []),
    ]) {
      expect(hookSays(written, "claude-code", true).updatedInput?.command).toBe(call);
      expect(hookSays(written, "codex", true).permissionDecisionReason).toContain(`\`${call}\``);
    }
    for (const host of ["claude-code", "codex"] as const) {
      fresh();
      const { permissionDecision, updatedInput } = hookSays(call, host, true);
      expect([permissionDecision, updatedInput]).toEqual([undefined, undefined]);
      expect(await whoAsks(call, host, true, true)).toBe(expected);
    }
  },
);

test("Given a pipe after the call, Then Codex is not told that a window can ask there", () => {
  const written = "cd sub && workit grant set shop merge=true | tail -5";
  expect(hookSays(written, "codex", true).permissionDecision).toBeUndefined();
});

test.each([
  // What only looks like one of the calls, or has no rule, keeps the folder first.
  ["cd sub && workit grant settle shop", "workit --cwd sub grant settle shop"],
  ["cd sub && workit workspace set shop docs=off", "workit --cwd sub workspace set shop docs=off"],
  // The host asks on `approve` only as a plain call.
  ["workit --cwd sub approve", undefined],
])("Given `%s`, Then the hook makes it %p, which no rule covers", (written, call) => {
  expect(hookSays(written, "claude-code", true).updatedInput?.command).toBe(call);
  expect(allowedBy(call ?? written, "claude-code")).toEqual([]);
});

test("Given Claude Code, Then no rule covers `workit approve`, which it asks on itself, and no ask rule stands beside an allowed window call", () => {
  expect(allowedBy("workit approve ap_aaaaaaaa", "claude-code")).toEqual([]);
  for (const call of verbs.WINDOW_CALLS)
    expect(CLAUDE_ASK.filter((rule) => claudeMatches(rule, `workit ${call} x`))).toEqual([]);
});
