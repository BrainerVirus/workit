// OpenCode's own permission prompt as Workit's host ask (#864 parity, #1130):
// an approval-gated call is asked in OpenCode's prompt with its full text, a
// yes runs that one call with its ticket (in the shell's env), a no runs
// nothing, and a shell no prompt asked keeps refusing.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { ledgerDeps } from "@/packages/workit-cli/src/verbs/ledger";
import { inlineAskSession } from "@/packages/workit-core/src/approvals/ask-session";
import {
  consumeApproval,
  consumeInlineAsk,
  createApprovalRequest,
  INLINE_TICKET_ENV,
  recordInlineAsk,
  type ApprovalFields,
} from "@/packages/workit-core/src/approvals/store";
import { verdictVoidAsk } from "@/packages/workit-core/src/approvals/void-ask";
import { youTrackAsk } from "@/packages/workit-core/src/approvals/youtrack-ask";
import {
  applyApprovalTicket,
  prepareShellApproval,
  settleShellApproval,
  type ApprovalAsks,
} from "@/packages/workit-opencode/src/v2/approvals";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";

const base = realpathSync(mkdtempSync(path.join(tmpdir(), "workit-oc-approvals-")));
const saved = { state: process.env.WORKIT_STATE_DIR, config: process.env.WORKIT_CONFIG };
const interactive = ledgerDeps.interactive;
let run = 0;
beforeAll(() => {
  mkdirSync(path.join(base, "config"), { recursive: true });
  process.env.WORKIT_CONFIG = path.join(base, "config");
});
beforeEach(() => {
  run += 1;
  process.env.WORKIT_STATE_DIR = path.join(base, `state-${run}`);
  // A terminal is attached: only the agent marker and the ticket decide.
  ledgerDeps.interactive = () => true;
});
afterEach(() => {
  ledgerDeps.interactive = interactive;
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

const SESSION = "ses_lead";

const git = (cwd: string, ...args: string[]): void => {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
};

const repo = (): string => {
  const root = realpathSync(mkdtempSync(path.join(base, "repo-")));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Workit Test");
  git(root, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(root, "a.txt"), "base\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "checkout", "-qb", "feature/x");
  writeFileSync(path.join(root, "feature.txt"), "feature\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "feature work");
  return root;
};

/** A plain environment: no agent marker or host session from the test runner's own host. */
const plainEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env))
    if (
      name.startsWith("CODEX_") ||
      name.startsWith("WORKIT_SESSION") ||
      name === "WORKIT_HOST" ||
      name === "OPENCODE_SESSION_ID" ||
      name === "PI_SESSION_ID" ||
      ["CLAUDECODE", "OPENCODE", "CURSOR_AGENT", "PI_CODING_AGENT", "AI_AGENT", "AGENT"].includes(
        name,
      )
    )
      delete env[name];
  return env;
};

/** What OpenCode's shell tool and the plugin's create hook give an agent shell. */
const opencodeShell = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  ...plainEnv(),
  OPENCODE: "1",
  OPENCODE_SESSION_ID: SESSION,
  WORKIT_HOST: "opencode",
  ...extra,
});

const cli = async (cwd: string, argv: string[], env: NodeJS.ProcessEnv) => {
  let stdout = "";
  const code = await main(argv, {
    cwd,
    env,
    stdout: (text) => void (stdout += text),
    stderr: () => undefined,
  });
  return { code, json: () => JSON.parse(stdout) };
};

const strayFailure = async (root: string): Promise<string> => {
  const recorded = await cli(
    root,
    ["ledger", "verdict", "failed", "--kind", "live", "--how", "other repo's PR", "--json"],
    { ...plainEnv(), WORKIT_SESSION_ID: "s-reviewer" },
  );
  expect(recorded.code).toBe(0);
  return recorded.json().data.id as string;
};

const gateReasons = async (root: string): Promise<string[]> =>
  (await cli(root, ["ledger", "check", "--branch", "feature/x", "--json"], plainEnv())).json().data
    .accepted.reasons;

/** One OpenCode shell call through the plugin: execute.before, then permission.evaluate. */
const ask = (root: string, command: string, asks: ApprovalAsks, id = "call-1") => {
  prepareShellApproval(root, { sessionID: SESSION, id, input: { command } }, asks);
  const event = {
    sessionID: SESSION,
    action: "shell",
    resources: [command],
    effect: "allow",
    message: undefined as string | undefined,
  };
  evaluateShellPermission(root, event, new Map(), asks);
  return event;
};

/** The user said yes: OpenCode creates the shell, and the plugin's create hook fills its env. */
const yes = (command: string, asks: ApprovalAsks): Record<string, string | undefined> => {
  const create = { command, env: {} as Record<string, string | undefined> };
  applyApprovalTicket(asks, SESSION, create);
  return create.env;
};

const voidArgs = (id: string, reason: string) => [
  "ledger",
  "void",
  id,
  "--reason",
  reason,
  "--json",
];

test("Given an OpenCode session, When the agent runs `workit ledger void`, Then OpenCode asks with the verdict and reason, and the user's yes voids that one verdict", async () => {
  const root = repo();
  const stray = await strayFailure(root);
  const asks: ApprovalAsks = new Map();
  const command = `workit --cwd ${root} ledger void ${stray} --reason 'filed on the wrong repo'`;

  const event = ask(root, command, asks);
  expect(event.effect).toBe("ask");
  expect(event.message).toContain(stray);
  expect(event.message).toContain("filed on the wrong repo");

  const env = yes(command, asks);
  expect(env[INLINE_TICKET_ENV]).toBeDefined();
  const voided = await cli(
    root,
    voidArgs(stray, "filed on the wrong repo"),
    opencodeShell(env as Record<string, string>),
  );
  expect(voided.code).toBe(0);
  expect(voided.json().data).toMatchObject({ target: stray, reason: "filed on the wrong repo" });
  expect(await gateReasons(root)).not.toContain("failing_verdict");

  // The yes covered one call: the same ticket again voids nothing more.
  const again = await cli(
    root,
    voidArgs(stray, "filed on the wrong repo"),
    opencodeShell(env as Record<string, string>),
  );
  expect(again.code).not.toBe(0);
  expect(again.json().error).toContain("approval_not_bound");
});

test("Given an OpenCode session, When the user says no to the void prompt, Then the shell never gets a ticket and the verdict stays", async () => {
  const root = repo();
  const stray = await strayFailure(root);
  const asks: ApprovalAsks = new Map();
  const command = `workit --cwd ${root} ledger void ${stray} --reason 'wrong repo'`;
  expect(ask(root, command, asks).effect).toBe("ask");

  // A no: OpenCode creates no shell and the tool call ends in an error.
  settleShellApproval(asks, {
    sessionID: SESSION,
    id: "call-1",
    input: { command },
    status: "error",
  });
  expect(asks.size).toBe(0);
  expect(yes(command, asks)[INLINE_TICKET_ENV]).toBeUndefined();
  expect(await gateReasons(root)).toContain("failing_verdict");
});

test("Given an OpenCode shell no prompt asked, When `workit ledger void` runs, Then it refuses and names the plain call OpenCode asks on, not a terminal", async () => {
  const root = repo();
  const stray = await strayFailure(root);
  const refused = await cli(root, voidArgs(stray, "wrong repo"), opencodeShell());
  expect(refused.code).not.toBe(0);
  expect(refused.json().error).toContain("void_refused");
  expect(refused.json().unblock).toContain("so OpenCode asks the user on it");
  expect(refused.json().unblock).not.toContain("terminal");

  // A ticket some other host recorded, or one for another reason, voids nothing.
  const asked = verdictVoidAsk(stray, "wrong repo", root)!;
  const other = recordInlineAsk({
    kind: asked.kind,
    argvHash: asked.argvHash,
    contentHash: asked.contentHash,
    host: "claude_code",
    session: SESSION,
    agent: null,
    toolUseId: "toolu_1",
  });
  const foreign = await cli(
    root,
    voidArgs(stray, "wrong repo"),
    opencodeShell({ [INLINE_TICKET_ENV]: other.ticket }),
  );
  expect(foreign.code).not.toBe(0);
  expect(foreign.json().error).toContain("approval_not_bound");

  const asks: ApprovalAsks = new Map();
  const command = `workit --cwd ${root} ledger void ${stray} --reason 'wrong repo'`;
  ask(root, command, asks);
  const env = yes(command, asks);
  const changed = await cli(
    root,
    voidArgs(stray, "another reason"),
    opencodeShell(env as Record<string, string>),
  );
  expect(changed.code).not.toBe(0);
  expect(changed.json().error).toContain("approval_not_bound");
  expect(await gateReasons(root)).toContain("failing_verdict");
});

test("Given Claude Code, When `workit ledger void` runs in its shell, Then it still refuses with the terminal step", async () => {
  const root = repo();
  const stray = await strayFailure(root);
  const refused = await cli(root, voidArgs(stray, "wrong repo"), {
    ...plainEnv(),
    CLAUDECODE: "1",
  });
  expect(refused.code).not.toBe(0);
  expect(refused.json().error).toContain("void_refused");
  expect(refused.json().unblock).toContain("in a terminal outside the agent host");
});

/** A shell with no ytrack on PATH: no test here can reach a real YouTrack. */
const noYtrackShell = (root: string): NodeJS.ProcessEnv => {
  const empty = path.join(root, ".no-ytrack");
  mkdirSync(empty, { recursive: true });
  return { ...opencodeShell(), PATH: empty };
};

test("Given youtrack.writes ask under OpenCode and a note text never shown, When the agent runs workit youtrack note, Then OpenCode is not asked, no ticket reaches the shell and the verb posts nothing; shown first, the draft prints before the ask (#1196)", async () => {
  const root = repo();
  const note = "Avance Workshop 4:\n- repos updated\n- Herald spelled right";
  writeFileSync(path.join(root, "note.md"), note);
  const asks: ApprovalAsks = new Map();
  const command = "workit youtrack note X-2 --file note.md";
  // The incident (3.0.0): this first call got a ticket though no person read
  // a prompt (OpenCode's auto accept answers every ask), and posted at once.
  const first = ask(root, command, asks);
  expect(first.effect).not.toBe("ask");
  expect(yes(command, asks)[INLINE_TICKET_ENV]).toBeUndefined();
  const refused = await cli(root, ["youtrack", "note", "X-2", "--file", "note.md", "--json"], {
    ...noYtrackShell(root),
  });
  expect(refused.code).toBe(3);
  expect(refused.json().data).toMatchObject({ reason: "draft_not_shown", posted: false });
  expect(refused.json().unblock).toBe("workit youtrack note X-2 --file note.md --show");

  // `--show` prints the whole draft and posts nothing; only then does the call ask.
  let printed = "";
  const shown = await main(["youtrack", "note", "X-2", "--file", "note.md", "--show"], {
    cwd: root,
    env: noYtrackShell(root),
    stdout: (text) => void (printed += text),
    stderr: () => undefined,
  });
  expect(shown).toBe(0);
  for (const line of note.split("\n")) expect(printed).toContain(line);
  expect(printed).toContain("show this to the user verbatim in chat");
  const asked = ask(root, command, asks, "call-2");
  expect(asked.effect).toBe("ask");
  for (const line of note.split("\n")) expect(asked.message).toContain(line);
});

test("Given an OpenCode session, When the agent runs a raw ytrack comment edit or delete or an issue description edit (#1196), Then OpenCode asks with the call and the text it posts; comment list is not asked", () => {
  const root = repo();
  writeFileSync(path.join(root, "desc.md"), "Workshop 4 scope:\n- two sessions of 60 minutes");
  const prevDir = process.env.WORKIT_CONFIG_DIR;
  const ytConfig = path.join(base, "config", "youtrack.json");
  writeFileSync(ytConfig, "{}\n");
  process.env.WORKIT_CONFIG_DIR = path.join(base, "config");
  try {
    const asks: ApprovalAsks = new Map();
    for (const command of [
      "ytrack issue comment delete X-1 1-2 --yes",
      "ytrack issue comment edit X-1 1-2 --body t",
      "ytrack issue edit X-1 --description-file desc.md",
    ]) {
      const event = ask(root, command, asks);
      expect(event.effect, command).toBe("ask");
      expect(event.message, command).toContain(command);
    }
    const described = ask(root, "ytrack issue edit X-1 --description-file desc.md", asks);
    expect(described.message).toContain("- two sessions of 60 minutes");
    expect(ask(root, "ytrack issue comment list X-1", asks).effect).toBe("allow");
  } finally {
    rmSync(ytConfig, { force: true });
    if (prevDir === undefined) delete process.env.WORKIT_CONFIG_DIR;
    else process.env.WORKIT_CONFIG_DIR = prevDir;
  }
});

test("Given an OpenCode session, When the agent runs a YouTrack write, Then OpenCode asks with the full text and a yes binds the ticket to that call in that session", async () => {
  const root = repo();
  const note = "Progress:\n- step one\n- step two";
  writeFileSync(path.join(root, "note.md"), note);
  // Show, then post (#1196): the text was printed for the user first.
  expect(
    (
      await cli(
        root,
        ["youtrack", "note", "X-1", "--file", "note.md", "--show", "--json"],
        noYtrackShell(root),
      )
    ).code,
  ).toBe(0);
  const asks: ApprovalAsks = new Map();
  const command = "workit youtrack note X-1 --file note.md";
  const event = ask(root, command, asks);
  expect(event.effect).toBe("ask");
  for (const line of note.split("\n")) expect(event.message).toContain(line);

  const env = yes(command, asks);
  const ticket = env[INLINE_TICKET_ENV]!;
  expect(ticket).toBeDefined();
  // The prompt's command text never carries the ticket.
  expect(event.resources[0]).toBe(command);
  // Only once: a second shell for the same command gets none.
  expect(yes(command, asks)[INLINE_TICKET_ENV]).toBeUndefined();

  const asked = youTrackAsk(["note", "X-1", "--file", "note.md"], root)!;
  const used = consumeInlineAsk({
    ticket,
    kind: asked.kind,
    argvHash: asked.argvHash,
    contentHash: asked.contentHash,
    verb: "youtrack note",
    session: inlineAskSession(opencodeShell()),
  });
  expect(used.ok).toBe(true);
});

test("Given an OpenCode session, When the user approves `workit approve <id>` in OpenCode's prompt, Then the grant is recorded and the verb's next run uses it; a no records nothing", () => {
  const root = repo();
  const fields: ApprovalFields = {
    kind: "youtrack-write",
    action: "workit youtrack note X-1",
    target: { tracker: "ytrack:default", issue: "X-1" },
    effect: "posts this comment on X-1",
    subject: { comment: "hello" },
  };
  const request = createApprovalRequest(fields, { session: SESSION });
  const command = `workit approve ${request.id}`;

  const rejected: ApprovalAsks = new Map();
  expect(ask(root, command, rejected, "call-no").message).toContain(request.id);
  settleShellApproval(rejected, {
    sessionID: SESSION,
    id: "call-no",
    input: { command },
    status: "error",
  });
  expect(consumeApproval(fields, { session: SESSION, verb: "youtrack note" }).ok).toBe(false);

  const asks: ApprovalAsks = new Map();
  const event = ask(root, command, asks, "call-yes");
  expect(event.effect).toBe("ask");
  expect(event.message).toContain("posts this comment on X-1");
  settleShellApproval(asks, {
    sessionID: SESSION,
    id: "call-yes",
    input: { command },
    status: "completed",
    result: { metadata: { exit: 0 } },
  });
  expect(consumeApproval(fields, { session: SESSION, verb: "youtrack note" }).ok).toBe(true);
});
