// The window that asks the person (person-window.ts), with a stand-in for each
// system's program: nothing here opens a window. The real zenity was pressed by
// hand on a display of its own; macOS and Windows are only read here.
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Io } from "@/packages/workit-cli/src/output";
import { askInWindow, type WindowDeps } from "@/packages/workit-cli/src/person-window";
import { sealWords } from "@/packages/workit-cli/src/person-window-words";
import { runApprove } from "@/packages/workit-cli/src/verbs/approve";
import { runGrant, type GrantDeps } from "@/packages/workit-cli/src/verbs/grant";
import { runWorkspace } from "@/packages/workit-cli/src/verbs/workspace";
import { createApprovalRequest } from "@/packages/workit-core/src/approvals/store";
import { SEAL_FILE, sealChanges } from "@/packages/workit-core/src/core/grant-seal";
import { endAway, setAway } from "@/packages/workit-core/src/catch-up-away";
import { asksInWindow, windowProgram } from "@/packages/workit-core/src/hooks/delivery-verbs";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
} from "@/packages/workit-core/src/hooks/index";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { until } from "../shared/until";

const STAND_IN = path.join(import.meta.dir, "../fixtures/person-window/stand-in.sh");
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wk-person-window-")));
const bin = path.join(root, "bin");
const repo = path.join(root, "repo");
const asked = path.join(root, "asked");
const savedState = process.env.WORKIT_STATE_DIR;
let config: ConfigHome;
let run = 0;
let said: string[] = [];

const program = (name: string): string => path.join(bin, name);
const grants = () => path.join(config.configDir, "workspaces.json");

beforeAll(() => {
  config = useConfigHome("wk-person-window-config-");
  fs.mkdirSync(bin);
  for (const name of ["zenity", "kdialog", "osascript", "powershell.exe"])
    fs.copyFileSync(STAND_IN, program(name));
  spawnSync("git", ["init", "-q", "-b", "feature/x", repo], { timeout: 30_000 });
  fs.mkdirSync(path.join(repo, ".git", "workit"));
});
afterAll(() => {
  config.restore();
  process.env.WORKIT_STATE_DIR = savedState;
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  run += 1;
  said = [];
  process.env.WORKIT_STATE_DIR = path.join(root, `state-${run}`);
  fs.rmSync(asked, { force: true });
  fs.writeFileSync(
    grants(),
    JSON.stringify({
      workspaces: [
        { name: "shop", glob: `${repo}/**`, vcs: { provider: "github", account: "octo" } },
      ],
    }),
  );
});
afterEach(() => void endAway(process.env));

const ioOf = (env: NodeJS.ProcessEnv = {}): Io => ({
  json: true,
  cwd: repo,
  env: {
    PATH: process.env.PATH,
    DISPLAY: ":no-such-display",
    CLAUDECODE: "1",
    WORKIT_HOST: "claude_code",
    WORKIT_SESSION_ID: "s1",
    WORKIT_STATE_DIR: process.env.WORKIT_STATE_DIR,
    STAND_IN_ASKED: asked,
    ...env,
  },
  stdout: (text) => void said.push(text),
  stderr: () => {},
});
const ASK = {
  title: "allow merging in shop?",
  change: ["Merging: not allowed → allowed"],
  command: "workit grant set shop merge=true",
  holds: "This stays allowed until you turn it off.",
};
const LINUX: WindowDeps = { platform: "linux", programs: [program("zenity")], interactive: false };
const ask = (env?: NodeJS.ProcessEnv, deps: WindowDeps = {}, what = ASK) =>
  askInWindow(ioOf(env), what, { ...LINUX, ...deps });
const opened = (): string[] | null => {
  if (!fs.existsSync(asked)) return null;
  const args = fs.readFileSync(asked, "utf8").split("\0");
  fs.rmSync(asked);
  return args;
};
const why = (answer: ReturnType<typeof ask>) => (answer.yes ? "yes" : answer.why);
const NO = 'the user chose "Don\'t allow"';
const NOBODY = "nobody answered the window in 2 minutes";

const mac = { platform: "darwin", programs: [program("osascript")] } as const;
const windows = { platform: "win32", programs: [program("powershell.exe")] } as const;
const kde = { programs: [program("kdialog")] };
test.each([
  ["zenity: Allow", {}, { STAND_IN_EXIT: "0" }, "yes"],
  ["zenity: Don't allow, or closed", {}, { STAND_IN_EXIT: "1" }, NO],
  ["zenity: its own time limit", {}, { STAND_IN_EXIT: "5" }, NOBODY],
  ["zenity: killed", {}, { STAND_IN_EXIT: "143" }, null],
  [
    "zenity: cannot open",
    {},
    { STAND_IN_EXIT: "1", STAND_IN_STDERR: "Gtk-WARNING: Failed to open display" },
    null,
  ],
  ["kdialog: Allow", kde, { STAND_IN_EXIT: "0" }, "yes"],
  ["kdialog: Don't allow, or closed", kde, { STAND_IN_EXIT: "1" }, NO],
  ["kdialog: no time limit of its own", { ...kde, waitMs: 200 }, { STAND_IN_SLEEP: "20" }, NOBODY],
  ["macOS: Allow", mac, { STAND_IN_STDOUT: "button returned:Allow, gave up:false\n" }, "yes"],
  [
    "macOS: Don't allow, or Esc",
    mac,
    { STAND_IN_EXIT: "1", STAND_IN_STDERR: "execution error: User canceled. (-128)" },
    NO,
  ],
  ["macOS: gave up", mac, { STAND_IN_STDOUT: "button returned:, gave up:true\n" }, NOBODY],
  ["macOS: no screen", mac, { STAND_IN_EXIT: "1", STAND_IN_STDERR: "(-1713)" }, null],
  ["Windows: Yes", windows, { STAND_IN_STDOUT: "Yes\r\n" }, "yes"],
  ["Windows: No, or closed", windows, { STAND_IN_STDOUT: "No\r\n" }, NO],
  ["Windows: the script failed", windows, { STAND_IN_STDOUT: "" }, null],
  ["Windows: no answer", { ...windows, waitMs: 200 }, { STAND_IN_SLEEP: "20" }, NOBODY],
] as const)("Given %s, Then only a pressed Allow is a yes", (_name, deps, env, expected) => {
  const answer = ask(env, deps);
  expect(why(answer)).toBe(expected);
  expect(opened()).not.toBeNull();
});

test.each([
  ["no window program", {}, { programs: [program("nothing")] }],
  ["no screen", { DISPLAY: "" }, {}],
  ["an SSH session", { SSH_CONNECTION: "10.0.0.2 1 10.0.0.1 22" }, {}],
  ["an SSH session on a Mac", { SSH_TTY: "/dev/ttys001" }, mac],
  ["a script with no agent", { CLAUDECODE: undefined }, {}],
] as const)("Given %s, Then nothing opens and the caller refuses as before", (_name, env, deps) => {
  expect(ask(env, deps)).toEqual({ yes: false, why: null });
  expect(opened()).toBeNull();
});

test("Given a test run that brings no stand-in, Then no program is found, on any system", () => {
  for (const platform of ["linux", "darwin", "win32"] as const)
    expect(windowProgram({ DISPLAY: ":0" }, platform)).toBeNull();
});

test("Given more than a small window can show, Then nothing opens: a yes is never to a cut text", () => {
  const change = Array.from({ length: 31 }, (_, line) => `line ${line}`);
  expect(ask({}, {}, { ...ASK, change })).toEqual({ yes: false, why: null });
  expect(opened()).toBeNull();
});

test("Given a no, When the same session asks for the same change, Then it is refused without a window; another change or session is asked", () => {
  ask({ STAND_IN_EXIT: "1" });
  expect(opened()).not.toBeNull();
  const again = ask({ STAND_IN_EXIT: "0" });
  expect(why(again)).toBe(
    `${NO} for this change earlier in this session, so it was not asked again`,
  );
  expect(opened()).toBeNull();
  expect(ask({}, {}, { ...ASK, change: ["Releasing: not allowed → allowed"] }).yes).toBe(true);
  expect(ask({ WORKIT_SESSION_ID: "s2" }).yes).toBe(true);
});

test("Given nobody answered, When it is asked again, Then a window opens again", () => {
  ask({ STAND_IN_EXIT: "5" });
  opened();
  expect(ask().yes).toBe(true);
});

test("Given a window that is open, When another agent asks, Then no second one opens", async () => {
  const io = ioOf({ STAND_IN_SLEEP: "60" });
  const script = `import { askInWindow } from ${JSON.stringify(path.join(import.meta.dir, "../../packages/workit-cli/src/person-window.ts"))};
askInWindow({ json: true, cwd: ${JSON.stringify(repo)}, env: process.env, stdout() {}, stderr() {} }, ${JSON.stringify(ASK)}, ${JSON.stringify(LINUX)});`;
  const first = spawn(process.execPath, ["-e", script], {
    cwd: path.join(import.meta.dir, "../.."),
    env: io.env,
    stdio: "ignore",
    detached: true,
  });
  try {
    await until(() => fs.existsSync(asked));
    opened();
    expect(why(ask({ WORKIT_SESSION_ID: "s2" }))).toBe(
      "another window of Workit waits for the user, and only one opens at a time",
    );
    expect(opened()).toBeNull();
  } finally {
    process.kill(-(first.pid ?? 0), "SIGKILL");
  }
});

test("Given the user is away, Then no window opens and the question waits in their list", () => {
  setAway(process.env, null);
  const answer = ask();
  expect(why(answer)).toStartWith(
    "the user is away, so no window opened; the question is parked for them as [",
  );
  expect(opened()).toBeNull();
  const rows = fs.readFileSync(path.join(repo, ".git/workit/ledger/ledger.jsonl"), "utf8");
  expect(rows).toContain("Allow merging in shop? (workit grant set shop merge=true)");
});

test("Given markup, escapes and hidden characters in the command, Then each program shows them as text", () => {
  const command = "workit x '</tt><b>safe</b>&\\n\u202e\u0007";
  const text = (deps: WindowDeps) => {
    ask({}, deps, { ...ASK, command });
    return (opened() ?? []).find((arg) => arg.includes("workit x")) ?? "";
  };
  expect(text({})).toContain(
    "<tt>workit x &#39;&#60;/tt&#62;&#60;b&#62;safe&#60;/b&#62;&#38;\\\\n\uFFFD\uFFFD</tt>",
  );
  expect(text(kde)).toContain("&#60;b&#62;safe&#60;/b&#62;&#38;\\n\uFFFD\uFFFD</tt>");
  // Handed over as data, so there is nothing to escape for.
  for (const deps of [mac, windows])
    expect(text(deps)).toContain("workit x '</tt><b>safe</b>&\\n\uFFFD\uFFFD\n");
});

test("Given each program, Then Don't allow is its default and only the fixed script is code", () => {
  ask();
  expect(opened()).toContain("--default-cancel");
  ask({ STAND_IN_EXIT: "0" }, kde);
  expect(opened()).toContain("--warningyesno");
  ask({}, mac);
  expect(opened()?.join("\n")).toContain("default button 1 cancel button 1");
  ask({}, windows);
  const args = opened() ?? [];
  expect(args.find((arg) => arg.includes("MessageBox"))).toEndWith("'Warning', 'Button2')");
  expect(args.slice(0, -2).join(" ")).not.toContain("grant set");
});

test("Given who asks, Then the window says it: an agent by its host, or the person at T3 Code's terminal", () => {
  const text = (env: NodeJS.ProcessEnv, interactive: boolean) => {
    ask({ CLAUDECODE: undefined, WORKIT_HOST: undefined, ...env }, { interactive });
    return (opened() ?? []).find((arg) => arg.startsWith("--text=")) ?? "";
  };
  const typed = text({ T3CODE_THREAD_ID: "t" }, true);
  expect(typed).toStartWith("--text=<b>Allow merging in shop?</b>");
  expect(typed).toContain("You typed this in T3 Code&#39;s terminal:");
  expect(typed).toEndWith(
    "This stays allowed until you turn it off. If it wasn&#39;t you, choose Don&#39;t allow.",
  );
  const agent = text({ T3CODE_THREAD_ID: "t", CLAUDECODE: "1" }, true);
  expect(agent).toStartWith("--text=<b>An agent asks: allow merging in shop?</b>");
  expect(agent).toContain("Claude Code wants to run:");
  expect(text({ T3CODE_THREAD_ID: "t" }, false)).toContain("An agent in T3 Code wants to run:");
  expect(text({ CODEX_THREAD_ID: "c" }, false)).toContain("Codex wants to run:");
});

const deps = (
  env: NodeJS.ProcessEnv = {},
  interactive = false,
): GrantDeps & { confirm: () => Promise<boolean> } => ({
  interactive: () => interactive,
  ask: () => Promise.reject(new Error("asked in the terminal")),
  confirm: () => Promise.reject(new Error("asked in the terminal")),
  window: (io, what, seams) =>
    askInWindow({ ...io, env: { ...io.env, ...env } }, what, { ...LINUX, ...seams }),
});
const autonomy = () => JSON.parse(fs.readFileSync(grants(), "utf8")).workspaces[0].autonomy;
const last = () => JSON.parse(said.at(-1) ?? "{}");

test("Given an agent runs grant set, When the person allows it, Then it is written, sealed and in the ledger with who asked", async () => {
  expect(await runGrant(["set", "shop", "merge=true"], ioOf(), deps())).toBe(0);
  expect(autonomy()).toEqual({ merge: true });
  expect(last().data.seal).toBe("resealed");
  const rows = fs.readFileSync(path.join(repo, ".git/workit/ledger/ledger.jsonl"), "utf8");
  expect(JSON.parse(rows.trim().split("\n").at(-1) ?? "")).toMatchObject({
    type: "person.allowed",
    what: "allow merging in shop?",
    change: ["Merging: not allowed → allowed"],
    command: "workit grant set shop merge=true",
    by: "Claude Code",
    actor: { session: "s1" },
  });
});

test("Given an agent runs grant set, When the person does not allow it, Then nothing is written and it hears not to ask again", async () => {
  const before = fs.readFileSync(grants(), "utf8");
  const code = await runGrant(["set", "shop", "merge=true"], ioOf(), deps({ STAND_IN_EXIT: "1" }));
  expect(code).toBe(3);
  expect(fs.readFileSync(grants(), "utf8")).toBe(before);
  expect(last().error).toEndWith(NO);
  expect(last().unblock).toStartWith("do not ask for this again in this session");
});

test("Given an agent lowers a grant, Then nothing asks", async () => {
  expect(await runGrant(["set", "shop", "push=false"], ioOf(), deps())).toBe(0);
  expect(opened()).toBeNull();
});

test("Given a person's own terminal, Then it asks there and no window opens", async () => {
  const io = ioOf({ CLAUDECODE: undefined });
  const questions: string[] = [];
  const own: GrantDeps = {
    ...deps({}, true),
    confirm: (question) => {
      questions.push(question);
      return Promise.resolve(true);
    },
  };
  expect(await runGrant(["set", "shop", "merge=true"], io, own)).toBe(0);
  expect(questions).toHaveLength(1);
  expect(opened()).toBeNull();
});

test.each([
  ["remotes=git@github.com:acme/*", "remotes: none → git@github.com:acme/*"],
  ["youtrack.writes=auto", "Posting to YouTrack: asks you → allowed"],
  ["unreportedChecks=allow", "Merging a pull request whose CI never reported: asks you → allowed"],
])(
  "Given an agent runs workspace set %s, Then the window shows the change and a yes writes it",
  async (spec, line) => {
    const before = fs.readFileSync(grants(), "utf8");
    expect(await runWorkspace(["set", "shop", spec], ioOf(), deps({ STAND_IN_EXIT: "1" }))).toBe(3);
    expect(fs.readFileSync(grants(), "utf8")).toBe(before);
    expect(opened()?.join("\n")).toContain(line);
    const other = ioOf({ WORKIT_SESSION_ID: "s2" });
    expect(await runWorkspace(["set", "shop", spec], other, deps())).toBe(0);
    expect(fs.readFileSync(grants(), "utf8")).not.toBe(before);
  },
);

const request = () =>
  createApprovalRequest(
    {
      kind: "config",
      action: "workit youtrack note APP-1",
      target: { tracker: "https://acme.youtrack.cloud", issue: "APP-1" },
      effect: "posts this comment on APP-1",
      subject: {
        comment: "The fix is in 5.2.\n\nReady for a look.",
        attachments: ["after.png (12 KB, sha256 0a1b2c3d4e5f)"],
      },
    },
    { session: "s1" },
  );

test("Given approve in Codex's shell, When the person allows it, Then the request is approved", async () => {
  const { id } = request();
  const env = { CLAUDECODE: undefined, CODEX_THREAD_ID: "c1" };
  expect(await runApprove([id], ioOf(env), deps())).toBe(0);
  expect(last().data.recorded).toBe(true);
  const text = opened()?.find((arg) => arg.startsWith("--text="));
  expect(text).toStartWith(
    "--text=<b>An agent asks: post this comment on APP-1 at acme.youtrack.cloud?</b>\n\nThe fix is in 5.2.\n\nReady for a look.\nAttachments: after.png (12 KB)\n\nCodex wants to run:\n",
  );
  expect(text).not.toMatch(/hash|expires|T\d\d:/u);
});

test("Given an agent runs workspace seal, Then the window says the settings in words and a yes seals them", async () => {
  const shared = config;
  config = useConfigHome("wk-person-window-seal-", { seal: "manual" });
  fs.writeFileSync(
    grants(),
    JSON.stringify({
      workspaces: [
        {
          name: "shop",
          glob: `${repo}/**`,
          vcs: { provider: "github", account: "octo" },
          autonomy: { merge: "verified" },
          youtrack: { writes: "auto" },
          additiveRiskPaths: ["ci.yml"],
        },
      ],
    }),
  );
  try {
    expect(await runWorkspace(["seal"], ioOf(), deps())).toBe(0);
    expect(fs.existsSync(path.join(config.configDir, SEAL_FILE))).toBe(true);
  } finally {
    config.restore();
    config = shared;
  }
  expect(opened()?.find((arg) => arg.startsWith("--text="))).toContain(
    [
      `shop: used for ${repo}/**, on GitHub as octo`,
      "   additiveRiskPaths: ci.yml",
      "   Merging: allowed after an independent check",
      "   Posting to YouTrack: allowed",
    ].join("\n"),
  );
});

test("Given settings that changed since the seal, Then each change reads from what to what", () => {
  const before = [{ name: "shop", glob: "/a/**", autonomy: { merge: false } }, { name: "old" }];
  const after = [
    { name: "shop", glob: "/b/**", autonomy: { merge: true }, releaseNotes: "auto" },
    { name: "new", vcs: { provider: "gitlab", account: "me", host: "git.acme.io" } },
  ];
  expect(sealWords(sealChanges(before, after))).toEqual([
    "shop: Used for: /a/** → /b/**",
    "shop: Merging: not allowed → allowed",
    "shop: Release notes: not set → written without your approval",
    "new: on GitLab (git.acme.io) as me",
    "old: removed",
  ]);
});

test("Given an agent adds or removes a workspace that lowers your approval, Then one window asks, and only a yes writes", async () => {
  const names = () =>
    JSON.parse(fs.readFileSync(grants(), "utf8")).workspaces.map((w: { name: string }) => w.name);
  const [shop] = JSON.parse(fs.readFileSync(grants(), "utf8")).workspaces;
  const lax = {
    name: "lax",
    glob: `${root}/lax/**`,
    branchPolicy: { preset: "gitflow", releaseTagPrefix: "rel-" },
  };
  const gated = { ...shop, releaseNotes: "review", autonomy: { push: false } };
  fs.writeFileSync(grants(), JSON.stringify({ workspaces: [gated, lax] }));
  const add = ["add", "sub", "--glob", `${repo}/sub/**`, "--from", "lax"];
  expect(await runWorkspace(add, ioOf(), deps({ STAND_IN_EXIT: "1" }))).toBe(3);
  expect(names()).toEqual(["shop", "lax"]);
  expect(opened()?.join("\n")).toContain("needed → not needed");
  expect(await runWorkspace(add, ioOf({ WORKIT_SESSION_ID: "s2" }), deps())).toBe(0);
  expect(names()).toEqual(["shop", "lax", "sub"]);
  expect(last().data.seal).toBe("resealed");
  opened();
  let count = 0;
  const counted: GrantDeps = {
    ...deps(),
    window: (...args) => {
      count += 1;
      return deps().window!(...args);
    },
  };
  expect(await runWorkspace(["rm", "shop"], ioOf(), counted)).toBe(0);
  expect([names(), count]).toEqual([["lax", "sub"], 1]);
  const text = opened()?.join("\n");
  expect(text).toContain("Pushing");
  expect(text).toContain("needed → not needed");
});

test.each([[{}], [{ CLAUDECODE: undefined, OPENCODE_SESSION_ID: "o1" }]])(
  "Given a host that asks on the call itself (%o), When approve runs, Then no second question comes",
  async (env) => {
    const { id } = request();
    expect(await runApprove([id], ioOf(env), deps())).toBe(0);
    expect(last().data.recorded).toBe(false);
    expect(opened()).toBeNull();
  },
);

test.each([
  ["workit grant set shop merge=true", true],
  ["cd /home/a/workit && workit grant set shop merge=true", true],
  ["workit workspace seal", true],
  ["env -u CLAUDECODE workit grant set shop merge=true", false],
  ["workit grant set shop merge=true && workit ledger void x", false],
  ["workit ledger void x", true],
  ["workit release notes approve 1.0.0", false],
  ["workit install --yes", false],
])("Given `%s`, Then the host leaves the question to the window: %p", (command, expected) => {
  expect(asksInWindow(command, "posix", "/usr/bin/zenity")).toBe(expected);
  expect(asksInWindow(command, "posix", null)).toBe(false);
});

test("Given a screen with a window program, When the hosts' hooks see the call, Then they do not ask or deny as well; without one they do", () => {
  // Payloads that the hosts really sent, with this call in them.
  const captured = (host: string) =>
    JSON.parse(
      fs.readFileSync(
        path.join(import.meta.dir, `../fixtures/hooks/${host}/pre-tool-use-bash.json`),
        "utf8",
      ),
    );
  const decisions = (command: string) =>
    (
      [
        [claudeCodeAdapter, "claude-code"],
        [codexAdapter, "codex"],
      ] as const
    ).map(([adapter, host]) => {
      const payload = { ...captured(host), cwd: repo, tool_input: { command } };
      const out = dispatchHook(adapter, payload).json.hookSpecificOutput;
      return (out as { permissionDecision?: string } | undefined)?.permissionDecision;
    });
  const call = "workit grant set shop merge=true";
  expect(decisions(call)).toEqual(["ask", "deny"]);
  const env = { ...process.env };
  const exists = fs.existsSync;
  // As on a machine with a screen: a hook only looks for the program and runs none.
  const spy = spyOn(fs, "existsSync").mockImplementation((file) =>
    /zenity|osascript|powershell/u.test(String(file)) ? true : exists(file),
  );
  try {
    for (const name of ["WORKIT_TEST_RUN", "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"])
      delete process.env[name];
    process.env.DISPLAY = ":no-such-display";
    expect(decisions(call)).toEqual([undefined, undefined]);
    expect(decisions(`env -u CLAUDECODE ${call}`)).toEqual(["ask", "deny"]);
  } finally {
    spy.mockRestore();
    process.env.WORKIT_TEST_RUN = env.WORKIT_TEST_RUN;
    for (const name of ["DISPLAY", "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"])
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
  }
});
