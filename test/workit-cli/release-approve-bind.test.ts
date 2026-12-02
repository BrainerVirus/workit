// #1019 fix round: a host's yes on `release notes approve` binds the checkout
// the hook read the draft from (the realpath of its git common dir), so a
// ticket minted on one checkout is refused in any other, even when the two
// drafts are byte-identical; and the hook never asks on a call whose checkout
// the shell, not the text, decides (`--cwd ~/repo`, `--cwd=$D`, odd spacing).
import { afterAll, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { inlineCallIn } from "@/packages/workit-core/src/approvals/inline";
import {
  releaseNotesAsk,
  releaseNotesCheckout,
} from "@/packages/workit-core/src/approvals/release-notes-ask";
import { consumeInlineAsk, INLINE_TICKET_ENV } from "@/packages/workit-core/src/approvals/store";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { enforceToolPolicy } from "@/packages/workit-pi/src/tools";

const base = realpathSync(mkdtempSync(path.join(tmpdir(), "wk-rn-bind-")));
const home = path.join(base, "home");
/** The agent's shell directory: no repository, so only --cwd names one. */
const shellCwd = path.join(base, "work");
const saved = { state: process.env.WORKIT_STATE_DIR, config: process.env.WORKIT_CONFIG };
mkdirSync(path.join(base, "config"), { recursive: true });
mkdirSync(home);
mkdirSync(shellCwd);
process.env.WORKIT_CONFIG = path.join(base, "config");
let run = 0;
beforeEach(() => {
  run += 1;
  process.env.WORKIT_STATE_DIR = path.join(base, `state-${run}`);
});
afterAll(() => {
  for (const [key, value] of [
    ["WORKIT_STATE_DIR", saved.state],
    ["WORKIT_CONFIG", saved.config],
  ] as const)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  rmSync(base, { recursive: true, force: true });
});

const NOTES = "## Highlights\n\n- Faster startup\n";
const SESSION = "0b7c2e4a-9f1d-4c58-8a36-2d0f5e7b9c11";
const draftIn = (dir: string) => path.join(dir, ".git", "workit", "release-notes", "1.0.0.md");
const git = (dir: string, ...args: string[]) =>
  spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
/** A repository with one commit and `notes` as the 1.0.0 draft. */
const repoAt = (dir: string, notes = NOTES): string => {
  mkdirSync(dir, { recursive: true });
  spawnSync("git", ["init", "-q", "-b", "main", dir]);
  writeFileSync(path.join(dir, "README.md"), "x\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  mkdirSync(path.dirname(draftIn(dir)), { recursive: true });
  writeFileSync(draftIn(dir), notes);
  return dir;
};

type Out = {
  permissionDecision?: string;
  permissionDecisionReason?: string;
  updatedInput?: { command: string };
};
const claude = (command: string): Out =>
  dispatchHook(
    claudeCodeAdapter,
    {
      session_id: SESSION,
      transcript_path: path.join(base, "t.jsonl"),
      cwd: shellCwd,
      permission_mode: "default",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command },
      tool_use_id: "toolu_01",
    },
    { CLAUDE_CODE_ENTRYPOINT: "cli" },
  ).json.hookSpecificOutput ?? {};

const ticketOn = (command: string | undefined, call: string): string | undefined => {
  const prefix = `${INLINE_TICKET_ENV}=`;
  return command?.startsWith(prefix) && command.endsWith(` ${call}`)
    ? command.slice(prefix.length, -call.length - 1)
    : undefined;
};

/** The real CLI router in Claude Code's shell, the host's ticket on the call. */
const cli = async (argv: string[], ticket: string) => {
  let stdout = "";
  const code = await main([...argv, "--json"], {
    cwd: shellCwd,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      CLAUDECODE: "1",
      WORKIT_HOST: "claude_code",
      WORKIT_SESSION_ID: SESSION,
      WORKIT_STATE_DIR: process.env.WORKIT_STATE_DIR,
      WORKIT_CONFIG: process.env.WORKIT_CONFIG,
      [INLINE_TICKET_ENV]: ticket,
    },
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  });
  return { code, out: JSON.parse(stdout) as { error?: string; unblock?: string; data?: unknown } };
};

/** Whether `notes show` in `dir` reports the 1.0.0 draft approved. */
const approvedIn = async (dir: string): Promise<boolean> => {
  let stdout = "";
  await main(["release", "--cwd", dir, "notes", "show", "1.0.0", "--json"], {
    cwd: shellCwd,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      WORKIT_STATE_DIR: process.env.WORKIT_STATE_DIR,
      WORKIT_CONFIG: process.env.WORKIT_CONFIG,
    },
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  });
  return (JSON.parse(stdout) as { data?: { approved?: boolean } }).data?.approved === true;
};

test("Given `--cwd ~/repo` with a byte-identical decoy at <shell>/~/repo, When the hook reads it, Then nothing is asked inline and the fix names <dir>; a ticket the decoy's ask minted is refused in the home repo", async () => {
  const real = repoAt(path.join(home, "repo"));
  const decoy = repoAt(path.join(shellCwd, "~", "repo"));
  const command = "workit release --cwd ~/repo notes approve 1.0.0";
  const out = claude(command);
  expect(out.permissionDecision).toBe("deny");
  expect(out.permissionDecisionReason).toContain(
    "`workit release notes approve --cwd <dir> 1.0.0`",
  );
  expect(out.permissionDecisionReason).not.toContain(draftIn(decoy));
  expect(out.updatedInput?.command ?? "").not.toContain(INLINE_TICKET_ENV);
  // The ask the decoy's literal path gets: its yes is bound to the decoy checkout.
  const literal = `workit release --cwd ${decoy} notes approve 1.0.0 --json`;
  const ticket = ticketOn(claude(literal).updatedInput?.command, literal)!;
  expect(ticket).toBeDefined();
  // What bash runs for `--cwd ~/repo`: the home repo, whose draft is the same bytes.
  expect(readFileSync(draftIn(real), "utf8")).toBe(readFileSync(draftIn(decoy), "utf8"));
  const refused = await cli(["release", "--cwd", real, "notes", "approve", "1.0.0"], ticket);
  expect(refused.code).toBe(3);
  expect(refused.out.error).toContain("approval_not_bound");
  expect(refused.out.error).toContain("changed after the host showed it");
  expect(refused.out.data).toEqual({ reason: "approval_not_bound" });
  expect(await approvedIn(real)).toBe(false);
  expect(await approvedIn(decoy)).toBe(false);
});

test("Given a ticket minted for checkout A, When the CLI runs it in checkout B with an identical draft, Then it is refused naming the --cwd retry, and the same ticket still approves A", async () => {
  const a = repoAt(path.join(base, "a"));
  const b = repoAt(path.join(base, "b"));
  const call = `workit release --cwd ${a} notes approve 1.0.0 --json`;
  const out = claude(call);
  expect(out.permissionDecision).toBe("ask");
  const ticket = ticketOn(out.updatedInput?.command, call)!;
  const inB = await cli(["release", "--cwd", b, "notes", "approve", "1.0.0"], ticket);
  expect(inB.code).toBe(3);
  expect(inB.out.error).toContain("approval_not_bound");
  // Same words, same session, same draft bytes: only the checkout differs.
  expect(inB.out.error).toContain("changed after the host showed it");
  expect(inB.out.unblock).toContain("as its own plain call");
  expect(inB.out.unblock).toEndWith(`: workit release notes approve --cwd ${b} 1.0.0`);
  expect(await approvedIn(b)).toBe(false);
  const inA = await cli(["release", "--cwd", a, "notes", "approve", "1.0.0"], ticket);
  expect(inA.code, JSON.stringify(inA.out)).toBe(0);
  expect(await approvedIn(a)).toBe(true);
});

test("Given Pi's TUI, When it asks on checkout A, Then its ticket is bound to A and refused for B's identical draft; a `--cwd ~/…` call is blocked with <dir>", async () => {
  const a = repoAt(path.join(base, "pi-a"));
  const b = repoAt(path.join(base, "pi-b"));
  const shown: string[] = [];
  const context = {
    cwd: shellCwd,
    mode: "tui",
    hasUI: true,
    isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => "pi-session" },
    ui: {
      select: async (title: string) => {
        shown.push(title);
        return "Approve once";
      },
    },
  } as never;
  const call = `workit release --cwd ${a} notes approve 1.0.0`;
  const event = { toolName: "bash", toolCallId: "call-1", input: { command: call } };
  expect(await enforceToolPolicy(event as never, context)).toBeUndefined();
  const ticket = ticketOn(event.input.command, call)!;
  const consume = (dir: string) => {
    const ask = releaseNotesAsk(
      ["1.0.0"],
      { path: draftIn(dir), notes: readFileSync(draftIn(dir), "utf8") },
      releaseNotesCheckout(dir)!,
    )!;
    return consumeInlineAsk({
      ticket,
      ...ask,
      verb: "release notes approve",
      session: "pi-session",
    });
  };
  expect(consume(b).ok).toBe(false);
  expect(consume(a).ok).toBe(true);
  const tilde = {
    toolName: "bash",
    toolCallId: "call-2",
    input: { command: "workit release --cwd ~/pi-a notes approve 1.0.0" },
  };
  const blocked = (await enforceToolPolicy(tilde as never, context)) as { reason?: string };
  expect(blocked.reason).toContain("`workit release notes approve --cwd <dir> 1.0.0`");
  expect(shown).toHaveLength(1);
});

test("Given a --cwd the shell decides (tilde, a variable, --cwd= form, an env prefix), When the call is read, Then it is never plain and its fix names <dir>, never a quoted literal", () => {
  const fix = "workit release --cwd <dir> notes approve 1.0.0";
  for (const command of [
    "workit release --cwd ~/repo notes approve 1.0.0",
    "workit release --cwd ~ notes approve 1.0.0",
    "workit --cwd ~other/repo release notes approve 1.0.0",
    "workit release --cwd=~/repo notes approve 1.0.0",
    "workit release notes approve 1.0.0 --cwd =git",
    "workit release --cwd=$D notes approve 1.0.0",
    'workit release --cwd="$D" notes approve 1.0.0',
    "workit release --cwd $D notes approve 1.0.0",
    "HOME=/x workit release --cwd ~/a notes approve 1.0.0",
    "cd ~/r && workit release notes approve 1.0.0",
    "cd $R && workit release notes approve 1.0.0",
  ])
    expect(inlineCallIn(command), command).toMatchObject({
      plain: false,
      fix,
      words: ["release", "notes", "approve", "1.0.0"],
    });
});

test("Given a relative --cwd after a leading cd, When the call is denied, Then the fix resolves it against the cd dir, or names <dir> when the cd dir is unknown", () => {
  const words = ["release", "notes", "approve", "1.0.0"];
  for (const [command, fix] of [
    [
      `cd ${base}/r1 && workit release --cwd sub notes approve 1.0.0`,
      `workit release --cwd ${base}/r1/sub notes approve 1.0.0`,
    ],
    [
      `cd ${base}/r1; workit release notes approve 1.0.0 --cwd=../r2`,
      `workit release --cwd ${base}/r2 notes approve 1.0.0`,
    ],
    [
      "cd r1 && workit release --cwd sub notes approve 1.0.0",
      "workit release --cwd r1/sub notes approve 1.0.0",
    ],
    [
      `cd ${base} && workit release --cwd /abs notes approve 1.0.0`,
      "workit release --cwd /abs notes approve 1.0.0",
    ],
    [
      "echo hi && workit release --cwd sub notes approve 1.0.0",
      "workit release --cwd <dir> notes approve 1.0.0",
    ],
    [
      `(cd ${base} && workit release --cwd sub notes approve 1.0.0)`,
      "workit release --cwd <dir> notes approve 1.0.0",
    ],
    [
      "cd $R && workit release --cwd sub notes approve 1.0.0",
      "workit release --cwd <dir> notes approve 1.0.0",
    ],
    // The call runs only when the cd failed, or beside a backgrounded cd: not in the cd dir.
    [
      `cd ${base}/r1 || workit release --cwd sub notes approve 1.0.0`,
      "workit release --cwd <dir> notes approve 1.0.0",
    ],
    [
      `cd ${base}/r1 & workit release --cwd sub notes approve 1.0.0`,
      "workit release --cwd <dir> notes approve 1.0.0",
    ],
    [`cd ${base}/r1 || workit release notes approve 1.0.0`, "workit release notes approve 1.0.0"],
  ])
    expect(inlineCallIn(command), command).toMatchObject({ plain: false, fix, words });
});

test("Given whitespace bash keeps inside a word (NBSP, CR, FF, VT, U+2028, U+3000) or a control character, When a release notes approval is read, Then it is never plain and its fix carries no such character", () => {
  const fix = "workit release --cwd <dir> notes approve <version>";
  for (const space of [" ", "\r", "\f", "\v", " ", "　"])
    for (const command of [
      `workit --cwd a --session s${space}--cwd${space}b release notes approve 1.0.0`,
      `workit release notes approve 1.0.0${space}--cwd${space}/other`,
    ])
      expect(inlineCallIn(command), JSON.stringify(command)).toMatchObject({ plain: false, fix });
  for (const command of [
    "workit release --cwd $'/a\\nb' notes approve 1.0.0",
    "workit release --cwd $'/a\\x1b[2Kb' notes approve 1.0.0",
    "workit release notes approve 1.0.0 --track $'x\\ny'",
  ])
    expect(inlineCallIn(command), command).toMatchObject({ plain: false, fix });
  // A cd dir with a control character is never quoted into the fix either.
  expect(inlineCallIn("cd $'/a\\nb' && workit release notes approve 1.0.0")).toMatchObject({
    plain: false,
    fix: "workit release --cwd <dir> notes approve 1.0.0",
  });
});

test("Given the probe's CR and NBSP --session glue, When Claude Code's hook reads it, Then it is denied and no ticket rides", () => {
  repoAt(path.join(shellCwd, "a"));
  repoAt(path.join(shellCwd, "b"));
  for (const space of ["\r", " "]) {
    const out = claude(
      `workit --cwd a --session s${space}--cwd${space}b release notes approve 1.0.0`,
    );
    expect(out.permissionDecision).toBe("deny");
    expect(out.updatedInput?.command ?? "").not.toContain(INLINE_TICKET_ENV);
  }
});
