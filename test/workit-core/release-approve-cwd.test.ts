// #1019: `workit release --cwd <repo> notes approve <v>`, the spelling Workit's
// own cwd rewrite teaches, gets the same inline host ask as the plain call on
// Claude Code and Pi, bound to the checkout the CLI runs in (the last --cwd,
// wherever it stands before `--`), and nothing else widens what one yes covers.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inlineCallIn } from "@/packages/workit-core/src/approvals/inline";
import {
  releaseNotesAsk,
  releaseNotesCheckout,
} from "@/packages/workit-core/src/approvals/release-notes-ask";
import { consumeInlineAsk, INLINE_TICKET_ENV } from "@/packages/workit-core/src/approvals/store";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { enforceToolPolicy } from "@/packages/workit-pi/src/tools";

const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "workit-rn-cwd-")));
const repo = path.join(base, "repo");
const other = path.join(base, "other");
const saved = { state: process.env.WORKIT_STATE_DIR, config: process.env.WORKIT_CONFIG };
let run = 0;
beforeAll(() => {
  mkdirSync(path.join(base, "config"), { recursive: true });
  process.env.WORKIT_CONFIG = path.join(base, "config");
  for (const dir of [repo, other]) {
    mkdirSync(dir);
    spawnSync("git", ["init", "-q", dir]);
  }
});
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

const draftIn = (dir: string) => path.join(dir, ".git", "workit", "release-notes", "1.0.0.md");
const NOTES = "## Highlights\n\n- Faster startup\n\n## Changes\n\n- change 1\n";
const OTHER_NOTES = "## Highlights\n\n- Something else entirely\n";
const writeDraft = (dir: string, text: string) => {
  mkdirSync(path.dirname(draftIn(dir)), { recursive: true });
  writeFileSync(draftIn(dir), text);
};
const dropDrafts = () => {
  for (const dir of [repo, other]) rmSync(draftIn(dir), { force: true });
};
const SESSION = "0b7c2e4a-9f1d-4c58-8a36-2d0f5e7b9c11";

type Out = {
  permissionDecision?: string;
  permissionDecisionReason?: string;
  updatedInput?: { command: string };
};
/** Claude Code's PreToolUse, its shell in `base` (no repository): only --cwd names one. */
const claude = (command: string, mode = "auto", tool = "Bash"): Out =>
  dispatchHook(
    claudeCodeAdapter,
    {
      session_id: SESSION,
      transcript_path: path.join(base, "t.jsonl"),
      cwd: base,
      permission_mode: mode,
      hook_event_name: "PreToolUse",
      tool_name: tool,
      tool_input: { command },
      tool_use_id: "toolu_01",
    },
    { CLAUDE_CODE_ENTRYPOINT: "cli" },
  ).json.hookSpecificOutput ?? {};

/** The ticket the host put on `call`: the env prefix's value. */
const ticketOn = (command: string | undefined, call: string): string | undefined => {
  const prefix = `${INLINE_TICKET_ENV}=`;
  return command?.startsWith(prefix) && command.endsWith(` ${call}`)
    ? command.slice(prefix.length, -call.length - 1)
    : undefined;
};

/** What the verb checks in `dir`: the args past `approve` the CLI hands it and that dir's draft. */
const consume = (ticket: string, dir: string, session = SESSION) => {
  const ask = releaseNotesAsk(
    ["1.0.0"],
    { path: draftIn(dir), notes: readFileSync(draftIn(dir), "utf8") },
    releaseNotesCheckout(dir)!,
  )!;
  return consumeInlineAsk({
    ticket,
    kind: ask.kind,
    argvHash: ask.argvHash,
    contentHash: ask.contentHash,
    verb: "release notes approve",
    session,
  });
};

/**
 * `dir` as one bash word: a Windows temp dir single-quoted, since a bare `\`
 * is an escape there (Git Bash eats it) and the hook reads the posix dialect.
 */
const sh = (dir: string) => (process.platform === "win32" ? `'${dir}'` : dir);
const R = sh(repo);
const O = sh(other);

const SPELLINGS = [
  `workit release --cwd ${R} notes approve 1.0.0`,
  `workit --cwd ${R} release notes approve 1.0.0`,
  `workit release --cwd=${R} notes approve 1.0.0`,
  `workit release notes --cwd '${repo}' approve 1.0.0`,
  `workit release notes approve 1.0.0 --cwd ${R}`,
];

test("Given each --cwd placement, When the call is read, Then it is the plain release notes approval with the verb's words and that checkout", () => {
  for (const command of SPELLINGS)
    expect(inlineCallIn(command), command).toEqual({
      plain: true,
      words: ["release", "notes", "approve", "1.0.0"],
      cwd: repo,
    });
});

test("Given --cwd after the verb, When Claude Code's hook runs it (auto and default modes), Then it asks with the --cwd checkout's draft, bound to the args the verb receives", () => {
  writeDraft(repo, NOTES);
  writeDraft(other, OTHER_NOTES);
  for (const mode of ["auto", "default"])
    for (const command of SPELLINGS) {
      const out = claude(command, mode);
      const label = `${mode}: ${command}`;
      expect(out.permissionDecision, label).toBe("ask");
      expect(out.permissionDecisionReason, label).toContain("- Faster startup");
      expect(out.permissionDecisionReason, label).toContain(draftIn(repo));
      expect(out.permissionDecisionReason, label).not.toContain("Only the user runs");
      const ticket = ticketOn(out.updatedInput?.command, command);
      expect(ticket, label).toBeDefined();
      // The yes covers that checkout's draft only, once.
      expect(consume(ticket!, other).ok, label).toBe(false);
      expect(consume(ticket!, repo).ok, label).toBe(true);
      expect(consume(ticket!, repo).ok, label).toBe(false);
    }
});

test("Given two --cwd words, When the hook asks, Then it reads the last one, the checkout the CLI runs in, never the first", () => {
  writeDraft(repo, NOTES);
  writeDraft(other, OTHER_NOTES);
  for (const command of [
    `workit --cwd ${R} release --cwd ${O} notes approve 1.0.0`,
    `workit release --cwd ${R} notes approve 1.0.0 --cwd=${O}`,
  ]) {
    expect(inlineCallIn(command), command).toMatchObject({ plain: true, cwd: other });
    const out = claude(command);
    expect(out.permissionDecision, command).toBe("ask");
    expect(out.permissionDecisionReason, command).toContain("- Something else entirely");
    expect(out.permissionDecisionReason, command).not.toContain("- Faster startup");
    const ticket = ticketOn(out.updatedInput?.command, command)!;
    expect(consume(ticket, repo).ok, command).toBe(false);
  }
  // With no draft where the CLI runs, the other checkout's draft is never asked on.
  rmSync(draftIn(other), { force: true });
  const out = claude(`workit --cwd ${R} release --cwd ${O} notes approve 1.0.0`);
  expect(out.permissionDecision).toBe("ask");
  expect(out.permissionDecisionReason).toContain("Only the user runs");
  expect(out.updatedInput).toBeUndefined();
});

test("Given a call the CLI would not run as one approval (extra words, --cwd with no value, --cwd past `--`), When the hook reads it, Then nothing is asked inline and no ticket rides", () => {
  writeDraft(repo, NOTES);
  for (const command of [
    `workit release --cwd ${R} notes approve 1.0.0 2.0.0`,
    `workit release --cwd ${R} notes approve 1.0.0 extra`,
    `workit release notes approve 1.0.0 --cwd`,
    `workit release notes approve 1.0.0 --cwd --json`,
    `workit release notes approve -- 1.0.0 --cwd ${R}`,
  ]) {
    const out = claude(command);
    expect(out.permissionDecisionReason ?? "", command).not.toContain("- Faster startup");
    expect(out.updatedInput?.command ?? "", command).not.toContain(INLINE_TICKET_ENV);
  }
  dropDrafts();
});

test("Given --cwd after the verb inside something else, When the hook runs, Then it is denied with a plain fix that keeps the --cwd checkout", () => {
  writeDraft(repo, NOTES);
  const fix = `workit release --cwd ${R} notes approve 1.0.0`;
  // The deny names one call, the sub-verb before --cwd (#1013).
  const first = `workit release notes approve --cwd ${R} 1.0.0`;
  for (const command of [
    `cd ${sh(base)} && workit release --cwd ${R} notes approve 1.0.0`,
    `workit --cwd ${R} release notes approve 1.0.0 | cat`,
    `FOO=1 workit release notes approve 1.0.0 --cwd ${R}`,
    `bash -c "workit release --cwd ${R} notes approve 1.0.0"`,
  ]) {
    const call = inlineCallIn(command);
    expect(call, command).toMatchObject({ plain: false, fix, first });
    const out = claude(command);
    expect(out.permissionDecision, command).toBe("deny");
    expect(out.permissionDecisionReason, command).toContain(`\`${first}\``);
    // The unblock is itself the plain call the host asks on.
    expect(inlineCallIn(first), command).toMatchObject({ plain: true, cwd: repo });
  }
  // A directory the shell expands is never quoted into a literal: the agent spells it out.
  for (const command of [
    'workit release --cwd "$REPO" notes approve 1.0.0',
    "workit --cwd $REPO release notes approve 1.0.0 | cat",
  ])
    expect(inlineCallIn(command), command).toMatchObject({
      plain: false,
      fix: "workit release --cwd <dir> notes approve 1.0.0",
    });
  dropDrafts();
});

test("Given Pi's TUI and --cwd after the verb, When the agent runs approve, Then the dialog shows that checkout's draft and the call carries its ticket", async () => {
  writeDraft(repo, NOTES);
  const command = `workit release --cwd ${R} notes approve 1.0.0`;
  const shown: string[] = [];
  const context = {
    cwd: base,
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
  const event = { toolName: "bash", toolCallId: "call-1", input: { command } };
  expect(await enforceToolPolicy(event as never, context)).toBeUndefined();
  expect(shown[0]).toContain("- Faster startup");
  const ticket = ticketOn(event.input.command, command)!;
  expect(consume(ticket, repo, "pi-session").ok).toBe(true);
  dropDrafts();
});

// A Windows checkout on any OS: bash eats a bare `\` (so does the hook, and
// the CLI would run in that same eaten dir), PowerShell keeps it.
const WIN = String.raw`C:\Users\RUNNER~1\AppData\Local\Temp\workit-rn-cwd-x\repo`;
const APOS = String.raw`C:\Users\O'Brien\repo`;

test("Given a Windows --cwd in bash, When the call is read, Then a single-quoted one is that checkout and its fix reads back as the same one", () => {
  expect(inlineCallIn(`workit release --cwd '${WIN}' notes approve 1.0.0`)).toEqual({
    plain: true,
    words: ["release", "notes", "approve", "1.0.0"],
    cwd: WIN,
  });
  // Bare, bash runs the CLI in the eaten dir: the ask binds that one, never WIN.
  expect(inlineCallIn(`workit release --cwd ${WIN} notes approve 1.0.0`)).toMatchObject({
    plain: true,
    cwd: WIN.replaceAll("\\", ""),
  });
  for (const [dir, word] of [
    [WIN, `'${WIN}'`],
    [APOS, String.raw`'C:\Users\O'\''Brien\repo'`],
  ] as const) {
    // (`cd <dir> && …` joins a relative --cwd to it, and `C:\…` is relative off
    // Windows: the real-dir tests above cover that spelling on each OS.)
    const fix = `workit release --cwd ${word} notes approve 1.0.0`;
    expect(inlineCallIn(`${fix} | cat`), dir).toMatchObject({ plain: false, fix });
    expect(inlineCallIn(fix), dir).toMatchObject({ plain: true, cwd: dir });
  }
});

test("Given Claude Code's PowerShell tool, When a raw Windows --cwd is read, Then it is that checkout and the fix quotes it for PowerShell", () => {
  expect(inlineCallIn(`workit release --cwd ${WIN} notes approve 1.0.0`, "powershell")).toEqual({
    plain: true,
    words: ["release", "notes", "approve", "1.0.0"],
    cwd: WIN,
  });
  for (const [dir, word] of [
    [WIN, `'${WIN}'`],
    [APOS, String.raw`'C:\Users\O''Brien\repo'`],
  ] as const) {
    const fix = `workit release --cwd ${word} notes approve 1.0.0`;
    expect(inlineCallIn(`${fix} | Out-Host`, "powershell"), dir).toMatchObject({
      plain: false,
      fix,
    });
    expect(inlineCallIn(fix, "powershell"), dir).toMatchObject({ plain: true, cwd: dir });
  }
  // The hook on the PowerShell tool asks on the raw-path checkout's draft.
  writeDraft(repo, NOTES);
  const command = `workit release --cwd ${repo} notes approve 1.0.0`;
  const out = claude(command, "auto", "PowerShell");
  expect(out.permissionDecision).toBe("ask");
  expect(out.permissionDecisionReason).toContain("- Faster startup");
  expect(consume(ticketOn(out.updatedInput?.command, command)!, repo).ok).toBe(true);
  dropDrafts();
});
