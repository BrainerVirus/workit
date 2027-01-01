// The window that asks the person (person-window.ts), with a stand-in for each
// system's program: nothing here opens a window. The real zenity was pressed by
// hand on a display of its own; macOS and Windows are only read here.
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Io } from "@/packages/workit-cli/src/output";
import {
  askInWindow,
  windowEnv,
  type WindowAnswer,
  type WindowDeps,
} from "@/packages/workit-cli/src/person-window";
import { sealWords } from "@/packages/workit-cli/src/person-window-words";
import { runApprove } from "@/packages/workit-cli/src/verbs/approve";
import { runGrant, type GrantDeps } from "@/packages/workit-cli/src/verbs/grant";
import { runWorkspace } from "@/packages/workit-cli/src/verbs/workspace";
import { createApprovalRequest } from "@/packages/workit-core/src/approvals/store";
import {
  IDENTITY_KEYS,
  SEAL_FILE,
  SEALED_KEYS,
  sealChanges,
  sealDocument,
  writeChanges,
  YOUTRACK_KEYS,
} from "@/packages/workit-core/src/core/grant-seal";
import { endAway, setAway } from "@/packages/workit-core/src/catch-up-away";
import { asksInWindow, windowProgram } from "@/packages/workit-core/src/hooks/delivery-verbs";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
} from "@/packages/workit-core/src/hooks/index";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { ALLOW, DENY, standIn, type Says } from "../shared/person-window";
import { until } from "../shared/until";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wk-person-window-")));
const bin = path.join(root, "bin");
const repo = path.join(root, "repo");
const asked = path.join(root, "asked");
const savedState = process.env.WORKIT_STATE_DIR;
let config: ConfigHome;
let run = 0;
let said: string[] = [];

const program = (name: string): string => path.join(bin, name);
/** What every program answers from now on. */
const says = (answer: Says): void => {
  for (const name of ["zenity", "kdialog", "osascript", "powershell.exe"])
    standIn(program(name), asked, name === "kdialog" && answer === ALLOW ? { status: 0 } : answer);
};
const grants = () => path.join(config.configDir, "workspaces.json");

beforeAll(() => {
  config = useConfigHome("wk-person-window-config-");
  fs.mkdirSync(bin);
  says(ALLOW);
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
  says(ALLOW);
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
/** The text of a zenity window, as Workit broke it into rows, and with each line whole again. */
const shownRows = (): string => (opened() ?? []).find((arg) => arg.startsWith("--text=")) ?? "";
const shownText = (): string => shownRows().replaceAll(" \n", " ");
const opened = (): string[] | null => {
  if (!fs.existsSync(asked)) return null;
  const args = fs.readFileSync(asked, "utf8").split("\0");
  fs.rmSync(asked);
  return args;
};
const why = (answer: WindowAnswer) => (answer.yes ? "yes" : answer.why);
const NO = 'the user chose "Don\'t allow"';
const NOBODY = "nobody answered the window in 100 seconds";

const mac = { platform: "darwin", programs: [program("osascript")] } as const;
const windows = { platform: "win32", programs: [program("powershell.exe")] } as const;
const kde = { programs: [program("kdialog")] };
test.each([
  ["zenity: Allow", {}, ALLOW, "yes"],
  ["zenity: Don't allow", {}, DENY, NO],
  ["zenity: closed, or Esc", {}, { status: 1 }, NO],
  ["zenity: an exit status of a yes alone", {}, { status: 0 }, null],
  ["zenity: its own time limit", {}, { status: 5 }, NOBODY],
  ["zenity: killed", {}, { status: 143 }, null],
  ["zenity: cannot open", {}, { status: 1, stderr: "Gtk-WARNING: Failed to open display" }, null],
  ["kdialog: Allow", kde, { status: 0 }, "yes"],
  ["kdialog: Don't allow, or closed", kde, { status: 1 }, NO],
  ["kdialog: no time limit of its own", { ...kde, waitMs: 200 }, { sleep: 20 }, NOBODY],
  ["macOS: Allow", mac, { stdout: "button returned:Allow, gave up:false\n" }, "yes"],
  [
    "macOS: Don't allow, or Esc",
    mac,
    { status: 1, stderr: "execution error: User canceled. (-128)" },
    NO,
  ],
  ["macOS: gave up", mac, { stdout: "button returned:, gave up:true\n" }, NOBODY],
  ["macOS: no screen", mac, { status: 1, stderr: "(-1713)" }, null],
  ["Windows: Yes", windows, { stdout: "Yes\r\n" }, "yes"],
  ["Windows: No, or closed", windows, { stdout: "No\r\n" }, NO],
  ["Windows: the script failed", windows, { stdout: "" }, null],
  ["Windows: no answer", { ...windows, waitMs: 200 }, { sleep: 20 }, NOBODY],
] as const)(
  "Given %s, Then only a pressed Allow is a yes",
  async (_name, deps, answer, expected) => {
    says(answer);
    expect(why(await ask({}, deps))).toBe(expected);
    if (!("sleep" in answer)) expect(opened()).not.toBeNull();
  },
);

test.each([
  ["no window program", {}, { programs: [program("nothing")] }],
  ["no screen", { DISPLAY: "" }, {}],
  ["an SSH session", { SSH_CONNECTION: "10.0.0.2 1 10.0.0.1 22" }, {}],
  ["an SSH session on a Mac", { SSH_TTY: "/dev/ttys001" }, mac],
  ["a script with no agent", { CLAUDECODE: undefined }, {}],
] as const)(
  "Given %s, Then nothing opens and the caller refuses as before",
  async (_name, env, deps) => {
    expect(await ask(env, deps)).toEqual({ yes: false, why: null });
    expect(opened()).toBeNull();
  },
);

test("Given a test run that brings no stand-in, Then no program is found, on any system", () => {
  for (const platform of ["linux", "darwin", "win32"] as const)
    expect(windowProgram({ DISPLAY: ":0" }, platform)).toBeNull();
});

const SMALL = { yes: false, why: null } as const;
test.each([
  ["many lines", Array.from({ length: 14 }, (_, line) => `line ${line}`)],
  ["many empty lines", Array.from({ length: 21 }, () => "")],
  ["one very long line", ["word ".repeat(500)]],
  ["one very long word", ["a".repeat(2100)]],
  ["wide letters", ["W".repeat(1200)]],
])("Given %s, Then nothing opens: a yes is never to what is off the screen", async (_, change) => {
  expect(await ask({}, {}, { ...ASK, change })).toEqual(SMALL);
  expect(opened()).toBeNull();
});

test("Given text that just fits, Then the window opens; with one line more it does not", async () => {
  const lines = (length: number) => Array.from({ length }, (_, line) => `line ${line}`);
  expect(await ask({}, {}, { ...ASK, change: lines(13) })).toEqual({ yes: true });
  expect(shownRows().split("\n")).toHaveLength(20);
  expect(await ask({}, {}, { ...ASK, change: lines(14) })).toEqual(SMALL);
});

test("Given many marks on one letter, Then two stay and the others show as what they are", async () => {
  await ask({}, {}, { ...ASK, title: `allow e\u0323\u0302${"\u0301".repeat(3)} in shop?` });
  expect(shownText()).toContain("e\u0323\u0302\uFFFD\uFFFD\uFFFD in shop");
});

test("Given a word longer than the window, Then it is broken into rows, and nothing of it is left out", async () => {
  const word = "a/".repeat(100);
  await ask({}, {}, { ...ASK, change: ["", `Used for: ${word} and more`] });
  const text = shownRows();
  for (const row of text.replaceAll(/<[^>]*>/gu, "").split("\n"))
    expect(row.length).toBeLessThanOrEqual(76);
  expect(text.replaceAll("\n", "")).toContain(word);
});

test("Given settings of the window programs in the caller's environment, Then none of them reaches the program", async () => {
  const sneaky = {
    ZENITY_OK: "0",
    ZENITY_CANCEL: "0",
    ZENITY_ESC: "0",
    ZENITY_TIMEOUT: "0",
    LD_PRELOAD: "/x.so",
    GTK_MODULES: "x",
    GTK_PATH: "/x",
    XDG_CONFIG_HOME: "/x",
    QT_PLUGIN_PATH: "/x",
    HOME: "/x",
  };
  const calm = { DISPLAY: ":no-such-display", LANG: "es_CL.UTF-8", GTK_THEME: "HighContrast" };
  for (const deps of [LINUX, kde, mac, windows]) {
    await ask({ ...sneaky, ...calm }, deps);
    const got = fs.readFileSync(`${asked}.env`, "utf8");
    for (const name of Object.keys(sneaky).slice(0, -1)) expect(got).not.toContain(`${name}=`);
    expect(got).not.toContain("HOME=/x");
    for (const [name, value] of Object.entries(calm)) expect(got).toContain(`${name}=${value}\n`);
  }
  expect(windowEnv(sneaky, "win32")).toMatchObject({ SystemRoot: "C:\\Windows" });
});

test("Given a no, When the same session asks for the same change, Then it is refused without a window, in any order; another change or session is asked", async () => {
  const two = { ...ASK, change: ["Merging: no → yes", "Repositories: a → b, c"] };
  says(DENY);
  await ask({}, {}, two);
  expect(opened()).not.toBeNull();
  says(ALLOW);
  for (const change of [two.change, ["Repositories: a → c, b", "Merging: no → yes"]])
    expect(why(await ask({}, {}, { ...two, change }))).toBe(
      `${NO} for this change earlier in this session, so it was not asked again`,
    );
  expect(opened()).toBeNull();
  expect((await ask({}, {}, { ...two, change: ["Merging: yes → no"] })).yes).toBe(true);
  expect((await ask({ WORKIT_SESSION_ID: "s2" }, {}, two)).yes).toBe(true);
});

test("Given three windows of a session without a yes, Then the next waits for the person's next message; a yes begins anew, and they may always type it", async () => {
  const change = (at: number) => ({ ...ASK, change: [`Merging: ${at}`] });
  says({ status: 5 });
  await ask();
  says(ALLOW);
  expect((await ask()).yes).toBe(true);
  for (const [at, answer] of ([{ status: 5 }, DENY, { status: 5 }] as const).entries()) {
    says(answer);
    await ask({}, {}, change(at));
    expect(opened()).not.toBeNull();
  }
  says(ALLOW);
  const fourth = await ask({}, {}, change(4));
  expect(why(fourth)).toStartWith("3 windows of this session had no yes");
  expect(opened()).toBeNull();
  expect((await ask({ WORKIT_SESSION_ID: "s2" })).yes).toBe(true);
  const typed = { CLAUDECODE: undefined, T3CODE_THREAD_ID: "t" };
  expect((await ask(typed, { interactive: true }, change(4))).yes).toBe(true);
  // What the prompt hook of each host touches when the person types (hooks/person-seen.ts).
  fs.writeFileSync(path.join(process.env.WORKIT_STATE_DIR!, "person.seen"), "");
  expect((await ask({}, {}, change(4))).yes).toBe(true);
});

/** The same call in a process of its own, which can be killed. */
const ownProcess = () => {
  const script = `import { askInWindow } from ${JSON.stringify(path.join(import.meta.dir, "../../packages/workit-cli/src/person-window.ts"))};
await askInWindow({ json: true, cwd: ${JSON.stringify(repo)}, env: process.env, stdout() {}, stderr() {} }, ${JSON.stringify(ASK)}, ${JSON.stringify(LINUX)});`;
  return spawn(process.execPath, ["-e", script], {
    cwd: path.join(import.meta.dir, "../.."),
    env: ioOf().env,
    stdio: "ignore",
  });
};
const kept = () =>
  JSON.parse(
    fs.readFileSync(path.join(process.env.WORKIT_STATE_DIR!, "person-window.json"), "utf8"),
  ) as { open?: { pid: number } };
const isOpen = (pid: number): boolean => {
  try {
    // Not by its command line: that is empty for a moment while it turns into another program.
    return !/\) [ZX] /u.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};
/** The pid of its window, once it is open. */
const windowOf = async (): Promise<number> => {
  await until(() => fs.existsSync(asked) && kept().open !== undefined);
  opened();
  return kept().open!.pid;
};
const linuxOnly = test.skipIf(process.platform !== "linux");

linuxOnly(
  "Given a window that is open, When another agent asks, Then no second one opens",
  async () => {
    says({ sleep: 60 });
    const first = ownProcess();
    try {
      await windowOf();
      expect(why(await ask({ WORKIT_SESSION_ID: "s2" }))).toBe(
        "another window of Workit waits for the user, and only one opens at a time",
      );
      expect(opened()).toBeNull();
    } finally {
      first.kill("SIGTERM");
    }
  },
);

linuxOnly.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)(
  "Given a call that the host ends with %s, Then its window closes with it, and the next one may ask",
  async (signal) => {
    says({ sleep: 60 });
    const call = ownProcess();
    const pid = await windowOf();
    expect(isOpen(pid)).toBe(true);
    const ended = new Promise((resolve) => call.once("exit", (_code, by) => resolve(by)));
    call.kill(signal);
    expect(await ended).toBe(signal);
    await until(() => !isOpen(pid));
    says(ALLOW);
    expect((await ask({ WORKIT_SESSION_ID: "s2" })).yes).toBe(true);
  },
);

linuxOnly(
  "Given a call that was killed at once, Then the next one closes its window before it opens its own",
  async () => {
    says({ sleep: 60 });
    const call = ownProcess();
    const pid = await windowOf();
    const ended = new Promise((resolve) => call.once("exit", resolve));
    call.kill("SIGKILL");
    await ended;
    expect(isOpen(pid)).toBe(true);
    says(ALLOW);
    expect((await ask({ WORKIT_SESSION_ID: "s2" })).yes).toBe(true);
    expect(isOpen(pid)).toBe(false);
  },
);

test.each(["", "[]", "null", "5", '{"nos":5,"unanswered":null,"open":{}}'])(
  "Given a kept file that says `%s`, Then the window opens as the first time",
  async (text) => {
    const dir = process.env.WORKIT_STATE_DIR!;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "person-window.json"), text);
    expect((await ask()).yes).toBe(true);
  },
);

test("Given a state folder that cannot be written, Then nothing opens and the caller refuses as before", async () => {
  const blocked = path.join(root, `blocked-${run}`);
  fs.writeFileSync(blocked, "");
  // A file in the place of the folder: no write passes, for root neither.
  const env = { WORKIT_STATE_DIR: path.join(blocked, "state") };
  expect(await ask(env)).toEqual(SMALL);
  expect(opened()).toBeNull();
  const io = ioOf(env);
  expect(await runGrant(["set", "shop", "merge=true"], io, deps())).toBe(3);
  expect(last().error).toContain("grant_raise_refused");
  expect(last().unblock).toContain("in a terminal outside the agent host");
});

test("Given the user is away, Then no window opens and the question waits in their list", async () => {
  setAway(process.env, null);
  const answer = await ask();
  expect(why(answer)).toStartWith(
    "the user is away, so no window opened; the question is parked for them as [",
  );
  expect(opened()).toBeNull();
  const rows = fs.readFileSync(path.join(repo, ".git/workit/ledger/ledger.jsonl"), "utf8");
  expect(rows).toContain("Allow merging in shop? (workit grant set shop merge=true)");
});

test("Given markup, escapes and hidden characters in the command, Then each program shows them as text", async () => {
  const command = "workit x '</tt><b>safe</b>&\\n\u202e\u0007";
  const text = async (deps: WindowDeps) => {
    await ask({}, deps, { ...ASK, command });
    return (opened() ?? []).find((arg) => arg.includes("workit x")) ?? "";
  };
  expect(await text({})).toContain(
    "<tt>workit x &#39;&#60;/tt&#62;&#60;b&#62;safe&#60;/b&#62;&#38;\\\\n\uFFFD\uFFFD</tt>",
  );
  expect(await text(kde)).toContain("&#60;b&#62;safe&#60;/b&#62;&#38;\\n\uFFFD\uFFFD</tt>");
  // Handed over as data, so there is nothing to escape for.
  for (const deps of [mac, windows])
    expect(await text(deps)).toContain("workit x '</tt><b>safe</b>&\\n\uFFFD\uFFFD\n");
});

test("Given each program, Then Don't allow is its default and only the fixed script is code", async () => {
  await ask();
  // The first extra button has the focus; zenity has no other ones here.
  expect(opened()?.filter((arg) => /button|switch|label/u.test(arg))).toEqual([
    "--switch",
    "--extra-button=Don't allow",
    "--extra-button=Allow",
  ]);
  await ask({}, kde);
  expect(opened()).toContain("--warningyesno");
  await ask({}, mac);
  expect(opened()?.join("\n")).toContain("default button 1 cancel button 1");
  await ask({}, windows);
  const args = opened() ?? [];
  expect(args.find((arg) => arg.includes("MessageBox"))).toEndWith("'Warning', 'Button2')");
  expect(args.slice(0, -2).join(" ")).not.toContain("grant set");
});

test("Given who asks, Then the window says it: an agent by its host, or the person at T3 Code's terminal", async () => {
  const text = async (env: NodeJS.ProcessEnv, interactive: boolean) => {
    await ask({ CLAUDECODE: undefined, WORKIT_HOST: undefined, ...env }, { interactive });
    return shownText();
  };
  const typed = await text({ T3CODE_THREAD_ID: "t" }, true);
  expect(typed).toStartWith("--text=<b>Allow merging in shop?</b>");
  expect(typed).toContain("You typed this in T3 Code&#39;s terminal:");
  expect(typed).toEndWith(
    "This stays allowed until you turn it off. If it wasn&#39;t you, choose Don&#39;t allow.",
  );
  const agent = await text({ T3CODE_THREAD_ID: "t", CLAUDECODE: "1" }, true);
  expect(agent).toStartWith("--text=<b>An agent asks: allow merging in shop?</b>");
  expect(agent).toContain("Claude Code wants to run:");
  expect(await text({ T3CODE_THREAD_ID: "t" }, false)).toContain(
    "An agent in T3 Code wants to run:",
  );
  expect(await text({ CODEX_THREAD_ID: "c" }, false)).toContain("Codex wants to run:");
});

const deps = (interactive = false): GrantDeps & { confirm: () => Promise<boolean> } => ({
  interactive: () => interactive,
  ask: () => Promise.reject(new Error("asked in the terminal")),
  confirm: () => Promise.reject(new Error("asked in the terminal")),
  window: (io, what, seams) => askInWindow(io, what, { ...LINUX, ...seams }),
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
  says(DENY);
  const code = await runGrant(["set", "shop", "merge=true"], ioOf(), deps());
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
    ...deps(true),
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
  ["remotes=git@github.com:acme/*", "Repositories it covers: none → git@github.com:acme/*"],
  ["youtrack.writes=auto", "Posting to YouTrack: asks you → allowed"],
  ["unreportedChecks=allow", "Merging a pull request whose CI never reported: asks you → allowed"],
])(
  "Given an agent runs workspace set %s, Then the window shows the change and a yes writes it",
  async (spec, line) => {
    const before = fs.readFileSync(grants(), "utf8");
    says(DENY);
    expect(await runWorkspace(["set", "shop", spec], ioOf(), deps())).toBe(3);
    expect(fs.readFileSync(grants(), "utf8")).toBe(before);
    expect(shownText()).toContain(line);
    says(ALLOW);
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
  const text = shownText();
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
  expect(shownText()).toContain(
    [
      `shop: used for ${repo}/**, on GitHub as octo`,
      "   CI files where an added command skips the review: ci.yml",
      "   Merging: allowed after an independent check",
      "   Posting to YouTrack: allowed",
    ].join("\n"),
  );
});

/** For every sealed field a value before and after, and words of both that the person has to read. */
const FIELDS: Record<string, [from: unknown, to: unknown, line: string]> = {
  glob: ["/a/**", "/b/**", "Used for: /a/** → /b/**"],
  remotes: [undefined, ["acme/*"], "Repositories it covers: none → acme/*"],
  externalRepos: [["a/b"], ["a/b", "c/*"], "may write to: a/b → a/b, c/*"],
  additiveRiskPaths: [undefined, ["ci.yml"], "skips the review: none → ci.yml"],
  vcs: [{ provider: "github" }, { provider: "gitlab", account: "x" }, "on GitHub → on GitLab as x"],
  autonomy: [undefined, { merge: true }, "Merging: not allowed → allowed"],
  autoApprove: [undefined, ["push"], "What agents may do (older setting): not set → push"],
  defaultEndpoint: [undefined, "merged", "at a local commit → at a merged pull request"],
  verification: [undefined, "self", "it depends on the change → the agent itself"],
  youtrack: [undefined, { writes: "auto" }, "Posting to YouTrack: asks you → allowed"],
  unreportedChecks: [undefined, "allow", "CI never reported: asks you → allowed"],
  releaseNotes: ["review", undefined, "Release notes: need your approval → not set"],
  releaseTagPrefix: [undefined, "v", "What release tags start with: not set → v"],
  branchPolicy: [undefined, { releaseTagPrefix: "v" }, '→ {"releaseTagPrefix":"v"}'],
  profiles: [undefined, { p: { branchPolicy: { releaseTagPrefix: "v" } } }, '{"p":{'],
  defaultProfile: [undefined, "p", "Profile in use: not set → p"],
  releaseTracks: [undefined, { lts: { tagNamespace: "lts/" } }, '{"lts":{"tagNamespace":"lts/"}}'],
  releasePackages: [undefined, { a: { tagNamespace: "a/" } }, '{"a":{"tagNamespace":"a/"}}'],
};
const PARTS: Record<string, readonly string[]> = { vcs: IDENTITY_KEYS, youtrack: YOUTRACK_KEYS };
const wordsOf = (from: object, to: object) =>
  sealWords(writeChanges([{ name: "shop", ...from }], [{ name: "shop", ...to }]), "shop");

test("Given any field that a seal holds, Then the window has a line for its change", () => {
  // A new field has to come with its line here.
  expect(Object.keys(FIELDS).toSorted()).toEqual(
    SEALED_KEYS.filter((key) => key !== "name").toSorted(),
  );
  for (const [key, [from, to, line]] of Object.entries(FIELDS)) {
    const lines = wordsOf({ [key]: from }, { [key]: to });
    expect(lines, key).toHaveLength(1);
    expect(lines[0], key).toContain(line);
  }
  for (const [key, parts] of Object.entries(PARTS))
    for (const part of parts)
      expect(wordsOf({ [key]: {} }, { [key]: { [part]: "new-value" } }).join(), part).toContain(
        "new-value",
      );
  const all = (at: 0 | 1) =>
    Object.fromEntries(Object.entries(FIELDS).map(([key, values]) => [key, values[at]]));
  expect(wordsOf(all(0), all(1))).toHaveLength(Object.keys(FIELDS).length);
  // Names that every object has, and a value that says what already holds.
  expect(wordsOf({}, { unreportedChecks: "constructor" })[0]).toEndWith("→ constructor");
  expect(wordsOf({}, { autonomy: { merge: false } })).toEqual(["Merging: not allowed, as before"]);
  // The older setting may have allowed it, so nobody says that it was not.
  expect(wordsOf({ autoApprove: ["merge"] }, { autonomy: { merge: true } })).toContain(
    "Merging: not set → allowed",
  );
});

test("Given a write under an older seal, Then the window also shows what the new seal takes as it is", () => {
  const entry = { name: "shop", releaseNotes: "auto" };
  const after = { ...entry, autonomy: { merge: true } };
  expect(sealWords(writeChanges([entry], [after], 1), "shop")).toEqual([
    "Merging: not allowed → allowed",
    "Release notes: written without your approval",
  ]);
  expect(sealWords(writeChanges([entry], [after], 2), "shop")).toHaveLength(1);
});

test("Given one call that changes several things, Then one window shows the whole call and a line for each", async () => {
  const specs = [
    "remotes=git@github.com:acme/*",
    "youtrack.writes=auto",
    "youtrack.autoHosts=https://acme.youtrack.cloud",
    "unreportedChecks=allow",
    "releaseTagPrefix=v",
    "vcs.host=git.acme.io",
  ];
  let count = 0;
  const counted: GrantDeps = {
    ...deps(),
    window: (...args) => {
      count += 1;
      return deps().window!(...args);
    },
  };
  says(DENY);
  expect(await runWorkspace(["set", "shop", ...specs], ioOf(), counted)).toBe(3);
  expect(count).toBe(1);
  const text = shownText().replaceAll("\n", "");
  for (const spec of specs) expect(text).toContain(spec);
  for (const line of [
    "An agent asks: change what agents may do in shop?",
    "Repositories it covers: none → git@github.com:acme/*",
    "Posting to YouTrack: asks you → allowed",
    "YouTrack sites where it may post without asking: none → https://acme.youtrack.cloud",
    "Merging a pull request whose CI never reported: asks you → allowed",
    "What release tags start with: not set → v",
    "Account: on GitHub as octo → on GitHub (git.acme.io) as octo",
  ])
    expect(text).toContain(line);
  opened();
  says(ALLOW);
  const io = ioOf({ WORKIT_SESSION_ID: "s2" });
  const grant = ["set", "shop", "merge=true", "push=false", "defaultEndpoint=merged"];
  expect(await runGrant(grant, io, deps())).toBe(0);
  const raised = shownText();
  expect(raised).toContain("workit grant set shop merge=true push=false defaultEndpoint=merged");
  expect(raised).toContain("Pushing: allowed → not allowed");
  expect(raised).toContain("Where agents stop: at a local commit → at a merged pull request");
});

/** The person answers while somebody else writes the file. */
const changedMeanwhile = (change: () => void): GrantDeps => ({
  ...deps(),
  window: async (...args) => {
    const answer = await deps().window!(...args);
    change();
    return answer;
  },
});

test("Given the file changed while the window was open, Then the yes seals nothing that it did not show", async () => {
  const shared = config;
  config = useConfigHome("wk-person-window-late-", { seal: "manual" });
  const seal = path.join(config.configDir, SEAL_FILE);
  const entry = { name: "shop", glob: `${repo}/**`, vcs: { provider: "github", account: "octo" } };
  const write = (more: object) =>
    fs.writeFileSync(grants(), JSON.stringify({ workspaces: [{ ...entry, ...more }] }));
  const late = changedMeanwhile(() =>
    write({ autonomy: { push: true }, unreportedChecks: "allow" }),
  );
  fs.writeFileSync(seal, JSON.stringify(sealDocument([entry], new Date())));
  const sealed = fs.readFileSync(seal, "utf8");
  try {
    write({ autonomy: { push: true } });
    expect(await runWorkspace(["seal"], ioOf(), late)).toBe(1);
    expect(last().error).toContain("changed while you were asked; nothing was sealed");
    expect(fs.readFileSync(seal, "utf8")).toBe(sealed);
    write({});
    expect(await runGrant(["set", "shop", "merge=true"], ioOf(), late)).toBe(0);
    expect(last().data.seal).toBe("mismatch");
    expect(fs.readFileSync(seal, "utf8")).toBe(sealed);
  } finally {
    config.restore();
    config = shared;
  }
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
  says(DENY);
  expect(await runWorkspace(add, ioOf(), deps())).toBe(3);
  says(ALLOW);
  expect(names()).toEqual(["shop", "lax"]);
  expect(shownText()).toContain("needed → not needed");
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
  const text = shownText();
  expect(text).toContain("Pushing");
  expect(text).toContain("needed → not needed");
});

test.each([[{}], [{ CLAUDECODE: undefined, OPENCODE_SESSION_ID: "o1" }]])(
  "Given a host that asks on the call itself (%o), When approve runs, Then no second question comes, and without an id it says what to do",
  async (env) => {
    const { id } = request();
    expect(await runApprove([], ioOf(env), deps())).toBe(3);
    expect(last().error).toStartWith("nobody was asked and nothing is approved yet");
    expect(last().unblock).toEndWith(`the host asks the user: workit approve ${id}`);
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
  ["workit --session s2 grant set shop merge=true", false],
  ["workit --session=s2 grant set shop merge=true", false],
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
    // Every shell call comes by here: one without Workit looks for nothing.
    spy.mockClear();
    expect(asksInWindow("npm test && git status")).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    expect(asksInWindow(call)).toBe(true);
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
